/**
 * b11/b12 探针共享装配（branch-host-projection 专用；只读复用 verify-taiji 技能库，
 * 禁改技能实体）。
 *
 * - 实例：createInstance（dev 实例 + mock-http LLM 孙进程可达 + TAIJI_WORKFLOW2=1 入口
 *   分流——桌面装配链装载本扩展 staged bundle，env 是 workflow2 入口的唯一可控切换面）。
 * - 主 actor 动态剧本：script 对象引用保留，session.create 拿到 sid 后向主队列追加步骤
 *   （mock-llm 的 selectQueue 每请求活读 script[key]——追加步骤后续 turn 消费）。
 * - workflow 脚本夹具：mkdtemp 自建自清（绝对路径直传 workflow_run）。
 * - 断言：obs/finish 同 _lib.mjs 语义（exit 0 = 全绿；SUMMARY 行机器可读）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..', '..')
export { REPO as repoRoot }

const INSTANCE_LIB = path.join(REPO, '.agents', 'skills', 'verify-taiji', 'scripts', 'lib', 'instance.mjs')

/** ok=true → 断言过；ok=false → FAIL。随记账（results）供 finish() 汇总退出码。 */
const results = []
export function obs(id, ok, detail) {
  results.push({ id, ok: !!ok })
  process.stdout.write(`OBS ${id} ${ok ? 'ok' : 'FAIL'} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
/** 收尾判定：汇总并返回退出码（0 = 全部 obs 通过）。零断言（早退未过任何 obs）= 假绿，恒非零。 */
export function finish(label) {
  const failed = results.filter((r) => !r.ok)
  process.stdout.write(`\nSUMMARY ${label} ${results.length - failed.length}/${results.length}\n`)
  if (results.length === 0) return 1
  return failed.length > 0 ? 1 : 0
}
export function fact(id, detail) {
  process.stdout.write(`FACT ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** workflow 脚本夹具目录（mkdtemp 自建自清）。 */
export function createScriptDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `wf2-${label}-`))
}

/** workflow 脚本夹具（b11/b12 断言面专用；@pi-meta 必填 name/description）。 */
export function writeWorkflowScripts(dir) {
  // 场景：非 clean 终局（托盘副标题 [script: terminated=max-rounds] 断言载体；
  // phase("solo") 单静态点；run.settled.result 携带 terminated 非白名单值）。
  const nonclean = `/* @pi-meta
name: viz-nonclean
description: Probe script that settles with a non-clean business outcome tag.
phases:
  - solo
parameters:
  type: object
  properties: {}
*/
phase("solo");
log("viz-nonclean: solo step");
await agent({ prompt: "quick check, reply briefly", name: "solo-1", model: "mockllm/mock-sub-a" });
return { clean: false, terminated: "max-rounds", summary: "stopped early by probe" };
`
  // 场景：两轮 Review/Aggregate/Fix（跨阶段调用点 + Cycle 泳道断言载体）。
  const cycle = `/* @pi-meta
name: viz-cycle-flow
description: Probe script with two Review/Aggregate/Fix cycles for canvas lanes.
phases:
  - Review
  - Aggregate
  - Fix
parameters:
  type: object
  properties:
    rounds:
      type: integer
*/
const rounds = Number($ARGS.rounds ?? 2);
for (let r = 1; r <= rounds; r++) {
  phase("Review");
  log(\`cycle round \${r} review start\`);
  const issue = await agent({ prompt: \`review round \${r}: name one issue briefly\`, name: \`reviewer-r\${r}\`, model: "mockllm/mock-sub-a" });
  phase("Aggregate");
  log(\`cycle round \${r} aggregate start\`);
  await agent({ prompt: \`aggregate this: \${String(issue).slice(0, 200)}\`, name: \`aggregator-r\${r}\`, model: "mockllm/mock-sub-a" });
  if (r === 1) {
    phase("Fix");
    log(\`cycle round 1 fix start\`);
    await failFast({ prompt: \`fix the issue from round \${r}\` }, r);
  }
}
async function failFast(opts, r) {
  return agent({ ...opts, name: \`fixer-r\${r}\`, model: "mockllm/mock-sub-a" });
}
`
  // 场景：慢跑（模型热切的 running 窗口载体；串行三步拉长 running 态）。
  const slow = `/* @pi-meta
name: viz-slow-flow
description: Probe script with three sequential steps to hold the run in running state.
phases:
  - work
parameters:
  type: object
  properties: {}
*/
phase("work");
for (let i = 1; i <= 8; i++) {
  log("slow step " + i + " start");
  await agent({ prompt: "report item " + i + " in one short sentence", name: "slow-" + i, model: "mockllm/mock-sub-a" });
}
`
  // 场景：不可解析源码（动态拼接 → acorn parse 失败 → parsed:false 骨架不可用兜底载体）。
  const broken = [
    '/* @pi-meta',
    'name: viz-broken-flow',
    'description: Probe script built by string concatenation (unparseable source).',
    'phases:',
    '  - solo',
    'parameters:',
    '  type: object',
    '  properties: {}',
    '*/',
    'phase("solo");',
    'const src = "await agent({ prompt: \\"dyn\\", name: \\"dyn-1\\" })";',
  ].join('\n')
  fs.writeFileSync(path.join(dir, 'viz-nonclean.workflow.js'), nonclean)
  fs.writeFileSync(path.join(dir, 'viz-cycle-flow.workflow.js'), cycle)
  fs.writeFileSync(path.join(dir, 'viz-slow-flow.workflow.js'), slow)
  // 不可解析：拼接后 eval 形态（语法合法但静态解析不含 agent 裸调用——实际用语法破损
  // 形态更直接：截断的 await 表达式 = parse error）。
  fs.writeFileSync(path.join(dir, 'viz-broken-flow.workflow.js'), `${broken}\n`)
  return {
    nonclean: path.join(dir, 'viz-nonclean.workflow.js'),
    cycle: path.join(dir, 'viz-cycle-flow.workflow.js'),
    slow: path.join(dir, 'viz-slow-flow.workflow.js'),
    broken: path.join(dir, 'viz-broken-flow.workflow.js'),
  }
}

/** b11/b12 实例装配（TAIJI_WORKFLOW2=1 分流 + 主 actor 队列引用透出）。 */
export function makeScript() {
  const script = {
    'mockllm/mock-1': [],
    'mockllm/mock-sub-a': [],
    // 分阶段主 actor 队列（每阶段独立 session + 独立主模型——游标确定性：
    // 单一主队列的游标随通知回合数漂移，prompt 会落进 steer 被丢弃）
    'mockllm/mock-p2': [],
    'mockllm/mock-p3': [],
    'mockllm/mock-p4': [],
    'mockllm/mock-p5': [],
  }
  return script
}

/** 分阶段主模型 ref（阶段 k 的主 actor 队列键；探针阶段序 = makeScript 键序）。 */
export function mainModelOf(phase) {
  return `mock-p${phase}`
}

/** 会话主模型 = 分阶段队列键（session.create 的 model 覆盖；pi 子进程 spawn 时读 models.json）。 */
export function sessionModelRef(phase) {
  return `mockllm/mock-p${phase}`
}

/** 阶段 1 主 actor 队列追加（mock-1 = batch 阶段专属 session 的主模型）。 */
export function pushMain(script, steps) {
  script['mockllm/mock-1'].push(...steps)
}

/** 分阶段主 actor 队列追加（该阶段 session 的专属游标——零跨阶段漂移）。 */
export function pushPhase(script, phase, steps) {
  script[`mockllm/mock-p${phase}`].push(...steps)
}

/** 成员 actor 队列填充（N 条短回复步；batch 串行消费）。 */
export function fillMembers(script, count, text = 'member reply: done') {
  for (let i = 0; i < count; i++) {
    script['mockllm/mock-sub-a'].push({ text, stopReason: 'stop' })
  }
}

/** runs 目录（taiji 宿主布局 ADR-0141 会话存储树）。 */
export function runsDirOf(dataDir, sid) {
  return path.join(dataDir, 'ext-sessions', String(sid), 'workflow', 'runs')
}

/** 读 runs 目录全部新格式 journal（排除 *.record.jsonl；损坏行跳过）。 */
export function readJournals(dir) {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && !f.endsWith('.record.jsonl'))
    .map((f) => {
      const p = path.join(dir, f)
      try {
        const events = fs
          .readFileSync(p, 'utf8')
          .split('\n')
          .filter((l) => l.trim() !== '')
          .map((l) => JSON.parse(l))
        return { runId: f.slice(0, -'.jsonl'.length), path: p, events }
      } catch {
        return { runId: f.slice(0, -'.jsonl'.length), path: p, events: [] }
      }
    })
}

/** 条件等待 journal 内出现谓词命中（禁盲 sleep；返回命中的 journal）。 */
export async function waitForJournal(pi, dir, predicate, timeoutMs = 60000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  let polls = 0
  let lastFactAt = 0
  while (Date.now() < deadline) {
    polls += 1
    const journals = readJournals(dir)
    if (Date.now() - lastFactAt > 5000) {
      lastFactAt = Date.now()
      process.stdout.write(`DEBUG waitJournal polls=${polls} exists=${fs.existsSync(dir)} journals=${journals.length} events=${journals.map((j) => j.events.length).join(',')} dir=${dir}\n`)
    }
    for (const journal of journals) {
      if (predicate(journal) === true) return journal
    }
    if (pi?.child !== undefined && pi.child.exitCode !== null) return undefined
    await sleep(intervalMs)
  }
  process.stdout.write(`DEBUG waitJournal EXHAUSTED polls=${polls} dir=${dir}\n`)
  return undefined
}


/** pi 空闲探测（occupancy 帧事实判定，非时间窗）：最后一条 occupancy 帧的 turn=idle。
 *  发下个 prompt 前必等——run 活跃期发出的 prompt 被 pi 按 steer 语义消费且回合结束后
 *  丢弃（t1 同款教训），探针回合必须对齐空闲边界。 */
export async function waitIdle(proto, sid, timeoutMs = 60000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const frames = proto.events.filter((e) => e.type === 'session.occupancy' && e.payload?.sessionId === sid)
    const last = frames[frames.length - 1]
    if (last !== undefined && last.payload?.turn === 'idle') return true
    await sleep(intervalMs)
  }
  return false
}

/** 条件等待 RPC 谓词命中。 */
export async function waitFor(fn, timeoutMs = 30000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await fn()
    if (v !== undefined && v !== false) return v
    await sleep(intervalMs)
  }
  return undefined
}

/** 主会话 session JSONL 全文（workflow-result / toolResult 检索用）。 */
export function findSessionJsonl(dataDir, sid) {
  const sessionFile = path.join(dataDir, 'agent', 'sessions')
  const hits = []
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(p)
      else if (entry.name.endsWith('.jsonl') && entry.name.includes(String(sid))) hits.push(p)
    }
  }
  walk(sessionFile)
  return hits[0]
}

/** session jsonl 内检索 toolResult 文本（session_read 调用证据）。 */
export function toolResultTexts(sessionFile) {
  if (sessionFile === undefined || !fs.existsSync(sessionFile)) return []
  const out = []
  for (const line of fs.readFileSync(sessionFile, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    try {
      const entry = JSON.parse(line)
      const message = entry.message ?? entry
      if (message?.role !== 'toolResult') continue
      const content = message.content
      const text = Array.isArray(content)
        ? content.map((c) => (typeof c === 'string' ? c : c?.text ?? '')).join('\n')
        : typeof content === 'string'
          ? content
          : ''
      if (text !== '') out.push(text)
    } catch {
      /* 坏行跳过 */
    }
  }
  return out
}

/** instance 装配（env 分流 + 名称隔离；调用方 dispose）。 */
export async function createProbeInstance({ name, script, dataDir, tps = 0 }) {
  const mod = await import(INSTANCE_LIB)
  const instance = mod.createInstance({
    repo: REPO,
    name,
    ...(dataDir !== undefined ? { dataDir } : {}),
    env: { TAIJI_WORKFLOW2: '1' },
    llm: { responses: script, mainModel: 'mock-1', subModel: 'mock-sub-a', ...(tps > 0 ? { tps } : {}) },
    background: true,
  })
  return instance
}

/**
 * models.json 追加分阶段主模型（launch 后、session.create 前调用）：pi 子进程按
 * session spawn 读同一份 models.json——新模型对新 session 立即可用（目录校验过）。
 */
export function registerPhaseModels(dataDir, phases) {
  const modelsPath = path.join(dataDir, 'agent', 'models.json')
  const parsed = JSON.parse(fs.readFileSync(modelsPath, 'utf8'))
  const provider = parsed.providers?.mockllm
  if (provider === undefined) throw new Error('mockllm provider missing in models.json')
  const existing = new Set((provider.models ?? []).map((m) => m.id))
  for (const phase of phases) {
    const id = mainModelOf(phase)
    if (existing.has(id)) continue
    provider.models.push({ id, name: id, reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })
  }
  fs.writeFileSync(modelsPath, `${JSON.stringify(parsed, null, 2)}\n`)
}

/**
 * notify 回合完成等待（文件事实判定）：journal settle 后 delivery 通知触发主 actor
 * 的反应回合（系统通知 entry + assistant 回复两行）——等该回合落盘完成再发下个
 * prompt（非 blind sleep：条件 = session jsonl 出现 settle 后新增的 assistant 行）。
 */
export async function waitNotifyTurnDone(sessionFile, baselineLines, timeoutMs = 30000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (sessionFile !== undefined && fs.existsSync(sessionFile)) {
      const count = fs.readFileSync(sessionFile, 'utf8').split('\n').filter((l) => l.trim() !== '').length
      if (count >= baselineLines + 2) return true
    }
    await sleep(intervalMs)
  }
  return false
}

/** 当前 session jsonl 行数（waitNotifyTurnDone 的基线锚）。 */
export function sessionLineCount(sessionFile) {
  if (sessionFile === undefined || !fs.existsSync(sessionFile)) return 0
  return fs.readFileSync(sessionFile, 'utf8').split('\n').filter((l) => l.trim() !== '').length
}
