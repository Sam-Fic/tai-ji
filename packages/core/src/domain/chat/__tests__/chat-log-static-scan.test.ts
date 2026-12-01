import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const root = new URL('../../../../../../', import.meta.url)
const read = (relative: string): string => readFileSync(new URL(relative, root), 'utf8')
const withoutComments = (source: string): string => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/.*$/gm, '')

describe('chat-log static-scan 身份不变量（B6/C6）', () => {
  it('msg-id-mapper 与 identity-bind 生产源码零 appendEntry 调用', () => {
    for (const file of ['msg-id-mapper.ts', 'identity-bind.ts']) {
      const source = withoutComments(read(`extensions/taiji/host-internals/src/${file}`))
      expect(source).not.toMatch(/\bappendEntry\s*\(/)
    }
  })

  it('static-scan 执行真实断言，不再用 identity-bind 未合入替代', () => {
    const scan = read('packages/core/probes/chat-log/static-scan.mjs')
    expect(scan).not.toContain('identity-bind branch not merged')
    expect(scan).toContain('msg-id-mapper / identity-bind zero appendEntry')
    expect(scan).toContain('identity write-side zero hits')
    expect(scan).toContain("'__tests__', '__fixtures__', 'probes', 'docs', 'e2e', 'fixtures'")
    expect(scan).toContain("'.agents'")
  })
})
