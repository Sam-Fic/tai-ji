import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import type { MessageTurn } from '@taiji/core/domain/chat'
import { Turn } from '@taiji/ui'
import { mockChatProvide } from './helpers'

vi.mock('vue-i18n', async () => {
  const { i18nMock } = await import('../../../__tests__/helpers/i18n-mock')
  return i18nMock({
    'panel.message.traceFailed': '含 {count} 次失败',
    'panel.message.aggProcessLabel': '过程',
    'panel.message.aggGroupRunning': '进行中',
    'panel.message.aggStatusDone': '已完成',
    'panel.message.runGroupSteps': '{count} 步',
  })
})

const NOW = 1_700_000_000_000
const SID = 'turn-changeset-session'

describe('Turn 变更集卡归属', () => {
  it('工具轮 assistant 带 fileChanges、末轮 assistant 无字段时仍渲染卡片', () => {
    const turn: MessageTurn = {
      index: 1,
      user: { id: 'u1', role: 'user', content: 'hi', status: 'complete', timestamp: NOW },
      assistants: [
        {
          id: 'a-tool',
          role: 'assistant',
          content: '工具轮',
          status: 'complete',
          timestamp: NOW,
          fileChanges: [{ filePath: 'a.ts', status: 'modified', addLines: 2, delLines: 1 }],
        },
        { id: 'a-final', role: 'assistant', content: '最终回复', status: 'complete', timestamp: NOW + 1 },
      ],
      isStreaming: false,
      hasFoldable: false,
    }
    const wrapper = mount(Turn, {
      props: { turn, sessionId: SID, isLastTurn: false },
      global: {
        provide: mockChatProvide({ isExpanded: () => false }),
        stubs: {
          UserBubble: true,
          TurnMeta: true,
          TurnSummary: true,
          ChangeSetCard: {
            props: ['fileChanges', 'status', 'sessionId'],
            template: '<div data-testid="change-set-card">{{ fileChanges.length }}:{{ sessionId }}</div>',
          },
          MarkdownRenderer: { props: ['content'], template: '<div>{{ content }}</div>' },
        },
      },
    })
    const card = wrapper.find('[data-testid="change-set-card"]')
    expect(card.exists()).toBe(true)
    expect(card.text()).toBe(`1:${SID}`)
  })
})
