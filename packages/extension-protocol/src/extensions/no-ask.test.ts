/**
 * no-ask 共享契约测试（extension-protocol 单源）：
 *
 * - deriveNoAskEffective 真值表（C3 零代码：status 非 active 即熄灭、noAsk 缺席即未托管）
 * - isNoAskActive 三通道：slot 在 → slot 优先；slot 缺席 + SUBAGENT=1 → env 快照；
 *   slot 缺席且非 subagent 进程 → false（fail-open，ambient env 泄漏不误拦截）
 * - NO_ASK_DENY_RULES 六条形状（id/pattern/description 齐）+ 必停类别字面锚
 * - 无进展双阈值常量（C4）：软 1 / 硬 3，硬 > 软（事实计数非墙钟，ADR-0190 边界）
 */
import { afterEach, describe, expect, it } from 'vitest'

import {
  deriveNoAskEffective,
  isNoAskActive,
  NO_ASK_DENY_RULES,
  NO_ASK_INTERCEPT_GUIDANCE,
  NO_ASK_INTERCEPT_TEXT,
  NO_ASK_SLOT_KEY,
  NO_PROGRESS_HARD_LIMIT,
  NO_PROGRESS_SOFT_LIMIT,
  TAIJI_AGENT_NO_ASK,
  type NoAskSlotFn,
} from '../index'

const slotKey = NO_ASK_SLOT_KEY

function setSlot(fn: NoAskSlotFn | undefined): void {
  if (fn === undefined) {
    Reflect.deleteProperty(globalThis, slotKey)
  } else {
    Reflect.set(globalThis, slotKey, fn)
  }
}

const prevNoAskEnv = process.env[TAIJI_AGENT_NO_ASK]
const prevSubagentEnv = process.env.TAIJI_AGENT_SUBAGENT

afterEach(() => {
  setSlot(undefined)
  if (prevNoAskEnv === undefined) delete process.env[TAIJI_AGENT_NO_ASK]
  else process.env[TAIJI_AGENT_NO_ASK] = prevNoAskEnv
  if (prevSubagentEnv === undefined) delete process.env.TAIJI_AGENT_SUBAGENT
  else process.env.TAIJI_AGENT_SUBAGENT = prevSubagentEnv
})

describe('deriveNoAskEffective（C3 零代码真值表）', () => {
  it.each([
    ['active + true → 生效', 'active', true, true],
    ['active + undefined（新建 goal 缺省）→ 不生效', 'active', undefined, false],
    ['active + false → 不生效', 'active', false, false],
    ['paused + true → 熄灭', 'paused', true, false],
    ['blocked + true → 熄灭', 'blocked', true, false],
    ['complete + true → 熄灭（终态自动）', 'complete', true, false],
    ['budget_limited + true → 熄灭', 'budget_limited', true, false],
    ['cancelled + true → 熄灭', 'cancelled', true, false],
  ])('%s', (_name, status, noAsk, expected) => {
    expect(deriveNoAskEffective(status, noAsk)).toBe(expected)
  })

  it('状态缺席（session.state = null）→ false', () => {
    expect(deriveNoAskEffective(undefined, undefined)).toBe(false)
  })
})

describe('isNoAskActive（slot / env 双通道 + fail-open）', () => {
  it('slot 在 → slot 返回值优先（true）', () => {
    setSlot(() => true)
    process.env[TAIJI_AGENT_NO_ASK] = '0' // env 反向值不干扰 slot 在场路径
    process.env.TAIJI_AGENT_SUBAGENT = '1'
    expect(isNoAskActive()).toBe(true)
  })

  it('slot 在 → slot 返回值优先（false）', () => {
    setSlot(() => false)
    expect(isNoAskActive()).toBe(false)
  })

  it('slot 缺席 + 非 subagent 进程 → false（goal 被禁 fail-open）', () => {
    setSlot(undefined)
    delete process.env.TAIJI_AGENT_SUBAGENT
    process.env[TAIJI_AGENT_NO_ASK] = '1'
    expect(isNoAskActive()).toBe(false)
  })

  it('slot 缺席 + ambient env 泄漏（无 SUBAGENT 标记）→ 不读 env', () => {
    setSlot(undefined)
    delete process.env.TAIJI_AGENT_SUBAGENT
    expect(isNoAskActive()).toBe(false)
  })

  it('slot 缺席 + SUBAGENT=1 + env=1 → 孙进程快照生效', () => {
    setSlot(undefined)
    process.env.TAIJI_AGENT_SUBAGENT = '1'
    process.env[TAIJI_AGENT_NO_ASK] = '1'
    expect(isNoAskActive()).toBe(true)
  })

  it('slot 缺席 + SUBAGENT=1 + env 非 "1" → false', () => {
    setSlot(undefined)
    process.env.TAIJI_AGENT_SUBAGENT = '1'
    process.env[TAIJI_AGENT_NO_ASK] = '0'
    expect(isNoAskActive()).toBe(false)
  })
})

describe('NO_ASK_DENY_RULES（六条必停，permission 闸门 + 注入段清单双消费）', () => {
  it('恰好六条，id/pattern/description 三键齐备', () => {
    expect(NO_ASK_DENY_RULES).toHaveLength(6)
    for (const rule of NO_ASK_DENY_RULES) {
      expect(rule.id).toMatch(/^na-\d{3}$/)
      expect(rule.pattern.length).toBeGreaterThan(0)
      expect(rule.description.length).toBeGreaterThan(0)
    }
  })

  it.each([
    ['git reset --hard', 0],
    ['git checkout -- src/a.ts', 1],
    ['git restore .', 2],
    ['git clean -fd', 3],
    ['git branch -D feat-x', 4],
    ['git push origin --delete feat-x', 4],
    ['git push origin :feat-x', 4],
    ['git worktree remove ../feat-x', 5],
    ['git-rwt --force', 5],
  ])('命中：%s → 规则 #%i', (command, ruleIndex) => {
    const re = new RegExp(NO_ASK_DENY_RULES[ruleIndex]!.pattern, 'i')
    expect(re.test(command)).toBe(true)
  })

  it.each([
    ['git status', 'na-001'],
    ['git reset --soft HEAD~1', 'na-001'],
    ['git push origin HEAD:main', 'na-005'],
    ['git worktree list', 'na-006'],
  ])('放行（非必停）：%s 不命中 %s', (command, ruleId) => {
    const rule = NO_ASK_DENY_RULES.find((r) => r.id === ruleId)!
    const re = new RegExp(rule.pattern, 'i')
    expect(re.test(command)).toBe(false)
  })

  it('拦截文案：核心句 = 用户 S1 原句（C5 逐字）', () => {
    expect(NO_ASK_INTERCEPT_TEXT).toBe('用户进入了全托管模式，由agent自主决策，不要提问')
    expect(NO_ASK_INTERCEPT_GUIDANCE.length).toBeGreaterThan(0)
  })
})

describe('无进展双阈值常量（C4：G9 空转出口）', () => {
  it('软阈值 = 1（首轮计满后下一轮换升级文案）', () => {
    expect(NO_PROGRESS_SOFT_LIMIT).toBe(1)
  })

  it('硬阈值 = 3（连续三轮无进展自动停止）', () => {
    expect(NO_PROGRESS_HARD_LIMIT).toBe(3)
  })

  it('硬阈值严格大于软阈值（升级文案窗口非空）', () => {
    expect(NO_PROGRESS_HARD_LIMIT).toBeGreaterThan(NO_PROGRESS_SOFT_LIMIT)
  })
})
