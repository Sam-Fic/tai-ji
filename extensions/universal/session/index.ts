/**
 * @zhushanwen/pi-session 合并包根工厂（W5：session-reader + session-manager + rename-session）。
 *
 * 子开关（mandatory-extensions.json features，默认全开）：
 * - manage：关闭 = 不调用宿主编排子工厂（9 个 managed-session 工具 + watch/notify 编排不注册）
 * - rename：关闭 = 不注册 rename_session 工具与 /auto-rename 命令（手动改名面）
 * - autoTitle：关闭 = 不注册 turn_end / message_end 自动标题 handler（自动命名面）
 * 会话读取（session_read 12 action + /session-pick + # 补全）本地纯读恒开。
 *
 * 包 = 部署与开关容器 ≠ 限界上下文：会话读取/命名上下文（本地读 + 跨 harness 端口）与
 * 宿主编排代理上下文（marker 客户端）仍在同包内分属两个上下文，托管会话状态机权威在
 * runtime 侧（扩展侧不复制）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isFeatureEnabled } from "@zhushanwen/pi-ext-kit/config";

import managerExtension from "./src/manager/index.ts";
import readerExtension from "./src/reader/index.ts";
import renameExtension from "./src/rename/index.ts";

export const PI_SESSION_PACKAGE_NAME = "@zhushanwen/pi-session";

export default function piSessionExtension(pi: ExtensionAPI): void {
  // 会话读取恒开（session_read 跨 harness 端口 + TUI # 引用 / /session-pick）
  readerExtension(pi);
  if (isFeatureEnabled(PI_SESSION_PACKAGE_NAME, "manage", true)) {
    managerExtension(pi);
  }
  const manualRename = isFeatureEnabled(PI_SESSION_PACKAGE_NAME, "rename", true);
  const autoTitle = isFeatureEnabled(PI_SESSION_PACKAGE_NAME, "autoTitle", true);
  if (manualRename || autoTitle) {
    renameExtension(pi, { manual: manualRename, autoTitle });
  }
}
