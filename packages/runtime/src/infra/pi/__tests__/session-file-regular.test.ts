import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { isRegularSessionFile } from '../session-file-regular.js'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'session-file-regular-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); vi.restoreAllMocks() })

describe('isRegularSessionFile', () => {
  it('常规文件与指向常规文件的符号链接接受', () => {
    const file = join(root, 'session.jsonl')
    writeFileSync(file, '{}\n')
    const link = join(root, 'link.jsonl')
    symlinkSync(file, link)
    expect(isRegularSessionFile(file)).toBe(true)
    expect(isRegularSessionFile(link)).toBe(true)
  })

  it('目录拒绝并 warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(isRegularSessionFile(root)).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('non-regular session file skipped'))
  })

  it('断链符号链接拒绝并 warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(isRegularSessionFile(join(root, 'missing.jsonl'))).toBe(false)
    expect(warn).not.toHaveBeenCalled()
    const link = join(root, 'broken.jsonl')
    symlinkSync(join(root, 'missing.jsonl'), link)
    expect(isRegularSessionFile(link)).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stat failed'))
  })
})
