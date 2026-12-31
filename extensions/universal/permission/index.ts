/**
 * @zhushanwen/pi-permission 合并包根工厂（W7：permission + ask-user）。
 *
 * 子开关（mandatory-extensions.json features，默认开）：
 * - askUser：关闭 = 不调用人机澄清子工厂（不注册 ask_user 工具与 ask-user channel handler）
 * 工具审批本体（tool_call hook + /permission 命令 + 审批 select + footer/statusline）恒在
 * ——permission 包本体即审批上下文，无模型工具可关。
 *
 * 包 = 部署与开关容器 ≠ 限界上下文：工具审批上下文（permission 本体）与人机澄清交互
 * 上下文（ask-user：FormQuestion / FormAnswers，一次性交互）同包内分属两个子上下文。
 * no-ask 策略字段所有权归 Goal（pi-goal），本包只是执行点（pipeline 经 isNoAskActive 读）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isFeatureEnabled } from "@zhushanwen/pi-ext-kit/config";

import askUserExtension from "./src/ask-user/index.ts";
import permissionExtension from "./src/index.ts";

export const PI_PERMISSION_PACKAGE_NAME = "@zhushanwen/pi-permission";

export default function piPermissionExtension(pi: ExtensionAPI): void {
  // 工具审批本体恒注册（tool_call hook + /permission 命令）
  permissionExtension(pi);
  if (isFeatureEnabled(PI_PERMISSION_PACKAGE_NAME, "askUser", true)) {
    askUserExtension(pi);
  }
}
