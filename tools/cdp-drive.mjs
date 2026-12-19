/**
 * Drive a Chrome tab over the DevTools protocol from plain Node.
 *
 * Used to verify the dsh UI where a human would click: open a Session, reveal the
 * right Sidebar, and report what the page actually logged. Node's global WebSocket
 * is enough for CDP, so this needs no dependency.
 *
 *   node cdp-drive.mjs <url> <script.mjs> [out.png]
 *
 * The second argument is a module exporting `async ({ send, evalJs, log }) => {}`,
 * where `evalJs` runs an expression in the page and returns its JSON value.
 */
import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = 9333
const PROFILE = '/tmp/cdp-drive-profile'

/** Start Chrome with a remote debugging endpoint and wait for it to answer. */
async function launchChrome(url) {
  const child = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-sandbox',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--window-size=1680,1050',
    '--no-first-run', '--no-default-browser-check',
    url,
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  child.stderr.on('data', () => {})
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/version`)
      if (response.ok) return child
    } catch {
      // Not up yet.
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  child.kill()
  throw new Error('Chrome did not open a debugging endpoint')
}

/** The first page target's websocket URL. */
async function pageTarget() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()
    const page = targets.find(target => target.type === 'page' && target.webSocketDebuggerUrl)
    if (page) return page.webSocketDebuggerUrl
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  throw new Error('no page target')
}

const child = await launchChrome('about:blank')
try {
  const socket = new WebSocket(await pageTarget())
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })

  let nextId = 0
  const pending = new Map()
  const consoleLines = []
  const exceptions = []

  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.id !== undefined) {
      const entry = pending.get(message.id)
      if (!entry) return
      pending.delete(message.id)
      if (message.error) entry.reject(new Error(`${message.error.message}`))
      else entry.resolve(message.result)
      return
    }
    const { method, params } = message
    if (method === 'Runtime.consoleAPICalled') {
      consoleLines.push(`${params.type}: ${params.args.map(a => a.value ?? a.description ?? a.type).join(' ')}`)
    } else if (method === 'Runtime.exceptionThrown') {
      const detail = params.exceptionDetails
      exceptions.push(`${detail.exception?.description ?? detail.text} @ ${detail.url ?? '?'}`)
    } else if (method === 'Log.entryAdded' && params.entry.level === 'error') {
      consoleLines.push(`log.error: ${params.entry.text}`)
    }
  })

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })

  const evalJs = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result?.value
  }

  await send('Runtime.enable')
  await send('Log.enable')
  await send('Page.enable')

  const url = process.argv[2]
  const scriptPath = process.argv[3]
  const outPath = process.argv[4]

  await send('Page.navigate', { url })
  await new Promise(resolve => setTimeout(resolve, 12_000))

  const script = await import(scriptPath)
  await script.default({ send, evalJs, consoleLines, exceptions, wait: ms => new Promise(resolve => setTimeout(resolve, ms)) })

  if (outPath) {
    const { data } = await send('Page.captureScreenshot', { format: 'png' })
    await writeFile(outPath, Buffer.from(data, 'base64'))
    console.log(`screenshot: ${outPath}`)
  }

  console.log('\n--- console ---')
  for (const line of consoleLines) console.log(line)
  console.log('\n--- exceptions ---')
  for (const line of exceptions) console.log(line)
  if (consoleLines.length === 0 && exceptions.length === 0) console.log('(none)')

  socket.close()
} finally {
  child.kill()
}