/**
 * @zhushanwen/pi-base-tools 合并包根工厂（W7：base-tool-enhance + structured-output）。
 *
 * 子开关（mandatory-extensions.json features，默认开）：
 * - bashEnhance：关闭 = 不调用 bash 增强子工厂（不做 bash override、不注册 bash_output /
 *   bash_kill、不挂 tool-error 审计与后台任务维护链）——只想要 structured_output 的使用方
 *   不被强迫覆盖 bash
 * - structuredOutputDaily：关闭 = 日常模式（无 PI_WORKFLOW_SCHEMA）不注册 structured_output
 *   工具；workflow 门禁变体（PI_WORKFLOW_SCHEMA 在场）恒开——它是 workflow 正确性门禁
 *   （交付校验 + turn_end steer 双门禁），不随用户偏好关闭
 *
 * 包 = 部署与开关容器 ≠ 限界上下文：bash 增强（bg 任务域 + 工具报错审计）与结构化输出
 * （daily 自报形态 + workflow 门禁变体）同包内分属两个能力面；structured-output 交付门禁
 * 直接 import 包内 enhance/background/task-store 单例表（不经跨包槽；槽键
 * BACKGROUND_TASK_QUERY_SLOT_KEY 仅剩 enhance 装配侧写侧（setActiveBackgroundTaskQuery），
 * 包内读方已直 import task-store；退役条件 = 连续一个 minor 无包外读方后删除写侧与
 * extension-protocol/background-task-query-slot.ts）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isFeatureEnabled } from "@zhushanwen/pi-ext-kit/config";

import enhanceExtension from "./src/enhance/index.ts";
import structuredOutputExtension from "./src/structured-output/index.ts";
import { ENV_SCHEMA } from "./src/structured-output/tool-definition.ts";

export const PI_BASE_TOOLS_PACKAGE_NAME = "@zhushanwen/pi-base-tools";

export default function piBaseToolsExtension(pi: ExtensionAPI): void {
  if (isFeatureEnabled(PI_BASE_TOOLS_PACKAGE_NAME, "bashEnhance", true)) {
    enhanceExtension(pi);
  }
  // workflow 门禁变体（PI_WORKFLOW_SCHEMA 在场）= 正确性门禁，恒开；日常变体由开关控制
  const workflowGate = Boolean(process.env[ENV_SCHEMA]);
  if (workflowGate || isFeatureEnabled(PI_BASE_TOOLS_PACKAGE_NAME, "structuredOutputDaily", true)) {
    structuredOutputExtension(pi);
  }
}
