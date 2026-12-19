/**
 * Regression tests for the parts of the reh pool that failed silently.
 *
 * Each case here reproduces a bug that shipped and that nothing else catches: the
 * editor kept working, the failure only showed up when a reh died in a way the pool
 * misread. Run with `node tools/test-reh-pool.mjs`; it needs no dsh, no browser,
 * and no assembled reh package — it builds its own stand-in.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RehInstance, RehPool } from '../plugin/reh-pool.mjs'

// The pool spawns `out/server-main.js` with the package as its working directory
// and then waits for it to answer HTTP, so these cases need a directory that looks
// like a package and a process that listens. They do not need a real one: what is
// under test here is the process — whether the pool can tell when it is finished.
// A real reh package is a gitignored build product costing a submodule and a
// server-web bundle, and pointing the tests at it made them unrunnable anywhere
// that product had not been assembled.
const REH_DIR = await mkdtemp(join(tmpdir(), 'dsh-pool-reh-'))
await writeFile(join(REH_DIR, 'package.json'), '{"type":"commonjs"}\n')
await mkdir(join(REH_DIR, 'out'), { recursive: true })
await writeFile(join(REH_DIR, 'out', 'server-main.js'), `
const { createServer } = require('node:http')
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
createServer((_req, res) => res.end('ok')).listen(port, '127.0.0.1')
`)

let failed = 0
const check = (label, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`)
}

const settle = child => new Promise(done => child.once('exit', () => setTimeout(done, 80)))

/** A long-running stand-in for reh, so a test can kill it while it lives. */
const spawnVictim = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])

function instance(child, log = () => {}) {
  return new RehInstance({
    rehDir: REH_DIR, folder: '/f', port: 1, token: 't', tokenFile: '/tf',
    scratchDir: '/dd', child, log,
  })
}

// ---------------------------------------------------------------------------
// `alive` has to say "finished" however the child finished.
//
// A child terminated by a signal leaves `exitCode` null and records only
// `signalCode`, and `killed` is set solely when the signal came from `child.kill()`.
// Judging by `exitCode` and `killed` alone reported a signal-killed reh as running,
// so the pool handed its dead port to the proxy and answered 502.
// ---------------------------------------------------------------------------
console.log('\nalive across the ways a child can end')
{
  const child = spawnVictim()
  await new Promise(r => setTimeout(r, 250))
  check('running child reads as alive', instance(child).alive === true)
  child.kill('SIGKILL')
  await settle(child)
}
for (const [label, kill] of [
  ['external SIGTERM', (pid) => process.kill(pid, 'SIGTERM')],
  ['external SIGKILL (the OOM shape)', (pid) => process.kill(pid, 'SIGKILL')],
  ['child.kill(), the path stop() uses', (pid, child) => child.kill('SIGTERM')],
]) {
  const child = spawnVictim()
  await new Promise(r => setTimeout(r, 250))
  kill(child.pid, child)
  await settle(child)
  check(`signal death reads as dead: ${label}`, instance(child).alive === false)
}
{
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'])
  await new Promise(r => child.once('exit', () => setTimeout(r, 80)))
  check('clean exit reads as dead', instance(child).alive === false)
}

// ---------------------------------------------------------------------------
// A failed boot reports reh's stderr tail. After a successful boot that tail is
// the only thing reh says, so a crash that does not carry it leaves a signal
// number and nothing else. SIGTERM is the routine stop, so it stays quiet.
// ---------------------------------------------------------------------------
console.log('\nexit reporting carries the stderr tail')
{
  const noise = 'boom: extension host could not start\n'
  const run = async (code, signal) => {
    const lines = []
    const child = new (await import('node:events')).EventEmitter()
    child.stderr = new (await import('node:events')).EventEmitter()
    child.stderr.setEncoding = () => {}
    child.exitCode = null
    child.killed = false
    child.signalCode = null
    instance(child, m => lines.push(m))
    child.stderr.emit('data', noise)
    child.emit('exit', code, signal)
    return lines[0] ?? ''
  }
  check('SIGTERM stays quiet', !(await run(null, 'SIGTERM')).includes('boom:'))
  check('crash carries the tail', (await run(null, 'SIGSEGV')).includes('boom:'))
  check('non-zero exit carries the tail', (await run(1, null)).includes('boom:'))
}

// ---------------------------------------------------------------------------
// The whole point: an instance killed outside stop() must be replaced, not
// reused. Reusing it is a 502; waiting for its 'exit' event a second time —
// which already fired — used to hang the tab forever, which is worse.
// ---------------------------------------------------------------------------
console.log('\npool recovers an instance killed outside stop()')
{
  const folder = await mkdtemp(join(tmpdir(), 'dsh-pool-test-'))
  await writeFile(join(folder, 'a.txt'), 'hello\n')
  const lines = []
  const pool = new RehPool({ rehDir: REH_DIR, stateDir: await mkdtemp(join(tmpdir(), 'dsh-pool-state-')), log: m => lines.push(m) })
  const starts = () => lines.filter(l => l.startsWith('starting reh')).length

  const first = await pool.endpoint(folder)
  check('first endpoint boots an instance', first.alive === true && starts() === 1)

  process.kill(first.child.pid, 'SIGTERM')
  await settle(first.child)
  check('the killed instance reads as dead', first.alive === false)

  const before = starts()
  const second = await pool.endpoint(folder)
  check('a replacement is started rather than reused', starts() > before)
  check('the replacement listens on a new port', second.port !== first.port)
  check('the replacement is alive', second.alive === true)

  await pool.stopAll()
}

// ---------------------------------------------------------------------------
// The user's data has to outlive the instance that wrote it.
//
// reh's --server-data-dir is where installed extensions land and --user-data-dir
// is where workspace state and history land. Both used to be created under a
// per-instance temporary directory, which stop() then deleted — so restarting reh
// opened an empty editor and erased whatever had been installed. The assertion
// that matters is the second one: a replacement must point at the *same* paths,
// not merely at a directory that happens to still exist.
// ---------------------------------------------------------------------------
console.log("\nthe user's data survives the instance that wrote it")
{
  const folder = await mkdtemp(join(tmpdir(), 'dsh-state-folder-'))
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-state-dir-'))
  const extensions = join(stateDir, 'server-data', 'extensions')
  await mkdir(extensions, { recursive: true })
  await writeFile(join(extensions, 'installed-by-the-user'), 'x')

  const pool = new RehPool({ rehDir: REH_DIR, stateDir, log: () => {} })
  const first = await pool.endpoint(folder)
  const serverData = join(stateDir, 'server-data')
  check('the instance is told to use the pool\'s state directory',
    first.child.spawnargs.includes(serverData) && first.child.spawnargs.includes(join(stateDir, 'user-data')))
  check('the scratch directory is not where the data lives',
    first.scratchDir !== serverData && existsSync(first.scratchDir))

  const scratch = first.scratchDir
  process.kill(first.child.pid, 'SIGTERM')
  await settle(first.child)
  const second = await pool.endpoint(folder)
  check('the replacement uses the same state directory',
    second.child.spawnargs.includes(serverData) && second.child.spawnargs.includes(join(stateDir, 'user-data')))
  check('what the user installed is still there', existsSync(join(extensions, 'installed-by-the-user')))
  check('the stopped instance\'s scratch directory is gone', !existsSync(scratch))

  await pool.stopAll()
  check('stopping the pool leaves the state directory alone', existsSync(extensions))
}

console.log(failed === 0 ? '\nall passed' : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)