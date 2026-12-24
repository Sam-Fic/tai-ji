/** @real-impl src/infra/pi/session-file-utils.ts */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  _resetSessionMetaCacheForTest,
  invalidateScanDirCache,
  persistAgentBinding,
  persistPresetBinding,
  persistProjectBinding,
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
describe('persistProjectBinding（.project.json）', () => {
  it('A2: 归入项目后无参 TTL 扫描立即读到新 projectId', () => {
    const f = setupFixture('bcc-proj-')
    try {
      const fp = f.createSessionFile('sess-project')

      // 冷缓存 force 扫描填满两层缓存，确立基线：无 sidecar → projectId undefined
      let sessions = scanPiSessions({ force: true })
      expect(sessions).toHaveLength(1)
      expect(sessions[0].projectId).toBeUndefined()

      persistProjectBinding(fp, 'proj-X')

      // 无参扫描（TTL 快照路径，绝不传 force）：写点失效缓存后新值必须立即可见
      sessions = scanPiSessions()
      expect(sessions).toHaveLength(1)
      expect(sessions[0].projectId).toBe('proj-X')
    } finally {
      f.cleanup()
    }
  })
})
describe('persistPresetBinding（.preset.json）', () => {
  it('A2: 绑定 launch preset 后无参 TTL 扫描立即读到新 presetId', () => {
    const f = setupFixture('bcc-preset-')
    try {
      const fp = f.createSessionFile('sess-preset')

      let sessions = scanPiSessions({ force: true })
      expect(sessions).toHaveLength(1)
      expect(sessions[0].launchPresetId).toBeUndefined()

      persistPresetBinding(fp, 'preset-X')

      sessions = scanPiSessions()
      expect(sessions).toHaveLength(1)
      expect(sessions[0].launchPresetId).toBe('preset-X')
    } finally {
      f.cleanup()
    }
  })
})
describe('persistAgentBinding（.agent.json）', () => {
  it('A2/A4: 记录 agent 来源后无参 TTL 扫描立即读到 spawnSource 与父 session', () => {
    const f = setupFixture('bcc-agent-')
    try {
      const fp = f.createSessionFile('sess-agent')

      let sessions = scanPiSessions({ force: true })
      expect(sessions).toHaveLength(1)
      expect(sessions[0].spawnSource).toBeUndefined()
      expect(sessions[0].parentAgentSessionId).toBeUndefined()

      persistAgentBinding(fp, 'agent', 'parent-x')

      sessions = scanPiSessions()
      expect(sessions).toHaveLength(1)
      expect(sessions[0].spawnSource).toBe('agent')
      expect(sessions[0].parentAgentSessionId).toBe('parent-x')
    } finally {
      f.cleanup()
    }
  })
})
})
