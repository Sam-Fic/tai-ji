/**
 * 过程卡组件族 mount 测试（chat-flow-v2，fixture 驱动——不接线 Turn，编排切换在 Turn.test.ts；
 * 段对象按 core ProcessSegment 契约手工构造，切段纯函数的口径对账归 core 单测）。
 *
 * 覆盖：
 * - 展开态（事件驱动：followedByText / turnWorking，零 timer——ADR-0190）：进行中默认展开、
 *   点击卡头收起/展开、落成自动收成一行
 * - 卡头形态：计数「N 步 · 思考 M」、失败标记、箭头、不显示段总耗时、行首图标恒定
 * - 窗口：max-height = 12 行 × 24px；内容随段成员增量；逐行平铺（不设分组标题行）
 * - 失败可见性：卡头失败标记与失败行同口径同在场
 * - 入场动效一次性（初次挂载在场 / 卸载重挂不重放 / memo 失效重渲染不重放）；
 *   窗口内的入场动效不含位移（位移会临时增大窗口内容高度，把贴底判成未贴底）
 * - 键稳定性：50 次流式增量无重挂载（段 id 结构定位）
 * - 工具步行：命令类工具不带工具名、其余工具带工具名与参数、diff 摘要、耗时、失败标记
 * - 悬停浮层（传送到页面层 / tooltip / pointer-events:none / 滚动 / Esc / 点击消失）
 *
 * 运行：node scripts/run-domain-tests.mjs chat（域触发收集；本文件落 chat 切片 glob）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import enPanel from '../../../locale/en-US/panel';
import zhPanel from '../../../locale/zh-CN/panel';
import { mount } from '@vue/test-utils';
import { defineComponent, h, nextTick } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import type {
  FlatBlock,
  ProcessSegment,
  ProcessSegmentCounts,
  ProcessSegmentUnit,
  ProcessToolGroup,
  RunGroupBase,
} from '@taiji/core/domain/chat';
import type { Message, ThinkingBlock, ToolCall } from '@taiji/shared';
import ProcessAggregateBlock from '../ProcessAggregateBlock.vue';
import SegmentRetryRow from '../process-aggregate/SegmentRetryRow.vue';
import { retryErrorSummary } from '../format-utils';
import { mockChatProvide } from './helpers';
import type { VueWrapper } from '@vue/test-utils';

// i18n：字典模式（键命中出文案，计数插值可断言）——vitest.setup.ts 的 key-echo 全局 mock
// 被 vi.mock 工厂覆盖（Turn.test.ts 同范式）。zh 口径文案 = locale 文件真实值来源。
vi.mock('vue-i18n', async () => {
  const { i18nMock } = await import('../../../__tests__/helpers/i18n-mock');
  return i18nMock({
    'panel.message.aggProcessLabel': '过程',
    'panel.message.aggGroupRunning': '进行中',
    'panel.message.aggRowFailed': '失败',
    'panel.message.aggStatusDone': '已完成',
    'panel.message.traceFailed': '含 {count} 次失败',
    'panel.message.runGroupSteps': '{count} 步',
    'panel.message.procThinkCount': '思考 {count}',
    'panel.message.procChipThinking': '思考中',
    'panel.message.runGroupExplore': '探索',
    'panel.message.runGroupEdit': '改动',
    'panel.message.runGroupExec': '执行命令',
    'panel.message.thinkingBlock': '思考',
    'panel.message.thinkingDuration': '持续了 {duration}',
    'panel.message.expand': '展开',
    'panel.message.collapse': '收起',
    'panel.message.copy': '复制',
    'panel.message.expandReasoning': '展开思考',
    'panel.message.collapseReasoning': '收起思考',
    'panel.message.aggRetryRowLabel': '自动重试',
    'panel.message.aggRetryRowRecovered': '已恢复',
    'panel.message.aggRetryDetailTitle': '失败详情',
  });
});

// ─── fixture 构造（段对象按 core process-segment.ts 契约手工声明；计数字段是测试作者
//     写定的事实声明，不在测试内复刻切段算法——切段口径归 U1 单测对账） ───────────

let seq = 0;
function nextId(prefix: string): string {
  return `${prefix}-${++seq}`;
}

let flatSeq = 0;
function makeThinkingFlat(
  content: string,
  over: Partial<ThinkingBlock> = {},
): FlatBlock {
  const th: ThinkingBlock = {
    id: nextId('th'),
    content,
    collapsed: true,
    startTime: 1000,
    endTime: 4000,
    ...over,
  };
  return {
    assistantId: 'a1',
    assistantStatus: 'streaming',
    block: { kind: 'thinking', ref: th },
    flatIndex: flatSeq++,
  };
}

function makeToolFlat(over: Partial<ToolCall> = {}): FlatBlock {
  const tc: ToolCall = {
    id: nextId('tc'),
    toolName: 'read',
    input: { path: '/tmp/foo.txt' },
    status: 'completed',
    startTime: 1000,
    endTime: 5000,
    ...over,
  };
  return {
    assistantId: 'a1',
    assistantStatus: 'streaming',
    block: { kind: 'tool', ref: tc },
    flatIndex: flatSeq++,
  };
}

function makeGraphFlat(over: Partial<ToolCall> = {}): FlatBlock {
  return makeToolFlat({ toolName: 'subagent_task', ...over });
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

function makeCounts(over: Partial<ProcessSegmentCounts> = {}): ProcessSegmentCounts {
  return { ...emptyCounts(), ...over };
}

function makeGroup(
  base: RunGroupBase,
  members: FlatBlock[],
  over: Partial<Omit<ProcessToolGroup, 'base' | 'members'>> = {},
): ProcessToolGroup {
  return { base, members, durationMs: 0, failedCount: 0, hasRunning: false, ...over };
}

/** 段构造：units 缺省 = 全成员独立成行（类型表外形态，合法段）；组形态经 over 显式传 */
function makeSegment(
  members: FlatBlock[],
  over: Partial<ProcessSegment> = {},
): ProcessSegment {
  return {
    id: over.id ?? `seg:${members[0]?.flatIndex ?? 0}`,
    members,
    groups: over.groups ?? [],
    units:
      over.units ??
      (members.map((b) => ({ kind: 'member', block: b })) as ProcessSegmentUnit[]),
    counts: over.counts ?? emptyCounts(),
    followedByText: over.followedByText ?? false,
  };
}

/** 探索段：stepCount 个 read 成员归一个 explore 组（真实链路同类型连续归组的形态） */
function makeExploreSegment(stepCount: number, over: Partial<ProcessSegment> = {}): ProcessSegment {
  const members = Array.from({ length: stepCount }, () => makeToolFlat({ toolName: 'read' }));
  const group = makeGroup('explore', members, { durationMs: stepCount * 100 });
  return makeSegment(members, {
    groups: [group],
    units: [{ kind: 'group', group }],
    counts: makeCounts({ categoryCounts: { explore: stepCount, edit: 0, exec: 0 }, totalDurationMs: stepCount * 100 }),
    ...over,
  });
}

/** mount 聚合块：turnStreaming 缺省 true（流式起步形态；等待态重挂形态显式传 false） */
function mountAgg(segment: ProcessSegment, turnWorking = true, turnStreaming = true): VueWrapper {
  return mount(ProcessAggregateBlock, {
    props: { segment, turnWorking, turnStreaming, sessionId: 'sess-agg-test' },
    global: {
      provide: mockChatProvide(),
      stubs: { MarkdownRenderer: { props: ['content', 'variant'], template: '<div class="stub-md" />' } },
    },
  });
}

/** 悬停浮层传送到页面层（不在组件树内），从 document.body 查 */
const hoverCard = (): Element | null => document.body.querySelector('[data-testid="agg-hover-card"]');

/** 展开完成态段（点击卡头）并返回 wrapper */
async function mountExpanded(segment: ProcessSegment): Promise<VueWrapper> {
  const wrapper = mountAgg(segment, false);
  await wrapper.find('[data-testid="agg-summary-row"]').trigger('click');
  return wrapper;
}

// ─── 三态翻转（事件驱动） ─────────────────────────────────────────

describe('process-aggregate-block tri-state (event-driven)', () => {
  it('进行中（turnWorking ∧ !followedByText）→ 卡头在场（行首图标恒定，不换转圈）+ 12 行窗口默认展开', () => {
    const wrapper = mountAgg(makeSegment([makeThinkingFlat('推理中')], { followedByText: false }), true);
    const head = wrapper.find('[data-testid="agg-summary-row"]');
    expect(head.exists()).toBe(true);
    expect(head.find('svg.lucide-layers').exists()).toBe(true);
    // 进行动态信号在卡头右侧活动 chip，行首不换成转圈
    expect(wrapper.find('[data-testid="agg-summary-live-loader"]').exists()).toBe(false);
    // 进行中默认展开窗口（旧的「双窗」已由窗口取代）
    expect(wrapper.find('[data-testid="agg-tape-scroll"]').exists()).toBe(true);
  });

  it('进行中点击卡头 → 窗口收起成一行；再点展开', async () => {
    const wrapper = mountAgg(makeSegment([makeThinkingFlat('推理中')], { followedByText: false }), true);
    await wrapper.find('[data-testid="agg-summary-row"]').trigger('click');
    expect(wrapper.find('[data-testid="agg-tape-scroll"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="agg-expanded"]').exists()).toBe(false);
    await wrapper.find('[data-testid="agg-summary-row"]').trigger('click');
    expect(wrapper.find('[data-testid="agg-tape-scroll"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="agg-expanded"]').exists()).toBe(true);
  });

  it('回合工作态落下（turnWorking 翻 false）→ 自动收成一行（卡头在场、窗口摘除）', async () => {
    const wrapper = mountAgg(makeSegment([makeThinkingFlat('推理')], { followedByText: false }), true);
    await wrapper.setProps({ turnWorking: false });
    // 落成且用户没点过 → 自动收成一行（窗口摘除）
    expect(wrapper.find('[data-testid="agg-tape-scroll"]').exists()).toBe(false);
  });

  it('纯思考段卡头计数：只列思考数，不显示总耗时', () => {
    const wrapper = mountAgg(
      makeSegment([makeThinkingFlat('纯推理')], {
        followedByText: true,
        counts: {
          categoryCounts: { explore: 0, edit: 0, exec: 0 },
          thinkingCount: 1,
          totalDurationMs: 3000,
          failedCount: 0,
          retryCount: 0,
        },
      }),
      true,
    );
    expect(wrapper.find('[data-testid="agg-summary-count"]').text()).toBe('思考 1');
    expect(wrapper.find('[data-testid="agg-summary-duration"]').exists()).toBe(false);
  });

  it('段后出现 text（followedByText=true）→ 段已封闭，回合仍在进行也显摘要行', async () => {
    const wrapper = mountAgg(makeSegment([makeThinkingFlat('推理')], { followedByText: true }), true);
    expect(wrapper.find('[data-testid="agg-summary-row"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="agg-tape-scroll"]').exists()).toBe(false);
  });

  it('摘要行 aria-expanded 随展开/收起同步（真实 button 承载展开行为）', async () => {
    const wrapper = mountAgg(makeSegment([makeToolFlat()], { followedByText: true }), false);
    const row = wrapper.find('[data-testid="agg-summary-row"]');
    expect(row.attributes('aria-expanded')).toBe('false');
    await row.trigger('click');
    expect(wrapper.find('[data-testid="agg-summary-row"]').attributes('aria-expanded')).toBe('true');
    expect(wrapper.find('[data-testid="agg-expanded"]').exists()).toBe(true);
    await wrapper.find('[data-testid="agg-summary-row"]').trigger('click');
    expect(wrapper.find('[data-testid="agg-expanded"]').exists()).toBe(false);
  });
});

// ─── 卡头形态（chat-flow-v2）────────────────────────────────────

describe('process-aggregate-block card head (chat-flow-v2)', () => {
  it('计数「N 步 · 思考 M」：步数按段内工具类成员累计（思考不计步，类型表外成员也计步）', () => {
    const wrapper = mountAgg(
      makeSegment([makeThinkingFlat('想'), makeToolFlat({ toolName: 'read' }), makeToolFlat({ toolName: 'custom_tool' })], {
        followedByText: true,
        counts: makeCounts({ categoryCounts: { explore: 1, edit: 0, exec: 0 }, thinkingCount: 1 }),
      }),
      false,
    );
    expect(wrapper.find('[data-testid="agg-summary-count"]').text()).toBe('2 步 · 思考 1');
  });

  it('只有工具步时只列步数', () => {
    const wrapper = mountAgg(makeSegment([makeToolFlat()], { followedByText: true }), false);
    expect(wrapper.find('[data-testid="agg-summary-count"]').text()).toBe('1 步');
  });

  it('展开箭头随展开/收起翻转（收起指向右，展开转下并染强调色）', async () => {
    const wrapper = mountAgg(makeSegment([makeToolFlat()], { followedByText: true }), false);
    const chevron = () => wrapper.find('[data-testid="agg-summary-row"] svg.lucide-chevron-right');
    expect(chevron().exists()).toBe(true);
    expect(chevron().classes()).not.toContain('rotate-90');
    await wrapper.find('[data-testid="agg-summary-row"]').trigger('click');
    expect(chevron().classes()).toContain('rotate-90');
    expect(chevron().classes()).toContain('text-accent');
  });
});

// ─── 窗口高度封顶（12 行 × 24px）──────────────────────────────────

describe('process-aggregate-block window cap: 12 rows × 24px', () => {
  it('窗口的 max-height = 12 行 × 24px（CSS 令牌承载），行数增长不改变高度档', async () => {
    const wrapper = mountAgg(makeExploreSegment(1, { followedByText: false, id: 'seg:0' }), true);
    const scroll = wrapper.find('[data-testid="agg-tape-scroll"]');
    expect(scroll.exists()).toBe(true);
    expect(scroll.classes()).toEqual(
      expect.arrayContaining(['max-h-[calc(var(--proc-tape-rows)*var(--proc-tape-row-h))]', 'overflow-y-auto']),
    );
    await wrapper.setProps({ segment: makeExploreSegment(8, { followedByText: false, id: 'seg:0' }) });
    await wrapper.setProps({ segment: makeExploreSegment(26, { followedByText: false, id: 'seg:0' }) });
    // 高度档不随步数变化（下限仍由 CSS 上限承载；真实像素由真机 AC-H12 断言）
    expect(wrapper.find('[data-testid="agg-tape-scroll"]').classes()).toEqual(
      expect.arrayContaining(['max-h-[calc(var(--proc-tape-rows)*var(--proc-tape-row-h))]']),
    );
    // 行数增长 = 段成员增量（窗口内容随步骤增加）
    const rows = wrapper.findAll('[data-testid="agg-expanded"] > [data-testid^="agg-row-"]');
    expect(rows.length).toBeGreaterThan(0);
  });
});

// ─── RL4：三处失败计数对账 ───────────────────────────────────────

/** 含 1 次 bash 失败的段（组 failedCount=1，段 counts.failedCount=1——同一事实两处声明） */
function makeFailedSegment(over: Partial<ProcessSegment> = {}): ProcessSegment {
  const ok = makeToolFlat({ toolName: 'bash', input: { command: 'pnpm test' }, status: 'completed' });
  const bad = makeToolFlat({
    toolName: 'bash',
    input: { command: 'pnpm lint' },
    status: 'error',
    error: 'exit 1',
    endTime: 3200,
  });
  const group = makeGroup('exec', [ok, bad], { durationMs: 2200, failedCount: 1 });
  return makeSegment([ok, bad], {
    groups: [group],
    units: [{ kind: 'group', group }],
    counts: makeCounts({ categoryCounts: { explore: 0, edit: 0, exec: 2 }, failedCount: 1, retryCount: 0, totalDurationMs: 2200 }),
    ...over,
  });
}

describe('process-aggregate-block failure visibility: card head and failed row agree', () => {
  it('进行中卡头即时报「含 1 次失败」（无需点开）', () => {
    const wrapper = mountAgg(makeFailedSegment(), true);
    expect(wrapper.find('[data-testid="agg-tape-scroll"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('含 1 次失败');
  });

  it('完成态卡头「含 1 次失败」；展开后失败行带失败标记——同一 fixture 两处同在场', async () => {
    const segment = makeFailedSegment();
    const done = mountAgg({ ...segment, followedByText: true }, false);
    expect(done.find('[data-testid="agg-summary-failed"]').text()).toBe('含 1 次失败');
    const expanded = await mountExpanded({ ...segment, followedByText: true });
    expect(expanded.find('[data-testid="agg-summary-failed"]').text()).toBe('含 1 次失败');
    const failRow = expanded.findAll('[data-testid="agg-tool-row"]')[1];
    expect(failRow.find('[data-testid="agg-tool-failed"]').text()).toContain('失败');
    expect(failRow.classes()).not.toContain('agg-tool-row--failed');
    expect(failRow.find('[data-testid="agg-tool-failed"] [aria-hidden="true"]').classes()).toContain('size-[7px]');
    expect(failRow.find('[data-testid="agg-tool-exit"]').text()).toBe('exit 1');
  });
});

// ─── 窗口内容随段成员增量（纯派生）──────────────────────────────

describe('process-aggregate-block window content: derived from segment units', () => {
  it('纯思考段：窗口里只有思考行，无工具行；追加思考后行数增长', async () => {
    const wrapper = mountAgg(makeSegment([makeThinkingFlat('先想后做')], { followedByText: false }), true);
    expect(wrapper.find('[data-testid="agg-expanded"]').find('[data-testid="agg-thinking-row"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="agg-expanded"]').find('[data-testid="agg-tool-row"]').exists()).toBe(false);
    await wrapper.setProps({
      segment: makeSegment([makeThinkingFlat('先想后做'), makeThinkingFlat('第二段推理')], { followedByText: false }),
    });
    const rows = wrapper.findAll('[data-testid="agg-expanded"] > [data-testid^="agg-row-"]');
    expect(rows.length).toBe(2);
    expect(wrapper.text()).not.toContain('等待工具调用');
  });

  it('首个工具步骤出现 → 窗口里出现工具行（无空态占位、无 timer）', () => {
    const wrapper = mountAgg(makeSegment([makeToolFlat()], { followedByText: false }), true);
    expect(wrapper.find('[data-testid="agg-expanded"]').exists()).toBe(true);
    const rows = wrapper.findAll('[data-testid="agg-expanded"] > [data-testid^="agg-row-"]');
    expect(rows.length).toBe(1);
    expect(wrapper.text()).not.toContain('等待工具调用');
  });
});

// ─── 思考行三态（chat-flow-v2）──────────────────────────────────

describe('process-aggregate-block thinking row: section head (2026-11-28 方案 A)', () => {
  it('已结束的思考：头行（灯泡 + 思考 + 时长 + 首句预览 + 箭头）不带正文；点开才渲染全文（预览让位），再点收起', async () => {
    const wrapper = mountAgg(makeSegment([makeThinkingFlat('先想后做\n\n第二段推理')], { followedByText: false }), true);
    const row = () => wrapper.find('[data-testid="agg-thinking-row"]');
    const toggle = () => row().find('[data-testid="agg-thinking-toggle"]');
    expect(toggle().attributes('aria-expanded')).toBe('false');
    expect(toggle().find('svg.lucide-lightbulb').exists()).toBe(true);
    expect(toggle().find('.agg-think-chev').classes()).not.toContain('rotate-90');
    expect(row().find('[data-testid="agg-thinking-duration"]').text()).not.toBe('');
    // 首句预览常显（首个非空行），正文不渲染——不点开也知道在想什么
    expect(row().find('[data-testid="agg-thinking-preview"]').text()).toBe('先想后做');
    expect(row().find('[data-testid="agg-thinking-text"]').exists()).toBe(false);

    await toggle().trigger('click');
    expect(toggle().attributes('aria-expanded')).toBe('true');
    expect(toggle().find('.agg-think-chev').classes()).toContain('rotate-90');
    expect(row().classes()).toContain('is-open');
    // 点开：正文走 MarkdownRenderer thinking 变体，首句预览让位（不重复）
    expect(row().find('[data-testid="agg-thinking-text"]').find('.stub-md').exists()).toBe(true);
    expect(row().find('[data-testid="agg-thinking-preview"]').exists()).toBe(false);

    await toggle().trigger('click');
    expect(row().find('[data-testid="agg-thinking-text"]').exists()).toBe(false);
    expect(row().find('[data-testid="agg-thinking-preview"]').text()).toBe('先想后做');
  });

  it('预览去 markdown 标题 / 列表标记（预览是给人扫读的句子）', () => {
    const wrapper = mountAgg(makeSegment([makeThinkingFlat('## 结论\n- 先看 A')], { followedByText: false }), true);
    expect(wrapper.find('[data-testid="agg-thinking-preview"]').text()).toBe('结论');
  });

  it('进行中的思考：头行仍在（「进行中」替代耗时，无耗时），预览 = 最新一行、无光标（thinking-liveness），图标双层心跳底座在场；不渲染全文；点头行展开全文', async () => {
    const long = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行推理。`).join('\n');
    const wrapper = mountAgg(
      makeSegment([makeThinkingFlat(long, { startTime: Date.now() - 3000, endTime: undefined, progress: { bytes: 320, chars: 320 } })], { followedByText: false }),
      true,
    );
    const row = wrapper.find('[data-testid="agg-thinking-row"]');
    const toggle = row.find('[data-testid="agg-thinking-toggle"]');
    expect(toggle.exists()).toBe(true);
    // [thinking-liveness] 流式期思考时间 = CSS 秒表：无 DOM 文本（::after counter 渲染），animation-delay 按
    // startTime 负偏移（fixture startTime 取 3s 前 → 约 -3000ms，在 3600s 秒表上限内）；「进行中」文案让位
    const elapsed = row.find('[data-testid="agg-thinking-elapsed"]');
    expect(elapsed.exists()).toBe(true);
    expect((elapsed.element as HTMLElement).style.getPropertyValue('--agg-sw-delay')).toMatch(/^-\d+ms$/);
    expect(row.find('[data-testid="agg-thinking-running"]').exists()).toBe(false);
    expect(row.find('[data-testid="agg-thinking-duration"]').exists()).toBe(false);
    // [chat-log perf-batch P4] 进度 chip：字符数是这段时间里思考块唯一的可见反馈
    const progress = row.find('[data-testid="agg-thinking-progress"]');
    expect(progress.exists()).toBe(true);
    expect(progress.text()).toContain('320');
    const preview = row.find('[data-testid="agg-thinking-preview"]');
    // [thinking-liveness] 无限闪烁光标已移除（它由布尔 streaming 驱动，卡住照闪）；可见反馈 = 进度 chip + 图标心跳
    expect(preview.find('.agg-cursor').exists()).toBe(false);
    // 图标双层：灰色底层常驻 + 亮色搏动层（静止透明，随 progress 到达搏动）
    const icon = row.find('[data-testid="agg-thinking-icon"]');
    expect(icon.findAll('svg')).toHaveLength(2);
    expect(icon.find('.opacity-0').exists()).toBe(true);
    expect(preview.text()).toContain('第 40 行推理');
    expect(preview.text()).not.toContain('第 1 行推理');
    // 全文块不在 DOM（未点开 = 不渲染全文；按需拉取，DOM 无正文 = 不进 markdown 管线）
    expect(row.find('[data-testid="agg-thinking-text"]').exists()).toBe(false);

    await toggle.trigger('click');
    // 展开全文：流式期间为纯文本（不走 markdown 渲染；无末尾光标——正文在长即是流式反馈），预览让位；点开即拉全文
    const text = row.find('[data-testid="agg-thinking-text"]');
    expect(text.exists()).toBe(true);
    expect(text.find('.stub-md').exists()).toBe(false);
    expect(text.text()).toContain('第 1 行推理');
    expect(text.text()).toContain('第 40 行推理');
    expect(text.find('.agg-cursor').exists()).toBe(false);
    expect(row.find('[data-testid="agg-thinking-preview"]').exists()).toBe(false);
  });

  it('落成后的段：缺 endTime 的思考也按已结束显示头行（无时长、无「进行中」、无正文），预览照显', async () => {
    const wrapper = await mountExpanded(
      makeSegment([makeThinkingFlat('历史会话里的思考', { endTime: undefined })], { followedByText: true }),
    );
    const row = wrapper.find('[data-testid="agg-thinking-row"]');
    expect(row.find('[data-testid="agg-thinking-toggle"]').exists()).toBe(true);
    expect(row.find('[data-testid="agg-thinking-duration"]').exists()).toBe(false);
    expect(row.find('[data-testid="agg-thinking-running"]').exists()).toBe(false);
    expect(row.find('[data-testid="agg-thinking-elapsed"]').exists()).toBe(false);
    expect(row.find('[data-testid="agg-thinking-text"]').exists()).toBe(false);
    expect(row.find('[data-testid="agg-thinking-preview"]').text()).toBe('历史会话里的思考');
  });
});

// ─── 思考行图标心跳（thinking-liveness）──────────────────────────

describe('SegmentThinkingRow 图标心跳（thinking-liveness）', () => {
  function withAnimate<T>(run: () => Promise<T>): Promise<T> {
    const proto = Element.prototype as unknown as { animate?: unknown };
    const original = proto.animate;
    const animate = vi.fn(() => ({ cancel: vi.fn() }));
    proto.animate = animate;
    return run().finally(() => { proto.animate = original; });
  }

  it('progress.chars 每变化一次亮层搏动一次（WAAPI，只动 opacity/transform）；首挂不搏动', async () => {
    await withAnimate(async () => {
      const flat = makeThinkingFlat('推理中', { endTime: undefined, progress: { bytes: 10, chars: 10 } });
      const wrapper = mountAgg(makeSegment([flat], { followedByText: false }), true);
      await nextTick();
      const animate = Element.prototype.animate as unknown as ReturnType<typeof vi.fn>;
      expect(animate).not.toHaveBeenCalled();
      // 同值不算变化
      const same = flat.block.ref as ThinkingBlock;
      await wrapper.setProps({ segment: makeSegment([{ ...flat, block: { kind: 'thinking', ref: { ...same } } }], { followedByText: false }) });
      await nextTick();
      expect(animate).not.toHaveBeenCalled();
      // progress 推进 → 搏动一次（rAF 在测试环境缺席时同步执行；在场则等一帧）
      await wrapper.setProps({ segment: makeSegment([{ ...flat, block: { kind: 'thinking', ref: { ...same, progress: { bytes: 20, chars: 20 } } } }], { followedByText: false }) });
      await new Promise((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r(undefined)) : r(undefined)));
      await nextTick();
      expect(animate).toHaveBeenCalledTimes(1);
      const [keyframes, opts] = animate.mock.calls[0]! as [Array<Record<string, unknown>>, { duration: number; fill?: string }];
      expect(keyframes[0]).toMatchObject({ opacity: 1, transform: 'scale(1.18)' });
      expect(keyframes.at(-1)).toMatchObject({ opacity: 0, transform: 'scale(1)' });
      // 只有 opacity / transform 参与：color 不在关键帧里（color 过渡走主线程重绘）
      for (const kf of keyframes) expect(Object.keys(kf).filter((k) => k !== 'offset')).toEqual(expect.arrayContaining(['opacity']));
      expect(Object.keys(keyframes[0]!).sort()).toEqual(['offset', 'opacity', 'transform']);
      expect(opts.duration).toBe(1200);
      wrapper.unmount();
    });
  });

  it('块结束（endTime 到达）→ 心跳动画取消，图标回灰', async () => {
    await withAnimate(async () => {
      const flat = makeThinkingFlat('推理中', { endTime: undefined, progress: { bytes: 10, chars: 10 } });
      const wrapper = mountAgg(makeSegment([flat], { followedByText: false }), true);
      const th = flat.block.ref as ThinkingBlock;
      await wrapper.setProps({ segment: makeSegment([{ ...flat, block: { kind: 'thinking', ref: { ...th, progress: { bytes: 20, chars: 20 } } } }], { followedByText: false }) });
      await new Promise((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r(undefined)) : r(undefined)));
      const animate = Element.prototype.animate as unknown as ReturnType<typeof vi.fn>;
      expect(animate).toHaveBeenCalledTimes(1);
      const handle = animate.mock.results[0]!.value as { cancel: ReturnType<typeof vi.fn> };
      await wrapper.setProps({ segment: makeSegment([{ ...flat, block: { kind: 'thinking', ref: { ...th, progress: { bytes: 20, chars: 20 }, endTime: 4000 } } }], { followedByText: false }) });
      await nextTick();
      expect(handle.cancel).toHaveBeenCalled();
      wrapper.unmount();
    });
  });

  it('块结束同时 progress 被清除（定稿剥段）→ 不再搏动一次', async () => {
    await withAnimate(async () => {
      const flat = makeThinkingFlat('推理中', { endTime: undefined, progress: { bytes: 10, chars: 10 } });
      const wrapper = mountAgg(makeSegment([flat], { followedByText: false }), true);
      const th = flat.block.ref as ThinkingBlock;
      await wrapper.setProps({ segment: makeSegment([{ ...flat, block: { kind: 'thinking', ref: { ...th, progress: { bytes: 20, chars: 20 } } } }], { followedByText: false }) });
      await new Promise((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r(undefined)) : r(undefined)));
      await nextTick();
      const animate = Element.prototype.animate as unknown as ReturnType<typeof vi.fn>;
      expect(animate).toHaveBeenCalledTimes(1);
      // 定稿剥离 progress：chars N → undefined 同样是一次变化，非流式行不得再起一次搏动
      const finalized: ThinkingBlock = { ...th, endTime: 4000 };
      delete (finalized as { progress?: unknown }).progress;
      await wrapper.setProps({ segment: makeSegment([{ ...flat, block: { kind: 'thinking', ref: finalized } }], { followedByText: false }) });
      await new Promise((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r(undefined)) : r(undefined)));
      await nextTick();
      expect(animate).toHaveBeenCalledTimes(1);
      wrapper.unmount();
    });
  });

  it('流式已超一秒表上限（3600s）：不走 CSS 秒表（不静默显示 3600s），退回文本「进行中」', () => {
    const flat = makeThinkingFlat('推理中', { startTime: Date.now() - 3_700_000, endTime: undefined });
    const w = mountAgg(makeSegment([flat], { followedByText: false }), true);
    expect(w.find('[data-testid="agg-thinking-elapsed"]').exists()).toBe(false);
    expect(w.find('[data-testid="agg-thinking-running"]').text()).toBe('进行中');
    w.unmount();
  });

  it('思考时间秒表：startTime 非有限数 → 回退「进行中」；块结束 → 秒表撤下、换 duration 定格', async () => {
    const bad = makeThinkingFlat('推理中', { startTime: Number.NaN, endTime: undefined });
    const w1 = mountAgg(makeSegment([bad], { followedByText: false }), true);
    expect(w1.find('[data-testid="agg-thinking-running"]').text()).toBe('进行中');
    expect(w1.find('[data-testid="agg-thinking-elapsed"]').exists()).toBe(false);
    w1.unmount();
    const flat = makeThinkingFlat('推理中', { startTime: Date.now() - 3000, endTime: undefined });
    const w2 = mountAgg(makeSegment([flat], { followedByText: false }), true);
    expect(w2.find('[data-testid="agg-thinking-elapsed"]').exists()).toBe(true);
    const th = flat.block.ref as ThinkingBlock;
    await w2.setProps({ segment: makeSegment([{ ...flat, block: { kind: 'thinking', ref: { ...th, endTime: th.startTime! + 3000 } } }], { followedByText: false }) });
    expect(w2.find('[data-testid="agg-thinking-elapsed"]').exists()).toBe(false);
    expect(w2.find('[data-testid="agg-thinking-duration"]').text()).toBe('3s');
    w2.unmount();
  });

  it('块结束且带字数 → 「思考 · 时长 · 字数」三者并存（真机 round2 补齐：此前 chip 分支压过 duration，结束后时间整段消失）', () => {
    const flat = makeThinkingFlat('推理中', { startTime: 1000, endTime: 4000, progress: { bytes: 1530, chars: 1530 } });
    const w = mountAgg(makeSegment([flat], { followedByText: false }), true);
    expect(w.find('[data-testid="agg-thinking-elapsed"]').exists()).toBe(false);
    expect(w.find('[data-testid="agg-thinking-duration"]').text()).toBe('3s');
    expect(w.find('[data-testid="agg-thinking-progress"]').text()).toContain('1,530');
    // 测试壳 i18n 不解析「字」后缀（既有用例同样只断言数字），分隔点与顺序是本用例的断言对象
    expect(w.find('[data-testid="agg-thinking-row"]').text().replace(/\s+/g, ' ')).toMatch(/^思考\s*·\s*3s\s*·\s*1,530 /);
    w.unmount();
  });

  it('reduced-motion（应用内开关）→ 不搏动（退化为灰图标 + 字数照变）', async () => {
    await withAnimate(async () => {
      document.documentElement.setAttribute('data-reduce-motion', 'on');
      try {
        const flat = makeThinkingFlat('推理中', { endTime: undefined, progress: { bytes: 10, chars: 10 } });
        const wrapper = mountAgg(makeSegment([flat], { followedByText: false }), true);
        const th = flat.block.ref as ThinkingBlock;
        await wrapper.setProps({ segment: makeSegment([{ ...flat, block: { kind: 'thinking', ref: { ...th, progress: { bytes: 20, chars: 20 } } } }], { followedByText: false }) });
        await new Promise((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r(undefined)) : r(undefined)));
        const animate = Element.prototype.animate as unknown as ReturnType<typeof vi.fn>;
        expect(animate).not.toHaveBeenCalled();
        expect(wrapper.find('[data-testid="agg-thinking-progress"]').text()).toContain('20');
        wrapper.unmount();
      } finally {
        document.documentElement.removeAttribute('data-reduce-motion');
      }
    });
  });
});

// ─── 卡头活动 chip：此刻在做什么 + 计时（chat-flow-v2）──────────

describe('process-aggregate-block live activity chip', () => {
  it('流式中的思考：chip =「思考」+ 计时；点 chip 点开该段思考', async () => {
    const wrapper = mountAgg(
      makeSegment([makeThinkingFlat('推理中', { startTime: Date.now() - 3000, endTime: undefined })], { followedByText: false }),
      true,
    );
    const chip = wrapper.find('[data-testid="agg-activity-chip"]');
    expect(chip.exists()).toBe(true);
    expect(chip.find('[data-testid="agg-activity-label"]').text()).toBe('思考');
    expect(chip.find('[data-testid="agg-activity-duration"]').text()).toBe('3s');
    // [thinking-liveness] 卡头 JS 计时之外，流式中的思考行另带纯 CSS 秒表（2026-12 用户裁决行内带思考时间，
    // 零定时器、同一 startTime 源）；行内仍不带 duration 定格（结束后才换）
    const expanded = wrapper.find('[data-testid="agg-expanded"]');
    expect(expanded.find('[data-testid="agg-thinking-elapsed"]').exists()).toBe(true);
    expect(expanded.find('[data-testid="agg-thinking-duration"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="agg-thinking-toggle"]').exists()).toBe(true);
    // [chat-log perf-batch P4] 流式期未点开：思考行只有 header + 进度 chip，无正文；
    // 点卡头活动 chip 点开同一段思考（展开态由卡持有，两个入口同一份状态）。
    expect(wrapper.find('[data-testid="agg-thinking-text"]').exists()).toBe(false);
    await chip.trigger('click');
    expect(wrapper.find('[data-testid="agg-thinking-toggle"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="agg-thinking-text"]').exists()).toBe(true);
  });

  it('执行中的命令：chip =「执行命令」+ 计时；窗口里的命令行不显示耗时', () => {
    const segment = makeSegment(
      [
        makeThinkingFlat('想'),
        makeToolFlat({ toolName: 'bash', input: { command: 'pnpm test' }, status: 'running', endTime: undefined, startTime: Date.now() - 4000 }),
      ],
      { followedByText: false },
    );
    const wrapper = mountAgg(segment, true);
    expect(wrapper.find('[data-testid="agg-activity-label"]').text()).toBe('执行命令');
    expect(wrapper.find('[data-testid="agg-activity-duration"]').text()).toBe('4s');
    expect(wrapper.find('[data-testid="agg-expanded"]').find('[data-testid="agg-tool-duration"]').exists()).toBe(false);
  });

  it('类型表外的工具执行中：类型词显示工具名', () => {
    const wrapper = mountAgg(
      makeSegment([makeToolFlat({ toolName: 'custom_tool', status: 'running', endTime: undefined })], { followedByText: false }),
      true,
    );
    expect(wrapper.find('[data-testid="agg-activity-label"]').text()).toBe('custom_tool');
  });

  it('最后一个步骤已结束、回合仍在进行：chip =「思考中」；段不在进行中：没有 chip', () => {
    const waiting = mountAgg(makeSegment([makeThinkingFlat('想')], { followedByText: false }), true);
    expect(waiting.find('[data-testid="agg-activity-label"]').text()).toBe('思考中');
    const settled = mountAgg(makeSegment([makeThinkingFlat('想')], { followedByText: true }), true);
    expect(settled.find('[data-testid="agg-activity-chip"]').exists()).toBe(false);
  });

  it('最后成员是重试块：不作「当前活动」（chip null，活动信号归卡头 warn 胶囊）', () => {
    const retryFlat: FlatBlock = {
      assistantId: 'a1',
      assistantStatus: 'streaming',
      block: { kind: 'retry', ref: retryMessage('ECONNRESET') },
      flatIndex: flatSeq++,
    };
    const wrapper = mountAgg(makeSegment([retryFlat], { followedByText: false }), true);
    expect(wrapper.find('[data-testid="agg-activity-chip"]').exists()).toBe(false);
  });
});

// ─── 执行中的命令行（chat-flow-v2）────────────────────────────────

describe('process-aggregate-block running command row', () => {
  const runningCmd = (output: string) =>
    makeSegment(
      [
        makeToolFlat({
          toolName: 'bash',
          input: { command: 'for i in 1 2 3; do echo out-$i; done' },
          status: 'running',
          endTime: undefined,
          output,
        }),
      ],
      { followedByText: false },
    );

  it('执行中的命令行：行尾显示最新一行输出与光标，不显示耗时，不带工具名，保持静态箭头', () => {
    const wrapper = mountAgg(runningCmd('out-1\nout-2\n'), true);
    const row = wrapper.find('[data-testid="agg-tool-row"]');
    expect(row.text()).not.toContain('bash');
    expect(row.find('[data-testid="agg-tool-tail"]').text()).toBe('out-2');
    expect(row.find('.agg-cursor').exists()).toBe(true);
    expect(row.find('[data-testid="agg-tool-duration"]').exists()).toBe(false);
    expect(row.find('[data-running-icon]').exists()).toBe(false);
    // 结束后：输出尾行与光标撤下，换上耗时
    wrapper.unmount()
    const done = mountAgg(
      makeSegment(
        [makeToolFlat({ toolName: 'bash', input: { command: 'ls' }, status: 'completed', endTime: 9000, output: 'out-1\nout-2\n' })],
        { followedByText: false },
      ),
      true,
    )
    const doneRow = done.find('[data-testid="agg-tool-row"]')
    expect(doneRow.find('[data-testid="agg-tool-tail"]').exists()).toBe(false)
    expect(doneRow.find('.agg-cursor').exists()).toBe(false)
    expect(doneRow.find('[data-testid="agg-tool-duration"]').text()).not.toBe('')
  })

  it('执行中的命令还没有输出：只有光标，没有输出尾行', () => {
    const wrapper = mountAgg(runningCmd('\n   \n'), true);
    const row = wrapper.find('[data-testid="agg-tool-row"]');
    expect(row.find('[data-testid="agg-tool-tail"]').exists()).toBe(false);
    expect(row.find('.agg-cursor').exists()).toBe(true);
  });
});

// ─── RL6：入场动效一次性 ─────────────────────────────────────────

describe('process-aggregate-block RL6: entrance animation plays once across remount', () => {
  it('初次挂载（进行中、单成员增量起点）→ 入场动画类在场', () => {
    const wrapper = mountAgg(makeExploreSegment(1, { followedByText: false }), true);
    expect(wrapper.find('[data-testid="process-aggregate"]').classes()).toContain('agg-enter');
  });

  it('卸载重挂载（virtua 回收形态：完成态全量渲染）→ 入场动画不在场', () => {
    const segment = makeExploreSegment(8, { followedByText: true });
    const first = mountAgg(segment, false);
    first.unmount();
    const second = mountAgg(segment, false);
    expect(second.find('[data-testid="process-aggregate"]').classes()).not.toContain('agg-enter');
    second.unmount();
  });

  it('等待态工作回合重挂（virtua 回收形态：turnWorking=true 而回合不流式——ask-user/compacting 不入钉挂集合，滚出卸载滚回重挂）→ 入场动画不在场', () => {
    const wrapper = mountAgg(makeSegment([makeThinkingFlat('等待前思考')], { followedByText: false }), true, false);
    expect(wrapper.find('[data-testid="process-aggregate"]').classes()).not.toContain('agg-enter');
  });

  it('同实例增量重渲染（memo 失效形态）→ class 恒定 + 元素引用恒定（animation 不重启）', async () => {
    const wrapper = mountAgg(makeExploreSegment(1, { followedByText: false }), true);
    const rootEl = wrapper.find('[data-testid="process-aggregate"]').element as HTMLElement;
    const before = rootEl.className;
    await wrapper.setProps({ segment: makeExploreSegment(2, { followedByText: false }) });
    expect((wrapper.find('[data-testid="process-aggregate"]').element as HTMLElement).className).toBe(before);
    expect(wrapper.find('[data-testid="process-aggregate"]').element).toBe(rootEl);
  });
});

// ─── 键稳定性：50 次流式增量无重挂载 ─────────────────────────────

describe('process-aggregate-block key stability: 50 streaming increments without remount', () => {
  it(':key=segment.id 的列表 harness 下 50 次增量追加，组件 DOM 元素引用恒定（AX1 段 id 结构定位）', async () => {
    const Harness = defineComponent({
      props: {
        segments: { type: Array, required: true },
        turnWorking: { type: Boolean, required: true },
      },
      setup(compProps) {
        return () =>
          h(
            'div',
            (compProps.segments as ProcessSegment[]).map((s) =>
              h(ProcessAggregateBlock, { key: s.id, segment: s, turnWorking: compProps.turnWorking }),
            ),
          );
      },
    });
    // 成员数组跨增量保持前缀引用稳定（真实流式增量 = 追加不改前缀，AX1 同形）：每步只追加
    // 1 个成员后整段重建，前缀成员对象与行键不换——既对齐「增量追加」契约，又避免每步
    // 全量重建成员制造的 O(N²) 行重挂载（fixture 形态噪声，非被测行为）
    const members: FlatBlock[] = [makeToolFlat({ toolName: 'read' })];
    const segmentAt = (): ProcessSegment => {
      const group = makeGroup('explore', members, { durationMs: members.length * 100 });
      return makeSegment(members, {
        groups: [group],
        units: [{ kind: 'group', group }],
        counts: makeCounts({
          categoryCounts: { explore: members.length, edit: 0, exec: 0 },
          totalDurationMs: members.length * 100,
        }),
        followedByText: false,
        id: 'seg:0',
      });
    };
    const wrapper = mount(Harness, {
      props: { segments: [segmentAt()], turnWorking: true },
      global: {
        provide: mockChatProvide(),
        stubs: { MarkdownRenderer: { props: ['content', 'variant'], template: '<div class="stub-md" />' } },
      },
    });
    let el = wrapper.find('[data-testid="process-aggregate"]').element;
    for (let step = 2; step <= 50; step++) {
      members.push(makeToolFlat({ toolName: 'read' }));
      const grown = segmentAt();
      // 段 id 在流式生长中稳定（core 契约：派生自段首位置，成员追加不改 id）
      expect(grown.id).toBe('seg:0');
      await wrapper.setProps({ segments: [grown] });
      if (step % 10 === 0) {
        const current = wrapper.find('[data-testid="process-aggregate"]').element;
        expect(current).toBe(el);
      }
    }
    expect(wrapper.findAll('[data-testid="process-aggregate"]').length).toBe(1);
  });
});

// ─── 展开平铺与交互 ──────────────────────────────────────────────

describe('process-aggregate-block expanded body (flat units)', () => {
  /** 交替形态段：思考 + 探索组 + 思考 + 独立 bash 行（真实顺序平铺的验证输入） */
  function makeMixedSegment(): ProcessSegment {
    const th1 = makeThinkingFlat('先读');
    const exploreMembers = [makeToolFlat({ toolName: 'read' }), makeToolFlat({ toolName: 'grep' })];
    const exploreGroup = makeGroup('explore', exploreMembers, { durationMs: 800 });
    const th2 = makeThinkingFlat('再跑');
    const bashRow = makeToolFlat({ toolName: 'bash', input: { command: 'pnpm test' } });
    return makeSegment(
      [th1, ...exploreMembers, th2, bashRow],
      {
        groups: [exploreGroup],
        units: [
          { kind: 'member', block: th1 },
          { kind: 'group', group: exploreGroup },
          { kind: 'member', block: th2 },
          { kind: 'member', block: bashRow },
        ],
        counts: makeCounts({
          categoryCounts: { explore: 2, edit: 0, exec: 1 },
          thinkingCount: 2,
          totalDurationMs: 1300,
        }),
        followedByText: true,
      },
    );
  }

  it('按发生顺序逐行平铺：思考 / 两个工具步 / 思考 / 独立行——一个 block 一行', async () => {
    const wrapper = await mountExpanded(makeMixedSegment());
    const rows = wrapper.findAll('[data-testid="agg-expanded"] > [data-testid^="agg-row-"]');
    expect(rows.length).toBe(5);
    const isTool = (i: number) => rows[i].find('[data-testid="agg-tool-row"]').exists();
    expect([isTool(0), isTool(1), isTool(2), isTool(3), isTool(4)]).toEqual([false, true, true, false, true]);
  });

  it('窗口内不设分组标题行：同类型工具的成员直接成行', async () => {
    const wrapper = await mountExpanded(makeExploreSegment(3, { followedByText: true }));
    expect(wrapper.find('[data-testid="agg-tool-group"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="agg-group-head"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="agg-tool-row"]').length).toBe(3);
    expect(wrapper.find('[data-testid="agg-expanded"]').text()).not.toContain('探索');
  });

  it('命令类工具行只显示命令正文（不带工具名）与耗时；非命令类工具行显示工具名与参数', async () => {
    const segment = makeFailedSegment({ followedByText: true });
    const wrapper = await mountExpanded(segment);
    const okRow = wrapper.findAll('[data-testid="agg-tool-row"]')[0];
    expect(okRow.text()).not.toContain('bash');
    expect(okRow.find('[data-testid="agg-tool-param"]').text()).toBe('pnpm test');
    expect(okRow.find('[data-testid="agg-tool-duration"]').text()).not.toBe('');
    const failRow = wrapper.findAll('[data-testid="agg-tool-row"]')[1];
    expect(failRow.find('[data-testid="agg-tool-failed"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="agg-expanded"]').text()).not.toContain('更早');
    expect(wrapper.find('[data-testid="agg-expanded"]').text()).not.toContain('重试');
    wrapper.unmount();

    const read = await mountExpanded(
      makeSegment([makeToolFlat({ toolName: 'read', input: { path: '/tmp/a.ts' } })], { followedByText: true }),
    );
    const row = read.find('[data-testid="agg-tool-row"]');
    expect(row.text()).toContain('read');
    expect(row.find('[data-testid="agg-tool-param"]').text()).toBe('/tmp/a.ts');
  });

  it('edit 行 diff 摘要（+N −N，core diffStat 口径）', async () => {
    const edit = makeToolFlat({ toolName: 'edit', input: { path: '/tmp/a.ts' }, diffStat: { additions: 12, deletions: 8 } });
    const wrapper = await mountExpanded(makeSegment([edit], { followedByText: true }));
    expect(wrapper.find('[data-testid="agg-tool-diffstat"]').text()).toBe('+12 −8');
  });

  it('bash 结构化退出码优先；非 bash 即使有 details.exitCode 也不伪造退出码', async () => {
    const structured = await mountExpanded(makeSegment([
      makeToolFlat({ toolName: 'bash', status: 'error', error: 'exit 1', details: { exitCode: 127 } }),
      makeToolFlat({ toolName: 'read', status: 'error', details: { exitCode: 2 } }),
    ], { followedByText: true }));
    const rows = structured.findAll('[data-testid="agg-tool-row"]');
    expect(rows[0].find('[data-testid="agg-tool-exit"]').text()).toBe('exit 127');
    expect(rows[1].find('[data-testid="agg-tool-exit"]').exists()).toBe(false);
    expect(rows[1].text()).not.toContain('exit 2');
    structured.unmount();
  });

  it('agentgraph 成员独立成行（类型表外安全降级 = 原样成行，AX4）', async () => {
    const graph = makeGraphFlat({ status: 'completed' });
    const wrapper = await mountExpanded(makeSegment([graph], { followedByText: true }));
    expect(wrapper.find('[data-testid="agg-tool-row"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="agg-tool-row"]').text()).toContain('subagent_task');
  });

  it('卡头无失败时不渲染失败标记，且不显示段总耗时', () => {
    const wrapper = mountAgg(makeSegment([makeToolFlat({ toolName: 'custom_tool' })], { followedByText: true }), false);
    const row = wrapper.find('[data-testid="agg-summary-row"]');
    expect(row.text()).toContain('过程');
    expect(row.find('[data-testid="agg-summary-failed"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="agg-summary-duration"]').exists()).toBe(false);
  });
});

// ─── 悬停浮层 ────────────────────────────────────────────────────

describe('process-aggregate-block hover card', () => {
  it('悬停单步行 → 浮层传送到页面层并固定定位：role=tooltip、pointer-events:none、参数与输出（≤8 行）', async () => {
    const tool = makeToolFlat({
      input: { path: '/tmp/long/path/x.ts' },
      output: Array.from({ length: 12 }, (_, i) => `line${i + 1}`).join('\n'),
    });
    const wrapper = await mountExpanded(makeSegment([tool], { followedByText: true }));
    await wrapper.find('[data-testid="agg-tool-row"]').trigger('mouseenter');
    // 浮层不在组件树内（挂在行内会被限高滚动的窗口裁掉），传送到了页面层
    expect(wrapper.find('[data-testid="agg-hover-card"]').exists()).toBe(false);
    const card = hoverCard();
    expect(card).not.toBeNull();
    expect(card?.getAttribute('role')).toBe('tooltip');
    expect(card?.classList.contains('pointer-events-none')).toBe(true);
    expect(card?.classList.contains('fixed')).toBe(true);
    expect(card?.querySelector('[data-testid="agg-hover-param"]')?.textContent).toContain('/tmp/long/path/x.ts');
    const outputText = card?.querySelector('[data-testid="agg-hover-output"]')?.textContent ?? '';
    expect(outputText).toContain('line8');
    expect(outputText).not.toContain('line9');
    await wrapper.find('[data-testid="agg-tool-row"]').trigger('mouseleave');
    expect(hoverCard()).toBeNull();
  });

  it('窗口滚动 / Esc / 行点击三路都收浮层（开抽屉时消失路径 = 点击）', async () => {
    const wrapper = await mountExpanded(makeSegment([makeToolFlat({ input: { pattern: 'p' } })], { followedByText: true }));
    const row = () => wrapper.find('[data-testid="agg-tool-row"]');
    // 滚动（capture 监听 window scroll——dispatchEvent 冒泡形态触发）
    await row().trigger('mouseenter');
    expect(hoverCard()).not.toBeNull();
    window.dispatchEvent(new Event('scroll'));
    await nextTick();
    expect(hoverCard()).toBeNull();
    // Esc
    await row().trigger('mouseenter');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(hoverCard()).toBeNull();
    // 点击（打开右抽屉 toolCall tab 的触发点）：经壳 openDrawer dep 编排（mock dep，不 teleport），
    // 浮层收起；body 不再出现模态抽屉（2026-11-28 裁决：进右抽屉不走浮层）。
    // 调用参数契约由 process-aggregate-drawer.test.ts 承载
    await row().trigger('mouseenter');
    await row().trigger('click');
    expect(document.body.querySelector('[data-testid="tool-detail-drawer"]')).toBeNull();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(hoverCard()).toBeNull();
    wrapper.unmount();
  });

  it('失败行输出兜底 error 文本（displayContent 同口径）', async () => {
    const bad = makeToolFlat({ toolName: 'bash', status: 'error', error: 'ENOENT', output: '' });
    const wrapper = await mountExpanded(makeSegment([bad], { followedByText: true }));
    await wrapper.find('[data-testid="agg-tool-row"]').trigger('mouseenter');
    expect(hoverCard()?.querySelector('[data-testid="agg-hover-output"]')?.textContent).toContain('ENOENT');
    wrapper.unmount();
    expect(hoverCard()).toBeNull();
  });
});

// ─── 缺时间戳显示点（[thinking-time-fix PF-card07-5] design 全称句注入：时长省略、
// 不显 0、不判进行中、不产 NaN）——SegmentThinkingRow 时长位 / SegmentToolRow 行尾耗时 /
// AggregateHoverCard 头行耗时三个生产显示点的缺值直接证明 ──────────

describe('process-aggregate-block 缺时间戳显示点（PF-card07-5）', () => {
  /** 文本口径单源：缺值块不得出现任何时长形态（NaN / 0s / 0ms——缺省被当 0 计算即红） */
  function expectNoDurationText(text: string): void {
    expect(text).not.toContain('NaN');
    expect(text).not.toContain('0s');
    expect(text).not.toContain('0ms');
  }

  it('思考块缺 startTime：时长位与「进行中」均不渲染（live 与落成段同口径），无 0s/NaN', async () => {
    // 流式判定锚 isThinkingStreaming（有 start 无 end）→ 缺 start 即非流式，不判进行中
    const live = mountAgg(makeSegment([makeThinkingFlat('推理中', { startTime: undefined, endTime: undefined })], { followedByText: false }), true);
    const liveRow = live.find('[data-testid="agg-thinking-row"]');
    expect(liveRow.exists()).toBe(true);
    expect(liveRow.find('[data-testid="agg-thinking-duration"]').exists()).toBe(false);
    expect(liveRow.find('[data-testid="agg-thinking-running"]').exists()).toBe(false);
    expectNoDurationText(liveRow.text());
    live.unmount();

    const settled = await mountExpanded(makeSegment([makeThinkingFlat('落成段缺起点', { startTime: undefined })], { followedByText: true }));
    const row = settled.find('[data-testid="agg-thinking-row"]');
    expect(row.exists()).toBe(true);
    expect(row.find('[data-testid="agg-thinking-duration"]').exists()).toBe(false);
    expect(row.find('[data-testid="agg-thinking-running"]').exists()).toBe(false);
    expectNoDurationText(row.text());
    settled.unmount();
  });

  it('工具行缺起止时间（终态）：agg-tool-duration 不渲染，整行无 0s/NaN', async () => {
    const noStart = await mountExpanded(makeSegment([makeToolFlat({ startTime: undefined, endTime: 5000 })], { followedByText: true }));
    const startRow = noStart.find('[data-testid="agg-tool-row"]');
    expect(startRow.exists()).toBe(true);
    expect(startRow.find('[data-testid="agg-tool-duration"]').exists()).toBe(false);
    expectNoDurationText(startRow.text());
    noStart.unmount();

    const both = await mountExpanded(makeSegment([makeToolFlat({ startTime: undefined, endTime: undefined })], { followedByText: true }));
    const row = both.find('[data-testid="agg-tool-row"]');
    expect(row.find('[data-testid="agg-tool-duration"]').exists()).toBe(false);
    expectNoDurationText(row.text());
    both.unmount();
  });

  it('悬停浮层缺起止时间：头行只有工具名 + 状态词两个 span（无耗时 span），浮层无 0s/NaN', async () => {
    const wrapper = await mountExpanded(makeSegment([makeToolFlat({ startTime: undefined, endTime: undefined })], { followedByText: true }));
    await wrapper.find('[data-testid="agg-tool-row"]').trigger('mouseenter');
    const card = hoverCard();
    expect(card).not.toBeNull();
    const head = card?.querySelector('[data-testid="agg-hover-head"]');
    expect(head?.querySelectorAll('span').length).toBe(2);
    expectNoDurationText(head?.textContent ?? '');
    await wrapper.find('[data-testid="agg-tool-row"]').trigger('mouseleave');
    expect(hoverCard()).toBeNull();
    wrapper.unmount();
  });
});

// ─── 窗口内的入场动效不含位移（chat-flow-v2）─────────────────────

describe('process-aggregate-block window motion: opacity only', () => {
  it('展开区的样式块不含位移（位移会临时增大窗口内容高度，把贴底的窗口判成未贴底）', () => {
    const source = readFileSync(resolve(__dirname, '../process-aggregate/AggregateExpandedBody.vue'), 'utf8');
    const styleBlock = source.slice(source.indexOf('<style scoped>'));
    expect(styleBlock.length).toBeGreaterThan(0);
    expect(styleBlock).not.toContain('translate');
  });
});

// ─── i18n：zh / en 双侧键对齐 ────────────────────────────────────

describe('process-aggregate i18n keys (zh + en)', () => {
  const AGG_KEYS = [
    'aggProcessLabel',
    'aggGroupRunning',
    'aggRowFailed',
    'aggStatusDone',
    'procThinkCount',
    'procChipThinking',
    'runGroupExplore',
    'runGroupEdit',
    'runGroupExec',
    'procTapeEarlier',
    'procTapeBelow',
    'procTapeToTop',
  ] as const;

  it('新键 zh / en 双侧登记（message 段）；重试标记键不登记（D4 裁决）', () => {
  const zh = (zhPanel as unknown as { message: Record<string, string> }).message;
  const en = (enPanel as unknown as { message: Record<string, string> }).message;
    for (const key of AGG_KEYS) {
      expect(zh[key], `zh 缺键 ${key}`).toBeTruthy();
      expect(en[key], `en 缺键 ${key}`).toBeTruthy();
    }
    expect(zh['aggRowRetry']).toBeUndefined();
    expect(en['aggRowRetry']).toBeUndefined();
  });
});

// ─── SegmentRetryRow（auto-retry-aggregate 方案 A 重试行）+ retryErrorSummary 纯函数 ───
// 直接 mount 行组件（展开体经 AggregateExpandedBody 投影的行；本节覆盖行内形态与悬停浮层全分支）。

function retryMessage(error: string | undefined) {
  return { id: nextId('msg'), role: 'assistant', content: '', status: 'error', error, timestamp: 0 } as Message;
}

describe('retryErrorSummary（行内错误摘要）', () => {
  it('undefined / 空串 → 空串（调用方不渲染摘要段）', () => {
    expect(retryErrorSummary(undefined)).toBe('');
    expect(retryErrorSummary('')).toBe('');
  });

  it('取首个非空行；纯空白行跳过', () => {
    expect(retryErrorSummary('  \n\n  ECONNRESET at connect\nline2\n')).toBe('ECONNRESET at connect');
  });

  it('首行超 60 字符 → 截 60 加省略号（展示压缩，完整原文走悬停浮层）', () => {
    const line = 'x'.repeat(61);
    const summary = retryErrorSummary(line);
    expect(summary).toHaveLength(61);
    expect(summary.endsWith('…')).toBe(true);
    expect(summary.startsWith('x'.repeat(60))).toBe(true);
  });
});

describe('SegmentRetryRow（重试行形态与悬停浮层）', () => {
  function mountRetry(error: string | undefined, retrying = false): VueWrapper {
    return mount(SegmentRetryRow, {
      props: { message: retryMessage(error), retrying },
      global: { provide: mockChatProvide() },
      attachTo: document.body,
    });
  }

  it('形态：标签 + 错误摘要 + 已恢复状态；缺省 retrying = 中性图标', () => {
    const wrapper = mountRetry('ECONNRESET at connect');
    expect(wrapper.find('[data-testid="agg-retry-label"]').text()).toBe('自动重试');
    expect(wrapper.find('[data-testid="agg-retry-error"]').text()).toBe('ECONNRESET at connect');
    expect(wrapper.find('[data-testid="agg-retry-status"]').text()).toBe('已恢复');
    expect(wrapper.find('svg').classes()).toContain('text-neutral-dim');
    wrapper.unmount();
  });

  it('retrying = true → 图标 warn 色（恢复链进行中信号）', () => {
    const wrapper = mountRetry('boom', true);
    expect(wrapper.find('svg').classes()).toContain('text-warn');
    wrapper.unmount();
  });

  it('无 error → 摘要段不渲染（占位 span 承载 flex-1）', () => {
    const wrapper = mountRetry(undefined);
    expect(wrapper.find('[data-testid="agg-retry-error"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('悬停浮层：mouseenter 显示完整原文（teleport 到 body）；Esc / mouseleave 隐藏', async () => {
    const long = 'line1\nline2\nECONNRESET';
    const wrapper = mountRetry(long);
    await wrapper.find('[data-testid="agg-retry-row"]').trigger('mouseenter');
    let card = document.body.querySelector('[data-testid="agg-retry-detail"]');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain(long);
    // Esc 隐藏（keydown 捕获监听）
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(document.body.querySelector('[data-testid="agg-retry-detail"]')).toBeNull();

    await wrapper.find('[data-testid="agg-retry-row"]').trigger('mouseenter');
    expect(document.body.querySelector('[data-testid="agg-retry-detail"]')).not.toBeNull();
    // scroll 隐藏（capture 监听）+ 再次隐藏幂等
    window.dispatchEvent(new Event('scroll'));
    await nextTick();
    expect(document.body.querySelector('[data-testid="agg-retry-detail"]')).toBeNull();

    await wrapper.find('[data-testid="agg-retry-row"]').trigger('mouseenter');
    await wrapper.find('[data-testid="agg-retry-row"]').trigger('mouseleave');
    await nextTick();
    expect(document.body.querySelector('[data-testid="agg-retry-detail"]')).toBeNull();
    wrapper.unmount();
  });
});
