import { describe, expect, it } from 'vitest';
import {
  createOutputStallDetector,
  OUTPUT_STALL_WINDOW_MS,
  OUTPUT_STALL_WINDOW_CHARS_PER_SEC,
  OUTPUT_STALL_SLOW_STREAK_LIMIT,
  OUTPUT_STALL_MAX_AUTO_ABORTS_PER_RUN,
  type OutputStallDetectorOptions,
} from '../output-stall-detector.js';

/**
 * 输出速率判卡检测器单测（output-stall-guard）：虚拟时钟驱动，逐桶验证
 * 窗口计量 / 慢桶连击 / 自动中断有界 / 回合与流式期复位 / 畸形帧防御。
 *
 * 桶关闭由下一帧 delta 驱动（实现：delta 到达且距开窗 ≥ 窗宽时先关窗再开新窗），
 * 故用例节奏均为「开窗帧 → 推进窗宽 → 关窗帧」。
 */

const WINDOW = OUTPUT_STALL_WINDOW_MS;
const THRESHOLD = OUTPUT_STALL_WINDOW_CHARS_PER_SEC;
const STREAK = OUTPUT_STALL_SLOW_STREAK_LIMIT;
const MAX_ABORTS = OUTPUT_STALL_MAX_AUTO_ABORTS_PER_RUN;
/** 慢桶字符量（一个窗宽内低于阈值：用窗宽 1/3 时长的极小量）。 */
const FEW_CHARS = 10;
/** 快桶字符量：窗宽时长内 > 阈值速率（30 chars/s × 60s = 1800，取 2 倍留边际）。 */
const MANY_CHARS = THRESHOLD * (WINDOW / 1000) * 2;

function makeDetector(overrides?: Partial<OutputStallDetectorOptions>) {
  let now = 0;
  let aborts = 0;
  let limits = 0;
  const detector = createOutputStallDetector({
    handlers: {
      onAutoAbort: () => { aborts += 1 },
      onLimitExceeded: () => { limits += 1 },
    },
    now: () => now,
    ...overrides,
  });
  return {
    detector,
    aborts: () => aborts,
    limits: () => limits,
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
  it('正常速率连续多桶：不触发任何回调', () => {
    const t = makeDetector();
    for (let i = 0; i < STREAK + 2; i += 1) fastBucket(t);
    expect(t.aborts()).toBe(0);
    expect(t.limits()).toBe(0);
  });

  it(`连续 ${STREAK} 个慢桶 → 判卡触发 onAutoAbort 一次`, () => {
    const t = makeDetector();
    // STREAK 个慢桶：第 1 桶开窗 + STREAK-1 次关窗；最后一次关窗由追加的 delta 驱动。
    for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    expect(t.aborts()).toBe(1);
    expect(t.limits()).toBe(0);
  });

  it('快桶打断连击：慢慢快慢 不触发', () => {
    const t = makeDetector();
    slowBucket(t);
    slowBucket(t);
    fastBucket(t);
    slowBucket(t);
    expect(t.aborts()).toBe(0);
  });

  it('三类 delta（text/thinking/toolcall）同权重累加；toolcall_delta 单独也能构成慢桶', () => {
    const t = makeDetector();
    slowBucket(t, 'toolcall_delta');
    slowBucket(t, 'thinking_delta');
    slowBucket(t, 'toolcall_delta');
    expect(t.aborts()).toBe(1);
  });
});

describe('OutputStallDetector — 判卡后的连击复位与重复触发防护', () => {
  it('判卡后连击清零：同一轮持续爬行需再累计 STREAK 桶才第二次触发', () => {
    const t = makeDetector();
    for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    expect(t.aborts()).toBe(1);
    // 判卡后继续慢爬：再连续 STREAK 个慢桶才第二次中断。
    for (let i = 0; i < STREAK - 1; i += 1) slowBucket(t);
    expect(t.aborts()).toBe(1);
    slowBucket(t);
    expect(t.aborts()).toBe(2);
  });
});

describe('OutputStallDetector — 每 agent run 自动中断有界', () => {
  it(`判卡 ${MAX_ABORTS} 次后转 onLimitExceeded（不再中断），且 run 内只告警一次`, () => {
    const t = makeDetector();
    for (let n = 0; n < MAX_ABORTS; n += 1) {
      for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    }
    expect(t.aborts()).toBe(MAX_ABORTS);
    expect(t.limits()).toBe(0);
    // 第 3 次判卡：转告警。
    for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    expect(t.aborts()).toBe(MAX_ABORTS);
    expect(t.limits()).toBe(1);
    // 继续爬：不再重复告警。
    for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    expect(t.limits()).toBe(1);
  });

  it('agent_start 重置回合计数：新 run 恢复自动中断余量', () => {
    const t = makeDetector();
    for (let n = 0; n < MAX_ABORTS + 1; n += 1) {
      for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    }
    expect(t.aborts()).toBe(MAX_ABORTS);
    expect(t.limits()).toBe(1);
    // 新 agent run：计数器与告警态全部复位。
    t.detector.feedEvent({ type: 'agent_start' });
    for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    expect(t.aborts()).toBe(MAX_ABORTS + 1);
    expect(t.limits()).toBe(1);
  });
});

describe('OutputStallDetector — 流式期与工具执行期边界', () => {
  it('turn_end 复位窗口与连击：慢桶后进入工具期再恢复爬行，连击从零起算', () => {
    const t = makeDetector();
    slowBucket(t);
    slowBucket(t);
    // 回合收尾（如工具执行 / 回合间歇）：窗口与连击失效。
    t.detector.feedEvent({ type: 'turn_end' });
    slowBucket(t);
    expect(t.aborts()).toBe(0);
  });

  it('agent_end 后长时间静默再开新回合：静默期不计桶，agent_start 后正常计量', () => {
    const t = makeDetector();
    slowBucket(t);
    t.detector.feedEvent({ type: 'agent_end', messages: [], willRetry: false });
    t.advance(WINDOW * 10);
    // 静默期后新 run 的第一桶：连击已随 agent_start/turn_end 清零。
    t.detector.feedEvent({ type: 'agent_start' });
    for (let i = 0; i < STREAK; i += 1) slowBucket(t);
    expect(t.aborts()).toBe(1);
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
    expect(t.aborts()).toBe(0);
  });

  it('空 delta 帧（chars=0）作为关窗驱动帧：慢桶照常评估', () => {
    const t = makeDetector();
    delta(t, FEW_CHARS);
    t.advance(WINDOW);
    delta(t, 0);
    // 第 1 桶已关（slowStreak=1），无触发。
    expect(t.aborts()).toBe(0);
  });
});
