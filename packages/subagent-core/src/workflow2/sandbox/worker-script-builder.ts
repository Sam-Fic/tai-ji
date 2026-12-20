/**
 * Worker 源码生成器（workflow-redesign trunk，F2 隔离闭包沙箱）。
 *
 * api.md「Worker 沙箱 API」的代码单源。形态经三运行时实机探针验证
 * （run/probe-a22-sandbox.txt：Node 24.11.1 / Bun 1.3.8 / 打包 pi 1.8.0 内嵌 Bun 1.4.4）：
 * - 整体包裹顶层 IIFE（零顶层 const/let/function 声明——杜绝 Node 24 `eval: true`
 *   全局 script goal 宿主变量泄漏）
 * - 8 形参 `AsyncFunction("$ARGS","$CTX","agent","phase","log","signal","require","branch", scriptSource)`
 *   （第 8 形参 branch = 声明直通原语 `(label, fn) => fn()`，零运行时上下文零事件——
 *   分支归属由静态骨架 I10 callSiteId→region 映射回答，api.md §2 branch 原语）
 * - 权威保留名清单 = WORKER_SANDBOX_HOST_NAMES（8 名；语法闸与仓外构建器对账单源锚）
 *
 * 保留名清单单源义务：`src/orchestration/script-syntax.ts` 的
 * WORKER_IIFE_HOST_DECLARED_NAMES 是本清单的对账镜像（仓外语法闸的读取锚），两处漂移
 * 由 workflow2/__tests__/sandbox-host-names.test.ts 逐项相等断言拦截。
 * - `Object.defineProperty(globalThis,"require",{value:sandboxRequire,writable:false,configurable:false})`
 *   覆写冻结（Node 24 的 globalThis.require 逃逸通道封死；Bun 无该全局亦无害）
 * - sandboxRequire = module.isBuiltin(id) 且排除 bun / bun:* / module / node:module /
 *   worker_threads / node:worker_threads；命中禁令同步抛 code === "sandbox_require_forbidden"
 *
 * 本文件是纯文本拼接（Infra 层），零 IO；生成源码经 worker-host.ts 以
 * `new Worker(code, { eval: true, workerData })` 执行。
 */

/** Worker bootstrap 需要的 workerData 载荷（ctx 在宿主侧已冻结为只读）。 */
export type WorkerDataPayload = {
	/** 完整单文件脚本源码（首事件快照；resume 只认首事件，绝不读磁盘现行文件）。 */
	scriptSource: string;
	/** 经 @pi-meta parameters 校验后的纯业务只读入参。 */
	args: Record<string, unknown>;
	/** 只读执行上下文 { runId, model?, thinkingLevel?, workspace }。 */
	ctx: Record<string, unknown>;
}

/** 沙箱禁令模块集合（api.md 原词；bun:* 前缀单独判定）。 */
const FORBIDDEN_MODULE_IDS = ["bun", "module", "node:module", "worker_threads", "node:worker_threads"] as const;

/**
 * 沙箱 AsyncFunction 8 形参保留名（api.md §2 唯一权威清单；含 branch 声明直通原语）。
 * 消费面：沙箱形参拼接（本文件唯一拼接点）+ 仓外构建器语法闸对账（经
 * orchestration/script-syntax.ts 镜像清单读取）。脚本顶层重声明任一名字 = 真机
 * SyntaxError，语法闸在构建期拦下。
 */
export const WORKER_SANDBOX_HOST_NAMES = [
  "$ARGS",
  "$CTX",
  "agent",
  "phase",
  "log",
  "signal",
  "require",
  "branch",
] as const;

/**
 * 生成 worker eval 源码。唯一拼接点——IPC 消息词表（7 条）与沙箱契约只在本文件出现。
 */
export function buildWorkerScript(payload: WorkerDataPayload): string {
  // scriptSource 以 JSON 注入（字符串字面量安全）；args/ctx 走 workerData 结构化通道。
  const scriptSourceJson = JSON.stringify(payload.scriptSource);
  const forbiddenJson = JSON.stringify(FORBIDDEN_MODULE_IDS);

  return `(() => {
  const __worker = require("node:worker_threads");
  const __parentRequire = require;
  const __isBuiltin = require("node:module").isBuiltin;
  const __FORBIDDEN = new Set(${forbiddenJson});
  const sandboxRequire = (id) => {
    if (
      typeof id !== "string" ||
      !__isBuiltin(id) ||
      __FORBIDDEN.has(id) ||
      id.startsWith("bun:")
    ) {
      const err = new Error("sandbox_require_forbidden: non-builtin or forbidden module require is blocked: " + id);
      err.code = "sandbox_require_forbidden";
      throw err;
    }
    return __parentRequire(id);
  };
  try {
    Object.defineProperty(globalThis, "require", { value: sandboxRequire, writable: false, configurable: false });
  } catch (_) {
    // Bun 部分版本 defineProperty 冻结失败：退回普通赋值保住「globalThis.require 命中
    // 同一拦截矩阵」的事实（B3 断言面：globalThis.require(...) 同步抛 forbidden），
    // 8 形参通道仍恒在（形参 require 遮蔽全局）。
    try {
      globalThis.require = sandboxRequire;
    } catch (_) {
      // 双失败（极端宿主）：仅剩 8 形参通道，B3 的 globalThis.require 断言在关闭。
    }
  }
  // $ARGS/$CTX 只读在 worker 侧重冻结：workerData 结构化克隆丢 frozen 位（V8 序列化
  // 不保留属性描述符——探针实证），宿主侧 Object.freeze 不可依赖。重冻结后脚本内
  // 写入是静默 no-op（非 strict）且 Object.isFrozen 可断言。
  const frozenArgs = Object.freeze(workerDataArgs() === undefined ? {} : workerDataArgs());
  const frozenCtx = Object.freeze(workerDataContext() === undefined ? {} : workerDataContext());
  const parentPort = __worker.parentPort;
  const _postRaw = (msg) => parentPort.postMessage(msg);
  const _safePost = (msg) => {
    try {
      _postRaw(msg);
    } catch (err) {
      // DataCloneError（不可克隆返回值等）转结构化 error 消息上报（UC-34）。
      try {
        _postRaw({ type: "error", code: "value_not_clonable", message: String(err && err.message || err) });
      } catch (_) {
        // parentPort 已死：无上报通道，宿主经 exit 事件兜底。
      }
    }
  };
  const controller = new AbortController();
  const log = (message, level) => {
    _safePost({ type: "log", level: level === "warn" || level === "error" ? level : "log", message: String(message).slice(0, 2000) });
  };
  const _consoleFmt = (args) => args.map((a) => {
    if (typeof a === "string") return a;
    try { return JSON.stringify(a) ?? String(a); } catch (_) { return String(a); }
  }).join(" ");
  console.log = (...args) => log(_consoleFmt(args), "log");
  console.info = (...args) => log(_consoleFmt(args), "log");
  console.warn = (...args) => log(_consoleFmt(args), "warn");
  console.error = (...args) => log(_consoleFmt(args), "error");
  let __currentPhase;
  const phase = (name) => {
    __currentPhase = String(name);
    _safePost({ type: "phase", phase: String(name) });
  };
  const __pending = new Map();
  let __stepSeq = 0;
  parentPort.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "step-result") {
      const resolve = __pending.get(msg.stepIndex);
      if (resolve) {
        __pending.delete(msg.stepIndex);
        resolve(msg.envelope);
      }
      return;
    }
    if (msg.type === "abort") {
      controller.abort(String(msg.reason || "aborted"));
      for (const [idx, resolve] of __pending) {
        __pending.delete(idx);
        resolve({ ok: false, error: { code: "aborted", message: String(msg.reason || "aborted") }, durationMs: 0 });
      }
      return;
    }
  });
  const agent = (opts) => new Promise((resolve) => {
    const stepIndex = __stepSeq++;
    __pending.set(stepIndex, resolve);
    // pendingIndexes = 发起时刻仍未决的调用集（含自身）：并发同名互斥（I7）的事实
    // 锚点在脚本侧发起序——宿主投递滞后可能让后发消息在先发步骤落定后才被处理，
    // 宿主侧内存表会被微任务排空绕过；快照随消息走，判据不可绕。
    _safePost({ type: "step-call", stepIndex, opts, phase: __currentPhase, pendingIndexes: [...__pending.keys()] });
  });
  // branch 声明直通（api.md §2 定案）：严格 (label, fn) => fn()——零包裹零上下文零事件；
  // label 静态性/遮蔽/回退语义在静态骨架层裁决，运行时不做任何校验。
  const branch = (label, fn) => fn();
  // return 值 JSON 归一：结构化克隆放行但 JSON.stringify 抛错的值（BigInt / 循环引用）
  // 若直发宿主，会在宿主侧 journal 落盘时炸掉结算（run 永不 settled、终局通知永不发出）。
  // 先探测整体可序列化性——原生可序列化的值原样直通（正常路径零改写，含 Date 的
  // toJSON 语义）；不可序列化再逐层归一：BigInt → "<digits>n"、循环引用 → "[Circular]"、
  // function/symbol → String()，其余节点保持 JSON.stringify 原生语义（抛 getter 异常
  // 则与原生一致向上抛，由 .catch 转 error 消息）。
  const __jsonSafeReturn = (value) => {
    try {
      JSON.stringify(value);
      return value;
    } catch (_) {}
    const seen = new Set();
    const walk = (v) => {
      if (typeof v === "bigint") return String(v) + "n";
      if (typeof v === "function" || typeof v === "symbol") return String(v);
      if (v === null || typeof v !== "object") return v;
      if (seen.has(v)) return "[Circular]";
      seen.add(v);
      try {
        if (Array.isArray(v)) return v.map(walk);
        const out = {};
        for (const k of Object.keys(v)) out[k] = walk(v[k]);
        return out;
      } finally {
        seen.delete(v);
      }
    };
    return walk(value);
  };
  const _AsyncFunction = (async () => {}).constructor;
  const __script = new _AsyncFunction(
    "$ARGS", "$CTX", "agent", "phase", "log", "signal", "require", "branch",
    ${scriptSourceJson}
  );
  __script(frozenArgs, frozenCtx, agent, phase, log, controller.signal, sandboxRequire, branch)
    .then((value) => {
      _safePost({ type: "return", value: __jsonSafeReturn(value) });
    })
    .catch((err) => {
      const code = err && err.code === "sandbox_require_forbidden" ? "sandbox_require_forbidden" : "script_error";
      const text = err && err.stack ? String(err.stack) : String(err && err.message || err);
      _safePost({ type: "error", code, message: text.slice(0, 8000) });
    });
  function workerDataArgs() { return __worker.workerData.args; }
  function workerDataContext() { return __worker.workerData.ctx; }
})();
`;
}
