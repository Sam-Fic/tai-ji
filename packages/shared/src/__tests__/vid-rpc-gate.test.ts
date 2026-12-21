/**
 * vid RPC 门单测 —— gateVidRpcSessionId（RPC command 入口统一拦截虚拟会话 id）。
 *
 * 覆盖三类行为：真实 id 零干预直通、可解析查询类自动解析为归属真实会话、
 * 未登记方法 / 不可解析归属 fail-fast 拒绝（专用错误码 + 可操作消息）。
 * 契约 SSOT 见 ../vid-rpc-gate.ts 模块头；解析规则本体（resolveVirtualSessionId）
 * 另有 virtual-session-id.test.ts 覆盖。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  gateVidRpcSessionId,
  VidRpcRejectedError,
  VID_RPC_REJECTED_CODE,
  VID_RESOLVABLE_RPC,
} from '../vid-rpc-gate'
import { subagentVirtualId } from '../virtual-session-id'

describe('gateVidRpcSessionId — 非 vid 直通（门对正常路径零干预）', () => {
  it('真实 session id 原样返回（含已登记与未登记方法）', () => {
    expect(gateVidRpcSessionId('session.getCommands', 'sess-abc')).toBe('sess-abc')
    expect(gateVidRpcSessionId('session.switch', 'sess-abc')).toBe('sess-abc')
  })

  it('非 string（undefined / 对象）原样返回（无 sessionId 字段的 payload 不受门影响）', () => {
    expect(gateVidRpcSessionId('file.search.cwd', undefined)).toBeUndefined()
    expect(gateVidRpcSessionId('session.list', 42 as unknown)).toBe(42)
  })

  it('带冒号但非 vid 形态（如 terminal 实例 id / 旧两段残留）不拦——门只认合法 vid 结构', () => {
    expect(gateVidRpcSessionId('session.getCommands', 'term:sess-1:2')).toBe('term:sess-1:2')
    expect(gateVidRpcSessionId('session.getCommands', 'subagent:foo')).toBe('subagent:foo')
  })
})

describe('gateVidRpcSessionId — 可解析查询类（VID_RESOLVABLE_RPC）', () => {
  it('subagent 三段式 vid 解析为中段 mainSid（`#` 候选 / `/` 命令 / git / 文件树等场景）', () => {
    const vid = subagentVirtualId('main-1', 'sa-04bf')
    expect(gateVidRpcSessionId('file.search', vid)).toBe('main-1')
    expect(gateVidRpcSessionId('session.getCommands', vid)).toBe('main-1')
    expect(gateVidRpcSessionId('session.getSubagents', vid)).toBe('main-1')
    expect(gateVidRpcSessionId('git.status', vid)).toBe('main-1')
  })

})

describe('gateVidRpcSessionId — 未登记方法 fail-fast 拒绝', () => {
  it('动作/历史/生命周期类收到 vid → 专用错误码 + 消息含方法名与恢复指引', () => {
    const vid = subagentVirtualId('main-1', 'sa-04bf')
    for (const method of ['session.revokeMessage', 'delivery.submit', 'session.history']) {
      try {
        gateVidRpcSessionId(method, vid)
        expect.unreachable(`${method} 收 vid 必须拒绝`)
      } catch (e) {
        expect(e).toBeInstanceOf(VidRpcRejectedError)
        const err = e as VidRpcRejectedError
        expect(err.code).toBe(VID_RPC_REJECTED_CODE)
        expect(err.message).toContain(method)
        expect(err.message).toContain(vid)
        expect(err.message).toContain('VID_RESOLVABLE_RPC')
      }
    }
  })
})

// ── 清单对齐（防悬空登记）：VID_RESOLVABLE_RPC 成员必须是 ClientMessageMap 的合法 key ──
// 悬空登记 = 清单条目与任何真实 wire 方法名都不匹配（typo，或协议演化后方法名被删/改名）：
// 门对该方法的 vid 自动解析永不生效，调用方拿不到「已解析为归属会话」的行为，防护静默失效。
// 形态沿用 protocol.test.ts 的源码区段提取（TS interface 无运行时枚举，读 protocol.ts 源文本
// 是唯一不引入手抄 key 清单的运行时校验途径）。
const PROTOCOL_SOURCE = readFileSync(resolve(fileURLToPath(import.meta.url), '..', '..', 'protocol.ts'), 'utf8')

/** 提取 ClientMessageMap 声明区段（到首个行首 `}`；嵌套类型体的 `}` 均有缩进不命中）。 */
function extractClientMessageMapBlock(): string {
  const anchor = 'export interface ClientMessageMap {'
  const anchorIdx = PROTOCOL_SOURCE.indexOf(anchor)
  if (anchorIdx === -1) throw new Error('protocol.ts 未找到锚点 "export interface ClientMessageMap {"——声明位置变动，请同步本测试')
  const endIdx = PROTOCOL_SOURCE.indexOf('\n}', anchorIdx)
  if (endIdx === -1) throw new Error('protocol.ts ClientMessageMap 区段未找到结束标记')
  return PROTOCOL_SOURCE.slice(anchorIdx, endIdx)
}

describe('VID_RESOLVABLE_RPC 清单对齐（防悬空登记）', () => {
  it('每个成员都是 ClientMessageMap 的合法 key（typo / 方法名删除时本用例显式红）', () => {
    const block = extractClientMessageMapBlock()
    // interface 成员键形态：`  'file.read': { ... }`（引号键 + 冒号；注释行不含此形态）
    const stale = [...VID_RESOLVABLE_RPC].filter((m) => !new RegExp(`^[ \\t]*'${m.replace(/[.]/g, '\\.')}':`, 'm').test(block))
    expect(stale, '以下登记项不是 ClientMessageMap 的 key（悬空登记，门防护静默失效）').toEqual([])
  })
})
