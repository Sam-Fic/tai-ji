// src/execution/ui/child-exit-notifier.ts
//
// 活动 dialog 队列指针槽 + 子进程退出取消通知（SR-4「child close → 取消其 pending
// dialog」在协议化架构下的落点）。
//
// 为什么单独成中立模块（值依赖方向）：queue（dialog-queue.ts）要读 core 镜像判子进程
// 死亡事实，镜像置死位（engine/host/spawned-children.ts 的 markKilled / killAll）要发
// 退出通知取消该子进程挂起的 dialog——两侧互指会成值依赖环（scripts/check-subagent-
// core-value-cycles.mjs 拦截）。槽与通知原语放本文件，两侧各自单向入边。
//
// 槽形状用结构化最小契约（只消费 rejectChildDialogs），不 import DialogGlobalQueue——
// 本文件零包内依赖，谁都能引。
//
// 为什么队列是进程级槽而非实例引用：队列实例由宿主壳持有（它是跨子进程的全局串行
// 队列），「子进程退出」信号从 core 的引擎镜像层到达——两者之间没有实例引用链，
// 模块级登记点是交界面（对齐 host-ui-endpoint 的 setHostUiRequestEndpoint 先例）。

import { GLOBAL_SLOT_KEYS } from "../../shared/global-slots.ts";

/** 槽内指针形状：通知只用到「按 pid 取消该子进程挂起 dialog」这一个动作。 */
type ActiveDialogQueueSlot = {
  current: { rejectChildDialogs(child: { pid: number }): void } | undefined;
};

const ACTIVE_DIALOG_QUEUE_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.activeDialogQueueRef);

function getActiveDialogQueueSlot(): ActiveDialogQueueSlot {
  let slot = Reflect.get(globalThis, ACTIVE_DIALOG_QUEUE_SLOT_KEY) as ActiveDialogQueueSlot | undefined;
  if (!slot) {
    slot = { current: undefined };
    Reflect.set(globalThis, ACTIVE_DIALOG_QUEUE_SLOT_KEY, slot);
  }
  return slot;
}

/** 登记活跃队列（createUiRequestHandlerForMode 调用；undefined = 注销）。 */
export function registerActiveDialogQueue(
  queue: { rejectChildDialogs(child: { pid: number }): void } | undefined,
): void {
  getActiveDialogQueueSlot().current = queue;
}

/**
 * 子进程退出通知：取消该 pid 的全部挂起 dialog（current + 排队项，经
 * rejectChildDialogs 的既有语义）。
 *
 * 调用点 = 所有落「该子进程已死」事实的位置：引擎上报链（client/mirror.ts 的
 * exited 分支与 killAll）与 core 镜像置死位入口（spawned-children.ts 的 markKilled /
 * killAll）——幂等，重复通知只是对该 pid 无 pending 时的 no-op。
 *
 * 未登记队列（headless / 无 UI 通道宿主）或该 pid 无 pending 时 no-op。
 */
export function notifyChildProcessExited(pid: number): void {
  getActiveDialogQueueSlot().current?.rejectChildDialogs({ pid });
}

/** 测试钩子：读当前登记队列（undefined = 未登记）。 */
export function _getActiveDialogQueueForTest():
  | { rejectChildDialogs(child: { pid: number }): void }
  | undefined {
  return getActiveDialogQueueSlot().current;
}
