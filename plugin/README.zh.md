# @januory/dsh-vscode

[English](README.md) | 中文

把**完整的 VS Code Web 客户端**嵌进 dsh 的右侧边栏。页签打开的是一个 `reh-web`（VS Code Server）实例，并且已经打开了当前 Session 的工作区。

插件会运行一个 reh-web 服务，但本身不带；要运行的包怎么构建，见[仓库 README](https://github.com/januory/dsh-vscode)。

## 文件构成

| 文件 | 端 | 职责 |
|---|---|---|
| `index.js` | 宿主 | 校验配置、提供唯一那个 endpoint 路由、持有 reh 进程池 |
| `reh-pool.mjs` | 宿主 | 每个规范化目录一个 reh 进程：惰性启动、令牌、强制关闭 |
| `reh-proxy.mjs` | 宿主 | 在 dsh 的 `/__vscode__` 前缀和 reh 之间转发 HTTP 与 WebSocket |
| `client.js` | 浏览器 | 侧边栏页签类型、引导入口、iframe 主体 |
| `cordis.patch.yml` | — | bundle 层，profile 里列了这个包时应用 |
| `overlay.local.yml` | — | 测试用的 overlay，只在仓库里、不在 tarball 里 |

## 配置

| 配置项 | 默认值 | 作用 |
|---|---|---|
| `rehDir` | `DSH_VSCODE_REH_DIR` | reh-web 包所在的位置 |
| `stateDir` | `DSH_VSCODE_STATE_DIR`，否则 `~/.dsh/vscode-web` | 扩展、工作区状态和文件历史的累积位置 |
| `defaultFolder` | — | 请求没有指明目录时的默认目录 |
| `idleTimeoutMs` | `1800000` | 没有浏览器连接的实例可以静默多久才会被停掉 |

## 许可证

[MIT](https://github.com/januory/dsh-vscode/blob/main/LICENSE)