/**
 * 路由求值跨实现对拍（对照验证，differential testing；provider-aggregation r1-2 修复）：
 * 同一 fixture 矩阵喂 pi 扩展 evaluateRoute（extensions/universal/provider-aggregation，
 * pi 实际路由生效判定）与 UI evaluateRouteAt（@taiji/ui route-preview，选择器「此刻命中」
 * 可视权威），断言两侧同结论——任一侧判定式漂移（缺表语义、specials 覆盖顺序、额度
 * 换算方向等）对拍必红。
 *
 * 形态先例 = 本目录 aggregation-catalog-consistency.test.ts（同 fixture 喂注入器与扩展
 * 注册器的跨包相对路径 import；本文件同款装配，宿主选 runtime = 该先例同域，且 runtime
 * tsconfig 无 rootDir 约束可同时纳入两侧源码）。生产代码边界不破：UI 运行时代码不
 * import 扩展侧（route-preview.ts 头注释契约），本文件是测试域内的对拍装配。
 *
 * 求值输入对齐：两侧共享同一 Date（NOW）——UI 侧坐标经 nowFromClock 派生、日期键经
 * 本文件 localIso 派生，扩展侧直接消费 Date（本地时区语义两侧同轴）；额度快照同一张
 * Map 同时喂扩展 quotaByProviderId 与 UI quotaOf。协调世界时无关：两侧各自用本地取值，
 * 同一进程内一致。
 *
 * **只比条件半边（2026-11-24 dmg-r1-1 显式登记）**：本文件对拍的是扩展 evaluateRoute ⇔ UI
 * evaluateRouteAt，即**条件维度**（时间窗 × 额度 + specials + mode）。pi 实际选择路径
 * decideRoute（extensions/universal/provider-aggregation/src/router.ts）在条件求值之上还叠加
 * observed.burnt 重排与 rotateOldestBurnt 全 burnt 轮换—— burnt 状态持久化于 pi session branch
 * 的 virtual-model-state，renderer 无输入通道可见，UI 侧结构性无法参与对拍。故本文件
 * 「两侧同结论」的结论域仅限条件半边：条件半边无漂移 ⇒ 全绿；它**不断言** burnt 生效期
 * UI 显示与实际路由一致（该口径已按降级方案改为「条件命中」，见
 * docs/design/provider-aggregation-route-matrix.md 总则 3 与 data-source-registry.md
 * #94）。burnt 重排语义由扩展侧 route-matrix.test.ts 锁定。
 */
import { describe, expect, it } from 'vitest'
import type {
  AggregationMember,
  AggregationRoute,
  AggregationSpecialDate,
  AggregationTimeWindowTable,
} from '@taiji/shared'
import { TIME_WINDOW_DAYS, TIME_WINDOW_SLOTS_PER_DAY } from '@taiji/shared'
import { evaluateRouteAt, blankWindowTable, fmtSlot, fmtSlotRange, nowFromClock, DAY_COUNT, SLOT_COUNT } from '../../../../../packages/ui/src/features/settings/provider/route-preview.ts'
import { evaluateRoute, isWithinTimeWindow, type RouteQuotaSnapshot } from '../../../../../extensions/universal/provider-aggregation/src/router.ts'

/** 固定求值墙钟（2026-05-11 周一 10:00 本地时区；槽边界整点，坐标确定）。 */
const NOW = new Date(2026, 4, 11, 10, 0)
const NOW_COORD = nowFromClock(NOW)

/** 本地日期 `YYYY-MM-DD`（与扩展 formatLocalDate / UI todayLocalIso 同语义的测试侧镜像）。 */
function localIso(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${mm}-${dd}`
}

const TODAY = localIso(NOW)

function memberOf(overrides: Partial<AggregationMember> & Pick<AggregationMember, 'id'>): AggregationMember {
  return { providerId: 'prov-a', modelId: 'm-a', type: 'none', ...overrides }
}

function routeOf(members: AggregationMember[], overrides: Partial<AggregationRoute> = {}): AggregationRoute {
  return {
    id: 'route-x',
    name: 'Route X',
    modelId: 'route-x',
    enabled: true,
    mode: 'advanced',
    specials: [],
    members,
    ...overrides,
  }
}

/** 周表：仅目标格（NOW 所在 dow/slot）涂 value，其余全 false。 */
function tableAtNow(value: boolean): AggregationTimeWindowTable {
  const table = blankWindowTable()
  table[NOW_COORD.dow]![NOW_COORD.slot] = value
  return table
}

/** include 型特殊日期：from/to 按 HH:mm（offsetSlots = 0 覆盖目标格，> 0 不覆盖）。 */
function includeSpecial(offsetSlots: number): AggregationSpecialDate {
  return {
    id: `sp-include-${offsetSlots}`,
    date: TODAY,
    mode: 'include',
    from: fmtSlot(NOW_COORD.slot + offsetSlots),
    to: fmtSlot(NOW_COORD.slot + offsetSlots + 1),
  }
}

function excludeSpecial(): AggregationSpecialDate {
  return { id: 'sp-exclude', date: TODAY, mode: 'exclude' }
}

/** 对拍执行：同一 route + 额度快照喂两侧，断言命中端点下标同结论（null = 双侧无命中）。 */
function assertSameHit(route: AggregationRoute, quota?: Map<string, RouteQuotaSnapshot>): number | null {
  const quotaOf = quota ? (pid: string) => quota.get(pid)?.percent : undefined
  const ext = evaluateRoute({ route, now: NOW, quotaByProviderId: quota })
  const ui = evaluateRouteAt(route, NOW_COORD, { quotaOf, nowDate: TODAY })
  const extHit = ext.outcome === 'candidates' ? ext.memberIndexes[0]! : null
  expect(ui.hitIndex).toBe(extHit)
  return extHit
}

describe('跨实现对拍：扩展 evaluateRoute ⇔ UI evaluateRouteAt（同一 fixture 矩阵同结论）', () => {
  const quotaHalfLeft = new Map<string, RouteQuotaSnapshot>([['prov-a', { percent: 20 }]]) // 剩余 80 ≥ 50
  const quotaExhausted = new Map<string, RouteQuotaSnapshot>([['prov-a', { percent: 80 }]]) // 剩余 20 < 50

  // 缺表语义（r1-2 修复的核心分歧点）：扩展侧 fail-open 被 route-matrix.test.ts 锁定，
  // UI 侧修复前对同一输入判不命中——本组用例即两侧结论曾经相反的形态。
  it('window 缺表（字段留驻）→ 两侧同判命中（fail-open：缺失数据不判死）', () => {
    const m = memberOf({ id: 'm1', type: 'window' })
    expect(assertSameHit(routeOf([m]))).toBe(0)
  })

  it('combo 缺表 + 额度满足 → 两侧同判命中（缺表 = 无约束）', () => {
    const m = memberOf({ id: 'm1', type: 'combo', quota: { thresholdPercent: 50 } })
    expect(assertSameHit(routeOf([m]), quotaHalfLeft)).toBe(0)
  })

  it('combo 缺表 + 额度耗尽 → 两侧同判落选（缺表只豁免时间维，不豁免额度维）', () => {
    const m = memberOf({ id: 'm1', type: 'combo', quota: { thresholdPercent: 50 } })
    expect(assertSameHit(routeOf([m]), quotaExhausted)).toBeNull()
  })

  // specials 覆盖顺序（r1-2 修复的第二处分歧：UI 修复前先判缺表，specials 覆盖被短路）。
  it('缺表 + specials exclude 当日 → 两侧同判落选（specials 先于缺表判定）', () => {
    const m = memberOf({ id: 'm1', type: 'window' })
    expect(assertSameHit(routeOf([m], { specials: [excludeSpecial()] }))).toBeNull()
  })

  it('缺表 + specials include 覆盖当前格 → 两侧同判命中', () => {
    const m = memberOf({ id: 'm1', type: 'window' })
    expect(assertSameHit(routeOf([m], { specials: [includeSpecial(0)] }))).toBe(0)
  })

  it('缺表 + specials include 区间外 → 回落周表缺表 fail-open，两侧同判命中', () => {
    const m = memberOf({ id: 'm1', type: 'window' })
    expect(assertSameHit(routeOf([m], { specials: [includeSpecial(2)] }))).toBe(0)
  })

  // 周表在场的常规形态（两侧本来一致的语义，防回归基线）。
  it('window 表目标格为 true → 两侧同判命中；全 false → 两侧同判落选', () => {
    const hit = memberOf({ id: 'm1', type: 'window', window: tableAtNow(true) })
    expect(assertSameHit(routeOf([hit]))).toBe(0)
    const miss = memberOf({ id: 'm1', type: 'window', window: tableAtNow(false) })
    expect(assertSameHit(routeOf([miss]))).toBeNull()
  })

  it('周表命中 + specials exclude 当日 → 两侧同判落选（specials 覆盖周表，D13）', () => {
    const m = memberOf({ id: 'm1', type: 'window', window: tableAtNow(true) })
    expect(assertSameHit(routeOf([m], { specials: [excludeSpecial()] }))).toBeNull()
  })

  it('周表全 false + specials include 覆盖当前格 → 两侧同判命中', () => {
    const m = memberOf({ id: 'm1', type: 'window', window: tableAtNow(false) })
    expect(assertSameHit(routeOf([m], { specials: [includeSpecial(0)] }))).toBe(0)
  })

  // 额度维度（换算方向同型：剩余 = 100 − 已用）。
  it('quota 快照剩余充足 / 数据未知 / 低于阈值 → 两侧同结论', () => {
    const m = memberOf({ id: 'm1', type: 'quota', quota: { thresholdPercent: 50 } })
    expect(assertSameHit(routeOf([m]), quotaHalfLeft)).toBe(0)
    expect(assertSameHit(routeOf([m]), new Map())).toBe(0) // 快照缺 provider 键 = 未知 fail-open
    expect(assertSameHit(routeOf([m]), quotaExhausted)).toBeNull()
  })

  // 组合与排序语义（首命中即停 / 逐端点条件）。
  it('combo 双条件同满足 → 命中；combo 仅时间维满足 → 落选', () => {
    const ok = memberOf({ id: 'm1', type: 'combo', window: tableAtNow(true), quota: { thresholdPercent: 50 } })
    expect(assertSameHit(routeOf([ok]), quotaHalfLeft)).toBe(0)
    const bad = memberOf({ id: 'm1', type: 'combo', window: tableAtNow(true), quota: { thresholdPercent: 50 } })
    expect(assertSameHit(routeOf([bad]), quotaExhausted)).toBeNull()
  })

  it('首位落选次位命中 → 两侧同报命中下标 1；simple 模式恒取首端点', () => {
    const blocked = memberOf({ id: 'm1', type: 'window', window: tableAtNow(false) })
    const free = memberOf({ id: 'm2', type: 'none' })
    expect(assertSameHit(routeOf([blocked, free]))).toBe(1)
    expect(assertSameHit(routeOf([blocked, free], { mode: 'simple' }))).toBe(0)
  })

  it('全端点落选 → 两侧同判无命中（null）', () => {
    const blocked = memberOf({ id: 'm1', type: 'window', window: tableAtNow(false) })
    const exhausted = memberOf({ id: 'm2', type: 'quota', quota: { thresholdPercent: 50 } })
    expect(assertSameHit(routeOf([blocked, exhausted]), quotaExhausted)).toBeNull()
  })
})

// ── 时间窗维度常量对拍（原 route-time-window-dimensions-differential.test.ts 并入）──
/**
 * 坐标契约「7 行（周一..周日）× 48 列（半小时格）」在两侧求值路径独立生效——UI 侧
 * （DAY_COUNT / SLOT_COUNT 为 shared 别名、格宽由 SLOT_COUNT 推导）与 pi 扩展侧
 * （格宽由 TIME_WINDOW_SLOTS_PER_DAY 推导、落格模数由 TIME_WINDOW_DAYS 派生）的
 * slot 分钟数 / 每天格数 / 每周天数必须同值，且同 shared 单源。任一侧维度换算漂移
 * （格宽手抄、取模天数、列坐标错位）对拍必红。探测方式 = 导出纯函数行为探测
 * （不触两侧私有常量）。求值语义半边由上方 fixture 矩阵对拍承载，本段补坐标维度半边。
 */

/** 固定探测墙钟（2026-05-11 周一 / 2026-05-17 周日；边界时刻取格缝两侧）。 */
const MON_1029 = new Date(2026, 4, 11, 10, 29) // 当日 629 分 → 格 20
const MON_1030 = new Date(2026, 4, 11, 10, 30) // 当日 630 分 → 格 21（格缝右侧）
const MON_2359 = new Date(2026, 4, 11, 23, 59) // 当日 1439 分 → 末格
const SUN_1029 = new Date(2026, 4, 17, 10, 29) // 同周周日同一时刻

/** `HH:mm` 解析回当日分钟数（fmtSlot 读数换算的测试侧钟表锚）。 */
function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(':')
  return Number(h) * 60 + Number(m)
}

function windowMemberOf(table: AggregationTimeWindowTable): AggregationMember {
  return { id: 'm1', providerId: 'prov-a', modelId: 'm-a', type: 'window', window: table }
}

/** 单成员定形 route（维度探测专用，与上方矩阵构造器分名）。 */
function windowRouteOf(member: AggregationMember): AggregationRoute {
  return {
    id: 'route-x',
    name: 'Route X',
    modelId: 'route-x',
    enabled: true,
    mode: 'advanced',
    specials: [],
    members: [member],
  }
}

/**
 * 扩展侧落格探测：表内唯一 true 格（day, slot）是否覆盖给定墙钟。表由 UI 侧
 * blankWindowTable 按 shared 坐标契约构造（7 行 × SLOT_COUNT 列）——扩展落格公式
 * 必须在同一坐标系上命中同格，维度不一致即交叉断言红灯。
 */
function extCovers(day: number, slot: number, now: Date): boolean {
  const table = blankWindowTable()
  table[day]![slot] = true
  return isWithinTimeWindow(windowRouteOf(windowMemberOf(table)), windowMemberOf(table), now)
}

describe('时间窗维度常量跨实现对拍（UI ⇔ 扩展 ⇔ shared 单源三方同值）', () => {
  it('slot 分钟数：UI 格宽读数 30 ⇔ 扩展 629/630 分边界落相邻格', () => {
    // UI：格 1 起点 − 格 0 起点 = 格宽（fmtSlot 读数推导），且同 shared 单源推导值。
    const uiSlotWidthMinutes = minutesOf(fmtSlot(1)) - minutesOf(fmtSlot(0))
    expect(uiSlotWidthMinutes).toBe(30)
    expect(uiSlotWidthMinutes).toBe((24 * 60) / TIME_WINDOW_SLOTS_PER_DAY)
    // 扩展：629 分落格 20、630 分落格 21（边界 630 = 21 × 30）——格宽同为 30。
    expect(extCovers(0, 20, MON_1029)).toBe(true)
    expect(extCovers(0, 21, MON_1029)).toBe(false)
    expect(extCovers(0, 20, MON_1030)).toBe(false)
    expect(extCovers(0, 21, MON_1030)).toBe(true)
  })

  it('每天格数：UI SLOT_COUNT=48 且末格封口 24:00 ⇔ 扩展 1439 分落末格 47', () => {
    // UI：SLOT_COUNT 是 shared TIME_WINDOW_SLOTS_PER_DAY 别名；末格区间封口 '24:00'
    // → SLOT_COUNT × 格宽 = 一天分钟数（格数覆盖全天）。
    expect(SLOT_COUNT).toBe(TIME_WINDOW_SLOTS_PER_DAY)
    expect(minutesOf(fmtSlot(SLOT_COUNT - 1))).toBe((SLOT_COUNT - 1) * 30)
    expect(fmtSlotRange(SLOT_COUNT - 1)).toBe('23:30–24:00')
    // 扩展：当日 1439 分落末格 SLOT_COUNT−1、不落前一格——列坐标同 shared。
    expect(extCovers(0, SLOT_COUNT - 1, MON_2359)).toBe(true)
    expect(extCovers(0, SLOT_COUNT - 2, MON_2359)).toBe(false)
  })

  it('每周天数：UI DAY_COUNT=7 ⇔ 扩展周一落行 0、周日落行 6（ISO 序）', () => {
    expect(DAY_COUNT).toBe(TIME_WINDOW_DAYS)
    // 扩展：同一列坐标下周一格与周日格按各自墙钟命中、交叉不命中——行数与 ISO 行序同 shared。
    expect(extCovers(0, 20, MON_1029)).toBe(true)
    expect(extCovers(6, 20, SUN_1029)).toBe(true)
    expect(extCovers(6, 20, MON_1029)).toBe(false)
    expect(extCovers(0, 20, SUN_1029)).toBe(false)
  })
})
