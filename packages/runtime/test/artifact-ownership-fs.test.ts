/**
 * ArtifactService 路径归属校验——真实文件系统 symlink 用例（remote-host-parity F10）。
 *
 * 【集成门控】mkdtemp 真实临时目录（fs-guard 白名单内自建自删）：fake fs 模拟不了
 * OS symlink 解析与 realpath 语义，逃逸检测的真实保证（attacker 可在产物树内放置
 * symlink 文件——模型工具写入侧不受端点控制）必须由真实文件系统验证。门控语义 =
 * vitest.config.ts integration 池（TAIJI_TEST_INTEGRATION=1 真跑；门控关闭时本文件
 * 经 integration-fs-pool.json 工厂排除、不收集）。测试规约依据：docs/TEST-STRATEGY.md
 * 「新写测试判据」——真文件 IO 不进单测层。
 *
 * 覆盖（EP4 symlink 逃逸行的真文件系统等价）：
 * - 树内合法文件放行（真 stat/realpath/readFile 全链）；
 * - artifacts 树内 symlink 指向树外哨兵 → out_of_tree 拒绝；
 * - 树内子目录 symlink 指向树外目录 → 穿越子目录形态同样被拒；
 * - 树内 symlink 指向树内另一文件 → 放行（树内自引用不逃逸）；
 * - 树内不存在 → not_found（404 语义）；
 * - 目录形态目标：树内 <dir>/index.html symlink 指向树外哨兵 → out_of_tree 拒绝
 *   （MF-1：目录 → index.html 映射收进 resolveOwnership 同一校验单点；端点级目录形态
 *   URL 403，哨兵字节不出响应）；
 * - 目录形态目标：树内真实 index.html → 映射放行；目录无 index.html → index_missing；
 * - dataDir 自身是 symlink（root 在 symlink 链上）→ realpath(root) 归一后 containment 仍成立。
 */
import { describe, expect, it } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ArtifactService } from '../src/services/artifact-service.js'
import { createArtifactHttpHandler } from '../src/infra/artifact-http.js'

const SID = '0199aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'

/** mkdtemp 闭包树：`<tmp>/taiji-artifact-fs-XXX`（ext-sessions/<SID>/artifacts 全链自建自删）。 */
function makeTree(): { base: string; root: string; dataDir: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'taiji-artifact-fs-'))
  const dataDir = join(base, 'data')
  const root = join(dataDir, 'ext-sessions', SID, 'artifacts')
  mkdirSync(root, { recursive: true })
  return { base, root, dataDir, cleanup: () => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) }
}

function makeService(dataDir: string): ArtifactService {
  return new ArtifactService({ sessionExists: (s) => s === SID, dataDir })
}

/** 端点级驱动（进程内 stub req/res，同 artifact-http.test.ts 形态）：签票 + GET + 收集响应。 */
async function artifactHttpGet(svc: ArtifactService, rel: string): Promise<{ status: number | undefined; body: string }> {
  const { ticket } = svc.issueTicket(SID, 'conn-fs-http')
  const recorded: { status: number | undefined; body: string } = { status: undefined, body: '' }
  const req = { method: 'GET', url: `/artifact/${SID}/${ticket}/${rel}`, headers: { host: 'localhost:51337' } } as unknown as IncomingMessage
  const res = {
    writeHead: (status: number) => {
      recorded.status = status
    },
    end: (body?: unknown) => {
      recorded.body = String(body ?? '')
    },
  } as unknown as ServerResponse
  await createArtifactHttpHandler(svc)(req, res)
  return recorded
}

describe('归属校验真实文件系统（integration 门控；EP4 symlink 逃逸）', () => {
  it('树内合法文件放行（真 stat/realpath/readFile 全链）', () => {
    const { root, dataDir, cleanup } = makeTree()
    try {
      writeFileSync(join(root, 'index.html'), '<html>real-fs-marker</html>')
      const svc = makeService(dataDir)
      const verdict = svc.resolveOwnership(SID, 'index.html')
      expect(verdict.ok).toBe(true)
      if (verdict.ok) {
        expect(svc.readArtifact(verdict.absPath)?.toString()).toContain('real-fs-marker')
        expect(svc.statWithin(SID, verdict.absPath)).toMatchObject({ ok: true, isDirectory: false })
      }
    } finally {
      cleanup()
    }
  })

  it('树内 symlink 指向树外哨兵文件 → out_of_tree 拒绝', () => {
    const { base, root, dataDir, cleanup } = makeTree()
    try {
      // 哨兵放 mkdtemp 闭包内 artifacts 树外（base 根），避免触碰任何白名单外路径。
      const sentinelPath = join(base, 'outside-sentinel.txt')
      writeFileSync(sentinelPath, 'SENTINEL-CONTENT')
      symlinkSync(sentinelPath, join(root, 'leak.html'))
      const svc = makeService(dataDir)
      // 归属校验拒（realpath 落 artifacts 树外）
      expect(svc.resolveOwnership(SID, 'leak.html')).toEqual({ ok: false, reason: 'out_of_tree' })
      // 哨兵内容确实存在且与 artifacts 树不同盘区（自证场景成立）
      expect(readFileSync(sentinelPath).toString()).toBe('SENTINEL-CONTENT')
    } finally {
      cleanup()
    }
  })

  it('树内子目录 symlink 指向树外目录 → 子目录下穿越同样拒绝', () => {
    const { base, root, dataDir, cleanup } = makeTree()
    try {
      const outsideDir = join(base, 'outside-dir')
      mkdirSync(outsideDir)
      writeFileSync(join(outsideDir, 'secret.txt'), 'OUTSIDE-DIR-SECRET')
      symlinkSync(outsideDir, join(root, 'linked-dir'))
      const svc = makeService(dataDir)
      expect(svc.resolveOwnership(SID, 'linked-dir/secret.txt')).toEqual({ ok: false, reason: 'out_of_tree' })
    } finally {
      cleanup()
    }
  })

  it('树内 symlink 指向树内另一文件 → 放行（树内自引用不逃逸）', () => {
    const { root, dataDir, cleanup } = makeTree()
    try {
      writeFileSync(join(root, 'real.html'), '<html>inside</html>')
      symlinkSync(join(root, 'real.html'), join(root, 'alias.html'))
      const svc = makeService(dataDir)
      const verdict = svc.resolveOwnership(SID, 'alias.html')
      expect(verdict.ok).toBe(true)
      if (verdict.ok) {
        // realpath 归一形态比对（macOS tmpdir /var → /private/var 前缀差异，比 basename 前先归一）
        expect(resolve(verdict.absPath)).toBe(realpathSync(join(root, 'real.html')))
      }
    } finally {
      cleanup()
    }
  })

  it('树内不存在 → not_found（404 语义；与越界 403 区分）', () => {
    const { dataDir, cleanup } = makeTree()
    try {
      const svc = makeService(dataDir)
      expect(svc.resolveOwnership(SID, 'missing.html')).toEqual({ ok: false, reason: 'not_found' })
    } finally {
      cleanup()
    }
  })

  it('dataDir 自身是 symlink（root 在 symlink 链上）→ realpath 归一后 containment 仍成立', () => {
    const { base, root, cleanup } = makeTree()
    try {
      // dataDir 经 symlink 间接（data-link → base/data）：root 的 realpath 与 resolved 的
      // realpath 归一到同一真实根，containment 比对在归一后仍成立。
      const linkPath = join(base, 'data-link')
      symlinkSync(join(base, 'data'), linkPath)
      writeFileSync(join(root, 'index.html'), '<html>through-link</html>')
      const svc = makeService(linkPath)
      const verdict = svc.resolveOwnership(SID, 'index.html')
      expect(verdict).toEqual({ ok: true, absPath: realpathSync(join(root, 'index.html')) })
    } finally {
      cleanup()
    }
  })

  it('目录形态目标：树内 <dir>/index.html symlink 指向树外哨兵 → out_of_tree 拒绝（目录映射同一校验单点）', () => {
    const { base, root, dataDir, cleanup } = makeTree()
    try {
      mkdirSync(join(root, 'sub'))
      // 哨兵放 mkdtemp 闭包内 artifacts 树外（base 根），避免触碰任何白名单外路径。
      const sentinelPath = join(base, 'outside-sentinel.txt')
      writeFileSync(sentinelPath, 'SENTINEL-CONTENT')
      symlinkSync(sentinelPath, join(root, 'sub', 'index.html'))
      const svc = makeService(dataDir)
      // 目录形态（尾随 /）：映射 sub/index.html 后 realpath 落树外 → 拒绝（MF-1：映射
      // 改写若放在校验之后由端点追加，statWithin/readArtifact 直服改写路径即穿透逃逸检测）
      expect(svc.resolveOwnership(SID, 'sub/')).toEqual({ ok: false, reason: 'out_of_tree' })
      // 直连文件形态对照：同一 symlink 不带目录映射同样拒绝（两形态同一校验单点）
      expect(svc.resolveOwnership(SID, 'sub/index.html')).toEqual({ ok: false, reason: 'out_of_tree' })
      // 哨兵内容确实存在且在 artifacts 树外（自证场景成立）
      expect(readFileSync(sentinelPath).toString()).toBe('SENTINEL-CONTENT')
    } finally {
      cleanup()
    }
  })

  it('目录形态 URL 端点级：树内 index.html symlink 逃逸 → 403，哨兵字节不出响应', async () => {
    const { base, root, dataDir, cleanup } = makeTree()
    try {
      mkdirSync(join(root, 'sub'))
      const sentinelPath = join(base, 'outside-sentinel.txt')
      writeFileSync(sentinelPath, 'SENTINEL-CONTENT')
      symlinkSync(sentinelPath, join(root, 'sub', 'index.html'))
      const svc = makeService(dataDir)
      // 攻击面原形态：持票客户端请求目录形态 URL，修复前此处 200 返回哨兵字节
      const recorded = await artifactHttpGet(svc, 'sub/')
      expect(recorded.status).toBe(403)
      expect(recorded.body).not.toContain('SENTINEL-CONTENT')
      // 直连文件形态同拒绝
      const direct = await artifactHttpGet(svc, 'sub/index.html')
      expect(direct.status).toBe(403)
      expect(direct.body).not.toContain('SENTINEL-CONTENT')
    } finally {
      cleanup()
    }
  })

  it('目录形态目标：树内真实 index.html → 映射放行（absPath 落 index.html，全链可读）', () => {
    const { root, dataDir, cleanup } = makeTree()
    try {
      mkdirSync(join(root, 'sub'))
      writeFileSync(join(root, 'sub', 'index.html'), '<html>dir-index-marker</html>')
      const svc = makeService(dataDir)
      const verdict = svc.resolveOwnership(SID, 'sub/')
      expect(verdict.ok).toBe(true)
      if (verdict.ok) {
        expect(svc.readArtifact(verdict.absPath)?.toString()).toContain('dir-index-marker')
        expect(svc.statWithin(SID, verdict.absPath)).toMatchObject({ ok: true, isDirectory: false })
      }
    } finally {
      cleanup()
    }
  })

  it('目录形态目标：目录存在但无 index.html → index_missing（404 语义，与树外逃逸区分）', () => {
    const { root, dataDir, cleanup } = makeTree()
    try {
      mkdirSync(join(root, 'empty-dir'))
      const svc = makeService(dataDir)
      expect(svc.resolveOwnership(SID, 'empty-dir/')).toEqual({ ok: false, reason: 'index_missing' })
    } finally {
      cleanup()
    }
  })
})
