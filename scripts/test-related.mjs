#!/usr/bin/env node
/**
 * test-related.mjs —— 按改动文件派发 `vitest related` 的聚合入口（tree-plant 运行配置
 * `relatedTestCommand` 登记的执行体 `node scripts/test-related.mjs {changed}`；realtime-file-refresh
 * 设计实体 E23，测试基建：不进产品包、不进 runtime bundle、不入 e2e-map 看护目录）。
 *
 * 为什么不直接在仓根跑 `npx vitest related`（fact-check E-③）：根 config 没有包级 alias / plugin，
 * `@taiji/ui` 子路径导出解析失败（PLUGIN_ERROR），且会扫到与改动无关的 mobile-renderer 测试；
 * 按包 cwd 执行是仓内「单包日常入口 = 各包 cwd」纪律的脚本化（E-③a / E-③c 可用）。
 *
 * 契约：
 * - 入参 = 改动文件列表（仓根相对或绝对路径；重复 / 不存在文件不特殊处理，交 vitest 判定）。
 * - 归属：`packages/<pkg>/…` → 包目录 `packages/<pkg>`；`apps/<app>/…` → `apps/<app>`；
 *   `extensions/<group>/<pkg>/…` → `extensions/<group>/<pkg>`。其余（根级配置、docs、scripts、e2e…）
 *   无包归属 → 跳过并在 stderr 提示（不判失败：这类改动没有「所属包的 related 用例」）。
 * - 逐包串行在该包 cwd 执行 `npx vitest related --run <包内相对路径…>`（包间不并发：跨包并发
 *   饱和 CPU，e2e 执行准则同款）；全部跑完后聚合退出码——任一包非零即非零（一次给全红灯面）。
 * - 某包 vitest 输出 `No test files found`（exit 0 零用例；fs-pool 门控文件的 related 即此形态，
 *   fact-check E-③b / N-19）→ 计通过但 stderr 打 warning（含包名与文件清单），让「零用例」可见；
 *   不把零用例伪造成失败（门控是既定设计）。gate 侧以「Tests > 0」判绿由运行配置承接。
 * - 输入文件登记在 test-guard/integration-fs-pool.json（真文件系统协作测试门控池，默认不收集）
 *   → stderr 逐文件提示（同轮若整包零用例，上一条 warning 覆盖）。
 * - 全部通过时末行打印 `related-ok` 与逐包用例数（gate 的成功锚）。
 *
 * 用法：node scripts/test-related.mjs <file…>
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')
const FS_POOL_FILE = join(REPO_ROOT, 'test-guard', 'integration-fs-pool.json')

/** `vitest related` 零用例时 vitest 的输出原句（stdout / stderr 任一命中即判定）。 */
export const NO_TEST_FILES_MARKER = 'No test files found'
/** 全部通过时的末行标记（gate 成功锚）。 */
export const OK_MARKER = 'related-ok'

/**
 * 仓根相对路径 → 包目录（仓根相对）。无包归属返回 null。
 * 规则：packages/<pkg>（2 段）/ apps/<app>（2 段）/ extensions/<group>/<pkg>（3 段）。
 */
export function packageDirOf(repoRelPath) {
  const parts = repoRelPath.split('/')
  if (parts[0] === 'packages' || parts[0] === 'apps') {
    return parts.length >= 3 && parts[1] ? `${parts[0]}/${parts[1]}` : null
  }
  if (parts[0] === 'extensions') {
    return parts.length >= 4 && parts[1] && parts[2] ? `extensions/${parts[1]}/${parts[2]}` : null
  }
  return null
}

/** 输入路径归一为仓根相对（'/' 分隔；绝对路径须在仓内，否则原样返回交由上层跳过）。 */
export function toRepoRelative(input, repoRoot = REPO_ROOT) {
  const abs = resolve(repoRoot, input)
  const rel = relative(repoRoot, abs)
  return rel.startsWith('..') ? rel.split(sep).join('/') : rel.split(sep).join('/')
}

/**
 * 把输入文件按包分组。
 * @returns {{ grouped: Map<string, { dir: string, files: string[] }>, skipped: string[] }}
 *   grouped 保插入序（按首次出现的包）；files = 包内相对路径（去重）。
 */
export function groupByPackage(inputs, repoRoot = REPO_ROOT) {
  const grouped = new Map()
  const skipped = []
  for (const raw of inputs) {
    const rel = toRepoRelative(raw, repoRoot)
    if (rel.startsWith('..')) {
      skipped.push(rel)
      continue
    }
    const pkgDir = packageDirOf(rel)
    if (!pkgDir) {
      skipped.push(rel)
      continue
    }
    let entry = grouped.get(pkgDir)
    if (!entry) {
      entry = { dir: join(repoRoot, pkgDir), files: [] }
      grouped.set(pkgDir, entry)
    }
    const inFile = rel.slice(pkgDir.length + 1)
    if (inFile && !entry.files.includes(inFile)) entry.files.push(inFile)
  }
  return { grouped, skipped }
}

/**
 * 输入源文件 → 其同目录同名测试文件候选（`X.ts` → `X.test.ts` / `X.test.tsx` / `X.spec.ts`；
 * 输入本身是测试文件时即自身）。vitest related 对某输入零收集的事实只在 vitest 内部可知，脚本侧用
 * 「同名测试在门控池」做静态判定，只为让门控文件的零用例可见（不参与红绿）。
 */
export function siblingTestCandidates(pkgRelFile) {
  const idx = pkgRelFile.lastIndexOf('.')
  const base = idx === -1 ? pkgRelFile : pkgRelFile.slice(0, idx)
  const ext = idx === -1 ? '' : pkgRelFile.slice(idx)
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(pkgRelFile)) return [pkgRelFile]
  return [`${base}.test.ts`, `${base}.test.tsx`, `${base}.spec.ts`].filter((c) => c !== pkgRelFile || ext === '')
}

/** 读 fs-pool 登记表（仓根相对路径集合）；文件缺失或不可解析 → 空集合（提示功能降级，不影响判定）。 */
export function loadFsPoolPaths() {
  const out = new Set()
  try {
    if (!existsSync(FS_POOL_FILE)) return out
    const json = JSON.parse(readFileSync(FS_POOL_FILE, 'utf8'))
    for (const [pkgDir, files] of Object.entries(json.packages ?? {})) {
      for (const f of files ?? []) out.add(`${pkgDir}/${f}`)
    }
  } catch {
    return out
  }
  return out
}

/**
 * 从 vitest 输出提取摘要。
 * @returns {{ noTestFiles: boolean, testsPassed: number|null, filesPassed: number|null }}
 */
export function summarizeVitestOutput(stdout, stderr) {
  const text = `${stdout}\n${stderr}`
  const noTestFiles = text.includes(NO_TEST_FILES_MARKER)
  // vitest 摘要行形态：` Tests  1320 passed (1320)` 或 ` Tests  1 failed | 71 passed (72)`——取 passed 前的数
  const tests = [...text.matchAll(/^\s*Tests\s+(?:[^\n]*\|\s*)?(\d+)\s+passed/gm)]
  const files = [...text.matchAll(/^\s*Test Files\s+(?:[^\n]*\|\s*)?(\d+)\s+passed/gm)]
  return {
    noTestFiles,
    testsPassed: tests.length ? Number(tests.at(-1)[1]) : null,
    filesPassed: files.length ? Number(files.at(-1)[1]) : null,
  }
}

/** 在包 cwd 执行 `npx vitest related --run <files>`，返回退出码与输出。 */
function runVitestRelated(pkgDir, files) {
  const t0 = Date.now()
  const r = spawnSync('npx', ['vitest', 'related', '--run', ...files], {
    cwd: pkgDir,
    encoding: 'utf-8',
    env: { ...process.env, NO_COLOR: '1' },
    maxBuffer: 64 * 1024 * 1024,
  })
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error, elapsedMs: Date.now() - t0 }
}

function main(argv) {
  if (argv.length === 0) {
    process.stderr.write('[test-related] 未给改动文件（用法：node scripts/test-related.mjs <file…>）；零用例不是绿灯。\n')
    process.exitCode = 1
    return
  }
  const { grouped, skipped } = groupByPackage(argv)
  for (const f of skipped) process.stderr.write(`[test-related] 跳过（无包归属）：${f}\n`)
  if (grouped.size === 0) {
    process.stderr.write('[test-related] 全部输入无包归属，未执行任何用例。\n')
    process.exitCode = 1
    return
  }
  const pool = loadFsPoolPaths()
  const summaries = []
  let failed = 0
  for (const [pkgDir, { dir, files }] of grouped) {
    process.stdout.write(`\n[test-related] ▶ ${pkgDir} (${files.length} 文件)\n`)
    for (const f of files) {
      if (siblingTestCandidates(f).some((c) => pool.has(`${pkgDir}/${c}`))) {
        process.stderr.write(`[test-related] WARNING ${pkgDir}/${f} 的 related 用例在 integration-fs-pool（真文件系统协作测试门控，默认不收集）：单独 related 即「${NO_TEST_FILES_MARKER}」形态（exit 0 零用例，N-19），本轮同包有用例时不触发整包 warning\n`)
      }
    }
    const r = runVitestRelated(dir, files)
    if (r.stdout) process.stdout.write(r.stdout.endsWith('\n') ? r.stdout : `${r.stdout}\n`)
    if (r.stderr) process.stderr.write(r.stderr.endsWith('\n') ? r.stderr : `${r.stderr}\n`)
    const s = summarizeVitestOutput(r.stdout, r.stderr)
    summaries.push({ pkgDir, files, code: r.code, ...s, elapsedMs: r.elapsedMs })
    if (r.error) {
      failed += 1
      process.stderr.write(`[test-related] FAIL ${pkgDir}: vitest 不可用 — ${r.error.message}\n`)
      continue
    }
    if (r.code !== 0) {
      failed += 1
      process.stderr.write(`[test-related] FAIL ${pkgDir}: exit ${r.code}\n`)
      continue
    }
    if (s.noTestFiles) {
      process.stderr.write(`[test-related] WARNING ${pkgDir}: vitest related 输出「${NO_TEST_FILES_MARKER}」——零用例计通过但不是绿灯信号；文件：${files.join(', ')}\n`)
      continue
    }
    process.stdout.write(`[test-related] ok ${pkgDir}: ${s.testsPassed ?? '?'} tests / ${s.filesPassed ?? '?'} files (${r.elapsedMs}ms)\n`)
  }

  const total = summaries.reduce((n, s) => n + (s.testsPassed ?? 0), 0)
  if (failed > 0) {
    process.stderr.write(`\n[test-related] ${failed}/${summaries.length} 包失败（零用例包：${summaries.filter((s) => s.noTestFiles).map((s) => s.pkgDir).join(', ') || '无'}）\n`)
    process.exitCode = 1
    return
  }
  const perPkg = summaries.map((s) => `${s.pkgDir}=${s.testsPassed ?? 0}`).join(' ')
  process.stdout.write(`\n[test-related] total tests=${total} ${perPkg}\n`)
  process.stdout.write(`${OK_MARKER}\n`)
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) main(process.argv.slice(2))
