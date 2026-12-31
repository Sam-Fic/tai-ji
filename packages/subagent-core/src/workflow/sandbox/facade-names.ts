/**
 * 沙箱 facade 允许名单（脚本顶层可见的宿主注入标识符唯一权威清单）。
 *
 * 独立成模块（而非留在 static-check.ts）的原因：static-check 的 acorn 解析依赖
 * （227KB）只在真正执行静态检查时才需要，checkScriptStatic 经函数内动态 import
 * 懒加载；而 WORKFLOW_FACADE_NAMES 被 worker 形参表构建、barrel 导出等启动期
 * 路径消费——留在同一文件会让这些启动期消费方静态连带 acorn（esbuild bundle
 * 时整文件进图）。拆开后名单消费零连带，acorn 只在检查真正发生时加载。
 *
 * 静态检查不因这些名字报违规；worker 形参表与文档对账以此为锚。
 * 读通道（fs/os/path）是 worker 注入的只读冻结 facade——不存在 Node `require`
 * 与 `process` 通道；读类允许（设计 §6.4），写/执行仍被 effect_required 拦。
 *
 * 对账镜像（刻意字面重复、不 import 本模块）：orchestration/script-syntax.ts 的
 * WORKER_IIFE_HOST_DECLARED_NAMES（仓外语法闸按其文件字面数组形态提取）与
 * scripts/build-project-workflows.mjs 的本地 WORKFLOW_FACADE_NAMES——漂移由
 * orchestration/__tests__/sandbox-host-names.test.ts 等逐项相等断言拦截。
 */
export const WORKFLOW_FACADE_NAMES = [
  "$ARGS",
  "$CTX",
  "agent",
  "effect",
  "phase",
  "log",
  "signal",
  "fs",
  "os",
  "path",
] as const;
