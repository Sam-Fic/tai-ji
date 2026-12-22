/**
 * outbox 存储读路径健壮性单测（prune G2-P3 + G2-P6）：
 * - [C05-3] 非常规文件（目录置换形态）不 open：lstat 前置门 → 隔离留底 + 空态（readFileSync
 *   开 FIFO 会永久挂起，目录形态同属非常规——本测试用目录置换，免 FIFO 挂起风险）
 * - 形状门加深：pending 元素 / lastDelivered 逐元素校验，畸形整体隔离 + 空态不抛
 * - 合法状态往返：load ↔ save 幂等
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/outbox-store.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOutboxStore } from '../outbox-store.js'
import { createEmptyOutboxState } from '@zhushanwen/session-delivery'

const MESSAGE_ID = '123e4567-e89b-42d3-a456-426614174000'

function freshDir(): string {
  return join(tmpdir(), `outbox-store-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
}

function validState(): string {
  return JSON.stringify({
    pending: [
      {
        messageId: MESSAGE_ID,
        content: '正文',
        intent: 'steer',
        createdAt: 1,
        attempted: false,
      },
    ],
    lastDelivered: null,
  })
}

describe('outbox-store 读路径健壮性', () => {
  let dataDir: string

  beforeEach(() => {
    dataDir = join(freshDir(), 'sessions')
    mkdirSync(dataDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const storeOf = (): ReturnType<typeof createOutboxStore> => createOutboxStore({ dataDir })
  // 与 store 同公式：getSessionStoreDir(dataDir) = <dataDir>/ext-sessions/<sid>/outbox.json
  const fileOf = (): string => join(dataDir, 'ext-sessions', 'sid-1', 'outbox.json')
  const seed = (content: string): void => {
    mkdirSync(join(dataDir, 'ext-sessions', 'sid-1'), { recursive: true })
    writeFileSync(fileOf(), content)
  }

  it('合法状态往返：save → load 原样回读', () => {
    const store = storeOf()
    store.save('sid-1', JSON.parse(validState()))
    const loaded = store.load('sid-1')
    expect(loaded.pending).toHaveLength(1)
    expect(loaded.pending[0]!.messageId).toBe(MESSAGE_ID)
    expect(loaded.lastDelivered).toBeNull()
  })

  it('pending 含 null 元素 → 整体隔离 + 空态（形状门逐元素，不抛不穿透）', () => {
    seed('{"pending":[null],"lastDelivered":null}')
    const loaded = storeOf().load('sid-1')
    expect(loaded).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
    expect(readdirSync(join(dataDir, 'ext-sessions', 'sid-1')).some((n) => n.startsWith('outbox.json.corrupt-'))).toBe(true)
  })

  it('pending 元素缺字段（messageId 非 uuid / attempted 缺失）→ 隔离 + 空态', () => {
    seed('{"pending":[{"messageId":"not-a-uuid","content":"x","intent":"steer","createdAt":1}],"lastDelivered":null}')
    expect(storeOf().load('sid-1')).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
  })

  it('lastDelivered 畸形（数组形态）→ 隔离 + 空态', () => {
    seed('{"pending":[],"lastDelivered":[]}') 
    expect(storeOf().load('sid-1')).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
  })

  it('路径被目录置换（非常规文件形态）→ lstat 前置门：不 readFileSync，隔离 + 空态', () => {
    mkdirSync(join(dataDir, 'ext-sessions', 'sid-1'), { recursive: true })
    mkdirSync(fileOf())
    const loaded = storeOf().load('sid-1')
    expect(loaded).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
    expect(readdirSync(join(dataDir, 'ext-sessions', 'sid-1')).some((n) => n.startsWith('outbox.json.corrupt-'))).toBe(true)
  })

  it('文件缺失 → 空态不抛、不隔离', () => {
    expect(storeOf().load('sid-1')).toEqual(createEmptyOutboxState())
    expect(existsSync(fileOf())).toBe(false)
  })
})
