/**
 * B9（branch-templates-compat）：双平台构建闭包 + RFL Schema 防脱节机检 + zcode 零破坏。
 *
 * 断言面（acceptance.md B9 + branch-templates-compat 任务书）：
 * ① build-review-fix-loop.mjs --check 漂移零输出 exit 0（pi 产物 + ~/.zcode saved 副本
 *   与重生成结果逐字节一致——zcode 产物逐字节未变的机验形态）；
 * ② RFL schema 双向机检绿：pi 产物 aggregatorSchema.properties 含 suggestion_ids 且与
 *   must_fix_ids 共享 issueEntryItemSchema、根级 additionalProperties:false、
 *   freshState() 不含 JSON Schema 关键字、prompt 声明字段集合 ↔ schema properties
 *   双向一致；真实 ajv 校验器：合法聚合对象（suggestion>0 带完整 suggestion_ids）通过
 *   + detectLedgerDefect 全通过，注入未知键即时拒止（#01a2686c 死锁修复闭环）；
 * ③ ls packages/subagent-core/workflows/*.dwf.ts 零匹配（.dwf.ts 不落 pi 包目录）；
 * ④ 全部内置模板（现存 review-fix-loop.js，batch.js 已随 subagent_batch 退役）
 *   新沙箱静态检查零违规、零 workerData.scriptPath 守卫、零本地 require、
 *   零 script-syntax.ts 耦合；
 * ⑤ 实载仓外现役产物 wait-until.js（零 agent 路径）在真实 Worker 闭包沙箱
 *   （WorkflowWorkerHost + buildWorkerScript，与引擎同一条沙箱代码路径）完整执行：
 *   file-present 检查起点即满足 → 结构化完成报告 return，零 step-call、零 agent 成本。
 *
 * 运行：node scripts/probes/workflow-redesign/b9-templates-compat.mjs（exit 0 + B9_PASS）
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { register } from 'node:module'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..', '..')
const WF_DIR = join(repo, 'packages', 'subagent-core', 'workflows')
const BUILDER = join(repo, 'packages', 'subagent-core', 'scripts', 'build-review-fix-loop.mjs')
const requireLib = createRequire(import.meta.url)

// ── 断言记账（与 _lib.mjs 同款观测面）─────────────────────────────
const results = []
function obs(id, ok, detail) {
  results.push({ id, ok: !!ok })
  process.stdout.write(`OBS ${id} ${ok ? 'ok' : 'FAIL'} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
function finish(label) {
  const failed = results.filter((r) => !r.ok)
  process.stdout.write(`\nSUMMARY ${label} ${results.length - failed.length}/${results.length}\n`)
  if (results.length === 0) return 1
  return failed.length > 0 ? 1 : 0
}
function fact(id, detail) {
  process.stdout.write(`FACT ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}

// TS resolve 钩子（extensionless 相对 import 补 .ts；读 workflow2 static-check 用）
const HOOK_SRC = `
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\\.[a-z]+$/.test(specifier)) {
    const parentPath = context.parentURL ? fileURLToPath(context.parentURL) : undefined;
    if (parentPath !== undefined) {
      const candidate = fileURLToPath(new URL(specifier, context.parentURL)) + '.ts';
      if (existsSync(candidate)) return nextResolve(pathToFileURL(candidate).href, context);
    }
  }
  return nextResolve(specifier, context);
}
`
register('data:text/javascript,' + encodeURIComponent(HOOK_SRC), import.meta.url)

const CORE = join(repo, 'packages', 'subagent-core')
process.env.TAIJI_AGENT_DATA_DIR = process.env.TAIJI_AGENT_DATA_DIR && process.env.TAIJI_AGENT_DATA_DIR.startsWith('/tmp') ? process.env.TAIJI_AGENT_DATA_DIR : join(requireLib('node:os').tmpdir(), 'wf2-b9-probe-data')

try {
  const piArtifact = readFileSync(join(WF_DIR, 'review-fix-loop.js'), 'utf8')

  // ══ ⓪ dwf 产物哈希快照（B9①「全部 5 份 .dwf.ts 产物逐字节未变」的基线）════
  const crypto = await import('node:crypto')
  const sha = (p) => crypto.createHash('sha256').update(readFileSync(p)).digest('hex')
  const repoRoot = resolve(CORE, '..', '..')
  const dwfPaths = [
    join(WF_DIR, 'review-fix-loop.dwf.ts'),
    ...['dev-merge-gates', 'pr-lifecycle', 'merge', 'wait-until'].map((n) => join(repoRoot, '.agents', 'workflows', `${n}.js`)),
  ]
  const dwfBefore = dwfPaths.filter(existsSync).map(sha)
  obs('B9/dwf-five-present', dwfPaths.every(existsSync), { missing: dwfPaths.filter((p) => !existsSync(p)) })

  // ══ ① 构建器 --check 零漂移 ══════════════════════════════════════
  const check = spawnSync('node', [BUILDER, '--check'], { cwd: CORE, encoding: 'utf8' })
  fact('b9-check-exit', check.status)
  obs('B9/check-zero-drift', check.status === 0, (check.stdout + check.stderr).trim().split('\n').slice(0, 4).join(' | '))
  const checkOut = check.stdout + check.stderr
  obs('B9/check-saved-synced', checkOut.includes('~/.zcode/workflows/review-fix-loop.dwf.ts'), 'saved 副本对账在本机执行（存在即拦滞后）')

  // ══ ② .dwf.ts 产物逐字节未变（acceptance B9①：构建管线零改动产物）══════════
  // 构建全程（① 的 --check）后哈希与 ⓪ 基线逐一比对；仓内那份另与已提交 HEAD 态对账。
  const { execFileSync } = await import('node:child_process')
  const dwfAfter = dwfPaths.filter(existsSync).map(sha)
  obs('B9/dwf-byte-identical-after-build', dwfBefore.length === dwfAfter.length && dwfBefore.every((h, i) => h === dwfAfter[i]), '构建前后 5 份哈希逐一一致')
  const repoDwfRel = 'packages/subagent-core/workflows/review-fix-loop.dwf.ts'
  const repoDwfHead = execFileSync('git', ['show', `:${repoDwfRel}`], { cwd: repoRoot, maxBuffer: 32 * 1024 * 1024 })
  obs('B9/dwf-committed-state-unchanged', Buffer.from(repoDwfHead).equals(readFileSync(join(WF_DIR, 'review-fix-loop.dwf.ts'))), '仓内 dwf 与已提交态逐字节一致')
  const savedPath = join(homedir(), '.zcode', 'workflows', 'review-fix-loop.dwf.ts')
  obs('B9/zcode-saved-present', existsSync(savedPath), savedPath)
  if (existsSync(savedPath)) {
    const saved = readFileSync(savedPath, 'utf8')
    // 壳注释里的 @@STITCH@@ 字样是合法既定形态（coverage-file-gate-exempt 注释）——
    // 只断言「无未展开的标记行」（stitch 后拼缝已换成 shared 全文）
    const unexpanded = /^\s*@@(?:STITCH|UTILS)@@\s*$/m.test(saved)
    obs('B9/zcode-saved-shape', saved.includes('zcode-workflow') && !unexpanded, 'saved 含 zcode frontmatter 且拼缝标记行已全部展开')
  }

  // ══ ③ RFL schema 双向机检 ═══════════════════════════════════════
  const schemaStart = piArtifact.indexOf('const issueEntryItemSchema = {')
  const fixStart = piArtifact.indexOf('const fixSchema = {')
  const freshStart = piArtifact.indexOf('function freshState() {')
  const freshEnd = piArtifact.indexOf('function loadState')
  obs('B9/artifact-sections-present', schemaStart > 0 && fixStart > schemaStart && freshStart > 0 && freshEnd > freshStart, { schemaStart, fixStart, freshStart, freshEnd })

  const schemaSection = piArtifact.slice(schemaStart, fixStart)
  const { issueEntryItemSchema, aggregatorSchema } = new Function(`${schemaSection}\n; return { issueEntryItemSchema, aggregatorSchema };`)()
  obs('B9/agg-root-additionalProperties-false', aggregatorSchema.additionalProperties === false, { additionalProperties: aggregatorSchema.additionalProperties })
  const props = aggregatorSchema.properties || {}
  obs('B9/suggestion-ids-in-properties', props.suggestion_ids !== undefined, { keys: Object.keys(props) })
  obs('B9/issue-entry-schema-shared', props.suggestion_ids?.items === issueEntryItemSchema && props.must_fix_ids?.items === issueEntryItemSchema, 'must_fix_ids/suggestion_ids 共享 issueEntryItemSchema（同构同漂移面）')

  const freshBody = piArtifact.slice(freshStart, freshEnd).replace(/^\s*\/\/.*$/gm, '')
  obs('B9/freshstate-no-schema-keywords', !/oneOf|items:|type:\s*["'](?:object|array)/.test(freshBody) && !freshBody.includes('suggestion_ids'), 'freshState() 无 JSON Schema 关键字（错位回归哨兵）')

  // prompt ↔ schema 双向（构建器 --check 已断言，此处从产物侧独立复算）
  const utils = requireLib(join(WF_DIR, 'review-fix-loop-utils.cjs'))
  const prompt = utils.buildAggregatorPrompt({ header: 'H', round: 1, max: 10, roundDir: '/d', reviewResults: [], prevFixResult: null, prevTitles: [] })
  const shapeAnchor = prompt.indexOf('"report_file"')
  const blockStart = prompt.lastIndexOf('{', shapeAnchor)
  const rest = prompt.slice(blockStart)
  const endAt = rest.search(/^\}/m)
  const shapeBlock = endAt >= 0 ? rest.slice(0, endAt) : rest.slice(0, 2000)
  const promptFields = [...shapeBlock.matchAll(/^ {2}"([a-z_]+)":/gm)].map((m) => m[1])
  const schemaFields = Object.keys(props)
  const missingInSchema = promptFields.filter((f) => !schemaFields.includes(f))
  const missingInPrompt = schemaFields.filter((f) => !promptFields.includes(f))
  obs('B9/prompt-schema-bidirectional', promptFields.length > 0 && missingInSchema.length === 0 && missingInPrompt.length === 0,
    { promptFields, missingInSchema, missingInPrompt })

  // 真实 ajv 校验器：suggestion>0 带完整 suggestion_ids 通过 + detectLedgerDefect 通过 + 未知键拒止
  const Ajv = requireLib('ajv')
  const ajv = new Ajv({ allErrors: true })
  const validate = ajv.compile(aggregatorSchema)
  const goodAgg = {
    report_file: '/d/aggregated.md',
    must_fix: 1,
    suggestion: 2,
    must_fix_ids: [{ id: 'MF-1', title: 'a', severity: 'major', adjudication: 'evidence', files: ['a.ts'], evidence: 'e', guidance: 'g' }],
    suggestion_ids: [
      { id: 'S-1', title: 's1', severity: 'minor', adjudication: 'evidence' },
      { id: 'S-2', title: 's2', severity: 'minor', adjudication: 'downgraded', note: 'weak evidence' },
    ],
    groups: [{ id: 'G1', issueIds: ['MF-1', 'S-1'] }],
    fixes_caution: [],
    scores: [],
  }
  const goodOk = validate(goodAgg)
  const ledgerDefect = utils.detectLedgerDefect(goodAgg)
  obs('B9/ajv-suggestion-ledger-pass', goodOk === true && ledgerDefect === null, { valid: goodOk, errors: validate.errors, ledgerDefect })

  const badAgg = { ...goodAgg, unknown_key: 'poison' }
  const badOk = validate(badAgg)
  obs('B9/ajv-unknown-key-rejected', badOk === false, { valid: badOk })

  // schema 缺 suggestion_ids 的旧形态（#01a2686c 复现对照）：strict 校验下带台账的聚合对象必拒
  const defectSchema = JSON.parse(JSON.stringify(aggregatorSchema))
  delete defectSchema.properties.suggestion_ids
  const validateDefect = ajv.compile(defectSchema)
  obs('B9/old-shape-would-deadlock', validateDefect(goodAgg) === false, '对照：旧 schema（缺 suggestion_ids）下同一聚合对象被拒 → aggregator-failure 死锁复现锚')

  // ══ ④ 全部内置模板新沙箱静态面 ═══════════════════════════════════
  const { checkScriptStaticSafety } = await import(join(CORE, 'src', 'workflow2', 'sandbox', 'static-check.ts'))
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  // 终端态脚本集：仅剩 review-fix-loop.js（重型工程流产物）。
  // 五个通用模板（chain/fan-out/map-reduce/parallel/scatter-gather）随 B13 删除面退役；
  // batch.js 随 subagent_batch 工具退役（subagent-domain-redesign M3）——不在盘是终态而非缺失。
  const SCRIPTS = ['review-fix-loop.js']
  let staticTotal = 0
  const parseFails = []
  for (const f of SCRIPTS) {
    const src = readFileSync(join(WF_DIR, f), 'utf8')
    const violations = checkScriptStaticSafety(src)
    staticTotal += violations.length
    try { new AsyncFunction('$ARGS', '$CTX', 'agent', 'phase', 'log', 'signal', 'require', src) } catch (e) { parseFails.push(`${f}: ${e.message.slice(0, 60)}`) }
  }
  obs('B9/templates-static-clean', staticTotal === 0 && parseFails.length === 0, { violations: staticTotal, parseFails, scripts: SCRIPTS })

  const legacyHits = {}
  for (const f of SCRIPTS) {
    const src = readFileSync(join(WF_DIR, f), 'utf8')
    const hits = ['workerData.scriptPath', '$MODEL', '$WORKSPACE', 'returnMeta: true', 'require(SCRIPT_DIR', 'script-syntax'].filter((k) => src.includes(k))
    if (hits.length > 0) legacyHits[f] = hits
  }
  obs('B9/templates-no-legacy-guards', Object.keys(legacyHits).length === 0, legacyHits)

  const wfJs = readdirSync(WF_DIR).filter((f) => f.endsWith('.js')).sort()
  obs('B9/workflows-dir-shape', JSON.stringify(wfJs) === JSON.stringify([...SCRIPTS].sort()), { files: wfJs })

  // ══ ⑤ 实载 wait-until.js 零 agent 路径在新闭包沙箱完成执行（acceptance B9③）══
  const waitUntilPath = join(repoRoot, '.agents', 'workflows', 'wait-until.js')
  const waitUntilSrc = readFileSync(waitUntilPath, 'utf8')
  // 剥块注释与 // 行注释后判调用点（NO_AGENT 注释行里的「agent(」字样不构成调用面）
  const waitUntilCode = waitUntilSrc.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
  obs('B9/wait-until-zero-agent-source', !/\bagent\s*\(/.test(waitUntilCode), '剥注释后源零 agent( 调用点（NO_AGENT 登记形态）')

  const { WorkflowWorkerHost } = await import(join(CORE, 'src', 'workflow2', 'sandbox', 'worker-host.ts'))
  const satisfiedFile = join(tmpdir(), `wf2-b9-wait-until-${process.pid}.ok`)
  writeFileSync(satisfiedFile, 'probe sample\n', 'utf8')
  const sandboxMessages = []
  const sandboxDone = new Promise((resolveSandbox) => {
    const host = new WorkflowWorkerHost({
      payload: {
        scriptSource: waitUntilSrc,
        args: {
          targetLabel: 'B9 探针样本文件',
          checks: JSON.stringify([{ type: 'file-present', path: satisfiedFile }]),
          pollSeconds: 5,
          maxRounds: 1,
          cwd: tmpdir(),
        },
        ctx: { runId: 'wf2-b9-wait-until', workspace: tmpdir() },
      },
      onMessage: (message) => {
        sandboxMessages.push(message)
        if (message.type === 'return' || message.type === 'error') resolveSandbox(message)
      },
      onExit: () => resolveSandbox({ type: 'exit-no-return' }),
    })
    host.start()
    // 断言语义超时（测试基建白名单⑤）：30s 无 return/error 判未完成（非运行时机制）
    setTimeout(() => resolveSandbox({ type: 'deadline' }), 30000)
  })
  const sandboxOutcome = await sandboxDone
  rmSync(satisfiedFile, { force: true })
  obs('B9/wait-until-zero-agent-runtime', !sandboxMessages.some((m) => m.type === 'step-call'), { messages: sandboxMessages.map((m) => m.type) })
  const waitReport = sandboxOutcome.type === 'return' && typeof sandboxOutcome.value === 'object' ? sandboxOutcome.value : undefined
  obs('B9/wait-until-completed', sandboxOutcome.type === 'return' && typeof waitReport?.conclusion === 'string' && waitReport.conclusion.includes('完成：全部 1 项条件已满足')
    && Array.isArray(waitReport.findings) && waitReport.findings.length === 1 && waitReport.findings[0].status === 'verified',
    { outcome: sandboxOutcome.type, conclusion: String(waitReport?.conclusion ?? '').slice(0, 120), findings: waitReport?.findings })
} catch (err) {
  process.stdout.write(`FATAL ${err && err.stack ? err.stack : String(err)}\n`)
  results.push({ id: 'B9/fatal', ok: false })
}

const code9 = finish('B9')
if (code9 === 0) process.stdout.write('B9_PASS\n')
process.exit(code9)
