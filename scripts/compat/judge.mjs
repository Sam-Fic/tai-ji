#!/usr/bin/env node
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'

import { CANONICAL_VERSION } from './canonical.mjs'
import { readAnchor, releaseTags, reportHash, verifyAnchorFile, versionOf } from './chain.mjs'
import {
  CompatError,
  assertCleanSchema,
  assertNoUnregisteredFaces,
  changedSchemaPaths,
  cleanupTemporaryTrees,
  faceTable,
  isGitRef,
  loadTree,
  resolveCommit,
} from './faces.mjs'
import { subsume, Undecidable } from './subsume.mjs'
import { runSelftest } from './selftest.mjs'

export { CompatError }

function parseArgs(args) {
  const options = { json: false }
  const positional = []
  const valued = new Set(['from', 'to', 'tree', 'manifest', 'out', 'base', 'from-range', 'releases-dir', 'anchor-commit', 'anchor-manifest-sha256', 'pi-registry', 'contracts'])
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '--json') options.json = true
    else if (argument === '--pr') options.pr = true
    else if (argument.startsWith('--')) {
      const key = argument.slice(2)
      if (!valued.has(key) || options[key] !== undefined || args[index + 1] === undefined) throw new CompatError('COMPAT_USAGE', 2)
      options[key] = args[++index]
    } else positional.push(argument)
  }
  options.command = positional[0]
  options.args = positional.slice(1)
  return options
}

function requireOption(options, key) {
  if (options[key] === undefined) throw new CompatError('COMPAT_USAGE', 2)
  return options[key]
}

function undecidable(error) {
  if (error instanceof Undecidable) return new CompatError('COMPAT_UNDECIDABLE', 3, error.all.length > 0 ? error.all : [error.message])
  return error
}

async function judge(from, to, { checkDrift = true, scan = true } = {}) {
  if (checkDrift && isGitRef(to)) assertCleanSchema(to)
  const [producer, consumer] = await Promise.all([loadTree(from), loadTree(to)])
  if (scan) await assertNoUnregisteredFaces(to)
  const consumed = new Map(consumer.faces.map((face) => [face.id, face]))
  const reasons = []
  const faces = []
  for (const producedFace of producer.faces) {
    const consumedFace = consumed.get(producedFace.id)
    if (consumedFace === undefined) {
      reasons.push(`face-removed:${producedFace.id}`)
      faces.push({ id: producedFace.id, fromHash: producedFace.fromHash, toHash: null, decision: 'incompatible', fastPath: false })
      continue
    }
    const fastPath = producedFace.fromHash === consumedFace.toHash
    let result = { reasons: [], counterexamples: [] }
    if (!fastPath) {
      try {
        result = subsume(producedFace, consumedFace, consumedFace.stripUnknown)
      } catch (error) {
        throw undecidable(error)
      }
    }
    reasons.push(...result.reasons)
    faces.push({
      id: producedFace.id,
      fromHash: producedFace.fromHash,
      toHash: consumedFace.toHash,
      decision: result.reasons.length === 0 ? 'compatible' : 'incompatible',
      fastPath,
    })
  }
  const report = {
    decision: reasons.length === 0 ? 'compatible' : 'incompatible',
    fastPath: faces.length > 0 && faces.every((face) => face.fastPath),
    faces,
    canonicalVersion: CANONICAL_VERSION,
    reasons,
  }
  report.reportHash = reportHash(report)
  return report
}

async function atomicManifest(path, manifest) {
  const target = resolve(path)
  await mkdir(dirname(target), { recursive: true })
  const temporary = `${target}.tmp-${process.pid}`
  await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`)
  await rename(temporary, target)
}

async function buildManifest(options) {
  const to = requireOption(options, 'to')
  const path = requireOption(options, 'manifest')
  const fromRange = options['from-range'] === undefined ? 12 : Number(options['from-range'])
  if (!Number.isInteger(fromRange) || fromRange < 1) throw new CompatError('COMPAT_USAGE', 2)
  const inferredReleases = dirname(dirname(path))
  const releasesDir = options['releases-dir'] ?? (basename(inferredReleases).startsWith('releases') ? inferredReleases : undefined)
  assertCleanSchema(to)
  await assertNoUnregisteredFaces(to)
  const allTags = await releaseTags(to, releasesDir)
  const toIndex = allTags.indexOf(to)
  if (toIndex < 0) throw new CompatError('COMPAT_CHAIN_LINK_MISSING', 1, [`chain.link-tag-missing:${to}`])
  const fromTags = allTags.slice(Math.max(0, toIndex - fromRange), toIndex)
  const reports = new Map()
  const getReport = (from, next) => {
    const key = `${from}\0${next}`
    if (!reports.has(key)) reports.set(key, judge(from, next, { checkDrift: false, scan: false }))
    return reports.get(key)
  }
  const entries = []
  for (const from of fromTags) {
    entries.push(await buildManifestEntry({ from, allTags, toIndex, to, getReport, releasesDir }))
  }
  return { path, entries, fromRange, to }
}

// 链条预检：tag 本身不可解析（link-tag-missing）= 仓库完整性问题，仍硬失败；
// 契约树不可加载（link-tree-missing）= 历史 release 早于契约机制的常态形态，返回
// 首个缺树 tag 交调用方裁决（历史端跳过披露、TO 侧仍硬失败）。
async function firstMissingTreeTag(linkTags) {
  for (const tag of linkTags) {
    try {
      resolveCommit(tag)
    } catch {
      throw new CompatError('COMPAT_CHAIN_LINK_MISSING', 1, [`chain.link-tag-missing:${tag}`])
    }
    try {
      await loadTree(tag)
    } catch (error) {
      if (error?.code === 'COMPAT_SCHEMA_UNLOADABLE') return tag
      throw error
    }
  }
  return undefined
}

async function buildChainLinks(linkTags, getReport) {
  const chain = []
  for (let index = 0; index < linkTags.length - 1; index += 1) {
    const linkFrom = linkTags[index]
    const linkTo = linkTags[index + 1]
    const report = await getReport(linkFrom, linkTo)
    chain.push({
      fromVersion: versionOf(linkFrom),
      toVersion: versionOf(linkTo),
      decision: report.decision,
      reasons: report.reasons,
      source: 'computed',
      fastPath: report.fastPath,
      reportHash: report.reportHash,
    })
  }
  return chain
}

async function buildManifestEntry({ from, allTags, toIndex, to, getReport, releasesDir }) {
  const fromIndex = allTags.indexOf(from)
  const linkTags = allTags.slice(fromIndex, toIndex + 1)
  const missingTree = await firstMissingTreeTag(linkTags)
  if (missingTree !== undefined) {
    // 历史端（链条上除 TO 外的 tag）早于契约机制而缺树是向后兼容缺口，不是本
    // release 的内容回归：该条目不产结论，跳过并在 entries 里披露（skipped /
    // skippedReason）；TO 侧（本 release 自己）缺树仍硬失败——manifest 必须锚定
    // 一份可解析的当前契约树。消费侧对 skipped 条目不得产生任何兼容性判定。
    if (missingTree === to) throw new CompatError('COMPAT_CHAIN_LINK_MISSING', 1, [`chain.link-tree-missing:${missingTree}`])
    return { fromVersion: versionOf(from), skipped: true, skippedReason: `chain.link-tree-missing:${missingTree}` }
  }
  const anchors = []
  for (const tag of linkTags.slice(0, -1)) anchors.push(await readAnchor(releasesDir, tag))
  const chain = await buildChainLinks(linkTags, getReport)
  const direct = await judge(from, to, { checkDrift: false, scan: false })
  const badLinks = chain.filter((link) => link.decision === 'incompatible')
  return {
    fromVersion: versionOf(from),
    decision: badLinks.length > 0 ? 'incompatible' : 'compatible',
    reasons: badLinks.flatMap((link) => link.reasons),
    fastPath: direct.fastPath,
    faces: direct.faces,
    chain,
    anchors,
    reportHash: reportHash({ from, to, chain }),
  }
}

async function manifest(options) {
  const built = await buildManifest(options)
  let document
  try {
    document = JSON.parse(await readFile(built.path, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new CompatError('COMPAT_MANIFEST_INVALID', 1, [error.message])
    document = { version: versionOf(built.to), commit: resolveCommit(built.to) }
  }
  document.commit = resolveCommit(built.to)
  document.compat = {
    schemaVersion: 1,
    canonicalVersion: CANONICAL_VERSION,
    generatedBy: 'scripts/compat/judge.mjs',
    fromRange: built.fromRange,
    entries: built.entries,
  }
  // pi 分发锚定先验后写：不一致 / registry 不可达时整份不落盘（与 compat 不写半份同口径）。
  await verifyPiAnchorEntries(document, options['pi-registry'])
  await atomicManifest(built.path, document)
  const skipped = built.entries.filter((entry) => entry.skipped === true).length
  return { status: 'manifest-written', entries: built.entries.length, skipped, path: built.path, piAnchor: document.piAssets === undefined ? 'absent' : 'verified' }
}

/**
 * 人读通道的行折叠：reason / face 行的 customType 与反例值来自 PR 作者可写的 schema
 * 文件名与字段值（CONTRACTS 键、enum 字面量），逐字打印会让含换行的键在终端多出
 * 伪造行（`reportHash=deadbeef` 这类行足以让人工复核走向错误结论）。
 * 折叠规则：换行与其它控制字符变成可见转义，单行输出；`--json` 形态不经过这里
 * （JSON.stringify 本身转义），机器消费不受影响。
 */
function oneLine(value) {
  return String(value).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

function emit(value, options) {
  if (options.json) console.log(JSON.stringify(value))
  else if (value.error) {
    console.log(oneLine(value.error))
    for (const detail of value.details ?? []) console.log(oneLine(detail))
  } else if (value.decision) {
    console.log(`${value.decision}${value.fastPath ? ' (fast path)' : ''}`)
    for (const reason of value.reasons) console.log(oneLine(reason))
    for (const face of value.faces) console.log(`${oneLine(face.id)}: ${face.decision}${face.fastPath ? ' (fast path)' : ''}`)
    console.log(`reportHash=${value.reportHash}`)
  } else if (value.status) console.log(oneLine(value.status))
  else console.log(JSON.stringify(value, null, 2))
}

async function verifyPiAnchor(manifestPath, registry) {
  const manifest = JSON.parse(await readFile(resolve(manifestPath), 'utf8'))
  await verifyPiAnchorEntries(manifest, registry)
}

/**
 * pi 分发锚定（B-PD6 / G3-C7-4）：manifest 顶层带 piVersion + piAssets 时，
 * 逐平台包向 registry 元数据复查 integrity。依据缺失（两个字段都没有）不在这里
 * 报错，由发布链的调用点（manifest 子命令 / release.yml）显式告警；一旦带字段
 * 就必须全部对上——「有依据但不一致」不可静默。
 */
async function verifyPiAnchorEntries(manifest, registry = 'https://registry.npmmirror.com') {
  if (manifest.piVersion === undefined && manifest.piAssets === undefined) return
  if (typeof manifest.piVersion !== 'string' || manifest.piAssets === null || typeof manifest.piAssets !== 'object') {
    throw new CompatError('COMPAT_PI_ANCHOR_MISMATCH', 1, ['invalid-pi-fields'])
  }
  // 平台包版本 = Taiji app 版本（manifest.version）；manifest.piVersion 仍是上游 Pi 版本
  // （旧 manifest 无 version 字段时回退 piVersion，保持历史夹具/锚点兼容）。
  const packageVersion = typeof manifest.version === 'string' ? manifest.version : manifest.piVersion
  for (const [platformArch, asset] of Object.entries(manifest.piAssets)) {
    let metadata
    try {
      const response = await fetch(`${registry.replace(/\/$/, '')}/@zhushanwen/pi-binary-${platformArch}/${packageVersion}`, { signal: AbortSignal.timeout(30_000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      metadata = await response.json()
    } catch (error) {
      throw new CompatError('COMPAT_PI_REGISTRY_UNAVAILABLE', 3, [error.message])
    }
    // 双形态兼容：registry 版本端点返回版本文档（顶层 dist，npmjs）或 packument
    // （versions[version].dist，镜像）——与 registry-anchor.mjs 的解析对齐
    const integrity = metadata?.dist?.integrity ?? metadata?.versions?.[packageVersion]?.dist?.integrity
    if (integrity !== asset.integrity) throw new CompatError('COMPAT_PI_ANCHOR_MISMATCH', 1, [`pi:${platformArch}`])
  }
}

// 命令表分发：每个子命令一个 handler，返回 { result, exitCode }（默认 exitCode 0；
// selftest 是唯一约定 exit code 的命令）。未知命令与原 switch default 同义 = COMPAT_USAGE。
const commands = {
  judge: runJudgeCommand,
  faces: runFacesCommand,
  selftest: runSelftestCommand,
  manifest: runManifestCommand,
  'anchor-verify': runAnchorVerifyCommand,
  explain: runExplainCommand,
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const run = commands[options.command]
  if (run === undefined) throw new CompatError('COMPAT_USAGE', 2)
  const { result, exitCode = 0 } = await run(options)
  emit(result, options)
  if (options.pr && options.args.length === 0) console.log('faces-ok')
  return exitCode
}

async function runJudgeCommand(options) {
  if (options.pr) return judgePrCommand(options)
  return judgePlainCommand(options)
}

async function judgePlainCommand(options) {
  if (options.args.length !== 0 || options.base !== undefined) throw new CompatError('COMPAT_USAGE', 2)
  const result = await judge(requireOption(options, 'from'), requireOption(options, 'to'))
  if (options.out !== undefined) {
    await mkdir(dirname(resolve(options.out)), { recursive: true })
    await writeFile(resolve(options.out), `${JSON.stringify(result)}\n`)
  }
  return { result, exitCode: 0 }
}

async function judgePrCommand(options) {
  if (options.args.length !== 0) throw new CompatError('COMPAT_USAGE', 2)
  if (options.from !== undefined || options.to !== undefined) {
    if (options.base !== undefined) throw new CompatError('COMPAT_USAGE', 2)
    // 显式 from/to 的 PR 形态：结论已在 result 里，另补一行 faces-ok 作为
    // 「面扫描通过」的固定标记（B-C15 的门禁断言读它）。
    return { result: await judge(requireOption(options, 'from'), requireOption(options, 'to')), exitCode: 0 }
  }
  return { result: await judgePrBaseCommand(options), exitCode: 0 }
}

async function judgePrBaseCommand(options) {
  const base = options.base
  if (base === undefined) throw new CompatError('COMPAT_USAGE', 2)
  await assertNoUnregisteredFaces('HEAD')
  // base 只作对照输入：PR 场景（浅 clone / 远端 ref 名）下 base 树可能不可解析，
  // 这不该让「to 侧无 schema 违规」这件事实变成 exit 3。可解析才跑对照判定。
  let changed = []
  try { changed = await changedSchemaPaths(base) } catch { changed = [] }
  let result
  if (changed.length > 0) {
    // PR 门禁必须保留 undecidable / no-schema 的红：吞掉它们等于把「判定器不能判」
    // 降级成放行（U12 / P3：最终 PR 合并前必须拦截未定档）。base 侧不可解析才降级
    // 为不输出对照结论，判定器自身的 exit 3 一律透传。
    try {
      result = await judge(base, 'HEAD')
    } catch (error) {
      if (error instanceof CompatError && error.code !== 'COMPAT_SCHEMA_UNLOADABLE') throw error
      result = { status: 'faces-ok', changedSchemaFiles: changed.length, comparisonSkipped: error.code }
    }
  }
  result ??= { status: 'faces-ok', changedSchemaFiles: changed.length }
  return result
}

async function runFacesCommand(options) {
  if (options.args.length !== 0) throw new CompatError('COMPAT_USAGE', 2)
  return { result: faceTable(await loadTree(requireOption(options, 'tree'))), exitCode: 0 }
}

async function runSelftestCommand(options) {
  if (options.args.length !== 0) throw new CompatError('COMPAT_USAGE', 2)
  const result = runSelftest(await loadTree(requireOption(options, 'contracts')))
  if (result.mismatches > 0) {
    result.status = 'selftest-failed'
    return { result, exitCode: 1 }
  }
  return { result, exitCode: 0 }
}

async function runManifestCommand(options) {
  if (options.args.length !== 0) throw new CompatError('COMPAT_USAGE', 2)
  return { result: await manifest(options), exitCode: 0 }
}

async function runAnchorVerifyCommand(options) {
  if (options.args.length !== 0) throw new CompatError('COMPAT_USAGE', 2)
  const from = requireOption(options, 'from')
  const anchorCommit = requireOption(options, 'anchor-commit')
  if (resolveCommit(from) !== anchorCommit) throw new CompatError('COMPAT_ANCHOR_MISMATCH', 1, [from])
  if (options.manifest !== undefined || options['anchor-manifest-sha256'] !== undefined) {
    await verifyAnchorFile(requireOption(options, 'manifest'), options['anchor-manifest-sha256'])
    await verifyPiAnchor(requireOption(options, 'manifest'), options['pi-registry'] ?? 'https://registry.npmmirror.com')
  }
  return { result: { status: 'anchor-matched' }, exitCode: 0 }
}

const explanations = {
  compatible: '产出集包含于消费接受集。',
  incompatible: '产出集未被消费接受集包含；reasons 给出具体反例。',
  undecidable: 'schema 超出判定器能力；列出的关键词必须改写或扩展判定器。',
  'no-schema': 'customType 未登记契约 schema；须补 schema 与 CONTRACTS 索引。',
}

async function runExplainCommand(options) {
  if (options.args.length !== 1) throw new CompatError('COMPAT_USAGE', 2)
  if (!Object.hasOwn(explanations, options.args[0])) throw new CompatError('COMPAT_USAGE', 2)
  return { result: { status: options.args[0], explanation: explanations[options.args[0]] }, exitCode: 0 }
}

try {
  process.exitCode = await main()
} catch (error) {
  const failure = error instanceof CompatError
    ? error
    : error instanceof SyntaxError
      ? new CompatError('COMPAT_INPUT_INVALID', 3, [error.message])
      : new CompatError('COMPAT_INPUT_INVALID', 3, [error instanceof Error ? error.message : String(error)])
  emit({ error: failure.code, details: failure.details }, { json: true })
  process.exitCode = failure.exitCode
} finally {
  await cleanupTemporaryTrees()
}
