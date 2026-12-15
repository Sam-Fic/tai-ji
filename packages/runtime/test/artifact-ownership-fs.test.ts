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
 * - dataDir 自身是 symlink（root 在 symlink 链上）→ realpath(root) 归一后 containment 仍成立。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ArtifactService } from '../src/services/artifact-service.js'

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
})
