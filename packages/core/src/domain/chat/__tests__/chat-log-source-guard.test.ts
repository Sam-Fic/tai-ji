import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIRECT_INSERT_ALLOWLIST, findUnregisteredDirectInserts } from '../../../../../../scripts/check-chat-log-completeness.mjs'

const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

function fixture(source: string): string {
  const root = mkdtempSync(join(tmpdir(), 'chat-log-source-guard-'))
  tempRoots.push(root)
  for (const sourceRoot of ['packages/mobile-renderer/src', 'packages/renderer/src']) {
    mkdirSync(join(root, sourceRoot), { recursive: true })
  }
  writeFileSync(join(root, 'packages/mobile-renderer/src/notice.ts'), source)
  return root
}

describe('chat-log completeness mobile/renderer 直插源码扫描', () => {
  // timeout 20s：本用例全量扫描 renderer/mobile-renderer 生产源码（千文件级），
  // coverage-gate 测量运行（V8 插桩 + 包内 3 worker 并发）实测破 vitest 默认 5s 预算；
  // 其余用例扫 tmp fixture，保持默认预算
  it('当前生产源码零未登记 appendSystemNotice / liveOnly 直插', () => {
    const root = new URL('../../../../../../', import.meta.url).pathname
    expect(findUnregisteredDirectInserts(root)).toEqual([])
  }, 20_000)

  it('未登记 appendSystemNotice 直插点报红', () => {
    expect(findUnregisteredDirectInserts(fixture("chatStore.appendSystemNotice('s1', 'x')\n")))
      .toEqual(['packages/mobile-renderer/src/notice.ts#appendSystemNotice'])
  })

  it('未登记 liveOnly:true 直插点报红', () => {
    expect(findUnregisteredDirectInserts(fixture("const notice = { liveOnly: true }\n")))
      .toEqual(['packages/mobile-renderer/src/notice.ts#liveOnly'])
  })

  it('别名识别为 appendSystemNotice 直插', () => {
    const root = fixture("const notify = chatStore.appendSystemNotice; notify('s1', 'x')\n")
    expect(findUnregisteredDirectInserts(root)).toEqual(['packages/mobile-renderer/src/notice.ts#appendSystemNotice'])
  })

  it('方括号与可选调用识别为 appendSystemNotice 直插', () => {
    const root = fixture("chatStore['appendSystemNotice']?.('s1', 'x')\n")
    expect(findUnregisteredDirectInserts(root)).toEqual(['packages/mobile-renderer/src/notice.ts#appendSystemNotice'])
  })

  it('const yes=true 识别为 liveOnly 直插', () => {
    const root = fixture("const yes = true; const notice = { liveOnly: yes }\n")
    expect(findUnregisteredDirectInserts(root)).toEqual(['packages/mobile-renderer/src/notice.ts#liveOnly'])
  })

  it('shorthand 识别为 liveOnly 直插', () => {
    const root = fixture("const liveOnly = true; const notice = { liveOnly }\n")
    expect(findUnregisteredDirectInserts(root)).toEqual(['packages/mobile-renderer/src/notice.ts#liveOnly'])
  })

  it('字符串与注释中的调用和属性不参与判定', () => {
    const root = fixture([
      "const a = \"chatStore.appendSystemNotice('s1', 'x')\"",
      "const b = 'liveOnly: true'",
      "// chatStore.appendSystemNotice('s1', 'x')",
      "/* { liveOnly: true } */",
    ].join('\n'))
    expect(findUnregisteredDirectInserts(root)).toEqual([])
  })

  it('.vue 只扫描 script 内容，模板不参与判定', () => {
    const root = fixture('<template><div>{{ "appendSystemNotice(" }}</div></template>\n<script lang="ts">chatStore.appendSystemNotice("s", "x")</script>')
    rmSync(join(root, 'packages/mobile-renderer/src/notice.ts'))
    writeFileSync(join(root, 'packages/mobile-renderer/src/Notice.vue'), '<template><div>{{ "appendSystemNotice(" }}</div></template>\n<script lang="ts">chatStore.appendSystemNotice("s", "x")</script>')
    expect(findUnregisteredDirectInserts(root)).toEqual(['packages/mobile-renderer/src/Notice.vue#appendSystemNotice'])
  })

  it('登记白名单逐点放行，未登记文件仍红', () => {
    const root = fixture("chatStore.appendSystemNotice('s1', 'x')\n")
    const registration = 'packages/mobile-renderer/src/notice.ts#appendSystemNotice'
    DIRECT_INSERT_ALLOWLIST.add(registration)
    try {
      expect(findUnregisteredDirectInserts(root)).toEqual([])
      writeFileSync(join(root, 'packages/renderer/src/other.ts'), "chatStore.appendSystemNotice('s1', 'x')\n")
      expect(findUnregisteredDirectInserts(root)).toEqual(['packages/renderer/src/other.ts#appendSystemNotice'])
    } finally {
      DIRECT_INSERT_ALLOWLIST.delete(registration)
    }
  })

  it('.agents 与测试目录不参与扫描', () => {
    const root = fixture('// appendSystemNotice( liveOnly: true\n')
    mkdirSync(join(root, 'packages/renderer/src/.agents'), { recursive: true })
    mkdirSync(join(root, 'packages/renderer/src/__tests__'), { recursive: true })
    writeFileSync(join(root, 'packages/renderer/src/.agents/scenario.ts'), "chatStore.appendSystemNotice('s1', 'x')\n")
    writeFileSync(join(root, 'packages/renderer/src/__tests__/notice.test.ts'), "chatStore.appendSystemNotice('s1', 'x')\n")
    expect(findUnregisteredDirectInserts(root)).toEqual([])
  })
})
