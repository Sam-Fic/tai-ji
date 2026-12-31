/**
 * Workflow 产物语法闸保留名清单（仓外构建器单点消费）。
 *
 * 消费点：`.agents/workflows/scripts/build-workflows.mjs` 的 checkPiArtifactSyntax 以
 * 本文件为锚，提取 WORKER_IIFE_HOST_DECLARED_NAMES 拼「宿主预声明假段」对每份 pi 产物
 * 跑 `new Function`——产物顶层重声明任一名字在构建期红（SyntaxError 语义与真机沙箱
 * 一致），不再等运行期异步语法错。
 *
 * 单源锚：名单唯一权威 = `../workflow/sandbox/facade-names.ts` 的 WORKFLOW_FACADE_NAMES
 * （脚本顶层可见的宿主注入标识符：$ARGS/$CTX/agent/effect/phase/log/signal/fs/os/path；
 * 名单从 static-check.ts 拆出独立模块，见该文件头注）。
 * 本清单是其对账镜像（字面同序重复；不直接 re-export 是因为仓外语法闸按本文件的字面
 * 数组形态提取），两处漂移由 `../orchestration/__tests__/sandbox-host-names.test.ts`
 * 的逐项相等断言拦截——facade 名单增删形参时本清单必须同改。
 */
export const WORKER_IIFE_HOST_DECLARED_NAMES = [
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
