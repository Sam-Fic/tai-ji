/**
 * run-name.ts —— workflow 脚本名归一纯函数（run 名定位判据单源）。
 *
 * overlay 反查（workflow-viz-overlay.ts findRun）消费本归一：nameOrRunId 入参允许
 * 路径（/abs/path/x.js）、带扩展名（x.js）或 bare（x）三形态，workflowName 也经同一
 * 归一后比较；spec.scriptSource 是源码正文，不得传入本函数当路径归一。runId 精确匹配
 * 在前、名字归一匹配在后的次序属入口职责，不在本函数内。
 */
export function normalizeWorkflowScriptName(name: string): string {
  const base = name.replace(/\\/gu, '/').split('/').pop() ?? name
  return base.replace(/\.(js|mjs|cjs|ts)$/u, '')
}
