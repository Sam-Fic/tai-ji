/**
 * subagent-workflow Extension — 包入口（pi loader .ts 直载）。
 *
 * 单一装配点 = src/index.ts 组合根（core 宿主端口接线 + 三域工具/命令 +
 * workflow2 域挂点 + 注入器）；本文件只做透传，无分流逻辑。
 */
export { default } from "./src/index.ts";
