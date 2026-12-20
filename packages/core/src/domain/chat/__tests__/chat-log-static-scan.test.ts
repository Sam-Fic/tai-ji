import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { findAppendEntryCalls } from '../../../../../../scripts/lib/chat-log-ast.mjs'

const root = new URL('../../../../../../', import.meta.url)
const read = (relative: string): string => readFileSync(new URL(relative, root), 'utf8')

describe('chat-log static-scan 身份不变量（filelog-retire 后）', () => {
  it('identity 写侧无 custom entry 写点（msg-id-mapper 已删，marker 随文本落盘单载体）', () => {
    // msg-id-mapper 退役后（消息身份契约换源：出站文本尾附 marker，message-identity 单源），
    // host-internals 全包只剩 system-prompt 留痕一个 appendEntry 写点——identity 不再有
    // 第二 custom entry 写点（含 taiji.client-msg-id 在内的历史写点不得复活）。
    const sources = [
      read('extensions/taiji/host-internals/src/index.ts'),
      read('extensions/taiji/host-internals/src/host-commands.ts'),
      read('extensions/taiji/host-internals/src/marker-context-filter.ts'),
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
    expect(scan).toContain('msg-id-mapper appendEntry only writes taiji.client-msg-id')
    expect(scan).toContain('identity write-side only U1 custom entry')
    expect(scan).toContain('taskScanFiles(REPO_ROOT)')
    expect(scan).toContain("'__tests__', '__fixtures__', 'probes', 'docs', 'e2e', 'fixtures'")
    expect(scan).toContain("'.agents'")
  })
})
