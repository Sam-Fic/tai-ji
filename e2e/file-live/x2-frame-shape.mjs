#!/usr/bin/env node
/**
 * e2e/file-live/x2-frame-shape.mjs —— realtime-file-refresh X2（compensate 枝）：
 * 协议帧形状 + 启动期合成事件丢弃的轻量进程内探针（acceptance.md X2 行）。
 *
 * 用法：node --import tsx e2e/file-live/x2-frame-shape.mjs
 *
 * 驱动真实模块（零 Electron / 零 token / 临时目录 mkdtemp 自建自删）：
 * - CwdWatcher（packages/runtime/src/infra/system/cwd-watcher.ts）：按 runtime 组合根的帧装配形态
 *   （见 index.ts：payload = { sessionId, changes, all?, reason? }）收集 file:changed 帧样本
 * - OutputFileWatcher（output-file-watcher.ts）：按组合根形态（payload = { sessionId, taskId }）
 *   收集 backgroundTask:outputChanged 帧样本
 *
 * 断言：
 * 1. 每帧含 sessionId；file:changed 帧无 content / text 字段（change 条目亦无 content）；
 *    backgroundTask:outputChanged 帧仅含 sessionId 与 taskId
 * 2. 启动期合成事件丢弃（design 开关表第 17 行）：同一临时目录并挂裸 fs.watch(recursive) 哨兵与
 *    CwdWatcher，哨兵收到合成 change:<根 basename> 后让出一个 setImmediate 轮次（事件驱动同步点，
 *    不设等待窗）断言 CwdWatcher 零 file:changed 帧；随后写入真实文件 → 恰一帧且不含根 basename 路径
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const cwdWatcherUrl = pathToFileURL(
  path.join(REPO_ROOT, 'packages', 'runtime', 'src', 'infra', 'system', 'cwd-watcher.ts'),
).href
const outputWatcherUrl = pathToFileURL(
  path.join(REPO_ROOT, 'packages', 'runtime', 'src', 'infra', 'system', 'output-file-watcher.ts'),
).href

const { CwdWatcher } = await import(cwdWatcherUrl)
const { OutputFileWatcher } = await import(outputWatcherUrl)

/** 探针安全护栏（测试基建超时，非产品判定）：事件未到即失败而非挂死。 */
function withDeadline(promise, ms, label) {
  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 等待超时（${ms}ms）`)), ms)
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

const failures = []
function check(cond, message) {
  if (!cond) failures.push(message)
}

/** file:changed 帧专属形状检查（shapeViolations 的分支助手，压平圈复杂度）。 */
function fileChangedViolations(payload) {
  const bad = []
  if ('content' in payload) bad.push('file:changed 携带 content 字段')
  if ('text' in payload) bad.push('file:changed 携带 text 字段')
  if (!Array.isArray(payload.changes)) return [...bad, 'changes 非数组']
  for (const c of payload.changes) {
    if (typeof c?.path !== 'string' || c.path.length === 0) bad.push(`change.path 非法: ${JSON.stringify(c)}`)
    if (c && 'content' in c) bad.push(`change 携带 content: ${c.path}`)
  }
  return bad
}

/** backgroundTask:outputChanged 帧专属形状检查（shapeViolations 的分支助手）。 */
function outputChangedViolations(payload) {
  const bad = []
  const keys = Object.keys(payload).sort()
  if (keys.length !== 2 || keys[0] !== 'sessionId' || keys[1] !== 'taskId') {
    bad.push(`outputChanged payload 键集非法: ${JSON.stringify(keys)}（应仅 sessionId + taskId）`)
  }
  if (typeof payload.taskId !== 'string' || payload.taskId.length === 0) bad.push('taskId 缺失')
  if ('content' in payload || 'text' in payload) bad.push('outputChanged 携带 content / text 字段')
  return bad
}

/** 帧形状契约（与 shared/file-changed.ts / protocol.ts 一致）。 */
function shapeViolations(frame) {
  const payload = frame?.payload
  if (!payload || typeof payload !== 'object') return ['payload 非对象']
  const bad = []
  if (typeof payload.sessionId !== 'string' || payload.sessionId.length === 0) bad.push('sessionId 缺失')
  if (frame.type === 'file:changed') bad.push(...fileChangedViolations(payload))
  else if (frame.type === 'backgroundTask:outputChanged') bad.push(...outputChangedViolations(payload))
  else bad.push(`未登记帧型: ${String(frame.type)}`)
  return bad
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'x2-frame-shape-'))
const rootName = path.basename(tmpDir)
const collected = []
let cwdWatcher = null
let outputWatcher = null
let sentinel = null
const gotchas = []

try {
  // ── ① CwdWatcher + 裸哨兵：启动期合成事件丢弃 → 零帧；随后写真实文件 → 恰一帧 ──
  const cwdFrames = []
  cwdWatcher = new CwdWatcher({
    onCwdChanged: (frame, sessionIds) => {
      // 与 runtime 组合根（index.ts）同一帧装配形态
      for (const sid of sessionIds) {
        const shaped = {
          type: 'file:changed',
          payload: { sessionId: sid, changes: frame.changes, all: frame.all, reason: frame.reason },
        }
        cwdFrames.push(shaped)
        collected.push(shaped)
      }
    },
  })
  cwdWatcher.observe('sid-x2-cwd', tmpDir)

  let resolveSynthetic = null
  const syntheticSeen = new Promise((resolve) => {
    resolveSynthetic = resolve
  })
  sentinel = fs.watch(tmpDir, { recursive: true, persistent: false }, (eventType, filename) => {
    if (filename === rootName) resolveSynthetic({ eventType, filename })
  })
  sentinel.on('error', () => {})

  let synthetic = null
  try {
    synthetic = await withDeadline(syntheticSeen, 5_000, '哨兵启动期合成事件')
  } catch {
    // 非 darwin 平台可能无启动期合成事件（design 开关表第 17 行：规则永不命中，无害）
    gotchas.push('未观测到启动期合成事件（非 darwin 形态）：跳过合成丢弃零帧断言')
  }
  if (synthetic) {
    // 事件驱动同步点：让出一个 setImmediate 轮次（不设等待窗）
    await new Promise((resolve) => setImmediate(resolve))
    check(
      cwdFrames.length === 0,
      `启动期合成事件（${synthetic.eventType}:${synthetic.filename}）后 CwdWatcher 应零 file:changed 帧，实际 ${cwdFrames.length} 帧`,
    )
  }

  // 写真实文件：恰一帧，且不含根 basename 路径
  fs.writeFileSync(path.join(tmpDir, 'probe.txt'), 'x2 real write\n')
  await withDeadline(
    (async () => {
      for (let i = 0; i < 500 && cwdFrames.length === 0; i += 1) {
        await new Promise((resolve) => setImmediate(resolve))
      }
    })(),
    5_000,
    '真实写入后的 file:changed 帧',
  )
  // 合帧轮次后确认无额外重复帧
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setTimeout(resolve, 150))
  check(cwdFrames.length === 1, `真实写入应恰一帧 file:changed，实际 ${cwdFrames.length} 帧`)
  for (const f of cwdFrames) {
    const paths = (f.payload.changes ?? []).map((c) => c.path)
    check(paths.includes('probe.txt'), `真实写入帧应含 probe.txt，实际 ${JSON.stringify(paths)}`)
    check(!paths.includes(rootName), `帧不得含根 basename 合成路径 ${rootName}，实际 ${JSON.stringify(paths)}`)
  }

  cwdWatcher.dispose()
  cwdWatcher = null
  sentinel.close()
  sentinel = null

  // ── ② OutputFileWatcher：输出文件写入 → outputChanged 帧形状样本 ──
  const outputFile = path.join(tmpDir, 'output.log')
  fs.writeFileSync(outputFile, 'line-1\n')
  const outputFrames = []
  outputWatcher = new OutputFileWatcher({
    onOutputChanged: (sessionId, taskId) => {
      // 与 runtime 组合根同一帧装配形态
      const shaped = { type: 'backgroundTask:outputChanged', payload: { sessionId, taskId } }
      outputFrames.push(shaped)
      collected.push(shaped)
    },
  })
  const watching = outputWatcher.watch('sid-x2-out', 'task-x2', outputFile)
  check(watching === true, 'OutputFileWatcher.watch 应返回 true（文件已在盘）')
  await new Promise((resolve) => setImmediate(resolve))
  fs.appendFileSync(outputFile, 'line-2\n')
  await withDeadline(
    (async () => {
      for (let i = 0; i < 500 && outputFrames.length === 0; i += 1) {
        await new Promise((resolve) => setImmediate(resolve))
      }
    })(),
    5_000,
    '输出文件追加后的 outputChanged 帧',
  )
  await new Promise((resolve) => setImmediate(resolve))
  check(outputFrames.length >= 1, '输出文件追加后应至少一帧 backgroundTask:outputChanged')
  outputWatcher.dispose()
  outputWatcher = null

  // ── ③ 全样本帧形状契约 ──
  check(collected.length >= 2, `帧样本应有 file:changed + outputChanged 各至少一条，实际 ${collected.length}`)
  for (const frame of collected) {
    const bad = shapeViolations(frame)
    check(bad.length === 0, `帧形状违约（${frame.type}）: ${bad.join('; ')} :: ${JSON.stringify(frame.payload).slice(0, 300)}`)
  }

  process.stdout.write(
    `[x2] samples=${collected.length} cwd=${collected.filter((f) => f.type === 'file:changed').length} output=${collected.filter((f) => f.type === 'backgroundTask:outputChanged').length}\n`,
  )
  for (const g of gotchas) process.stdout.write(`[x2][gotcha] ${g}\n`)
} catch (e) {
  check(false, `探针异常: ${e instanceof Error ? e.stack ?? e.message : String(e)}`)
} finally {
  try {
    cwdWatcher?.dispose()
  } catch {
    /* 探针收尾 */
  }
  try {
    outputWatcher?.dispose()
  } catch {
    /* 探针收尾 */
  }
  try {
    sentinel?.close()
  } catch {
    /* 探针收尾 */
  }
  fs.rmSync(tmpDir, { recursive: true, force: true })
}

if (failures.length > 0) {
  for (const f of failures) process.stdout.write(`[violation] ${f}\n`)
  process.stdout.write(`frame-shape-fail violations=${failures.length}\n`)
  process.exit(1)
}
process.stdout.write('frame-shape-ok\n')
process.exit(0)
