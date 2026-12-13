/**
 * 静态点 ↔ 运行实例的确定性绑定（workflow-redesign trunk，I10）。
 *
 * api.md「画布派生契约 B」绑定顺序的引擎侧落地：step.started 到达时主线程按
 * 「候选集（agent 类）→ phase 过滤（静态 null 也入候选）→ 名字匹配（字面量精确 /
 * 模板串结构匹配 / 变量通配）→ 段内序对齐（该段已绑定实例数 ↔ 候选源码序）」绑定
 * callSiteId；无法唯一消歧 → 不写 callSiteId（实例归入「未归属」，永不伪造节点）。
 *
 * 栈帧交叉校验为可选项（Bun 下帧缺失不作判据），trunk 实装不采集栈帧——绑定
 * 完全由三要素确定性推导；callSiteId 写入 step.started 事件后画布按骨架查表取 loopNest
 * （事件流保持 9 类不变）。
 */

import type { CallSite, CallSiteSkeleton } from "./skeleton-types.ts";

/** 每段绑定游标（跨多次 step.started 保持：段内第 k 个实例挂第 k 个候选）。 */
export interface CallSiteBinder { // oe-exempt:20261212:framework:引擎↔宿主绑定端口契约接口（接口先立单实现常态；branch-host-projection 画布侧复用同端口）
	/** 返回绑定的 callSiteId；无法唯一消歧返回 undefined。 */
	bind(input: { phase?: string; stepName: string }): number | undefined;
}

/** 从骨架创建绑定器（骨架 parsed:false 时恒返回 undefined——未归属分组）。 */
export function createCallSiteBinder(skeleton: CallSiteSkeleton | undefined): CallSiteBinder {
	const agentSites = skeleton?.parsed === true ? skeleton.callSites.filter((s) => s.kind === "agent") : [];
	// 段键 → 已绑定实例数（与候选源码序一一对应的推进游标）。
	const boundCounts = new Map<string, number>();
	return {
		bind({ phase, stepName }): number | undefined {
			if (agentSites.length === 0) return undefined;
			const phaseKey = phase ?? "";
			const candidates = agentSites.filter((site) => site.phase === null || site.phase === phase);
			const nameMatches = candidates.filter((site) => nameExprProduces(site, stepName));
			if (nameMatches.length === 0) return undefined;
			if (nameMatches.length === 1) {
				const site = nameMatches[0];
				if (site.loopNest > 0 || site.phase === null) {
					// 多阶段 / 循环内调用点：按段游标轮转（第 k 次回到第 k 个候选）。
					const sameShape = candidates.filter((c) => sameShapeKey(c) === sameShapeKey(site));
					const k = boundCounts.get(phaseKey) ?? 0;
					const target = sameShape.length > 0 ? sameShape[k % sameShape.length] : site;
					boundCounts.set(phaseKey, k + 1);
					return target.callSiteId;
				}
				return site.callSiteId;
			}
			// 多候选消歧：优先字面量精确相等；仍多候选 → 未归属。
			const exact = nameMatches.filter((site) => site.dynamicName === false && literalValueOf(site) === stepName);
			if (exact.length === 1) return exact[0].callSiteId;
			return undefined;
		},
	};
}

/** 同形键（phase+loopNest+nameExpr）：段游标轮转的分组判据。 */
function sameShapeKey(site: CallSite): string {
	return `${site.phase ?? ""}\u0000${site.loopNest}\u0000${site.nameExpr}`;
}

/** 字面量候选的值（dynamicName: false 时 nameExpr 即 raw 切片，去引号取值）。 */
function literalValueOf(site: CallSite): string {
	const raw = site.nameExpr;
	if (raw.length >= 2) {
		const quote = raw[0];
		if ((quote === '"' || quote === "'" || quote === "`") && raw[raw.length - 1] === quote) {
			return raw.slice(1, -1);
		}
	}
	return raw;
}

/**
 * 名字匹配（api.md 规则 3）：运行时 step.name 必须可由候选 nameExpr 产生——
 * 字面量精确相等；模板串按结构匹配（`b${i}-r${r}` 匹配 `b1-r2`）；变量名通配。
 */
function nameExprProduces(site: CallSite, stepName: string): boolean {
	if (site.nameExpr === "") return true; // 无名字实参形态：通配。
	if (site.dynamicName && !site.nameExpr.includes("${")) return true; // 变量名：通配。
	if (!site.dynamicName) return literalValueOf(site) === stepName;
	// 模板串结构匹配：把 `${...}` 段替换为通配符做全串匹配。
	return templatePatternMatches(site.nameExpr, stepName);
}

/** 模板串结构匹配：`prefix${x}mid${y}suffix` → 逐段前缀锚定匹配。 */
function templatePatternMatches(pattern: string, value: string): boolean {
	// nameExpr 保留原始切片（含包裹引号）：匹配前先剥对称包裹引号，否则首尾段锚定恒失败。
	if (pattern.length >= 2) {
		const quote = pattern[0];
		if ((quote === '"' || quote === "'" || quote === "`") && pattern[pattern.length - 1] === quote) {
			pattern = pattern.slice(1, -1);
		}
	}
	const segments = pattern.split(/\$\{[^}]*\}/);
	if (segments.length === 1) return segments[0] === value;
	// 首段必须前缀命中；尾段必须后缀命中；中段按序出现在剩余串中。
	if (!value.startsWith(segments[0])) return false;
	let rest = value.slice(segments[0].length);
	const last = segments[segments.length - 1];
	const middles = segments.slice(1, -1);
	if (!value.endsWith(last)) return false;
	const middleTotal = segments.slice(1).join("").length;
	if (rest.length < middleTotal) return false;
	rest = rest.slice(0, rest.length - last.length);
	for (const middle of middles) {
		const idx = rest.indexOf(middle);
		if (idx < 0) return false;
		rest = rest.slice(idx + middle.length);
	}
	return true;
}
