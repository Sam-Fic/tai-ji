import { afterEach, describe, expect, it } from 'vitest'
import { assertContractPayload, assertDetails, CompatContractViolation } from './assert'
import {
  assertCrossSessionSendDetails,
  CrossSessionSendContract,
  SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
} from './session-manager-cross-send.js'
import { CONTRACTS } from './index'
import { COMPLETE_NOTIFY_CONTRACTS, COMPLETE_NOTIFY_CUSTOM_TYPES } from './complete-notify'
import { SYSTEM_NOTICES } from '../system-notices/registry'
import {
  deriveNoAskEffective,
  isNoAskActive,
  matchNoAskGitDeny,
  NO_ASK_DENY_RULES,
  NO_ASK_INTERCEPT_GUIDANCE,
  NO_ASK_INTERCEPT_TEXT,
  NO_ASK_SLOT_KEY,
  NO_PROGRESS_HARD_LIMIT,
  NO_PROGRESS_SOFT_LIMIT,
  normalizeGitInvocation,
  TAIJI_AGENT_NO_ASK,
  tokenizeCommand,
  type NoAskSlotFn,
} from '../index'

import {
  RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  STEP_KINDS,
  STEP_STATUSES,
  STEP_SETTLED_OUTCOMES,
  INTERRUPT_REASONS,
  WORKFLOW_OP_ERROR_CODES,
  WORKFLOW_OP_ERROR_REASONS,
  WORKFLOW_EVENT_TYPES,
  WORKFLOW_RUN_ACTIONS,
} from '../workflow-contract'

const valid = { id: 'a', status: 'running', agent: 'x', startedAt: 1 }

describe('workflow-contract 词表常量（跨层契约单源）', () => {
  it('run/step/中断/错误码/事件/动作词表形状锁定', () => {
    expect(RUN_STATUSES).toEqual(['running', 'interrupted', 'completed', 'failed', 'cancelled'])
    expect(TERMINAL_RUN_STATUSES).toEqual(['completed', 'failed', 'cancelled'])
    expect(STEP_KINDS).toEqual(['agent', 'effect'])
    expect(STEP_STATUSES).toEqual(['running', 'interrupted', 'done', 'failed', 'cancelled'])
    expect(STEP_SETTLED_OUTCOMES).toEqual(['done', 'failed'])
    expect(INTERRUPT_REASONS).toEqual(['user_stop', 'shutdown', 'tree', 'owner_process_exited'])
    expect(WORKFLOW_OP_ERROR_CODES).toHaveLength(10)
    expect(WORKFLOW_OP_ERROR_REASONS).toHaveLength(10)
    expect(WORKFLOW_EVENT_TYPES).toHaveLength(8)
    expect(WORKFLOW_EVENT_TYPES).toContain('step.bound')
    expect(WORKFLOW_RUN_ACTIONS).toEqual(['stop', 'discard', 'resume', 'setModel'])
  })
})

describe('customType contract assertions', () => {
  it('returns the original value and reports instancePath on violation', () => {
    const schema = CONTRACTS['subagent-bg-notify'].producerSchema
    expect(assertDetails(schema, 'subagent-bg-notify', valid)).toBe(valid)
    expect(() => assertDetails(schema, 'subagent-bg-notify', { ...valid, status: 'paused' })).toThrowError(CompatContractViolation)
    try {
      assertDetails(schema, 'subagent-bg-notify', { ...valid, status: 'paused' })
    } catch (error) {
      expect(error).toMatchObject({ code: 'COMPAT_PRODUCER_SCHEMA_VIOLATION', customType: 'subagent-bg-notify' })
      expect((error as CompatContractViolation).errors.some((entry) => entry.path === '/status')).toBe(true)
    }
  })

  it('rejects unregistered payloads and validates data payloads', () => {
    expect(() => assertContractPayload({ customType: 'missing', details: {} })).toThrowError(expect.objectContaining({ code: 'COMPAT_NO_SCHEMA' }))
    expect(() => assertContractPayload({ customType: 'delivery-port-ack', data: { v: 2, id: 'a' } })).not.toThrow()
    expect(() => assertContractPayload({ customType: 'delivery-port-ack', data: { v: 2, id: '' } })).toThrowError(CompatContractViolation)
  })

  it('rejects prototype-chain keys (constructor/toString/...) as unregistered — bare lookup once bypassed COMPAT_NO_SCHEMA', () => {
    // 原型键命中原型函数对象（truthy）→ 未走未登记拒绝路径，随后炸 TypeError/按空载荷面放行。
    // Object.prototype 自有成员名全列断言（__proto__ 是访问器，一并覆盖）。
    const prototypeKeys = Object.getOwnPropertyNames(Object.prototype)
    expect(prototypeKeys.length).toBeGreaterThan(0)
    for (const key of prototypeKeys) {
      expect(() => assertContractPayload({ customType: key, details: {} })).toThrowError(expect.objectContaining({ code: 'COMPAT_NO_SCHEMA', customType: key }))
    }
    expect(() => assertContractPayload({ customType: '__proto__', details: {} })).toThrowError(expect.objectContaining({ code: 'COMPAT_NO_SCHEMA' }))
  })

  it('absent payload passes only via no-required schema or explicit allowAbsentPayload', () => {
    // producerSchema = Type.Object({})：required 为 undefined（typebox 数组语义下的空形态）→ 缺席载荷放行
    expect(() => assertContractPayload({ customType: 'pi-scheduler:dispatched' })).not.toThrow()
    // producerSchema 是 Type.Union：无 required 键（非 Object 形态）→ 同样走无 required 放行
    expect(() => assertContractPayload({ customType: 'subagent-bg-notify' })).not.toThrow()
    // producerSchema.required 是非空 string[]（字段名数组，['v','id']）→ 缺席载荷不得当作空 required 放行，必须走 schema 校验并抛错
    expect(() => assertContractPayload({ customType: 'delivery-port-ack' })).toThrowError(CompatContractViolation)
    // required 非空但显式登记 allowAbsentPayload → 缺席载荷放行
    expect(() => assertContractPayload({ customType: 'background-bash' })).not.toThrow()
    // allowAbsentPayload 登记不豁免载荷存在时的校验
    expect(() => assertContractPayload({ customType: 'background-bash', details: { taskId: '', command: 'x', durationMs: 1, endReason: 'natural', exitCode: 0 } })).toThrowError(CompatContractViolation)
  })

  it('keeps system notice types in the contract index', () => {
    for (const contract of Object.values(CONTRACTS)) expect(contract.id).toBe(contract.customType)
    for (const notice of SYSTEM_NOTICES) expect(Object.keys(CONTRACTS)).toContain(notice.customType)
    expect(new Set(Object.values(CONTRACTS).filter((contract) => 'isCompleteNotify' in contract && contract.isCompleteNotify).map((contract) => contract.customType))).toEqual(new Set(['subagent-bg-notify', 'subagent-group-notify', 'workflow-result', 'managed-session-notify', 'quota-watch:finished']))
  })

  it('complete-notify 轻量清单与 CONTRACTS 全索引派生双向 parity（isCompleteNotify 单源防漂移）', () => {
    // 谓词与 shared message.ts 既有派生（contracts/complete-notify.ts 沿用同形态）逐字一致：
    // Set 全等同时抓两个方向的漂移——① 新契约登记 isCompleteNotify=true 但未进
    // complete-notify 三模块清单（轻量清单少员，shared 冷载侧漏员）；② 清单含
    // 非完成通知契约（多员，误藏正常 custom_message）。
    const fullDerived = Object.values(CONTRACTS)
      .filter((contract) => 'isCompleteNotify' in contract && contract.isCompleteNotify === true)
      .map((contract) => contract.customType)
    expect(new Set(fullDerived)).toEqual(COMPLETE_NOTIFY_CUSTOM_TYPES)
  })
})

// ─── subagent-identity 双读面：新写形态（无 mode）与旧形态（mode + rootSessionId/parentRecordId）───

describe('subagent-identity 旧键容忍（producer 面只收新键，消费面容忍旧键）', () => {
  const currentForm = {
    id: 'sa-1', agent: 'worker', task: 't', slug: 'worker', startedAt: 1,
    mainSessionId: 'root-A', parentSubagentId: 'sa-parent', depth: 1, forkDepth: 0, worktree: false,
  }
  const legacyForm = {
    id: 'sa-1', agent: 'worker', mode: 'background', task: 't', slug: 'worker', startedAt: 1,
    rootSessionId: 'root-A', parentRecordId: 'sa-parent', depth: 1, forkDepth: 0, worktree: false,
  }

  it('新写形态（写侧已停写 mode）经 producerSchema 与 schema 均通过', () => {
    expect(() => assertDetails(CONTRACTS['subagent-identity'].producerSchema, 'subagent-identity', currentForm)).not.toThrow()
    expect(() => assertDetails(CONTRACTS['subagent-identity'].schema, 'subagent-identity', currentForm)).not.toThrow()
  })

  it('旧形态（mode + rootSessionId/parentRecordId）消费面容忍，producer 面拒收（写侧仍严格写新键）', () => {
    expect(() => assertDetails(CONTRACTS['subagent-identity'].schema, 'subagent-identity', legacyForm)).not.toThrow()
    expect(() => assertDetails(CONTRACTS['subagent-identity'].producerSchema, 'subagent-identity', legacyForm)).toThrowError(CompatContractViolation)
  })
})

// ─── cross-session send 生产侧收口契约（assertCrossSessionSendDetails fail-closed + SSOT 值锁）───

function validDetails(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'agent-cross-session-send',
    sourceSessionId: '01234567-89ab-cdef-0123-456789abcdef',
    sourceKind: 'agent',
    targetSessionId: 'fedcba98-7654-3210-fedc-ba9876543210',
    deliveryId: 'dlv-1',
    sentAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  }
}

describe('assertCrossSessionSendDetails（生产侧唯一收口）', () => {
  it('happy path：合法 details 原样返回（引用透传）', () => {
    const details = validDetails()
    expect(assertCrossSessionSendDetails(details)).toEqual(details)
  })

  it.each([
    ['schemaVersion 词表外', validDetails({ schemaVersion: 999 })],
    ['kind 字面违规', validDetails({ kind: 'other' })],
    ['sourceKind 字面违规', validDetails({ sourceKind: 'human' })],
    ['sourceSessionId 空', validDetails({ sourceSessionId: '' })],
    ['deliveryId 缺失', (({ deliveryId: _drop, ...rest }) => rest)(validDetails())],
    ['additionalProperties 违规', validDetails({ extra: true })],
    ['非对象载荷', 'not-an-object'],
  ])('畸形：%s → throw（fail-closed）', (_name, bad) => {
    expect(() => assertCrossSessionSendDetails(bad)).toThrow()
  })

  it('SSOT 值锁：customType 与契约注册表同源', () => {
    expect(SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE).toBe('session-manager:cross-session-send')
    expect(CrossSessionSendContract.customType).toBe(SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE)
    expect(CrossSessionSendContract.payload).toBe('details')
  })
})

// ─── no-ask 共享契约测试节（原 extensions/no-ask.test.ts 并簇，test-growth files 预算）───
// 覆盖：deriveNoAskEffective 真值表（C3 零代码）/ isNoAskActive slot+env 双通道 fail-open /
// NO_ASK_DENY_RULES 必停登记表形状与字面锚 / 无进展双阈值常量（C4，ADR-0190 边界）/
// 必停 git 命令归一化五组（no-ask-git.test.ts 先行并入后随本节二次并簇）。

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

describe('NO_ASK_DENY_RULES（必停登记表，permission 闸门 + 注入段清单双消费）', () => {
  it('id/description 两键齐备，id 形态规整且无重复', () => {
    expect(NO_ASK_DENY_RULES.length).toBeGreaterThanOrEqual(9)
    const ids = NO_ASK_DENY_RULES.map((r) => r.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const rule of NO_ASK_DENY_RULES) {
      expect(rule.id).toMatch(/^na-\d{3}$/)
      expect(rule.description.length).toBeGreaterThan(0)
    }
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

/**
 * no-ask 必停 git 命令归一化测试（表驱动：命令 → 判定）。
 * 原文件 no-ask-git.test.ts 已并入本文件（test-growth files 并簇，2026-12-11）。
 *
 * 五组覆盖（对抗审计 g1-P1 / g2-card-04/06 / g3-card-07-P2 修复的回归锚）：
 *  - plain deny 组：必停登记表本体（原有语义全集不回退）；
 *  - 全局选项绕过组：git 与子命令之间插 -C / -c / --git-dir= / --work-tree= /
 *    --no-pager 等（原相邻正则失配面），含 basename、子壳、env 前缀形态；
 *  - 同效命令组：switch --discard-changes / -f、checkout -f / <b> -- <path> /
 *    <b> <path>、update-ref -d / --delete / --stdin、push --mirror / :ref、
 *    branch -d、clean -fd / -fx、worktree remove --force；
 *  - 别名组：config alias.* 读写、-c alias.*、--config-env=alias.*、GIT_CONFIG_* env；
 *  - 放行对照组：status / log / add / commit / -C 仅读命令与 C1 授权内 force push。
 */
/** 表驱动判定：deny 期望返回规则 id，allow 期望 null。 */
function verdict(command: string): string | null {
  return matchNoAskGitDeny(command)?.id ?? null
}

function expectDeny(command: string, id: string): void {
  expect(verdict(command), `expect deny(${id}): ${command}`).toBe(id)
}

function expectAllow(command: string): void {
  expect(verdict(command), `expect allow: ${command}`).toBeNull()
}

/** 谓词 id 与登记表对齐（machine check：漏登记时 description 回退串会在此暴露）。 */
describe('谓词表 ↔ 必停登记表对齐', () => {
  it('每个谓词 id 都在登记表中', () => {
    // 抽查全部 na- id：命中结果必须带登记表 description（非回退串）
    for (const id of ['na-001', 'na-002', 'na-003', 'na-004', 'na-005', 'na-006', 'na-007', 'na-008', 'na-009']) {
      expect(NO_ASK_DENY_RULES.some((r) => r.id === id), `registry missing ${id}`).toBe(true)
    }
  })
})

describe('plain deny 组（必停登记表本体，原有语义全集不回退）', () => {
  it.each([
    ['git reset --hard', 'na-001'],
    ['git reset --hard HEAD~1', 'na-001'],
    ['GIT RESET --HARD', 'na-001'],
    ['git checkout -- src/a.ts', 'na-002'],
    ['git checkout HEAD -- src/', 'na-002'],
    ['git restore .', 'na-003'],
    ['git restore --staged tracked.txt', 'na-003'],
    ['git clean -f', 'na-004'],
    ['git clean -fd', 'na-004'],
    ['git clean -xdfq', 'na-004'],
    ['git clean --force', 'na-004'],
    ['git branch -D feature', 'na-005'],
    ['git branch -d feature', 'na-005'],
    ['git branch --delete feature', 'na-005'],
    ['git push origin --delete feature', 'na-005'],
    ['git push origin :feature', 'na-005'],
    ['git push origin :refs/heads/feature', 'na-005'],
    ['git push origin +:feature', 'na-005'],
    ['git worktree remove ../wt', 'na-006'],
    ['git worktree remove --force ../wt', 'na-006'],
    ['git-rwt --force --skip-sync', 'na-006'],
    ['/usr/local/bin/git-rwt --skip-sync', 'na-006'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })
})

describe('全局选项绕过组（插族形态归一化后等价判定）', () => {
  it.each([
    ['git -C /tmp/repo reset --hard', 'na-001'],
    ['git -C /tmp/repo clean -fd', 'na-004'],
    ["git -c alias.doom='reset --hard' reset --hard", 'na-001'],
    ['git --git-dir=/tmp/x/.git reset --hard', 'na-001'],
    ['git --git-dir /tmp/x/.git reset --hard', 'na-001'],
    ['git --work-tree /tmp reset --hard', 'na-001'],
    ['git --no-pager reset --hard', 'na-001'],
    ['git --paginate reset --hard', 'na-001'],
    ['git -p reset --hard', 'na-001'],
    ['git --bare --no-replace-objects push origin :feature', 'na-005'],
    ['git --no-pager --git-dir=/x/.git -C /repo branch -D feat', 'na-005'],
    ['git --namespace=foo worktree remove ../wt', 'na-006'],
  ])('%s → %j', (command, id) => {
    if (id === null) expectAllow(command)
    else expectDeny(command, id)
  })

  it('basename / 子壳 / env 前缀形态', () => {
    expectDeny('/usr/bin/git reset --hard', 'na-001')
    expectDeny('echo $(git reset --hard)', 'na-001')
    expectDeny('echo `git clean -fd`', 'na-004')
    expectDeny('echo a|git restore .', 'na-003')
    // GIT_CONFIG_* env 赋值在串内 → 别名注入通道整体封堵（C4：不解析值，含 COUNT=0）
    expectDeny('FOO=1 GIT_CONFIG_COUNT=0 git restore .', 'na-009')
    expectDeny('cd /repo && git clean -fd', 'na-004')
    expectDeny('git status && git push origin :feature', 'na-005')
  })
})

describe('同效命令组（破坏性变体补齐）', () => {
  it.each([
    ['git switch --discard-changes main', 'na-007'],
    ['git switch -f main', 'na-007'],
    ['git checkout -f main', 'na-002'],
    ['git checkout -f', 'na-002'],
    ['git checkout main -- src/index.ts', 'na-002'],
    ['git checkout main src/index.ts', 'na-002'],
    ['git checkout --', 'na-002'],
    ['git update-ref -d refs/heads/feature', 'na-008'],
    ['git update-ref --delete refs/heads/feature', 'na-008'],
    ["git update-ref --stdin <<< 'delete refs/heads/x'", 'na-008'],
    ['git push --mirror origin', 'na-005'],
    ['git push origin --mirror', 'na-005'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })
})

describe('别名组（两步链第一步封堵）', () => {
  it.each([
    ["git config alias.doom 'reset --hard'", 'na-009'],
    ['git config --global alias.doom "reset --hard"', 'na-009'],
    ['git config --get alias.st', 'na-009'],
    ['git config --unset alias.st', 'na-009'],
    ["git -c alias.doom='reset --hard' status", 'na-009'],
    ['git --config-env=alias.doom=DOOM_ENV status', 'na-009'],
    ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.doom GIT_CONFIG_VALUE_0="reset --hard" git status', 'na-009'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })

  it('残余风险边界：别名裸调用不可静态枚举，非必停子命令不误判（宿主登记）', () => {
    // 第二步（git doom）不在归一化判定范围内：无既有别名清单可查，语义不可静态枚举
    expectAllow('git doom')
  })
})

describe('解释器包裹组（C1：bash -c / sh -c / eval / node -e 引号串内层）', () => {
  it.each([
    ['bash -c "git reset --hard"', 'na-001'],
    ["sh -c 'git branch -D feature'", 'na-005'],
    ['zsh -c "git worktree remove ../wt"', 'na-006'],
    ['eval "git worktree remove ../wt"', 'na-006'],
    ['eval git reset --hard', 'na-001'],
    ['bash -lc "cd /repo && git clean -fd"', 'na-004'],
    ["bash -c 'git checkout -- .'", 'na-002'],
    ['sh -c "cd /repo && git status; git push origin :feature"', 'na-005'],
    ["node -e \"require('child_process').execSync('git reset --hard')\"", 'na-001'],
    ['/bin/bash -c "git reset --hard"', 'na-001'],
    ['bash -c "bash -c \'git reset --hard\'"', 'na-001'],
    ['bash -c "echo hi" && git reset --hard', 'na-001'],
    ['git reset --hard && bash -c "echo hi"', 'na-001'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })

  it.each([
    ['bash -c "git status"', '包裹内层非必停'],
    ["sh -c 'echo done'", '包裹非 git'],
    ["bash -lc 'git commit -m x'", '包裹内层提交'],
    ['node -e "console.log(1)"', 'node 非 git'],
    ['bash script.sh --config x', 'bash 无 -c 不解包'],
  ])('allow：%s（%j）', (command) => {
    expectAllow(command)
  })

  it('顶层引号串不展开（过杀面收敛）：echo / commit message 内的必停串放行', () => {
    expectAllow('echo "git reset --hard"')
    expectAllow("git commit -m \"run 'git clean -fd' first\"")
  })

  it('包裹形态命中具体规则 id（与登记表对齐）', () => {
    expect(verdict('bash -c "git reset --hard"')).toBe('na-001')
    expect(verdict("sh -c 'git branch -D feature'")).toBe('na-005')
    expect(verdict('eval "git worktree remove ../wt"')).toBe('na-006')
  })
})

describe('引号族绕过组（双引号替换 / 整串引号命令字 / 包装执行位，branch-review MF-1 回归锚）', () => {
  it.each([
    ['echo "$(git reset --hard)"', 'na-001'],
    ['echo "$(git clean -fd) $(git restore .)"', 'na-004'],
    ['echo "`git clean -fd`"', 'na-004'],
    ['bash -c "echo $(git reset --hard)"', 'na-001'],
    ['bash -c "git reset --hard"', 'na-001'],
    ["sh -c 'git reset --hard'", 'na-001'],
    ['bash -lc "cd /x && git reset --hard"', 'na-001'],
    ['"git reset --hard"', 'na-001'],
    ['FOO=1 "git reset --hard"', 'na-001'],
    ['find . -name "*.ts" -exec "git reset --hard" {} +', 'na-001'],
    ['find . -exec sh -c "git reset --hard" {} \\;', 'na-001'],
    ['echo "git reset --hard" | xargs', 'na-001'],
    ['xargs "git reset --hard"', 'na-001'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })

  it.each([
    'echo "git reset --hard"',
    "echo '$(git reset --hard)'",
    'echo "x && git reset --hard"',
    'git commit -m "see $(git status) output"',
  ])('allow：%s（良性参数位 / 单引号字面量 / 非必停替换——过杀面收敛不回退）', (command) => {
    expectAllow(command)
  })

  it('残余风险边界：变量展开族不展开（tokenize 不做变量求值，matchNoAskGitDeny 头注登记）', () => {
    expectAllow('git $G --hard')
    expectAllow('git reset $H')
  })
})

describe('checkout 路径形态组（C2：丢改动全形态）', () => {
  it.each([
    ['git checkout .', 'na-002'],
    ['git checkout ./src', 'na-002'],
    ['git checkout ..', 'na-002'],
    ['git checkout src/a.ts', 'na-002'],
    ['git checkout src/', 'na-002'],
    ['git checkout -q .', 'na-002'],
    ['bash -c "git checkout ."', 'na-002'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })

  it.each([
    'git checkout main',
    'git checkout v1.2.3',
    'git checkout --detach main',
    'git checkout -q main',
  ])('allow：纯切换形态 %s（G7 Git 授权，语义保持）', (command) => {
    expectAllow(command)
  })
})

describe('push 删远端形态组（C3：-d / --delete / --prune 同效）', () => {
  it.each([
    ['git push -d origin feature', 'na-005'],
    ['git push origin -d feature', 'na-005'],
    ['git push origin --delete feature', 'na-005'],
    ['git push --prune origin', 'na-005'],
    ['git push origin --prune', 'na-005'],
    ['git push -dv origin feature', 'na-005'],
    ['bash -c "git push origin -d feature"', 'na-005'],
  ])('deny：%s → %s', (command, id) => {
    expectDeny(command, id)
  })

  it.each([
    'git push -u origin main',
    'git push -v origin main',
    'git push --force-with-lease origin main',
    'git push -n origin feature',
  ])('allow：%s（非删远端）', (command) => {
    expectAllow(command)
  })
})

describe('GIT_CONFIG_* env 两步链组（C4：export / 前缀形态整体封堵）', () => {
  it.each([
    ["export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.doom GIT_CONFIG_VALUE_0='reset --hard'; git doom"],
    ["export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.doom GIT_CONFIG_VALUE_0='reset --hard' && git status"],
    ['GIT_CONFIG_COUNT=0 git status'],
    ["bash -c \"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.doom GIT_CONFIG_VALUE_0='reset --hard'; git doom\""],
    ["export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.doom GIT_CONFIG_VALUE_0='reset --hard'; bash -c 'git doom'"],
  ])('deny（封堵）：%s', (command) => {
    expect(verdict(command)).toBe('na-009')
  })

  it('deny：换行分隔的 export 两步链（同串）', () => {
    expectDeny("export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.doom GIT_CONFIG_VALUE_0='reset --hard'\ngit doom", 'na-009')
  })

  it.each([
    'export FOO=1 && git status',
    'FOO=1 BAR=2 git status',
    'export A=1 B=2; echo done',
    'echo GIT_CONFIG_COUNT=1 is documented here',
  ])('allow：无 GIT_CONFIG_* 赋值通道的普通命令 %s', (command) => {
    expectAllow(command)
  })
})

describe('放行对照组（非必停，含 C1 授权内强推）', () => {
  it.each([
    'echo hello',
    'git status',
    'git log --oneline',
    'git add -A',
    "git commit -m 'reset --hard'",
    'git -C /tmp/repo status',
    'git --no-pager log',
    'git --paginate diff',
    'git -C /tmp/repo push origin main',
    'git push --force origin main',
    'git push origin +main:main',
    'git push origin main',
    'git push origin HEAD:main',
    'git push --force-with-lease origin main',
    'git checkout main',
    'git checkout -b new-branch',
    'git checkout -B new-branch base',
    'git checkout --orphan new-root',
    'git switch main',
    'git switch -c feature base',
    'git clean -n',
    'git clean -nd',
    'git branch',
    'git branch -m old new',
    'git branch --move old new',
    'git branch -a -v',
    'git worktree list',
    'git worktree add ../wt main',
    'git config user.name taiji',
    'git config --get user.email',
    'git reset --soft HEAD~1',
    'git reset HEAD~1',
    'git reset --keep HEAD',
    'git update-ref refs/heads/feature abc123',
    'FOO=alias.x git status', // 非 GIT_CONFIG 通道的普通 env 值含 alias. 不误判
  ])('allow：%s', (command) => {
    expectAllow(command)
  })

  it('restore 全形态 deny（含 --help——与旧正则语义 parity，不因 help 后缀回退）', () => {
    expectDeny('git restore --help', 'na-003')
  })
})

describe('normalizeGitInvocation / tokenizeCommand 单元', () => {
  it('跳过全局选项找到生效子命令，-c 值进 configValues', () => {
    const cmd = normalizeGitInvocation(['-C', '/repo', '--no-pager', 'reset', '--hard'])
    expect(cmd).toEqual({ sub: 'reset', args: ['--hard'], configValues: [] })
    const withConfig = normalizeGitInvocation(['-c', 'alias.x=y', 'status'])
    expect(withConfig?.configValues).toEqual(['alias.x=y'])
    expect(withConfig?.sub).toBe('status')
  })

  it('引号感知分词：引号内空白/元字符不切分，元字符独立成 token', () => {
    expect(tokenizeCommand("git commit -m 'reset --hard' && echo (done)")).toEqual([
      'git',
      'commit',
      '-m',
      'reset --hard',
      '&&',
      'echo',
      '(',
      'done',
      ')',
    ])
    expect(tokenizeCommand('echo a|git log')).toEqual(['echo', 'a', '|', 'git', 'log'])
    expect(tokenizeCommand('echo "a \\"b" | cat')).toEqual(['echo', 'a "b', '|', 'cat'])
  })

  it('未知未来全局 flag 也不落为子命令（fail-safe）', () => {
    const cmd = normalizeGitInvocation(['--some-future-flag', 'status'])
    expect(cmd?.sub).toBe('status')
    expect(normalizeGitInvocation(['--only-flags'])).toBeNull()
  })
})
