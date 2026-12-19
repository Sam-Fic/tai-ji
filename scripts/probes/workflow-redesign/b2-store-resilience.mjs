#!/usr/bin/env node
/**
 * B2 轻量探针：真单文件持久化健壮性四场景（acceptance.md B2 行）。
 *
 * 轻量形态：零真实 pi、零真实子代理——存储/引擎直接 import 驱动（Node 24
 * strip-only + data: URL resolve 钩子），仅两处进程内真实 Worker（日志硬帽与
 * spill 场景的脚本沙箱），派发在引擎端口边界 stub。mkdtemp 自建自清；
 * TAIJI_AGENT_DATA_DIR 指向临时目录，绝不触碰 ~/.taiji。事件等待一律条件轮询。
 *
 * 场景（api.md「原子性、锁、旧格式」+ 内置运行期常量）：
 *   ① EOF 物理无换行撕裂尾 → 截断自愈 + 正常续写；
 *   ② 中段损坏行 / seq 断档 → 硬拒续跑、零事件写入、interrupted 无损；
 *   ③ run.logged 超 200 条硬帽 → 恰追加 1 条 truncated:true 标记，冗余日志丢弃；
 *   ④ 单条结果 >128KB 溢出 artifacts/ 留 spillRef；常规结果内联且零 toolCalls、
 *      保留 toolCallCount 与 sessionFile；旧 .record.jsonl 读/续跑一律报
 *      legacy_format_unsupported。
 */
import { register } from 'node:module'
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..', '..')

// ── TS resolve 钩子（data: URL 注入；仅补 extensionless 相对 import 的 .ts）────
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

// ── 隔离环境 ─────────────────────────────────────────────────────────────────
const rig = mkdtempSync(join(tmpdir(), 'wf2-b2-'))
const dataDir = join(rig, 'data')
mkdirSync(dataDir, { recursive: true })
process.env.TAIJI_AGENT_DATA_DIR = dataDir

const wf2 = join(repo, 'packages', 'subagent-core', 'src', 'workflow2')
const { generateWorkflowRunId } = await import(join(wf2, 'domain', 'ids.ts'))
const { reduce } = await import(join(wf2, 'domain', 'reduce.ts'))
const { JournalCorruptedError, LegacyFormatError } = await import(join(wf2, 'domain', 'types.ts'))
const { JournalWriter, readJournalEvents, workflowRunJournalPath, RESULT_SPILL_THRESHOLD_BYTES } = await import(join(wf2, 'storage', 'journal-store.ts'))
const { runArtifactsDir } = await import(join(wf2, 'storage', 'spill.ts'))
const { assertNotLegacyRunOnly, listNewFormatRunIds } = await import(join(wf2, 'storage', 'legacy-guard.ts'))
const { Workflow2Engine, Workflow2Error } = await import(join(wf2, 'engine', 'engine.ts'))

const SID = 'probe-b2-session'
const RUNS_DIR = join(dataDir, 'ext-sessions', SID, 'workflow', 'runs')
const ARTIFACTS_DIR = join(dataDir, 'ext-sessions', SID, 'artifacts')
const journalPathOf = (runId) => workflowRunJournalPath(SID, runId, dataDir)

// ── 断言记账与诊断 ───────────────────────────────────────────────────────────
const results = []
function obs(id, ok, detail) {
  results.push({ id, ok: !!ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) })
  process.stdout.write(`OBS ${id} ${ok ? 'ok' : 'FAIL'} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}\n`)
}
function finish(label) {
  const failed = results.filter((r) => !r.ok)
  process.stdout.write(`\nSUMMARY ${label} ${results.length - failed.length}/${results.length}\n`)
  if (failed.length > 0) {
    for (const f of failed) process.stdout.write(`DIAG FAIL ${f.id} :: ${f.detail}\n`)
    return 1
  }
  if (results.length === 0) return 1
  return 0
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 条件轮询（禁盲 sleep）：cond 为真即返回；超时抛结构化诊断。 */
async function waitFor(label, cond, { timeoutMs = 30000, intervalMs = 20 } = {}) {
  const start = Date.now()
  for (;;) {
    let value
    try { value = cond() } catch { value = false }
    if (value) return value
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timeout after ${Math.round((Date.now() - start) / 100) / 10}s: ${label}`)
    }
    await sleep(intervalMs)
  }
}

/** 逐行解析 journal（断言用；行尾 \n 收尾，最后一空段跳过）。 */
function parseLines(path) {
  return readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l))
}

/** 引擎装配：记录投递/注销调用；派发桩按步骤名分发。 */
function makeEngine(dispatchByName) {
  const delivered = []
  const unregistered = []
  const engine = new Workflow2Engine({
    dispatchStep: async (input) => {
      const stub = dispatchByName?.(input)
      if (stub === undefined) throw new Error(`unexpected dispatch: ${input.opts.name}`)
      return stub
    },
    assertModelAvailable: () => {},
    registerPending: () => {},
    unregisterPending: (id, reason) => unregistered.push({ id, reason }),
    deliverSettlement: (input) => delivered.push(input),
    workspace: rig,
  })
  return { engine, delivered, unregistered }
}

function errCodeOf(err) {
  return err instanceof Workflow2Error ? err.code : err instanceof LegacyFormatError ? err.code : err instanceof JournalCorruptedError ? err.code : `(${err?.constructor?.name})`
}

async function writeScript(name, body) {
  const scriptPath = join(rig, `${name}.js`)
  writeFileSync(scriptPath, `/* @pi-meta
name: ${name}
description: B2 probe scenario script (${name}).
phases:
  - main
*/

${body}
`)
  return scriptPath
}

// ── 路径护栏：公式目录在隔离区内，env 通道与显式 dataDir 同源 ─────────────────
{
  const probe = journalPathOf(generateWorkflowRunId())
  const envRunsDir = join(probe, '..')
  obs('b2.rig.path-guard',
    probe.startsWith(rig) && resolve(envRunsDir) === resolve(RUNS_DIR) && runArtifactsDir(SID, dataDir) === ARTIFACTS_DIR,
    `journal=${probe} artifacts=${runArtifactsDir(SID, dataDir)} (shared 公式，无硬编码绝对路径)`)
}

// ═══ 场景 ①：EOF 物理无换行撕裂尾 → 截断自愈 + 正常续写 ═════════════════════
{
  const runId = generateWorkflowRunId()
  const path = journalPathOf(runId)
  const writer = new JournalWriter(path, 1)
  await writer.append({ type: 'run.created', runId, mainSessionId: SID, workflowName: 'b2-eof', displayScriptPath: '/d/eof.js', scriptSource: 'log(1);', args: {} })
  await writer.append({ type: 'phase.entered', occurrenceIndex: 0, phase: 'main' })
  await writer.append({ type: 'step.started', stepIndex: 0, attempt: 1, name: 's0', phaseOccurrenceIndex: 0, inputHash: 'h0', reuse: false })
  await writer.append({ type: 'step.settled', stepIndex: 0, attempt: 1, outcome: 'done', durationMs: 5 })
  await writer.append({ type: 'run.interrupted', cause: 'crash', reason: 'simulated SIGKILL' })
  await writer.flush()
  const intactBytes = readFileSync(path)

  // SIGKILL 半行写入：完整 JSON 中段截断、无换行结尾
  const tornFull = JSON.stringify({ v: 1, seq: 6, ts: 1700000000006, type: 'run.resumed', host: 'pid-7', replayCount: 1, redispatchCount: 0 })
  const torn = tornFull.slice(0, Math.floor(tornFull.length / 2))
  appendFileSync(path, torn, { encoding: 'utf8' })
  obs('b2.eof.torn-tail-written', !readFileSync(path, 'utf8').endsWith('\n') && readFileSync(path).length > intactBytes.length,
    `appended ${readFileSync(path).length - intactBytes.length} torn bytes without trailing newline`)

  // 读：截断自愈（完整前缀零损失）
  const healed = readJournalEvents(path)
  const healedBytes = readFileSync(path)
  obs('b2.eof.heal-prefix', healed.length === 5 && healed[4].type === 'run.interrupted' && healed.every((e, i) => e.seq === i + 1),
    `healed events=${healed.length} last=${healed[4]?.type}#${healed[4]?.seq}`)
  obs('b2.eof.heal-truncate', healedBytes.equals(intactBytes) && healedBytes.toString('utf8').endsWith('\n'),
    `file restored to intact prefix (${healedBytes.length} bytes, ends with \\n)`)

  // 续写：新 writer 从自愈后水位接续
  const writer2 = new JournalWriter(path, healed.length + 1)
  await writer2.append({ type: 'run.resumed', host: 'pid-8', replayCount: 1, redispatchCount: 0 })
  await writer2.append({ type: 'run.settled', outcome: 'done' })
  await writer2.flush()
  const after = readJournalEvents(path)
  const raw = readFileSync(path, 'utf8')
  obs('b2.eof.continue-write', after.length === 7 && after[5].type === 'run.resumed' && after[6].type === 'run.settled' && after[6].seq === 7 && raw.endsWith('\n'),
    `7 events seq 1..7; tail=${after[6]?.type}#${after[6]?.seq}; file ends with \\n`)
  const view = reduce(after)
  obs('b2.eof.fold-terminal', view.lifecycle === 'terminal' && view.outcome === 'done' && view.steps.get(0)?.status === 'done',
    `lifecycle=${view.lifecycle} outcome=${view.outcome} step0=${view.steps.get(0)?.status}`)
}

// ═══ 场景 ②：中段损坏行 / seq 断档 → 硬拒续跑、零写入、interrupted 无损 ═══════
{
  const runId = generateWorkflowRunId()
  const path = journalPathOf(runId)
  const writer = new JournalWriter(path, 1)
  await writer.append({ type: 'run.created', runId, mainSessionId: SID, workflowName: 'b2-mid', displayScriptPath: '/d/mid.js', scriptSource: 'log(1);', args: {} })
  await writer.append({ type: 'step.started', stepIndex: 0, attempt: 1, name: 's0', inputHash: 'h0', reuse: false })
  await writer.append({ type: 'run.interrupted', cause: 'shutdown', reason: 'paused mid-run' })
  await writer.flush()
  const intact = readFileSync(path)
  const intactEvents = readJournalEvents(path)
  const intactView = reduce(intactEvents)
  obs('b2.mid.setup-interrupted', intactView.lifecycle === 'interrupted' && intactView.steps.get(0)?.status === 'running',
    `fold of intact prefix: lifecycle=${intactView.lifecycle} step0=${intactView.steps.get(0)?.status} (this state must survive rejections losslessly)`)

  // ②a 中段坏行（行 2 改为残缺 JSON；文件仍以 \n 收尾 → 不触发撕裂尾自愈路径）
  const lines = intact.toString('utf8').split('\n')
  lines[1] = '{"v":1,"seq":2,"ts":1700000,"type":"step.started","stepInd'
  writeFileSync(path, lines.join('\n'), 'utf8')
  const corrupted = readFileSync(path)
  let midReadError = ''
  try { readJournalEvents(path) } catch (err) { midReadError = errCodeOf(err) }
  obs('b2.mid.reject-read', midReadError === 'stream_corrupted', `readJournalEvents → ${midReadError || 'NO THROW'}`)
  obs('b2.mid.zero-write-read', readFileSync(path).equals(corrupted), 'reader left the corrupted file byte-identical (zero writes)')

  let midResumeError = ''
  try { await makeEngine().engine.resumeRun({ mainSessionId: SID, runId }) } catch (err) { midResumeError = errCodeOf(err) }
  obs('b2.mid.reject-resume', midResumeError === 'stream_corrupted', `engine.resumeRun → ${midResumeError || 'NO THROW'}`)
  obs('b2.mid.zero-write-resume', readFileSync(path).equals(corrupted), 'rejected resume left the file byte-identical (interrupted state lossless)')
  obs('b2.mid.no-lock-remnant', !existsSync(`${path}.lock`), 'no transient .lock directory after the failed resume')

  // ②b seq 断档（恢复完好前缀后追加 seq=9 的合法信封）
  writeFileSync(path, intact, { encoding: 'utf8' })
  const gapLine = JSON.stringify({ v: 1, seq: 9, ts: 1700000000009, type: 'step.settled', stepIndex: 0, attempt: 1, outcome: 'done', durationMs: 1 })
  appendFileSync(path, `${gapLine}\n`, { encoding: 'utf8' })
  const gapped = readFileSync(path)
  let gapReadError = ''
  try { readJournalEvents(path) } catch (err) { gapReadError = errCodeOf(err) }
  let gapResumeError = ''
  try { await makeEngine().engine.resumeRun({ mainSessionId: SID, runId }) } catch (err) { gapResumeError = errCodeOf(err) }
  obs('b2.gap.reject', gapReadError === 'stream_corrupted' && gapResumeError === 'stream_corrupted',
    `read=${gapReadError || 'NO THROW'} resume=${gapResumeError || 'NO THROW'}`)
  obs('b2.gap.zero-write', readFileSync(path).equals(gapped) && !existsSync(`${path}.lock`),
    'gapped file byte-identical after hard rejection; no lock remnant')
}

// ═══ 场景 ③：run.logged 超 200 条硬帽 → 恰 1 条 truncated 标记 + 冗余丢弃 ════
{
  const scriptPath = await writeScript('b2-logcap', `
for (let i = 1; i <= 205; i++) {
  log("m" + i);
}
return { logged: true };
`)
  const { engine, delivered, unregistered } = makeEngine()
  const started = await engine.startRun({ mainSessionId: SID, scriptPath, args: {} })
  const path = started.journalPath
  obs('b2.logcap.started', started.runId.startsWith('wf2-') && path === journalPathOf(started.runId), `runId=${started.runId} journalPath inside rig`)

  await waitFor('logcap run.settled', () => readFileSync(path, 'utf8').includes('"type":"run.settled"'))
  const events = parseLines(path)
  const raw = readFileSync(path, 'utf8')
  const loggedEvents = events.filter((e) => e.type === 'run.logged')
  const marker = loggedEvents.find((e) => e.truncated === true)

  obs('b2.logcap.cap-201', loggedEvents.length === 201, `run.logged events=${loggedEvents.length} (200 real + 1 truncated marker; MAX_RUN_LOG_EVENTS=200)`)
  obs('b2.logcap.order', loggedEvents[0]?.message === 'm1' && loggedEvents[199]?.message === 'm200',
    `first=${loggedEvents[0]?.message} 200th=${loggedEvents[199]?.message}`)
  obs('b2.logcap.marker', marker !== undefined && loggedEvents.indexOf(marker) === 200 && marker.level === 'warn' && marker.message.includes('truncated'),
    `marker@${loggedEvents.indexOf(marker)} level=${marker?.level} message=${JSON.stringify(marker?.message)}`)
  const leaked = ['m201', 'm202', 'm203', 'm204', 'm205'].filter((m) => raw.includes(`"${m}"`))
  obs('b2.logcap.drop', leaked.length === 0 && raw.includes('"m200"'), leaked.length === 0 ? 'm201..m205 all dropped; m200 retained' : `leaked: ${leaked.join(',')}`)
  obs('b2.logcap.seq-strict', events.length === 203 && events.every((e, i) => e.seq === i + 1),
    `${events.length} events, seq 1..${events.length} strictly increasing`)

  const view = reduce(events)
  obs('b2.logcap.fold', view.lifecycle === 'terminal' && view.outcome === 'done' && view.logs.length === 201 && view.logsTruncated === true,
    `fold: lifecycle=${view.lifecycle} outcome=${view.outcome} logs=${view.logs.length} logsTruncated=${view.logsTruncated}`)
  obs('b2.logcap.notify', delivered.length === 1 && delivered[0].details?.notifyId === `wf-done:${started.runId}` && delivered[0].outcome === 'done',
    `deliveries=${delivered.length} notifyId=${delivered[0]?.details?.notifyId} outcome=${delivered[0]?.outcome}`)
  obs('b2.logcap.unregistered', unregistered.length === 1 && unregistered[0].id === started.runId && unregistered[0].reason === 'workflow:done',
    `unregistered=${JSON.stringify(unregistered[0])}`)
}

// ═══ 场景 ④：>128KB 溢出 artifacts/ 留 spillRef；常规内联零 toolCalls；════════
// ═══════ 旧 .record.jsonl 读/续跑一律报 legacy_format_unsupported ═════════════
{
  const bigValue = 'B'.repeat(160 * 1024)
  const smallSessionFile = join(rig, 'small-session.jsonl')
  const scriptPath = await writeScript('b2-spill', `
const big = await agent({ prompt: "produce a big artifact", name: "big-step" });
const small = await agent({ prompt: "tiny step", name: "small-step" });
return {
  bigOk: big.ok === true,
  bigLen: big.ok === true ? big.value.blob.length : -1,
  small: small.ok === true ? small.value.msg : null,
};
`)
  const { engine, delivered } = makeEngine((input) => {
    if (input.opts.name === 'big-step') {
      return { ok: true, value: { blob: bigValue }, rawText: 'raw-big', sessionId: 'sess-big', memberSubagentId: 'm-big', sessionFile: join(rig, 'big-session.jsonl'), toolCallCount: 9, usage: { input: 10, output: 5, totalTokens: 15 }, durationMs: 12 }
    }
    if (input.opts.name === 'small-step') {
      return { ok: true, value: { msg: 'tiny' }, rawText: 'raw-small', sessionId: 'sess-small', memberSubagentId: 'm-small', sessionFile: smallSessionFile, toolCallCount: 3, usage: { input: 7, output: 3, totalTokens: 10 }, durationMs: 4 }
    }
    return undefined
  })
  const started = await engine.startRun({ mainSessionId: SID, scriptPath, args: {} })
  const path = journalPathOf(started.runId)
  await waitFor('spill run.settled', () => readFileSync(path, 'utf8').includes('"type":"run.settled"'))
  const events = parseLines(path)
  const raw = readFileSync(path, 'utf8')
  const bigSettled = events.find((e) => e.type === 'step.settled' && e.stepIndex === 0)
  const smallSettled = events.find((e) => e.type === 'step.settled' && e.stepIndex === 1)
  const settled = events.find((e) => e.type === 'run.settled')

  obs('b2.spill.threshold', RESULT_SPILL_THRESHOLD_BYTES === 131072, `RESULT_SPILL_THRESHOLD_BYTES=${RESULT_SPILL_THRESHOLD_BYTES} (128KiB)`)
  obs('b2.spill.big-spilled',
    typeof bigSettled?.spillRef === 'string' && !('result' in bigSettled),
    `big step.settled spillRef=${bigSettled?.spillRef ? 'present' : 'MISSING'} result=${'result' in (bigSettled ?? {}) ? 'LEAKED' : 'absent'}`)
  // spillRef 现为 basename 指针（回放依据 resolve 单点在 journal-store resolveSpillRef）——
  // 断言指针形态 + join(artifactsDir) 后的真实落点存在与体量。
  const spillPath = bigSettled?.spillRef !== undefined ? join(ARTIFACTS_DIR, bigSettled.spillRef) : undefined
  obs('b2.spill.artifacts-formula',
    bigSettled?.spillRef === `wf-${started.runId}-1.json` && spillPath !== undefined && existsSync(spillPath) && statSync(spillPath).size > RESULT_SPILL_THRESHOLD_BYTES,
    `spillRef basename form, file inside <dataDir>/ext-sessions/${SID}/artifacts/, size=${spillPath !== undefined && existsSync(spillPath) ? statSync(spillPath).size : 'n/a'} bytes`)
  const spilledRoundTrip = spillPath !== undefined ? (() => { try { return JSON.parse(readFileSync(spillPath, 'utf8')).blob === bigValue } catch { return false } })() : false
  obs('b2.spill.round-trip', spilledRoundTrip, 'spill file content JSON.parse round-trips to the original big value')
  obs('b2.spill.small-inline',
    smallSettled !== undefined && 'result' in smallSettled && smallSettled.result?.ok === true && smallSettled.result?.value?.msg === 'tiny'
      && smallSettled.toolCallCount === 3 && smallSettled.sessionFile === smallSessionFile && smallSettled.usage?.input === 7,
    `small step: result inline (msg=${smallSettled?.result?.value?.msg}), toolCallCount=${smallSettled?.toolCallCount}, sessionFile=${smallSettled?.sessionFile ? 'present' : 'MISSING'}, usage.input=${smallSettled?.usage?.input}`)
  obs('b2.spill.no-toolcalls', !raw.includes('"toolCalls"'), 'zero "toolCalls" keys anywhere in the journal (大数组禁入)')
  obs('b2.spill.counters-kept', raw.includes('"toolCallCount":3') && raw.includes('"toolCallCount":9') && raw.includes('"sessionFile":"') ,
    'toolCallCount + sessionFile preserved in the event stream')
  const view = reduce(events)
  obs('b2.spill.fold',
    view.steps.get(0)?.spillRef !== undefined && view.steps.get(0)?.result === undefined
    && view.steps.get(1)?.result?.value?.msg === 'tiny' && view.usageTotal.input === 17,
    `fold: step0 spillRef=${view.steps.get(0)?.spillRef !== undefined} result=${view.steps.get(0)?.result !== undefined ? 'LEAKED' : 'absent'}; usageTotal.input=${view.usageTotal.input}`)
  obs('b2.spill.script-return', settled?.result?.bigOk === true && settled?.result?.bigLen === bigValue.length && settled?.result?.small === 'tiny',
    `script return proves envelope round-trip: bigLen=${settled?.result?.bigLen} small=${JSON.stringify(settled?.result?.small)}`)
  obs('b2.spill.notify', delivered.length === 1 && delivered[0].outcome === 'done' && typeof delivered[0]?.details?.eventsJournalPath === 'string'
    && delivered[0].details.eventsJournalPath === path,
    `delivery outcome=${delivered[0]?.outcome} eventsJournalPath in rig=${delivered[0]?.details?.eventsJournalPath === path}`)

  // 旧格式一刀切：仅存 .record.jsonl 的 run → 读/续跑一律 legacy_format_unsupported
  const legacyRunId = generateWorkflowRunId()
  const legacyPath = join(RUNS_DIR, `${legacyRunId}.record.jsonl`)
  mkdirSync(RUNS_DIR, { recursive: true })
  writeFileSync(legacyPath, '{"legacy":true}\n{"legacy":true}\n', 'utf8')
  const legacyBytes = readFileSync(legacyPath)
  let guardCode = ''
  try { assertNotLegacyRunOnly(RUNS_DIR, legacyRunId) } catch (err) { guardCode = errCodeOf(err) }
  let statusError = ''
  try { engine.statusView(SID, legacyRunId) } catch (err) { statusError = errCodeOf(err) }
  let resumeError = ''
  try { await engine.resumeRun({ mainSessionId: SID, runId: legacyRunId }) } catch (err) { resumeError = errCodeOf(err) }
  obs('b2.legacy.all-channels',
    guardCode === 'legacy_format_unsupported' && statusError === 'legacy_format_unsupported' && resumeError === 'legacy_format_unsupported',
    `guard=${guardCode || 'NO THROW'} status=${statusError || 'NO THROW'} resume=${resumeError || 'NO THROW'}`)
  obs('b2.legacy.untouched',
    readFileSync(legacyPath).equals(legacyBytes) && !existsSync(join(RUNS_DIR, `${legacyRunId}.jsonl`)) && !existsSync(join(RUNS_DIR, `${legacyRunId}.jsonl.lock`)),
    'legacy file byte-identical; no new-format file or lock created')
  const listing = listNewFormatRunIds(RUNS_DIR)
  obs('b2.legacy.listing',
    !listing.includes(legacyRunId) && listing.includes(started.runId),
    `listNewFormatRunIds excludes .record.jsonl (${listing.length} new-format ids, legacy excluded)`)
}

// ── 收尾 ────────────────────────────────────────────────────────────────────
rmSync(rig, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
const code = finish('b2')
process.stdout.write(`${code === 0 ? 'B2_PASS' : 'B2_FAIL'}\n`)
process.exit(code)
