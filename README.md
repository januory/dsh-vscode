# dsh-vscode

English | [中文](README.zh.md)

A [dsh](https://github.com/deepseek-ai/deepseek-harness) plugin that embeds the **full VS Code web client** in the dsh right sidebar.

Opening the tab starts a `reh-web` server already pointed at the current Session's working directory, so the workspace opens by itself.

## Run

### Install the plugin

```sh
dsh plugin --profile web add @januory/dsh-vscode
```

### Build a reh-web package

The plugin runs a reh-web server but does not ship one.

```sh
git clone --recurse-submodules https://github.com/januory/dsh-vscode.git
cd dsh-vscode

# This repository uses npm; VS Code, which is a submodule, uses pnpm.
npm install
cd vscode && pnpm install

# The server bundle, then the built-in extensions it links.
BUILD_SOURCEVERSION=$(git rev-parse HEAD) \
  node build/next/index.ts bundle --out out-vscode-web-sw --target server-web --nls
pnpm run gulp transpile-extensions
cd ..

# Assembles ./reh-pkg from the two.
node scripts/assemble-reh.mjs
```

Point `rehDir` at the result, or export `DSH_VSCODE_REH_DIR`. [`plugin/README.md`](plugin/README.md) covers the rest of the configuration and how a tab opens.

## Development

`node tools/test-reh-pool.mjs` runs the reh pool's test; it needs no dsh and no browser.

To publish, bump `version` in `plugin/package.json`, commit it to `main`, and run the **release** workflow. It takes no inputs and needs an `NPM_TOKEN` repository secret.

## License

[MIT](LICENSE)