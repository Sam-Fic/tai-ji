/**
 * 静态点 ↔ 运行实例的确定性绑定（workflow-redesign branch-host-projection，I10 精确化）。
 *
 * api.md「画布派生契约 B」五步裁决的引擎侧落地（step.started 在引擎主线程同步执行；
 * skeleton.parsed === false 恒返回 undefined）：
 * ① 阶段过滤：候选集 = agentSites.filter(s => s.phase === null || s.phase === input.phase)；
 * ② 模式匹配分档：Tier 1 literal（literalValue 精确相等）> Tier 2 pattern
 *   （segmentsMatch：首段前缀命中 + 尾段后缀命中 + 中段按序非重叠命中）> Tier 3
 *   wildcard（恒命中）；无任何候选命中 → undefined（未归属）。
 * ③ 特异性优先：只保留命中的最高（数值最小）档位；同档位内本段专属（s.phase === phase）
 *   优先于跨段（s.phase === null）；剩余恰 1 候选 → 直接返回。
 * ④ 同形多候选段游标轮转：剩余多候选拥有完全相同 shapeKey = (phase ?? "") + "\0" +
 *   nameExpr 时，按 cursorKey = (phaseOccurrenceIndex ?? -1) + "\0" + (phase ?? "") +
 *   "\0" + nameExpr 维护段游标 k，返回 candidates[k % n].callSiteId 并递增 k；新
 *   phaseOccurrenceIndex 游标自然归零（新轮首调命中主点）。
 * ⑤ 异形多候选拒绑：同档位同 phase 仍存在 ≥2 个不同 shapeKey → 拒绝猜测返回 undefined，
 *   实例进入「未归属实例」显式分组（永不伪造节点）。
 *
 * 绑定完全由三要素确定性推导（不采集栈帧）；callSiteId 写入 step.started 事件后画布按
 * 骨架查表取 loopNest（事件流保持 9 类不变）。
 */

import type { CallSite, CallSiteSkeleton } from "./skeleton-types.ts";

/** 绑定档位（数值越小特异性越高；候选无一命中该档记 NOT_MATCHED）。 */
const TIER_LITERAL = 1;
const TIER_PATTERN = 2;
const TIER_WILDCARD = 3;
const NOT_MATCHED = Number.POSITIVE_INFINITY;

/** 每段绑定游标（跨多次 step.started 保持：段内第 k 个同形实例挂第 k 个候选）。 */
export interface CallSiteBinder { // oe-exempt:20261212:framework:引擎↔宿主绑定端口契约接口（接口先立单实现常态；branch-host-projection 画布侧复用同端口）
	/** 返回绑定的 callSiteId；无法唯一消歧返回 undefined（实例归未归属分组）。 */
	bind(input: { phase?: string; phaseOccurrenceIndex?: number; stepName: string }): number | undefined;
}

/** 从骨架创建绑定器（骨架 parsed:false 时恒返回 undefined——未归属分组）。 */
export function createCallSiteBinder(skeleton: CallSiteSkeleton | undefined): CallSiteBinder {
  const agentSites = skeleton?.parsed === true ? skeleton.callSites.filter((s) => s.kind === "agent") : [];
  // cursorKey → 已消费游标（同形多候选的段内轮转；新 phaseOccurrenceIndex 键自然归零）。
  const shapeCursors = new Map<string, number>();
  return {
    bind({ phase, phaseOccurrenceIndex, stepName }): number | undefined {
      if (agentSites.length === 0) return undefined;
      // ① 阶段过滤（静态 null 也入候选——跨阶段转发点）。
      const candidates = agentSites.filter((site) => site.phase === null || site.phase === phase);
      // ② 模式分档匹配。
      const tiered = candidates.map((site) => ({ site, tier: matchTier(site, stepName) })).filter((entry) => entry.tier !== NOT_MATCHED);
      if (tiered.length === 0) return undefined;
      // ③ 特异性优先（最高档），同档本段专属优先。
      const bestTier = Math.min(...tiered.map((entry) => entry.tier));
      const sameTier = tiered.filter((entry) => entry.tier === bestTier).map((entry) => entry.site);
      const ownPhase = phase === undefined ? [] : sameTier.filter((site) => site.phase === phase);
      const pool = ownPhase.length > 0 ? ownPhase : sameTier;
      if (pool.length === 1) return (pool[0] as CallSite).callSiteId;
      // ④/⑤ 同形轮转 vs 异形拒绑（shapeKey = phase + nameExpr；候选池已保源码序）。
      const shapeKeys = new Set(pool.map((site) => shapeKeyOf(site)));
      if (shapeKeys.size !== 1) return undefined;
      const cursorKey = `${phaseOccurrenceIndex ?? -1}\u0000${shapeKeys.values().next().value as string}`;
      const k = shapeCursors.get(cursorKey) ?? 0;
      const target = (pool[k % pool.length] as CallSite).callSiteId;
      shapeCursors.set(cursorKey, k + 1);
      return target;
    },
  };
}

/** 同形键（phase + nameExpr 原文）：轮转分组判据（api.md §4.B 步骤④）。 */
function shapeKeyOf(site: CallSite): string {
  return `${site.phase ?? ""}\u0000${site.nameExpr}`;
}

/** 名字实参命中档位：literal 精确 > pattern 结构 > wildcard 恒命中；不命中 NOT_MATCHED。 */
function matchTier(site: CallSite, stepName: string): number {
  if (site.matchKind === "literal") return site.literalValue === stepName ? TIER_LITERAL : NOT_MATCHED;
  if (site.matchKind === "pattern") {
    return site.patternSegments !== undefined && segmentsMatch(site.patternSegments, stepName) ? TIER_PATTERN : NOT_MATCHED;
  }
  // wildcard（含无名字实参形态 nameExpr === ""）：不透明通配恒命中。
  return TIER_WILDCARD;
}

/**
 * 模式段匹配（api.md §4.B 步骤②）：首段前缀命中 + 尾段后缀命中 + 中段按序非重叠命中。
 * 空洞隐含在相邻段之间；段数组长度 1（无洞）按全等判定。
 */
function segmentsMatch(segments: readonly string[], value: string): boolean {
  if (segments.length === 1) return (segments[0] as string) === value;
  const first = segments[0] as string;
  const last = segments[segments.length - 1] as string;
  if (!value.startsWith(first)) return false;
  if (!value.endsWith(last)) return false;
  if (value.length < first.length + last.length) return false;
  let rest = value.slice(first.length, value.length - last.length);
  for (const middle of segments.slice(1, -1)) {
    const idx = rest.indexOf(middle);
    if (idx < 0) return false;
    rest = rest.slice(idx + middle.length);
  }
  return true;
}
