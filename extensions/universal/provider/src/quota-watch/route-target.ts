/**
 * 守望对象路由两级解析纯函数族（design.md「主候选的定义」第 4 步；B-route）。
 *
 * 零 IO、零时钟（AX3 同族）：路由定义 / 求值墙钟 / 新鲜额度快照 / 模型目录解析全部
 * 由调用方注入，同输入必同输出。第一级与路由求值走同一个 evaluateRoute
 * （router.ts——design.md「主候选的定义」第一级「与 router.ts 是同一个函数」锚）；
 * 第二级不是第二次独立判定，而是「额度条件视为满足」的投影路由再过同一求值函数：
 * quota → none、combo → window 的端点类型降级（design.md「第二个非额度条件（时间窗）
 * 成立」的字面转写），时间窗判断（含 specials 覆盖）由既有纯函数单源承担。
 *
 * simple 模式路由不判条件（router.ts collectMemberBlockReasons 对 simple 短路），
 * evaluateRoute 恒返回全体成员候选——恒在第一级命中，第二级不可达（design.md 定义）。
 */

import type { AggregationMember, AggregationRoute } from '@zhushanwen/extension-protocol/aggregation'

import { evaluateRoute, memberRef, type RouteQuotaSnapshot } from '../aggregation/router.ts'

/** 守望对象路由来源词表（watch.json target.kind 的路由两态）。 */
export type RouteTargetTier = 'route-live' | 'route-primary'

/** 模型目录解析注入面（pi modelRegistry.find 的结构窄面；undefined = 不在目录）。 */
export type ResolveDirectoryModel = (providerId: string, modelId: string) => unknown

/** 两级解析结果：命中（tier + 端点身份）或两级都解析不出。 */
export type RouteWatchEndpointResolution =
	| { ok: true; providerId: string; ref: string; tier: RouteTargetTier }
	| { ok: false }

/** 第一级命中的端点身份（tier 由串联层标注）。 */
interface RouteEndpointHit { // oe-exempt:20261207:framework:解析结果结构窄面，单实现为设计终态
	providerId: string
	ref: string
}

/** 候选序里第一个在模型目录可解析的端点（悬空端点静默落选续试——AX5 既有语义）。 */
function firstResolvable(
	route: AggregationRoute,
	candidateIndexes: readonly number[],
	resolveModel: ResolveDirectoryModel,
): RouteEndpointHit | null {
	for (const memberIndex of candidateIndexes) {
		const member = route.members[memberIndex]
		if (member === undefined) continue
		if (resolveModel(member.providerId, member.modelId) === undefined) continue
		return { providerId: member.providerId, ref: memberRef(member) }
	}
	return null
}

/**
 * 第一级「路由此刻在用的端点」：当前墙钟 + 当前新鲜额度快照跑条件求值，候选序里
 * 第一个可解析端点。simple 模式恒全体候选（不判条件），advanced 按条件硬闸。
 */
export function resolveRouteLiveEndpoint(
	route: AggregationRoute,
	now: Date,
	quotaByProviderId: ReadonlyMap<string, RouteQuotaSnapshot>,
	resolveModel: ResolveDirectoryModel,
): RouteEndpointHit | null {
	const evaluation = evaluateRoute({ route, now, quotaByProviderId })
	if (evaluation.outcome !== 'candidates') return null
	return firstResolvable(route, evaluation.memberIndexes, resolveModel)
}

/** 端点额度条件降级投影（combo → window、quota → none；window/none 原样）。 */
function downgradeQuotaCondition(member: AggregationMember): AggregationMember {
	if (member.type === 'combo') return { ...member, type: 'window' }
	if (member.type === 'quota') return { ...member, type: 'none' }
	return member
}

/**
 * 第二级「全员被硬条件挡下时的主候选」：额度条件视为满足（类型降级投影）再求值一次，
 * 第一个非额度条件（时间窗）成立且可解析的端点。回执口径只声明被选中端点被额度挡下
 * （live 求值事实）——其余端点可能是时间窗挡下或不可解析，不在本函数证明范围内。
 */
export function resolveRoutePrimaryEndpoint(
	route: AggregationRoute,
	now: Date,
	quotaByProviderId: ReadonlyMap<string, RouteQuotaSnapshot>,
	resolveModel: ResolveDirectoryModel,
): RouteEndpointHit | null {
	const quotaFreeRoute: AggregationRoute = {
		...route,
		members: route.members.map(downgradeQuotaCondition),
	}
	const evaluation = evaluateRoute({ route: quotaFreeRoute, now, quotaByProviderId })
	if (evaluation.outcome !== 'candidates') return null
	return firstResolvable(route, evaluation.memberIndexes, resolveModel)
}

/**
 * 两级串联（design.md「主候选的定义」第 4 步顺序：前一级有结果就停）。
 * 两级都解析不出 = ok:false（调用方回执「路由没有可守望端点」，零进程启动）。
 */
export function resolveRouteWatchEndpoint(
	route: AggregationRoute,
	now: Date,
	quotaByProviderId: ReadonlyMap<string, RouteQuotaSnapshot>,
	resolveModel: ResolveDirectoryModel,
): RouteWatchEndpointResolution {
	const live = resolveRouteLiveEndpoint(route, now, quotaByProviderId, resolveModel)
	if (live !== null) return { ok: true, ...live, tier: 'route-live' }
	const primary = resolveRoutePrimaryEndpoint(route, now, quotaByProviderId, resolveModel)
	if (primary !== null) return { ok: true, ...primary, tier: 'route-primary' }
	return { ok: false }
}
