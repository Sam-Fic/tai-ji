/**
 * workflow-next（域重做）进程级装配槽访问单点。
 *
 * 槽键 = GLOBAL_SLOT_KEYS.workflowNextAssembly（@zhushanwen/subagent-core 单源声明，
 * C-state-20：Symbol.for 键字面量只允许住 core global-slots.ts，两侧经同一常量共享）。
 *
 * 为什么必须进程级槽而不能用模块级变量（旧装配槽同款纪律）：pi 的 extension loader 用 `createJiti(..., {moduleCache:false})` 且
 * `reload()` 先 `clearExtensionCache()`——reload 后本模块整体重新求值，模块级变量归零。
 * 引擎与运行日志单写者一一对应：装配态若住模块级，reload 会 new 出第二个 WorkflowEngine，
 * 旧引擎在途 run 只存在于旧实例内存表 → 新控制面拒绝（run_already_running）、磁盘出现
 * 第二个写者与旧 seq 相撞 → 运行日志永久损坏。挂 Symbol.for 槽跨模块世代存活后，同一
 * 进程恒一个引擎实例；reload 保活 = 槽内 engine/actor 存续，同进程 reload 不产生生命
 * 周期事件（session_start 只重绑 mainSessionId）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { GLOBAL_SLOT_KEYS } from "@zhushanwen/subagent-core";
import { WorkflowService, type WorkflowEngine } from "@zhushanwen/subagent-core/workflow";

/** workflow-next 会话装配态（引擎单例 + session_start 绑定的主会话 id）。 */
export type WorkflowNextAssembly = { // oe-exempt:20261221:framework:域装配态槽形状（单实现常态，reload 保活契约）
  engine: WorkflowEngine;
  /** 应用层 WorkflowService 缓存（懒建单实例，随 assembly 跨 reload 存活）。 */
  service?: WorkflowService;
  /** session_start 绑定（requireMainSessionId 用；未绑定 fail-fast）。 */
  mainSessionId: string | undefined;
};

/**
 * 当前模块世代的宿主钩子（reload 后由新世代覆盖，旧引擎经槽取用）。
 *
 * 端口闭包由创建引擎的那个模块世代持有；reload 后新世代的表面（托盘等，G5-2 接线）
 * 有自己的推送实现。经槽转发而不是闭包直取，保证旧引擎的在途端口边沿仍推进新世代的
 * 表面，不会用已失效的旧 ctx 推送（那会静默停更）。
 */
export type WorkflowNextHostHooks = { // oe-exempt:20261221:framework:世代宿主钩子契约（单实现常态，G5-2 表面接线路径）
  /** 端口边沿（派发回执 / pending 登记注销 / 结算投递 / 事件发布）→ 表面重推调度。 */
  scheduleTrayPush: () => void;
};

export type WorkflowNextProcessSlot = { // oe-exempt:20261221:framework:进程槽形状（单实现常态，跨模块世代共享）
  assembly: WorkflowNextAssembly | undefined;
  pi: ExtensionAPI | undefined;
  hooks: WorkflowNextHostHooks | undefined;
};

const PROCESS_SLOT_KEY = Symbol.for(GLOBAL_SLOT_KEYS.workflowNextAssembly);

/** 槽形状守卫（跨模块世代读 globalThis 时不做无校验断言）。 */
function isProcessSlot(value: unknown): value is WorkflowNextProcessSlot {
  return typeof value === "object" && value !== null && "assembly" in value;
}

export function processSlot(): WorkflowNextProcessSlot {
  const existing: unknown = Reflect.get(globalThis, PROCESS_SLOT_KEY);
  if (isProcessSlot(existing)) {
    return existing;
  }
  const slot: WorkflowNextProcessSlot = {
    assembly: undefined,
    pi: undefined,
    hooks: undefined,
  };
  Reflect.set(globalThis, PROCESS_SLOT_KEY, slot);
  return slot;
}

/** 本世代宿主钩子登记（reload 后由新世代覆盖；assembly.ts 生命周期的 deps.hooks 入口）。 */
export function setWorkflowNextHostHooks(hooks: WorkflowNextHostHooks): void {
  processSlot().hooks = hooks;
}

/** 测试重置（vitest 同进程多用例；生产不得调用）。 */
export function _resetWorkflowNextAssemblyForTest(): void {
  Reflect.set(globalThis, PROCESS_SLOT_KEY, undefined);
}

/** 取当前装配（未装配 = 工具/命令不可达，给可操作错误）。 */
export function getWorkflowNextAssembly(): WorkflowNextAssembly {
  const assembly = processSlot().assembly;
  if (assembly === undefined) {
    throw new Error(
      "[workflow-next] engine not assembled yet (before session_start). Recovery: wait for session start or restart the extension.",
    );
  }
  return assembly;
}

/**
 * 取当前装配的 WorkflowService（懒建并缓存在 assembly 槽内，同引擎恒同一实例）。
 * 入口统一经 WorkflowService 做参数校验与 mapWorkflowError 错误映射（P1-3）。
 */
export function getWorkflowNextService(): WorkflowService {
  const assembly = getWorkflowNextAssembly();
  assembly.service ??= new WorkflowService(assembly.engine);
  return assembly.service;
}

/** session_shutdown 解绑 mainSessionId：shutdown 后 stale 绑定不得可读（新 session_start 重绑）。 */
export function unbindMainSessionId(): void {
  const assembly = processSlot().assembly;
  if (assembly !== undefined) {
    assembly.mainSessionId = undefined;
  }
}

/** 当前 mainSessionId（未绑定 fail-fast——写侧目录归属纪律）。 */
export function requireMainSessionId(): string {
  const assembly = getWorkflowNextAssembly();
  if (assembly.mainSessionId === undefined || assembly.mainSessionId === "") {
    throw new Error("[workflow-next] root session id not bound (before session_start). Recovery: retry after the session fully starts.");
  }
  return assembly.mainSessionId;
}
