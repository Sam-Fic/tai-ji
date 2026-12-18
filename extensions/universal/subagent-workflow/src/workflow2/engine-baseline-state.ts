/**
 * per-session lastEngine 基线存取（engine-awareness D1b）。
 *
 * 基线是纯 UI 瞬态（per-turn 引擎 diff 基准，无持久化义务），原本随旧
 * WorkflowDomainState.sessionState 条目承载；旧域退役后抽到本模块，由
 * session-lifecycle 的装配结果（SessionLifecycleResult.lastEngine）在
 * session_start 播种，engine-awareness 注入器读写。
 *
 * 为什么住模块级 Map：基线在 reload 后会由新世代的 session_start 从全局 config
 * 重新播种（setupSessionLifecycle 的 reloadGlobalConfig 构造性同源），模块重求值
 * 归零与 reload 语义一致，无需 globalThis 槽（与 tray 推送器等有在途状态的对象不同）。
 *
 * 登记：docs/architecture/data-source-registry.md #128（2026-12-18 dev-merge
 * branch-review dmg-r1-4 补登——本 Map 的权威源/写点/清理语义以该条目为准）。
 */

const lastEngineBySid = new Map<string, string>();

/** 读 per-session 基线（undefined = 未基线化 → 首 turn 静默基线化）。 */
export function getLastEngineBaseline(sessionId: string): string | undefined {
	return lastEngineBySid.get(sessionId);
}

/** 写 per-session 基线（仅合法引擎 id；undefined 不入库）。 */
export function setLastEngineBaseline(sessionId: string, engine: string): void {
	lastEngineBySid.set(sessionId, engine);
}

/** session 终结清理（非 reload 的 session_shutdown；reload 由新 session_start 覆盖）。 */
export function deleteLastEngineBaseline(sessionId: string): void {
	lastEngineBySid.delete(sessionId);
}
