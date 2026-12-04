/**
 * taiji-extra-model-source 读侧单测（默认单测组：mock 型——2026-12-03 裁决「单测只留
 * mock 型」，node:fs 的 readFileSync / statSync 以内存文件表替身注入，不 mkdtemp）。
 *
 * 被测面 = createTaijiExtraModelSource 的读侧分支（taiji-extra-models.test.ts 锁纯计算，
 * 本文件锁 IO 半边）：fail-safe 三分（缺失安静 / 域 guard 拒按无补丁 / 不可读·损坏
 * degraded）、mtime 短路复用、失败不进缓存（文件修复后下一次读取即恢复）。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import path from 'node:path'

const loggerMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}))
vi.mock('@zhushanwen/pi-extension-logger', () => ({
  getLogger: () => loggerMocks,
  setPiHandle: () => {},
  createLogger: () => loggerMocks,
}))

/** 内存文件表替身：path → { content, mtimeMs } 或 { errno }（不可读注入）。
 *  statSync 缺失条目抛 ENOENT（observeMtime → absent → stamp -1）；readFileSync
 *  缺失条目抛 ENOENT（load 的缓存常态分支）、errno 条目抛对应错误。 */
const fsTable = vi.hoisted(() => ({
  files: new Map<string, { content?: string; mtimeMs?: number; errno?: string }>(),
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const err = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code })
  return {
    ...actual,
    statSync: ((p: string) => {
      const entry = fsTable.files.get(String(p))
      if (entry === undefined || entry.errno !== undefined) throw err(entry?.errno ?? 'ENOENT')
      return { mtimeMs: entry.mtimeMs ?? 1000 }
    }) as typeof actual.statSync,
    readFileSync: ((p: string) => {
      const entry = fsTable.files.get(String(p))
      if (entry === undefined || entry.errno !== undefined) throw err(entry?.errno ?? 'ENOENT')
      return entry.content ?? ''
    }) as typeof actual.readFileSync,
  }
})

import { PROVIDER_MODEL_METADATA_DOMAIN, type ProviderModelMetadataConfig } from '../taiji-extra-models.ts'
import { createTaijiExtraModelSource } from '../taiji-extra-model-source.ts'
import { getRemoteConfigCachePath } from '@zhushanwen/extension-protocol/provider-store-paths'
import type { TaijiExtraTemplate } from '../taiji-extra-templates.ts'

const DATA_DIR = '/virtual-data'
const CACHE_PATH = getRemoteConfigCachePath(DATA_DIR, PROVIDER_MODEL_METADATA_DOMAIN)

const TEMPLATE: TaijiExtraTemplate = {
  id: 'extra-demo',
  name: 'Extra Demo',
  api: 'openai-completions',
  baseUrl: 'https://extra.example.com/v1',
  models: [
    { id: 'm-pro', name: 'm-pro', contextWindow: 200000 },
    { id: 'm-lite', name: 'm-lite' },
  ],
}

function envelopeOf(config: unknown, checkedAt = 1000): string {
  return JSON.stringify({ version: 1, checkedAt, data: config })
}

const DOMAIN_CONFIG: ProviderModelMetadataConfig = {
  version: 1,
  providers: [
    {
      id: 'extra-demo',
      models: [{ id: 'm-pro', contextWindow: 400000 }, { id: 'm-remote-new', name: 'remote new' }],
      removeModels: ['m-lite'],
    },
  ],
}

function seedCache(config: unknown, mtimeMs = 1000): void {
  fsTable.files.set(CACHE_PATH, { content: envelopeOf(config), mtimeMs })
}

let source: ReturnType<typeof createTaijiExtraModelSource>

beforeEach(() => {
  fsTable.files.clear()
  source = createTaijiExtraModelSource(DATA_DIR)
})

afterEach(() => {
  fsTable.files.clear()
  vi.clearAllMocks()
})

describe('taiji-extra-model-source 读侧（fail-safe / mtime 短路 / 失败不进缓存）', () => {
  it('缓存文件缺失 = 无补丁（常态安静）：ok + 纯模板，零 warn', () => {
    const read = source.currentModels(TEMPLATE)
    expect(read.status).toBe('ok')
    expect(read.models.map((m) => m.id)).toEqual(['m-pro', 'm-lite'])
    expect(loggerMocks.warn).not.toHaveBeenCalled()
  })

  it('合法 envelope + 域数据：ok + 模板 ⊕ 补丁（窗口覆盖 / 新 id 追加 / removeModels 剔除）', () => {
    seedCache(DOMAIN_CONFIG)
    const read = source.currentModels(TEMPLATE)
    expect(read.status).toBe('ok')
    expect(read.models.map((m) => m.id)).toEqual(['m-pro', 'm-remote-new'])
    expect(read.models[0]!.contextWindow).toBe(400000)
    expect(read.models[1]!.name).toBe('remote new')
  })

  it('非法 JSON → degraded + 纯模板 + warn（注册期照常可用，钩子期不发布）', () => {
    fsTable.files.set(CACHE_PATH, { content: '{not json', mtimeMs: 1000 })
    const read = source.currentModels(TEMPLATE)
    expect(read.status).toBe('degraded')
    expect(read.models.map((m) => m.id)).toEqual(['m-pro', 'm-lite'])
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('corrupt'))
  })

  it('envelope 合法但域数据被 guard 拒 → ok + 纯模板 + warn（按无补丁处理，不部分采纳）', () => {
    seedCache({ version: 2, providers: [] })
    const read = source.currentModels(TEMPLATE)
    expect(read.status).toBe('ok')
    expect(read.models.map((m) => m.id)).toEqual(['m-pro', 'm-lite'])
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('rejected by its guard'))
  })

  it('不可读（非 ENOENT，如 EACCES）→ degraded + warn；纯模板兜底', () => {
    fsTable.files.set(CACHE_PATH, { errno: 'EACCES' })
    const read = source.currentModels(TEMPLATE)
    expect(read.status).toBe('degraded')
    expect(read.models.map((m) => m.id)).toEqual(['m-pro', 'm-lite'])
    expect(loggerMocks.warn).toHaveBeenCalledWith(expect.stringContaining('unreadable'))
  })

  it('mtime 短路：mtime 未变时复用上次结果——缓存文件内容被改坏也不重读（G8 刷新钩子高频无 IO）', () => {
    seedCache(DOMAIN_CONFIG, 1000)
    expect(source.currentModels(TEMPLATE).models.map((m) => m.id)).toEqual(['m-pro', 'm-remote-new'])
    // 同 mtime 下内容被改成损坏正文：短路复用，不得退化为 degraded
    fsTable.files.set(CACHE_PATH, { content: '{corrupted-after', mtimeMs: 1000 })
    const read = source.currentModels(TEMPLATE)
    expect(read.status).toBe('ok')
    expect(read.models.map((m) => m.id)).toEqual(['m-pro', 'm-remote-new'])
    expect(loggerMocks.warn).not.toHaveBeenCalled()
  })

  it('失败不进缓存：corrupt 读取后文件修复（mtime 变化），下一次读取即恢复 ok 补丁集', () => {
    fsTable.files.set(CACHE_PATH, { content: '{broken', mtimeMs: 1000 })
    expect(source.currentModels(TEMPLATE).status).toBe('degraded')
    seedCache(DOMAIN_CONFIG, 2000)
    const read = source.currentModels(TEMPLATE)
    expect(read.status).toBe('ok')
    expect(read.models.map((m) => m.id)).toEqual(['m-pro', 'm-remote-new'])
  })

  it('mtime 变化触发重算：文件更新后新补丁在下一次读取生效', () => {
    seedCache(DOMAIN_CONFIG, 1000)
    expect(source.currentModels(TEMPLATE).models.map((m) => m.id)).toEqual(['m-pro', 'm-remote-new'])
    seedCache(
      { version: 1, providers: [{ id: 'extra-demo', models: [{ id: 'm-pro', contextWindow: 900000 }] }] },
      2000,
    )
    const read = source.currentModels(TEMPLATE)
    expect(read.status).toBe('ok')
    expect(read.models.map((m) => m.id)).toEqual(['m-pro', 'm-lite'])
    expect(read.models[0]!.contextWindow).toBe(900000)
  })

  it('缓存路径公式：域缓存文件落在 <dataDir>/remote-config/provider-model-metadata.json（runtime 写读同源）', () => {
    expect(CACHE_PATH).toBe(path.join(DATA_DIR, 'remote-config', 'provider-model-metadata.json'))
  })
})
