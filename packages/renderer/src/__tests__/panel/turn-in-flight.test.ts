// @vitest-environment node
/**
 * useTurnInFlight 单测——折叠门的会话级输入（chat-turn-fold 2026-12-01 裁决 + turn 内压缩分支）。
 *
 * 覆盖：
 * - 基线相位集合成员判定：streaming（生成中）→ true；无信号 idle / sessionId 缺省 → false
 * - turn 内压缩分支（ADR-0201 回归修复）：derivedStatus=compacting ∧ occupancy turn ∈
 *   生成档（dispatching/generating，threshold 压缩挤在回合生成中途）→ true（回合未落成，
 *   折叠门保持展开）；turn=idle（手动 /compact）/ settling（settling+overflow，与
 *   composer-shell stop-target 压缩语义同口径）→ false（落成后压缩照常折叠）
 * - 压缩落成翻转：generating+compacting（true）→ turn=idle（false）
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/panel/turn-in-flight.test.ts
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { computed, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useChatStore } from '@/stores/chat'
import { useTurnInFlight } from '@/composables/panel/useSessionActive'
import { invalidateStatusCache } from '@/composables/features/chat/useSessionDerivations'
import type { SessionOccupancyState } from '@taiji/core'

type ChatStore = ReturnType<typeof useChatStore>

function setOccupancy(chat: ChatStore, sid: string, turn: SessionOccupancyState['turn'], compacting = false) {
  chat.setOccupancy(sid, { turn, compacting, bash: false })
}

beforeEach(() => {
  setActivePinia(createPinia())
  // derivedStatus 的模块级 computed 缓存跨 pinia 残留，逐用例清（同 session-active-state.test.ts 前置）
  invalidateStatusCache()
})

function mountTurnInFlight(sid: string | null) {
  return useTurnInFlight(ref(sid), computed(() => false))
}

describe('基线相位（core TURN_IN_FLIGHT_STATUSES 集合成员判定）', () => {
  it('streaming（message_start 生成实体在）→ true', () => {
    const chat = useChatStore()
    const turnInFlight = mountTurnInFlight('s1')
    chat.applyMessageEvent('s1', {
      type: 'message.message_start',
      payload: { sessionId: 's1', messageId: 'a1' },
    })
    expect(turnInFlight.value).toBe(true)
  })

  it('无信号（occupancy 全 idle、无消息）→ false', () => {
    const turnInFlight = mountTurnInFlight('s1')
    expect(turnInFlight.value).toBe(false)
  })

  it('sessionId=null → false', () => {
    const turnInFlight = mountTurnInFlight(null)
    expect(turnInFlight.value).toBe(false)
  })
})

describe('turn 内压缩分支（compacting ∧ 回合生成档 = 回合未落成，保持展开）', () => {
  it('compacting ∧ turn=generating → true（threshold 压缩挤在回合生成中途）', () => {
    const chat = useChatStore()
    const turnInFlight = mountTurnInFlight('s1')
    setOccupancy(chat, 's1', 'generating', true)
    expect(turnInFlight.value).toBe(true)
  })

  it('compacting ∧ turn=dispatching → true（回合派发档同在飞）', () => {
    const chat = useChatStore()
    const turnInFlight = mountTurnInFlight('s1')
    setOccupancy(chat, 's1', 'dispatching', true)
    expect(turnInFlight.value).toBe(true)
  })

  it('compacting ∧ turn=idle → false（落成后压缩：手动 /compact）', () => {
    const chat = useChatStore()
    const turnInFlight = mountTurnInFlight('s1')
    setOccupancy(chat, 's1', 'idle', true)
    expect(turnInFlight.value).toBe(false)
  })

  it('compacting ∧ turn=settling → false（settling+overflow 落成后压缩；settling 非生成档，与 composer-shell stop-target 压缩语义同口径）', () => {
    const chat = useChatStore()
    const turnInFlight = mountTurnInFlight('s1')
    setOccupancy(chat, 's1', 'settling', true)
    expect(turnInFlight.value).toBe(false)
  })

  it('压缩窗关闭翻转：generating+compacting（true）→ turn=idle 落成（false）', () => {
    const chat = useChatStore()
    const turnInFlight = mountTurnInFlight('s1')
    setOccupancy(chat, 's1', 'generating', true)
    expect(turnInFlight.value).toBe(true)
    setOccupancy(chat, 's1', 'idle', true)
    expect(turnInFlight.value).toBe(false)
  })

  it('非压缩态：occupancy turn=generating → true（E3 生成档压制终态兜底——点开运行中会话即时不折，不等 message_start 回放自愈）', () => {
    const chat = useChatStore()
    const turnInFlight = mountTurnInFlight('s1')
    // turn generating 而 compacting=false、无消息 → deriveStatus occupancy 生成档覆盖返
    // streaming（T13 双分支），折叠门即时在飞（[HISTORICAL] 旧行为 done 不在飞，随 E3 翻转）
    setOccupancy(chat, 's1', 'generating', false)
    expect(turnInFlight.value).toBe(true)
    // turn=idle 后回落（生成档退出 → 终态兜底恢复 → 不在飞）
    setOccupancy(chat, 's1', 'idle', false)
    expect(turnInFlight.value).toBe(false)
  })

  it('非压缩态：turn=settling（收尾期非生成档）→ false（终态兜底照旧，deriveSessionListStatus 同口径）', () => {
    const chat = useChatStore()
    const turnInFlight = mountTurnInFlight('s1')
    setOccupancy(chat, 's1', 'settling', false)
    expect(turnInFlight.value).toBe(false)
  })
})
