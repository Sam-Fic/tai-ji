/**
 * 过程卡自动重试行族 mount 测试（auto-retry-aggregate 方案 A）。
 *
 * 覆盖：
 * - AggregateExpandedBody 展开区：retry 成员行渲染（24px 行 + 「自动重试」短语 + 错误摘要
 *   + 「已恢复」状态字）；每条至少一个用户可见 DOM 断言
 * - AggregateSummaryRow 卡头：retryCount>0 中性徽标（无 failedCount 红标）、retrying warn
 *   胶囊（props 直传——ProcessAggregateBlock 经 deps 读入的装配归 renderer 装配器）
 * - 无 retry 成员的段：retry 行与徽标不渲染（回归防护）
 *
 * 运行：cd packages/ui && pnpm exec vitest run src/features/chat/__tests__/process-aggregate-retry.test.ts
 */
import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import type { FlatBlock, ProcessSegment, ProcessSegmentCounts } from '@taiji/core/domain/chat';
import type { Message } from '@taiji/shared';
import AggregateSummaryRow from '../process-aggregate/AggregateSummaryRow.vue';
import AggregateExpandedBody from '../process-aggregate/AggregateExpandedBody.vue';
import { mockChatProvide } from './helpers';

vi.mock('vue-i18n', async () => {
  const { i18nMock } = await import('../../../__tests__/helpers/i18n-mock');
  return i18nMock({
    'panel.message.aggProcessLabel': '过程',
    'panel.message.aggProcessLabelMobile': '本轮过程',
    'panel.message.aggGroupRunning': '进行中',
    'panel.message.aggRowFailed': '失败',
    'panel.message.aggStatusDone': '已完成',
    'panel.message.traceFailed': '含 {count} 次失败',
    'panel.message.runGroupSteps': '{count} 步',
    'panel.message.procThinkCount': '思考 {count}',
    'panel.message.aggRetryBadge': '含 {count} 次重试',
    'panel.message.aggRetryOngoing': '重试中',
    'panel.message.aggRetryRowLabel': '自动重试',
    'panel.message.aggRetryRowRecovered': '已恢复',
    'panel.message.aggRetryDetailTitle': '重试尝试失败详情',
    'panel.message.thinkingBlock': '思考',
  });
});

let seq = 0;
function nextId(prefix: string): string {
  return `${prefix}-${++seq}`;
}

function emptyCounts(): ProcessSegmentCounts {
  return {
    categoryCounts: { explore: 0, edit: 0, exec: 0 },
    thinkingCount: 0,
    totalDurationMs: 0,
    failedCount: 0,
    retryCount: 0,
  };
}

/** retry 成员 FlatBlock：ref = retryOmitted 宿主消息（core expandAssistantBlocks 产物形态） */
function makeRetryFlat(error: string): FlatBlock {
  const msg: Message = {
    id: nextId('a'),
    role: 'assistant',
    content: '',
    status: 'error',
    error,
    retryOmitted: true,
    timestamp: 1000,
  };
  return {
    assistantId: msg.id,
    assistantStatus: 'error',
    block: { kind: 'retry', ref: msg },
    flatIndex: seq,
  };
}

function makeSegment(members: FlatBlock[], counts: Partial<ProcessSegmentCounts> = {}): ProcessSegment {
  return {
    id: `seg:${members[0]?.flatIndex ?? 0}`,
    members,
    groups: [],
    units: members.map((block) => ({ kind: 'member', block })),
    counts: { ...emptyCounts(), ...counts, retryCount: counts.retryCount ?? members.filter((m) => m.block.kind === 'retry').length },
    followedByText: true,
  };
}

describe('过程卡自动重试行族（方案 A）', () => {
  it('展开区 retry 行：渲染 24px 行 + 「自动重试」短语 + 错误摘要 + 「已恢复」状态字', () => {
    const retry = makeRetryFlat('Request failed with status 429: ECONNRESET');
    const wrapper = mount(AggregateExpandedBody, {
      props: { segment: makeSegment([retry]), sessionId: 's-retry', retrying: false },
      global: { provide: mockChatProvide() },
    });
    const row = wrapper.find('[data-testid="agg-retry-row"]');
    // 用户可见 DOM 断言 1：行在场（24px 行高类承载在 --proc-tape-row-h）
    expect(row.exists()).toBe(true);
    // 用户可见 DOM 断言 2：短语与摘要文本可见
    expect(row.find('[data-testid="agg-retry-label"]').text()).toBe('自动重试');
    expect(row.find('[data-testid="agg-retry-error"]').text()).toBe('Request failed with status 429: ECONNRESET');
    // 用户可见 DOM 断言 3：状态字（完整原文走悬停浮层，行内是摘要不是丢弃）
    expect(row.find('[data-testid="agg-retry-status"]').text()).toBe('已恢复');
  });

  it('超长错误摘要截断到 60 字符加省略号（行内摘要，完整原文在浮层）', () => {
    const long = 'E'.repeat(80);
    const retry = makeRetryFlat(long);
    const wrapper = mount(AggregateExpandedBody, {
      props: { segment: makeSegment([retry]), sessionId: 's-retry' },
      global: { provide: mockChatProvide() },
    });
    expect(wrapper.find('[data-testid="agg-retry-error"]').text()).toBe(`${'E'.repeat(60)}…`);
  });

  it('无 retry 成员的段：retry 行不渲染（回归防护）', () => {
    const wrapper = mount(AggregateExpandedBody, {
      props: { segment: makeSegment([]), sessionId: 's-retry' },
      global: { provide: mockChatProvide() },
    });
    expect(wrapper.find('[data-testid="agg-retry-row"]').exists()).toBe(false);
  });

  it('卡头重试徽标：retryCount>0 中性徽标在场且无失败红标（failedCount=0）', () => {
    const retry = makeRetryFlat('boom');
    const wrapper = mount(AggregateSummaryRow, {
      props: { segment: makeSegment([retry]), expanded: false, live: false },
    });
    const badge = wrapper.find('[data-testid="agg-summary-retry"]');
    expect(badge.exists()).toBe(true);
    expect(badge.text()).toBe('含 1 次重试');
    // 中性徽标不带 danger 红标（failedCount=0）
    expect(wrapper.find('[data-testid="agg-summary-failed"]').exists()).toBe(false);
  });

  it('卡头重试中胶囊：retrying=true 时 warn 胶囊在场（与 RetryIndicator 同色系信号）', () => {
    const retry = makeRetryFlat('boom');
    const wrapper = mount(AggregateSummaryRow, {
      props: { segment: makeSegment([retry]), expanded: false, live: true, retrying: true },
    });
    expect(wrapper.find('[data-testid="agg-summary-retrying"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="agg-summary-retrying"]').text()).toBe('重试中');
  });

  it('retryCount=0 且非重试中：徽标与胶囊都不渲染', () => {
    const wrapper = mount(AggregateSummaryRow, {
      props: { segment: makeSegment([]), expanded: false, live: true, retrying: false },
    });
    expect(wrapper.find('[data-testid="agg-summary-retry"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="agg-summary-retrying"]').exists()).toBe(false);
  });
});
