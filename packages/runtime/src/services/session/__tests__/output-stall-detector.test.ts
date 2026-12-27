import { describe, expect, it } from 'vitest';
import {
  createOutputStallDetector,
  OUTPUT_STALL_WINDOW_MS,
  OUTPUT_STALL_WINDOW_CHARS_PER_SEC,
  OUTPUT_STALL_SLOW_STREAK_LIMIT,
  type OutputStallDetectorOptions,
} from '../output-stall-detector.js';

/**
 * 输出速率判卡检测器单测（output-stall-guard）：虚拟时钟驱动，逐桶验证
 * 窗口计量 / 慢桶连击 / 判卡计数跨 run 累积（有界性核心）/ 流断点复位 / 畸形帧防御。
 *
 * 桶关闭由下一帧 delta 驱动（实现：delta 到达且距开窗 ≥ 窗宽时先关窗再开新窗），
 * 故用例节奏均为「开窗帧 → 推进窗宽 → 关窗帧」。
 */

const WINDOW = OUTPUT_STALL_WINDOW_MS;
const THRESHOLD = OUTPUT_STALL_WINDOW_CHARS_PER_SEC;
const STREAK = OUTPUT_STALL_SLOW_STREAK_LIMIT;
/** 慢桶字符量（一个窗宽内低于阈值：极小量）。 */
const FEW_CHARS = 10;
/** 快桶字符量：窗宽时长内 > 阈值速率（30 chars/s × 60s = 1800，取 2 倍留边际）。 */
const MANY_CHARS = THRESHOLD * (WINDOW / 1000) * 2;

function makeDetector(overrides?: Partial<OutputStallDetectorOptions>) {
  let now = 0;
  const stalls: Array<{ stallCount: number; windowCharsPerSec: number }> = [];
  const detector = createOutputStallDetector({
    handlers: {
      onStall: (info) => { stalls.push(info) },
    },
    now: () => now,
    ...overrides,
  });
  return {
    detector,
    stalls: () => stalls,
    counts: () => stalls.map((s) => s.stallCount),
    advance: (ms: number) => { now += ms },
  };
}

type Wrapper = ReturnType<typeof makeDetector>;

/** 喂一条指定类型的 delta 帧。 */
function delta(t: Wrapper, chars: number, kind: 'text_delta' | 'thinking_delta' | 'toolcall_delta' = 'text_delta'): void {
  t.detector.feedEvent({ type: 'message_update', assistantMessageEvent: { type: kind, delta: 'x'.repeat(chars) } });
}

/** 一个慢桶：开窗帧（极小量）→ 推进一个窗宽 → 关窗帧。 */
function slowBucket(t: Wrapper, kind?: Parameters<typeof delta>[2]): void {
  delta(t, FEW_CHARS, kind);
  t.advance(WINDOW);
  delta(t, FEW_CHARS, kind);
}

/** 一个快桶：开窗帧（大字符量）→ 推进窗宽 → 关窗帧。 */
function fastBucket(t: Wrapper): void {
  delta(t, MANY_CHARS);
  t.advance(WINDOW);
  delta(t, FEW_CHARS);
}

describe('OutputStallDetector — 窗口计量与判卡触发', () => {
  it('正常速率连续多桶：不触发判卡', () => {
    const t = makeDetector();
    for (let i = 0; i < STREAK + 2; i += 1) fastBucket(t);
    expect(t.stalls()).toEqual([]);
  });

  it(`连续 ${STREAK} 个慢桶 → 判卡一次，stallCount=1 且携带窗口速率`, () => {
    const t = makeDetector();
    for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    expect(t.stalls()).toHaveLength(1);
    expect(t.counts()).toEqual([1]);
    expect(t.stalls()[0]!.windowCharsPerSec).toBeLessThan(THRESHOLD);
    expect(t.stalls()[0]!.windowCharsPerSec).toBeGreaterThan(0);
  });

  it('快桶打断连击：慢慢快慢 不触发', () => {
    const t = makeDetector();
    slowBucket(t);
    slowBucket(t);
    fastBucket(t);
    slowBucket(t);
    expect(t.stalls()).toEqual([]);
  });

  it('三类 delta（text/thinking/toolcall）同权重累加；toolcall_delta 单独也能构成慢桶', () => {
    const t = makeDetector();
    slowBucket(t, 'toolcall_delta');
    slowBucket(t, 'thinking_delta');
    slowBucket(t, 'toolcall_delta');
    expect(t.stalls()).toHaveLength(1);
  });
});

describe('OutputStallDetector — 判卡后的连击复位', () => {
  it('判卡后连击清零：同一轮持续爬行需再累计 STREAK 桶才第二次判卡', () => {
    const t = makeDetector();
    for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    expect(t.counts()).toEqual([1]);
    for (let i = 0; i < STREAK - 1; i += 1) slowBucket(t);
    expect(t.counts()).toEqual([1]);
    slowBucket(t);
    expect(t.counts()).toEqual([1, 2]);
  });
});

describe('OutputStallDetector — 判卡计数跨 run 累积（有界性核心：agent_start 不清零）', () => {
  it('agent_start / agent_end 不重置判卡计数：guard 自产引导 run 不恢复动作余量', () => {
    const t = makeDetector();
    for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    // 判卡 1 后 dispatcher 注入引导 prompt → pi 开新 run → agent_start 到达。
    t.detector.feedEvent({ type: 'agent_start' });
    for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    // 新 run 同样爬行 → 第二次判卡（消费方按 stallCount≥2 只中断不再注入）。
    expect(t.counts()).toEqual([1, 2]);
  });

  it('pi auto-retry（agent_end{willRetry} → 新 agent_start）同样不清零计数', () => {
    const t = makeDetector();
    for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    t.detector.feedEvent({ type: 'agent_end', messages: [], willRetry: true });
    t.detector.feedEvent({ type: 'agent_start' });
    for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    expect(t.counts()).toEqual([1, 2]);
  });
});

describe('OutputStallDetector — 流断点复位窗口（工具期 / 重试退避不进分母）', () => {
  it.each([
    ['turn_end', { type: 'turn_end' }],
    ['message_start', { type: 'message_start' }],
    ['tool_execution_start', { type: 'tool_execution_start' }],
    ['tool_execution_end', { type: 'tool_execution_end' }],
    ['auto_retry_start', { type: 'auto_retry_start' }],
  ])('%s 帧复位窗口：慢桶后断点再恢复爬行，连击从零起算', (_label, frame) => {
    const t = makeDetector();
    slowBucket(t);
    slowBucket(t);
    // 断点（工具执行 / 重试退避 / 消息边界）：窗口与连击失效。
    t.detector.feedEvent(frame);
    slowBucket(t);
    expect(t.stalls()).toEqual([]);
  });

  it('auto_retry_start 退避不误判：重试前慢桶计数被断点清零', () => {
    const t = makeDetector();
    for (let i = 0; i < STREAK - 1; i += 1) slowBucket(t);
    t.detector.feedEvent({ type: 'auto_retry_start' });
    slowBucket(t);
    expect(t.stalls()).toEqual([]);
  });
});

describe('OutputStallDetector — 畸形帧防御', () => {
  it('null / 缺字段 / 非 delta 子事件 / delta 非字符串：全部忽略不炸', () => {
    const t = makeDetector();
    expect(() => {
      t.detector.feedEvent(null);
      t.detector.feedEvent(undefined);
      t.detector.feedEvent('str');
      t.detector.feedEvent({ type: 'message_update' });
      t.detector.feedEvent({ type: 'message_update', assistantMessageEvent: null });
      t.detector.feedEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_start' } });
      t.detector.feedEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta' } });
      t.detector.feedEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 123 } });
      t.detector.feedEvent({ type: 'unknown_event' });
    }).not.toThrow();
    expect(t.stalls()).toEqual([]);
  });

  it('空 delta 帧（chars=0）作为关窗驱动帧：慢桶照常评估', () => {
    const t = makeDetector();
    delta(t, FEW_CHARS);
    t.advance(WINDOW);
    delta(t, 0);
    // 第 1 桶已关（slowStreak=1），无触发。
    expect(t.stalls()).toEqual([]);
  });
});
