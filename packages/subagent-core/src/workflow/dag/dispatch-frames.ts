/**
 * dispatchChain 帧捕获 · 单源注入串（worker prelude 直接以文本注入）。
 *
 * 坐标基（真机探针实证：Node 24 worker eval + Bun 1.3 worker eval 双宿主校准）：
 * - 用户脚本体经 `new AsyncFunction(...facadeNames, '"use strict";\\n' + scriptSource)`
 *   构造为独立脚本，帧行 = 脚本行 + 3（Function wrapper 2 行 + "use strict" 1 行，
 *   两宿主一致）；
 * - 体帧 fileName 形态：Node = null；Bun = `file:///blob:<uuid>`（worker eval 自身的
 *   capture/marker 帧是裸 `blob:<uuid>`、node:internal 帧有普通名——谓词可精确区分）；
 * - 帧列公式：仅 V8 = callee 起始 col0 + 1 可用（探针校准点自证）。Bun/JSC 的帧列
 *   结构性不可用（本机 bun 1.3.8 真机实证：同为 AsyncFunction 体帧，列偏移随调用
 *   上下文漂移 +1/+3/+4 非线性，且帧 getFunctionName 返回帧函数自身名而非调用点
 *   callee 名，名长换算不可行）——探针判定不匹配即如实禁用捕获（step 不带
 *   dispatchChain，渲染层走 legacy 名称匹配；宿主形态事实登记
 *   docs/todo/workflow-dispatchchain-bun-column.md）。
 * - 行偏移与列公式都不硬编码：worker 启动探针实测一次（probeScriptFrameOffset），
 *   环境差异自愈；探针失败不兜底——帧坐标是事实字段，取不到就如实缺席（step 不带
 *   dispatchChain，渲染层走 legacy 名称匹配）。
 *
 * 为什么是字符串而不是可 toString 的函数：tsx / esbuild（keepNames）会给函数体注入
 * `__name(...)` 助手，`Function.prototype.toString()` 取到的是转换后源码，worker eval
 * 上下文没有 `__name` 直接 ReferenceError（真机实证命中）。字符串单源 = 任何转换器都
 * 不动它；宿主侧经 compileFrameHelpers() 求值出同一份源的可调用版本（单测直调——
 * 单一事实源保留，禁止手抄第二份）。
 */

/** V8/JSC CallSite 的最小位置访问器（纯数据面——单测可喂伪帧）。 */
export interface WorkerStackFrameSource { // oe-exempt:20261230:framework:workflow-dag dispatchChain 帧捕获最小面（结构面入参，数据形状非抽象接口）
  getFileName(): string | null
  getLineNumber(): number | null
  getColumnNumber(): number | null
  getFunctionName(): string | null
}

/** 帧坐标二元组（脚本相对 1-based 起始列；跨层契约 WorkflowDispatchFrame 的 worker 侧同形）。 */
export type DispatchFrame = { line: number; column: number }

/** 帧列公式（探针实测判定）：唯一可用形态 = V8 callee 起始 + 1；其余宿主禁用捕获。 */
export type FrameColumnFormula = 'callee-start'

/** 注入串内的可调用助手集（compileFrameHelpers 的返回形状）。 */
export interface FrameHelpers { // oe-exempt:20261230:framework:workflow-dag 帧捕获助手集形状（字符串单源的宿主侧类型化出口）
  probeScriptFrameOffset(
    newFunctionLike: (argName: string, body: string) => (marker: () => void) => unknown,
    capture: () => readonly WorkerStackFrameSource[],
  ): { lineOffset: number; columnFormula: FrameColumnFormula } | undefined
  selectScriptDispatchFrames(
    sites: readonly WorkerStackFrameSource[],
    lineOffset: number,
    columnFormula: FrameColumnFormula,
    scriptLineCount: number,
  ): DispatchFrame[] | undefined
}

/**
 * worker prelude 注入串（纯 JS、零 import、零闭包引用——只引用自身参数）。
 * 宿主侧经 compileFrameHelpers() 求值消费；worker 侧原文拼接进 causal prelude。
 */
export const WORKER_FRAME_HELPERS_SOURCE = `
function probeScriptFrameOffset(newFunctionLike, capture) {
  let frame;
  const marker = () => {
    // 探针体帧 = 栈上首个体文件名帧（capture/marker 自身帧是宿主文件或裸 blob:；
    // Function 构造器体帧 = null（Node）或 file:///blob:（Bun）——按谓词查首个，
    // 不硬编码栈深度）。
    frame = capture().find((s) => {
      const f = s.getFileName();
      return f == null || String(f).indexOf("file:///blob:") === 0;
    });
  };
  try {
    newFunctionLike("__probeMark", '"use strict";\\n__probeMark();')(marker);
  } catch {
    return undefined;
  }
  if (frame === undefined) return undefined;
  const fileName = frame.getFileName ? frame.getFileName() : null;
  if (!(fileName == null || String(fileName).indexOf("file:///blob:") === 0)) return undefined;
  const line = frame.getLineNumber ? frame.getLineNumber() : null;
  const column = frame.getColumnNumber ? frame.getColumnNumber() : null;
  if (line === null || column === null) return undefined;
  // 探针体调用在 body 第 2 行（"use strict" 占第 1 行）→ 帧行 = wrapper(2) + 2；
  // 用户脚本偏移 = wrapper + "use strict"(1) = 帧行 − 1（两宿主同公式，校准实证）。
  const lineOffset = line - 1;
  if (!Number.isInteger(lineOffset) || lineOffset < 1) return undefined;
  // 列公式判定：探针调用 __probeMark 在 body 第 2 行 col0=0 → V8 帧 = 起始 + 1 = 1。
  // 其他值（含 Bun/JSC 的名长相关列）= 未知宿主，如实禁用（Bun 列非线性实证见头注释）。
  if (column !== 1) return undefined;
  return { lineOffset, columnFormula: "callee-start" };
}

function selectScriptDispatchFrames(sites, lineOffset, columnFormula, scriptLineCount) {
  const chain = [];
  for (const site of sites) {
    const fileName = site.getFileName ? site.getFileName() : null;
    if (!(fileName == null || String(fileName).indexOf("file:///blob:") === 0)) continue;
    const frameLine = site.getLineNumber ? site.getLineNumber() : null;
    const rawColumn = site.getColumnNumber ? site.getColumnNumber() : null;
    if (frameLine === null || rawColumn === null) continue;
    const line = frameLine - lineOffset;
    if (line < 1 || line > scriptLineCount) continue;
    // 列 = V8 帧原值（callee 起始 col0 + 1，与静态节点同不变量）；非 V8 宿主在探针
    // 层已禁用（columnFormula 只可能是 callee-start）。
    if (!Number.isInteger(rawColumn) || rawColumn < 1) continue;
    chain.push({ line, column: rawColumn });
  }
  if (chain.length === 0) return undefined;
  return chain;
}
`

/** 宿主侧出口：把单源串求值为可调用助手（测试与宿主侧包装消费同一份源）。 */
export function compileFrameHelpers(): FrameHelpers {
  const factory = new Function(`${WORKER_FRAME_HELPERS_SOURCE};return { probeScriptFrameOffset, selectScriptDispatchFrames };`);
  return factory() as FrameHelpers;
}
