/**
 * @zhushanwen/pi-host-bridge 合并包根工厂（W4：host-internals + system-prompt +
 * system-prompt-trace + artifact 工具门面）。
 *
 * 子开关（mandatory-extensions.json features，默认全开）：
 * - trace：关闭 = 不调用 system-prompt-trace 子扩展工厂（不写 taiji:system-prompt 留痕）
 * - artifact：关闭 = 不注册 artifact 4 个 deferred 工具
 * host-internals（内部命令 + clientUuid 映射 + marker 上下文过滤）与 system-prompt
 * （系统提示注入）恒注册。
 *
 * 包 = 部署与开关容器 ≠ 限界上下文：产物基础层契约仍在 extension-protocol、写权威在
 * runtime ArtifactRepository，本包 artifact 子目录只是模型工具门面。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isFeatureEnabled } from "@zhushanwen/pi-ext-kit/config";

import artifactExtension from "./src/artifact/index.ts";
import { registerHostBridge } from "./src/bridge/index.ts";
import internalsExtension from "./src/internals/index.ts";
import systemPromptExtension from "./src/system-prompt/index.ts";
import systemPromptTraceExtension from "./src/trace/index.ts";

export const PI_HOST_BRIDGE_PACKAGE_NAME = "@zhushanwen/pi-host-bridge";

export default function piHostBridgeExtension(pi: ExtensionAPI): void {
  internalsExtension(pi);
  registerHostBridge(pi);
  systemPromptExtension(pi);
  if (isFeatureEnabled(PI_HOST_BRIDGE_PACKAGE_NAME, "trace", true)) {
    systemPromptTraceExtension(pi);
  }
  if (isFeatureEnabled(PI_HOST_BRIDGE_PACKAGE_NAME, "artifact", true)) {
    artifactExtension(pi);
  }
}
