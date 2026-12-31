import { ref, watch } from 'vue'
import { getState } from '@taiji/core'

export const RECONNECT_BASE_DELAY_MS = 1_000
export const RECONNECT_MAX_DELAY_MS = 8_000
export const RECONNECT_BACKOFF_FACTOR = 2

// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态：升级触发会话态 + 循环观测面，登记见 data-source-registry.md §4 ⑧ unified-update-domain 补登段）
export const upgradeInFlight = ref(false)

// taste:allow-no-data-owner W24-EX-B（同上条登记：循环观测面 ref）
export const reconnectAttempts = ref(0)

// taste:allow-no-data-owner W24-EX-B（同上条登记：循环观测面 ref）
export const reconnectNextDelayMs = ref(RECONNECT_BASE_DELAY_MS)

export interface UpgradeReconnectDeps { // oe-exempt:20261229:framework:bootstrap 装配注入缝——retryConnection 注入避免 upgrade-reconnect ↔ connection-view 循环 import（单向依赖）
  retryConnection(): Promise<void>
}

let retryConnectionFn: UpgradeReconnectDeps['retryConnection'] | null = null
let loopRunning = false
let setupDone = false

export function armUpgradeInFlight(): void {
  upgradeInFlight.value = true
}

export function disarmUpgradeInFlight(): void {
  upgradeInFlight.value = false
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function runReconnectLoop(): Promise<void> {
  loopRunning = true
  let nextDelay = RECONNECT_BASE_DELAY_MS
  reconnectNextDelayMs.value = nextDelay
  try {
    while (upgradeInFlight.value) {
      await delay(nextDelay)
      if (!upgradeInFlight.value) return
      reconnectAttempts.value += 1
      const retry = retryConnectionFn
      if (retry) {
        try {
          await retry()
        } catch (e) {
          // best-effort 重试降级：编排提交失败不中止循环，等下一拍退避重试（失败已留痕，唯一退出 = 改位清位）
          console.warn('[upgrade-reconnect] retry attempt failed:', e)
        }
      }
      // 降级策略（best-effort 重试）：编排提交失败不中止循环，等下一拍退避重试——
      // 失败已 console.warn 显式留痕，循环唯一退出条件 = 改位清位（ADR-0190 无判死分支）
      if (getState().value === 'connected') return
      nextDelay = Math.min(nextDelay * RECONNECT_BACKOFF_FACTOR, RECONNECT_MAX_DELAY_MS)
      reconnectNextDelayMs.value = nextDelay
    }
  } finally {
    loopRunning = false
  }
}

function noteConnectionLost(): void {
  if (!upgradeInFlight.value) return
  if (loopRunning) return
  void runReconnectLoop()
}

export function resetUpgradeReconnectForTest(deps?: UpgradeReconnectDeps): void {
  upgradeInFlight.value = false
  reconnectAttempts.value = 0
  reconnectNextDelayMs.value = RECONNECT_BASE_DELAY_MS
  loopRunning = false
  retryConnectionFn = deps?.retryConnection ?? null
}

export function setupUpgradeReconnect(deps: UpgradeReconnectDeps): void {
  if (setupDone) return
  setupDone = true
  retryConnectionFn = deps.retryConnection
  watch(
    getState(),
    (s, prev) => {
      if (prev === 'connected' && s !== 'connected') {
        noteConnectionLost()
        return
      }
      if (s === 'connected' && upgradeInFlight.value) {
        upgradeInFlight.value = false
      }
    },
  )
}
