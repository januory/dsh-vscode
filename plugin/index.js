/**
 * Host half of the VS Code embedding.
 *
 * Owns the reh-web process pool and exposes two routes under one prefix: an
 * authenticated endpoint that trades a Session folder for a ready instance, and a
 * reverse proxy that serves that instance under dsh's own origin.
 *
 * Everything the browser loads goes through the proxy rather than at reh's own
 * port. reh binds loopback on the machine running dsh, which is not the browser's
 * machine whenever dsh is reached through a tunnel; a URL naming reh's port would
 * send the browser to its own loopback and fail. Under one origin the same page
 * works locally and through a tunnel with no configuration on either side.
 *
 * Both routes are authenticated by dsh's default policy on purpose. A reh server
 * with no connection token answers *any* request that can reach its port,
 * including one from a webpage the user happens to have open, and that server can
 * read and write the workspace.
 */
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { request as httpRequest } from 'node:http'
import { RehPool } from './reh-pool.mjs'
import { VSCODE_PREFIX, proxyRequest, proxyUpgrade } from './reh-proxy.mjs'

/** Plugin name, matched by the bundle patch row that inserts this package. */
export const name = 'vscode-web'

/**
 * Services this plugin reads off the context.
 *
 * Cordis refuses a property read for a service the plugin did not declare.
 * `workspaceRegistry` is deliberately absent: it is an optional fallback, and a
 * guarded read keeps the plugin loadable on a surface with no workspace package.
 */
export const inject = ['webServer']

/** The route the browser half calls to obtain a ready reh endpoint. */
const ENDPOINT_ROUTE = `${VSCODE_PREFIX}/endpoint`

/** Largest endpoint request body this route reads; the body is one short JSON object. */
const MAX_BODY_BYTES = 8192

/** reh's connection-token cookie, as named in `vs/base/common/network.ts`. */
const TOKEN_COOKIE = 'vscode-tkn'

/** How long an instance with no attached browser may sit quiet before it is stopped. */
const IDLE_REAP_MS = 30 * 60_000

/** How often the reaper looks. */
const REAP_CHECK_MS = 60_000

/** A failure this route reports to the caller with its own status. */
class RouteError extends Error {
  /**
   * @param status - HTTP status to answer with.
   * @param message - caller-safe explanation.
   */
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/**
 * Read a request body up to a byte cap.
 * @param req - the incoming request.
 * @returns the body as text.
 * @throws RouteError with 413 when the body exceeds the cap.
 */
function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        rejectBody(new RouteError(413, 'endpoint body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', rejectBody)
  })
}

/**
 * Answer a request with a small JSON object.
 * @param res - the response to write.
 * @param status - HTTP status.
 * @param value - JSON-serialisable body.
 */
function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

/**
 * The connection token one proxied request carries.
 *
 * The first request brings it as `?tkn=`, which is also how reh itself accepts
 * it; every later request brings the cookie reh set in exchange.
 * @param req - the incoming request.
 * @returns the token, or undefined.
 */
function tokenOf(req) {
  const url = req.url ?? ''
  const query = url.indexOf('?')
  if (query !== -1) {
    const params = new URLSearchParams(url.slice(query + 1))
    const token = params.get('tkn')
    if (token) return token
  }
  const cookies = req.headers.cookie
  if (typeof cookies !== 'string') return undefined
  for (const part of cookies.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1) continue
    if (part.slice(0, separator).trim() === TOKEN_COOKIE) return decodeURIComponent(part.slice(separator + 1).trim())
  }
  return undefined
}

/**
 * Run an async read once and hand every later caller the first result.
 *
 * The pool calls this from its ready hook, once per started instance, for a value
 * that is the same for all of them.
 * @param produce - the async read.
 * @returns a function returning the memoised promise.
 */
function once(produce) {
  let promise
  return () => (promise ??= produce())
}

/**
 * The commit a running reh instance reports for itself.
 *
 * The workbench dials its WebSocket at `<mount>/<product segment>`, and the segment
 * embeds the commit. dsh cannot read that from the package: `product.json` in a
 * source build carries no commit at all, while the bundle has one baked in when it
 * was built. reh answers `/version` with exactly that value, and answers it before
 * the connection-token check, so no credential is needed.
 * @param instance - the ready instance to ask.
 * @returns the commit, or the empty string when the instance will not say.
 */
async function rehCommit(instance) {
  return new Promise(done => {
    const req = httpRequest({ host: '127.0.0.1', port: instance.port, path: '/version', method: 'GET', timeout: 5_000 }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => done(body.trim()))
    })
    req.on('error', () => done(''))
    req.on('timeout', () => { req.destroy(); done('') })
    req.end()
  })
}

/**
 * The path segment reh inserts between its base path and everything it serves.
 * @param quality - the package's quality, when it declares one.
 * @param commit - the commit the running instance reports.
 * @returns the segment, without a leading slash.
 */
function productSegment(quality, commit) {
  return `${quality || 'oss'}-${commit || 'dev'}`
}

/**
 * The folder one endpoint request opens.
 *
 * The browser's answer wins because it is the Session's real working directory;
 * the configuration and the workspace registry are fallbacks for a caller that
 * could not determine one. Only existing directories are accepted: reh would
 * otherwise start against a path it cannot serve, and the failure would surface
 * as a blank frame.
 * @param ctx - host context, read for the workspace registry fallback.
 * @param config - plugin configuration.
 * @param requested - the folder the request named, if any.
 * @returns an absolute existing directory.
 * @throws RouteError with 400 when nothing usable can be resolved.
 */
async function resolveFolder(ctx, config, requested) {
  const candidates = [requested, config.defaultFolder]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate === '') continue
    const path = isAbsolute(candidate) ? candidate : resolve(candidate)
    const info = await stat(path).catch(() => undefined)
    if (info?.isDirectory()) return path
  }
  try {
    const newest = ctx.workspaceRegistry?.list?.()?.[0]
    if (newest?.path) return newest.path
  } catch {
    // The workspace package is optional here; a missing registry only removes the fallback.
  }
  throw new RouteError(400, 'no existing directory to open: pass "folder", or set the plugin\'s defaultFolder')
}

/**
 * Activate the plugin: validate the reh package, then serve the endpoint and proxy.
 * @param ctx - host context.
 * @param config - plugin configuration.
 */
export function apply(ctx, config = {}) {
  const log = message => console.log(`[vscode-web] ${message}`)
  const rehDir = config.rehDir ?? process.env.DSH_VSCODE_REH_DIR
  const stateDir = config.stateDir ?? process.env.DSH_VSCODE_STATE_DIR ?? join(homedir(), '.dsh', 'vscode-web')

  if (!rehDir) {
    console.error('[vscode-web] not configured: set "rehDir" in the patch row, or DSH_VSCODE_REH_DIR, '
      + 'to a reh-web package directory containing out/server-main.js')
    return
  }

  /**
   * The product quality this package names, when it names one.
   *
   * Read once, lazily, and memoised: only the quality lives on disk. The commit
   * half of the workbench's path segment does not appear in a source build's
   * `product.json` at all, so it has to come from a running instance. An
   * unreadable or malformed file costs the segment its quality, not the plugin.
   */
  const quality = once(async () => {
    try {
      return JSON.parse(await readFile(join(rehDir, 'product.json'), 'utf8'))?.quality
    } catch {
      return undefined
    }
  })

  ctx.effect(() => {
    const server = ctx.webServer
    if (!server?.register) {
      console.error('[vscode-web] no ctx.webServer: this plugin needs a dsh web surface to attach to')
      return
    }

    /** The instance a proxied request belongs to, or a 404 the caller sees. */
    const instanceFor = req => {
      const instance = pool.byToken(tokenOf(req))
      if (!instance) throw new RouteError(404, 'no VS Code session for this request; reopen the VS Code tab')
      return instance
    }

    // dsh's upgrade seat matches an exact path, and one build serves one path, so
    // each distinct commit gets its own seat registered the first time an instance
    // reporting it comes up. A second instance of the same build reuses the first.
    const upgrades = new Map()
    let disposed = false

    const pool = new RehPool({
      rehDir,
      stateDir,
      log,
      onReady: async instance => {
        const commit = await rehCommit(instance)
        // The browser's workbench carries its product config baked into the bundle
        // and dials `<prefix>/<quality>-<commit>`; reh serves everything under the
        // segment its own `product.json` names. When the package has no commit the
        // two disagree, dsh destroys the unclaimed upgrade, and the tab hangs on
        // "failed to connect to the server". Name the cause: nothing else points at it.
        if (commit === '') {
          log(`reh for ${instance.folder} reports no commit, so its product.json is missing one. `
            + 'The workbench will dial a segment this server does not serve and the tab will not connect. '
            + `Add "commit" to ${join(rehDir, 'product.json')} with the commit the browser bundle was built from.`)
        }
        const path = `${VSCODE_PREFIX}/${productSegment(await quality(), commit)}`
        if (disposed || upgrades.has(path)) return
        const dispose = server.registerUpgrade({
          path,
          handler(req, socket, head) {
            try {
              proxyUpgrade({ instance: instanceFor(req), req, socket, head })
            } catch {
              socket.destroy()
            }
          },
        })
        upgrades.set(path, dispose)
        log(`serving reh under ${VSCODE_PREFIX}, workbench socket at ${path}`)
      },
    })

    const disposeEndpoint = server.register({
      kind: 'exact',
      path: ENDPOINT_ROUTE,
      async handler(req, res) {
        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: 'POST', 'Cache-Control': 'no-store' })
          res.end()
          return
        }
        try {
          let requested
          let origin
          const raw = await readBody(req)
          if (raw.trim() !== '') {
            let parsed
            try {
              parsed = JSON.parse(raw)
            } catch {
              throw new RouteError(400, 'endpoint body is not JSON')
            }
            requested = parsed?.folder
            // The browser's own origin. A tunnel strips it before dsh sees the
            // request, and reh needs it to name the authority inside every
            // `vscode-remote://` URI it hands the workbench.
            origin = typeof parsed?.origin === 'string' ? parsed.origin : undefined
          }
          const folder = await resolveFolder(ctx, config, requested)
          const instance = await pool.endpoint(folder)
          instance.origin = origin
          // Root-absolute and origin-free on purpose: the browser resolves it
          // against whatever origin served dsh, tunnel or not, and it matches the
          // URLs reh generates under the same prefix.
          sendJson(res, 200, { url: `${VSCODE_PREFIX}/`, token: instance.token, folder: instance.folder })
        } catch (error) {
          const status = error instanceof RouteError ? error.status : 500
          if (status === 500) console.error('[vscode-web] endpoint failed:', error)
          sendJson(res, status, { error: error instanceof RouteError ? error.message : 'reh failed to start' })
        }
      },
    })

    const disposeProxy = server.register({
      kind: 'prefix',
      path: VSCODE_PREFIX,
      async handler(req, res) {
        try {
          proxyRequest({ instance: instanceFor(req), req, res })
        } catch (error) {
          const status = error instanceof RouteError ? error.status : 502
          sendJson(res, status, { error: error instanceof RouteError ? error.message : 'proxy failed' })
        }
      },
    })

    // Every instance is a full VS Code server, so one per folder that is never
    // reclaimed accumulates across a long session. An open tab holds a socket and
    // is never touched; what goes is the folder whose browser went away.
    const idleTimeoutMs = config.idleTimeoutMs ?? IDLE_REAP_MS
    const reaper = setInterval(() => {
      pool.reapIdle(idleTimeoutMs).then(
        reaped => { for (const folder of reaped) log(`reaped reh for ${folder}`) },
        error => log(`reaping failed: ${error?.message ?? error}`),
      )
    }, REAP_CHECK_MS)
    // Never hold the process open for the sake of a timer that only reaps.
    reaper.unref?.()

    return () => {
      disposed = true
      clearInterval(reaper)
      disposeEndpoint()
      disposeProxy()
      for (const dispose of upgrades.values()) dispose()
      upgrades.clear()
      void pool.stopAll()
    }
  }, 'vscode-web routes')
}