/**
 * Model Tiers Injector（派发模型档位清单，E15）
 *
 * 通过 before_agent_start 每 run 注入 `<available_model_tiers>` 段：列出本会话生效
 * 档位表（id → 模型 + 自带思考档），与 `<available_provider_models>` 同注入点、同
 * 刷新语义——派发工具 `model` 字段接受档位 id，taiji 侧展开为具体模型串（G2：主
 * agent 只传档位名，不必知道 provider 与具体模型）。
 *
 * 每 run 现读生效表（无模块级缓存——与 model-list-injector 同范式；表文件是跨进程
 * 事实源，写方 runtime 原子写，读侧每 run 直读 = 「改动即保存 · 下一条消息生效」，
 * 无 watcher 无定时器，ADR-0122 ⑤）。读结果发布为 run 级快照
 * （ModelConfigService.setRunTierTable）：注入段与派发解析同源（同一份读结果），
 * run 内改表不影响本 run（T4 快照语义）。invalid 快照同样发布——派发解析据此报
 * tier_table_invalid（B9：注入段与解析看到同一份损坏事实，不静默回落另一张表）。
 *
 * 空表/损坏不注入段；任何异常吞掉记日志，不阻断 agent turn（injector 范式契约）。
 * 装配点在 index.ts 主进程装配块（子进程分支早返回，被派发子进程天然不装——B19）。
 */

import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { toErrorMessage } from "@zhushanwen/pi-ext-kit/guards";
import {
	summarizeReasonForLog,
	type ModelTierTableRead,
} from "@zhushanwen/extension-protocol/model-tiers";
import {
	formatModelTierList,
	getModelConfigService,
	readEffectiveModelTiers,
} from "@zhushanwen/subagent-core";

const logger = getLogger("injector");

// 被拒字段型 reason 摘要（C-P11）：词形与 helper 单源在 extension-protocol/model-tiers
//（reason 词形生产者同文件）——runtime 写服务与本注入器共用，不再留镜像副本（dmg-r1-4）。

/**
 * 档位段注入引导文案（宿主注入——core 渲染函数不内嵌平台文案，同 MODEL_LIST_GUIDE
 * 契约；api.md 注入段样例的 guide 节）。本地常量不导出（R1-N10：零外部引用，唯一
 * 消费点是本注入器的 formatModelTierList 调用）。
 */
const MODEL_TIERS_GUIDE =
	"The following model tiers are defined for this session. When delegating through subagent / workflow / managed-session tools, pass the tier id as the `model` value; it expands to the concrete model and thinking level shown. Tier ids are user-defined and may change between turns, so always pass the tier id instead of hardcoding the concrete model. Tier ids take precedence over concrete model ids from `<available_provider_models>` when a matching tier exists for this session.";

/**
 * 注册 before_agent_start handler，注入 `<available_model_tiers>` 段。
 *
 * 每 run 现读生效表（会话覆盖整表取代全局默认表，三态）→ 发布 run 级快照 → 渲染
 * 注入。ok 空表与 invalid 都不注入（invalid 另记 error 日志带 path + reason，快照
 * 已发布供派发侧报 tier_table_invalid）；任何异常吞掉记日志，不阻断 agent turn。
 */
export function setupModelTierListInjector(pi: ExtensionAPI): void {
	pi.on(
		"before_agent_start",
		async (
			event: BeforeAgentStartEvent,
			ctx: ExtensionContext,
		): Promise<BeforeAgentStartEventResult | void> => {
			try {
				const read: ModelTierTableRead = readEffectiveModelTiers(
					ctx.sessionManager.getSessionId(),
					getAgentDir(),
				);
				// 发布 run 级快照（先于注入渲染）：派发解析（resolveTierRef）与注入段
				// 从同一份读结果出发——LLM 看到的表与解析用的表构造性一致（E4）。按事件
				// 会话 id 分键发布（C-P8：进程级单例下同进程切会话，各会话快照互不串扰；
				// initModel 不播种——本发布点是快照唯一写方，C-P2）。
				getModelConfigService()?.setRunTierTable(ctx.sessionManager.getSessionId(), read);
				const tiers = read.status === "ok" ? read.table.tiers : [];
				if (read.status === "invalid") {
					logger.error("[model-tiers-injector] tier table invalid; segment omitted", {
						source: read.source,
						path: read.path,
						reason: summarizeReasonForLog(read.reason),
					});
				}
				if (tiers.length === 0) return;
				const injection = formatModelTierList(tiers, { guide: MODEL_TIERS_GUIDE });
				if (!injection) return;
				return { systemPrompt: event.systemPrompt + injection };
			} catch (err) {
				logger.error("[model-tiers-injector] before_agent_start failed", {
					reason: toErrorMessage(err),
				});
			}
		},
	);
}
