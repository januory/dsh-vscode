#!/usr/bin/env node
/**
 * Assemble the `reh-web` package the dsh plugin runs.
 *
 * The plugin needs a directory that looks like a VS Code Server distribution —
 * `out/server-main.js`, `product.json`, `package.json`, a resolvable
 * `node_modules` — and no such directory ships from anywhere. This builds one out
 * of the `vscode` submodule and the server bundle produced from it.
 *
 * Every input is derived, so nothing here is authored and nothing goes stale:
 *
 * | output            | source                                              |
 * |-------------------|-----------------------------------------------------|
 * | `out/`            | copy of the server build                            |
 * | `package.json`    | copy of the submodule's `remote/package.json`       |
 * | `product.json`    | the submodule's `product.json`, plus the commit     |
 * | `node_modules`    | symlink to the submodule's `remote/node_modules`    |
 * | `extensions`      | symlink to the submodule's `extensions`             |
 *
 * The extensions come from the submodule, not from the web client build, and that
 * is deliberate. The web build emits a browser bundle per extension and rewrites
 * `main` to a node path it never produces, so every extension that declares one
 * fails to activate — and `github-authentication` among them, which takes the
 * whole provider down with it. The submodule's tree has both halves once
 * `pnpm run gulp transpile-extensions` has run, so `checkExtensionEntries` below
 * refuses to assemble against a tree that has not.
 *
 * The commit deserves the attention. The workbench carries its product config
 * **baked into the browser bundle** and dials `<mount>/<quality>-<commit>`; reh
 * serves everything under the segment its own `product.json` names. Upstream's
 * `product.json` has no commit — the build injects one — so a hand-assembled
 * package can easily end up without it, and then the two halves disagree: the
 * workbench dials a path nothing serves and the tab never connects. Reading the
 * values back out of the bundle that was just built is what keeps them together,
 * and it keeps working across a rebuild that moves the submodule.
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { cp, lstat, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The repository this script lives in, two levels up from `scripts/`. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Read one command-line option.
 * @param name - the option name, without its dashes.
 * @param fallback - the default.
 * @returns the value, or the default.
 */
function option(name, fallback) {
  const flag = `--${name}`
  const index = process.argv.indexOf(flag)
  return index !== -1 && process.argv[index + 1] ? resolve(process.argv[index + 1]) : fallback
}

/**
 * Read a command-line flag that takes no value.
 * @param name - the flag name, without its dashes.
 * @returns whether the flag was passed.
 */
function hasFlag(name) {
  return process.argv.includes(`--${name}`)
}

/**
 * Refuse to assemble over a package a reh is already running from.
 *
 * The assembly replaces `out` outright. A reh that is already up keeps executing
 * from the directory being replaced, and Node keeps the modules it has loaded, so
 * the process does not die — it goes on answering from a tree it no longer owns.
 * That does not fail loudly at the time: it turns into a catch-all 404 on every
 * static path later, with nothing in the log to say the tree moved. The plugin
 * starts each reh with the package as its working directory, so the working
 * directory is the signal worth checking.
 * @param out - the package about to be replaced.
 * @throws when a process is running from it and `--force` was not passed.
 */
function refuseIfInUse(out) {
  let listing
  try {
    listing = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fpcn'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    // lsof exits non-zero when it matched nothing, and is missing on some systems.
    // Neither is a reason to refuse the build; the check is a safety net, not a gate.
    return
  }
  // lsof reports the working directory with symlinks resolved — `/private/tmp` for
  // `/tmp` on macOS — so both sides have to be resolved before they can be compared.
  const target = realpathSync(out)
  const busy = new Map()
  let pid = ''
  for (const line of listing.split('\n')) {
    if (line.startsWith('p')) pid = line.slice(1)
    else if (line.startsWith('n')) {
      let cwd
      // A process can hold a working directory that has since been removed; that one
      // is not running this package whatever it resolves to, so a failed read skips it.
      try { cwd = realpathSync.native(resolve(line.slice(1))) } catch { continue }
      if (cwd === target) busy.set(pid, true)
    }
  }
  if (busy.size === 0) return
  const who = [...busy.keys()].join(', ')
  if (!hasFlag('force')) {
    throw new Error(
      `${out} is the working directory of ${who}.\n`
      + 'Assembling replaces out/ underneath them, which leaves those processes serving a\n'
      + 'tree that no longer exists. Stop the dsh sessions using it first, or pass --force\n'
      + 'to assemble anyway and restart them afterwards.',
    )
  }
  console.warn(`${out} is the working directory of ${who}; they will keep serving the tree being replaced until they are restarted`)
}

/**
 * Refuse to continue when a path the assembly cannot do without is missing.
 *
 * Every one of these is a build product rather than a repository file, so the
 * message says what to go and produce instead of failing later with ENOENT from
 * somewhere inside a copy.
 * @param path - the path that must exist.
 * @param what - what it is, for the message.
 */
function requirePath(path, what) {
  if (!existsSync(path)) {
    throw new Error(`missing ${what}: ${path}\nProduce it first — see the build steps in README.md.`)
  }
}

/**
 * Refuse to continue when the marketplace signature verifier cannot be reached.
 *
 * `@vscode/vsce-sign` is the one runtime module reh imports that the source tree
 * does not carry and the submodule's dependencies do not declare: it ships only in
 * Microsoft's official builds. Without it the import in
 * `extensionSignatureVerificationService` fails, verification reports nothing at
 * all, and the install is then refused with *"Signature verification was not
 * executed."* — a message that names neither the missing module nor its cause, and
 * which is what makes this worth checking here rather than leaving to a user who
 * has no way to read it.
 *
 * It returns the package *directory* rather than the module's entry file, because
 * that is what assemble() links and what the module then measures itself against:
 * `main.js` builds the binary's path as `__dirname/../bin/vsce-sign`. `bin/` is
 * copied in by the package's own postinstall, so a tree installed with
 * `--ignore-scripts` is present and inert — it resolves, loads, and then finds no
 * binary to shell out to. Both gaps are checked here because both fail the same
 * invisible way.
 *
 * @returns the path of the package directory, for the link assemble() puts in the package.
 */
function requireSignatureVerifier() {
  let dir
  try {
    // package.json is the subpath that names the directory; resolving the module
    // itself would name src/main.js instead.
    dir = dirname(createRequire(join(REPO, 'package.json')).resolve('@vscode/vsce-sign/package.json'))
  } catch {
    throw new Error(
      'this repository has no @vscode/vsce-sign, so installing an extension from the\n'
      + 'marketplace would be refused with "Signature verification was not executed."\n'
      + 'Run `npm install` in the repository root.',
    )
  }
  if (!existsSync(join(dir, 'bin', 'vsce-sign')) && !existsSync(join(dir, 'bin', 'vsce-sign.exe'))) {
    throw new Error(
      `${dir} has no bin/vsce-sign, so the verifier would load and then fail to find\n`
      + 'the binary it shells out to. Its postinstall copies that binary in, and\n'
      + '--ignore-scripts skips postinstall. Run: npm rebuild @vscode/vsce-sign',
    )
  }
  return dir
}

/**
 * Extensions whose bundle this repository cannot produce.
 *
 * `copilot` is copilot-chat. Its `dist/` holds only wasm and tokenizer assets;
 * the JavaScript comes from Microsoft's own pipeline through
 * `packageCopilotExtensionStream`, and it is not in the `transpile-extensions`
 * list, so no command available here will ever produce it. Demanding it would
 * make the check fail permanently for a reason nobody can act on — which is how
 * a guard ends up being ignored.
 */
const UNBUILDABLE_EXTENSIONS = new Set(['copilot'])

/**
 * The marketplace this package installs from.
 *
 * The submodule's `product.json` has no `extensionsGallery` and is not allowed to:
 * `build/hygiene.ts` fails the build if the key is present, because Microsoft's
 * release pipeline injects it into the published product. A package assembled from
 * a source checkout therefore has no gallery at all, and
 * `ExtensionGalleryManifestService` reports the marketplace as unavailable — search
 * finds nothing and nothing can be installed, language packs included.
 *
 * Only the endpoints that were checked against the live service are named here.
 * The canonical block also carries `controlUrl` (Spectrum feature flags, answered
 * 404) and `nlsBaseUrl` (a host that does not resolve), and every consumer of both
 * guards on the value being present, so they are left out rather than guessed at.
 * `accessScopes` and `accessSKUs` are left out too: they open the Microsoft-account
 * marketplace path, which nothing here signs into.
 */
const EXTENSIONS_GALLERY = {
  serviceUrl: 'https://marketplace.visualstudio.com/_apis/public/gallery',
  itemUrl: 'https://marketplace.visualstudio.com/items',
  publisherUrl: 'https://marketplace.visualstudio.com/publishers',
  resourceUrlTemplate: 'https://<publisher>.gallery.vsassets.io/_apis/public/gallery/publisher/<publisher>/extension/<name>/<version>/assetbyname/{assetName}',
  extensionUrlTemplate: 'https://<publisher>.gallery.vsassets.io/_apis/public/gallery/publisher/<publisher>/extension/<name>/<version>/assetbyname/Microsoft.VisualStudio.Services.VsixManifest',
}

/**
 * Whether a manifest entry point actually resolves on disk.
 *
 * Node fills in an extension when it resolves `main`, so a bare `existsSync`
 * reports every extensionless entry as missing and the count looks worse than it
 * is. This does what the loader does.
 * @param base - the extension's directory.
 * @param spec - the `main` or `browser` value, a path or a map of them.
 * @returns whether something is there to load.
 */
function entryResolves(base, spec) {
  if (!spec) return false
  if (typeof spec !== 'string') return Object.values(spec).some(value => entryResolves(base, value))
  const path = join(base, spec)
  return [path, `${path}.js`, `${path}.cjs`, join(path, 'index.js')]
    .some(candidate => { try { return statSync(candidate).isFile() } catch { return false } })
}

/**
 * Refuse to assemble against an extensions tree whose node entries are missing.
 *
 * This is the failure the script exists to prevent, and it is silent at runtime:
 * the workbench loads, the editor works, and eight extensions fail to activate
 * with a `Cannot find module` line in a console nobody opens. Checking here turns
 * that into a message naming the command that fixes it.
 * @param extensions - the submodule's extensions directory.
 */
function checkExtensionEntries(extensions) {
  let declared = 0
  let resolvable = 0
  for (const name of readdirSync(extensions)) {
    if (UNBUILDABLE_EXTENSIONS.has(name)) continue
    const manifest = join(extensions, name, 'package.json')
    if (!existsSync(manifest)) continue
    const { main } = JSON.parse(readFileSync(manifest, 'utf8'))
    if (!main) continue
    declared += 1
    if (entryResolves(join(extensions, name), main)) resolvable += 1
  }
  if (declared === 0 || resolvable === declared) return
  throw new Error(
    `${resolvable}/${declared} extension entry points resolve in ${extensions}. `
    + 'Compile them first: cd vscode && pnpm run gulp transpile-extensions',
  )
}

/**
 * The version and commit the built workbench believes it has.
 *
 * The browser bundle embeds its whole product configuration as one JSON object,
 * and these two fields sit next to each other in it.
 * @param workbench - the built `workbench.js`.
 * @returns the pair.
 * @throws when the bundle does not carry them, since a package built without them
 *   cannot serve the workbench that asks for them.
 */
async function readBundleIdentity(workbench) {
  const text = await readFile(workbench, 'utf8')
  const found = /"version":\s*"([^"]+)",\s*"commit":\s*"([0-9a-f]{7,40})"/.exec(text)
  if (!found) {
    throw new Error(
      `${workbench} carries no version/commit pair.\n`
      + 'The bundler takes the commit from build/lib/getVersion.ts, which reads <repo>/.git/HEAD\n'
      + 'as a file. Since VS Code became a submodule that path is a gitfile, not a directory,\n'
      + 'so the read fails and the build injects no commit. Pass it explicitly:\n'
      + '\n'
      + `  BUILD_SOURCEVERSION=$(git -C ${REPO}/vscode rev-parse HEAD) \\\n`
      + '    node build/next/index.ts bundle --out out-vscode-web-sw --target server-web --nls\n'
      + '\n'
      + 'Rebuilding with it is the fix, not working around this check: the workbench dials\n'
      + '<mount>/<quality>-<commit> from what is baked into the bundle, so the commit here has\n'
      + 'to be the one the bundle was built with. Reading it from git instead would let the\n'
      + 'two halves name different commits, which fails as an unclaimed upgrade and a tab\n'
      + 'that will not connect.',
    )
  }
  return { version: found[1], commit: found[2] }
}

/**
 * Replace a path with a symlink, whatever currently stands there.
 *
 * Links are relative so the package survives a clone at a different path. The
 * base is resolved first: on macOS a path under `/tmp` really lives under
 * `/private/tmp`, and taking the relative distance from the unresolved spelling
 * produces a link that points one directory too high.
 * @param link - the link to create.
 * @param target - what it points at.
 */
async function link(link, target) {
  await rm(link, { recursive: true, force: true })
  const standing = await lstat(link).catch(() => undefined)
  if (standing?.isSymbolicLink()) await rm(link, { force: true })
  const base = await realpath(dirname(link))
  await symlink(relative(base, target), link)
}

/**
 * Translate the workbench's message table and write it where the server will look.
 *
 * The web workbench has exactly one source for its interface text: a script that
 * assigns `globalThis._VSCODE_NLS_MESSAGES`, a flat array indexed by the position
 * each message holds in `out/nls.metadata.json`. `src/vs/nls.ts` returns that global
 * and nothing else, and **nothing under `src/vs` reads a language pack's
 * `translations/main.i18n.json`** — that file is for `@vscode/l10n`, which is the
 * extension side. So installing a language pack puts an entry in the display-language
 * list and changes nothing until something supplies a different table.
 *
 * Upstream supplies it from Microsoft's CDN, keyed by commit:
 * `createNlsUrl` in `webClientServer.ts` builds `<nlsCoreBaseUrl><commit>/<version>/<locale>/nls.messages.js`.
 * That only resolves for commits Microsoft published translations for, and a
 * checkout pinned to `main` has none — verified 404 against the live CDN.
 *
 * The pack does carry the strings, in a shape that lines up: `main.i18n.json` maps
 * module to property to text, and `nls.metadata.json` names each message by the same
 * module and property — the property being either the entry's `key`, or the entry
 * itself when it is a bare string. Flattening `keys` in order and taking the
 * translation where there is one reproduces the array the CDN serves; the first
 * entries came out identical to a published file, which is what fixes the indexing.
 * Untranslated messages keep the English text rather than being dropped, because the
 * array is positional: a hole would shift every message after it.
 *
 * Serving the converted table from the package and pointing `nlsCoreBaseUrl` at it
 * is the other way in, and it does not survive the response headers. Reh
 * interpolates that value into the CSP verbatim
 * (`createWorkbenchContentSecurityPolicy`, `webClientServer.ts:150`), and a
 * path-absolute string is not a valid CSP source, so the browser refuses the entry
 * and logs an error about it. Upstream gets away with it because its value is an
 * absolute https URL; the host a dsh session is reached on is not known until the
 * package is assembled, so no absolute URL can be written here. That leaves the
 * fallback file, `out/nls.messages.js` — the one URL reh always renders correctly,
 * the only one that costs no response header, and the only one that does not depend
 * on which prefix the package is mounted under.
 *
 * The cost is that the language is then fixed at assemble time:
 * `webClientServer.ts:456` consults the locale at all only when `nlsCoreBaseUrl` is
 * set, so the pack's display-language switcher stays inert — which is where it
 * already sits, having no table for this commit to switch to either.
 *
 * @param options - where to read from and where the result goes.
 * @returns what was written, for the summary line.
 */
async function writeTranslation({ serverBuild, out, pack }) {
  // The directory name carries the pack's version, so a stale path is the usual
  // mistake here — and an unpacked VSIX is not something this repository produces,
  // which is why this does not borrow requirePath's advice.
  const manifestPath = join(pack, 'package.json')
  if (!existsSync(manifestPath)) {
    throw new Error(
      `${pack} is not an unpacked language pack: no package.json inside it.\n`
      + 'The directory name carries the pack version — check it is still the one installed.',
    )
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const localization = manifest.contributes?.localizations?.[0]
  if (!localization?.languageId) {
    throw new Error(`${pack} declares no localization; a language pack must contribute one`)
  }
  const core = localization.translations?.find(entry => entry.id === 'vscode')
  if (!core?.path) {
    throw new Error(`${pack} translates no core bundle; only the "vscode" entry feeds the workbench`)
  }

  const metadata = JSON.parse(await readFile(join(serverBuild, 'nls.metadata.json'), 'utf8'))
  const contents = JSON.parse(await readFile(join(pack, core.path), 'utf8')).contents ?? {}
  const translated = []
  let hits = 0
  for (const [module, entries] of Object.entries(metadata.keys)) {
    const packModule = contents[module]
    const messages = metadata.messages[module]
    if (!Array.isArray(messages) || messages.length !== entries.length) {
      throw new Error(`${serverBuild}/nls.metadata.json disagrees with itself about ${module}`)
    }
    entries.forEach((entry, index) => {
      const property = typeof entry === 'string' ? entry : entry.key
      const text = typeof packModule === 'object' ? packModule[property] : undefined
      if (text === undefined) translated.push(messages[index])
      else { hits += 1; translated.push(text) }
    })
  }

  // `WORKBENCH_NLS_FALLBACK_URL` is `${staticRoute}/out/nls.messages.js` and
  // `_handleStatic` joins `staticRoute` onto APP_ROOT, so this is the file behind it.
  // assemble() has already copied the build's own table here; overwriting it is the
  // whole point, so there is nothing to create.
  const file = join(out, 'out', 'nls.messages.js')
  await writeFile(file, `globalThis._VSCODE_NLS_MESSAGES=${JSON.stringify(translated)};\n`)
  return { locale: localization.languageId, hits, total: translated.length, file }
}

/**
 * Fill an extensions directory with one link per extension, minus the ones that
 * cannot be built here.
 *
 * A single symlink to the submodule's tree would ship everything in it, `copilot`
 * among them. That one is copilot-chat: it declares `main: ./dist/extension` and
 * its `dist/` holds only wasm and tiktoken assets, because its JavaScript comes
 * from Microsoft's pipeline and `transpile-extensions` does not produce it. reh
 * scans this directory at runtime rather than trusting the list baked into the
 * bundle, so omitting the link is what keeps 69 MB of assets — and an extension
 * that can never activate — out of the package.
 * @param target - the directory to fill.
 * @param source - the submodule's extensions directory.
 * @returns the names it linked.
 */
async function linkExtensions(target, source) {
  await rm(target, { recursive: true, force: true })
  const standing = await lstat(target).catch(() => undefined)
  if (standing?.isSymbolicLink()) await rm(target, { force: true })
  await mkdir(target, { recursive: true })
  // The links live *inside* target, so the relative path is measured from target
  // itself — not from its parent the way `link` does for a link that stands in
  // for a directory.
  const base = await realpath(target)
  const realSource = await realpath(source)
  const linked = []
  for (const name of readdirSync(source)) {
    if (UNBUILDABLE_EXTENSIONS.has(name)) continue
    if (!existsSync(join(source, name, 'package.json'))) continue
    await symlink(relative(base, join(realSource, name)), join(target, name))
    linked.push(name)
  }
  return linked
}

/**
 * Copy the shell resources the workbench HTML asks for.
 *
 * `build/next/index.ts` has no step for these — the classic reh build does, at
 * `gulpfile.reh.ts`, but the bundler this package is built with does not. So the
 * `<link rel="manifest">`, favicon and icon the workbench serves all 404, and the
 * manifest itself names the icons by a path that is missing too.
 *
 * These go at the package root, not inside `out`. `_handleStatic` in
 * `webClientServer.ts` resolves `/static/X` as `join(APP_ROOT, X)`, and `APP_ROOT`
 * is the package root — the same root reh looks for `extensions/` and
 * `product.json` in. The workbench asks for `/static/resources/server/manifest.json`,
 * so the path has to exist as `<root>/resources/server/manifest.json`. Putting it
 * under `out` is the obvious guess and returns 404.
 * @param out - the assembled package root.
 * @param source - the submodule's `resources/server`.
 * @returns the names copied.
 */
async function linkServerResources(out, source) {
  const names = ['manifest.json', 'favicon.ico', 'code-192.png', 'code-512.png']
  const missing = names.filter(name => !existsSync(join(source, name)))
  if (missing.length > 0) {
    throw new Error(`${source} is missing ${missing.join(', ')}; the workbench asks for them and the bundler does not copy them`)
  }
  const target = join(out, 'resources', 'server')
  await mkdir(target, { recursive: true })
  for (const name of names) {
    await cp(join(source, name), join(target, name))
  }
  return names
}

/**
 * Assemble one reh package.
 * @param options - where the server build is and where the result goes.
 */
async function assemble({ serverBuild, out, languagePack }) {
  requirePath(join(serverBuild, 'server-main.js'), 'the reh server build')
  requirePath(join(REPO, 'vscode', 'remote', 'node_modules'), 'the submodule dependencies')
  const signatureVerifier = requireSignatureVerifier()
  requirePath(join(REPO, 'vscode', 'remote', 'package.json'), 'the submodule remote manifest')
  requirePath(join(REPO, 'vscode', 'product.json'), 'the submodule product manifest')
  const extensions = join(REPO, 'vscode', 'extensions')
  requirePath(extensions, 'the submodule extensions')
  checkExtensionEntries(extensions)

  const workbench = join(serverBuild, 'vs', 'code', 'browser', 'workbench', 'workbench.js')
  requirePath(workbench, 'the built workbench')

  const { version, commit } = await readBundleIdentity(workbench)

  await mkdir(out, { recursive: true })
  refuseIfInUse(out)

  await rm(join(out, 'out'), { recursive: true, force: true })
  await cp(serverBuild, join(out, 'out'), { recursive: true })

  // The remote manifest names no module type, and every file under out/ is ESM —
  // no .cjs among them, and node_modules is a link whose own manifests govern
  // their packages. Left as it is, Node reparses server-main.js on every start and
  // says so on stderr, which is worth removing now that a failed boot reports the
  // tail: a standing 475-byte warning would crowd out whatever actually broke.
  const remoteManifest = JSON.parse(await readFile(join(REPO, 'vscode', 'remote', 'package.json'), 'utf8'))
  await writeFile(join(out, 'package.json'), `${JSON.stringify({ ...remoteManifest, type: 'module' }, null, '\t')}\n`)

  await linkServerResources(out, join(REPO, 'vscode', 'resources', 'server'))

  // After the copy above, which is what puts the build's English table at the path
  // this replaces. See writeTranslation for why the file and not `nlsCoreBaseUrl`.
  let translation
  if (languagePack) {
    translation = await writeTranslation({ serverBuild, out, pack: languagePack })
  }

  const product = JSON.parse(await readFile(join(REPO, 'vscode', 'product.json'), 'utf8'))
  await writeFile(join(out, 'product.json'), `${JSON.stringify({ ...product, version, commit, extensionsGallery: EXTENSIONS_GALLERY }, null, '\t')}\n`)

  await link(join(out, 'node_modules'), join(REPO, 'vscode', 'remote', 'node_modules'))
  // The verifier goes *inside* out/, next to the code that imports it, rather than
  // being left to be found by walking out of wherever the package happens to sit:
  // the package's own node_modules is a link into the submodule, which declares no
  // such module, so a package moved out of this repository would otherwise resolve
  // it by accident or not at all. Linking the directory keeps the whole package —
  // sources, package.json, and the bin/ the sources look in — behind one entry.
  await mkdir(dirname(join(out, 'out', 'node_modules', '@vscode', 'vsce-sign')), { recursive: true })
  await link(join(out, 'out', 'node_modules', '@vscode', 'vsce-sign'), signatureVerifier)
  const extensionsLinked = await linkExtensions(join(out, 'extensions'), extensions)
  const excluded = readdirSync(extensions).filter(
    name => UNBUILDABLE_EXTENSIONS.has(name) && existsSync(join(extensions, name, 'package.json')),
  )

  console.log(`assembled ${out}`)
  console.log(`  version ${version}  commit ${commit}`)
  console.log(`  from server build ${serverBuild}`)
  console.log(`  ${extensionsLinked.length} extensions linked`)
  if (excluded.length > 0) console.log(`  excluded ${excluded.join(', ')} (not buildable here)`)
  if (translation) {
    const pct = ((translation.hits * 100) / translation.total).toFixed(1)
    console.log(`  translated ${translation.locale}: ${translation.hits}/${translation.total} messages (${pct}%)`)
    console.log(`    wrote over ${relative(out, translation.file)}`)
  }
  console.log(`  point the plugin's rehDir at this directory`)
}

await assemble({
  serverBuild: option('server-build', join(REPO, 'vscode', 'out-vscode-web-sw')),
  languagePack: (() => {
    if (!hasFlag('language-pack')) return undefined
    // A flag with nothing after it would otherwise assemble silently untranslated.
    const pack = option('language-pack', '')
    if (!pack) throw new Error('--language-pack needs a directory')
    return pack
  })(),
  out: option('out', join(REPO, 'reh-pkg')),
})