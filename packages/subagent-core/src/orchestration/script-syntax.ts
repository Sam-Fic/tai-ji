/**
 * Workflow 产物语法闸保留名清单（仓外构建器单点消费）。
 *
 * 消费点：`.agents/workflows/scripts/build-workflows.mjs` 的 checkPiArtifactSyntax 以
 * 本文件为锚，提取 WORKER_IIFE_HOST_DECLARED_NAMES 拼「宿主预声明假段」对每份 pi 产物
 * 跑 `new Function`——产物顶层重声明任一名字在构建期红（SyntaxError 语义与真机沙箱
 * 一致），不再等运行期异步语法错。
 *
 * 单源锚：名单唯一权威 = `../workflow2/sandbox/worker-script-builder.ts` 的
 * WORKER_SANDBOX_HOST_NAMES（沙箱 AsyncFunction 8 形参，含 branch 声明直通原语）。本清单
 * 是其对账镜像（字面同序重复；不直接 re-export 是因为仓外语法闸按本文件的字面数组形态
 * 提取），两处漂移由 `../workflow2/__tests__/sandbox-host-names.test.ts` 的逐项相等
 * 断言拦截——builder 宿主段增删形参时本清单必须同改。
 */
export const WORKER_IIFE_HOST_DECLARED_NAMES = [
  "$ARGS",
  "$CTX",
  "agent",
  "phase",
  "log",
  "signal",
  "require",
  "branch",
] as const;
