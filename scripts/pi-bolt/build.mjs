#!/usr/bin/env node
// Pi-Bolt AOT 构建工具箱：用 Pi-Bolt toolchain 把官方上游 Pi 编成单文件 AOT 可执行文件。
//   base   —— 裸引擎（不含 taiji 扩展）
//   bundle —— 扩展级 AOT（taiji staged 扩展逐个编译进镜像，非 uber 单入口）
//
// 本仓不含 Pi / Pi-Bolt 源码：所有源码按需拉进 work 缓存目录再构建。
// 上游 Pi 树构建需要网络（models.dev 模型目录），详见本目录 README.md。
//
// 用法：
//   node scripts/pi-bolt/build.mjs base --out <dir> [options]
//   node scripts/pi-bolt/build.mjs bundle --out <dir> [options]
// 选项：
//   --extensions <dir>    bundle 模式：staged 扩展根目录（pi-* 目录 + _shared 扁平布局）。
//                         缺省 apps/electron/resources/extensions/@zhushanwen
//   --pi-version <x.y.z>  官方 Pi 版本。缺省读 packages/shared/src/pi-distribution.ts 的
//                         PI_VERSION（import 失败时回退正则解析同一文件 / 根 package.json 依赖）
//   --work <dir>          缓存目录（Pi-Bolt 源码 / runtime / manifest / 日志）。缺省 .run/pi-bolt
//   --platform <p>        darwin-arm64 | linux-x64 | linux-arm64 | win32-x64。缺省宿主平台；
//                         只能构建宿主平台（toolchain 不支持交叉，见 README），不符即报错
//   --pi-bolt-src <dir>   复用已有 Pi-Bolt 源码树（须为 pi-bolt-v1.7.4；未打补丁则补上）
//   --pi-source <dir>     复用已构建的官方 Pi 树（跳过 clone + npm install/build）
//   --runtime <path>      复用已有 Pi-Bolt runtime bun（跳过 fetch-runtime.sh）
//   -h | --help
import { spawnSync } from 'node:child_process'
import {
  accessSync, constants, cpSync, existsSync, mkdirSync,
  readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { join, resolve, relative, dirname } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

// ---- pinned constants -------------------------------------------------------

// Pin: the patch file targets this tag exactly. Bump only together with the patch.
const PIBOLT_VERSION = '1.7.4'
const PIBOLT_REPO_DEFAULT = 'https://github.com/opensec-git/Pi-Bolt.git'
// Upstream official Pi (NOT the pi-bolt fork). Env overrides for restricted networks:
//   PI_SOURCE_MIRROR / PI_REPO — clone URL for the official Pi tree (e.g. a local mirror).
//   PIBOLT_REPO                — clone URL for the Pi-Bolt toolchain repo.
const PI_REPO_DEFAULT = 'https://github.com/earendil-works/pi.git'
const PATCH_REL = 'patches/pi-bolt-1.7.4-official.patch'
const SUPPORTED_PLATFORMS = ['darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64']
// build-pi.sh / fetch-runtime.sh / lib/common.sh need bash >= 4.4 (mapfile, [[ ]]).
const BASH_MIN_MAJOR = 4
const BASH_MIN_MINOR = 4

// ---- tiny CLI plumbing ------------------------------------------------------

const PREFIX = '[pi-bolt-build]'

function log(msg) {
  process.stderr.write(`${PREFIX} ${msg}\n`)
}

function die(msg, hint = '') {
  process.stderr.write(`${PREFIX} error: ${msg}\n`)
  if (hint) process.stderr.write(`${PREFIX} hint: ${hint}\n`)
  process.exit(1)
}

function usage() {
  process.stdout.write(USAGE_TEXT)
}

const USAGE_TEXT = `usage:
  node scripts/pi-bolt/build.mjs <base|bundle> --out <dir> [options]

modes:
  base     bare engine AOT binary (no taiji extensions)
  bundle   extension-level AOT binary (taiji staged extensions compiled in)

options:
  --extensions <dir>   bundle only: staged extension root (default apps/electron/resources/extensions/@zhushanwen)
  --pi-version <x.y.z> upstream Pi version (default: PI_VERSION in packages/shared/src/pi-distribution.ts)
  --work <dir>         cache dir (default .run/pi-bolt)
  --platform <p>       darwin-arm64 | linux-x64 | linux-arm64 | win32-x64 (default: host; host-only builds)
  --pi-bolt-src <dir>  reuse an existing Pi-Bolt source tree (pi-bolt-v${PIBOLT_VERSION})
  --pi-source <dir>    reuse an existing built official Pi tree (skip clone + npm install/build)
  --runtime <path>     reuse an existing Pi-Bolt runtime bun binary (skip fetch-runtime.sh)
  -h | --help          this text
`

function parseArgs(argv) {
  const opts = {}
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const takesValue = ['--out', '--extensions', '--pi-version', '--work', '--platform', '--pi-bolt-src', '--pi-source', '--runtime']
    if (takesValue.includes(a)) {
      const v = argv[++i]
      if (v === undefined) die(`${a} needs a value`)
      opts[a.slice(2)] = v
    } else if (a === '-h' || a === '--help') {
      opts.help = true
    } else if (a.startsWith('--')) {
      die(`unknown option ${a}`, 'run with --help for the option list')
    } else {
      rest.push(a)
    }
  }
  opts.mode = rest[0]
  return opts
}

// ---- process runner ---------------------------------------------------------

// Spawn a command, capture output into a log file, tail it on failure and die.
// No timeouts anywhere by design: network/build steps take as long as they take
// (repo rule: no wall-clock kill switches); a hung command is the operator's call.
function run(cmd, args, { cwd, env, logFile, allowFailure = false, tailLines = 30 } = {}) {
  const res = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 })
  const out = (res.stdout ?? '') + (res.stderr ?? '')
  if (logFile) {
    mkdirSync(dirname(logFile), { recursive: true })
    writeFileSync(logFile, `$ ${cmd} ${args.join(' ')}\n${out}`, { flag: 'a' })
  }
  if (res.error) {
    if (res.error.code === 'ENOENT') die(`command not found: ${cmd}`, 'install it and make sure it is on PATH')
    die(`command ${cmd} failed to start: ${res.error.message}`)
  }
  if (res.status !== 0 && !allowFailure) {
    const tail = out.trimEnd().split('\n').slice(-tailLines).join('\n')
    process.stderr.write(`${PREFIX} command failed (exit ${res.status}): ${cmd} ${args.join(' ')}\n`)
    if (tail) process.stderr.write(`${PREFIX} --- last ${tailLines} lines ---\n${tail}\n`)
    if (logFile) process.stderr.write(`${PREFIX} full log: ${logFile}\n`)
    process.exit(1)
  }
  return res
}

function git(args, opts = {}) {
  return run('git', args, opts)
}

function isExecutable(p) {
  try {
    accessSync(p, constants.X_OK)
    return statSync(p).isFile()
  } catch {
    return false
  }
}

function pathContains(parent, child) {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !resolve(rel).startsWith('..'))
}

function displayPath(repoRoot, p) {
  const rel = relative(repoRoot, p)
  if (rel && !rel.startsWith('..')) return rel
  return p
}

// ---- host / platform guards -------------------------------------------------

function hostPlatform() {
  const os = process.platform // darwin | linux | win32
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : process.arch
  return `${os}-${arch}`
}

function checkPlatform(opts) {
  if (process.platform === 'win32') {
    die('Windows host builds are not supported by this toolbox',
      'the patch only adapts build-pi.sh (bash); the PowerShell path (build-pi.ps1) is unvalidated — build on macOS/Linux instead')
  }
  const requested = opts.platform ?? hostPlatform()
  if (!SUPPORTED_PLATFORMS.includes(requested)) {
    die(`unsupported --platform ${requested}`, `supported: ${SUPPORTED_PLATFORMS.join(', ')}`)
  }
  const host = hostPlatform()
  if (requested !== host) {
    die(`--platform ${requested} does not match the host platform ${host}`,
      `the Pi-Bolt toolchain builds host-native only: build-pi.sh compiles for the running machine and fetch-runtime.sh downloads the host-platform runtime; there is no cross-compile path. Run the build on a ${requested} host instead`)
  }
  return requested
}

// ---- bash >= 4.4 ------------------------------------------------------------

function versionAtLeast(v, major, minor) {
  const m = v.match(/^(\d+)\.(\d+)/)
  if (!m) return false
  const [maj, min] = [Number(m[1]), Number(m[2])]
  return maj > major || (maj === major && min >= minor)
}

function findBash() {
  const candidates = process.platform === 'darwin'
    ? ['/opt/homebrew/bin/bash', '/usr/local/bin/bash', 'bash']
    : ['bash']
  const reasons = []
  for (const c of candidates) {
    const res = spawnSync(c, ['-c', 'echo $BASH_VERSION'], { encoding: 'utf8' })
    if (res.error || res.status !== 0) {
      reasons.push(`${c}: not runnable`)
      continue
    }
    const v = (res.stdout ?? '').trim()
    if (!versionAtLeast(v, BASH_MIN_MAJOR, BASH_MIN_MINOR)) {
      reasons.push(`${c}: version ${v} < ${BASH_MIN_MAJOR}.${BASH_MIN_MINOR}`)
      continue
    }
    log(`bash: ${c} (${v})`)
    return c
  }
  die('no bash >= 4.4 found',
    `tried: ${reasons.join('; ')}. On macOS the system /bin/bash is 3.2 — install a newer one (brew install bash puts it at /opt/homebrew/bin/bash)`)
}

// ---- pi version resolution --------------------------------------------------

// Order: --pi-version flag > PI_VERSION exported by packages/shared/src/pi-distribution.ts
// (native TS import on Node >= 23.6 / >= 22.6 with flag) > regex over the same file (any Node)
// > the pinned @earendil-works/pi-coding-agent dependency in the root package.json.
async function resolvePiVersion(opts, repoRoot) {
  if (opts['pi-version']) {
    const v = opts['pi-version']
    if (!/^\d+\.\d+\.\d+$/.test(v)) die(`--pi-version must be x.y.z, got: ${v}`)
    return v
  }
  const tsFile = join(repoRoot, 'packages/shared/src/pi-distribution.ts')
  try {
    const mod = await import(pathToFileURL(tsFile).href)
    if (typeof mod.PI_VERSION === 'string' && /^\d+\.\d+\.\d+$/.test(mod.PI_VERSION)) return mod.PI_VERSION
  } catch { /* fall through to static reads */ }
  try {
    const text = readFileSync(tsFile, 'utf8')
    const m = text.match(/export const PI_VERSION\s*=\s*['"]([^'"]+)['"]/)
    if (m && /^\d+\.\d+\.\d+$/.test(m[1])) return m[1]
  } catch { /* fall through */ }
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
    const dep = pkg.dependencies?.['@earendil-works/pi-coding-agent'] ?? pkg.devDependencies?.['@earendil-works/pi-coding-agent']
    if (typeof dep === 'string' && /^\d+\.\d+\.\d+$/.test(dep)) return dep
  } catch { /* fall through */ }
  die('cannot determine the upstream Pi version',
    `pass --pi-version <x.y.z>, or make ${displayPath(repoRoot, tsFile)} readable`)
}

// ---- step: Pi-Bolt source tree (clone + patch, idempotent) ------------------

function patchStateOf(treeDir, patchFile) {
  // Applied?  git apply --reverse --check succeeds exactly when every patch hunk is present.
  const reverse = git(['-C', treeDir, 'apply', '--reverse', '--check', patchFile], { allowFailure: true })
  return reverse.status === 0 ? 'patched' : 'unpatched'
}

function ensurePiBoltSrc({ work, override, logsDir, patchFile }) {
  const treeDir = override ? resolve(override) : join(work, 'pi-bolt-src')
  if (override && !existsSync(treeDir)) {
    die(`--pi-bolt-src ${override} does not exist`, 'the override must point at an existing pi-bolt-v' + PIBOLT_VERSION + ' checkout')
  }
  const origin = override ? 'override' : 'work cache'
  if (!existsSync(treeDir)) {
    const repoUrl = process.env.PIBOLT_REPO ?? PIBOLT_REPO_DEFAULT
    log(`cloning Pi-Bolt v${PIBOLT_VERSION} -> ${displayPath(process.cwd(), treeDir)}`)
    run('git', ['clone', '--depth', '1', '--branch', `pi-bolt-v${PIBOLT_VERSION}`, repoUrl, treeDir], {
      logFile: join(logsDir, 'clone-pi-bolt.log'),
    })
  } else {
    log(`Pi-Bolt source (${origin}): ${displayPath(process.cwd(), treeDir)}`)
  }
  const versionFile = join(treeDir, 'VERSION')
  if (!existsSync(versionFile)) {
    die(`${displayPath(process.cwd(), treeDir)} is not a Pi-Bolt checkout (no VERSION file)`,
      override ? 'pass a pi-bolt-v' + PIBOLT_VERSION + ' checkout, or drop the override to clone into the work cache'
        : `remove ${displayPath(process.cwd(), treeDir)} and rerun to re-clone`)
  }
  const treeVersion = readFileSync(versionFile, 'utf8').trim()
  if (treeVersion !== PIBOLT_VERSION) {
    die(`Pi-Bolt source tree is version ${treeVersion}, this toolbox pins ${PIBOLT_VERSION}`,
      `remove ${displayPath(process.cwd(), treeDir)} and rerun to re-clone the pinned tag`)
  }
  const state = patchStateOf(treeDir, patchFile)
  if (state === 'patched') {
    log('taiji patch: already applied, skipping')
    return treeDir
  }
  const clean = git(['-C', treeDir, 'status', '--porcelain'], {}).stdout.trim() === ''
  if (!clean) {
    die(`Pi-Bolt tree at ${displayPath(process.cwd(), treeDir)} is dirty and the taiji patch is not (fully) applied`,
      `remove the tree and rerun so it is re-cloned and patched cleanly`)
  }
  log('applying taiji patch (patches/pi-bolt-1.7.4-official.patch)')
  git(['-C', treeDir, 'apply', patchFile], { logFile: join(logsDir, 'apply-patch.log') })
  if (patchStateOf(treeDir, patchFile) !== 'patched') {
    die('patch application did not stick', `inspect ${treeDir} manually`)
  }
  return treeDir
}

// ---- step: official Pi source tree (clone + npm install + build) ------------

function piTreeIsBuilt(piDir) {
  return existsSync(join(piDir, 'packages', 'coding-agent', 'dist', 'bun', 'cli.js'))
}

function piTreeVersion(piDir) {
  try {
    const pkg = JSON.parse(readFileSync(join(piDir, 'packages', 'coding-agent', 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : null
  } catch {
    return null
  }
}

function buildPiTree(piDir, piVersion, logsDir) {
  // npm ci + npm run build for the upstream tree. Network notes (see README):
  // - npm ci needs the registry (or a warmed npm cache).
  // - `npm run build` pulls the models.dev model catalog (packages/ai generate-models --strict);
  //   behind a proxy, Node's fetch ignores http_proxy unless NODE_USE_ENV_PROXY=1 (Node >= 24).
  log(`npm ci in official Pi tree (log: ${displayPath(process.cwd(), join(logsDir, `pi-npm-ci-${piVersion}.log`))})`)
  run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: piDir,
    logFile: join(logsDir, `pi-npm-ci-${piVersion}.log`),
    tailLines: 40,
  })
  log(`npm run build in official Pi tree (pulls the models.dev catalog — needs network; log: ${displayPath(process.cwd(), join(logsDir, `pi-npm-build-${piVersion}.log`))})`)
  run('npm', ['run', 'build'], {
    cwd: piDir,
    logFile: join(logsDir, `pi-npm-build-${piVersion}.log`),
    tailLines: 40,
  })
  if (!piTreeIsBuilt(piDir)) {
    die('official Pi build finished but packages/coding-agent/dist/bun/cli.js is missing',
      `inspect ${join(logsDir, `pi-npm-build-${piVersion}.log`)}`)
  }
}

function ensurePiSource({ work, override, piVersion, logsDir }) {
  const piDir = override ? resolve(override) : join(work, `pi-v${piVersion}`)
  if (override) {
    if (!existsSync(piDir)) die(`--pi-source ${override} does not exist`, 'the override must point at a built official Pi tree (packages/coding-agent/dist present)')
    if (!piTreeIsBuilt(piDir)) {
      die(`--pi-source ${override} is not built (packages/coding-agent/dist/bun/cli.js missing)`,
        'build it first (npm ci --ignore-scripts && npm run build in that tree)')
    }
    const v = piTreeVersion(piDir)
    if (v && v !== piVersion) {
      die(`--pi-source tree is Pi ${v} but the requested version is ${piVersion}`,
        `pass a matching --pi-version, or a tree built from tag v${piVersion}`)
    }
    log(`official Pi source (override): ${displayPath(process.cwd(), piDir)} (v${v ?? 'unknown'})`)
    return piDir
  }
  if (existsSync(piDir)) {
    const v = piTreeVersion(piDir)
    if (v && v !== piVersion) {
      die(`work cache holds Pi ${v} at ${displayPath(process.cwd(), piDir)} but ${piVersion} was requested`,
        `remove that directory, or pass the matching --pi-version`)
    }
    if (piTreeIsBuilt(piDir)) {
      log(`official Pi source (work cache, already built): ${displayPath(process.cwd(), piDir)}`)
      return piDir
    }
    log(`official Pi source (work cache, unfinished build): resuming install+build`)
  } else {
    const repoUrl = process.env.PI_SOURCE_MIRROR ?? process.env.PI_REPO ?? PI_REPO_DEFAULT
    log(`cloning official Pi v${piVersion} -> ${displayPath(process.cwd(), piDir)}${repoUrl === PI_REPO_DEFAULT ? '' : ` (mirror: ${repoUrl})`}`)
    run('git', ['clone', '--depth', '1', '--branch', `v${piVersion}`, repoUrl, piDir], {
      logFile: join(logsDir, `clone-pi-${piVersion}.log`),
    })
  }
  buildPiTree(piDir, piVersion, logsDir)
  return piDir
}

// ---- step: Pi-Bolt runtime bun ----------------------------------------------

function ensureRuntime({ work, override, piBoltSrc, bash, logsDir }) {
  if (override) {
    if (!isExecutable(resolve(override))) die(`--runtime ${override} is not an executable file`)
    const bunPath = resolve(override)
    const ver = run(bunPath, ['--version'], { allowFailure: true }).stdout.trim()
    log(`runtime bun (override): ${displayPath(process.cwd(), bunPath)} (Bun ${ver})`)
    return bunPath
  }
  const runtimePath = join(work, 'runtime', 'bun')
  if (isExecutable(runtimePath)) {
    const ver = run(runtimePath, ['--version'], { allowFailure: true }).stdout.trim()
    log(`runtime bun (work cache): ${displayPath(process.cwd(), runtimePath)} (Bun ${ver})`)
    return runtimePath
  }
  // fetch-runtime.sh downloads the release-matching runtime into $PIBOLT_WORK/runtime/bun.
  // Pinned to the same release as the source so scripts and runtime stay one generation.
  log('fetching Pi-Bolt runtime (scripts/fetch-runtime.sh)')
  run(bash, [join(piBoltSrc, 'scripts', 'fetch-runtime.sh'), '--version', `pi-bolt-v${PIBOLT_VERSION}`], {
    cwd: piBoltSrc,
    env: { ...process.env, PIBOLT_WORK: work },
    logFile: join(logsDir, 'fetch-runtime.log'),
    tailLines: 40,
  })
  if (!isExecutable(runtimePath)) {
    die('runtime fetch finished but no executable at work/runtime/bun',
      `inspect ${join(logsDir, 'fetch-runtime.log')}, or pass --runtime <path> to reuse one`)
  }
  return runtimePath
}

// ---- step: bundle prep (staged extensions -> flat agent dir + manifest) ------

function prepareBundle({ work, extensionsOverride, runtimeBun, piBoltSrc, logsDir }) {
  const extRoot = resolve(extensionsOverride ?? join(repoRoot, 'apps/electron/resources/extensions/@zhushanwen'))
  if (!existsSync(extRoot)) {
    die(`staged extension root not found: ${displayPath(repoRoot, extRoot)}`,
      'the staged extensions come from the app build (apps/electron/resources/extensions); build the app first or pass --extensions')
  }
  const pkgDirs = readdirSync(extRoot).filter((n) => n.startsWith('pi-'))
  if (pkgDirs.length === 0) {
    die(`no pi-* extension directories under ${displayPath(repoRoot, extRoot)}`, 'pass --extensions pointing at the staged root (pi-* dirs + _shared)')
  }
  log(`staged extensions: ${pkgDirs.length} pi-* packages (+ _shared)`)

  // Flat layout: pi-* dirs and _shared side by side under <work>/bundle-agent/extensions —
  // Pi's global extensions discovery shape. Rebuilt from scratch every run.
  const bundleAgent = join(work, 'bundle-agent')
  rmSync(join(bundleAgent, 'extensions'), { recursive: true, force: true })
  rmSync(join(work, 'plugins'), { recursive: true, force: true })
  mkdirSync(join(bundleAgent, 'extensions'), { recursive: true })
  cpSync(extRoot, join(bundleAgent, 'extensions'), { recursive: true })

  // The manifest generator must run under the AOT runtime bun (its dependency probing uses
  // Bun.build); node is not a substitute. Emits the plan as JSON on stdout.
  log('generating plugin manifest (gen-plugin-manifest.mjs under the AOT runtime bun)')
  const res = run(runtimeBun, [
    join(piBoltSrc, 'scripts', 'gen-plugin-manifest.mjs'),
    '--out', join(work, 'plugins'),
    '--agent-dir', bundleAgent,
    '--json',
  ], { cwd: piBoltSrc, tailLines: 40 })
  const planPath = join(logsDir, 'manifest-plan.json')
  writeFileSync(planPath, res.stdout, 'utf8')
  let plan
  try {
    plan = JSON.parse(res.stdout)
  } catch {
    die('gen-plugin-manifest did not print a JSON plan', `inspect ${planPath}`)
  }
  const plugins = Array.isArray(plan.plugins) ? plan.plugins : []
  if (plugins.length === 0) {
    die('plugin manifest contains 0 extensions', `inspect ${planPath} (plan.skipped / plan.excluded hold the reasons)`)
  }
  const missing = plugins.filter((p) => !existsSync(join(work, 'plugins', 'global', p.name, 'index.js')))
  if (missing.length > 0) {
    die(`manifest staged copies missing for: ${missing.map((p) => p.name).join(', ')}`, `inspect ${planPath}`)
  }
  const manifestFile = join(work, 'plugins', 'plugins.ts')
  if (!existsSync(manifestFile)) die(`manifest module missing: ${manifestFile}`)
  log(`plugin manifest: ${plugins.length} extensions (${plugins.map((p) => p.name).join(', ')})`)
  return { manifestFile, pluginNames: plugins.map((p) => p.name), bundleAgent }
}

// ---- build + post checks ----------------------------------------------------

function runBuildPi({ bash, piBoltSrc, piSource, out, runtimeBun, work, logsDir, mode, manifestFile }) {
  const args = [join(piBoltSrc, 'scripts', 'build-pi.sh'), '--pi', piSource, '--out', out, '--jit', 'off']
  if (manifestFile) args.push('--plugins', manifestFile)
  const env = {
    ...process.env,
    PIBOLT_WORK: work,
    PIBOLT_BUN: runtimeBun,
    PIBOLT_BUILD_LOG: join(logsDir, `build-${mode}.compiler.log`),
  }
  log(`building AOT binary (${mode}) -> ${displayPath(process.cwd(), out)} (this takes ~10s with warm caches, minutes when the Pi tree must be built first)`)
  const t0 = Date.now()
  run(bash, args, {
    cwd: piBoltSrc,
    env,
    logFile: join(logsDir, `build-${mode}.stdout.log`),
    tailLines: 40,
  })
  log(`build-pi.sh finished in ${Math.round((Date.now() - t0) / 1000)}s`)
}

function postBuildChecks({ out, mode, pluginNames, piVersion, runtimeBun, work, repoCommit, bundleAgent, extRoot }) {
  const binary = join(out, 'pi')
  if (!isExecutable(binary)) die(`build finished but no executable at ${binary}`, `inspect the logs in ${join(work, 'logs')}`)
  // build-pi.sh already runs an in-script `--version` self-check (it dies on failure); re-run it
  // here so the confirmation is visible in this tool's output too.
  const check = spawnSync(binary, ['--version'], {
    encoding: 'utf8',
    env: { ...process.env, BUN_AOT_VERBOSE: '1' },
    maxBuffer: 8 * 1024 * 1024,
  })
  const versionOut = ((check.stdout ?? '') + (check.stderr ?? '')).trim()
  if (check.status !== 0 || !versionOut.includes('[aot] image:') || !versionOut.includes('Pi-Bolt ')) {
    die(`built executable failed --version self-check`, versionOut || '(no output)')
  }
  for (const line of versionOut.split('\n')) log(`self-check: ${line}`)
  for (const asset of ['theme', 'docs', 'pi-bolt.txt']) {
    if (!existsSync(join(out, asset))) log(`warning: expected asset missing in output: ${asset}`)
  }

  const buildInfo = {
    mode,
    piVersion,
    piBoltVersion: PIBOLT_VERSION,
    platform: hostPlatform(),
    runtimeBunVersion: run(runtimeBun, ['--version'], { allowFailure: true }).stdout.trim(),
    pluginCount: pluginNames.length,
    plugins: pluginNames,
    ...(mode === 'bundle'
      ? {
          extensionSourceRoot: displayPath(repoRoot, extRoot),
          // The manifest generator bakes per-extension resource locations (skills dirs and
          // friends) as absolute paths inside the work bundle-agent tree: the binary still
          // resolves them there at runtime. Keep <work>/bundle-agent/extensions in place.
          extensionRuntimeRoot: displayPath(repoRoot, bundleAgent),
        }
      : {}),
    patch: PATCH_REL,
    patchApplied: true,
    ...(repoCommit ? { repoCommit } : {}),
  }
  writeFileSync(join(out, 'build-info.json'), `${JSON.stringify(buildInfo, null, 2)}\n`, 'utf8')
  log(`build-info.json written (${mode}, Pi ${piVersion}, Pi-Bolt ${PIBOLT_VERSION}, ${pluginNames.length} plugins)`)
}

// ---- main -------------------------------------------------------------------

let repoRoot = ''
/** CLI 参数校验（fail-fast：mode 词表 + --out 必填；--help 已在调用方短路）。 */
function validateArgsOrDie(opts) {
  if (opts.mode !== 'base' && opts.mode !== 'bundle') {
    die(`first argument must be "base" or "bundle", got: ${opts.mode ?? '(none)'}`, 'run with --help for usage')
  }
  if (!opts.out) die('--out <dir> is required')
}

/**
 * 破坏性守卫：build-pi.sh 会 rm -rf --out，目标路径包含受保护树（repo/work/源码树/
 * bundle-agent）即拒绝。protections = [label, path] 列表，label 进错误文案。
 */
function assertOutNotContained(out, protections, hint) {
  for (const [label, p] of protections) {
    if (pathContains(out, p)) die(`--out ${out} would contain the ${label} (${p})`, hint)
  }
}

/** bundle 模式的 AOT 装配准备（base 模式无 manifest 返回 null）。 */
function prepareBundleManifest(opts, ctx) {
  if (opts.mode !== 'bundle') return null
  const manifest = prepareBundle({ work: ctx.work, extensionsOverride: opts.extensions, runtimeBun: ctx.runtimeBun, piBoltSrc: ctx.piBoltSrc, logsDir: ctx.logsDir })
  assertOutNotContained(ctx.out, [['work bundle-agent tree', manifest.bundleAgent]], 'pick another --out')
  return manifest
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) { usage(); return }
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
  validateArgsOrDie(opts)
  const platform = checkPlatform(opts)
  const out = resolve(opts.out)
  const work = resolve(opts.work ?? join(repoRoot, '.run', 'pi-bolt'))
  const logsDir = join(work, 'logs')
  mkdirSync(logsDir, { recursive: true })

  // Guard the destructive side of build-pi.sh (it rm -rf's --out): refuse target paths that
  // contain the repo, the work cache, or either source tree.
  assertOutNotContained(out, [['repo root', repoRoot], ['work cache', work]], 'pick an --out outside it (build-pi.sh wipes the directory)')

  const piVersion = await resolvePiVersion(opts, repoRoot)
  log(`Pi version: ${piVersion}${opts['pi-version'] ? ' (--pi-version)' : ' (default anchor: packages/shared/src/pi-distribution.ts)'}`)
  log(`platform: ${platform}, work: ${displayPath(repoRoot, work)}, out: ${displayPath(process.cwd(), out)}`)

  const patchFile = join(dirname(fileURLToPath(import.meta.url)), PATCH_REL)
  if (!existsSync(patchFile)) die(`patch file missing: ${patchFile}`, 'it ships with this toolbox')

  const bash = findBash()
  const piBoltSrc = ensurePiBoltSrc({ work, override: opts['pi-bolt-src'], logsDir, patchFile })
  const piSource = ensurePiSource({ work, override: opts['pi-source'], piVersion, logsDir })
  assertOutNotContained(out, [['Pi source tree', piSource]], 'pick another --out')
  const runtimeBun = ensureRuntime({ work, override: opts.runtime, piBoltSrc, bash, logsDir })

  const manifest = prepareBundleManifest(opts, { work, out, runtimeBun, piBoltSrc, logsDir })

  runBuildPi({ bash, piBoltSrc, piSource, out, runtimeBun, work, logsDir, mode: opts.mode, manifestFile: manifest?.manifestFile })

  const commit = git(['-C', repoRoot, 'rev-parse', '--short', 'HEAD'], { allowFailure: true })
  postBuildChecks({
    out,
    mode: opts.mode,
    pluginNames: manifest?.pluginNames ?? [],
    piVersion,
    runtimeBun,
    work,
    repoCommit: commit.status === 0 ? commit.stdout.trim() : null,
    bundleAgent: manifest?.bundleAgent,
    extRoot: opts.extensions ? resolve(opts.extensions) : join(repoRoot, 'apps/electron/resources/extensions/@zhushanwen'),
  })
  log(`done: ${out}/pi`)
}

main().catch((err) => {
  die(err?.stack ?? String(err))
})
