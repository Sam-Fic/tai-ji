import { WORKER_FRAME_HELPERS_SOURCE } from "../dag/dispatch-frames.ts";

// 单槽共享 store 语义边界：worker 内所有并发分支共享同一可变 { cause }，顺序链 /
// 纯 Promise.all 扇出 / resume 正确；并发分支在 await 后夹 macrotask 边界（如
// fs.promises）时兄弟 settle 可串写 store，C 帧 causedByCallIds 可能误指兄弟调用
//（假因果边）。结构性无解于现帧契约，已知局限登记：docs/todo/causedby-parallel-branch-approximation.md。
// DAG 布局已不消费 causedBy（改用 dispatchChain 静态挂接），该字段仅存留兼容旧日志。
export type CausalStore = {
  cause: number;
};

export function readCausalCallIds(store: CausalStore | undefined): number[] {
  // callId 从 1 起分配，0 仅作为 worker 根上下文的「尚无上游」哨兵。
  if (store === undefined || !Number.isInteger(store.cause) || store.cause <= 0) return [];
  return [store.cause];
}

export function buildCausalPrelude(scriptLineCount: number): string {
  return `  const { AsyncLocalStorage: __AsyncLocalStorage } = require("node:async_hooks");
  const __causalAls = new __AsyncLocalStorage();
  const __causalReadCallIds = (store) => {
    if (store === undefined || !Number.isInteger(store.cause) || store.cause <= 0) return [];
    return [store.cause];
  };
  const __causalBeginCall = () => {
    let store = __causalAls.getStore();
    if (store === undefined) {
      store = { cause: 0 };
      __causalAls.enterWith(store);
    }
    return { store, causedByCallIds: __causalReadCallIds(store) };
  };
  const __causalSettleCall = (store, callId) => {
    store.cause = callId;
  };
  // ── dispatchChain 帧捕获（脚本坐标 = 静态蓝图挂接唯一事实源；判定与归一规则见
  // dag/dispatch-frames.ts——注入串 WORKER_FRAME_HELPERS_SOURCE 原文拼接，宿主侧经
  // compileFrameHelpers 求值同一份源，禁止在此手抄第二份；不用 toString 注入是因
  // tsx/esbuild keepNames 会把 __name 助手带进转换后源码炸 eval 上下文——真机实证）。
  // 行偏移与列公式由启动探针实测（V8/JSC 两宿主体帧形态与列公式不同——Bun 体帧
  // fileName=file:///blob: 且帧列报 callee 结束位；不硬编码，探针失败不兜底：帧坐标
  // 是事实字段，取不到就如实缺席（step 不带 dispatchChain，渲染层走 legacy 名称匹配）。 ──
  Error.stackTraceLimit = 64;
  const __captureRawSites = () => {
    const err = new Error();
    const original = Error.prepareStackTrace;
    Error.prepareStackTrace = (_e, sites) => sites;
    try { return Array.isArray(err.stack) ? err.stack : []; } finally { Error.prepareStackTrace = original; }
  };
${WORKER_FRAME_HELPERS_SOURCE}
  const __scriptFrameOffset = probeScriptFrameOffset((argName, body) => new Function(argName, body), __captureRawSites);
  const __scriptLineCount = ${scriptLineCount};
  const __captureDispatchChain = () => {
    if (__scriptFrameOffset === undefined) return undefined;
    return selectScriptDispatchFrames(__captureRawSites(), __scriptFrameOffset.lineOffset, __scriptFrameOffset.columnFormula, __scriptLineCount);
  };
`;
}
