// @vitest-environment node
/**
 * 快速创建路由草稿构建器单测（spec §4.6/§7.2/§8 边界）。
 *
 * 覆盖：levels 全支持档初始化与缺省语义（AC-Q12）、命名三规则与重名序号、
 * id 生成/唯一/截断、端点勾选序、usage 统计口径（仅路由）。
 *
 * 「建简单路由」构建器（buildSimpleQuickRoute）随入口退役删除——单模型形态改走
 * 「加直连」（白名单条目，无 routes 定义），其派生单测在 core route-orchestration
 * （buildDirectCard）与 model-route-page.test.ts（direct-add 指令）承载。
 *
 * 机械合并产物（同目录合并）：源文件 route-editor-ops.test.ts 见文件末尾横幅。
 * 两段同为 provider/ 路由数据层第①档纯函数（零 mount / 零 IO / 零 vi.mock）。
 */
import { describe, it, expect } from 'vitest'
import {
  levelsFromSupported,
  buildAdvancedQuickRoute,
  buildUsageIndex,
  quickPickKey,
  uniqueDisplayName,
  uniqueRouteId,
} from '../provider/route-quick-create'
import { moveCardToSlot } from '../provider/route-editor-ops'

const PICK = { providerId: 'zhipu', modelId: 'glm-4-6', modelDisplayName: 'GLM-4.6' }

describe('levelsFromSupported（AC-Q12：全支持档初始化；缺省 = 档位未知缺省）', () => {
  it('支持档全量映射为声明（value = 档位自身）', () => {
    expect(levelsFromSupported(['off', 'low', 'high'])).toEqual({ off: 'off', low: 'low', high: 'high' })
  })

  it('缺省 / 空数组 → undefined（不伪装全支持）', () => {
    expect(levelsFromSupported(undefined)).toBeUndefined()
    expect(levelsFromSupported([])).toBeUndefined()
  })
})

describe('uniqueDisplayName / uniqueRouteId（§8 边界：重名序号 / id 后缀）', () => {
  it('重名追加 2/3 序号', () => {
    expect(uniqueDisplayName('GLM-4.6', new Set(['GLM-4.6']))).toBe('GLM-4.6 2')
    expect(uniqueDisplayName('GLM-4.6', new Set(['GLM-4.6', 'GLM-4.6 2']))).toBe('GLM-4.6 3')
  })

  it('id kebab 化 + 冲突后缀（超 64 由 generateRouteIdFromName 截断内建）', () => {
    expect(uniqueRouteId('GLM 4.6', new Set())).toBe('glm-46')
    expect(uniqueRouteId('glm-4-6', new Set(['glm-4-6']))).toBe('glm-4-6-2')
    const long = 'a'.repeat(200)
    expect(uniqueRouteId(long, new Set()).length).toBeLessThanOrEqual(64)
    // 修剪 P5 回归：base 截满 64 且冲突时，后缀产物恒 ≤64（保存校验 route_id 不再拒绝）
    const slug = uniqueRouteId(long, new Set())
    const deduped = uniqueRouteId(long, new Set([slug]))
    expect(deduped.length).toBeLessThanOrEqual(64)
    expect(deduped).not.toBe(slug)
  })
})

describe('buildAdvancedQuickRoute（spec §4.6）', () => {
  const providerNameOf = (id: string) => (id === 'zhipu' ? '智谱' : id)

  it('同渠道 → 「渠道名 多模型」；端点按勾选序全无条件 + levels', () => {
    const route = buildAdvancedQuickRoute({
      picks: [
        { providerId: 'zhipu', modelId: 'glm-4-6', modelDisplayName: 'GLM-4.6', supportedLevels: ['low'] },
        { providerId: 'zhipu', modelId: 'glm-4-5-air', modelDisplayName: 'GLM-4.5 Air' },
      ],
      providerNameOf,
      filterKeyword: 'glm',
      takenRouteIds: [],
      takenNames: [],
    })
    expect(route.name).toBe('智谱 多模型')
    expect(route.mode).toBe('advanced')
    expect(route.members.map((m) => m.modelId)).toEqual(['glm-4-6', 'glm-4-5-air'])
    expect(route.members.every((m) => m.type === 'none')).toBe(true)
    expect(route.members[0]!.levels).toEqual({ low: 'low' })
    expect(route.members[1]!.levels).toBeUndefined()
  })

  it('跨渠道有筛选词 → 「筛选词 路由」；跨渠道无词 → 「多模型路由」', () => {
    const picks = [
      { providerId: 'zhipu', modelId: 'glm-4-6', modelDisplayName: 'GLM-4.6' },
      { providerId: 'moonshot', modelId: 'kimi-k2', modelDisplayName: 'Kimi K2' },
    ]
    const withKeyword = buildAdvancedQuickRoute({ picks, providerNameOf, filterKeyword: ' glm ', takenRouteIds: [], takenNames: [] })
    expect(withKeyword.name).toBe('glm 路由')
    const noKeyword = buildAdvancedQuickRoute({ picks, providerNameOf, filterKeyword: '', takenRouteIds: [], takenNames: [] })
    expect(noKeyword.name).toBe('多模型路由')
  })
})

describe('buildUsageIndex（§4.8：仅路由口径，同模型多路由累加）', () => {
  it('按 provider+model 计数，同一路由内同模型不重复计（唯一性约束下不存在）', () => {
    const usage = buildUsageIndex([
      {
        id: 'r1',
        name: 'r1',
        modelId: 'r1',
        enabled: true,
        mode: 'advanced',
        members: [
          { id: 'a', providerId: 'zhipu', modelId: 'glm-4-6', type: 'none' },
          { id: 'b', providerId: 'moonshot', modelId: 'kimi-k2', type: 'none' },
        ],
        specials: [],
      },
      {
        id: 'r2',
        name: 'r2',
        modelId: 'r2',
        enabled: true,
        mode: 'simple',
        members: [{ id: 'c', providerId: 'zhipu', modelId: 'glm-4-6', type: 'none' }],
        specials: [],
      },
    ])
    expect(usage.get(quickPickKey('zhipu', 'glm-4-6'))).toBe(2)
    expect(usage.get(quickPickKey('moonshot', 'kimi-k2'))).toBe(1)
    expect(usage.has(quickPickKey('zhipu', 'other'))).toBe(false)
  })
})

// ======================================================================
// ← route-editor-ops.test.ts
// ======================================================================
// 卡片拖拽排序（HTML5 DnD drop 落点 → 插入槽位）的数据层落点：DOM 事件模拟覆盖
// 交互接线（model-route-page.test.ts），本段锁定数组重排语义矩阵。

describe('moveCardToSlot 卡片重排数据层（拖拽排序落点）', () => {
  it('后方卡片前移：from=3 slot=1 → 摘除后插到下标 1', () => {
    expect(moveCardToSlot(['a', 'b', 'c', 'd'], 3, 1)).toEqual(['a', 'd', 'b', 'c'])
  })

  it('前方卡片后移：from=0 slot=3（末槽位）→ 摘除后插到尾部', () => {
    expect(moveCardToSlot(['a', 'b', 'c'], 0, 3)).toEqual(['b', 'c', 'a'])
  })

  it('相邻槽位无位移：slot === from 与 slot === from + 1 都返回等值新数组', () => {
    const list = ['a', 'b', 'c']
    const same = moveCardToSlot(list, 1, 1)
    const next = moveCardToSlot(list, 1, 2)
    expect(same).toEqual(list)
    expect(next).toEqual(list)
    // 返回新数组（不共享引用）——调用方可据内容等值跳过标脏，数据层不就地改
    expect(same).not.toBe(list)
    expect(next).not.toBe(list)
    expect(list).toEqual(['a', 'b', 'c'])
  })

  it('越界 from / slot 返回原样副本（不抛错）', () => {
    const list = ['a', 'b']
    expect(moveCardToSlot(list, 5, 0)).toEqual(list)
    expect(moveCardToSlot(list, 0, 9)).toEqual(list)
    expect(moveCardToSlot(list, -1, 1)).toEqual(list)
  })

  it('空数组安全', () => {
    expect(moveCardToSlot([], 0, 0)).toEqual([])
  })

  it('不修改入参数组（纯函数）', () => {
    const list = ['a', 'b', 'c', 'd']
    moveCardToSlot(list, 3, 0)
    expect(list).toEqual(['a', 'b', 'c', 'd'])
  })
})
