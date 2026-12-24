/** @real-impl src/infra/model-connection-tester.ts, src/infra/pi/pi-codemode-settings.ts, src/infra/pi/pi-settings-store.ts, src/services/agent-config-helper.ts, src/services/migration/source-detector.ts, src/services/skill-config-helper.ts, src/transport/settings-message-handler.ts */
/**
 * pi-store 合并目标 part 2（codemode 域：codemode-message-handler / codemode-settings-service）。
 *
 * 合并来源：test/codemode-message-handler.test.ts + test/codemode-settings-service.test.ts
 * （原 test/mcp-codemode-bundle.test.ts 节内容）。保留各节最外层 describe 名。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ClientMessage, ServerMessage } from '@taiji/shared'
import { ModelConnectionTester } from '../../model-connection-tester.js'
import { PiCodemodeSettings } from '../pi-codemode-settings.js'
import { invalidateSettingsCache, setSettingsPath } from '../pi-settings-store.js'
import { SettingsMessageHandler, type SettingsHandlerContext } from '../../../transport/settings-message-handler.js'

// ======================================================================
// ← test/codemode-message-handler.test.ts
// ======================================================================
const CORRUPTION_m3 = { filePath: '/data/agent/settings.json', corruptCopyPath: null }


function makeHandler_m2(codemodeOverrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  const broadcasts: ServerMessage[] = []
  const replies: { id: string; type: string; payload: Record<string, unknown> }[] = []
  const sendErrorCalls: { id: string | undefined; code: string; message: string }[] = []
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string, type: string, payload: Record<string, unknown>) => replies.push({ id, type, payload })),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string) => sendErrorCalls.push({ id, code, message })),
    configService: {
      getCodemodeEnabled: vi.fn().mockReturnValue({ enabled: true, corruption: null }),
      setCodemodeEnabled: vi.fn().mockReturnValue({ ok: true, enabled: false }),
      ...codemodeOverrides,
    },
    sessionService: {},
    modelService: {},
    authService: {},
    skillRegistry: {},
    projectRoot: '/proj',
    nextPushId: vi.fn().mockReturnValue('push-1'),
    broadcast: vi.fn((m: ServerMessage) => broadcasts.push(m)),
    broadcastProviderList: vi.fn(),
    broadcastSkillList: vi.fn(),
    broadcastSkillCacheInvalidated: vi.fn(),
    broadcastAgentList: vi.fn(),
    broadcastSkillDirs: vi.fn(),
    broadcastAgentDirs: vi.fn(),
    broadcastExtensionDirs: vi.fn(),
    connectionTester: new ModelConnectionTester(),
  }
  const handler = new SettingsMessageHandler(ctx as unknown as SettingsHandlerContext)
  return { ctx, replies, broadcasts, sendErrorCalls, handler }
}


function msg_m2(type: string, payload: Record<string, unknown>, id = 'm1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}


const WS_m2 = {} as never

// ======================================================================
// ← test/codemode-settings-service.test.ts
// ======================================================================

let dir: string


let settingsPath: string


const service = new PiCodemodeSettings()


/** 隔离副本完整文件名（json-store quarantineCorruptFile 形态：<原文件名>.corrupt-<ISO 压缩时间戳>）。 */
const corruptCopyName = (iso: string): string => `settings.json.corrupt-${iso.replace(/[:.]/g, '')}`


/** 摆盘原始文本（绕过 JsonStore——损坏用例需要非法 JSON 落盘）。 */
function seedRaw(raw: string): void {
  writeFileSync(settingsPath, raw, 'utf-8')
  invalidateSettingsCache()
}


/** 摆盘合法对象并失效缓存。 */
function seed(obj: Record<string, unknown>): void {
  seedRaw(JSON.stringify(obj, null, 2))
}

describe('mcp-codemode-bundle', () => {
describe('codemode-message-handler', () => {
describe('config.getCodemodeEnabled / config.setCodemodeEnabled（路由注册 + handler）', () => {
  it('路由注册：get 命令查表命中 → 委托 configService.getCodemodeEnabled + reply config.codemodeEnabled 透传', async () => {
    const getCodemodeEnabled = vi.fn().mockReturnValue({ enabled: true, corruption: null })
    const { ctx, replies, handler } = makeHandler_m2({ getCodemodeEnabled })
    const handled = await handler.handleSettingsMessage(msg_m2('config.getCodemodeEnabled', {}), WS_m2)
    expect(handled).toBe(true)
    expect(ctx.configService.getCodemodeEnabled).toHaveBeenCalledOnce()
    expect(replies[0]).toEqual({ id: 'm1', type: 'config.codemodeEnabled', payload: { enabled: true, corruption: null } })
  })

  it('get 损坏错误态透传：reply payload = { enabled: false, corruption }', async () => {
    const getCodemodeEnabled = vi.fn().mockReturnValue({ enabled: false, corruption: { ...CORRUPTION_m3, corruptCopyPath: '/data/agent/settings.json.corrupt-x' } })
    const { replies, handler } = makeHandler_m2({ getCodemodeEnabled })
    const handled = await handler.handleSettingsMessage(msg_m2('config.getCodemodeEnabled', {}, 'm2'), WS_m2)
    expect(handled).toBe(true)
    expect(replies[0]).toEqual({
      id: 'm2',
      type: 'config.codemodeEnabled',
      payload: { enabled: false, corruption: { ...CORRUPTION_m3, corruptCopyPath: '/data/agent/settings.json.corrupt-x' } },
    })
  })

  it('路由注册 + set 成功：委托 setCodemodeEnabled(true) + reply 终态信封 + 不广播', async () => {
    const setCodemodeEnabled = vi.fn().mockReturnValue({ ok: true, enabled: true })
    const { ctx, replies, broadcasts, handler } = makeHandler_m2({ setCodemodeEnabled })
    const handled = await handler.handleSettingsMessage(msg_m2('config.setCodemodeEnabled', { enabled: true }), WS_m2)
    expect(handled).toBe(true)
    expect(ctx.configService.setCodemodeEnabled).toHaveBeenCalledWith(true)
    expect(replies[0]).toEqual({ id: 'm1', type: 'config.codemodeSetEnabled', payload: { ok: true, enabled: true } })
    // 设计 D3 未要求多窗口同步：config.codemodeEnabled 广播零订阅消费方，set 成功不发射。
    expect(broadcasts).toHaveLength(0)
  })

  it('set 损坏拒入：ok:false 信封经 reply 返回，不广播不 sendError（协议信封语义，非 D10 error envelope）', async () => {
    const setCodemodeEnabled = vi.fn().mockReturnValue({ ok: false, error: `settings.json 已损坏，拒绝写入。文件: ${CORRUPTION_m3.filePath}`, corruption: { ...CORRUPTION_m3 } })
    const { replies, broadcasts, sendErrorCalls, handler } = makeHandler_m2({ setCodemodeEnabled })
    const handled = await handler.handleSettingsMessage(msg_m2('config.setCodemodeEnabled', { enabled: false }), WS_m2)
    expect(handled).toBe(true)
    expect(replies[0]).toMatchObject({ id: 'm1', type: 'config.codemodeSetEnabled', payload: { ok: false, error: expect.stringContaining(CORRUPTION_m3.filePath), corruption: CORRUPTION_m3 } })
    expect(broadcasts).toHaveLength(0)
    expect(sendErrorCalls).toHaveLength(0)
  })

  it('未知 type → 查表落空返回 false（unknown_type 兜底不变）', async () => {
    const { handler } = makeHandler_m2()
    const handled = await handler.handleSettingsMessage(msg_m2('config.getCodemodeState', {}), WS_m2)
    expect(handled).toBe(false)
  })
})
});
describe('codemode-settings-service', () => {
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codemode-settings-service-'))
  settingsPath = join(dir, 'settings.json')
  setSettingsPath(settingsPath)
})
afterEach(() => {
  vi.restoreAllMocks()
  invalidateSettingsCache()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('PiCodemodeSettings.getEnabled（A1 读侧）', () => {
  it('文件不存在（全新安装正常态）→ enabled=false 且 corruption=null', () => {
    expect(service.getEnabled()).toEqual({ enabled: false, corruption: null })
  })

  it('pi 解析语义激活判定：+codemode 开 / -codemode 关 / 混合条目开 / 非数组坏值关', () => {
    seed({ defaultTools: ['+codemode'] })
    expect(service.getEnabled().enabled).toBe(true)
    seed({ defaultTools: ['-codemode'] })
    expect(service.getEnabled().enabled).toBe(false)
    seed({ defaultTools: ['-read', '+codemode'] })
    expect(service.getEnabled().enabled).toBe(true)
    seed({ defaultTools: 'junk' })
    expect(service.getEnabled().enabled).toBe(false)
  })

  it('损坏 → 错误态 { enabled: false, corruption: { filePath, corruptCopyPath: null } }', () => {
    seedRaw('{ invalid json')
    const result = service.getEnabled()
    expect(result.enabled).toBe(false)
    expect(result.corruption).not.toBeNull()
    expect(result.corruption?.filePath).toBe(settingsPath)
    expect(result.corruption?.corruptCopyPath).toBeNull()
  })

  it('损坏时 get 自身不触发隔离改名（不走默认读路径的行为断言，A1 核心约束）', () => {
    const raw = '{ broken'
    seedRaw(raw)
    service.getEnabled()
    // 若误走 readSettings()：JsonStore 会把坏文件 rename 为 .corrupt-* 并重建默认文件——
    // 两者都不得发生（codemode 承诺自己的读写路径绝不触发或加速隔离）
    expect(existsSync(settingsPath)).toBe(true)
    expect(readFileSync(settingsPath, 'utf-8')).toBe(raw)
    expect(readdirSync(dir).filter(name => name.startsWith('.corrupt-'))).toEqual([])
  })

  it('隔离副本形态：原路径不存在 + .corrupt-<ts> 副本 → corruptCopyPath 命中副本', () => {
    mkdirSync(dir, { recursive: true })
    const copyPath = join(dir, corruptCopyName(new Date().toISOString()))
    writeFileSync(copyPath, '{ quarantined', 'utf-8')
    const result = service.getEnabled()
    expect(result.enabled).toBe(false)
    expect(result.corruption?.filePath).toBe(settingsPath)
    expect(result.corruption?.corruptCopyPath).toBe(copyPath)
  })
})
});
});
