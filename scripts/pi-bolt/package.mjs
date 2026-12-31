#!/usr/bin/env node
// Package a `scripts/pi-bolt/build.mjs` output directory as an npm platform tarball.
//
// The tarball keeps the existing `@zhushanwen/pi-binary-<platform>-<arch>` layout that
// apps/electron/main/update/pi-runtime-cache.ts consumes:
//   package/bin/<piBinaryName>
//   package/{theme,export-html,...}          runtime assets next to the executable
//   package/build-info.json                  bundled-compiled-extensions marker (mode=bundle)
//
// Version is an explicit argument: base artifacts are tied to PI_VERSION, while bundled
// artifacts are built per Taiji release and need their own npm package version.
//
// Usage:
//   node scripts/pi-bolt/package.mjs --out <build-out-dir> --platform <p> --version <npm-version> \
//     [--dest <dir>] [--package-name <name>] [--report <file>]
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { piBinaryName, piPackageName } from '../../packages/shared/src/pi-distribution.ts'

const PLATFORMS = {
  'darwin-arm64': ['darwin', 'arm64'],
  'darwin-x64': ['darwin', 'x64'],
  'linux-x64': ['linux', 'x64'],
  'linux-arm64': ['linux', 'arm64'],
  'win32-x64': ['win32', 'x64'],
  'win32-arm64': ['win32', 'arm64'],
}
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

function die(msg) {
  process.stderr.write(`[pi-bolt-package] error: ${msg}\n`)
  process.exit(1)
}
function parseArgs(argv) {
  const opts = {}
  const valued = new Set(['out', 'platform', 'version', 'dest', 'package-name', 'report'])
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') { opts.help = true; continue }
    if (!a.startsWith('--') || !valued.has(a.slice(2))) die(`unknown option ${a}`)
    const v = argv[++i]
    if (v === undefined) die(`${a} needs a value`)
    opts[a.slice(2)] = v
  }
  return opts
}

const opts = parseArgs(process.argv.slice(2))
if (opts.help) {
  process.stdout.write('usage: node scripts/pi-bolt/package.mjs --out <dir> --platform <p> --version <npm-version> [--dest <dir>] [--package-name <name>] [--report <file>]\n')
  process.exit(0)
}
for (const required of ['out', 'platform', 'version']) {
  if (!opts[required]) die(`--${required} is required`)
}
const plat = PLATFORMS[opts.platform]
if (!plat) die(`unsupported platform ${opts.platform} (known: ${Object.keys(PLATFORMS).join(', ')})`)
if (!VERSION_RE.test(opts.version)) die(`invalid package version ${opts.version} (exact x.y.z or x.y.z-prerelease expected)`)
const [platform, arch] = plat
const pkgName = opts['package-name'] ?? piPackageName(platform, arch)
const out = resolve(opts.out)
const dest = resolve(opts.dest ?? join(out, '..'))
const reportPath = opts.report ? resolve(opts.report) : undefined

if (!existsSync(out)) die(`build output dir not found: ${out}`)
const buildInfoPath = join(out, 'build-info.json')
if (!existsSync(buildInfoPath)) die(`build-info.json missing in ${out}`)
let buildInfo
try { buildInfo = JSON.parse(readFileSync(buildInfoPath, 'utf8')) }
catch (e) { die(`build-info.json unreadable: ${e instanceof Error ? e.message : String(e)}`) }
if (buildInfo.platform && buildInfo.platform !== opts.platform) {
  die(`build-info platform ${buildInfo.platform} does not match --platform ${opts.platform}`)
}
const sourceBinary = join(out, platform === 'win32' ? 'pi.exe' : 'pi')
if (!existsSync(sourceBinary)) die(`built executable missing: ${sourceBinary}`)

mkdirSync(dest, { recursive: true })
const staging = mkdtempSync(join(dest, `.pi-bolt-package-${opts.platform}-`))
try {
  const pkgRoot = join(staging, 'package')
  cpSync(out, pkgRoot, { recursive: true, dereference: true })
  const binDir = join(pkgRoot, 'bin')
  mkdirSync(binDir, { recursive: true })
  const binaryName = piBinaryName(platform, arch)
  const packagedBinary = join(binDir, binaryName)
  renameSync(join(pkgRoot, platform === 'win32' ? 'pi.exe' : 'pi'), packagedBinary)
  if (platform !== 'win32') execFileSync('chmod', ['755', packagedBinary])
  const pkgJson = {
    name: pkgName,
    version: opts.version,
    description: `pi Bun binary (${buildInfo.mode === 'bundle' ? 'Pi-Bolt AOT bundled extensions' : 'Pi-Bolt AOT'}${buildInfo.mode === 'bundle' ? `, ${buildInfo.pluginCount} plugins` : ''}) for ${platform}-${arch}`,
    license: 'MIT',
    os: [platform],
    cpu: [arch],
    files: readdirSync(pkgRoot).filter((n) => n !== 'package.json'),
  }
  writeFileSync(join(pkgRoot, 'package.json'), `${JSON.stringify(pkgJson, null, 2)}\n`, 'utf8')
  const tarball = join(dest, `pi-binary-${platform}-${arch}-${opts.version}.tgz`)
  rmSync(tarball, { force: true })
  execFileSync('tar', ['czf', tarball, '-C', staging, 'package'])
  const buf = readFileSync(tarball)
  const integrity = `sha512-${createHash('sha512').update(buf).digest('base64')}`
  const binarySha256 = createHash('sha256').update(readFileSync(packagedBinary)).digest('hex')
  const result = {
    packageName: pkgName,
    version: opts.version,
    platform: opts.platform,
    arch,
    mode: buildInfo.mode ?? 'base',
    piVersion: buildInfo.piVersion,
    piBoltVersion: buildInfo.piBoltVersion,
    plugins: buildInfo.plugins ?? [],
    tarball,
    size: statSync(tarball).size,
    integrity,
    binarySha256,
  }
  if (reportPath) {
    mkdirSync(dirname(reportPath), { recursive: true })
    writeFileSync(reportPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
  }
  process.stdout.write(`${JSON.stringify(result)}\n`)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
