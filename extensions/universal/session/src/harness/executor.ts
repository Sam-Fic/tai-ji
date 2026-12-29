/**
 * reader 执行器绑定缝（W5 解环）：registry 静态端口表需要 reader 的
 * `executeResolvedAction` 作适配器 read 执行体，reader 又需要 registry 的端口分派——
 * 直接互相 import 构成模块环。本模块把「执行体」降为可绑定的槽：registry 装配时只
 * 引用槽（调用时才解引用），reader 的 tool-handler 模块初始化时自注册。依赖方向
 * 单向化（registry / reader → 本槽，槽零依赖），模块图无环。
 *
 * 绑定时机安全性：所有端口 read 都从 tool-handler 的 dispatchPortAction 进入
 * （tool-handler 已加载 = 已注册），capability 查询类入口（capabilities /
 * unsupportedActionError）不触执行体；与 pi.ts 的 `bindPiHarnessHandle` 同范式。
 */
import type { HarnessActionExecutor } from "./types.ts";

/** 进程级绑定槽（C-ext-06：Symbol.for + globalThis，防 jiti 多路径加载把绑定分裂成多份）。 */
const EXECUTOR_SLOT_KEY = "@zhushanwen/pi-session.harness-executor";
const EXECUTOR_SLOT_VERSION = 1;

type ExecutorSlot = {
  version: number;
  current: HarnessActionExecutor | undefined;
};

function slot(): ExecutorSlot {
  const key = Symbol.for(EXECUTOR_SLOT_KEY);
  const holder = globalThis as Record<string | symbol, unknown>;
  const existing = holder[key];
  if (typeof existing === "object" && existing !== null) {
    const rec = existing as ExecutorSlot;
    if (rec.version === EXECUTOR_SLOT_VERSION) return rec;
  }
  const created: ExecutorSlot = { version: EXECUTOR_SLOT_VERSION, current: undefined };
  holder[key] = created;
  return created;
}

/** 绑定 reader 执行器（tool-handler 模块初始化调用；传 undefined 解绑，测试用）。 */
export function bindHarnessExecutor(fn: HarnessActionExecutor | undefined): void {
  slot().current = fn;
}

/** 取已绑定执行器；未绑定即抛（装配缺陷显式暴露，不做静默降级）。 */
export function boundHarnessExecutor(): HarnessActionExecutor {
  const executor = slot().current;
  if (executor === undefined) {
    throw new Error(
      "harness executor not bound (reader tool-handler module must be loaded first)",
    );
  }
  return executor;
}
