import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { findAppendEntryCalls } from '../../../../../../scripts/lib/chat-log-ast.mjs'

const root = new URL('../../../../../../', import.meta.url)
const read = (relative: string): string => readFileSync(new URL(relative, root), 'utf8')

describe('chat-log static-scan 身份不变量（filelog-retire 后）', () => {
  it('identity 写侧无 custom entry 写点（marker 随文本落盘单载体）', () => {
    // 消息身份契约：出站文本尾附 marker（message-identity 单源），host-internals
    // 全包只剩 system-prompt 留痕一个 appendEntry 写点——身份无第二 custom entry
    // 写点（taiji.client-msg-id 等历史写入通道不得复活）。
    const sources = [
      read('extensions/taiji/host-bridge/src/internals/index.ts'),
      read('extensions/taiji/host-bridge/src/internals/host-commands.ts'),
      read('extensions/taiji/host-bridge/src/internals/marker-context-filter.ts'),
    ]
    expect(sources.flatMap((src) => findAppendEntryCalls(src).map((call) => call.value)))
      .toEqual(['taiji:current-system-prompt'])
  })

  it('方括号、可选调用与本文件常量参数均识别为 appendEntry', () => {
    const calls = findAppendEntryCalls([
      "pi['appendEntry']('taiji.client-msg-id', {})",
      "pi.appendEntry?.('taiji:assistant-entry-id', {})",
      "const channel = 'taiji.client-msg-id'; pi.appendEntry(channel, {})",
    ].join('\n'))
    expect(calls.map((call) => call.value)).toEqual([
      'taiji.client-msg-id', 'taiji:assistant-entry-id', 'taiji.client-msg-id',
    ])
  })

  it('字符串与注释不构成 appendEntry 调用', () => {
    expect(findAppendEntryCalls([
      "const text = \"pi.appendEntry('taiji.client-msg-id')\"",
      "// pi['appendEntry']('taiji.client-msg-id')",
      "/* pi.appendEntry('taiji.client-msg-id') */",
    ].join('\n'))).toEqual([])
  })

  it('static-scan 执行真实断言，不再用 identity-bind 未合入替代', () => {
    const scan = read('packages/core/probes/chat-log/static-scan.mjs')
    expect(scan).not.toContain('identity-bind branch not merged')
    expect(scan).toContain('identity write-side marker-only (legacy custom entry channels zero)')
    expect(scan).toContain('identity-bind file retired (absent)')
    expect(scan).toContain('taskScanFiles(REPO_ROOT)')
    expect(scan).toContain("'__tests__', '__fixtures__', 'probes', 'docs', 'e2e', 'fixtures'")
    expect(scan).toContain("'.agents'")
  })
})
