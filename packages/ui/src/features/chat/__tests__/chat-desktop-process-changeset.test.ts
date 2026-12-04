/**
 * 桌面快照基线 · 过程卡聚合段 + 变更集卡（mobile-v3 P0 枝 snapshot-baseline，G1/G17）。
 *
 * 保护面补齐：既有基线 chat-density.test.ts 的样本只有 user + assistant(thinking+bash+text)，
 * 对过程卡聚合成员行（agg-tool-row）与变更集卡（change-set-card）零命中——共享组件
 * （process-aggregate 族 / ChangeSetCard）的桌面分支在旧基线下没有逐字比对保护。
 * 本测试补第二基线：assistant 轮含 ≥2 个 toolCalls（形成过程卡聚合段，展开后成员行进 DOM）
 * 与 fileChanges（ChangeSetCard 进 DOM），fixture 录制于任何共享组件改动之前并冻结——
 * 此后逐字比对即桌面零回归防线（改动共享组件后快照 diff 必须人工过目）。
 *
 * 不声明 supportsToolDetail（ChatViewDeps optional，缺省 = 有能力）：锁桌面缺省语义——
 * 成员行无 aria-disabled、无 agg-tool-row--no-detail 禁用类（S2-1 形状锚）。
 *
 * 录制机制与 chat-density.test.ts 相同：normalizeRenderedHtml（剥模板注释 + 折叠标签间
 * 纯空白）逐字比对；UPDATE_SNAPSHOT=1 重录本 fixture（不触旧基线，写目标仅此一处）。
 *
 * 运行：cd packages/ui && npx vitest run src/features/chat/__tests__/chat-desktop-process-changeset.test.ts
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import fs from 'node:fs'
import { join } from 'node:path'
import { mount } from '@vue/test-utils'
import { ChatView } from '@taiji/ui'
import type { Message } from '@taiji/shared'
import { mockChatProvide } from './helpers'

const FIXTURE_PATH = join(__dirname, '__fixtures__', 'chat-desktop-process-changeset.html')

/** user + assistant（thinking + read + bash 两工具 + 正文 + fileChanges）样本：
 *  两工具间无正文块 → 同一聚合段（core 切段规则：text 是段边界）；fileChanges 挂末条
 *  assistant → Turn 渲染 ChangeSetCard。全部字段静态（固定时间戳 / 无 diffStat / completed），
 *  快照零随机性。 */
function sampleMessages(): Message[] {
  return [
    { id: 'u1', role: 'user', content: '更新 README 并看下目录', status: 'complete', timestamp: 1700000000000 } as unknown as Message,
    {
      id: 'a1',
      role: 'assistant',
      content: '已更新 README 并列出目录。',
      status: 'complete',
      timestamp: 1700000001000,
      thinking: [{ id: 'th1', content: '先读 README 再列目录，然后写入更新。', collapsed: true, startTime: 1700000000200, endTime: 1700000000400 }],
      toolCalls: [
        { id: 'tc-r1', toolName: 'read', input: { path: 'README.md' }, status: 'completed', startTime: 1700000000500, endTime: 1700000000800, output: '# demo' },
        { id: 'tc-b1', toolName: 'bash', input: { command: 'ls -la' }, status: 'completed', startTime: 1700000000900, endTime: 1700000001200, output: 'src\nREADME.md' },
      ],
      fileChanges: [
        { filePath: 'README.md', status: 'modified', addLines: 12, delLines: 3 },
        { filePath: 'docs/notes.md', status: 'added' },
      ],
    } as unknown as Message,
  ]
}

/** 桌面缺省装配：不传 density（缺省 desktop）、不声明 supportsToolDetail（缺省 = 有能力）；
 *  isExpanded 恒 true = 非工作态回合展开，聚合块摘要行进 trace（回合内展开态由卡头
 *  事件驱动，与真实用户点击同通路）。 */
function mountChatViewDesktop() {
  return mount(ChatView, {
    props: { messages: sampleMessages(), sessionId: 's1', turnInFlight: false },
    global: { provide: mockChatProvide({ isExpanded: () => true }) },
  })
}

/** 与基线同口径的归一化：模板注释剥离（零渲染语义）+ 标签间纯空白折叠 */
function normalizeRenderedHtml(html: string): string {
  return html
    .replace(/<!--.*?-->/gs, '')
    .replace(/>\s+</g, '><')
}

describe('ChatView 桌面快照基线（过程卡聚合段 + 变更集卡，snapshot-baseline G1/G17）', () => {
  it('桌面快照：聚合段展开成员行 + 变更集卡展开文件行与基线逐字一致（supportsToolDetail 缺省 = 可点）', async () => {
    const wrapper = mountChatViewDesktop()
    // 展开聚合块（卡头 click = 用户真实通路）→ 成员行进 DOM；展开变更集卡 → 文件行进 DOM
    await wrapper.find('[data-testid="agg-summary-row"]').trigger('click')
    await wrapper.find('[data-testid="change-set-header"]').trigger('click')

    // 形状锚（S2-1 的测试侧等价）：成员行 ≥2、变更集卡三锚在场、桌面缺省无禁用态
    const memberRows = wrapper.findAll('[data-testid="agg-tool-row"]')
    expect(memberRows.length).toBeGreaterThanOrEqual(2)
    expect(wrapper.find('[data-testid="change-set-card"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="change-set-header"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="change-set-file"]').exists()).toBe(true)
    for (const row of memberRows) {
      expect(row.attributes('aria-disabled')).toBeUndefined()
      expect(row.classes()).not.toContain('agg-tool-row--no-detail')
      expect(row.classes()).toContain('cursor-pointer')
    }

    // 快照重录开关：实现变更后 UPDATE_SNAPSHOT=1 npx vitest run chat-desktop-process-changeset 重录
    // （金标准 fixture = 现状快照，重录 diff 须人工过目后随实现变更同 commit 提交；写入目标
    // 仅本 fixture，旧基线归 chat-density.test.ts 管，此处零触达）
    if (process.env.UPDATE_SNAPSHOT) {
      fs.writeFileSync(FIXTURE_PATH, normalizeRenderedHtml(wrapper.html()))
    }
    const baseline = readFileSync(FIXTURE_PATH, 'utf-8')
    expect(normalizeRenderedHtml(wrapper.html())).toBe(baseline)
  })
})
