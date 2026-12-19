/**
 * Browser half of the VS Code embedding: one right-Sidebar tab whose body is the
 * full VS Code workbench in an iframe.
 *
 * The body asks the Host for an endpoint on first mount. The Host starts a reh-web
 * server already pointed at this Session's working directory and answers with a
 * path under dsh's own origin plus that server's connection token, so the workbench
 * opens the folder by itself — no folder picker, no path typed by anyone.
 *
 * The Host serves reh under `/__vscode__` rather than handing out reh's own
 * port. reh binds loopback on the machine running dsh, which is not the browser's
 * machine when dsh is reached through a tunnel; a URL naming reh's port would send
 * the browser to its own loopback and fail. Under one origin the frame is
 * same-origin, so reh's token cookie is an ordinary first-party cookie.
 */
// The module-table id is the npm package name. dsh indexes client modules by the
// name the profile installed them under, so this string has to track
// `package.json`'s `name` exactly — a mismatch surfaces at boot as the module
// never appearing in the table.
window.__ModuleLoader__.load({
  id: '@januory/dsh-vscode',
  meta() {
    return {
      stylesheets: {
        'vscode.css': {
          text: () => `
[data-dsh-vscode] { display: flex; flex-direction: column; width: 100%; height: 100%; min-height: 0; }
[data-dsh-vscode] > iframe { flex: 1 1 auto; width: 100%; min-height: 0; border: 0; display: block; background: #1e1e1e; }
[data-dsh-vscode-state] { display: flex; flex-direction: column; gap: 8px; align-items: flex-start; padding: 16px; font-size: 13px; line-height: 1.5; }
[data-dsh-vscode-state] code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; word-break: break-all; }
[data-dsh-vscode-state] button { cursor: pointer; }
`,
        },
      },
    }
  },
  factory(require) {
    const { createElement: h, useCallback, useEffect, useState } = require('react')

    /**
     * The guide capsule's glyph, or nothing.
     *
     * A missing icon degrades to the guide's own cube placeholder, so a primitive
     * this build does not ship must not take the whole tab down with it. The glyph
     * is a neutral code mark rather than VS Code's own logo, which is a trademark
     * of Microsoft and not ours to ship.
     */
    let CodeGlyph
    try {
      CodeGlyph = require('@deepseek-ai/dsh-client-ui-primitives/client').IconCodeOutlineRegular
    } catch {
      CodeGlyph = undefined
    }

    /**
     * A Session's directory from a list snapshot: the projected `workingDirectory`
     * first, then the row's own projection values, then the header's cwd.
     *
     * Inlined rather than imported. dsh publishes no module-table row for
     * `@deepseek-ai/dsh-api-session-controller/client/directories`, so a `require`
     * of it fails at boot with "missed the module table"; that module's own header
     * asks client plugins to inline it, and it is pure reads over a snapshot.
     * @param state - the sessions list snapshot.
     * @param sessionId - the Session whose directory is selected.
     * @returns the directory, or undefined for an unknown row.
     */
    const projectedString = (values, key) => {
      if (values === undefined) return undefined
      const value = Reflect.get(values, key)
      return typeof value === 'string' ? value : undefined
    }
    const selectSessionDirectory = (state, sessionId) => projectedString(state.projectionsBySession[sessionId]?.values, 'workingDirectory')
      ?? projectedString(state.byId[sessionId]?.projectionValues, 'workingDirectory')
      ?? state.byId[sessionId]?.cwd

    /** The tab type's identity, and the key its body registers under. */
    const VSCODE_ID = '@januory/dsh-vscode'
    /** The tab type's discriminator: what `openTab` names and what the guide opens. */
    const VSCODE_KIND = 'vscode'
    /** The Host route that trades a Session folder for a ready reh endpoint. */
    const ENDPOINT_ROUTE = '/__vscode__/endpoint'

    /**
     * Ask the Host for a reh endpoint already opened on one folder.
     *
     * The browser's own origin travels with the request because the Host has no
     * other way to learn it. reh builds every `vscode-remote://` authority and
     * every resource URL from the request's host, and a tunnel strips `Host`,
     * `Origin` and `Referer` before they reach dsh — so the one party that can
     * name the real origin is the browser.
     * @param folder - the Session's working directory.
     * @param signal - aborts the call when the tab goes away.
     * @returns the endpoint URL and its connection token.
     */
    async function requestEndpoint(folder, signal) {
      const response = await fetch(ENDPOINT_ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder, origin: location.origin }),
        signal,
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new Error(`the Host answered ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`)
      }
      const { url, token } = await response.json()
      // reh exchanges `tkn` for its `vscode-tkn` cookie and strips it from the URL.
      return `${url}?tkn=${encodeURIComponent(token)}`
    }

    /**
     * The VS Code tab body.
     * @param props - composed slot props, including the framework's session hooks.
     * @returns the workbench frame, or the state that stands in for it.
     */
    function VsCodeBody(props) {
      const { useTabInfo, sessionId, useSessions } = props
      const { tab } = useTabInfo()
      // The Session's working directory: the folder reh opens without asking anyone.
      const cwd = useSessions(sessions => selectSessionDirectory(sessions, sessionId))
      const [state, setState] = useState({ phase: 'starting' })

      const start = useCallback((folder) => {
        setState({ phase: 'starting' })
        const controller = new AbortController()
        requestEndpoint(folder, controller.signal).then(
          src => setState({ phase: 'ready', src }),
          error => {
            if (!controller.signal.aborted) setState({ phase: 'failed', message: String(error?.message ?? error) })
          },
        )
        return () => controller.abort()
      }, [])

      // Restart whenever the Session's directory changes; `tab.signal` covers the
      // record disappearing or this plugin unloading.
      useEffect(() => {
        if (!cwd) {
          setState({ phase: 'nofolder' })
          return undefined
        }
        return start(cwd)
      }, [cwd, start, tab.signal])

      if (state.phase === 'ready') {
        return h('div', { 'data-dsh-vscode': '' },
          h('iframe', {
            src: state.src,
            title: 'VS Code',
            allow: 'clipboard-read; clipboard-write',
          }))
      }

      if (state.phase === 'failed') {
        return h('div', { 'data-dsh-vscode': '', 'data-dsh-vscode-state': '' },
          h('strong', null, 'VS Code could not start'),
          h('code', null, state.message),
          h('button', { type: 'button', onClick: () => start(cwd) }, 'Retry'))
      }

      if (state.phase === 'nofolder') {
        return h('div', { 'data-dsh-vscode': '', 'data-dsh-vscode-state': '' },
          h('strong', null, 'No workspace directory'),
          h('span', null, 'This Session has no working directory, so there is no folder to open.'))
      }

      return h('div', { 'data-dsh-vscode': '', 'data-dsh-vscode-state': '' },
        h('strong', null, 'Starting VS Code'),
        h('span', null, cwd ? `Opening ${cwd}` : 'Asking the Host for a workspace'))
    }

    return {
      inject: ['sidebarRightTabs', 'slots'],
      apply(ctx) {
        // Stage one: what the type IS. `extension` outranks every shipped viewer.
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: VSCODE_ID,
          kind: VSCODE_KIND,
          priority: 'extension',
          title: () => 'VS Code',
          guide: [{
            id: `${VSCODE_ID}:open`,
            order: 90,
            title: () => 'VS Code',
            description: () => 'Open this workspace in the full editor',
            ...(CodeGlyph === undefined ? {} : { icon: CodeGlyph }),
          }],
        }), 'vscode tab type')

        // Stage two: the body every tab of this type dispatches to.
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: VSCODE_ID },
          VsCodeBody,
        )), 'vscode body')
      },
    }
  },
})