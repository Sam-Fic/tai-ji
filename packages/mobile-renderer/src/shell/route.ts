// route.ts —— 移动壳四态路由状态机（taiji mobile v3 spec §7.1，A 级决策；r2-s1 IA 骨架重构：
// 五态收敛四态——activity 任务页删除，settings 从目的域改为 sessions 偏好子页）。
//
// 拥有面（本模块是壳层导航状态的唯一权威，App.vue / 各屏组件消费）：
//   - shellRoute：四态路由（唯一目的域 sessions + 偏好页 settings + 详情页 chat + 验身页 connect）
//   - chatFrom：chat 的来源目的域（恒 sessions——settings 不进聊天，§7.2 页面层级图）
//   - navigateRoute：唯一编程转移入口（表外转移 fail-fast throw）
//   - goBackFromDetail：UI 返回按钮出口（chat/settings 共用 = history.back()，转移由 popstate
//     单点驱动）；goBackFromChat 为兼容别名
//   - setupRouteHistory：popstate 监听装配（bootstrap 挂载后调用一次）
//
// 转移表（显式；表外转移 navigateRoute 直接 throw——编程错误立即暴露，不静默吞）：
//   同态重复            → 幂等 no-op
//   任意 → connect      → 合法（验身失效驱动；connect 态不写历史，§7.1）
//   connect → sessions  → 合法（验身成功驱动；connect 无目的地可言，统一回初始目的域）
//   connect → 其他      → 表外 throw
//   sessions → chat     → 合法（页头进入聊天，history.pushState 写历史条目）
//   sessions → settings → 合法（页头设置入口，history.pushState 写历史条目——与 chat 同构，
//                         保证系统返回/侧滑/返回键关闭设置与关闭聊天行为一致，§7.1 规则 2）
//   sessions → sessions → 同态幂等
//   chat/settings → *   → 表外 throw（编程直呼禁入；退出只能走 popstate 路径（goBackFromDetail /
//                         系统侧滑 / Android 返回键）或验身失效 → connect，保证历史栈与路由
//                         状态一致——详情条目退出即消费，不残留）
//
// 历史栈纪律：栈里只会出现 chat 与 settings 两类条目（pushState 唯一写点，state 带 shellRoute
// 标记）。popstate 到达时按当前态配对消费：chat 态回 chatFrom；settings 态回 sessions；非详情
// 态收到 popstate = 栈与状态失配（编程错误或系统事件噪声），console.error 留痕不转移
// （fail-visible——生产壳 throw 会白屏，可见错误 + 保持现状是该失配的安全侧）。
//
// 依赖方向：本模块不 import connection-view / bootstrap（连接态 → 路由的驱动接线在
// App.vue watch 段）；route 是导航域，connection-view 是连接装配域，二者正交。

import { ref, type Ref } from 'vue'

/** 壳层四态路由（spec §7.1）：唯一目的域 + 设置偏好页 + 聊天详情页 + 验身页 */
export type ShellRoute = 'sessions' | 'settings' | 'chat' | 'connect'

/** 聊天的合法来源（spec §7.2 层级图：chat 只从 sessions 进） */
export type ChatSourceDomain = Exclude<ShellRoute, 'chat' | 'connect'>

/** 目的域清单（唯一目的域；转移表判定与页面层级图的同一清单——单一来源） */
const DESTINATION_DOMAINS: readonly ChatSourceDomain[] = ['sessions']

// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态）：壳层路由四态（App 消费）
export const shellRoute: Ref<ShellRoute> = ref('connect')

// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态）：chat 来源目的域（非 chat 态恒 null）
export const chatFrom: Ref<ChatSourceDomain | null> = ref(null)

function isDestinationDomain(route: ShellRoute): route is ChatSourceDomain {
  return (DESTINATION_DOMAINS as readonly string[]).includes(route)
}

/** 转移表判定（同态幂等在 navigateRoute 入口先行短路，不进本表） */
function isTransitionAllowed(from: ShellRoute, to: ShellRoute): boolean {
  if (to === 'connect') return true
  if (from === 'connect') return to === 'sessions'
  if (from === 'chat' || from === 'settings') return false
  // 此处 from 必为目的域 sessions：进详情页或切目的域（sessions 幂等已入口短路，此处闭合判定）
  return isDestinationDomain(to) || to === 'chat' || to === 'settings'
}

/**
 * 唯一编程转移入口。表外转移 throw（fail-fast，§7.1 状态机纪律）：
 * 调用方传出不合法的 from → to 组合说明接线错误，静默吞会把导航 bug 藏成「点不动」。
 */
export function navigateRoute(to: ShellRoute): void {
  const from = shellRoute.value
  if (from === to) return
  if (!isTransitionAllowed(from, to)) {
    throw new Error(`[route] 表外转移被拒绝: ${from} → ${to}`)
  }
  applyTransition(to)
}

/** 转移执行（历史写点唯一：目的域 → chat/settings 各写一条带标记的历史条目；connect 不写历史） */
function applyTransition(to: ShellRoute): void {
  const from = shellRoute.value
  if (to === 'chat') {
    // from 必是目的域（转移表已判定）；chatFrom 记录返回目标
    chatFrom.value = from as ChatSourceDomain
  }
  if (to === 'chat' || to === 'settings') {
    history.pushState({ shellRoute: to }, '')
  }
  shellRoute.value = to
}

/**
 * UI 返回出口（聊天/设置页顶部返回按钮消费）：显式走 history.back()，让 popstate 成为
 * 详情退出的单点转移驱动——UI 直呼 navigateRoute 会绕过历史栈（栈里残留条目，用户随后按
 * 系统返回又回到已退出的页面）。
 */
export function goBackFromDetail(): void {
  if (shellRoute.value !== 'chat' && shellRoute.value !== 'settings') return
  history.back()
}

/** 兼容别名（ChatScreen 页头返回既有消费点；语义 = goBackFromDetail 的 chat 分支） */
export const goBackFromChat = goBackFromDetail

/** popstate 转移：按当前态配对消费历史条目（chat → 回来源；settings → 回 sessions）；其余 fail-visible */
function onPopstate(): void {
  if (shellRoute.value === 'chat') {
    const source = chatFrom.value
    if (source === null) {
      console.error('[route] popstate 到达但 chatFrom 缺失——无法定位返回目标，忽略本次事件')
      return
    }
    shellRoute.value = source
    chatFrom.value = null
    return
  }
  if (shellRoute.value === 'settings') {
    shellRoute.value = 'sessions'
    return
  }
  console.error(`[route] popstate 在非详情态到达（${shellRoute.value}）——历史栈与路由状态失配，忽略本次事件`)
}

/** popstate 监听装配（bootstrap 挂载后调用一次；重复装配由守卫拦截——单例语义） */
export function setupRouteHistory(): void {
  window.removeEventListener('popstate', onPopstate)
  window.addEventListener('popstate', onPopstate)
}

/**
 * 测试复位（生产代码禁止消费；命名即用途）：路由状态与历史监听归零——模块级单例 ref
 * 跨测试泄漏由各测试文件 beforeEach 调用本函数消除。
 */
export function resetRouteForTesting(): void {
  shellRoute.value = 'connect'
  chatFrom.value = null
  window.removeEventListener('popstate', onPopstate)
}
