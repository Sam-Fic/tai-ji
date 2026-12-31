#!/usr/bin/env node
/**
 * quota-call-refresh B4 阴性静态扫描（轻量形态替代真机路径：协议面冻结核对）。
 *
 * 断言四件事（acceptance.md B4 行为契约）：
 *   A1 runtime 无新增帧类型：`packages/shared/src/protocol.ts` 的 ServerMessageType
 *      联合成员集合相对基线（main 分支同文件）只允许新增豁免清单内的帧类型。
 *      豁免清单（唯一一条，附理由）：
 *        - config.quotaCallRefresh：阈值配置域（design.md 目标 G4）。get/set reply +
 *          broadcast + sendInitialState 三用同一 payload（config.terminalConfig /
 *          config.retryConfig 同款范式），不新增 wire 帧形状，故允许其作为新帧类型登记。
 *      豁免之外的任何新增帧类型（或任何帧类型被删）即红——extensions/ 派发链零改动
 *      （design.md G5/G6）意味着 runtime 面除上述配置帧外必须完全冻结。
 *   A2 protocol 仅 additive 可选字段：git diff main...HEAD 中
 *      `session.subagentEntriesAppended` 条目的新增只能是 `model?: string`
 *      （孙进程生效模型 stamp 透传，design.md 裁决③），且不得删除该条目任何字段、
 *      不得新增必填字段。
 *   A3 禁改路径零改动：git diff main...HEAD -- extensions/ e2e/ 为空。
 *   A4 探针已登记 e2e-map：docs/testing/e2e-map.json 存在 id=E2E-QUOTACALL-01 的
 *      rule，其 assets 含 scripts/verify-quota-call-refresh.mjs（scripts/ 看护根）。
 *
 * 退出码 0 = 全部通过；非 0 = 失败并打印期望 vs 实际。
 * 纯 node ESM，无第三方依赖。
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PROTOCOL_PATH = 'packages/shared/src/protocol.ts'
const BASELINE_REF = 'main'
const FORBIDDEN_PATHS = ['extensions/', 'e2e/']
const E2E_MAP_PATH = 'docs/testing/e2e-map.json'
const PROBE_RULE_ID = 'E2E-QUOTACALL-01'
const PROBE_ASSET_REF = 'scripts/verify-quota-call-refresh.mjs'
const TEE_FRAME_ENTRY = 'session.subagentEntriesAppended'

/** A1 豁免清单：唯一允许的新增 ServerMessageType（理由见文件头注释）。 */
const SERVER_FRAME_EXEMPTIONS = new Map([
  ['config.quotaCallRefresh', 'G4 阈值配置 reply/broadcast/sendInitialState 三用范式，不新增 wire 帧形状'],
])

const checks = []
let failed = false

function report(id, ok, detail) {
  checks.push({ id, ok })
  if (!ok) failed = true
  const line = `${ok ? 'PASS' : 'FAIL'} ${id}${detail ? `: ${detail}` : ''}`
  console.log(line)
}

function git(args) {
  return execFileSync('git', ['-c', 'core.quotePath=false', '-C', REPO_ROOT, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
}

function tryGit(args) {
  try {
    return { ok: true, out: git(args) }
  } catch (err) {
    return { ok: false, err: String(err && err.message ? err.message : err) }
  }
}

function stripLineComment(line) {
  const i = line.indexOf('//')
  return i === -1 ? line : line.slice(0, i)
}

/** 提取 ServerMessageType 联合的成员字面量集合（跳过注释，遇联合终止即停）。 */
function extractServerMessageTypes(src) {
  const lines = src.split('\n')
  const start = lines.findIndex((l) => /^export type ServerMessageType\s*=/.test(l))
  if (start === -1) throw new Error('protocol.ts 中未找到 `export type ServerMessageType =`')
  const members = []
  for (let i = start; i < lines.length; i++) {
    if (i > start) {
      const body = stripLineComment(lines[i]).trim()
      if (body !== '' && !body.startsWith('|')) break
    }
    for (const m of stripLineComment(lines[i]).matchAll(/'([^']+)'/g)) members.push(m[1])
  }
  return members
}

/** 提取某 ServerMessageMapBase 条目（对象字面量）的字段表：Map<字段名, 是否可选>。 */
function extractEntryFields(src, entryKey) {
  const lines = src.split('\n')
  const keyIdx = lines.findIndex((l) => l.includes(`'${entryKey}':`))
  if (keyIdx === -1) throw new Error(`protocol.ts 中未找到条目 ${entryKey}`)
  let openIdx = -1
  for (let i = keyIdx; i < lines.length; i++) {
    if (lines[i].includes('{')) {
      openIdx = i
      break
    }
  }
  if (openIdx === -1) throw new Error(`条目 ${entryKey} 未找到对象字面量起始`)
  const fields = new Map()
  for (let i = openIdx + 1; i < lines.length; i++) {
    const line = stripLineComment(lines[i])
    const trimmed = line.trim()
    if (trimmed === '}') break
    const m = trimmed.match(/^([A-Za-z_$][\w$]*)(\?)?:/)
    if (m) fields.set(m[1], m[2] === '?')
  }
  return fields
}

/** diff 文本拆成新增/删除行（去掉 +++/--- 头）。 */
function splitDiff(diffText) {
  const added = []
  const removed = []
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added.push(line.slice(1))
    else if (line.startsWith('-')) removed.push(line.slice(1))
  }
  return { added, removed }
}

function matchField(line) {
  const m = line.trim().match(/^([A-Za-z_$][\w$]*)(\?)?:\s*(.*)$/)
  if (!m) return null
  return { name: m[1], optional: m[2] === '?', typeText: m[3] }
}

// ── 前置：基线引用必须存在（否则所有 git 断言无意义） ─────────────────────────
const baseline = tryGit(['rev-parse', '--verify', `${BASELINE_REF}^{commit}`])
if (!baseline.ok) {
  report('baseline_ref', false, `期望基线分支 ${BASELINE_REF} 存在，实际 git rev-parse 失败：${baseline.err}`)
  console.log('summary: baseline_ref_missing=1（git 断言全部无法执行）')
  process.exit(1)
}
report('baseline_ref', true, `基线 ${BASELINE_REF} @ ${baseline.out.trim().slice(0, 12)}`)

// ── A1 runtime 无新增帧类型（ServerMessageType 集合 vs 基线） ────────────────
{
  let ok = false
  let detail = ''
  try {
    const curSrc = readFileSync(join(REPO_ROOT, PROTOCOL_PATH), 'utf8')
    const baseSrc = git(['show', `${BASELINE_REF}:${PROTOCOL_PATH}`])
    const cur = extractServerMessageTypes(curSrc)
    const base = extractServerMessageTypes(baseSrc)
    const added = [...new Set(cur)].filter((m) => !base.includes(m))
    const removed = base.filter((m) => !cur.includes(m))
    const unexpected = added.filter((m) => !SERVER_FRAME_EXEMPTIONS.has(m))
    ok = unexpected.length === 0 && removed.length === 0
    detail =
      `基线 ${base.length} 帧 / 当前 ${cur.length} 帧；新增 [${added.join(', ') || '无'}]` +
      `（豁免 [${[...SERVER_FRAME_EXEMPTIONS.keys()].join(', ')}]）；删除 [${removed.join(', ') || '无'}]` +
      (ok ? '' : `；期望新增 ⊆ 豁免清单且删除为空，实际新增越权 [${unexpected.join(', ')}] 删除 [${removed.join(', ')}]`)
    if (!ok && unexpected.length === 0 && removed.length > 0) {
      detail += '；期望无帧类型被删除（集合与基线一致），实际发生删除'
    }
  } catch (err) {
    detail = `期望成功提取 ServerMessageType 集合并比对，实际异常：${String(err && err.message ? err.message : err)}`
  }
  report('A1_server_message_types_no_new', ok, detail)
}

// ── A2 protocol 仅 additive 可选字段（tee 帧条目） ──────────────────────────
{
  let ok = false
  let detail = ''
  const diffRes = tryGit(['diff', `${BASELINE_REF}...HEAD`, '--', PROTOCOL_PATH])
  if (!diffRes.ok) {
    detail = `期望 git diff ${BASELINE_REF}...HEAD -- ${PROTOCOL_PATH} 可执行，实际失败：${diffRes.err}`
  } else {
    try {
      const curSrc = readFileSync(join(REPO_ROOT, PROTOCOL_PATH), 'utf8')
      const baseSrc = git(['show', `${BASELINE_REF}:${PROTOCOL_PATH}`])
      const curFields = extractEntryFields(curSrc, TEE_FRAME_ENTRY)
      const baseFields = extractEntryFields(baseSrc, TEE_FRAME_ENTRY)
      const { added, removed } = splitDiff(diffRes.out)

      const addedFields = added
        .map(matchField)
        .filter((f) => f !== null && curFields.has(f.name))
        .map((f) => ({ name: f.name, optional: curFields.get(f.name) }))
      const addedNames = [...new Set(addedFields.map((f) => f.name))]
      const removedFields = removed
        .map(matchField)
        .filter((f) => f !== null && baseFields.has(f.name))
        .map((f) => f.name)
      const removedNames = [...new Set(removedFields)]

      const onlyAdditiveModel =
        addedNames.length === 1 &&
        addedNames[0] === 'model' &&
        curFields.get('model') === true &&
        added.some((l) => l.trim() === 'model?: string')
      ok = onlyAdditiveModel && removedNames.length === 0 && !removed.some((l) => l.includes(TEE_FRAME_ENTRY))
      detail =
        `条目 ${TEE_FRAME_ENTRY}：新增字段 [${addedNames.join(', ') || '无'}]` +
        `（期望仅 model 且可选，类型行 \`model?: string\` 在场=${added.some((l) => l.trim() === 'model?: string')}）；` +
        `删除字段 [${removedNames.join(', ') || '无'}]（期望空）；` +
        `条目键行被删除=${removed.some((l) => l.includes(TEE_FRAME_ENTRY))}`
    } catch (err) {
      detail = `期望成功解析 diff 与条目字段，实际异常：${String(err && err.message ? err.message : err)}`
    }
  }
  report('A2_protocol_additive_optional_only', ok, detail)
}

// ── A3 禁改路径零改动（extensions/ 派发链、e2e/） ───────────────────────────
{
  const res = tryGit(['diff', `${BASELINE_REF}...HEAD`, '--stat', '--', ...FORBIDDEN_PATHS])
  const ok = res.ok && res.out.trim() === ''
  const detail = res.ok
    ? `git diff ${BASELINE_REF}...HEAD --stat -- ${FORBIDDEN_PATHS.join(' ')} 输出${res.out.trim() === '' ? '为空（期望空）' : `非空：\n${res.out.trim()}`}`
    : `期望 diff 可执行，实际失败：${res.err}`
  report('A3_forbidden_paths_unchanged', ok, detail)
}

// ── A4 探针已登记 e2e-map ──────────────────────────────────────────────────
{
  let ok = false
  let detail = ''
  try {
    const map = JSON.parse(readFileSync(join(REPO_ROOT, E2E_MAP_PATH), 'utf8'))
    const rules = Array.isArray(map.rules) ? map.rules : []
    const rule = rules.find((r) => r && r.id === PROBE_RULE_ID)
    if (!rule) {
      detail = `期望 ${E2E_MAP_PATH} 存在 id=${PROBE_RULE_ID} 的 rule，实际未找到（共 ${rules.length} 条 rule）`
    } else {
      const refs = Array.isArray(rule.assets) ? rule.assets.map((a) => a && a.ref) : []
      const hasProbe = refs.includes(PROBE_ASSET_REF)
      ok = hasProbe
      detail = `rule ${PROBE_RULE_ID} assets=[${refs.join(', ')}]；期望含 ${PROBE_ASSET_REF}，实际${hasProbe ? '在场' : '缺席'}（e2e_map_registered=1）`
    }
  } catch (err) {
    detail = `期望读取并解析 ${E2E_MAP_PATH}，实际异常：${String(err && err.message ? err.message : err)}`
  }
  report('A4_e2e_map_registered', ok, detail)
}

// ── A5：探针身份 env 剥离清单 ⊇ SDK SUBAGENT_IDENTITY_ENV（D4-10 机器对账）──
// 清单是 SSOT 手抄副本——无对账则 SDK 新增身份键时探针静默漏剥（今日中性、潜伏脆弱）。
try {
  const sdk = readFileSync(
    join(process.cwd(), 'packages/subagent-core/src/execution/pi/process/identity-env.ts'),
    'utf8',
  )
  const probe = readFileSync(join(process.cwd(), 'scripts/verify-quota-call-refresh.mjs'), 'utf8')
  const need = [...sdk.matchAll(/"PI_SUBAGENT_[A-Z_]+"/g)].map((m) => m[0].slice(1, -1))
  const miss = need.filter((k) => !probe.includes(`'${k}'`))
  report(
    'A5_probe_identity_env_superset',
    miss.length === 0,
    `core 身份键 ${need.length} 个，探针${miss.length === 0 ? '全覆盖' : '缺失 [' + miss.join(', ') + ']'}（probe_identity_env_superset=${miss.length === 0 ? 1 : 0}）`,
  )
} catch (err) {
  report('A5_probe_identity_env_superset', false, `读取 core 身份键/探针异常：${String(err && err.message ? err.message : err)}`)
}


// ── 汇总 ──────────────────────────────────────────────────────────────────
const passed = checks.filter((c) => c.ok).length
console.log(
  `summary: checks=${checks.length} passed=${passed} ` +
    `server_message_types_no_new=${checks.find((c) => c.id === 'A1_server_message_types_no_new')?.ok ? 1 : 0} ` +
    `protocol_additive_only=${checks.find((c) => c.id === 'A2_protocol_additive_optional_only')?.ok ? 1 : 0} ` +
    `forbidden_paths_unchanged=${checks.find((c) => c.id === 'A3_forbidden_paths_unchanged')?.ok ? 1 : 0} ` +
    `e2e_map_registered=${checks.find((c) => c.id === 'A4_e2e_map_registered')?.ok ? 1 : 0} ` +
    `probe_identity_env_superset=${checks.find((c) => c.id === 'A5_probe_identity_env_superset')?.ok ? 1 : 0}`,
)
// A5 对账必须在场（D4-10 变异判别）：被摘除时汇总缺项即红——防「删除对账」静默存活
if (!checks.some((c) => c.id === 'A5_probe_identity_env_superset')) {
  console.log('result: FAIL（A5_probe_identity_env_superset 对账缺失——摘除对账即红）')
  process.exit(1)
}
if (failed) {
  console.log('result: FAIL（期望 vs 实际见上方 FAIL 行）')
  process.exit(1)
}
console.log('result: PASS')
process.exit(0)