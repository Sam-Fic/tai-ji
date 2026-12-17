/**
 * background-task-output 纯函数单测（F22/G10 逐行展示分类 + ANSI 剥离）。
 */
import { describe, it, expect } from 'vitest'
import {
  backgroundTaskOutputLines,
  classifyBackgroundTaskOutputLine,
  stripAnsiSequences,
} from '@/lib/background-task-output'

describe('background-task-output', () => {
  it('剥离线内/跨类 ANSI CSI 与 OSC 序列（含 8-bit CSI \u009b / 8-bit OSC \u009d）', () => {
    expect(stripAnsiSequences('\u001b[32mok\u001b[0m')).toBe('ok')
    expect(stripAnsiSequences('a\u001b]0;title\u0007b')).toBe('ab')
    expect(stripAnsiSequences('\u009b31mred\u009b0m')).toBe('red')
    expect(stripAnsiSequences('a\u009d0;title\u0007b')).toBe('ab')
  })

  it('行分档：✓ success / FAIL·✗ danger / $ cmd / > dim / 汇总 sum / ^C·[ dim / 其余 plain', () => {
    expect(classifyBackgroundTaskOutputLine('\u2713 pass')).toBe('ok')
    expect(classifyBackgroundTaskOutputLine('  FAIL suite')).toBe('err')
    expect(classifyBackgroundTaskOutputLine('\u2717 bad')).toBe('err')
    expect(classifyBackgroundTaskOutputLine('$ pnpm test')).toBe('cmd')
    expect(classifyBackgroundTaskOutputLine('> hint')).toBe('dim')
    expect(classifyBackgroundTaskOutputLine('RUN v3')).toBe('sum')
    expect(classifyBackgroundTaskOutputLine('Test Files 1 passed')).toBe('sum')
    expect(classifyBackgroundTaskOutputLine('^C')).toBe('dim')
    expect(classifyBackgroundTaskOutputLine('[terminated]')).toBe('dim')
    expect(classifyBackgroundTaskOutputLine('plain')).toBe('plain')
  })

  it('逐行输出：先剥 ANSI 再按行分类，末尾换行保留空行', () => {
    const lines = backgroundTaskOutputLines('\u001b[32m\u2713 a\u001b[0m\nFAIL b\n')
    expect(lines).toEqual([
      { text: '\u2713 a', tone: 'ok' },
      { text: 'FAIL b', tone: 'err' },
      { text: '', tone: 'plain' },
    ])
  })

  it('空输出返回零行（面板空态占位可达）；非空含末尾无换行末行保留', () => {
    expect(backgroundTaskOutputLines('')).toEqual([])
    expect(backgroundTaskOutputLines('ok\nlast-no-newline').map((l) => l.text)).toEqual(['ok', 'last-no-newline'])
  })
})
