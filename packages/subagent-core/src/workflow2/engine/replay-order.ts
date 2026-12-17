/**
 * ReplaySettleOrder —— 并发回放顺序闸（workflow-redesign trunk，G8）。
 *
 * 来源 zcode `dynamic-workflow/src/engine/replay-order.ts`：续跑回放命中已落定步骤时，
 * 缓存结果的释放必须按历史首次 step.settled 序（脚本 Promise.all 并发分支的历史落定序
 * 与再次派发序无关——按派发序释放会让下游观察到的完成顺序错位）。
 *
 * 工作方式：resume 期 worker 对已落定步骤重新发起 step-call，宿主命中缓存但不立即
 * 回发；replayOrder 列表记录历史首次落定序（stepIndex 序列），当该序列头部元素收到
 * step-call 时按序弹出一整段可释放前缀（已收到 call 的成员按历史序回发）。
 */

export class ReplaySettleOrder {
  /** 历史首次落定序（stepIndex 序列）。 */
  private readonly order: readonly number[];
  /** 历史结果缓存（stepIndex → 信封）。 */
  private readonly envelopes: Map<number, unknown>;
  /** 已收到 step-call 但尚待按序释放的成员。 */
  private readonly arrived = new Map<number, unknown>();
  /** order 游标（下一应释放的历史位）。 */
  private cursor = 0;

  constructor(order: readonly number[], envelopes: Map<number, unknown>) {
    this.order = order;
    this.envelopes = envelopes;
  }

  /** 该 stepIndex 是否属回放集（历史已落定）。 */
  isReplay(stepIndex: number): boolean {
    return this.envelopes.has(stepIndex);
  }

  /**
	 * 记录一次回放 step-call 到达；返回此刻可按历史序释放的
	 * { stepIndex, envelope }[]（可能为空——历史序头部尚未到达）。
	 */
  arrive(stepIndex: number): Array<{ stepIndex: number; envelope: unknown }> {
    const envelope = this.envelopes.get(stepIndex);
    if (envelope === undefined) return [];
    this.arrived.set(stepIndex, envelope);
    return this.drain();
  }

  /** 按历史首次落定序弹出一整段可释放前缀。 */
  private drain(): Array<{ stepIndex: number; envelope: unknown }> {
    const released: Array<{ stepIndex: number; envelope: unknown }> = [];
    while (this.cursor < this.order.length) {
      const head = this.order[this.cursor];
      const pending = this.arrived.get(head);
      if (pending === undefined) break;
      this.arrived.delete(head);
      released.push({ stepIndex: head, envelope: pending });
      this.cursor += 1;
    }
    return released;
  }
}
