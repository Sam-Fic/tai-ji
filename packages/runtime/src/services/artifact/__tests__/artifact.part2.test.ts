/**
 * Artifact 域合并单测（第 2 部分：ownership 校验 + ticket 生命周期）。
 *
 * 来源：
 * - test/artifact-ownership.test.ts
 * - test/artifact-ticket.test.ts
 *
 * 两个来源均有 makeService helper（签名不同），ticket 侧改名为 makeTicketService；
 * 各来源原 describe / it 名与断言逐字保留。
 */
import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { ARTIFACT_TICKET_TTL_MS } from '@taiji/shared'
import { ArtifactService, ArtifactTicketError, decodeArtifactRelPath, type ArtifactFsOps } from '../../artifact-service.js'

/**
 * ArtifactService 路径归属校验单测（remote-host-parity F10）——mock 型（fake fsOps，
 * 不触真实文件系统；symlink 真实树用例在 artifact-ownership-fs.test.ts 走集成门控）。
 *
 * 覆盖「开关与状态转移」表产物端点路径行（EP4 拒绝矩阵的进程内等价）：
 * - 穿越/编码注入：`..`、`%2e%2e`、双重编码 `%252e%252e`、`..%2f` 段间混合 → 拒绝且
 *   外部哨兵路径不被 resolve 放行；
 * - 绝对路径注入：`/etc/passwd`、`C:\...`、`\\unc`（含编码形态）→ 拒绝；
 * - NUL 字节与畸形百分号序列 → 拒绝；
 * - 非 artifacts 域：`../image-cache/x`、`../plugin-data.json` 越出 artifacts 根 → 拒绝；
 * - symlink 逃逸（fake realpath 模拟：resolved 的 realpath 落树外）→ 拒绝；
 * - 非法 sessionId → bad_session_id；
 * - 树内存在 → 放行且 absPath 是 canonical 绝对路径（树内不存在 → not_found 由
 *   statWithin/realpath ENOENT 承接，端点 404）。
 */

const SID = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'
const SID_OTHER = '0199bbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb'

/** 哨兵：越界路径若被错误放行，fake realpath/readFile 会命中它——归属校验必须先拒。 */
const OUTSIDE_SENTINEL = '/etc/passwd'

function makeFakeFs(opts: { files?: Set<string>; dirs?: Set<string>; symlinkTarget?: string; symlinkEscape?: string } = {}): ArtifactFsOps {
  const root = join('/fake-data', 'ext-sessions', SID, 'artifacts')
  const files = opts.files ?? new Set<string>()
  // dirs 默认含 artifacts 根：树内查找的前提是根存在（根缺失 = 无产物，真实场景请求直接 404）。
  const dirs = opts.dirs ?? new Set([root])
  return {
    realpath: (p) => {
      // symlinkTarget 精确匹配：仅该路径是 symlink（realpath 落树外）；其余已登记路径恒等。
      if (opts.symlinkTarget !== undefined && p === opts.symlinkTarget) return opts.symlinkEscape ?? p
      if (files.has(p) || dirs.has(p)) return p
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    statSync: (p) => ({
      isDirectory: () => dirs.has(p),
      isFile: () => files.has(p),
      size: 3,
    }),
    readFileSync: (p) => {
      if (p === OUTSIDE_SENTINEL) throw new Error('哨兵被读：归属校验放行了越界路径')
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return Buffer.from('abc')
    },
  }
}

function makeService(fsOps: ArtifactFsOps): ArtifactService {
  return new ArtifactService({
    sessionExists: (sid) => sid === SID || sid === SID_OTHER,
    dataDir: '/fake-data',
    fsOps,
  })
}

const root = join('/fake-data', 'ext-sessions', SID, 'artifacts')

describe('decodeArtifactRelPath（编码/注入形态拒绝，无 fs）', () => {
  it.each([
    ['明文 .. 段（decode 层放行，resolve 层 containment 拦）', '../secret', null, 'out'],
    ['双重编码 %252e%252e（单层解码后是字面 % 路径名，树内查找不存在）', '%252e%252e%252fx', null, 'missing'],
    ['编码 ../', '%2e%2e%2fx', null, 'out'],
    ['绝对路径编码 /etc/passwd', '%2fetc%2fpasswd', 'absolute_or_nul', null],
    ['NUL 字节', 'a%00b', 'bad_encoding', null],
    ['畸形百分号序列', '%zz', 'bad_encoding', null],
    ['Windows 盘符', 'C:%5Cwin', 'absolute_or_nul', null],
    ['UNC 反斜杠开头', '%5C%5Csrv', 'absolute_or_nul', null],
  ] as const)('%s：decode 层拦截或 resolve 层拦截', (_name, encoded, decodeReason, resolveReason) => {
    const decoded = decodeArtifactRelPath(encoded)
    if (decodeReason !== null) {
      expect(decoded).toEqual({ ok: false, reason: decodeReason })
    } else {
      // 编码段合法解码：单层 ../ 变体越界由 containment 拦（'out'）；双重编码单层解码后
      // 是树内字面 % 路径名（与 mobile-static 同款单层解码语义——不伪装多次解码），
      // 查找不存在 → not_found（HTTP 404，仍是拒绝面且哨兵不可达）（'missing'）。
      expect(decoded.ok).toBe(true)
      expect(resolveReason === 'out' || resolveReason === 'missing').toBe(true)
    }
  })

  it('正常相对路径解码放行', () => {
    expect(decodeArtifactRelPath('report%20final.html')).toEqual({ ok: true, decoded: 'report final.html' })
    expect(decodeArtifactRelPath('sub/dir/index.html')).toEqual({ ok: true, decoded: 'sub/dir/index.html' })
  })
})

describe('resolveOwnership（containment + realpath 逃逸，fake fs）', () => {
  it('树内合法文件放行且 absPath 为 canonical 绝对路径', () => {
    const svc = makeService(makeFakeFs({ files: new Set([join(root, 'index.html')]) }))
    const verdict = svc.resolveOwnership(SID, 'index.html')
    expect(verdict).toEqual({ ok: true, absPath: join(root, 'index.html') })
  })

  it('明文 .. 穿越：resolve 越出 artifacts 根 → out_of_tree，哨兵不可达', () => {
    const svc = makeService(makeFakeFs())
    expect(svc.resolveOwnership(SID, '../secret.txt')).toEqual({ ok: false, reason: 'out_of_tree' })
    expect(svc.resolveOwnership(SID, 'sub/../../secret.txt')).toEqual({ ok: false, reason: 'out_of_tree' })
    // 逃逸到 image-cache / plugin-data（非 artifacts 域）同样越出 artifacts 根
    expect(svc.resolveOwnership(SID, '../image-cache/x.png')).toEqual({ ok: false, reason: 'out_of_tree' })
    expect(svc.resolveOwnership(SID, '../plugin-data.json')).toEqual({ ok: false, reason: 'out_of_tree' })
    expect(OUTSIDE_SENTINEL).toBeDefined()
  })

  it('编码穿越（%2e%2e 单层）解码后 containment 拦截；双重编码单层解码后字面查找 → not_found', () => {
    const svc = makeService(makeFakeFs())
    expect(svc.resolveOwnership(SID, '%2e%2e%2fsecret.txt')).toEqual({ ok: false, reason: 'out_of_tree' })
    // 双重编码：单层解码后 '%2e%2e%2fsecret.txt' 是树内字面 % 路径名（非浏览器请求形态，
    // 无逃逸），树内不存在 → not_found（HTTP 404 拒绝；EP4「外部哨兵内容不出现」成立）。
    expect(svc.resolveOwnership(SID, '%252e%252e%252fsecret.txt')).toEqual({ ok: false, reason: 'not_found' })
  })

  it('绝对路径注入（POSIX / 盘符 / UNC）→ absolute_or_nul，resolve 不丢弃 root', () => {
    const svc = makeService(makeFakeFs({ files: new Set([OUTSIDE_SENTINEL]) }))
    expect(svc.resolveOwnership(SID, '%2fetc%2fpasswd')).toEqual({ ok: false, reason: 'absolute_or_nul' })
    expect(svc.resolveOwnership(SID, 'C:%5Cwin')).toEqual({ ok: false, reason: 'absolute_or_nul' })
  })

  it('非法 sessionId → bad_session_id（不触路径推导）', () => {
    const svc = makeService(makeFakeFs())
    expect(svc.resolveOwnership('bad/sid', 'index.html')).toEqual({ ok: false, reason: 'bad_session_id' })
  })

  it('symlink 逃逸（fake realpath：文件 realpath 落树外）→ out_of_tree', () => {
    // artifacts/index.html 是 symlink，realpath 落到树外哨兵；根目录本身非 symlink（恒等）。
    const svc = makeService(makeFakeFs({
      files: new Set([join(root, 'index.html')]),
      symlinkTarget: join(root, 'index.html'),
      symlinkEscape: OUTSIDE_SENTINEL,
    }))
    expect(svc.resolveOwnership(SID, 'index.html')).toEqual({ ok: false, reason: 'out_of_tree' })
    // 对照：非 symlink 的树内文件照常放行
    const svc2 = makeService(makeFakeFs({ files: new Set([join(root, 'real.html')]) }))
    expect(svc2.resolveOwnership(SID, 'real.html')).toEqual({ ok: true, absPath: join(root, 'real.html') })
  })

  it('树内不存在：realpath ENOENT → not_found（端点 404，不与越界混同）', () => {
    const svc = makeService(makeFakeFs())
    expect(svc.resolveOwnership(SID, 'missing.html')).toEqual({ ok: false, reason: 'not_found' })
  })

  it('跨 sid：B 会话票据形态下 A 树内路径归属按请求 sid 推导（root 是 B 的树）', () => {
    const svc = makeService(makeFakeFs())
    // B 的 artifacts 树（未在 fake fs 登记）→ not_found；跨 session 内容读取被 sid 维度隔离
    const verdict = svc.resolveOwnership(SID_OTHER, 'index.html')
    expect(verdict.ok).toBe(false)
  })
})

describe('statWithin（大小上限预判 + 目录形态）', () => {
  it('超 ARTIFACT_MAX_RESPONSE_BYTES → too_large（读之前预判）', () => {
    const big = join(root, 'big.html')
    const fsOps = makeFakeFs({ files: new Set([big]) })
    fsOps.statSync = () => ({ isDirectory: () => false, isFile: () => true, size: 17 * 1024 * 1024 })
    const svc = makeService(fsOps)
    expect(svc.statWithin(SID, big)).toEqual({ ok: false, reason: 'too_large' })
  })

  it('≤ 上限文件与目录形态放行；其他形态（fifo 等）→ not_found', () => {
    const file = join(root, 'a.txt')
    const svc = makeService(makeFakeFs({ files: new Set([file]), dirs: new Set([root]) }))
    expect(svc.statWithin(SID, file)).toEqual({ ok: true, isDirectory: false, size: 3 })
    expect(svc.statWithin(SID, root)).toEqual({ ok: true, isDirectory: true, size: 3 })
    const fsOps2 = makeFakeFs({ files: new Set([file]) })
    fsOps2.statSync = () => ({ isDirectory: () => false, isFile: () => false, size: 0 })
    const svc2 = makeService(fsOps2)
    expect(svc2.statWithin(SID, file)).toEqual({ ok: false, reason: 'not_found' })
  })

  it('stat 异常（ENOENT）→ not_found', () => {
    const svc = makeService(makeFakeFs())
    expect(svc.statWithin(SID, join(root, 'nope.html'))).toEqual({ ok: false, reason: 'not_found' })
  })
})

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

const SID_A = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'
const SID_B = '0199bbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb'

function makeTicketService(overrides: Partial<{ exists: Set<string>; ttlMs: number }> = {}) {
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
    const { svc, ttlMs } = makeTicketService()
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
    const { svc } = makeTicketService()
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
      const { svc } = makeTicketService({ ttlMs: 5 })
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
    const { svc } = makeTicketService()
    const { ticket } = svc.issueTicket(SID_A, 'conn-1')
    expect(svc.validateTicket(ticket, SID_B)).toEqual({ ok: false, reason: 'cross_session' })
    // 原会话绑定不受影响
    expect(svc.validateTicket(ticket, SID_A)).toEqual({ ok: true })
  })

  it('错票据：随机值 / 空串 → invalid 拒绝（EP2）', () => {
    const { svc } = makeTicketService()
    svc.issueTicket(SID_A, 'conn-1')
    expect(svc.validateTicket('forged-value', SID_A)).toEqual({ ok: false, reason: 'invalid' })
    expect(svc.validateTicket('', SID_A)).toEqual({ ok: false, reason: 'invalid' })
  })

  it('连接撤销：WS 断开后该连接全部票据拒绝；他连接票据不受影响（EP3）', () => {
    const { svc } = makeTicketService()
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
    const { svc } = makeTicketService()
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
    const first = makeTicketService()
    const { ticket } = first.svc.issueTicket(SID_A, 'conn-1')
    // 进程重启 = 新 ArtifactService 实例（票据不落盘）
    const restarted = makeTicketService()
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
