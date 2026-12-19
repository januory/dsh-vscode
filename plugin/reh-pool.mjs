/**
 * One reh-web server per workspace folder.
 *
 * A reh instance is a full VS Code server: heavy to start and bound to a single
 * `--default-folder` for its whole life, so this pool keys instances by canonical
 * folder path, starts each one lazily on first request, and reuses it after that.
 * Opens the folder server-side, which is what lets the browser skip the folder
 * picker entirely.
 *
 * Every instance gets a random connection token written to a file reh reads at
 * startup. The token never appears on the command line, where `ps` would expose
 * it, and never in a URL the pool itself constructs — the browser half trades it
 * for reh's `vscode-tkn` cookie on first load.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** How long a freshly spawned reh gets to answer its first request. */
const STARTUP_TIMEOUT_MS = 180_000
/** Gap between readiness probes while a reh instance boots. */
const PROBE_INTERVAL_MS = 250
/** Trailing stderr a failed boot reports, so a crash is diagnosable from dsh's log. */
const FAILURE_TAIL_BYTES = 4096

/**
 * Reserve a loopback port the OS reports free.
 *
 * The probe listener closes before reh binds, so two overlapping callers could be
 * handed the same number. The pool starts instances one at a time, which keeps that
 * window out of reach; do not call this concurrently from outside the pool.
 * @returns a port number nothing is listening on at the moment of the call.
 */
export async function reservePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(error => (error ? reject(error) : resolve(port)))
    })
  })
}

/**
 * One running reh instance.
 *
 * Holds the child, its port, its token, and the scratch directory that exists for
 * this instance alone. `stop` is idempotent: a failed boot and a shutdown both call
 * it.
 *
 * The scratch directory holds the connection token and nothing else. The data reh
 * actually accumulates — installed extensions, workspace state, history — belongs
 * to the pool's shared state directory, which outlives every instance and is not
 * removed here. See RehPool for why the two are separate.
 */
export class RehInstance {
  #stopped = null

  /**
   * @param options - everything the instance was started with, plus its log sink.
   */
  constructor({ rehDir, folder, port, token, tokenFile, scratchDir, child, log }) {
    this.rehDir = rehDir
    this.folder = folder
    this.port = port
    this.token = token
    this.tokenFile = tokenFile
    this.scratchDir = scratchDir
    this.child = child
    this.log = log
    /**
     * The origin the browser that opened this instance sees.
     *
     * reh derives its remote authority — the host:port inside every
     * `vscode-remote://` URI and every resource URL the workbench fetches — from
     * `x-forwarded-host`, `x-forwarded-port`, or `Host`. Behind a tunnel dsh never
     * sees the browser's origin, so the caller records it here and the proxy
     * replays it. Undefined means "nothing told us", and the proxy falls back to
     * the Host dsh received.
     */
    this.origin = undefined
    /**
     * When this instance last carried traffic, and how many browsers hold it.
     *
     * A reaper needs both, because neither alone is enough. An open workbench keeps
     * one WebSocket alive and may issue no HTTP request for hours, so HTTP activity
     * alone would mark a tab the user is actively working in as idle and tear the
     * socket out from under it. The connection count is what says a browser is
     * attached at all; the timestamp is what decides a detached instance.
     */
    this.lastUsed = Date.now()
    this.connections = 0
    this.stderrTail = ''
    this.exitCode = null
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      this.stderrTail = (this.stderrTail + chunk).slice(-FAILURE_TAIL_BYTES)
    })
    child.once('exit', (code, signal) => {
      this.exitCode = code
      // SIGTERM is what stop() and the reaper send, so it carries no news. Anything
      // else — a crash, or the SIGKILL escalation for a reh that ignored the first
      // signal — is worth the tail. After a successful boot this is the only place
      // reh says anything at all, and without it a mid-session crash leaves nothing
      // behind but a signal number.
      const tail = signal === 'SIGTERM' ? '' : this.stderrTail.trim()
      this.log(`reh exited for ${folder} (code=${code} signal=${signal})${tail ? `:\n${tail}` : ''}`)
    })
  }

  /**
   * Whether the child is still running.
   *
   * A child terminated by a signal leaves `exitCode` null and records only
   * `signalCode`, and `killed` is set solely when the signal came from
   * `child.kill()`. Judging by `exitCode` and `killed` alone therefore reports a
   * process that died to the OOM killer, to a crash, or to an operator's `kill`
   * as still running — and the pool then hands its dead port to the proxy, which
   * answers 502 for as long as the instance stays in the map. `signalCode` is the
   * only field that says "terminated" whatever sent the signal.
   */
  get alive() {
    return this.exitCode === null && this.child.exitCode === null && this.child.signalCode === null
  }

  /** Record that this instance carried traffic just now. */
  touch() {
    this.lastUsed = Date.now()
  }

  /**
   * Record that a browser attached, so a reaper leaves the instance alone.
   * The workbench holds one socket for the life of its tab.
   */
  attach() {
    this.connections += 1
    this.touch()
  }

  /**
   * Record that a browser detached, starting a fresh quiet period.
   *
   * Idempotent, so a handshake that fails part-way cannot drive the count negative
   * and make a live instance look reaper-eligible.
   */
  detach() {
    if (this.connections > 0) this.connections -= 1
    this.touch()
  }

  /**
   * Terminate the instance and delete everything it wrote.
   * @returns a promise settled once the child is gone and the scratch directory is removed.
   */
  async stop() {
    if (this.#stopped) return this.#stopped
    this.#stopped = (async () => {
      const child = this.child
      // `alive`, not a raw field check: a child that already died by signal leaves
      // `exitCode` null, and waiting for an 'exit' event that has already fired
      // hangs here forever. That turned a recovered instance into a tab that never
      // loads, which is worse than the 502 this replaced.
      if (this.alive) {
        const gone = new Promise(resolve => child.once('exit', resolve))
        child.kill('SIGTERM')
        // reh forks an extension host and a file watcher; SIGTERM alone can leave them.
        const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
        timer.unref?.()
        await gone
        clearTimeout(timer)
      }
      await rm(this.scratchDir, { recursive: true, force: true }).catch(() => {})
    })()
    return this.#stopped
  }
}

/**
 * Probe a reh instance until it answers, or give up.
 *
 * Any HTTP response counts as ready — with a connection token, an unauthenticated
 * request is redirected rather than served, and a redirect proves the listener is up.
 * @param port - the port reh was started on.
 * @param instance - the instance to report a failed boot from.
 * @param timeoutMs - how long to keep probing.
 * @returns a promise settled when the instance answers.
 */
async function waitReady(port, instance, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!instance.alive) {
      throw new Error(`reh exited during startup for ${instance.folder}${instance.stderrTail ? `:\n${instance.stderrTail}` : ''}`)
    }
    const answered = await new Promise(resolve => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/', method: 'GET', timeout: 2_000 }, res => {
        res.resume()
        resolve(true)
      })
      req.on('error', () => resolve(false))
      req.on('timeout', () => { req.destroy(); resolve(false) })
      req.end()
    })
    if (answered) return
    if (Date.now() >= deadline) {
      throw new Error(`reh did not answer on port ${port} within ${timeoutMs}ms for ${instance.folder}${instance.stderrTail ? `:\n${instance.stderrTail}` : ''}`)
    }
    await new Promise(resolve => setTimeout(resolve, PROBE_INTERVAL_MS))
  }
}

/**
 * Lazily started reh instances, one per canonical folder.
 *
 * Starts are serialised through one chain: a second request for a folder already
 * booting joins the first, and a request for another folder waits rather than
 * racing on port allocation and on the machine's CPU.
 *
 * One instance per folder, but **one state directory for all of them**. reh's
 * `--server-data-dir` is where installed extensions land and `--user-data-dir` is
 * where workspace state and file history land; both are the user's, and both belong
 * to one VS Code rather than to one window. Putting them under the instance's
 * scratch directory instead — which is what a per-instance temporary directory does
 * — made every restart start from an empty editor and every `stop()` delete what
 * the user had installed, so the extensions reappeared only for as long as the
 * process lived. This mirrors what VS Code Server itself does: one
 * `~/.vscode-server` for the whole user, however many windows attach.
 *
 * Only the connection token stays per instance. It is a secret, it is rotated on
 * every boot, and it has no reason to outlive the process that handed it out.
 */
export class RehPool {
  #instances = new Map()
  #pending = new Map()
  #chain = Promise.resolve()
  #rehDir
  #stateDir
  #log
  #onReady

  /**
   * @param options - where the reh package lives, where the user's VS Code data
   *   accumulates, where diagnostics go, and what runs once an instance answers but
   *   before its caller is told it is ready.
   */
  constructor({ rehDir, stateDir, log = () => {}, onReady = () => {} }) {
    this.#rehDir = rehDir
    this.#stateDir = stateDir
    this.#log = log
    this.#onReady = onReady
  }

  /** Folders with a live or booting instance, for diagnostics. */
  get folders() {
    return [...this.#instances.keys()]
  }

  /**
   * The running instance one connection token names.
   *
   * The proxy seat has no session or folder to go on — the browser only replays
   * what reh gave it — so the token is the identity an asset request carries.
   * @param token - a connection token handed out by `endpoint`.
   * @returns the instance that token belongs to, or undefined.
   */
  byToken(token) {
    if (typeof token !== 'string' || token === '') return undefined
    for (const instance of this.#instances.values()) {
      if (instance.token === token) return instance
    }
    return undefined
  }

  /**
   * The running instance for one folder, starting it if necessary.
   * @param folder - an existing directory to open; resolved through `realpath` so a
   *   symlinked path shares one instance with its target.
   * @returns the ready instance.
   */
  async endpoint(folder) {
    const key = await realpath(folder)
    const running = this.#instances.get(key)
    if (running?.alive) return running
    if (running) {
      this.#instances.delete(key)
      await running.stop()
    }
    let booting = this.#pending.get(key)
    if (!booting) {
      booting = this.#enqueue(() => this.#start(key)).finally(() => this.#pending.delete(key))
      this.#pending.set(key, booting)
    }
    return booting
  }

  /**
   * Run one start task after every earlier start task has settled.
   * @param task - the start to run.
   * @returns the task's result.
   */
  #enqueue(task) {
    const run = this.#chain.then(task, task)
    this.#chain = run.then(() => {}, () => {})
    return run
  }

  /**
   * Spawn, wait for, and register one instance.
   * @param folder - the canonical folder to open.
   * @returns the ready instance.
   */
  async #start(folder) {
    const raced = this.#instances.get(folder)
    if (raced?.alive) return raced

    const port = await reservePort()
    // Scratch is per instance and holds the token alone; the data reh writes is the
    // pool's shared state directory, which no instance owns or removes.
    const scratchDir = await mkdtemp(join(tmpdir(), 'dsh-vscode-reh-'))
    await mkdir(this.#stateDir, { recursive: true, mode: 0o700 })
    const tokenFile = join(scratchDir, 'connection-token')
    const token = randomBytes(32).toString('base64url')
    await writeFile(tokenFile, token, { mode: 0o600 })

    this.#log(`starting reh for ${folder} on 127.0.0.1:${port}`)
    const child = spawn(
      process.execPath,
      [
        'out/server-main.js',
        '--host', '127.0.0.1',
        '--port', String(port),
        '--connection-token-file', tokenFile,
        '--accept-server-license-terms',
        '--server-data-dir', join(this.#stateDir, 'server-data'),
        '--user-data-dir', join(this.#stateDir, 'user-data'),
        '--telemetry-level', 'off',
        '--default-folder', folder,
      ],
      { cwd: this.#rehDir, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env } },
    )

    const instance = new RehInstance({ rehDir: this.#rehDir, folder, port, token, tokenFile, scratchDir, child, log: this.#log })
    this.#instances.set(folder, instance)
    try {
      await waitReady(port, instance, STARTUP_TIMEOUT_MS)
    } catch (error) {
      this.#instances.delete(folder)
      await instance.stop()
      throw error
    }
    this.#log(`reh ready for ${folder}`)
    // Runs before the caller is told the instance is ready, so anything the caller
    // needs registered — dsh's upgrade seat, for one — lands before the browser
    // can dial it.
    await this.#onReady(instance)
    return instance
  }

  /**
   * Stop the instances that are no longer earning their memory.
   *
   * Two things get reaped: a child that has exited, whose scratch directory
   * otherwise outlives it, and an instance no browser is attached to that has been
   * quiet for `idleMs`.
   *
   * An *attached* instance is never reaped, however long it sits idle. A user who
   * stops typing still has the tab open, and tearing the socket down would replace
   * their editor with a connection error — a worse outcome than the process it
   * saved. What actually leaks is the detached case: a tab that was closed, or one
   * whose socket dropped and never came back.
   * @param idleMs - how long an instance must be quiet to be reaped.
   * @returns the folders reaped, for the log.
   */
  async reapIdle(idleMs) {
    const cutoff = Date.now() - idleMs
    const reaped = []
    for (const [folder, instance] of this.#instances) {
      const gone = !instance.alive
      const quiet = instance.connections === 0 && instance.lastUsed <= cutoff
      if (!gone && !quiet) continue
      this.#instances.delete(folder)
      reaped.push(folder)
      await instance.stop()
    }
    return reaped
  }

  /**
   * Stop every instance and remove its scratch directory.
   * @returns a promise settled once all children are gone.
   */
  async stopAll() {
    const stopping = [...this.#pending.values()].map(promise => promise.catch(() => {}))
    await Promise.allSettled(stopping)
    const instances = [...this.#instances.values()]
    this.#instances.clear()
    await Promise.allSettled(instances.map(instance => instance.stop()))
  }
}