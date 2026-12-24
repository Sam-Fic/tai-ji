/** @real-impl src/infra/pi/session-file-utils.ts */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  _resetSessionMetaCacheForTest,
  invalidateScanDirCache,
  persistHandoffSidecar,
  persistProjectBinding,
  persistSessionEnd,
  projectSidecarPath,
  scanPiSessions,
} from '../session-file-utils.js';

/** 合法 JSONL 首行（type=session header），格式与现有 sidecar 测试夹具一致。 */
function sessionHeaderLine(id: string): string {
  return `{"type":"session","id":"${id}","cwd":"/tmp","timestamp":"2026-01-01"}\n`
}


/**
 * 创建隔离的数据目录夹具：TAIJI_AGENT_DATA_DIR 指向独立 tmpdir（getSessionsDir()
 * 经 <data>/agent/sessions 解析），模块级两层缓存清零。返回 createSessionFile 工厂与
 * cleanup（env 恢复 + 缓存清零 + rmSync，放 try/finally 保证断言失败也能清理）。
 */
function setupFixture(prefix: string): {
  createSessionFile: (sessionId: string) => string
  cleanup: () => void
} {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const origDataDir = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = dir
  const sessionsDir = join(dir, 'agent', 'sessions')

  return {
    // mkdir 放工厂内：不需要建文件的用例（暂无）也不会留空目录歧义
    createSessionFile(sessionId: string): string {
      mkdirSync(sessionsDir, { recursive: true })
      const fp = join(sessionsDir, `${sessionId}.jsonl`)
      writeFileSync(fp, sessionHeaderLine(sessionId))
      return fp
    },
    cleanup(): void {
      _resetSessionMetaCacheForTest()
      invalidateScanDirCache()
      if (origDataDir === undefined) {
        delete process.env.TAIJI_AGENT_DATA_DIR
      } else {
        process.env.TAIJI_AGENT_DATA_DIR = origDataDir
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    },
  }
}

describe('session-file-utils', () => {
describe('persistHandoffSidecar（.handoff.json）', () => {
  it('A2/A4: handoff 交接后无参 TTL 扫描立即读到 handedOffTo', () => {
    const f = setupFixture('bcc-handoff-')
    try {
      const fp = f.createSessionFile('sess-src')

      let sessions = scanPiSessions({ force: true })
      expect(sessions).toHaveLength(1)
      expect(sessions[0].handedOffTo).toBeUndefined()

      persistHandoffSidecar(fp, 'next-sess')

      sessions = scanPiSessions()
      expect(sessions).toHaveLength(1)
      expect(sessions[0].handedOffTo).toBe('next-sess')
    } finally {
      f.cleanup()
    }
  })
})
describe('persistSessionEnd（.meta.json）', () => {
  it('A2: 会话终态落盘后无参 TTL 扫描立即读到 outcome=error', () => {
    const f = setupFixture('bcc-meta-')
    try {
      const fp = f.createSessionFile('sess-end')

      let sessions = scanPiSessions({ force: true })
      expect(sessions).toHaveLength(1)
      expect(sessions[0].outcome).toBeNull()

      persistSessionEnd(fp, 'error', 'reason-x')

      sessions = scanPiSessions()
      expect(sessions).toHaveLength(1)
      expect(sessions[0].outcome).toBe('error')
    } finally {
      f.cleanup()
    }
  })
})
// ── 删方向立即可见（A9：移出项目，缺陷 B 镜像实例）─────────────────────────

describe('persistProjectBinding 空 projectId 删除分支', () => {
  it('A9: 移出项目（清空归属）后无参 TTL 扫描立即回到 undefined，无 1s 弹回窗口', () => {
    const f = setupFixture('bcc-unbind-')
    try {
      const fp = f.createSessionFile('sess-out')

      // 先绑 P：persistProjectBinding 自身失效缓存，随后的无参扫描从磁盘读到 proj-P 并填充两层缓存
      persistProjectBinding(fp, 'proj-P')
      let sessions = scanPiSessions()
      expect(sessions).toHaveLength(1)
      expect(sessions[0].projectId).toBe('proj-P')

      // 移出项目：unlink sidecar + 失效两层缓存
      persistProjectBinding(fp, '')

      // 若删除分支漏失效目录缓存，此处命中 pre-delete 快照 → proj-P 弹回（缺陷 B 镜像现象）
      sessions = scanPiSessions()
      expect(sessions).toHaveLength(1)
      expect(sessions[0].projectId).toBeUndefined()
    } finally {
      f.cleanup()
    }
  })
})
// ── 负面对照（防恒真：证明本文件走的是真实 TTL 快照路径而非透传直读）──────────

describe('裸写 sidecar 不失效缓存的负面对照', () => {
  it('绕过 helper 的 writeFileSync 直写在 TTL 窗口内不可见，双清缓存后才可见', () => {
    const f = setupFixture('bcc-bare-')
    try {
      const fp = f.createSessionFile('sess-bare')

      // 填满两层缓存（此时无 sidecar）
      let sessions = scanPiSessions({ force: true })
      expect(sessions[0].projectId).toBeUndefined()

      // 绕过 helper 直接裸写 sidecar：不触发任何失效
      writeFileSync(projectSidecarPath(fp), JSON.stringify({ projectId: 'proj-bare', version: 1 }))

      // 立即无参扫描：目录层 TTL 快照命中 pre-write 视图 → stale（≠ 透传直读，裸写若立即可见则本断言恒真化失效）
      sessions = scanPiSessions()
      expect(sessions).toHaveLength(1)
      expect(sessions[0].projectId).toBeUndefined()

      // 仅清目录层再扫：依然 stale——文件层 sessionMetaCache 键只含 JSONL (mtimeMs,size)，
      // sidecar 变更不变 JSONL stat（W2-2 教训声明的机制），单清目录层穿透不了它
      invalidateScanDirCache()
      sessions = scanPiSessions()
      expect(sessions).toHaveLength(1)
      expect(sessions[0].projectId).toBeUndefined()

      // 双清（文件层 + 目录层）后再扫：TTL 首窗为空 → 从磁盘重建，裸写值此刻才可见
      _resetSessionMetaCacheForTest()
      invalidateScanDirCache()
      sessions = scanPiSessions()
      expect(sessions).toHaveLength(1)
      expect(sessions[0].projectId).toBe('proj-bare')
    } finally {
      f.cleanup()
    }
  })
})
// ── 冷启动对照（TTL 首窗为空时正常建立缓存）───────────────────────────────

})
