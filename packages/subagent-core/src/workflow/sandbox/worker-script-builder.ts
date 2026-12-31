

import { buildCausalPrelude } from "./causal-context.ts";
import { WORKFLOW_FACADE_NAMES } from "./static-check.ts";
import type { WorkerScriptContext } from "./worker-protocol.ts";


export type WorkerPayload = {
  scriptSource: string;
  args: Record<string, unknown>;
  ctx: WorkerScriptContext;
};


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


const FS_PROMISES_READONLY_MEMBERS = [
  "readFile",
  "readdir",
  "stat",
  "lstat",
  "access",
  "realpath",
  "readlink",
] as const;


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


/** 脚本文本行数（按 "\n" 计——与 V8 对脚本体行的计数同口径；dispatchChain 上界判定用）。 */
export function countScriptLines(scriptSource: string): number {
  return scriptSource.split("\n").length;
}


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
${buildCausalPrelude(countScriptLines(payload.scriptSource))}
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
  const __call = (kind, request, dispatchChain) => new Promise((resolve) => {
    if (__controller.signal.aborted) {
      resolve(__abortedEnvelope(__abortReason === undefined ? "aborted" : __abortReason));
      return;
    }
    const callId = __nextCallId++;
    const causal = __causalBeginCall();
    const frame = { type: "call", callId: callId, kind: kind, causedByCallIds: causal.causedByCallIds };
    if (dispatchChain !== undefined) frame.dispatchChain = dispatchChain;
    if (kind === "agent") frame.opts = request.opts;
    else { frame.name = request.name; frame.input = request.input; }
    if (__currentPhase !== undefined) frame.phase = __currentPhase;
    __pending.set(callId, { resolve: resolve, store: causal.store });
    try {
      __parentPort.postMessage(frame);
    } catch (err) {
      __pending.delete(callId);
      resolve({ ok: false, error: { code: "value_not_clonable", message: __errorMessage(err) } });
    }
  });
  const __settleCall = (callId, envelope) => {
    const entry = __pending.get(callId);
    if (entry === undefined) return;
    __pending.delete(callId);
    // 只在派发成功（ok 信封）时推进 cause：失败回包不覆写上游事实——失败步不是任何
    // 后继的因，后继读到的最近真实上游应保持为失败点之前的 step。
    if (envelope !== null && typeof envelope === "object" && envelope.ok === true) __causalSettleCall(entry.store, callId);
    entry.resolve(envelope);
  };
  // 派发点栈帧在 facade 入口捕获（同步、abort 检查之前——捕获纯读栈零副作用）；
  // 链 = 全部脚本体帧（内→外，首元素 = 派发调用点），与静态解析器节点坐标同基。
  const agent = (opts) => { const __chain = __captureDispatchChain(); return __call("agent", { opts: opts }, __chain); };
  const effect = (name, input) => { const __chain = __captureDispatchChain(); return __call("effect", { name: String(name), input: input }, __chain); };

  __parentPort.on("message", (message) => {
    if (message === null || typeof message !== "object") return;
    if (message.type === "call-result") {
      __settleCall(message.callId, message.envelope);
      return;
    }
    if (message.type === "abort") {
      const reason = typeof message.reason === "string" ? message.reason : String(message.reason);
      __abortReason = reason;
      if (!__controller.signal.aborted) __controller.abort(reason);
      const callIds = Array.from(__pending.keys());
      for (const callId of callIds) __settleCall(callId, __abortedEnvelope(reason));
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
  // await 挂起时会固定 ALS 上下文，结算时改同一 store 引用才能让后续 await 链读到最新前驱。
  Promise.resolve()
    .then(() => __causalAls.run({ cause: 0 }, () => __script(...__argumentValues)))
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
