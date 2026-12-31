import { WORKER_FRAME_HELPERS_SOURCE } from "../dag/dispatch-frames.ts";

// 历史注记：本模块曾承载 worker 侧因果 store（ALS __causal* 状态）并把 causedByCallIds
// 附到 call 帧写进 step.started.causedBy。DAG 布局改用 dispatchChain 静态挂接后该字段
// 无消费方，写侧已退役：新 run 的 call 帧不带 causedByCallIds，step.started 不写
// causedBy（并发分支夹 macrotask 的单槽假因果边缺陷随之消除，登记见
// docs/todo/causedby-parallel-branch-approximation.md）。存量 run 日志中的 causedBy
// 仍由 domain/apply.ts、persistence/run-log-store.ts、application/run-view.ts 只读
// 解析与校验（旧日志重放兼容）。
export function buildDispatchFramePrelude(scriptLineCount: number): string {
  return `  // ── dispatchChain 帧捕获（脚本坐标 = 静态蓝图挂接唯一事实源；判定与归一规则见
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
