/**
 * machine.test.ts — plan 领域状态机表级穷举 + 边语义快照（8→5 收窄后，机器实体随迁）。
 *
 * 覆盖义务：
 * - generateTableTests 全组合穷举：6 状态（五领域值 + idle 哨兵）× 9 事件 = 54 格
 *   （合法 14 边 / 非法 40 格——errorPolicy:'result' 表外 {ok:false}；重开边一行两值展开 2）。
 * - MVP §3.3 迁移表逐边设计意图快照（与生成器的「实现 ≡ 声明」对账互补）。
 */
import { describe, it, expect } from 'vitest'
import { generateTableTests } from '@zhushanwen/state-machine/testing'
import { PLAN_MACHINE, transition } from '../machine'

// 机器表级组合穷举（顶层调用注册 describe/it）
const tableCases = generateTableTests(PLAN_MACHINE)

describe('机器声明与穷举骨架（54 格生成器 + 词表对账）', () => {
  it('五领域值 + idle 哨兵 = 6 状态；9 事件；合法 14 边 / 非法 40 格', () => {
    expect(PLAN_MACHINE.definition.states ? Object.keys(PLAN_MACHINE.definition.states) : []).toHaveLength(6)
    expect(tableCases).toHaveLength(54)
    expect(tableCases.filter((c) => c.expectation === 'transition')).toHaveLength(14)
    expect(tableCases.filter((c) => c.expectation === 'rejected')).toHaveLength(40)
    expect(PLAN_MACHINE.terminalStates).toEqual(['completed', 'exited'])
    expect(PLAN_MACHINE.definition.errorPolicy).toBe('result')
  })
})

describe('MVP §3.3 迁移表逐边快照', () => {
  it('「不存在」行：idle --enter--> planning', () => {
    expect(transition('idle', 'enter')).toEqual({ ok: true, next: 'planning' })
  })

  it('主链：planning --submit--> reviewing；reviewing 重挂自环；修订/搁置/中断回 planning', () => {
    expect(transition('planning', 'submit')).toEqual({ ok: true, next: 'reviewing' })
    expect(transition('reviewing', 'submit')).toEqual({ ok: true, next: 'reviewing' })
    expect(transition('reviewing', 'revise')).toEqual({ ok: true, next: 'planning' })
    expect(transition('reviewing', 'dismiss')).toEqual({ ok: true, next: 'planning' })
    expect(transition('reviewing', 'review_aborted')).toEqual({ ok: true, next: 'planning' })
  })

  it('批准双路：reviewing --later--> approved（表单挂起锚/暂不执行）；reviewing --approve--> completed（交接受理）', () => {
    expect(transition('reviewing', 'later')).toEqual({ ok: true, next: 'approved' })
    expect(transition('reviewing', 'approve')).toEqual({ ok: true, next: 'completed' })
  })

  it('重选执行方式：approved --exec_chosen--> completed', () => {
    expect(transition('approved', 'exec_chosen')).toEqual({ ok: true, next: 'completed' })
  })

  it('放弃边三行 + 重开边两行', () => {
    expect(transition('planning', 'exit')).toEqual({ ok: true, next: 'exited' })
    expect(transition('reviewing', 'exit')).toEqual({ ok: true, next: 'exited' })
    expect(transition('approved', 'exit')).toEqual({ ok: true, next: 'exited' })
    expect(transition('completed', 'enter')).toEqual({ ok: true, next: 'planning' })
    expect(transition('exited', 'enter')).toEqual({ ok: true, next: 'planning' })
  })

  it('收窄后旧链表外拒绝：无 revising/dispatching 态，旧边全非法', () => {
    expect(transition('reviewing', 'approve' as never)).toEqual({ ok: true, next: 'completed' })
    expect(transition('approved', 'later')).toEqual({ ok: false })
    expect(transition('reviewing', 'exec_chosen')).toEqual({ ok: false })
    expect(transition('idle', 'submit')).toEqual({ ok: false })
    expect(transition('completed', 'exit')).toEqual({ ok: false })
  })

  it('垃圾输入不 throw、不产伪转移（「不炸 turn」契约）', () => {
    expect(transition('planning', undefined as never)).toEqual({ ok: false })
    expect(transition('__proto__' as never, 'enter')).toEqual({ ok: false })
    expect(transition('constructor' as never, 'submit')).toEqual({ ok: false })
  })
})


describe('领域边界收窄（applyPlanStateEntry / wire→领域映射单点）', () => {
  it('wire 旧值经重建收窄：revising→planning、dispatching→approved（8→5 收窄只在 pi-goal 域内）', async () => {
    const { reconstructPlanState } = await import('../state.js')
    const entry = (data: Record<string, unknown>) =>
      [{ type: 'custom', customType: 'plan-state', data }] as never
    const makeCtx = (data: Record<string, unknown>) =>
      ({ sessionManager: { getEntries: () => entry(data), getLeafId: () => null } }) as never

    const revised = reconstructPlanState(makeCtx({
      isActive: true, planFilePath: '/p/plan.md', requirement: 'r', templateName: '', skills: [],
      state: 'revising',
    }))
    expect(revised.state).toBe('planning')

    const dispatched = reconstructPlanState(makeCtx({
      isActive: true, planFilePath: '/p/plan.md', requirement: 'r', templateName: '', skills: [],
      state: 'dispatching',
    }))
    expect(dispatched.state).toBe('approved')
  })
})
