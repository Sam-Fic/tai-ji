// computeLineCounts 纯函数单测（parity 循环 round-4）：untracked 读盘回退——行数 = 仓库状态
// 纯函数，任意回合对同一文件算出同一行数（等值判据 fileChangesEqual 的前提）。
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, afterEach } from 'vitest'
import { computeLineCounts } from '../file-change-reconciler.js'
import type { FileChange } from '@taiji/shared'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  dirs.length = 0
})

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'reconciler-'))
  dirs.push(dir)
  return dir
}

const fc = (filePath: string, status: FileChange['status'] = 'added'): FileChange => ({ filePath, status })

describe('computeLineCounts untracked 读盘回退（round-4）', () => {
  it('writeContents 缺失 + cwd → 读文件按行计（与写入轮算出同一行数）', () => {
    const dir = makeRepo()
    writeFileSync(join(dir, 'notes.md'), '# 笔记\n\n演示文件。\n', 'utf-8')
    const changes = [fc('notes.md')]
    computeLineCounts(changes, null, undefined, dir)
    expect(changes[0].addLines).toBe(4) // split 原式：尾随换行产生空尾元素
  })

  it('writeContents 优先于读盘（两者等价，write 兜住盘读失败的写入轮）', () => {
    const dir = makeRepo()
    writeFileSync(join(dir, 'notes.md'), 'a\nb\n', 'utf-8')
    const changes = [fc('notes.md')]
    computeLineCounts(changes, null, new Map([['notes.md', 'x\ny\nz\n']]), dir)
    expect(changes[0].addLines).toBe(4) // split 原式（'x\ny\nz\n' → 4 元素）
  })

  it('读失败（不存在/目录/超限）→ 保持无行数降级不抛错', () => {
    const dir = makeRepo()
    mkdirSync(join(dir, 'sub'))
    const changes = [fc('missing.md'), fc('sub'), fc('notes.md')]
    computeLineCounts(changes, null, undefined, dir)
    expect(changes[0].addLines).toBeUndefined()
    expect(changes[1].addLines).toBeUndefined()
    expect(changes[2].addLines).toBeUndefined()
  })

  it('cwd 缺省 → 第 3 路不可用（保持旧行为）', () => {
    const dir = makeRepo()
    writeFileSync(join(dir, 'notes.md'), 'a\n', 'utf-8')
    const changes = [fc('notes.md')]
    computeLineCounts(changes, null, undefined)
    expect(changes[0].addLines).toBeUndefined()
  })

  it('bash 创建的 untracked 文件经读盘自然获得行数（旧限制消除）', () => {
    const dir = makeRepo()
    writeFileSync(join(dir, 'gen.txt'), 'l1\nl2\nl3\nl4\n', 'utf-8')
    const changes = [fc('gen.txt', 'modified')]
    computeLineCounts(changes, null, undefined, dir)
    expect(changes[0].addLines).toBe(5) // split 原式（4 内容行 + 尾随空元素）
  })
})
