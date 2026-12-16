/**
 * ArtifactService 票据生命周期单测（remote-host-parity F9/E4）——内存纯逻辑（fake 无 fs）。
 *
 * 覆盖「开关与状态转移」表产物端点票据全部行：
 * - 签发：高熵（长度/字符集）、绑定 sessionId、expiresAt = now + TTL；
 * - 短 TTL 注入过期：过期后拒绝（expired），重取新票放行（EP3 过期-解除侧）；
 * - 跨 session 票据：A 会话票请求 B 会话路径拒绝（EP2）；
 * - 连接撤销：revokeConnection 后该连接全部票拒绝（EP3 断开撤销）；他连接票不受影响；
 * - 重签轮换：同（连接、session）重签旧票即刻失效、新票放行（EP3 轮换）；
 *   同连接不同 session 的票互不牵连；
 * - 重启全失效：新实例（进程内存清空）旧票拒绝（EP3 重启失效）；
 * - 会话存在校验：签发段 invalid_session / not_found 两类结构化错误。
 * - 无效票据：随机值 / 空串拒绝（EP2 错票据）。
 */
import { describe, expect, it, vi } from 'vitest'
import { ArtifactService, ArtifactTicketError } from '../src/services/artifact-service.js'
import { ARTIFACT_TICKET_TTL_MS } from '@taiji/shared'

const SID_A = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'
const SID_B = '0199bbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb'

function makeService(overrides: Partial<{ exists: Set<string>; ttlMs: number }> = {}) {
  const exists = overrides.exists ?? new Set([SID_A, SID_B])
  const ttlMs = overrides.ttlMs ?? ARTIFACT_TICKET_TTL_MS
  const svc = new ArtifactService({
    sessionExists: (sid) => exists.has(sid),
    ttlMs,
  })
  return { svc, exists, ttlMs }
}

describe('ArtifactService 票据生命周期（remote-host-parity F9）', () => {
  it('签发：返回 base64url 高熵票据与绝对过期时刻（now + TTL）', () => {
    const { svc, ttlMs } = makeService()
    const before = Date.now()
    const { ticket, expiresAt } = svc.issueTicket(SID_A, 'conn-1')
    const after = Date.now()
    // base64url 字符集：无 `/` `+` `=`（URL 路径段安全），32 字节随机 → 43 字符。
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(expiresAt).toBeGreaterThanOrEqual(before + ttlMs)
    expect(expiresAt).toBeLessThanOrEqual(after + ttlMs)
    expect(svc.validateTicket(ticket, SID_A)).toEqual({ ok: true })
    expect(svc.size).toBe(1)
  })

  it('签发拒绝：非法 sessionId（invalid_session）与不存在会话（not_found）', () => {
    const { svc } = makeService()
    // 带冒号的非法 id（isPiSessionId 同域拒绝；旧 btw/subagent 虚拟 id 形态）
    expect(() => svc.issueTicket('main/child', 'conn-1')).toThrow(ArtifactTicketError)
    try {
      svc.issueTicket('main/child', 'conn-1')
    } catch (e) {
      expect((e as ArtifactTicketError).code).toBe('invalid_session')
    }
    expect(() => svc.issueTicket('0199cccc-cccc-7ccc-8ccc-cccccccccccc', 'conn-1')).toThrow(ArtifactTicketError)
    try {
      svc.issueTicket('0199cccc-cccc-7ccc-8ccc-cccccccccccc', 'conn-1')
    } catch (e) {
      expect((e as ArtifactTicketError).code).toBe('not_found')
    }
  })

  it('短 TTL 注入过期：过期后拒绝（expired）并惰性出表；重取新票放行', () => {
    // 系统时钟推进（fake timers 的 Date 模拟）：过期判定是懒判定（validateTicket 读
    // Date.now() 与 expiresAt 比对），无需真实等待窗。
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      const { svc } = makeService({ ttlMs: 5 })
      const { ticket } = svc.issueTicket(SID_A, 'conn-1')
      expect(svc.validateTicket(ticket, SID_A)).toEqual({ ok: true })
      vi.setSystemTime(1_000_000 + 5 + 1) // 越过 TTL 窗（TTL=5ms）
      expect(svc.validateTicket(ticket, SID_A)).toEqual({ ok: false, reason: 'expired' })
      expect(svc.size).toBe(0) // 过期票已惰性删除
      // 重取新票放行（EP3 解除侧）
      const { ticket: renewed } = svc.issueTicket(SID_A, 'conn-1')
      expect(svc.validateTicket(renewed, SID_A)).toEqual({ ok: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('跨 session 票据：A 会话票据请求 B 会话 → cross_session 拒绝（EP2）', () => {
    const { svc } = makeService()
    const { ticket } = svc.issueTicket(SID_A, 'conn-1')
    expect(svc.validateTicket(ticket, SID_B)).toEqual({ ok: false, reason: 'cross_session' })
    // 原会话绑定不受影响
    expect(svc.validateTicket(ticket, SID_A)).toEqual({ ok: true })
  })

  it('错票据：随机值 / 空串 → invalid 拒绝（EP2）', () => {
    const { svc } = makeService()
    svc.issueTicket(SID_A, 'conn-1')
    expect(svc.validateTicket('forged-value', SID_A)).toEqual({ ok: false, reason: 'invalid' })
    expect(svc.validateTicket('', SID_A)).toEqual({ ok: false, reason: 'invalid' })
  })

  it('连接撤销：WS 断开后该连接全部票据拒绝；他连接票据不受影响（EP3）', () => {
    const { svc } = makeService()
    const { ticket: t1 } = svc.issueTicket(SID_A, 'conn-1')
    const { ticket: t2 } = svc.issueTicket(SID_B, 'conn-1')
    const { ticket: other } = svc.issueTicket(SID_A, 'conn-2')
    svc.revokeConnection('conn-1')
    expect(svc.validateTicket(t1, SID_A)).toEqual({ ok: false, reason: 'invalid' })
    expect(svc.validateTicket(t2, SID_B)).toEqual({ ok: false, reason: 'invalid' })
    expect(svc.validateTicket(other, SID_A)).toEqual({ ok: true })
    // 撤销后重连重取放行（EP3 解除侧）
    const { ticket: reissued } = svc.issueTicket(SID_A, 'conn-1')
    expect(svc.validateTicket(reissued, SID_A)).toEqual({ ok: true })
  })

  it('重签轮换：同（连接、session）重签旧票即刻失效、新票放行；同连接他 session 票不牵连（EP3）', () => {
    const { svc } = makeService()
    const { ticket: oldA } = svc.issueTicket(SID_A, 'conn-1')
    const { ticket: oldB } = svc.issueTicket(SID_B, 'conn-1')
    const { ticket: newA } = svc.issueTicket(SID_A, 'conn-1')
    expect(svc.validateTicket(oldA, SID_A)).toEqual({ ok: false, reason: 'invalid' })
    expect(svc.validateTicket(newA, SID_A)).toEqual({ ok: true })
    // 同连接不同 session 的票据不在轮换键内，保持有效
    expect(svc.validateTicket(oldB, SID_B)).toEqual({ ok: true })
    expect(svc.size).toBe(2)
  })

  it('重启全失效：新实例（进程内存清空）旧票据拒绝（EP3）', () => {
    const first = makeService()
    const { ticket } = first.svc.issueTicket(SID_A, 'conn-1')
    // 进程重启 = 新 ArtifactService 实例（票据不落盘）
    const restarted = makeService()
    expect(restarted.svc.validateTicket(ticket, SID_A)).toEqual({ ok: false, reason: 'invalid' })
    void first
  })

  it('hasSession：非法 sessionId 直接 false，不触达 sessionExists', () => {
    const touched: string[] = []
    const svc = new ArtifactService({
      sessionExists: (sid) => {
        touched.push(sid)
        return true
      },
    })
    expect(svc.hasSession('bad/sid')).toBe(false)
    expect(touched).toEqual([])
    expect(svc.hasSession(SID_A)).toBe(true)
  })
})
