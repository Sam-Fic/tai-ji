/** @real-impl src/infra/pi/session-file-utils.ts */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  extractSessionOutcome,
  normalizeSessionFileInPlace,
  persistSessionEnd,
  type SessionOutcome,
} from '../session-file-utils.js';

function tmpMigrateNames(dir: string): string[] {
  return readdirSync(dir).filter(n => n.includes('.tmp-migrate-'))
}

describe('session-file-utils', () => {
describe('W4: persistSessionEnd + extractSessionOutcome round-trip（AC-3）', () => {
  let dir: string
  let filePath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cw-session-end-'))
    filePath = join(dir, 'test.jsonl')
    // 模拟 pi 已 flush 的 session 文件（首行 session header）
    writeFileSync(filePath, JSON.stringify({ type: 'session', id: 's1', cwd: '/x', timestamp: '2026-01-01T00:00:00.000Z' }) + '\n')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('persistSessionEnd(done) 后 extractSessionOutcome 返回 done', () => {
    persistSessionEnd(filePath, 'done')
    expect(extractSessionOutcome(filePath)).toBe('done')
  })

  it('persistSessionEnd(error) 后 extractSessionOutcome 返回 error', () => {
    persistSessionEnd(filePath, 'error', 'Connection failed')
    expect(extractSessionOutcome(filePath)).toBe('error')
  })

  it('persistSessionEnd(stopped) 后 extractSessionOutcome 返回 stopped', () => {
    persistSessionEnd(filePath, 'stopped')
    expect(extractSessionOutcome(filePath)).toBe('stopped')
  })

  it('写入的 sidecar .meta.json 含 outcome + timestamp（B7 sidecar 方案）', () => {
    persistSessionEnd(filePath, 'done')
    // B7: persistSessionEnd 写 sidecar .meta.json（不再往 JSONL append session_end）
    const metaPath = filePath + '.meta.json'
    expect(existsSync(metaPath)).toBe(true)
    const meta = JSON.parse(readFileSync(metaPath, 'utf-8'))
    expect(meta.outcome).toBe('done')
    expect(meta.timestamp).toBeTruthy()
  })

  it('无 session_end 的文件 → extractSessionOutcome 返回 null（AC-4 回退）', () => {
    expect(extractSessionOutcome(filePath)).toBeNull()
  })

  it('sidecar 不覆盖 JSONL 原有内容（B7: 写 .meta.json，JSONL 不变）', () => {
    // 先写几条消息
    writeFileSync(filePath, JSON.stringify({ type: 'session', id: 's1', cwd: '/x', timestamp: '2026-01-01T00:00:00.000Z' }) + '\n'
      + JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: 'hi' }, timestamp: '2026-01-01T00:00:01.000Z' }) + '\n')
    persistSessionEnd(filePath, 'done')
    // JSONL 内容不变（2 行），session_end 写进 sidecar
    const content = readFileSync(filePath, 'utf-8')
    const lines = content.trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]).type).toBe('session')
    expect(JSON.parse(lines[1]).type).toBe('message')
    // sidecar 存在且含 outcome
    const meta = JSON.parse(readFileSync(filePath + '.meta.json', 'utf-8'))
    expect(meta.outcome).toBe('done')
  })
})
describe('W4: persistSessionEnd existsSync guard（AC-7 规则 #6）', () => {
  it('文件不存在时不创建文件', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-no-file-'))
    const nonExist = join(dir, 'never-existed.jsonl')
    try {
      expect(existsSync(nonExist)).toBe(false)
      persistSessionEnd(nonExist, 'done')
      // 关键断言：文件仍未被创建（不违反规则 #6 pi _persist openSync(wx) 竞态）
      expect(existsSync(nonExist)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('文件不存在时不抛异常', () => {
    const nonExist = join(mkdtempSync(join(tmpdir(), 'cw-no-throw-')), 'no.jsonl')
    expect(() => persistSessionEnd(nonExist, 'done')).not.toThrow()
  })

  it('空路径直接 return 不抛', () => {
    expect(() => persistSessionEnd('', 'done')).not.toThrow()
  })
})
describe('W4: SessionOutcome 类型完整性', () => {
  it('三种 outcome 值可被 extractSessionOutcome 正确区分', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-types-'))
    try {
      const outcomes: SessionOutcome[] = ['done', 'error', 'stopped']
      for (const o of outcomes) {
        const fp = join(dir, `${o}.jsonl`)
        writeFileSync(fp, JSON.stringify({ type: 'session', id: 's', cwd: '/x', timestamp: '2026-01-01T00:00:00.000Z' }) + '\n')
        persistSessionEnd(fp, o)
        expect(extractSessionOutcome(fp)).toBe(o)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
describe('normalizeSessionFileInPlace rename 失败回滚（suggestion 6）', () => {
  it('rename 目标是已存在的非空目录 → 抛错且不留 .tmp-migrate- 残留，原目标未动', () => {
    const dir = mkdtempSync(join(tmpdir(), 's6-rollback-'))
    try {
      // 目标路径做成已存在的非空目录 → renameSync(file → dir) 真实抛错
      const target = join(dir, '2026-08-19T00-00-00-000Z_sess-x.jsonl')
      mkdirSync(target)
      writeFileSync(join(target, 'occupant.txt'), 'x')

      expect(() => normalizeSessionFileInPlace(target, 'line\n')).toThrow()
      // 回滚：刚写的临时文件已删，目录零 .tmp-migrate- 残留
      expect(tmpMigrateNames(dir)).toEqual([])
      // 原目标（目录）未被触碰
      expect(existsSync(join(target, 'occupant.txt'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('rename 成功路径行为不变：临时文件被消费，产物落原路径', () => {
    const dir = mkdtempSync(join(tmpdir(), 's6-ok-'))
    try {
      const target = join(dir, '2026-08-19T00-00-00-000Z_sess-y.jsonl')
      writeFileSync(target, 'old\n')
      normalizeSessionFileInPlace(target, 'new-content\n')
      expect(readFileSync(target, 'utf-8')).toBe('new-content\n')
      expect(tmpMigrateNames(dir)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

});
