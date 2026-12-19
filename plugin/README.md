# @januory/dsh-vscode

English | [中文](README.zh.md)

Embeds the **full VS Code web client** in the dsh right Sidebar. The tab opens a `reh-web` (VS Code Server) instance that already has the Session's workspace open.

The plugin runs a reh-web server but does not ship one; see the [repository README](https://github.com/januory/dsh-vscode) for how to build the package it runs.

## Layout

| File | Half | Responsibility |
|---|---|---|
| `index.js` | Host | Validates config, serves the one endpoint route, owns the reh pool |
| `reh-pool.mjs` | Host | One reh process per canonical folder: lazy start, token, hard shutdown |
| `reh-proxy.mjs` | Host | Carries HTTP and WebSocket between dsh's `/__vscode__` prefix and reh |
| `client.js` | Browser | Sidebar tab type, guide entry, iframe body |
| `cordis.patch.yml` | — | The bundle layer, applied when a profile lists this package |
| `overlay.local.yml` | — | Test overlay, in the repository but not in the tarball |

## Configuration

| Key | Default | What it does |
|---|---|---|
| `rehDir` | `DSH_VSCODE_REH_DIR` | Where the reh-web package lives |
| `stateDir` | `DSH_VSCODE_STATE_DIR`, else `~/.dsh/vscode-web` | Where extensions, workspace state and file history accumulate |
| `defaultFolder` | — | Folder to open when a request names none |
| `idleTimeoutMs` | `1800000` | How long an instance with no attached browser may sit quiet before it is stopped |

## License

[MIT](https://github.com/januory/dsh-vscode/blob/main/LICENSE)