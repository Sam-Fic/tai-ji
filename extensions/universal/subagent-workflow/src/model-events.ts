/**
 * model-events — model 域事件 handler（主 agent 模型 / 档位切换的缓存刷新）。
 *
 * 原内联在 workflow-events.ts 装配 seam（跨域 handler 迁出，原样搬移——行为与
 * 日志文案逐字保留）；ModelConfigService 缓存是 model 域状态，与 workflow 域
 * 装配零数据耦合。唯一注册点 = src/index.ts 组合根（旧装配点 setupWorkflowDomain
 * 随旧 workflow 域退役后，此挂点一度零 importer → 死代码，会话中途切模型不再
 * 刷新缓存；组合根接回后不要再挪动到按 session 装配的模块里——事件 handler 必须
 * 在 factory 期一次性注册）。
 *
 * 两个事件同域：model_select 刷新模型缓存，thinking_level_select 刷新档位缓存。
 * 后者是四象限「model 与 thinking 都不显式指定 → 继承主 agent 档位」的刷新源
 * （2026-12 裁决）——不订阅会让派发的子代理沿用上一档位。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getLogger } from "@zhushanwen/pi-extension-logger";
import { getModelConfigService } from "@zhushanwen/subagent-core";

// 模块级 logger（与 index.ts 同 component 名；setPiHandle 注入后自动走 appendEntry）
const logger = getLogger("subagents");

/**
 * 注册 model 域事件：用户切换 model / 档位时刷新 ModelConfigService 缓存。
 */
export function setupModelEvents(pi: ExtensionAPI): void {
  pi.on("model_select", (event) => {
    const service = getModelConfigService();
    if (service && typeof service.setCtxModel === "function") {
      service.setCtxModel(event.model);
    } else {
      // [C2] 不再静默：service 缺席（session_start 装配链失败）时模型切换缓存未
      // 刷新，后续 resolveModel 会用旧模型——warn 留痕接通「现象 → 根因」链路。
      // model_select 是低频用户操作，不会刷屏。
      logger.warn(
        "[subagent-workflow] model_select ignored: model config service not initialized (session_start assembly failed) — model switch will not take effect for new subagents until session reload",
        { model: event.model },
      );
    }
  });

  // 档位切换：继承源刷新。service 缺席与 model_select 同款降级语义（新 subagent
  // 的继承档位停在上一次观测值，不虚构）。
  pi.on("thinking_level_select", (event) => {
    const service = getModelConfigService();
    if (service && typeof service.setCtxThinking === "function") {
      service.setCtxThinking(event.level);
    }
  });
}
