/**
 * @zhushanwen/pi-provider 合并包根工厂（W6：provider-aggregation + provider-live-sync +
 * network-proxy + retry-rules）。
 *
 * 子开关（mandatory-extensions.json features，默认全开）：
 * - routes：关闭 = 不调用模型路由子工厂（无虚拟模型注册、无路由求值与 session_start 对账，
 *   quotaWatch 随之不可用——quota-watch 属 routes 子系统）
 * - quotaWatch：关闭 = 路由照常，但不建守望服务、不注册 /quota-wait 命令与 quota_wait_arm
 *   工具、不注入守望提醒与对账钩子
 * - networkProxy：关闭 = 不调用网络代理子工厂（不包装 globalThis.fetch、不挂 turn 钩子）
 * - retryRules：关闭 = 不调用重试规则子工厂（不挂 message_end 改写 handler）
 * 快照刷新与 `__taiji_refresh_models__`（provider-live-sync：session_start 零网络刷新 +
 * provider 实例桥 + 按需刷新命令）恒开不可关——它们是模型可见性的基础事实链，没有
 * 独立用户面可关（关闭无配置可表达）。
 *
 * 包 = 部署与开关容器 ≠ 限界上下文：路由（AggregationRoute）+ 额度守望（QuotaWatch）
 * 是业务补充图的两个上下文；live-sync / network-proxy / retry-rules 是纯基础设施机制，
 * 不硬造业务状态机。quota-watch 独立在 src/quota-watch/（自带状态机，对 aggregation 侧
 * 零反向依赖——只依赖包内纯评估模块 router.ts）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isFeatureEnabled } from "@zhushanwen/pi-ext-kit/config";

import aggregationExtension from "./src/aggregation/index.ts";
import liveSyncExtension from "./src/live-sync/index.ts";
import networkProxyExtension from "./src/network-proxy/index.ts";
import retryRulesExtension from "./src/retry-rules/index.ts";

export const PI_PROVIDER_PACKAGE_NAME = "@zhushanwen/pi-provider";

export default function piProviderExtension(pi: ExtensionAPI): void {
  // 快照刷新 / 实例桥 / __taiji_refresh_models__ 恒开（无子开关）
  liveSyncExtension(pi);
  if (isFeatureEnabled(PI_PROVIDER_PACKAGE_NAME, "routes", true)) {
    aggregationExtension(pi, { quotaWatch: isFeatureEnabled(PI_PROVIDER_PACKAGE_NAME, "quotaWatch", true) });
  }
  if (isFeatureEnabled(PI_PROVIDER_PACKAGE_NAME, "networkProxy", true)) {
    networkProxyExtension(pi);
  }
  if (isFeatureEnabled(PI_PROVIDER_PACKAGE_NAME, "retryRules", true)) {
    retryRulesExtension(pi);
  }
}
