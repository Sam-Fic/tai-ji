/**
 * [chat-flow-v2 M3] 尾读器快照的模型切换行基线：窗口含 model_change 时从内存活跃路径
 * 前缀段取最近一条 model_change 作基线（TailReaderSnapshot.lastModel），随快照透传给
 * core（st.lastModel → 确认路径出行判据）。修复「pi setModel 无条件落盘不发事件 →
 * 实时切换不出行、重载且窗口恰含切换记录才出行」的两路不一致。
 * 三边界：窗口前有切换时基线取到；窗口内无切换 undefined；前插页（cursor 页）不带。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TailReader } from '../tail-reader.js'
import type { TailReaderDeps } from '../tail-reader-types.js'

const SID = '44444444-4444-4444-8444-444444444444'
let root: string

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  vi.restoreAllMocks()
})

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

function headerLine(id: string): string {
  return JSON.stringify({ type: 'session', version: 3, id, timestamp: 't', cwd: root })
}

function modelChangeEntry(id: string, parentId: string | null, modelId: string): Record<string, unknown> {
  return { type: 'model_change', id, parentId, timestamp: 't', provider: 'faux', modelId }
}

function messageEntry(id: string, parentId: string | null, role: string, text: string): Record<string, unknown> {
  return { type: 'message', id, parentId, timestamp: 't', message: { role, content: [{ type: 'text', text }], timestamp: 1 } }
}

/** 会话：mc0(faux-1) → u1 → mc1(faux-2) → u2 → mc2(faux-3) → u3（每条 entry 一行）。 */
function writeSessionFile(): string {
  root = mkdtempSync(join(tmpdir(), 'taiji-tail-model-baseline-'))
  mkdirSync(root, { recursive: true })
  const file = join(root, `${SID}.jsonl`)
  writeFileSync(file, [
    line(headerLine(SID)),
    line(modelChangeEntry('mc0', null, 'faux-1')),
    line(messageEntry('u1', 'mc0', 'user', '1')),
    line(modelChangeEntry('mc1', 'u1', 'faux-2')),
    line(messageEntry('u2', 'mc1', 'user', '2')),
    line(modelChangeEntry('mc2', 'u2', 'faux-3')),
    line(messageEntry('u3', 'mc2', 'user', '3')),
  ].join(''))
  return file
}

function makeReader(file: string): TailReader {
  const deps: TailReaderDeps = {
    resolveFile: () => file,
    send: () => {},
    instance: 'model-baseline-test',
    isActive: () => false,
  }
  return new TailReader(SID, deps)
}

describe('[chat-flow-v2 M3] 尾读器快照的模型切换行基线', () => {
  it('窗口含 model_change 且窗口前有切换：基线取前缀最近一条，窗口内切换照常出行', () => {
    const reader = makeReader(writeSessionFile())
    // limitTurns=2 → window = [u2, mc2, u3]，前缀 = [mc0, u1, mc1] → 基线 = mc1(faux-2)
    const snapshot = reader.snapshot({ limitTurns: 2 })
    expect(snapshot.lastModel).toEqual({ provider: 'faux', modelId: 'faux-2' })
    // 窗口内 mc2 与基线比较出行（replayEntries 初始态带基线）
    const switchRow = snapshot.messages.find((m) => m.modelSwitch !== undefined)
    expect(switchRow).toBeDefined()
    expect(switchRow?.modelSwitch).toMatchObject({ provider: 'faux', modelId: 'faux-3', previousModelId: 'faux-2' })
  })

  it('窗口内无切换：lastModel undefined（reducer 首条只写基线不出行语义不变）', () => {
    const reader = makeReader(writeSessionFile())
    // limitTurns=1 → window = [u3]（不含 model_change）→ 不取基线
    const snapshot = reader.snapshot({ limitTurns: 1 })
    expect(snapshot.lastModel).toBeUndefined()
    expect(snapshot.messages.some((m) => m.modelSwitch !== undefined)).toBe(false)
  })

  it('窗口含切换但前缀无切换记录（窗口首条即首记录）：undefined 基线，首条只写基线不出行', () => {
    root = mkdtempSync(join(tmpdir(), 'taiji-tail-model-baseline-'))
    mkdirSync(root, { recursive: true })
    const file = join(root, `${SID}.jsonl`)
    writeFileSync(file, [
      line(headerLine(SID)),
      line(messageEntry('u1', null, 'user', '1')),
      line(modelChangeEntry('mc1', 'u1', 'faux-2')),
      line(messageEntry('u2', 'mc1', 'user', '2')),
    ].join(''))
    const reader = makeReader(file)
    // limitTurns=2 → window = [u1?…] 实际窗口含 mc1 且前缀为空（仅 header，非 entry）
    const snapshot = reader.snapshot({ limitTurns: 2 })
    expect(snapshot.lastModel).toBeUndefined()
    expect(snapshot.messages.some((m) => m.modelSwitch !== undefined)).toBe(false)
  })
})
