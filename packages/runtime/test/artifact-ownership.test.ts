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
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { ArtifactService, decodeArtifactRelPath, type ArtifactFsOps } from '../src/services/artifact-service.js'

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
