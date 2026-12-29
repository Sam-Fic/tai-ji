/**
 * background 任务核心数据模型。
 *
 * 两层存储分工：
 *  - 单例任务表（task-store.ts，模块级 Map）= 运行时权威；条目唯一来源 = 本进程
 *    execute 的 spawn——他进程 / 历史 session 的 running 条目永不进表（零恢复零接管）
 *  - registry.json（registry.ts，per-sessionId 目录）= 持久化权威；孤儿发现源，
 *    条目记 ownerPiPid（M2 只负责写入）
 *
 * 契约改引（u-bte-remove）：registry 持久化形状（RegistryEntry / 状态机 / reason
 * 枚举 / active·terminal 判定）与 @zhushanwen/extension-protocol background-task.ts
 * 契约逐字段一致（契约文档头声明基线即本文件 + registry.ts），本地副本已删除、
 * 此处 re-export 并保留包内短名——消费方 import 路径与字段语义零变化。运行时
 * 对象类型（BackgroundTask / KillingIntent）不在契约内（剥离非持久字段前的形状），
 * 仍本地定义。
 */

import type { ChildProcess } from "node:child_process";
import type {
	BackgroundTaskEndReason as ContractEndReason,
	BackgroundTaskState as ContractState,
} from "@zhushanwen/extension-protocol";

/** 状态机与 reason 枚举 / 持久化条目 / active·terminal 判定 / 词表总窄化守卫：契约 SSOT re-export。 */
export type {
	BackgroundTaskRegistryEntry as RegistryEntry,
	BackgroundTaskState,
	BackgroundTaskEndReason,
} from "@zhushanwen/extension-protocol";
export {
	isActiveBackgroundTaskState as isActiveState,
	isTerminalBackgroundTaskState as isTerminalState,
	isBackgroundTaskState,
} from "@zhushanwen/extension-protocol";

/**
 * killing intent：bash_kill / 后台 timeout 已发令、exit 事件边沿未确认的瞬态标记。
 * 标记写入单例表与 registry 两侧（查询结果立即可见，无「已 kill 仍 running」倒挂）；
 * exit 边沿据此决定终态 reason，消费后清除。
 */
export interface KillingIntent {
	reason: Extract<ContractEndReason, "killed" | "timeout">;
	at: number;
}

/**
 * 单例任务表条目（运行时权威，D17 根基）。
 *
 * child 引用**只用于读 exitCode/signalCode 与 exit-collector 的 exit 监听挂接**
 * （attachExitCollector，ADR-0122 改造：exit 感知归事件边沿——回调链全模块级，
 * 无实例级 bus/pi 引用，session 替换不产生 stale）。child.on("error") 是另一处
 * 监听（spawn-background 内的 no-op，防进程崩溃，不做任何状态推进）。
 */
export interface BackgroundTask {
	taskId: string;
	/**
	 * 是否阻塞子代理回合收割（[pending-hold] 契约的扩展侧半面）。缺省 true（undefined
	 * = 阻塞）；false = detached：不进 pending 体系（无完成通知、引擎收割门不计数），
	 * 供 dev server / watch 这类无自然退出点的任务声明「完成无人等，回合不必为我开放」。
	 * 只影响 pending/通知层；registry 登记、bash_output/bash_kill 管理面照常。运行时
	 * 字段不序列化（registry 白名单不含，与 registryPath 同型）。
	 */
	blocking?: boolean;
	pid: number;
	/** 原始命令全文（bash_output list 展示时截前 80 字符） */
	command: string;
	outputFile: string;
	/** 本条目 registry.json 路径（收殓同步写终态用；运行时字段，不序列化） */
	registryPath: string;
	startedAt: number;
	state: ContractState;
	/** 发起任务的 pi 进程 pid（收殓属主判定依据；M2 只写入——孤儿处置归 runtime） */
	ownerPiPid: number;
	/** 发起 session（registry 目录归属） */
	sessionId: string;
	exitCode?: number | null;
	reason?: ContractEndReason;
	endedAt?: number;
	durationMs?: number;
	/** exit 边沿组装的输出尾部摘要（M3 通知用；M2 存条目不消费） */
	tailSummary?: string;
	/**
	 * 结果面已处置的事实时刻（D1-1 交付门禁判据）。写点全部是「结果确实到达模型」的
	 * 事实（缺一不可）：
	 *  - 完成通知送达（notify.ts：port.deliver accepted/swallowed、或 port 缺席时直发
	 *    sendMessage 成功）——通知本就带了命令/退出码/尾部输出；
	 *  - bash_output 详情读取（真拿到输出）→ 读过了；
	 *  - bash_kill 显式放弃（模型裁决不需要这个结论）→ 明确不要了（含对已终态任务的放弃）。
	 * 语义 = 事实记录而非时间窗判据（ADR-0122）：门禁只问「处置过没有」，从不拿这个
	 * 时间戳做超时/宽限/排序决策。只在单例表（本进程事实源）上存在，不进 registry——
	 * 跨进程条目本条模型读不到也 kill 不了，本进程门禁无需判它。
	 */
	resultSettledAt?: number;
	/** killing intent（瞬态，终态化时消费）；终态后为 undefined */
	intent?: KillingIntent;
	/** 后台显式 timeout 定时器（到点 kill-tree + 标 intent timeout）；终态化时清除 */
	timeoutTimer?: ReturnType<typeof setTimeout>;
	/**
	 * 子进程 start time（epoch 秒，M3 补写字段）：spawn 后立即读取，供 kill 侧
	 * 精确比较防 pid 复用误杀；读取失败省略（降级走 startedAt 秒级校验兜底）。
	 */
	pidStartTime?: number;
	/**
	 * 转后台任务专属：wrapper 转换状态文件的随机名目录（`.fg-wrap-state-<16hex>`，
	 * 见 bash-tool prepareWrapFiles）。没有它，状态目录在任务终态后无回收路径——
	 * 每条转换任务留一个目录 + state.json，随任务数单调增长（每目录无任何消费者）。
	 * 只在转后台登记路径（settleConvertedCommand / user-bash-interceptor）赋值；
	 * 登记写盘失败也照样由终态回收（条目仍在单例表、终态照走）。运行时字段，
	 * 不序列化（不进 registry——他进程拿不到也不应该拿本会话的目录名）。
	 */
	stateDir?: string;
	/** spawn 返回的 ChildProcess 引用：仅读 exitCode/signalCode（D17，见接口注释） */
	child?: ChildProcess;
}
