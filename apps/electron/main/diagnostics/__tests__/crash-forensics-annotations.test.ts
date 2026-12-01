/**
 * crash-forensics-annotations 单测（fix-renderer-crash-recovery F3）。
 *
 * 覆盖：exitCodeHint 常量表（已知值 / 未知值 / 非法值）；.ips 单次查找（pid 全等匹配、
 * Retired 子目录、incident 解析、未匹配 null、目录缺失 null、非法 pid null）——
 * 夹具 mkdtemp 自建自删（fs-guard 白名单），经 deps.homeDir 注入不触真实目录。
 * darwin 门控：.ips 是 macOS 专属形态，非 darwin 平台 lookup 恒 null（用例 skip）。
 * 运行：cd apps/electron/main && npx vitest run diagnostics/__tests__/crash-forensics-annotations.test.ts
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeExitCodeHint, findLatestSystemReport } from '../crash-forensics-annotations.js'

const describeIps = process.platform === 'darwin' ? describe : describe.skip

/** 建一个假 home：Library/Logs/DiagnosticReports（+ Retired），写入指定 .ips 夹具。 */
function fakeHome(files: Array<{ dir: '' | 'Retired'; name: string; pid: number | null; incident?: string; mtimeMs?: number }>): string {
  const home = mkdtempSync(join(tmpdir(), 'taiji-ips-test-'))
  const reports = join(home, 'Library', 'Logs', 'DiagnosticReports')
  mkdirSync(reports, { recursive: true })
  for (const f of files) {
    const dir = f.dir ? join(reports, f.dir) : reports
    mkdirSync(dir, { recursive: true })
    const header = JSON.stringify({ app_name: 'TaiJi', pid: f.pid, incident_id: f.incident ?? null })
    writeFileSync(join(dir, f.name), `${header}\n{"payload":true}\n`)
  }
  return home
}

describe('describeExitCodeHint', () => {
  it('已知退出码给语义提示；未知值 / 非法值 null（不猜）', () => {
    expect(describeExitCodeHint(5)).toContain('SIGTRAP')
    expect(describeExitCodeHint(5)).toContain('IMMEDIATE_CRASH')
    expect(describeExitCodeHint(5)).toContain('V8 heap OOM')
    expect(describeExitCodeHint(11)).toContain('SIGSEGV')
    expect(describeExitCodeHint(6)).toContain('SIGABRT')
    expect(describeExitCodeHint(-1)).toBeNull()
    expect(describeExitCodeHint(999)).toBeNull()
    expect(describeExitCodeHint(null)).toBeNull()
    expect(describeExitCodeHint(undefined)).toBeNull()
    expect(describeExitCodeHint(Number.NaN)).toBeNull()
  })
})

describeIps('findLatestSystemReport（darwin）', () => {
  it('按 pid 全等匹配最新报告，回传 path + incident', () => {
    const home = fakeHome([
      // 旧报告：同 pid 但 incident 不同（验证取的是匹配者而非无脑最新——此处按测试内声明序无 mtime 差，
      // statSync 实际 mtime 递增，后写的更新）
      { dir: '', name: 'TaiJi Helper (Renderer)-1.ips', pid: 4242, incident: 'INC-OLD' },
      { dir: 'Retired', name: 'TaiJi Helper (Renderer)-2.ips', pid: 4242, incident: 'INC-NEW' },
      // 干扰项：不同 pid 的最新报告不命中
      { dir: '', name: 'TaiJi-3.ips', pid: 9999, incident: 'INC-OTHER' },
    ])
    try {
      const hit = findLatestSystemReport(4242, { homeDir: home })
      expect(hit).not.toBeNull()
      expect(hit?.path.endsWith('Retired/TaiJi Helper (Renderer)-2.ips')).toBe(true)
      expect(hit?.incident).toBe('INC-NEW')
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('pid 无匹配 → null；目录不存在 → null；非法 pid → null（不知道 ≠ 没打点）', () => {
    const home = fakeHome([{ dir: '', name: 'x.ips', pid: 1, incident: 'I1' }])
    try {
      expect(findLatestSystemReport(7777, { homeDir: home })).toBeNull()
      expect(findLatestSystemReport(1, { homeDir: join(home, 'no-such-subtree') })).toBeNull()
      expect(findLatestSystemReport(null, { homeDir: home })).toBeNull()
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('文件头损坏（非 JSON / pid 缺失）跳过该候选，不抛错', () => {
    const home = mkdtempSync(join(tmpdir(), 'taiji-ips-test-'))
    const reports = join(home, 'Library', 'Logs', 'DiagnosticReports')
    mkdirSync(reports, { recursive: true })
    writeFileSync(join(reports, 'broken.ips'), 'not-json-at-all\n')
    writeFileSync(join(reports, 'no-pid.ips'), JSON.stringify({ app_name: 'TaiJi' }) + '\n')
    writeFileSync(join(reports, 'good.ips'), JSON.stringify({ pid: 55, incident_id: 'OK' }) + '\n')
    try {
      expect(findLatestSystemReport(55, { homeDir: home })).toEqual({ path: join(reports, 'good.ips'), incident: 'OK' })
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
