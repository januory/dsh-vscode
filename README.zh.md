# dsh-vscode

[English](README.md) | 中文

一个 [dsh](https://github.com/deepseek-ai/deepseek-harness) 插件，把**完整的 VS Code Web 客户端**嵌进 dsh 的右侧边栏。

打开页签会启动一个 `reh-web` 服务，并且已经指向当前 Session 的工作目录，所以工作区自己就打开了。

## 运行

### 安装插件

```sh
dsh plugin --profile web add @januory/dsh-vscode
```

### 构建 reh-web 包

插件会运行一个 reh-web 服务，但本身不带。

```sh
git clone --recurse-submodules https://github.com/januory/dsh-vscode.git
cd dsh-vscode

# 本仓库用 npm；VS Code 是子模块，用 pnpm。
npm install
cd vscode && pnpm install

# 服务端 bundle，然后是它要链接的内置扩展。
BUILD_SOURCEVERSION=$(git rev-parse HEAD) \
  node build/next/index.ts bundle --out out-vscode-web-sw --target server-web --nls
pnpm run gulp transpile-extensions
cd ..

# 把上面两样组装成 ./reh-pkg。
node scripts/assemble-reh.mjs
```

把 `rehDir` 指向产物，或者导出 `DSH_VSCODE_REH_DIR`。其余配置和页签的打开方式见 [`plugin/README.md`](plugin/README.zh.md)。

## 开发

`node tools/test-reh-pool.mjs` 运行 reh 进程池的测试，不需要 dsh，也不需要浏览器。

要发布的话，修改 `plugin/package.json` 里的 `version`，提交到 `main`，然后运行 **release** workflow。它不接受输入，需要仓库 Secret `NPM_TOKEN`。

## 许可证

[MIT](LICENSE)