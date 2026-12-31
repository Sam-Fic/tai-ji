/**
 * workflow worker 沙箱源码生成器（B3 G3-3）。
 *
 * 形态：inline eval 源码字符串（`new Worker(source, { eval: true, workerData })`，
 * 不落独立 worker 文件、不加 tsup entry / exports、不使用 import.meta.url）。
 * scriptSource 以 JSON 字符串字面量内联进源码（首帧冻结源码是唯一执行依据）；args /
 * ctx 只走 workerData 结构化通道，不内联。
 *
 * 形参表单源：脚本体经 `new AsyncFunction(...WORKFLOW_FACADE_NAMES, body)` 构造，
 * 列表直接 import 自 ./facade-names.ts（facade 允许名单唯一权威模块；拆出 static-check
 * 是为了让启动期消费不静态连带 acorn，见该文件头注）。下方
 * FACADE_VALUE_EXPRESSIONS 以 WORKFLOW_FACADE_NAMES 的联合类型为键——名单增删会在
 * tsc 层强制同步改这里，运行时再由生成的 worker 代码对 __facadeValues 逐名核对（缺一
 * 发 error 帧 facade_unavailable 且不执行脚本）。
 *
 * 语义契约：
 * - agent(opts) / effect(name, input) 返回 Promise<StepOutcomeEnvelope>（不抛失败）：
 *   worker 发 call 帧等 host 的 call-result 信封原样返回，脚本自行检查 ok / error。
 * - phase(name) 发 phase 帧并记录当前标签，后续 call 帧带 phase 字段。
 * - log(...args) 发 log 帧（console 风格空格拼接、安全序列化：循环引用标注 "[Circular]"
 *   而非丢内容、不截断）；托管 console 的四个方法同样转发到 log 帧（level 区分）。
 * - signal 是 AbortController 的 signal；收到 abort 帧后 signal.aborted=true，在途 call
 *   以 { ok:false, error:{ code:"aborted", message: reason } } 结算，abort 后新调用
 *   立即以同款信封本地结算（不再发 call 帧）。
 * - 读通道：注入只读冻结 facade fs（白名单成员构造——写 / 执行成员根本不在对象上，访问
 *   即 undefined / TypeError）、os（只读信息方法 + EOL）、path（冻结纯函数模块）。
 * - 隔离：worker 顶层先捕获 node 模块，再把 globalThis.require 覆写为抛错函数
 *   （code = sandbox_require_forbidden），并删除 / 置空 globalThis.process（Node 20+
 *   worker 内 process 为可配置访问器，已实机验证可删；删除失败时退回置 undefined，仍
 *   失败则仅剩静态检查 process_access 兜底——边界记录于本注释与测试）。脚本体跑在
 *   AsyncFunction 独立作用域，只可见形参名与 globalThis，不见 worker 顶层局部变量。
 * - $ARGS / $CTX 在 worker 侧重新深度冻结（structured clone 不保留 frozen 位）；
 *   边界：Map / Set / Date 的冻结对象仍可经自身方法改内部语义（Object.freeze 不拦截），
 *   TypedArray / ArrayBuffer 不可 freeze 跳过，属值类型边界。
 * - 返回 / 异常：脚本 return → return 帧（structured clone 失败 → error 帧
 *   value_not_clonable，不做 JSON 有损改写）；脚本 throw → error 帧 script_threw（
 *   sandbox_require_forbidden 保码），message 取 err.message 原样不截断。脚本终局后
 *   worker 解除 message 监听并 unref parentPort，线程自行以 0 码退出（宿主仍会收到
 *   exit 事实，B4 忽略已结算后的 exit）；语法错误 / 异步未捕获异常让线程以 error +
 *   exit 1 退出（host 记入 onExit.error）。
 */

import { WORKFLOW_FACADE_NAMES } from "./facade-names.ts";
import type { WorkerScriptContext } from "./worker-protocol.ts";

/** 生成 worker 源码所需的载荷（scriptSource 内联；args/ctx 走 workerData）。 */
export type WorkerPayload = {
  scriptSource: string;
  args: Record<string, unknown>;
  ctx: WorkerScriptContext;
};

/** fs facade 同步 / 回调读成员白名单（写与执行成员刻意缺席：访问即 undefined）。 */
const FS_READONLY_MEMBERS = [
  "readFileSync",
  "readdirSync",
  "statSync",
  "lstatSync",
  "existsSync",
  "accessSync",
  "realpathSync",
  "readlinkSync",
  "createReadStream",
  "readFile",
  "readdir",
  "stat",
  "lstat",
  "access",
  "realpath",
  "readlink",
] as const;

/** fs.promises 只读子集（同样只有读成员）。 */
const FS_PROMISES_READONLY_MEMBERS = [
  "readFile",
  "readdir",
  "stat",
  "lstat",
  "access",
  "realpath",
  "readlink",
] as const;

/** os 只读信息方法（EOL 是属性，单独挂到 facade）。 */
const OS_READONLY_MEMBERS = [
  "homedir",
  "tmpdir",
  "platform",
  "arch",
  "type",
  "release",
  "version",
  "machine",
  "hostname",
  "endianness",
  "cpus",
  "totalmem",
  "freemem",
] as const;

/**
 * 形参名 → worker 内 facade 取值表达式的对账表（键类型即 WORKFLOW_FACADE_NAMES 联合，
 * 名单改动不登记取值会让 tsc 报错；生成器按此序拼出 __facadeValues 字面量）。
 */
const FACADE_VALUE_EXPRESSIONS: Record<(typeof WORKFLOW_FACADE_NAMES)[number], string> = {
  $ARGS: "__frozenArgs",
  $CTX: "__frozenCtx",
  agent: "agent",
  effect: "effect",
  phase: "phase",
  log: "log",
  signal: "__controller.signal",
  fs: "__fsFacade",
  os: "__osFacade",
  path: "__pathFacade",
};

/** 生成 inline eval worker 源码字符串（唯一拼接点，零 IO）。 */
export function buildWorkerScript(payload: WorkerPayload): string {
  const facadeNamesJson = JSON.stringify([...WORKFLOW_FACADE_NAMES]);
  const facadeEntries = WORKFLOW_FACADE_NAMES.map(
    (name) => `    ${JSON.stringify(name)}: ${FACADE_VALUE_EXPRESSIONS[name]}`,
  ).join(",\n");
  const scriptSourceJson = JSON.stringify(payload.scriptSource);
  const fsMembersJson = JSON.stringify([...FS_READONLY_MEMBERS]);
  const fsPromisesMembersJson = JSON.stringify([...FS_PROMISES_READONLY_MEMBERS]);
  const osMembersJson = JSON.stringify([...OS_READONLY_MEMBERS]);

  return `(() => {
  const __workerThreads = require("node:worker_threads");
  const __nodeFs = require("node:fs");
  const __nodeOs = require("node:os");
  const __nodePath = require("node:path");
  const __parentPort = __workerThreads.parentPort;
  if (__parentPort === null) return;
  const __workerData = __workerThreads.workerData === undefined ? {} : __workerThreads.workerData;
  const __AsyncFunction = (async () => {}).constructor;
  const __FACADE_NAMES = ${facadeNamesJson};
  const __scriptSource = ${scriptSourceJson};

  const __errorMessage = (err) => {
    if (err !== null && typeof err === "object" && typeof err.message === "string") return err.message;
    return String(err);
  };
  const __postSafe = (frame) => {
    try {
      __parentPort.postMessage(frame);
      return true;
    } catch (_) {
      return false;
    }
  };
  const __postError = (code, message) => {
    try {
      __parentPort.postMessage({ type: "error", code: code, message: message });
    } catch (_) {}
  };
  const __finish = () => {
    try { __parentPort.removeAllListeners("message"); } catch (_) {}
    try { __parentPort.unref(); } catch (_) {}
  };

  const __deepFreeze = (value, seen) => {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return value;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
    if (seen.has(value)) return value;
    seen.add(value);
    if (value instanceof Map) {
      for (const entry of value) {
        __deepFreeze(entry[0], seen);
        __deepFreeze(entry[1], seen);
      }
    } else if (value instanceof Set) {
      for (const entry of value) __deepFreeze(entry, seen);
    } else {
      for (const key of Object.keys(value)) __deepFreeze(value[key], seen);
    }
    return Object.freeze(value);
  };
  const __frozenArgs = __deepFreeze(__workerData.args === undefined ? {} : __workerData.args, new Set());
  const __frozenCtx = __deepFreeze(__workerData.ctx === undefined ? {} : __workerData.ctx, new Set());

  const __fsFacade = {};
  for (const name of ${fsMembersJson}) {
    __fsFacade[name] = (...args) => __nodeFs[name](...args);
  }
  const __fsPromisesFacade = {};
  for (const name of ${fsPromisesMembersJson}) {
    __fsPromisesFacade[name] = (...args) => __nodeFs.promises[name](...args);
  }
  Object.freeze(__fsPromisesFacade);
  __fsFacade.promises = __fsPromisesFacade;
  Object.freeze(__fsFacade);

  const __osFacade = {};
  for (const name of ${osMembersJson}) {
    __osFacade[name] = (...args) => __nodeOs[name](...args);
  }
  __osFacade.EOL = __nodeOs.EOL;
  Object.freeze(__osFacade);

  const __pathFacade = Object.freeze(Object.assign({}, __nodePath, {
    posix: Object.freeze(Object.assign({}, __nodePath.posix)),
    win32: Object.freeze(Object.assign({}, __nodePath.win32)),
  }));

  const __forbiddenRequire = (id) => {
    const err = new Error("sandbox_require_forbidden: workflow scripts cannot require modules: " + String(id));
    err.code = "sandbox_require_forbidden";
    throw err;
  };
  try {
    Object.defineProperty(globalThis, "require", { value: __forbiddenRequire, writable: false, configurable: false });
  } catch (_) {
    try { globalThis.require = __forbiddenRequire; } catch (_) {}
  }
  try { delete globalThis.process; } catch (_) {}
  if (typeof globalThis.process !== "undefined") {
    try { globalThis.process = undefined; } catch (_) {}
  }

  const __renderValue = (value, seen) => {
    if (value === null) return "null";
    const valueType = typeof value;
    if (valueType === "string") return JSON.stringify(value);
    if (valueType === "bigint") return String(value) + "n";
    if (valueType === "undefined" || valueType === "function" || valueType === "symbol") return String(value);
    if (valueType === "number" || valueType === "boolean") return String(value);
    if (value instanceof Date) return String(value);
    if (value instanceof RegExp) return String(value);
    if (seen.has(value)) return JSON.stringify("[Circular]");
    seen.add(value);
    try {
      if (value instanceof Error) return typeof value.stack === "string" ? value.stack : value.name + ": " + value.message;
      if (value instanceof Map) {
        const parts = [];
        for (const entry of value) parts.push(__renderValue(entry[0], seen) + " => " + __renderValue(entry[1], seen));
        return "Map { " + parts.join(", ") + " }";
      }
      if (value instanceof Set) {
        const parts = [];
        for (const entry of value) parts.push(__renderValue(entry, seen));
        return "Set { " + parts.join(", ") + " }";
      }
      if (Array.isArray(value)) {
        const parts = [];
        for (const item of value) parts.push(__renderValue(item, seen));
        return "[" + parts.join(",") + "]";
      }
      const parts = [];
      for (const key of Object.keys(value)) {
        let rendered;
        try { rendered = __renderValue(value[key], seen); } catch (err) { rendered = JSON.stringify("[Throws: " + __errorMessage(err) + "]"); }
        parts.push(JSON.stringify(key) + ":" + rendered);
      }
      return "{" + parts.join(",") + "}";
    } finally {
      seen.delete(value);
    }
  };
  const __safeString = (value) => {
    if (typeof value === "string") return value;
    try {
      const json = JSON.stringify(value);
      if (typeof json === "string") return json;
    } catch (_) {}
    return __renderValue(value, new Set());
  };
  const __postLog = (level, args) => {
    const parts = [];
    for (const arg of args) parts.push(__safeString(arg));
    __postSafe({ type: "log", level: level === "warn" || level === "error" ? level : "log", message: parts.join(" ") });
  };
  const log = (...args) => { __postLog("log", args); };
  const __consoleTarget = globalThis.console;
  if (__consoleTarget !== undefined && __consoleTarget !== null) {
    __consoleTarget.log = (...args) => { __postLog("log", args); };
    __consoleTarget.info = (...args) => { __postLog("log", args); };
    __consoleTarget.warn = (...args) => { __postLog("warn", args); };
    __consoleTarget.error = (...args) => { __postLog("error", args); };
  }

  let __currentPhase;
  const phase = (name) => {
    const text = String(name);
    __currentPhase = text;
    __postSafe({ type: "phase", name: text });
  };

  const __controller = new AbortController();
  let __abortReason;
  const __pending = new Map();
  let __nextCallId = 1;
  const __abortedEnvelope = (reason) => ({ ok: false, error: { code: "aborted", message: String(reason) } });
  const __call = (kind, request) => new Promise((resolve) => {
    if (__controller.signal.aborted) {
      resolve(__abortedEnvelope(__abortReason === undefined ? "aborted" : __abortReason));
      return;
    }
    const callId = __nextCallId++;
    const frame = { type: "call", callId: callId, kind: kind };
    if (kind === "agent") frame.opts = request.opts;
    else { frame.name = request.name; frame.input = request.input; }
    if (__currentPhase !== undefined) frame.phase = __currentPhase;
    __pending.set(callId, resolve);
    try {
      __parentPort.postMessage(frame);
    } catch (err) {
      __pending.delete(callId);
      resolve({ ok: false, error: { code: "value_not_clonable", message: __errorMessage(err) } });
    }
  });
  const agent = (opts) => __call("agent", { opts: opts });
  const effect = (name, input) => __call("effect", { name: String(name), input: input });

  __parentPort.on("message", (message) => {
    if (message === null || typeof message !== "object") return;
    if (message.type === "call-result") {
      const resolve = __pending.get(message.callId);
      if (resolve === undefined) return;
      __pending.delete(message.callId);
      resolve(message.envelope);
      return;
    }
    if (message.type === "abort") {
      const reason = typeof message.reason === "string" ? message.reason : String(message.reason);
      __abortReason = reason;
      if (!__controller.signal.aborted) __controller.abort(reason);
      const entries = Array.from(__pending.entries());
      __pending.clear();
      for (const entry of entries) entry[1](__abortedEnvelope(reason));
    }
  });

  const __facadeValues = {
${facadeEntries}
  };
  for (const name of __FACADE_NAMES) {
    if (!Object.prototype.hasOwnProperty.call(__facadeValues, name)) {
      __postError("facade_unavailable", "worker facade is not wired for script parameter: " + String(name));
      __finish();
      return;
    }
  }
  const __argumentValues = [];
  for (const name of __FACADE_NAMES) __argumentValues.push(__facadeValues[name]);

  const __body = '"use strict";\\n' + __scriptSource;
  const __script = new __AsyncFunction(...__FACADE_NAMES, __body);
  Promise.resolve()
    .then(() => __script(...__argumentValues))
    .then((value) => {
      try {
        __parentPort.postMessage({ type: "return", value: value });
        __finish();
      } catch (err) {
        __postError("value_not_clonable", __errorMessage(err));
        __finish();
      }
    })
    .catch((err) => {
      const code = err !== null && typeof err === "object" && err.code === "sandbox_require_forbidden"
        ? "sandbox_require_forbidden"
        : "script_threw";
      __postError(code, __errorMessage(err));
      __finish();
    });
})();
`;
}
