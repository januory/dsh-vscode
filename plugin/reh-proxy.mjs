/**
 * Reverse-proxy dsh's `/__vscode__` prefix onto a local reh instance.
 *
 * The browser must never reach reh directly. reh binds loopback on the machine
 * running dsh, which is a different machine from the browser whenever dsh is
 * reached through a tunnel; a URL naming reh's own port then sends the browser to
 * its *own* loopback, where nothing listens. Serving reh under dsh's origin makes
 * one host answer everything, and works the same locally and through a tunnel.
 *
 * Two reh behaviours make the prefix cheap:
 *
 * - `x-forwarded-prefix` is read per request, so reh renders every URL it
 *   generates — assets, the redirect target, `serverBasePath` — under the prefix.
 *   Nothing here rewrites a byte of HTML.
 * - reh accepts a WebSocket upgrade on any path, so the only constraint is that
 *   dsh's upgrade seat knows the path the workbench will dial, which is
 *   `<prefix>/<product segment>`.
 */
import { request as httpRequest } from 'node:http'

/** The prefix this plugin serves reh under. Also reh's `x-forwarded-prefix` value. */
export const VSCODE_PREFIX = '/__vscode__'

/** Headers that describe one connection, not one request, and must not be copied. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade'])

/**
 * The interface-text table, and the one file in the package whose bytes can change
 * under a URL that does not.
 *
 * Every static path is addressed by commit, and reh answers a built package's
 * static paths with `Cache-Control: public, max-age=31536000`. Upstream is right
 * about its own builds — `CacheControl.NO_EXPIRY` is named for the assumption
 * rather than for what it sends, and the assumption holds because the commit moves
 * whenever the bytes do. A package assembled from a checkout breaks it:
 * `assemble-reh.mjs --language-pack` writes a translated table over the build's
 * English one under the same commit. Left alone the browser keeps the copy it
 * already holds for a year, and a rebuild never reaches it — the workbench comes
 * up in the old language while everything served through the HTML, the product
 * configuration among them, is already current, which reads as a package that is
 * half updated.
 */
const TRANSLATED_TABLE = '/out/nls.messages.js'

/**
 * The same set minus the two headers an upgrade is made of.
 *
 * Used on both ends of a handshake: `Connection` and `Upgrade` describe the
 * connection being established, and dropping them leaves an upstream seeing a
 * plain GET, or a browser seeing a 101 that names no protocol.
 */
const HOP_BY_HOP_PRESERVING_HANDSHAKE = new Set(['keep-alive', 'proxy-connection', 'transfer-encoding'])

/**
 * Drop the mount prefix from a request target.
 * @param url - the request target as dsh received it.
 * @returns the target reh should see, absolute and prefix-free.
 */
function stripPrefix(url) {
  if (!url) return '/'
  const query = url.indexOf('?')
  const path = query === -1 ? url : url.slice(0, query)
  const rest = path.slice(VSCODE_PREFIX.length)
  const stripped = rest === '' || rest.startsWith('/') ? rest : `/${rest}`
  return query === -1 ? (stripped || '/') : `${stripped || '/'}${url.slice(query)}`
}

/**
 * The path of a request target, without its query.
 * @param target - an absolute, prefix-free request target.
 * @returns everything before the first `?`, or the whole target.
 */
function pathOf(target) {
  const query = target.indexOf('?')
  return query === -1 ? target : target.slice(0, query)
}

/**
 * The forwarding headers that tell reh which origin the browser actually sees.
 *
 * reh builds its remote authority — the host:port inside every `vscode-remote://`
 * URI and every resource URL the workbench fetches — from the first of
 * `x-original-host`, `x-forwarded-host`, `Host` it finds, then rewrites the whole
 * port from `x-forwarded-port` when that is present. Left to `Host` it would name
 * its own loopback port, which no browser can reach through a tunnel; the fetches
 * are then refused by the frame's own CSP and every file fails to open. A tunnel
 * strips the browser's origin before dsh ever sees it, so the caller supplies it.
 *
 * `x-original-host` is set to the same hostname as `x-forwarded-host` because reh
 * reads it first: whatever a proxy in front of dsh put there would otherwise win,
 * and this plugin is the only client reh has, so nothing else's answer is wanted.
 *
 * `x-forwarded-port` is sent only when the origin carries an explicit one: reh
 * replaces the authority's whole port with it, so sending a default would turn
 * `example.com` into `example.com:443` for no benefit. With neither header the
 * authority keeps no port, which is right for a default-port origin.
 * @param origin - the origin the browser used, or undefined when nothing said.
 * @returns header entries to merge into the upstream request.
 */
function forwardedHeaders(origin) {
  if (typeof origin !== 'string' || origin === '') return {}
  let url
  try {
    url = new URL(origin)
  } catch {
    return {}
  }
  const headers = { 'x-original-host': url.hostname, 'x-forwarded-host': url.hostname }
  if (url.port !== '') headers['x-forwarded-port'] = url.port
  return headers
}

/**
 * Copy an incoming request's headers for one hop upstream.
 *
 * `keepUpgrade` exists because `Connection: Upgrade` and `Upgrade: websocket` are
 * hop-by-hop for an ordinary request but *are* the handshake for this one: dropping
 * them leaves the upstream seeing a plain GET, never emitting its own `upgrade`
 * event, and the browser waiting on a response that cannot come.
 * @param headers - the inbound headers.
 * @param host - the `Host` value reh should see.
 * @param options - `keepUpgrade` for a handshake, `forwarded` for the origin reh
 *   should name as its own authority.
 * @returns a fresh header object safe to hand to `http.request`.
 */
function upstreamHeaders(headers, host, { keepUpgrade = false, forwarded = {} } = {}) {
  const dropped = keepUpgrade ? HOP_BY_HOP_PRESERVING_HANDSHAKE : HOP_BY_HOP
  const copied = {}
  for (const [name, value] of Object.entries(headers)) {
    if (dropped.has(name.toLowerCase())) continue
    copied[name] = value
  }
  copied.host = host
  // reh derives its base path from this header on every request, which is what
  // keeps its generated URLs inside the mount.
  copied['x-forwarded-prefix'] = VSCODE_PREFIX
  return { ...copied, ...forwarded }
}

/**
 * Forward one HTTP request to a reh instance and pipe the response back.
 *
 * Both directions stream, so the 50 MB workbench bundle is never buffered.
 * @param options - the instance to reach and the exchange to carry.
 */
export function proxyRequest({ instance, req, res }) {
  instance.touch()
  const host = `127.0.0.1:${instance.port}`
  const upstream = httpRequest({
    host: '127.0.0.1',
    port: instance.port,
    method: req.method,
    path: stripPrefix(req.url),
    headers: upstreamHeaders(req.headers, host, { forwarded: forwardedHeaders(instance.origin) }),
  }, upstreamResponse => {
    const headers = {}
    for (const [name, value] of Object.entries(upstreamResponse.headers)) {
      if (HOP_BY_HOP.has(name.toLowerCase())) continue
      headers[name] = value
    }
    if (pathOf(stripPrefix(req.url)).endsWith(TRANSLATED_TABLE)) {
      headers['cache-control'] = 'no-store'
    }
    res.writeHead(upstreamResponse.statusCode ?? 502, headers)
    upstreamResponse.pipe(res)
  })
  upstream.on('error', error => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(`reh is not answering: ${error.message}`)
  })
  req.on('aborted', () => upstream.destroy())
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
}

/**
 * Forward one WebSocket upgrade to a reh instance and splice the two sockets.
 *
 * dsh's upgrade seat matches an exact path, so the caller must have registered
 * this instance's workbench path; reh itself accepts an upgrade anywhere.
 * @param options - the instance to reach and the upgrade to carry.
 */
export function proxyUpgrade({ instance, req, socket, head }) {
  // Attached before the handshake is sent, because a handshake that never
  // completes has still borrowed the instance meanwhile. Released exactly once,
  // from whichever end fails first.
  instance.attach()
  let released = false
  const release = () => {
    if (released) return
    released = true
    instance.detach()
  }
  socket.once('close', release)
  socket.once('error', release)

  const host = `127.0.0.1:${instance.port}`
  const upstream = httpRequest({
    host: '127.0.0.1',
    port: instance.port,
    method: req.method ?? 'GET',
    path: stripPrefix(req.url),
    headers: upstreamHeaders(req.headers, host, { keepUpgrade: true, forwarded: forwardedHeaders(instance.origin) }),
  })

  upstream.on('upgrade', (upstreamResponse, upstreamSocket, upstreamHead) => {
    const lines = ['HTTP/1.1 101 Switching Protocols']
    for (const [name, value] of Object.entries(upstreamResponse.headers)) {
      if (HOP_BY_HOP_PRESERVING_HANDSHAKE.has(name.toLowerCase())) continue
      lines.push(`${name}: ${value}`)
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`)
    // Data the client sent alongside the upgrade belongs to reh, and precedes
    // anything the pipe will carry.
    if (head?.length) upstreamSocket.write(head)
    if (upstreamHead?.length) socket.write(upstreamHead)
    upstreamSocket.pipe(socket)
    socket.pipe(upstreamSocket)
    const teardown = () => { upstreamSocket.destroy(); socket.destroy() }
    // Once spliced, the browser owns the instance for as long as this socket
    // lives; the 'close' below is what finally releases it.
    upstreamSocket.on('close', teardown)
    upstreamSocket.on('error', teardown)
    socket.on('close', teardown)
    socket.on('error', teardown)
  })

  upstream.on('error', () => socket.destroy())
  socket.on('error', () => upstream.destroy())
  upstream.end()
}