// callsite-bind 单测（I10 五步确定性绑定——branch-host-projection B16 的常驻回归钩）。
//
// fixture 策略：真实交付产物优先——
// - review-fix-loop.js / batch.js（仓内 packages/subagent-core/workflows/）：宿主已复现的
//   三个 UNBOUND 失效锚（Aggregate/aggregate、Fix/commit-env-fix-b1-r1、
//   Fix/commit-content-fix-b1-r1-a1）必须保持转绿（+ 拼接链此前被当通配致多候选无法消歧）；
// - .agents/workflows/{dev-merge-gates,pr-lifecycle,merge}.js（workspace 根共享实体，
//   worktree 经 .agents symlink 访问）：24 原生派发点绑定对账
//   （run/agent-writepoint-reconciliation-r3.md：dev 9 / pr 10 / merge 5）。
//   CI 无 .agents 的 job 上整组跳过（B16 探针是验收唯一仲裁，见 acceptance.md）。
// 定向行为（五步逐条）用内嵌片段覆盖：阶段过滤 / 分档 / 本段优先 / 段游标轮转与
// occurrence 归零 / 异形拒绑。
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { createCallSiteBinder } from '../domain/callsite-bind.ts'
import { parseCallSiteSkeleton } from '../domain/skeleton.ts'
import type { CallSite, CallSiteSkeleton } from '../domain/skeleton-types.ts'

/** 真实交付产物（仓内）。 */
const RFL_PATH = fileURLToPath(new URL('../../../workflows/review-fix-loop.js', import.meta.url))
const BATCH_PATH = fileURLToPath(new URL('../../../workflows/batch.js', import.meta.url))
/** workspace 共享实体（worktree/.agents symlink → workspace 根 .agents；CI 无则跳过）。 */
const WF_DIR = fileURLToPath(new URL('../../../../../.agents/workflows/', import.meta.url))
const AGENTS_MATERIALIZED = existsSync(WF_DIR + 'dev-merge-gates.js')
const AGENTS_SKIP_REASON = AGENTS_MATERIALIZED ? '' : '｜skip：.agents 未物化（CI 无 skills snapshot 的 job；B16 探针为验收仲裁）'

/** 最小骨架工厂：agent 调用点清单 → CallSiteSkeleton 形（parsed:true；形态字段缺省按解析器同规则推导）。 */
function skeletonOf(callsites: Array<Partial<CallSite>>): CallSiteSkeleton {
	return {
		parsed: true,
		branchRegions: [],
		declaredPhases: [],
		phases: [],
		callSites: callsites.map((cs, i) => deriveShape({ callSiteId: i + 1, kind: 'agent', line: i + 1, column: 1, nameExpr: '', callerPhases: [], phase: null, loopNest: 0, dynamicName: false, ...cs } as CallSite)),
	}
}

/** 与 skeleton.ts 解析规则同形的缺省推导（测试夹具只写 nameExpr/dynamicName 时的形态补齐）。 */
function deriveShape(site: CallSite): CallSite {
	if (site.matchKind !== undefined) return site;
	if (site.dynamicName === false) {
		return { ...site, matchKind: 'literal', literalValue: unquote(site.nameExpr) };
	}
	if (site.nameExpr.includes('${')) {
		const inner = site.nameExpr.replace(/^`(.*)`$/s, '$1');
		return { ...site, matchKind: 'pattern', patternSegments: inner.split(/\$\{[^}]*\}/) };
	}
	return { ...site, matchKind: 'wildcard' };
}

function unquote(raw: string): string {
	if (raw.length >= 2) {
		const q = raw[0]
		if ((q === '"' || q === "'" || q === '`') && raw[raw.length - 1] === q) return raw.slice(1, -1)
	}
	return raw
}

// ── 定向行为（五步逐条） ─────────────────────────────────────────────────────

describe('createCallSiteBinder：I10 五步确定性绑定', () => {
	it('② 模板串 pattern 分档：剥包裹反引号后按段匹配（batch.js ${slug}-task-${index} 回归）', () => {
		const binder = createCallSiteBinder(
			skeletonOf([{ nameExpr: '`' + '${slug}-task-${index}' + '`', dynamicName: true, phase: 'batch' }]),
		)
		expect(binder.bind({ phase: 'batch', stepName: 'b12fan-task-0' })).toBe(1)
		expect(binder.bind({ phase: 'batch', stepName: 'b12fan-task-12' })).toBe(1)
	})

	it('② pattern 中段锚定：中段字面量不出现 → 不匹配 → undefined（不伪造绑定）', () => {
		const binder = createCallSiteBinder(
			skeletonOf([{ nameExpr: '`pre${x}-mid-${y}`', dynamicName: true, phase: 'p' }]),
		)
		expect(binder.bind({ phase: 'p', stepName: 'other-1' })).toBeUndefined()
		expect(binder.bind({ phase: 'p', stepName: 'pre9-mid-3' })).toBe(1)
	})

	it('②③ 分档 + 本段优先：+ 拼接链 pattern 命中压过跨段通配；字面量精确压过 pattern', () => {
		const binder = createCallSiteBinder(
			skeletonOf([
				{ nameExpr: 'forward', dynamicName: true, phase: null, callSiteId: 1 }, // 跨段通配（Tier 3）
				{ nameExpr: '"commit-env-fix-b" + b + "-r" + r', dynamicName: true, phase: 'Fix', callSiteId: 2, matchKind: 'pattern', patternSegments: ['commit-env-fix-b', '-r', ''] }, // 本段 pattern（Tier 2）
				{ nameExpr: '"exact-literal"', dynamicName: false, phase: 'Fix', callSiteId: 3 }, // 本段字面量（Tier 1）
			]),
		)
		expect(binder.bind({ phase: 'Fix', phaseOccurrenceIndex: 0, stepName: 'commit-env-fix-b1-r1' })).toBe(2)
		expect(binder.bind({ phase: 'Fix', phaseOccurrenceIndex: 0, stepName: 'exact-literal' })).toBe(3)
		expect(binder.bind({ phase: 'Fix', phaseOccurrenceIndex: 0, stepName: 'unrelated-name' })).toBe(1)
	})

	it('④ 同形多候选段游标轮转 + occurrence 归零（真实 Aggregate 主调/重试形态）', () => {
		const binder = createCallSiteBinder(
			skeletonOf([
				{ nameExpr: '"aggregate"', dynamicName: false, phase: 'Aggregate', callSiteId: 2, loopNest: 2 },
				{ nameExpr: '"aggregate"', dynamicName: false, phase: 'Aggregate', callSiteId: 3, loopNest: 2 },
			]),
		)
		expect(binder.bind({ phase: 'Aggregate', phaseOccurrenceIndex: 0, stepName: 'aggregate' })).toBe(2)
		expect(binder.bind({ phase: 'Aggregate', phaseOccurrenceIndex: 0, stepName: 'aggregate' })).toBe(3)
		// 新 occurrence 游标自然归零：新轮首调回主点（B16① 第二轮 occurrence 归零）
		expect(binder.bind({ phase: 'Aggregate', phaseOccurrenceIndex: 1, stepName: 'aggregate' })).toBe(2)
		expect(binder.bind({ phase: 'Aggregate', phaseOccurrenceIndex: 1, stepName: 'aggregate' })).toBe(3)
	})

	it('④ 同形轮转确定性：两次完整 bind 序列逐位一致（纯函数无隐藏状态外泄）', () => {
		const make = (): Array<number | undefined> => {
			const binder = createCallSiteBinder(
				skeletonOf([
					{ nameExpr: '"aggregate"', dynamicName: false, phase: 'Aggregate', callSiteId: 2 },
					{ nameExpr: '"aggregate"', dynamicName: false, phase: 'Aggregate', callSiteId: 3 },
				]),
			)
			return [
				binder.bind({ phase: 'Aggregate', phaseOccurrenceIndex: 0, stepName: 'aggregate' }),
				binder.bind({ phase: 'Aggregate', phaseOccurrenceIndex: 0, stepName: 'aggregate' }),
				binder.bind({ phase: 'Aggregate', phaseOccurrenceIndex: 1, stepName: 'aggregate' }),
				binder.bind({ phase: 'Aggregate', phaseOccurrenceIndex: 1, stepName: 'aggregate' }),
			]
		}
		expect(make()).toEqual(make())
		expect(make()).toEqual([2, 3, 2, 3])
	})

	it('⑤ 异形多候选拒绑 → undefined（实例落未归属分组，不猜测）', () => {
		const binder = createCallSiteBinder(
			skeletonOf([
				{ nameExpr: '`t-${i}`', dynamicName: true, phase: 'p', callSiteId: 1 },
				{ nameExpr: '`t-${j}`', dynamicName: true, phase: 'p', callSiteId: 2 },
			]),
		)
		expect(binder.bind({ phase: 'p', phaseOccurrenceIndex: 0, stepName: 't-1' })).toBeUndefined()
	})

	it('⑤ 前缀重叠的异形双 pattern 同样拒绑（api.md 步骤⑤反例形态）', () => {
		const binder = createCallSiteBinder(
			skeletonOf([
				{ nameExpr: '"pre-" + x', dynamicName: true, phase: 'p', callSiteId: 1 },
				{ nameExpr: '"pre-" + y + "-suf"', dynamicName: true, phase: 'p', callSiteId: 2 },
			]),
		)
		expect(binder.bind({ phase: 'p', phaseOccurrenceIndex: 0, stepName: 'pre-1-suf' })).toBeUndefined()
	})

	it('① 阶段过滤：非本段专属点不入候选（静态 null 恒入）；parsed:false 恒 undefined', () => {
		const binder = createCallSiteBinder(
			skeletonOf([
				{ nameExpr: '"only-in-other"', dynamicName: false, phase: 'Other', callSiteId: 1 },
				{ nameExpr: 'c', dynamicName: true, phase: null, callSiteId: 2 },
			]),
		)
		// 跨段通配点对本段任意步名兜底命中（唯一候选 → 直接返回）
		expect(binder.bind({ phase: 'Mine', stepName: 'only-in-other' })).toBe(2)
		// 全部候选都非本段且无一命中 → undefined
		const strict = createCallSiteBinder(
			skeletonOf([{ nameExpr: '"only-in-other"', dynamicName: false, phase: 'Other', callSiteId: 1 }]),
		)
		expect(strict.bind({ phase: 'Mine', stepName: 'only-in-other' })).toBeUndefined()
		expect(createCallSiteBinder(undefined).bind({ stepName: 'x' })).toBeUndefined()
	})

	it('② wildcard（变量名 / 无名字实参）恒命中；同段双异名通配拒绑', () => {
		const binder = createCallSiteBinder(
			skeletonOf([
				{ nameExpr: 'memberName', dynamicName: true, phase: 'p', callSiteId: 1 },
				{ nameExpr: '"fixed"', dynamicName: false, phase: 'p', callSiteId: 2 },
				{ nameExpr: '', dynamicName: true, phase: 'p', callSiteId: 3 },
			]),
		)
		expect(binder.bind({ phase: 'p', stepName: 'fixed' })).toBe(2)
		// 同段两个异名通配（memberName 与无名字实参）同档异形 → 拒绑（实例落未归属）
		expect(binder.bind({ phase: 'p', stepName: 'anything' })).toBeUndefined()
		// 仅单个通配点时恒命中
		const single = createCallSiteBinder(
			skeletonOf([
				{ nameExpr: 'memberName', dynamicName: true, phase: 'p', callSiteId: 1 },
				{ nameExpr: '"fixed"', dynamicName: false, phase: 'p', callSiteId: 2 },
			]),
		)
		expect(single.bind({ phase: 'p', stepName: 'anything' })).toBe(1)
	})
})

// ── 真实产物回归锚 ───────────────────────────────────────────────────────────

describe('createCallSiteBinder：真实 review-fix-loop.js 失效锚与 9/9 轮转', () => {
	const src = readFileSync(RFL_PATH, 'utf8')
	const sk = parseCallSiteSkeleton(src)
	const binder = createCallSiteBinder(sk)

	it('宿主已复现的三个 UNBOUND 失效锚全部转绿', () => {
		const binder = createCallSiteBinder(sk)
		expect(sk.parsed).toBe(true)
		expect(binder.bind({ phase: 'Aggregate', phaseOccurrenceIndex: 0, stepName: 'aggregate' })).toBe(2)
		expect(binder.bind({ phase: 'Fix', phaseOccurrenceIndex: 0, stepName: 'commit-env-fix-b1-r1' })).toBe(4)
		expect(binder.bind({ phase: 'Fix', phaseOccurrenceIndex: 0, stepName: 'commit-content-fix-b1-r1-a1' })).toBe(5)
	})

	it('一轮 9 步序列全绑定（主调/重试段游标、Fix 拼接模式、第二轮 occurrence 归零）', () => {
		const binder = createCallSiteBinder(sk) // 每 it 独立 binder——段游标是 binder 内状态，跨用例共享会串序
		const bind = (phase: string, occurrence: number, name: string): number | undefined =>
			binder.bind({ phase, phaseOccurrenceIndex: occurrence, stepName: name })
		// 轮 1（occurrence 0）：2 reviewers + 1 重试（failFastAgent 通配转发）→ aggregate ×2 →
		// fix 组名（failFastAgent 转发）→ env-fix（+ 拼接 pattern）→ content-fix ×2（attempt 递增）
		const round1 = [
			bind('Review', 0, 'fl-haw'),
			bind('Review', 0, 'fl-ds'),
			bind('Review', 0, 'fl-haw-retry'),
			bind('Aggregate', 0, 'aggregate'),
			bind('Aggregate', 0, 'aggregate'),
			bind('Fix', 0, 'fix-1'),
			bind('Fix', 0, 'commit-env-fix-b1-r1'),
			bind('Fix', 0, 'commit-content-fix-b1-r1-a1'),
			bind('Fix', 0, 'commit-content-fix-b1-r1-a2'),
		]
		expect(round1).toEqual([1, 1, 1, 2, 3, 1, 4, 5, 5])
		// 轮 2（occurrence 1）：aggregate 段游标归零回主点
		expect(bind('Review', 1, 'fl-haw')).toBe(1)
		expect(bind('Aggregate', 1, 'aggregate')).toBe(2)
		expect(bind('Aggregate', 1, 'aggregate')).toBe(3)
	})

	it('骨架静态事实：callerPhases=[Review,Fix]、aggregate ×2 同形、Fix 两个 + 拼接 pattern', () => {
		const helperSite = sk.callSites.find((s) => s.helperOf === 'failFastAgent')
		expect(helperSite?.callerPhases).toEqual(['Review', 'Fix'])
		expect(helperSite?.phase).toBeNull()
		const aggregates = sk.callSites.filter((s) => s.matchKind === 'literal' && s.literalValue === 'aggregate')
		expect(aggregates.map((s) => s.callSiteId)).toEqual([2, 3])
		const envFix = sk.callSites.find((s) => (s.patternSegments ?? []).includes('commit-env-fix-b'))
		expect(envFix?.matchKind).toBe('pattern')
		const contentFix = sk.callSites.find((s) => (s.patternSegments ?? []).includes('commit-content-fix-b'))
		expect(contentFix?.matchKind).toBe('pattern')
	})

	it('batch.js：模板串单点绑定三个扇出实例（同 callSiteId 扇出组）', () => {
		const batchSk = parseCallSiteSkeleton(readFileSync(BATCH_PATH, 'utf8'))
		const batchBinder = createCallSiteBinder(batchSk)
		expect(batchSk.callSites).toHaveLength(1)
		for (const i of [0, 1, 2]) {
			expect(batchBinder.bind({ phase: 'batch', phaseOccurrenceIndex: 0, stepName: `b12fan-task-${i}` })).toBe(1)
		}
	})
})

describe.skipIf(!AGENTS_MATERIALIZED)(`createCallSiteBinder：原生技能流 24 写点对账（r3 清单）${AGENTS_SKIP_REASON}`, () => {
	it('dev-merge-gates 9 点：pattern/literal 形态与 callerPhases 列归集', () => {
		const sk = parseCallSiteSkeleton(readFileSync(WF_DIR + 'dev-merge-gates.js', 'utf8'))
		expect(sk.callSites).toHaveLength(9)
		const binder = createCallSiteBinder(sk)
		const gates = sk.phases.find((p) => p.startsWith('gates'))
		expect(gates).toBeDefined()
		// gates 列静态点开跑前非空：直接段点 + 转发链（askCommitter/askRepairFixer）callerPhases 可达
		const gatesReachable = sk.callSites.filter((s) => s.phase === gates || s.callerPhases.includes(gates as string))
		expect(gatesReachable.length).toBeGreaterThanOrEqual(4)
		// committer / repair 两个转发点经链闭包可达 gates
		const committer = sk.callSites.find((s) => s.helperOf === 'askCommitter')
		expect(committer?.callerPhases).toContain(gates as string)
		// 9/9 逐步绑定（每点以其 pattern/literal 形态生成真实步名）
		const stepNameOf = (s: CallSite): string => {
			if (s.matchKind === 'literal') return s.literalValue as string
			if (s.matchKind === 'pattern' && s.patternSegments !== undefined) {
				return s.patternSegments.reduce((acc, seg, i) => (i === 0 ? seg : `${acc}1${seg}`), '')
			}
			return 'opaque-forwarded-name'
		}
		const bound = sk.callSites.map((s) => binder.bind({ phase: s.phase ?? 'Review', phaseOccurrenceIndex: 0, stepName: stepNameOf(s) }))
		expect(bound).toEqual(sk.callSites.map((s) => s.callSiteId))
	})

	it('pr-lifecycle 10 点：repairAgent 同形段游标（L1609/L1617 双 .ask 展开）', () => {
		const sk = parseCallSiteSkeleton(readFileSync(WF_DIR + 'pr-lifecycle.js', 'utf8'))
		expect(sk.callSites).toHaveLength(10)
		const binder = createCallSiteBinder(sk)
		const crPhase = sk.phases.find((p) => p.startsWith('分组并行修复'))
		expect(crPhase).toBeDefined()
		const contentFixes = sk.callSites.filter((s) => (s.patternSegments ?? []).includes('commit-content-fix-r'))
		expect(contentFixes).toHaveLength(2)
		// 同形双点按段游标轮转：两次同名提交补修各挂一点，新 occurrence 归零
		expect(binder.bind({ phase: crPhase, phaseOccurrenceIndex: 0, stepName: 'commit-content-fix-r1-a1' })).toBe(contentFixes[0]?.callSiteId)
		expect(binder.bind({ phase: crPhase, phaseOccurrenceIndex: 0, stepName: 'commit-content-fix-r1-a2' })).toBe(contentFixes[1]?.callSiteId)
		expect(binder.bind({ phase: crPhase, phaseOccurrenceIndex: 1, stepName: 'commit-content-fix-r2-a1' })).toBe(contentFixes[0]?.callSiteId)
		// runCrFixOnce 五点零 phase 泄漏（各归 helper 内显式 phase），转发可达「条件评审修复循环」
		const crLoop = sk.phases.find((p) => p.startsWith('条件评审修复循环'))
		const crFixSites = sk.callSites.filter((s) => s.helperOf === 'runCrFixOnce')
		expect(crFixSites).toHaveLength(6)
		for (const site of crFixSites) expect(site.callerPhases).toContain(crLoop as string)
	})

	it('merge 5 点：rescueOnce 互斥三分支独立绑定 + 兄弟函数同名句柄不合并', () => {
		const sk = parseCallSiteSkeleton(readFileSync(WF_DIR + 'merge.js', 'utf8'))
		expect(sk.callSites).toHaveLength(5)
		const binder = createCallSiteBinder(sk)
		const rescue = sk.callSites.filter((s) => s.helperOf === 'rescueOnce')
		expect(rescue).toHaveLength(3)
		// 三个互斥分支形态互异（premerge/version/bump 段首不同）→ 同段同名各绑各点
		expect(binder.bind({ phase: '本地验证', phaseOccurrenceIndex: 0, stepName: 'rescue-premerge-r1' })).toBe(rescue[0]?.callSiteId)
		expect(binder.bind({ phase: '本地验证', phaseOccurrenceIndex: 0, stepName: 'rescue-version-r1' })).toBe(rescue[1]?.callSiteId)
		expect(binder.bind({ phase: '本地验证', phaseOccurrenceIndex: 0, stepName: 'rescue-bump-r1' })).toBe(rescue[2]?.callSiteId)
		expect(binder.bind({ phase: 'commit 整理判定', phaseOccurrenceIndex: 0, stepName: 'squash-plan' })).toBe(4)
		expect(binder.bind({ phase: 'Release Notes 撰写', phaseOccurrenceIndex: 0, stepName: 'notes-draft' })).toBe(5)
	})
})
