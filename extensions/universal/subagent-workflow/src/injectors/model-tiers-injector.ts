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
import { getLogger } from "@zhushanwen/pi-extension-logger";
import { toErrorMessage } from "@zhushanwen/pi-ext-guards";
import type { ModelTierTableRead } from "@zhushanwen/extension-protocol/model-tiers";
import {
	formatModelTierList,
	getModelConfigService,
	readEffectiveModelTiers,
} from "@zhushanwen/subagent-core";

const logger = getLogger("injector");

/**
 * 被拒字段型 reason 词形（C-P11 结构化摘要的解析对象，与 runtime 侧同词表）：
 * `<字段路径> <JSON 字符串字面量> <静态判据尾串>`。只匹配字符串字面量——被拒值可
 * 携带密钥样串的就是用户手填的字符串字段；非字符串字面量无脱敏面，原文透传。
 */
const REJECTED_FIELD_REASON_RE = /^([\w.[\]]+) ("(?:[^"\\]|\\.)*") (.+)$/;

/** 字面量对应的被拒值长度（字符串字面量解引号后长度；非字符串/解析失败保底字面量长度）。 */
function rejectedValueLen(literal: string): number {
	try {
		const parsed: unknown = JSON.parse(literal);
		if (typeof parsed === "string") return parsed.length;
	} catch {
		// 形态外输入防线（正常仅来自校验器 JSON.stringify 产物，必为合法 JSON）：
		// 摘要降级为字面量长度，不阻断读链。
		return literal.length;
	}
	return literal.length;
}

/**
 * 损坏原因的日志摘要（C-P11 同构出口）：`<字段路径>: rejected (valueLen=<N>) <静态
 * 判据尾串>`——不复述 read.reason 全文。原值位于 reason 开头（`tiers[0].model "<原值>"
 * must …`），整段或前缀截断进扩展日志都等于把被拒内容原样回吐；UI 错误态仍带全文
 * （B18 显式错误态），本摘要只服务日志出口。
 *
 * 同构约定：与 runtime 写服务侧 summarizeReasonForLog（packages/runtime/src/services/
 * model-tiers/model-tiers-store.ts，单源说明见彼）同形态同词表——两侧消费同一校验器
 * reason 词形，helper 不跨包引线（扩展不依赖 runtime 包）本地实现，改形态须两侧同批。
 */
function summarizeReasonForLog(reason: string): string {
	const match = REJECTED_FIELD_REASON_RE.exec(reason);
	if (match === null) return reason;
	const [, fieldPath, literal, causeTail] = match;
	return `${fieldPath}: rejected (valueLen=${rejectedValueLen(literal)}) ${causeTail}`;
}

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
