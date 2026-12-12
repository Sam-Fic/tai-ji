/**
 * Worker 源码生成器（workflow-redesign trunk，F2 隔离闭包沙箱）。
 *
 * api.md「Worker 沙箱 API」的代码单源。形态经三运行时实机探针验证
 * （run/probe-a22-sandbox.txt：Node 24.11.1 / Bun 1.3.8 / 打包 pi 1.8.0 内嵌 Bun 1.4.4）：
 * - 整体包裹顶层 IIFE（零顶层 const/let/function 声明——杜绝 Node 24 `eval: true`
 *   全局 script goal 宿主变量泄漏）
 * - 7 形参 `AsyncFunction("$ARGS","$CTX","agent","phase","log","signal","require", scriptSource)`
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
	/** 完整单文件脚本源码（首帧快照；resume 只认首帧，绝不读磁盘现行文件）。 */
	scriptSource: string;
	/** 经 @pi-meta parameters 校验后的纯业务只读入参。 */
	args: Record<string, unknown>;
	/** 只读执行上下文 { runId, model?, thinkingLevel?, workspace }。 */
	ctx: Record<string, unknown>;
}

/** 沙箱禁令模块集合（api.md 原词；bun:* 前缀单独判定）。 */
const FORBIDDEN_MODULE_IDS = ["bun", "module", "node:module", "worker_threads", "node:worker_threads"] as const;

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
    // Bun 部分版本 defineProperty 冻结失败：7 形参通道仍恒在（形参 require 遮蔽全局）。
  }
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
    _safePost({ type: "step-call", stepIndex, opts, phase: __currentPhase });
  });
  const _AsyncFunction = (async () => {}).constructor;
  const __script = new _AsyncFunction(
    "$ARGS", "$CTX", "agent", "phase", "log", "signal", "require",
    ${scriptSourceJson}
  );
  __script(workerDataArgs(), workerDataContext(), agent, phase, log, controller.signal, sandboxRequire)
    .then((value) => {
      _safePost({ type: "return", value });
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
