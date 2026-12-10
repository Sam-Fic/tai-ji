/**
 * parseSubagentDirective 单测（composer 四符号 @ 定向对话，PR #191）。
 *
 * 覆盖：SUBAGENT_DIRECTIVE_CUSTOM_TYPE / PI_RESPAWN_NOTICE_CUSTOM_TYPE 两个
 * SSOT 值锁定 + 防御性解析器全分支——
 * 合法输入全字段 / details 缺 subagentId、slug、direction 非 'user' / details 为
 * null、undefined、数组、原始类型 / content 非 string 时 text 归空串。
 * 消费点（runtime live 广播、reload display 覆写、renderer 定向气泡）共用此
 * 单点解析，live ≡ reload 字段一致性构造性成立（关键规则 9）。
 *
 * 并入来源（test-growth files 棘轮并簇）：contract-consumers（schema 驱动通知消费器
 * parseBgNotifyDetails / parseWorkflowResultNotify / parseManagedSessionNotify，3 例）。
 * 零 vi.mock 注册，无互斥冲突。
 *
 * 运行：cd packages/shared && npx vitest run src/__tests__/message.test.ts
 */
import { describe, it, expect } from 'vitest'
import {
  MSG_ID_TAG_RE,
  isMessageClientUuid,
  COMPLETE_NOTIFY_CUSTOM_TYPES,
  PI_RESPAWN_NOTICE_CUSTOM_TYPE,
  SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
  SUBAGENT_DIRECTIVE_CUSTOM_TYPE,
  decodeNewlineEscapes,
  parseBgNotifyDetails,
  parseCrossSessionSendDetails,
  parseManagedSessionNotify,
  parseRespawnNoticeVariant,
  parseSubagentDirective,
  parseWorkflowResultNotify,
  resolveNoticeDisplay,
} from '../message'

describe('COMPLETE_NOTIFY_CUSTOM_TYPES SSOT', () => {
  it('三成员精确锁定（notify-once D9 渲染接入点①：managed-session-notify 追加——少员 = 通知被 Turn 渲染层静默吞掉，多员 = 误藏正常消息）', () => {
    expect(COMPLETE_NOTIFY_CUSTOM_TYPES).toEqual(
      new Set(['subagent-bg-notify', 'workflow-result', 'managed-session-notify']),
    )
  })
})

describe('SUBAGENT_DIRECTIVE_CUSTOM_TYPE SSOT', () => {
  it('常量值锁定为 subagent-directive（与 extension 端写入字符串一致，防改名漂移）', () => {
    expect(SUBAGENT_DIRECTIVE_CUSTOM_TYPE).toBe('subagent-directive')
  })
})

describe('PI_RESPAWN_NOTICE_CUSTOM_TYPE SSOT', () => {
  it('常量值锁定为 pi-respawn-notice（core 写入方与 ui 渲染分支共用，防字面量漂移）', () => {
    expect(PI_RESPAWN_NOTICE_CUSTOM_TYPE).toBe('pi-respawn-notice')
  })
})

describe('parseRespawnNoticeVariant 防御性解析', () => {
  it('合法 details：variant 字段命中两形态之一原样返回', () => {
    expect(parseRespawnNoticeVariant({ variant: 'restored' })).toBe('restored')
    expect(parseRespawnNoticeVariant({ variant: 'restoreFailed' })).toBe('restoreFailed')
  })

  it('details 非对象形态（null / undefined / 数组 / 原始类型）→ null（消费侧降级不崩溃）', () => {
    expect(parseRespawnNoticeVariant(null)).toBeNull()
    expect(parseRespawnNoticeVariant(undefined)).toBeNull()
    expect(parseRespawnNoticeVariant([{ variant: 'restored' }])).toBeNull()
    expect(parseRespawnNoticeVariant('restored')).toBeNull()
    expect(parseRespawnNoticeVariant(42)).toBeNull()
  })

  it('variant 非法值 / 缺失 → null', () => {
    expect(parseRespawnNoticeVariant({})).toBeNull()
    expect(parseRespawnNoticeVariant({ variant: 'unknown' })).toBeNull()
    expect(parseRespawnNoticeVariant({ variant: null })).toBeNull()
  })
})

describe('parseSubagentDirective 合法输入', () => {
  it('全字段解析：content + details → SubagentDirectiveData', () => {
    expect(
      parseSubagentDirective('看下构建结果', { subagentId: 'bg-build-1', slug: 'build-api', direction: 'user' }),
    ).toEqual({
      subagentId: 'bg-build-1',
      slug: 'build-api',
      direction: 'user',
      text: '看下构建结果',
    })
  })

  it('query 段含空格的定向文本原样保留（content 是全文原文，不做 trim）', () => {
    const parsed = parseSubagentDirective('请 继续 重试 ', { subagentId: 'a', slug: 'b', direction: 'user' })
    expect(parsed?.text).toBe('请 继续 重试 ')
  })

  it('details 携带多余字段时忽略（只取契约内四字段）', () => {
    const parsed = parseSubagentDirective('hi', {
      subagentId: 'a',
      slug: 'b',
      direction: 'user',
      extra: 'noise',
    })
    expect(parsed).toEqual({ subagentId: 'a', slug: 'b', direction: 'user', text: 'hi' })
  })
})

describe('parseSubagentDirective details 异常 → null（消费侧降级不崩溃）', () => {
  it('details 为 null → null', () => {
    expect(parseSubagentDirective('hi', null)).toBeNull()
  })

  it('details 为 undefined → null', () => {
    expect(parseSubagentDirective('hi', undefined)).toBeNull()
  })

  it('details 为数组 → null（数组是 object，须显式排除）', () => {
    expect(parseSubagentDirective('hi', [{ subagentId: 'a', slug: 'b', direction: 'user' }])).toBeNull()
  })

  it('details 为原始类型（string/number）→ null', () => {
    expect(parseSubagentDirective('hi', 'subagent-directive')).toBeNull()
    expect(parseSubagentDirective('hi', 42)).toBeNull()
  })

  it('details 缺 subagentId → null', () => {
    expect(parseSubagentDirective('hi', { slug: 'b', direction: 'user' })).toBeNull()
  })

  it('details.subagentId 非 string → null', () => {
    expect(parseSubagentDirective('hi', { subagentId: 123, slug: 'b', direction: 'user' })).toBeNull()
  })

  it('details 缺 slug → null', () => {
    expect(parseSubagentDirective('hi', { subagentId: 'a', direction: 'user' })).toBeNull()
  })

  it('details.slug 非 string → null', () => {
    expect(parseSubagentDirective('hi', { subagentId: 'a', slug: null, direction: 'user' })).toBeNull()
  })

  it('details.direction 非 user（如 agent / 缺失）→ null', () => {
    expect(parseSubagentDirective('hi', { subagentId: 'a', slug: 'b', direction: 'agent' })).toBeNull()
    expect(parseSubagentDirective('hi', { subagentId: 'a', slug: 'b' })).toBeNull()
  })
})

describe('parseSubagentDirective content 非 string → text 归空串', () => {
  it('content 为 undefined / number / 数组：details 有效则仍返回（气泡携带去向信息，text 空串）', () => {
    const expected = { subagentId: 'a', slug: 'b', direction: 'user' as const, text: '' }
    expect(parseSubagentDirective(undefined, { subagentId: 'a', slug: 'b', direction: 'user' })).toEqual(expected)
    expect(parseSubagentDirective(100, { subagentId: 'a', slug: 'b', direction: 'user' })).toEqual(expected)
    expect(
      parseSubagentDirective([{ type: 'text', text: 'hi' }], { subagentId: 'a', slug: 'b', direction: 'user' }),
    ).toEqual(expected)
  })

  it('content 异常 + details 异常 → 以 details 判定为准返回 null', () => {
    expect(parseSubagentDirective(undefined, null)).toBeNull()
    expect(parseSubagentDirective(100, { subagentId: 'a', slug: 'b', direction: 'agent' })).toBeNull()
  })
})

describe('MSG_ID_TAG_RE 双形态匹配（投递身份标记 SSOT）', () => {
  const bare = '0a1b2c3d-11e2-42f3-8a44-556677889900'

  it('裸 uuid 形态：命中且捕获组 1 缺省、组 2 = 裸 uuid', () => {
    const m = MSG_ID_TAG_RE.exec(`prefix <!--taiji:msg:${bare}--> suffix`)
    expect(m).not.toBeNull()
    expect(m![1]).toBeUndefined()
    expect(m![2]).toBe(bare)
  })

  it('u- 前缀形态：捕获组 1 = u-、组 2 = 裸 uuid（同 clientUuid 双形态收尾）', () => {
    const m = MSG_ID_TAG_RE.exec(`<!--taiji:msg:u-${bare}-->`)
    expect(m![1]).toBe('u-')
    expect(m![2]).toBe(bare)
  })

  it('大写十六进制命中（i 旗标等价覆盖，消费方 toLowerCase 归一）', () => {
    expect(MSG_ID_TAG_RE.test(`<!--taiji:msg:${bare.toUpperCase()}-->`)).toBe(true)
  })

  it('内核收养条目 m- 形态：命中且组 2 = 完整收养 id（2026-10-03 D3 A8 归因补齐——外部 message.send 无 clientUuid 提交的回执标记，消费端此前构造性 miss 致观看端 live 不入流）', () => {
    const adopted = 'm-mustgqln-3'
    const m = MSG_ID_TAG_RE.exec(`text\n<!--taiji:msg:${adopted}-->`)
    expect(m).not.toBeNull()
    expect(m![1]).toBeUndefined()
    expect(m![2]).toBe(adopted)
  })

  it('m- 形态结构性不与 u- 前缀分支混淆（收养 id 无 u- 前缀，组 1 恒缺省）', () => {
    expect(MSG_ID_TAG_RE.exec('<!--taiji:msg:m-musrei5r-1-->')?.[1]).toBeUndefined()
  })

  it('非标记文本 / 非 uuid 形状 → 不命中', () => {
    expect(MSG_ID_TAG_RE.test('plain text without marker')).toBe(false)
    expect(MSG_ID_TAG_RE.test('<!--taiji:msg:not-a-uuid-->')).toBe(false)
    expect(MSG_ID_TAG_RE.test('<!--taiji:msg:0a1b2c3d-11e2-42f3-8a44-55667788990-->')).toBe(false)
  })

  it('/i 无 lastIndex 状态：模块级单例连续 exec 同输入结果恒定', () => {
    const text = `<!--taiji:msg:${bare}-->`
    expect(MSG_ID_TAG_RE.exec(text)?.[2]).toBe(bare)
    expect(MSG_ID_TAG_RE.exec(text)?.[2]).toBe(bare)
  })
})

describe('decodeNewlineEscapes（与 runtime encodeDirectiveText 互逆）', () => {
  // 与 runtime session-records.ts encodeDirectiveText 逐字同型的镜像（shared 不依赖 runtime），
  // 互逆性以此为往返基准。
  const encodeDirectiveText = (text: string): string =>
    text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')

  it('字面 \\n → 真实换行；字面 \\\\ → 单反斜杠', () => {
    expect(decodeNewlineEscapes('a\\nb')).toBe('a\nb')
    expect(decodeNewlineEscapes('a\\\\b')).toBe('a\\b')
  })

  it('单次遍历优先匹配两反斜杠：字面「反斜杠+n」不被误解码为换行（路径 C:\\new 场景）', () => {
    expect(decodeNewlineEscapes('C:\\\\new')).toBe('C:\\new')
    expect(decodeNewlineEscapes('a\\nb')).not.toBe('a\\nb')
  })

  it('互逆性：decode(encode(s)) === s 对转义敏感样本恒成立', () => {
    const samples = [
      'plain',
      'multi\nline\ntext',
      'windows path C:\\new\\thing',
      'trailing backslash \\',
      'backslash-n literal \\n inside',
      '\\\\n doubled backslash then n',
      '换行\n与反斜杠\\混合',
      '',
    ]
    for (const s of samples) {
      expect(decodeNewlineEscapes(encodeDirectiveText(s))).toBe(s)
    }
  })
})

describe('resolveNoticeDisplay（系统消息可见性唯一判别点）', () => {
  /**
   * 这几组用例守的是「三处各自覆写」被收敛成一个函数后的行为，
   * 判据来源 = extension-protocol system-notices 登记表。
   * channel 参数区分派生链路（live = core reducer 实时入流 / reload = runtime 历史映射）。
   */
  it('结果语义（audience=result）恒隐藏：pi 持久化了 display:true 也判 false', () => {
    // subagent-bg-notify 的用户可见形态是 core 折叠聚合行，原始行必须退场
    expect(resolveNoticeDisplay('subagent-bg-notify', true, undefined, 'live')).toBe(false)
    expect(resolveNoticeDisplay('workflow-result', true, undefined, 'reload')).toBe(false)
    expect(resolveNoticeDisplay('managed-session-notify', undefined, undefined, 'reload')).toBe(false)
  })

  it('user 行按登记值可见；agent 行按登记值隐藏（不随持久化值翻转）', () => {
    expect(resolveNoticeDisplay('smart-context', false, { source: 'threshold-reminder' }, 'live')).toBe(true)
    expect(resolveNoticeDisplay('background-bash', false, undefined, 'reload')).toBe(true)
    expect(resolveNoticeDisplay('smart-context', true, { source: 'agent-threshold-reminder' }, 'reload')).toBe(false)
  })

  it('subagent-directive 需要 details 可解析才可见（畸形载荷降级隐藏，与 live 侧解析失败不广播对称）', () => {
    const ok = { subagentId: 'rec-1', slug: 'build', direction: 'user' }
    expect(resolveNoticeDisplay('subagent-directive', false, ok, 'reload')).toBe(true)
    expect(resolveNoticeDisplay('subagent-directive', false, { slug: 'build' }, 'reload')).toBe(false)
    expect(resolveNoticeDisplay('subagent-directive', false, undefined, 'reload')).toBe(false)
  })

  it('subagent-directive 覆写只在 reload 链路：live 原样返回持久化值（MF-6 双气泡回归锁）', () => {
    const ok = { subagentId: 'rec-1', slug: 'build', direction: 'user' }
    // live：写侧（extension emitSubagentDirective）落 display:false，本点不放行——可见气泡
    // 由 renderer 消费 subagent.directive 广播后 overlay 插入（store.appendSubagentDirective），
    // 此处再放行就会为同一事实开出第二条可见通路（U2c 契约）
    expect(resolveNoticeDisplay('subagent-directive', false, ok, 'live')).toBe(false)
    // live：持久化值异常时同样不接管（覆写权归 reload，本链路只做透传）
    expect(resolveNoticeDisplay('subagent-directive', true, ok, 'live')).toBe(true)
    expect(resolveNoticeDisplay('subagent-directive', undefined, ok, 'live')).toBeUndefined()
    // 对照：同一 entry 走 reload → 覆写为可见（解析成功才放行）
    expect(resolveNoticeDisplay('subagent-directive', false, ok, 'reload')).toBe(true)
  })

  it('其余分支与链路无关：同一 entry 在 live 与 reload 得到同一 display', () => {
    expect(resolveNoticeDisplay('subagent-bg-notify', true, undefined, 'live'))
      .toBe(resolveNoticeDisplay('subagent-bg-notify', true, undefined, 'reload'))
    expect(resolveNoticeDisplay('smart-context', false, { source: 'threshold-reminder' }, 'live'))
      .toBe(resolveNoticeDisplay('smart-context', false, { source: 'threshold-reminder' }, 'reload'))
  })

  it('未登记 customType 回退持久化值（第三方扩展不被强行改写可见性）', () => {
    expect(resolveNoticeDisplay('third-party-notice', true, undefined, 'live')).toBe(true)
    expect(resolveNoticeDisplay('third-party-notice', false, undefined, 'reload')).toBe(false)
    expect(resolveNoticeDisplay('third-party-notice', undefined, undefined, 'reload')).toBeUndefined()
  })
})

describe('isMessageClientUuid（消息身份谓词，P-06-03 wave-2.5）', () => {
  const GOOD = 'u-aaaaaaa1-1111-4111-8111-111111111111'
  it('合法集 = u- + 小写规范 8-4-4-4-12（文法与 MSG_ID_UUID_SEGMENT 单点同源）', () => {
    expect(isMessageClientUuid(GOOD)).toBe(true)
    expect(isMessageClientUuid(`u-${'0123456789abcdef'.repeat(2).slice(0, 32)}`)).toBe(false)
  })
  it('非法形态全闭集拒绝（非 string / 空段 / 大写 hex / 缺前缀 / 裸 uuid / 超长 / 收养 id）', () => {
    const bad: unknown[] = [
      undefined, null, 42, {},
      '', 'u-', 'u-AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',
      'aaaaaaa1-1111-4111-8111-111111111111',
      'u-aaaaaaa1-1111-4111-8111-1111111111',
      'u-aaaaaaa1-1111-4111-8111-1111111111111',
      'u-zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz',
      'm-abc123-1',
    ]
    for (const v of bad) expect(isMessageClientUuid(v), String(v)).toBe(false)
  })
  it('正则全串锚定（^…$，无旗标——部分匹配与隐式转换不误放行；经导出谓词验证，正则本体不导出）', () => {
    expect(isMessageClientUuid(`x${GOOD}`)).toBe(false)
    expect(isMessageClientUuid(`${GOOD}x`)).toBe(false)
    expect(isMessageClientUuid(` ${GOOD} `)).toBe(false)
  })
})

// ── schema 驱动通知消费器（并入自 contract-consumers.test.ts）──────────────

const bg = { id: 'a', status: 'closed', agent: 'x', startedAt: 1, closedReason: 'gc' }

describe('schema-driven notification consumers', () => {
  it('keeps legacy enums, optional-field leniency and deterministic property order', () => {
    const parsed = parseBgNotifyDetails({ notifyId: 'n', round: 1, outcome: 'completed', closedReason: 'gc', endedAt: 2, agent: 'x', status: 'done', id: 'a', startedAt: 1, unknown: true })
    expect(parsed).toEqual({ id: 'a', status: 'done', agent: 'x', startedAt: 1, endedAt: 2, closedReason: 'gc', outcome: 'completed', round: 1, notifyId: 'n' })
    expect(Object.keys(parsed!)).toEqual(['id', 'status', 'agent', 'startedAt', 'endedAt', 'closedReason', 'outcome', 'round', 'notifyId'])
    expect(parseBgNotifyDetails({ ...bg, endedAt: 'bad' })).toEqual(bg)
    const current = parseBgNotifyDetails({ ...bg, sessionFile: '/tmp/session.jsonl', epoch: 2, totalRounds: 3, lastRoundStopReason: 'stop' })
    expect(current).toMatchObject({ sessionFile: '/tmp/session.jsonl', epoch: 2, totalRounds: 3, lastRoundStopReason: 'stop' })
    expect(parseBgNotifyDetails({ ...bg, status: 'paused' })).toBeNull()
    expect(parseBgNotifyDetails({ ...bg, id: '' })).toBeNull()
  })

  it('filters invalid batch members without rejecting valid members', () => {
    expect(parseBgNotifyDetails({ batch: true, items: [bg, { ...bg, id: '' }, { ...bg, id: 'b' }] })).toEqual({ batch: true, items: [bg, { ...bg, id: 'b' }] })
  })

  it('keeps workflow legacy reason fallback and managed status fallback', () => {
    expect(parseWorkflowResultNotify({ runId: 'r', reason: 'future', __gui__: {} })).toEqual({ runId: 'r', outcome: 'neutral' })
    expect(parseManagedSessionNotify({ notifyId: 'n', status: 'completed' })).toEqual({ notifyId: 'n', outcome: 'success' })
    expect(parseManagedSessionNotify({ notifyId: '', status: 'completed' })).toBeNull()
  })
})

describe('parseCrossSessionSendDetails（跨会话 agent 文本 details 防御性解析）', () => {
  // 八字段形态照 extension-protocol CrossSessionSendSchema（7 required literal/串 + 1 可选 sourceLabel）
  const baseCrossSendDetails = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    schemaVersion: 1,
    kind: 'agent-cross-session-send',
    sourceSessionId: 'src-s1',
    sourceLabel: '来源会话标签',
    sourceKind: 'agent',
    targetSessionId: 'tgt-s2',
    deliveryId: 'dv-1',
    sentAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  })

  it('customType SSOT re-export 值锁定（写侧 / UI / 测试共用同一身份）', () => {
    expect(SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE).toBe('session-manager:cross-session-send')
  })

  it('合法全字段：八字段原样投影（含 sourceLabel）', () => {
    expect(parseCrossSessionSendDetails(baseCrossSendDetails())).toEqual(baseCrossSendDetails())
  })

  it('缺可选 sourceLabel：投影不含该键（UI 走短 id 回退，不造空串）', () => {
    const details = baseCrossSendDetails()
    delete details.sourceLabel
    const parsed = parseCrossSessionSendDetails(details)
    expect(parsed).toEqual(details)
    expect(parsed).not.toHaveProperty('sourceLabel')
  })

  it('可选 sourceLabel 非法（非 string）：丢该字段，其余字段照常投影', () => {
    const parsed = parseCrossSessionSendDetails(baseCrossSendDetails({ sourceLabel: 42 }))
    expect(parsed).not.toHaveProperty('sourceLabel')
    const withoutLabel = baseCrossSendDetails()
    delete withoutLabel.sourceLabel
    expect(parsed).toEqual(withoutLabel)
  })

  it('未知键剥离：schema 外字段不进投影（消费方不读到漂移字段）', () => {
    const parsed = parseCrossSessionSendDetails(baseCrossSendDetails({ extraField: 'drift' }))
    expect(parsed).toEqual(baseCrossSendDetails())
  })

  it('非 object（null / 数组 / 字符串 / 数字）→ null', () => {
    expect(parseCrossSessionSendDetails(null)).toBeNull()
    expect(parseCrossSessionSendDetails([baseCrossSendDetails()])).toBeNull()
    expect(parseCrossSessionSendDetails('cross-send')).toBeNull()
    expect(parseCrossSessionSendDetails(42)).toBeNull()
  })

  it('必需字段缺失（无 deliveryId）→ null', () => {
    const details = baseCrossSendDetails()
    delete details.deliveryId
    expect(parseCrossSessionSendDetails(details)).toBeNull()
  })

  it('literal 违规（schemaVersion ≠ 1 / kind 别值 / sourceKind 别值）→ null', () => {
    expect(parseCrossSessionSendDetails(baseCrossSendDetails({ schemaVersion: 2 }))).toBeNull()
    expect(parseCrossSessionSendDetails(baseCrossSendDetails({ kind: 'other-kind' }))).toBeNull()
    expect(parseCrossSessionSendDetails(baseCrossSendDetails({ sourceKind: 'user' }))).toBeNull()
  })

  it('必需 string 字段非法（空串 / 非串）→ null', () => {
    expect(parseCrossSessionSendDetails(baseCrossSendDetails({ targetSessionId: '' }))).toBeNull()
    expect(parseCrossSessionSendDetails(baseCrossSendDetails({ sourceSessionId: 7 }))).toBeNull()
  })
})
