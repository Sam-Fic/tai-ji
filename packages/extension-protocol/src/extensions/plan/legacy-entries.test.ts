/**
 * legacy-entries.test.ts — plan-state entry legacy 映射行为测试（D-B4-1 下沉后映射契约
 * 唯一断言范围）。
 *
 * 承接原 shared fixture 等价表（LEGACY_ENTRY_VIEW_EQUIVALENCE_PAIRS，5 对等价契约，随下沉
 * 删除）的契约义务：读方①（扩展 reconstructPlanState）/ 读方②（runtime extractor）共用的
 * 映射规则在此逐分支锁定——
 * - 新字段直读（八值白名单穷举，合法值原样透传）；
 * - 旧字段映射（awaiting→reviewing / revising→planning / 无→planning|idle 按 isActive）；
 * - 收窄 codec（8→5）：state 值 revising→planning、dispatching→approved（读侧单点）；
 * - 垃圾值防御（非法 state / 非法 reviewState / 非法 resumeHint 不进映射结果）；
 * - PLAN_STATE_CUSTOM_TYPE 字面量冻结锚（磁盘形态，改即历史会话失联）。
 */
import { describe, it, expect } from 'vitest'

import { PLAN_STATE_CUSTOM_TYPE, readLifecycleState, readResumeHint, readPlanDocMetas } from './legacy-entries'

describe('PLAN_STATE_CUSTOM_TYPE 字面量冻结锚', () => {
  it("恒为 'plan-state'（扩展写侧落盘与 runtime 派生视图链共用判别键，改即历史会话失联）", () => {
    expect(PLAN_STATE_CUSTOM_TYPE).toBe('plan-state')
  })
})

describe('readLifecycleState：新字段直读', () => {
  it('读出域六值逐值透传（领域五值 + idle；revising/dispatching 走收窄映射，见下组）', () => {
    for (const state of ['idle', 'planning', 'reviewing', 'approved', 'completed', 'exited'] as const) {
      expect(readLifecycleState({ state }, true)).toBe(state)
      expect(readLifecycleState({ state }, false)).toBe(state)
    }
  })

  it('state 合法即直读优先，reviewState 不参与（legacy-entries.ts:42-45 直读分支先于映射返回）', () => {
    expect(readLifecycleState({ state: 'idle', reviewState: 'awaiting' }, true)).toBe('idle')
  })
})

describe('readLifecycleState：旧 entry 映射（原 5 对等价契约的映射分支）', () => {
  it("reviewState 'awaiting' → reviewing（等价对样本 0/② 的映射路径）", () => {
    expect(readLifecycleState({ reviewState: 'awaiting' }, true)).toBe('reviewing')
    expect(readLifecycleState({ reviewState: 'awaiting' }, false)).toBe('reviewing')
  })

  it("reviewState 'revising' → planning（等价对样本 ① 的映射路径；8→5 收窄后修订归规划期）", () => {
    expect(readLifecycleState({ reviewState: 'revising' }, true)).toBe('planning')
    expect(readLifecycleState({ reviewState: 'revising' }, false)).toBe('planning')
  })

  it('无 state 无 reviewState：isActive 兜底 planning | idle（等价对样本 ③/④）', () => {
    expect(readLifecycleState({}, true)).toBe('planning')
    expect(readLifecycleState({}, false)).toBe('idle')
  })

  it("reviewState 词表外的存量值（'approved'）不走映射，落 isActive 兜底", () => {
    expect(readLifecycleState({ reviewState: 'approved' }, true)).toBe('planning')
    expect(readLifecycleState({ reviewState: 'approved' }, false)).toBe('idle')
  })
})

describe('readLifecycleState：收窄 codec（8→5，读侧单点）', () => {
  it("state 'revising' → planning（修订归规划期）", () => {
    expect(readLifecycleState({ state: 'revising' }, true)).toBe('planning')
  })
  it("state 'dispatching' → approved（批准事实保留）", () => {
    expect(readLifecycleState({ state: 'dispatching' }, true)).toBe('approved')
  })
  it('领域五值 + idle 直读不经映射', () => {
    for (const v of ['idle', 'planning', 'reviewing', 'approved', 'completed', 'exited'] as const) {
      expect(readLifecycleState({ state: v }, true)).toBe(v)
    }
  })
})

describe('readLifecycleState：垃圾 state 防御（不信任外部写入）', () => {
  it('白名单外 state 值按缺失处理，走 reviewState 映射 / isActive 兜底', () => {
    expect(readLifecycleState({ state: 'bogus', reviewState: 'revising' }, true)).toBe('planning')
    expect(readLifecycleState({ state: 42 }, true)).toBe('planning')
    expect(readLifecycleState({ state: null }, false)).toBe('idle')
  })
})

describe('readResumeHint', () => {
  it("新字段直读：'resubmit' 原样返回", () => {
    expect(readResumeHint({ resumeHint: 'resubmit' })).toBe('resubmit')
  })

  it("旧字段同义映射：reviewStateSource 'resubmit' → 'resubmit'", () => {
    expect(readResumeHint({ reviewStateSource: 'resubmit' })).toBe('resubmit')
  })

  it("'explain' 等存量值归无值（explain 交互已删）", () => {
    expect(readResumeHint({ reviewStateSource: 'explain' })).toBeUndefined()
  })

  it('两键全缺 / 双垃圾归 undefined', () => {
    expect(readResumeHint({})).toBeUndefined()
    expect(readResumeHint({ resumeHint: 'bogus', reviewStateSource: 'bogus' })).toBeUndefined()
  })

  it("resumeHint 垃圾值不挡 reviewStateSource 映射（与原两份拷贝逐字同构的次序锁定）", () => {
    expect(readResumeHint({ resumeHint: 'bogus', reviewStateSource: 'resubmit' })).toBe('resubmit')
  })
})

describe('readPlanDocMetas：docs 白名单重建（读方①②共用单源）', () => {
  it('旧 entry 四字段输出（缺 sourceSkill/version 归默认值，不落 artifactId 键）', () => {
    expect(readPlanDocMetas([{ fileName: 'a.md', absPath: '/p/a.md' }])).toEqual([
      { fileName: 'a.md', absPath: '/p/a.md', sourceSkill: '', version: 1 },
    ])
    expect('artifactId' in readPlanDocMetas([{ fileName: 'a.md', absPath: '/p/a.md', sourceSkill: 'x', version: 2 }])[0]!).toBe(false)
  })

  it('artifactId 为 string 时透传；非 string / 空串不透传', () => {
    expect(
      readPlanDocMetas([{ fileName: 'a.md', absPath: '/p/a.md', sourceSkill: 'x', version: 2, artifactId: 's/plan/a/a.md' }])[0]?.artifactId,
    ).toBe('s/plan/a/a.md')
    expect(readPlanDocMetas([{ fileName: 'a.md', absPath: '/p/a.md', sourceSkill: '', version: 1, artifactId: '' }])[0]?.artifactId).toBeUndefined()
    expect(readPlanDocMetas([{ fileName: 'a.md', absPath: '/p/a.md', sourceSkill: '', version: 1, artifactId: 3 }])[0]?.artifactId).toBeUndefined()
  })

  it('缺 fileName/absPath 或非数组输入丢弃/空', () => {
    expect(readPlanDocMetas([{ absPath: '/p/a.md' }, null, { fileName: 'b.md', absPath: '/p/b.md', sourceSkill: 's', version: 1 }])).toHaveLength(1)
    expect(readPlanDocMetas('nope')).toEqual([])
    expect(readPlanDocMetas(undefined)).toEqual([])
  })
})
