/**
 * SystemNotice.vue 组件测试（U2b 定向气泡渲染 + [system-notice-rendering-upgrade U3] 增强规格
 * + [notice-family-phrase-detail 2026-09-18 方案 A] 短语优先 + 悬停详情）。
 *
 * 覆盖：
 * - subagent-directive custom message（reload 形态：role system + customType + details +
 *   display:true）→ 渲染「→ @slug：text」定向气泡 DOM（左对齐轻量样式，testid 锚定）
 * - parseSubagentDirective 返回 null（details 畸形）→ 不渲染定向气泡，降级兜底 system 行
 *   （消息不静默消失——「渲染过滤不丢消息」规则 9）
 * - respawn 提示条分支派发与降级（[u8-pi-respawn]）
 * - [U3] background-bash 结构化行三分支：details 命中（natural / timeout）/ parse null 兜底原文
 * - [U3] D3 增强规格：两端渐隐横线 / 主文案分档 / meta 钉右拆段（tokens 从文案拆出）
 * - [方案 A] 短语化：主体 = 终态短语（完成/失败/超时）+ 命令原文进悬停详情（HoverCard
 *   portal 挂 body，mouseenter + open-delay 后可及）+ chip 退役 + 长 system 原文悬停全文
 * - [chat-flow-consistency U9 / S6] 压缩行摘要悬停：compactionSummary.summary 非空挂
 *   「压缩摘要」详情（全文 + 复制）；summary 缺失不挂（无内容可显）
 *
 * 运行：cd packages/ui && TAIJI_TEST_DOMAIN=chat npx vitest run src/features/chat/__tests__/SystemNotice.test.ts（本文件登记在 domain-map.json chat 域，默认档被排除）
 */
import { describe, it, expect, vi, afterEach } from 'vitest'

// mock vue-i18n 的 useI18n：自包含 t（UI 包的 vitest.setup mock 只回 key，本文件需断言真实文案
// 形态——短语义档 / exit meta / 悬停详情标题，口径见 helpers/i18n-mock）
vi.mock('vue-i18n', async () => {
  const { i18nMock } = await import('../../../__tests__/helpers/i18n-mock')
  return i18nMock({
    'panel.message.compacted': '已压缩上下文',
    'panel.message.compactedTokens': '{tokens} tokens',
    'panel.message.branchCreated': '已创建分支（自 {from}）',
    'panel.message.branchCreatedNoFrom': '已创建分支',
    'panel.message.modelSwitchRow': '已切换模型',
    'panel.message.bashFinished': '后台命令已完成',
    'panel.message.bashFinishedFailed': '后台命令执行失败',
    'panel.message.bashTimedOut': '后台命令已超时',
    'panel.message.bashTimeout': '已超时',
    'panel.message.bashCommandLabel': '完整命令',
    'panel.message.noticeDetailLabel': '通知全文',
    'panel.message.smartContextThreshold': '上下文接近上限',
    'panel.message.smartContextThresholdLabel': '用量与建议',
    'panel.message.smartContextUsage': '触发时刻已用 {usage}（{percent}）',
    'panel.message.smartContextTierOrdinal': '已越过第 {ordinals} 档（共 {total} 档）· 阈值 {thresholds}',
    'panel.message.smartContextFiredAt': '触发 {time}',
    'panel.message.smartContextCompactionFailed': '压缩未完成',
    'panel.message.smartContextCompactionPaused': '压缩未完成，自动压缩已暂停',
    'panel.message.smartContextHalted': '已暂停',
    'panel.message.smartContextFailureLabel': '失败原因与恢复',
    'panel.message.smartContextCompactionBusy': '压缩进行中',
    'panel.message.smartContextCompactionNotStarted': '压缩未启动',
    'panel.message.smartContextGeneric': '上下文通知',
    'panel.message.crossSessionSend': '来自会话 {source} 的 agent 消息',
    'panel.message.crossSessionSendDetailLabel': '消息原文',
    'panel.message.compactionSummaryLabel': '压缩摘要',
    'common.copy': '复制',
    'common.copied': '已复制',
    'panel.message.respawnRestored': '会话引擎已从崩溃中恢复。',
    'panel.message.respawnFailed': '引擎恢复失败，点此重试或新建会话',
    'panel.message.respawnFailedHint': '多次自动恢复未成功',
    'panel.message.respawnRetry': '重试恢复',
  })
})

import { mount } from '@vue/test-utils'
import { SystemNotice } from '@taiji/ui'
import { PI_RESPAWN_NOTICE_CUSTOM_TYPE } from '@taiji/shared'
import { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import type { Message } from '@taiji/shared'

const NOW = Date.now()

/** D3 渐隐横线（两端各一条，transparent → --border-strong 18% → 82% → transparent） */
const LINE_GRADIENT_CLASS =
  'bg-[image:linear-gradient(to_right,transparent,var(--border-strong)_18%,var(--border-strong)_82%,transparent)]'

/** 构造 reload 形态的 subagent-directive Message（mapSessionEntries 覆写 display:true 后的派生视图） */
function directiveMessage(over: Partial<Message> = {}): Message {
  return {
    id: 'cm-1',
    role: 'system',
    customType: 'subagent-directive',
    content: '刚才的测试结果再展开讲讲',
    details: { subagentId: 'rec-1', slug: 'build-api', direction: 'user' },
    display: true,
    status: 'complete',
    timestamp: NOW,
    ...over,
  } as Message
}

describe('SystemNotice subagent 定向气泡（U2b）', () => {
  it('subagent-directive 消息 → 渲染「@slug：text」定向气泡 DOM（slug 高亮 + 正文可见）', () => {
    const wrapper = mount(SystemNotice, { props: { message: directiveMessage() } })
    const bubble = wrapper.find('[data-testid="subagent-directive-bubble"]')
    expect(bubble.exists()).toBe(true)
    // slug 高亮（accent 色 mono）+ 文本正文都在用户可见 DOM 中
    const slug = bubble.find('[data-testid="subagent-directive-slug"]')
    expect(slug.text()).toBe('@build-api')
    expect(slug.classes()).toContain('text-accent')
    expect(bubble.text()).toContain('刚才的测试结果再展开讲讲')
    // 定向气泡形态区别于普通 system 行（无居中两侧横线结构）
    expect(wrapper.find('.system-notice').exists()).toBe(false)
  })

  it('details 畸形（parseSubagentDirective null）→ 不渲染定向气泡，降级兜底 system 行', () => {
    const wrapper = mount(SystemNotice, {
      props: {
        message: directiveMessage({ details: { subagentId: 123 }, content: '畸形留痕' }),
      },
    })
    expect(wrapper.find('[data-testid="subagent-directive-bubble"]').exists()).toBe(false)
    // 兜底 system 行仍可见（消息不静默消失）：居中行 + content 文本
    const fallback = wrapper.find('.system-notice')
    expect(fallback.exists()).toBe(true)
    expect(fallback.text()).toContain('畸形留痕')
  })

  it('content 空串（防御场景：parse 契约「content 非 string 时 text 归空串」的合法对应态）→ 气泡仍渲染，携带 @slug 去向', () => {
    const wrapper = mount(SystemNotice, {
      props: { message: directiveMessage({ content: '' }) },
    })
    const bubble = wrapper.find('[data-testid="subagent-directive-bubble"]')
    expect(bubble.exists()).toBe(true)
    expect(bubble.find('[data-testid="subagent-directive-slug"]').text()).toBe('@build-api')
  })

  it('compactionSummary 消息 → 现有 system 行形态（回归，不进定向分支）', () => {
    const wrapper = mount(SystemNotice, {
      props: {
        message: {
          id: 'sys-1',
          role: 'system',
          content: '',
          status: 'complete',
          timestamp: NOW,
          compactionSummary: { summary: '已压缩', tokensBefore: 1000 },
        } as Message,
      },
    })
    expect(wrapper.find('[data-testid="subagent-directive-bubble"]').exists()).toBe(false)
    expect(wrapper.find('.system-notice').exists()).toBe(true)
  })
})

// ── respawn 提示条分支（[u8-pi-respawn]，D7）──────────────
//
// SystemNotice 的 v-else-if respawn 渲染分支：customType = pi-respawn-notice 且
// parseRespawnNoticeVariant(details) 可解析 → 渲染 RespawnNoticeBar（restored = T4
// 文案 / restoreFailed = 失败态 + 重试按钮，retry 事件透传壳层）；解析失败（variant
// 非法 / details 非 object）→ respawn 为 null → 降级兜底 system 行（消息不静默消失，
// subagent 定向气泡同款降级语义）。RespawnNoticeBar 本体细节由同目录
// RespawnNoticeBar.test.ts 覆盖，此处锁定 SystemNotice 的分支派发与降级契约。

/**
 * 构造 reload 形态的 pi-respawn-notice Message（chat store appendRespawnNotice 派生视图）。
 * details 放宽为 unknown：畸形载荷用例（降级分支）刻意构造契约外形态。
 */
function respawnMessage(over: Omit<Partial<Message>, 'details'> & { details?: unknown } = {}): Message {
  return {
    id: 'respawn-1',
    role: 'system',
    customType: PI_RESPAWN_NOTICE_CUSTOM_TYPE,
    content: '',
    details: { variant: 'restored' },
    display: true,
    status: 'complete',
    timestamp: NOW,
    ...over,
  } as Message
}

describe('SystemNotice respawn 提示条分支（u8-pi-respawn）', () => {
  it('pi-respawn-notice 消息（variant=restored）→ 渲染 RespawnNoticeBar，不走兜底 system 行', () => {
    const wrapper = mount(SystemNotice, { props: { message: respawnMessage() } })
    const bar = wrapper.find('[data-testid="respawn-notice-bar-slot"]')
    expect(bar.exists()).toBe(true)
    expect(bar.attributes('data-variant')).toBe('restored')
    // 恢复成功无重试按钮（手动出口仅 restoreFailed 形态）
    expect(wrapper.find('[data-testid="respawn-notice-retry"]').exists()).toBe(false)
    // 分支互斥：兜底 system 行与定向气泡均不渲染
    expect(wrapper.find('.system-notice').exists()).toBe(false)
    expect(wrapper.find('[data-testid="subagent-directive-bubble"]').exists()).toBe(false)
  })

  it('variant=restoreFailed → 失败态提示条 + 重试按钮可见，点击透传 respawnRetry（壳层接 session.restore）', async () => {
    const wrapper = mount(SystemNotice, {
      props: { message: respawnMessage({ details: { variant: 'restoreFailed' } }) },
    })
    const bar = wrapper.find('[data-testid="respawn-notice-bar-slot"]')
    expect(bar.exists()).toBe(true)
    expect(bar.attributes('data-variant')).toBe('restoreFailed')
    const btn = wrapper.find('[data-testid="respawn-notice-retry"]')
    expect(btn.exists()).toBe(true)
    await btn.trigger('click')
    expect(wrapper.emitted('respawnRetry')).toHaveLength(1)
  })

  it('variant 非法（details.variant 未知值）→ 降级兜底 system 行不抛错（消息不静默消失）', () => {
    const wrapper = mount(SystemNotice, {
      props: { message: respawnMessage({ details: { variant: 'bogus' }, content: '降级留痕' }) },
    })
    expect(wrapper.find('[data-testid="respawn-notice-bar-slot"]').exists()).toBe(false)
    const fallback = wrapper.find('.system-notice')
    expect(fallback.exists()).toBe(true)
    expect(fallback.text()).toContain('降级留痕')
  })

  it('details 非 object（损坏载荷）→ 同款降级兜底 system 行，不抛错', () => {
    const wrapper = mount(SystemNotice, {
      props: { message: respawnMessage({ details: 'corrupted', content: '损坏留痕' }) },
    })
    expect(wrapper.find('[data-testid="respawn-notice-bar-slot"]').exists()).toBe(false)
    const fallback = wrapper.find('.system-notice')
    expect(fallback.exists()).toBe(true)
    expect(fallback.text()).toContain('损坏留痕')
  })
})

// ── background-bash 结构化行（[system-notice-rendering-upgrade U3] + 方案 A 短语化）──
//
// 生产端（base-tool-enhance notify.ts）在 sendMessage 附 details（taskId / command /
// durationMs / endReason / exitCode），消费侧经 shared `parseBackgroundBashDetails`
// 单点防御解析：命中 → 终态短语主体 + exit/耗时钉右 meta + 命令原文悬停详情；
// 解析 null（旧 session 无 details / 畸形载荷）→ 兜底原文行（Archive + content 原文，
// 逐字节回到现状——content 给 LLM 接力的语义不受渲染形态影响）。

/** 构造 reload 形态的 background-bash Message（details 可覆盖为畸形/缺失形态） */
function bashMessage(over: Omit<Partial<Message>, 'details'> & { details?: unknown } = {}): Message {
  return {
    id: 'bb-1',
    role: 'system',
    customType: 'background-bash',
    content: '[background-bash] bt-3 finished (exit 0, 3m12s): pnpm test --workspace extensions',
    details: {
      taskId: 'bt-3',
      command: 'pnpm test --workspace extensions',
      durationMs: 192_000,
      endReason: 'natural',
      exitCode: 0,
    },
    display: true,
    status: 'complete',
    timestamp: NOW,
    ...over,
  } as Message
}

/**
 * 悬停详情打开（portal 挂 body，vue-test-utils 树外）：reka HoverCardTrigger 监听
 * pointerenter/focus（非 mouseenter），触发后经 vi.waitFor 轮询在 document 上查详情节点
 * （替代固定时长盲等——CPU 忙时事件循环延迟会吃掉固定余量致偶发红）。
 *
 * 正路径（详情应出现）：portal 节点出现即返回，reka open-delay（组件 150ms）+ Vue 渲染
 * 完成即可，条件成立自适应，不赌固定余量。负路径（无 detail 的行不弹面板）：waitFor
 * 回调挂「墙钟已过 260ms 观察窗」检查（> open-delay 150ms），未过窗持续重试、过窗仍无
 * 才返回 null——保持原固定等待的观察窗强度，避免负断言在 open-delay 生效前空过。
 * 预算 1000ms = 必要值：负路径观察窗 260ms 是硬下限（预算低于它则负路径结构性假红），
 * 正路径绿路空载 ~190ms / 负路径 ~316ms，余量 2-5 倍轮询轮数（interval 50ms）。
 * afterEach 兑现清理（防 portal 残留）。
 */
async function openDetailAndQuery(wrapper: { find: (sel: string) => { trigger: (ev: string) => Promise<void> } }): Promise<Element | null> {
  const startedAt = Date.now()
  await wrapper.find('[data-testid="system-notice-body"]').trigger('pointerenter')
  return vi.waitFor(
    () => {
      const detail = document.querySelector('[data-testid="system-notice-detail"]')
      if (detail) return detail
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(260)
      return null
    },
    { timeout: 1000, interval: 50 },
  )
}

describe('SystemNotice background-bash 结构化行（U3 / D2 / 方案 A）', () => {
  it('details 命中（natural / exit 0）→ 终态短语主体 + exit meta 绿档；命令不内联（悬停详情承载）', () => {
    const wrapper = mount(SystemNotice, { props: { message: bashMessage() } })
    const row = wrapper.find('.system-notice')
    expect(row.exists()).toBe(true)
    // 图标语义：SquareTerminal（accent，D2）+ 13px/stroke 2.2（D3）
    const icon = row.find('svg')
    expect(icon.classes()).toContain('lucide-square-terminal')
    expect(icon.classes()).toContain('size-[13px]')
    expect(icon.classes()).toContain('text-accent')
    expect(icon.attributes('stroke-width')).toBe('2.2')
    // 主体 = 终态短语（方案 A：不再是命令原文 mono，命令移入悬停详情）
    const body = row.find('[data-testid="system-notice-text"]')
    expect(body.text()).toBe('后台命令已完成')
    expect(body.classes()).not.toContain('font-mono')
    expect(row.text()).not.toContain('pnpm test')
    // chip 退役：短语已含「后台」语义
    expect(row.find('[data-testid="system-notice-chip"]').exists()).toBe(false)
    // 钉右 meta：exit 0 · 3m12s（成功绿）
    const meta = row.find('[data-testid="system-notice-meta"]')
    expect(meta.text()).toBe('exit 0 · 3m12s')
    expect(meta.classes()).toContain('text-success')
    // content 是写给 LLM 的协议原文，不上屏
    expect(row.text()).not.toContain('[background-bash]')
    wrapper.unmount()
  })

  it('exit ≠ 0（natural）→ 失败短语 + meta 换 warn 色（语义色只随 exit 结果走）', () => {
    const wrapper = mount(SystemNotice, {
      props: {
        message: bashMessage({
          details: { taskId: 'bt-4', command: 'pnpm vitest run', durationMs: 5000, endReason: 'natural', exitCode: 1 },
        }),
      },
    })
    expect(wrapper.find('[data-testid="system-notice-text"]').text()).toBe('后台命令执行失败')
    const meta = wrapper.find('[data-testid="system-notice-meta"]')
    expect(meta.text()).toBe('exit 1 · 5s')
    expect(meta.classes()).toContain('text-warn')
    wrapper.unmount()
  })

  it('endReason=timeout → 超时终态短语，无 meta（终态结论进短语；耗时在详情 facts）', () => {
    const wrapper = mount(SystemNotice, {
      props: {
        message: bashMessage({
          details: { taskId: 'bt-9', command: 'sleep 999', durationMs: 600_000, endReason: 'timeout', exitCode: null },
        }),
      },
    })
    expect(wrapper.find('[data-testid="system-notice-text"]').text()).toBe('后台命令已超时')
    expect(wrapper.find('[data-testid="system-notice-meta"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('解析 null（旧数据无 details）→ 兜底原文行（Info 图标 + content 原文，无 meta）', () => {
    const wrapper = mount(SystemNotice, { props: { message: bashMessage({ details: undefined }) } })
    const row = wrapper.find('.system-notice')
    expect(row.find('svg').classes()).toContain('lucide-info')
    expect(row.find('[data-testid="system-notice-text"]').text()).toBe(
      '[background-bash] bt-3 finished (exit 0, 3m12s): pnpm test --workspace extensions',
    )
    expect(row.find('[data-testid="system-notice-meta"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('details 畸形（缺 command 必需字段）→ 同款兜底原文行，不抛错', () => {
    const wrapper = mount(SystemNotice, {
      props: {
        message: bashMessage({ details: { taskId: 'bt-3', durationMs: 192_000, endReason: 'natural' } }),
      },
    })
    const row = wrapper.find('.system-notice')
    expect(row.find('[data-testid="system-notice-text"]').text()).toContain('[background-bash]')
    expect(row.find('svg').classes()).toContain('lucide-info')
    wrapper.unmount()
  })
})

// ── 悬停详情（[notice-family-phrase-detail 2026-09-18 方案 A]）──────────────
//
// 短语让出的无界载荷在 HoverCard 详情完整呈现：结构化行 = 命令原文 + facts（exit/耗时/终态）；
// 自然语言行（兜底/branch 超阈值 40 字符）= 通知全文。portal 挂 body（document 查询），
// 受控 open 由「有 detail 才打开」门控。

describe('SystemNotice 悬停详情（方案 A）', () => {
  afterEach(() => {
    // portal 残留兜底清理（unmount 正常路径已移除，防御性兜底防串测）
    document.querySelector('[data-testid="system-notice-detail"]')?.remove()
  })

  it('bash 行悬停 → 详情含完整命令 + facts（exit/耗时），可复制（clipboard 写入 + 反馈）', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const wrapper = mount(SystemNotice, { props: { message: bashMessage() } })

    const detail = await openDetailAndQuery(wrapper)
    expect(detail).not.toBeNull()
    expect(detail?.querySelector('[data-testid="system-notice-detail-body"]')?.textContent).toBe(
      'pnpm test --workspace extensions',
    )
    expect(detail?.querySelector('[data-testid="system-notice-detail-facts"]')?.textContent).toContain('exit 0')
    expect(detail?.textContent).toContain('3m12s')

    // 复制按钮：写入剪贴板 + 文案切「已复制」
    const copyBtn = detail?.querySelector<HTMLButtonElement>('[data-testid="system-notice-detail-copy"]')
    copyBtn?.click()
    await new Promise((r) => setTimeout(r, 20))
    expect(writeText).toHaveBeenCalledWith('pnpm test --workspace extensions')
    expect(document.querySelector('[data-testid="system-notice-detail-copy"]')?.textContent).toContain('已复制')
    wrapper.unmount()
  })

  it('长 system 原文（> 40 字符）→ 悬停全文详情；短文本不挂详情（行内已完整呈现）', async () => {
    const long = '流式响应中断：远程主机强制关闭了一个现有连接（ECONNRESET），已自动重试 3 次仍失败，本轮回答可能不完整'
    const wrapper = mount(SystemNotice, {
      props: { message: { id: 'sys-l', role: 'system', content: long, status: 'complete', timestamp: NOW } as Message },
    })
    const detail = await openDetailAndQuery(wrapper)
    expect(detail?.querySelector('[data-testid="system-notice-detail-body"]')?.textContent).toBe(long)
    expect(detail?.textContent).toContain('通知全文')
    wrapper.unmount()

    const short = '连接已恢复'
    const wrapper2 = mount(SystemNotice, {
      props: { message: { id: 'sys-s', role: 'system', content: short, status: 'complete', timestamp: NOW } as Message },
    })
    const detail2 = await openDetailAndQuery(wrapper2)
    expect(detail2).toBeNull()
    wrapper2.unmount()
  })

  it('无 detail 的行：受控 open 恒 false，悬停不弹面板（族「静态无交互」判据的收窄例外外）', async () => {
    // [chat-flow-consistency U9 / S6] summary 非空的压缩行已按设计挂悬停详情（压缩摘要），
    // 「无 detail 行」的现行代表形态 = summary 缺失（reducer fallback「上下文已压缩」，
    // 无内容可显不挂 detail——tech-design 产物包 chat-flow-consistency/design-special-flows.md S6 穷举表）
    const wrapper = mount(SystemNotice, {
      props: {
        message: {
          id: 'sys-c',
          role: 'system',
          content: '',
          status: 'complete',
          timestamp: NOW,
          compactionSummary: { tokensBefore: 1000 },
        } as Message,
      },
    })
    const detail = await openDetailAndQuery(wrapper)
    expect(detail).toBeNull()
    wrapper.unmount()
  })

  it('[U9/S6] 压缩行 summary 非空 → 悬停弹出「压缩摘要」详情，body = 摘要全文（可复制）', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const summary = '已完成本轮上下文压缩：保留任务目标与关键结论，丢弃中间工具输出明细'
    const wrapper = mount(SystemNotice, {
      props: {
        message: {
          id: 'sys-h',
          role: 'system',
          content: '',
          status: 'complete',
          timestamp: NOW,
          compactionSummary: { summary, tokensBefore: 1000 },
        } as Message,
      },
    })
    const detail = await openDetailAndQuery(wrapper)
    expect(detail).not.toBeNull()
    expect(detail?.querySelector('[data-testid="system-notice-detail-body"]')?.textContent).toBe(summary)
    expect(detail?.textContent).toContain('压缩摘要')
    // 行内主体短语与 meta 不受影响（S6：主体短语与 tokens meta 不变）
    expect(wrapper.find('[data-testid="system-notice-text"]').text()).toBe('已压缩上下文')
    expect(wrapper.find('[data-testid="system-notice-meta"]').text()).toBe('1K tokens')
    // 复制按钮写入摘要全文
    const copyBtn = detail?.querySelector<HTMLButtonElement>('[data-testid="system-notice-detail-copy"]')
    copyBtn?.click()
    await new Promise((r) => setTimeout(r, 20))
    expect(writeText).toHaveBeenCalledWith(summary)
    wrapper.unmount()
  })
})

// ── D3 增强规格（横线分隔行族）────────────────────────────────────────────
//
// 用户裁决的增强版（demo §1 对照定稿）：① 横线 hairline → border-strong(0.13) 两端渐隐；
// ② 主文案 text-xs/mid/400 → text-sm/fg/550；③ 图标 13px/stroke 2.2；④ meta 钉右
// （mono text-2xs/500/tabular-nums/dim）；⑤ 行距 py-1 → py-1.5。不动项：静态无交互
// （通知族二分判据）、content-col 宽度、animate-notice-in 动效、居中三段 flex 结构。
// 规格行同步修订落 DESIGN.md（U4 同 commit）。

describe('SystemNotice D3 增强规格（U3）', () => {
  /** 压缩完成行 fixture（tokens 拆段断言的主场景） */
  function compactionMessage(tokensBefore?: number): Message {
    return {
      id: 'sys-c',
      role: 'system',
      content: '',
      status: 'complete',
      timestamp: NOW,
      compactionSummary: tokensBefore === undefined ? { summary: '已压缩' } : { summary: '已压缩', tokensBefore },
    } as Message
  }

  it('横线：两端各一条 h-px flex-1，background-image 为 border-strong 18%/82% 渐隐（族规格升级）', () => {
    const wrapper = mount(SystemNotice, { props: { message: compactionMessage(1000) } })
    const lines = wrapper.findAll(`.system-notice span.h-px`)
    expect(lines).toHaveLength(2)
    for (const line of lines) {
      expect(line.classes()).toContain('flex-1')
      expect(line.classes()).toContain(LINE_GRADIENT_CLASS)
    }
  })

  it('主文案：text-sm + --fw-mid 字重 + fg 提色；静态外部行距 = 裁决三值（pt-[13px] pb-[19px]）；inline 行保持 py-1.5；动效与内容列宽度不动', () => {
    const wrapper = mount(SystemNotice, { props: { message: compactionMessage(1000) } })
    const row = wrapper.find('.system-notice')
    // 静态外部行（缺省）：demo 权威间距（margin 10/16 + 行内 padding 3px 的合成视觉值）
    expect(row.classes()).toContain('pt-[13px]')
    expect(row.classes()).toContain('pb-[19px]')
    expect(row.classes()).not.toContain('py-1.5')
    expect(row.classes()).toContain('animate-notice-in')
    expect(row.classes()).toContain('content-col')
    // 轮内 inline 行（工作态收纳通知的临时外部行）：维持现状行距
    const inlineRow = mount(SystemNotice, { props: { message: compactionMessage(1000), inline: true } }).find('.system-notice')
    expect(inlineRow.classes()).toContain('py-1.5')
    expect(inlineRow.classes()).not.toContain('pt-[13px]')
    const text = row.find('[data-testid="system-notice-text"]')
    expect(text.classes()).toEqual(
      expect.arrayContaining(['text-[length:var(--text-sm)]', '[font-weight:var(--fw-mid)]', 'text-neutral-fg']),
    )
  })

  it('压缩完成：tokens 从主文案拆出为钉右 meta（mono 2xs/500/tabular-nums/dim），主文案只剩短语', () => {
    const wrapper = mount(SystemNotice, { props: { message: compactionMessage(237_186) } })
    const text = wrapper.find('[data-testid="system-notice-text"]')
    const meta = wrapper.find('[data-testid="system-notice-meta"]')
    expect(text.text()).toBe('已压缩上下文')
    expect(meta.text()).toBe('237.2K tokens')
    expect(meta.classes()).toEqual(
      expect.arrayContaining([
        'shrink-0',
        'font-mono',
        'text-[length:var(--text-2xs)]',
        'font-medium',
        'tabular-nums',
        'text-neutral-dim',
      ]),
    )
    // 钉右语义：meta 与主文案并列（不是内嵌文案），且不被截断（shrink-0）
    expect(text.element.nextElementSibling).toBe(meta.element)
  })

  it('压缩完成无 tokensBefore（字段缺失）→ 只渲染主文案，meta 整段不渲染（不留空占位）', () => {
    const wrapper = mount(SystemNotice, { props: { message: compactionMessage() } })
    expect(wrapper.find('[data-testid="system-notice-text"]').text()).toBe('已压缩上下文')
    expect(wrapper.find('[data-testid="system-notice-meta"]').exists()).toBe(false)
  })

  it('branchSummary 行同族同规格（分支提示无 meta，主文案走 D3 档）', () => {
    const wrapper = mount(SystemNotice, {
      props: {
        message: {
          id: 'sys-b',
          role: 'system',
          content: '',
          status: 'complete',
          timestamp: NOW,
          branchSummary: { fromId: 'msg-7' },
        } as Message,
      },
    })
    const row = wrapper.find('.system-notice')
    expect(row.find('svg').classes()).toContain('lucide-git-branch')
    expect(row.find('[data-testid="system-notice-text"]').text()).toBe('已创建分支（自 msg-7）')
    expect(row.find('[data-testid="system-notice-text"]').classes()).toContain('text-[length:var(--text-sm)]')
    expect(row.find('[data-testid="system-notice-meta"]').exists()).toBe(false)
  })
})

// ── 模型切换行（chat-flow-v2 G8）──────────────────────────────────────────────
//
// resolveNotice 的 modelSwitch 分支：横线分隔行族 + box 图标（G8 原型裁决「用 box」）+
// 主体短语 + 钉右 mono meta（前 → 后模型 id，技术串不进文案键）。

function switchMessage(over: Partial<Message> = {}): Message {
  return {
    id: 'sys-sw',
    role: 'system',
    content: 'faux-1 → faux-1-b',
    status: 'complete',
    timestamp: NOW,
    modelSwitch: { provider: 'faux', modelId: 'faux-1-b', previousProvider: 'faux', previousModelId: 'faux-1' },
    ...over,
  } as Message
}

describe('SystemNotice 模型切换行（chat-flow-v2 G8）', () => {
  it('modelSwitch 消息 → box 图标 + 主体短语「已切换模型」+ meta 前 → 后模型 id', () => {
    const wrapper = mount(SystemNotice, { props: { message: switchMessage() } })
    const row = wrapper.find('.system-notice')
    expect(row.exists()).toBe(true)
    expect(row.find('svg').classes()).toContain('lucide-box')
    expect(wrapper.find('[data-testid="system-notice-text"]').text()).toBe('已切换模型')
    expect(wrapper.find('[data-testid="system-notice-meta"]').text()).toBe('faux-1 → faux-1-b')
  })

  it('meta 走等宽 mono 钉右档（前后模型 id 扫读对齐，与压缩 tokens meta 同规格）', () => {
    const wrapper = mount(SystemNotice, { props: { message: switchMessage() } })
    const meta = wrapper.find('[data-testid="system-notice-meta"]')
    expect(meta.classes()).toContain('font-mono')
    expect(meta.classes()).toContain('tabular-nums')
    expect(meta.classes()).toContain('shrink-0')
  })

  it('无切换前模型（防御形态，reducer 正常不出行）→ meta 只显新模型 id，不抛', () => {
    const wrapper = mount(SystemNotice, {
      props: { message: switchMessage({ modelSwitch: { modelId: 'faux-1' } }) },
    })
    expect(wrapper.find('[data-testid="system-notice-meta"]').text()).toBe('faux-1')
  })
})

describe('SystemNotice 模型切换行长 meta（G2-4 回归）', () => {
  it('超长前后模型串：meta 限宽截断（max-w + truncate），title 携带全文', () => {
    const longId = 'custom-provider/very-long-model-name-that-goes-on'.repeat(4)
    const wrapper = mount(SystemNotice, {
      props: { message: switchMessage({ modelSwitch: { modelId: longId, previousModelId: longId } }) },
    })
    const meta = wrapper.find('[data-testid="system-notice-meta"]')
    expect(meta.classes()).toContain('truncate')
    expect(meta.classes()).toContain('max-w-[240px]')
    expect(meta.attributes()['title']).toBe(`${longId} → ${longId}`)
  })

  it('常规长度 meta 同样带 title（原文即全文，无害）', () => {
    const wrapper = mount(SystemNotice, { props: { message: switchMessage() } })
    expect(wrapper.find('[data-testid="system-notice-meta"]').attributes()['title']).toBe('faux-1 → faux-1-b')
  })
})

describe('SystemNotice smart-context 用户行（system-notice-polish 2026-11-29）', () => {
  /** 构造扩展投递的结构化用户行（content 空 + details 事实，display:true 即时可见） */
  function scMessage(details: Record<string, unknown>): Message {
    return {
      id: 'sc-1',
      role: 'system',
      customType: 'smart-context',
      content: '',
      details,
      display: true,
      status: 'complete',
      timestamp: NOW,
    } as unknown as Message
  }

  it('threshold-reminder → 主体恒为有界短语，用量与占比进 mono meta', () => {
    const wrapper = mount(SystemNotice, {
      props: {
        message: scMessage({
          source: 'threshold-reminder',
          tokens: 613_523,
          contextWindow: 1_000_000,
          percent: 61.4,
          crossedTiers: [600_000],
          crossedTierOrdinals: [3],
          tierCount: 3,
          firedAt: NOW,
          advice: '达成阶段边界后压缩上下文。',
        }),
      },
    })
    const text = wrapper.get('[data-testid="system-notice-text"]').text()
    expect(text).toBe('上下文接近上限') // 主体短语（不是扩展侧长文案）
    expect(text).not.toContain('compact_context') // 三条件自查不外露给用户
    const meta = wrapper.get('[data-testid="system-notice-meta"]').text()
    expect(meta).toContain('613.5K / 1M')
    expect(meta).toContain('61.4%')
    wrapper.unmount()
  })

  it('档位序号用绝对位置：单独越过 600K 报「第 3 档」而不是「第 1 档」（2026-11-29 实报缺陷）', async () => {
    const wrapper = mount(SystemNotice, {
      props: {
        message: scMessage({
          source: 'threshold-reminder',
          tokens: 613_523,
          contextWindow: 1_000_000,
          percent: 46.4,
          crossedTiers: [600_000],
          crossedTierOrdinals: [3],
          tierCount: 3,
          advice: '达成阶段边界后压缩上下文。',
        }),
      },
    })
    const detail = await openDetailAndQuery(wrapper)
    const body = detail?.querySelector('[data-testid="system-notice-detail-body"]')?.textContent ?? ''
    expect(body).toContain('已越过第 3 档（共 3 档）· 阈值 600K')
    expect(body).not.toContain('第 1 档') // 旧实现用列表下标当序号，会输出「第 1 档」
    wrapper.unmount()
  })

  it('threshold-reminder 详情含用量/档位/建议（悬停可读全文，主体不承载）', () => {
    const wrapper = mount(SystemNotice, {
      props: {
        message: scMessage({
          source: 'threshold-reminder',
          tokens: 613_523,
          contextWindow: 1_000_000,
          percent: 61.4,
          crossedTiers: [600_000],
          crossedTierOrdinals: [3],
          tierCount: 3,
          advice: '达成阶段边界后压缩上下文。',
        }),
      },
    })
    // 主体带点状下划线（方案 A 可发现性暗示），详情通过 HoverCard portal 挂 body
    expect(wrapper.get('[data-testid="system-notice-text"]').classes().join(' ')).toContain('decoration-dotted')
    wrapper.unmount()
  })

  it('详情 facts 只放触发时刻（档位已进正文，不在 facts 里重复）', async () => {
    const wrapper = mount(SystemNotice, {
      props: {
        message: scMessage({
          source: 'threshold-reminder',
          tokens: 613_523,
          contextWindow: 1_000_000,
          percent: 61.4,
          crossedTiers: [600_000],
          crossedTierOrdinals: [3],
          tierCount: 3,
          firedAt: NOW,
        }),
      },
    })
    const detail = await openDetailAndQuery(wrapper)
    const body = detail?.querySelector('[data-testid="system-notice-detail-body"]')?.textContent ?? ''
    const facts = detail?.querySelector('[data-testid="system-notice-detail-facts"]')?.textContent ?? ''
    expect(body).toContain('已越过第 3 档')
    expect(facts).not.toContain('第 3 档') // 同一句出现在两处 = 重复
    expect(facts).toContain('触发')
    wrapper.unmount()
  })

  it('compact-failed → 短语「压缩未完成」，熔断时主体带暂停语义且 meta 走 warn 档', () => {
    const wrapper = mount(SystemNotice, {
      props: {
        message: scMessage({ source: 'compact-failed', reason: '摘要生成未返回结果。', circuitBreakerOpen: true }),
      },
    })
    expect(wrapper.get('[data-testid="system-notice-text"]').text()).toBe('压缩未完成，自动压缩已暂停')
    expect(wrapper.get('[data-testid="system-notice-meta"]').classes().join(' ')).toContain('text-warn')
    wrapper.unmount()
  })

  it('compact-busy / compact-start-failed → 各自短语（不含原因原文）', () => {
    const busy = mount(SystemNotice, {
      props: { message: scMessage({ source: 'compact-busy', advice: '已并入该任务。' }) },
    })
    expect(busy.get('[data-testid="system-notice-text"]').text()).toBe('压缩进行中')
    busy.unmount()

    const failed = mount(SystemNotice, {
      props: { message: scMessage({ source: 'compact-start-failed', reason: '门控拒绝' }) },
    })
    expect(failed.get('[data-testid="system-notice-text"]').text()).toBe('压缩未启动')
    failed.unmount()
  })

  it('details 畸形（无 source）→ 落兜底原文行（不静默丢消息）', () => {
    const wrapper = mount(SystemNotice, {
      props: { message: scMessage({ reason: '没有 source 字段' }) },
    })
    expect(wrapper.find('[data-testid="system-notice-text"]').exists()).toBe(true)
    wrapper.unmount()
  })

  // ── MF-11 旧形态准入 / S-3 customType 闸门 / S-10 空正文不挂详情 ─────────────────
  //
  // MF-11：基期（nextTurn 时代）写侧形态 = content 长文案 + details 仅 {source}。details 里
  // 没有任何事实字段时结构化分支的短语/meta/详情全由 details 派生 → 主体空、悬停空，content
  // 原文被静默丢弃。准入门把这类行推回兜底原文行（> 40 字符自动挂全文悬停）。
  // S-3：details 带字符串 source 的可见 system 消息不都属于 smart-context（第三方扩展同样
  // 会写 {source}），customType 不一致时不接管渲染；已登记但非四类用户 source（agent 注入 /
  // 结果回执 / 落盘信号）走中性短语，不猜语义。
  // S-10：详情正文三项全缺时不挂详情（点状下划线 + 空悬停面板比没有下划线更糟）。

  /** 基期旧形态 fixture：details 只有 source，正文在 content（nextTurn 时代的长文案） */
  function legacyScMessage(over: Partial<Message> = {}): Message {
    return {
      id: 'sc-legacy',
      role: 'system',
      customType: 'smart-context',
      content:
        '[smart-context] 上下文已越过提醒档位 600K（第 3 档）（档位是配置常量；当前用量以界面提示与 compact_context 的实时读数为准）。\n' +
        '达阶段边界且后续不依赖早期细节时才调用 compact_context（三条件同时满足）；否则忽略本提示继续工作。',
      details: { source: 'threshold-reminder' },
      display: true,
      status: 'complete',
      timestamp: NOW,
      ...over,
    } as unknown as Message
  }

  it('MF-11: 旧形态（details 仅 source、原文在 content）→ 落兜底原文行，content 不丢', () => {
    const wrapper = mount(SystemNotice, { props: { message: legacyScMessage() } })
    const text = wrapper.get('[data-testid="system-notice-text"]')
    // 原文可见（不是结构化短语，也不是空串）
    expect(text.text()).toContain('[smart-context]')
    expect(text.text()).toContain('compact_context')
    expect(text.text()).not.toBe('上下文接近上限')
    // 无 meta（结构化分支才产用量 meta）
    expect(wrapper.find('[data-testid="system-notice-meta"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('MF-11: 旧形态长文案 → 悬停全文详情自动挂上（> 40 字符阈值，恢复旧行为）', async () => {
    const wrapper = mount(SystemNotice, { props: { message: legacyScMessage() } })
    const detail = await openDetailAndQuery(wrapper)
    expect(detail?.querySelector('[data-testid="system-notice-detail-body"]')?.textContent).toContain('[smart-context]')
    expect(detail?.textContent).toContain('通知全文')
    wrapper.unmount()
  })

  it('S-3: customType 不是 smart-context → 不接管渲染（details 形状再像也只是普通 system 行）', () => {
    const wrapper = mount(SystemNotice, {
      props: {
        message: {
          id: 'sc-other',
          role: 'system',
          customType: 'third-party-notice',
          content: '第三方扩展的原文',
          details: { source: 'threshold-reminder', tokens: 613_523, percent: 61.4 },
          display: true,
          status: 'complete',
          timestamp: NOW,
        } as unknown as Message,
      },
    })
    const text = wrapper.get('[data-testid="system-notice-text"]')
    expect(text.text()).toBe('第三方扩展的原文')
    expect(text.text()).not.toBe('上下文接近上限')
    wrapper.unmount()
  })

  it('S-3: 已登记但非四类用户 source（agent 注入）→ 中性短语「上下文通知」，不猜成「压缩未启动」', () => {
    const wrapper = mount(SystemNotice, {
      props: { message: scMessage({ source: 'agent-threshold-reminder', advice: '三条件自查清单' }) },
    })
    expect(wrapper.get('[data-testid="system-notice-text"]').text()).toBe('上下文通知')
    wrapper.unmount()
  })

  it('S-10: threshold-reminder 正文三项全缺（无用量/无序号/无建议）→ 不挂详情，无点状下划线', async () => {
    // crossedTiers 让准入门成立（确实带了事实字段），但序号缺失（配置刚改过）+ 无用量 +
    // 无建议 → 详情正文三项全空
    const wrapper = mount(SystemNotice, {
      props: { message: scMessage({ source: 'threshold-reminder', crossedTiers: [600_000] }) },
    })
    expect(wrapper.get('[data-testid="system-notice-text"]').text()).toBe('上下文接近上限')
    expect(wrapper.get('[data-testid="system-notice-text"]').classes().join(' ')).not.toContain('decoration-dotted')
    const detail = await openDetailAndQuery(wrapper)
    expect(detail).toBeNull()
    wrapper.unmount()
  })

  it('MF-11: 只带 source 的 threshold-reminder（无任何事实字段）→ 内容在 content 里时才看得到', () => {
    const withContent = mount(SystemNotice, {
      props: {
        message: {
          id: 'sc-legacy-2',
          role: 'system',
          customType: 'smart-context',
          content: '旧版提醒原文',
          details: { source: 'threshold-reminder' },
          display: true,
          status: 'complete',
          timestamp: NOW,
        } as unknown as Message,
      },
    })
    expect(withContent.get('[data-testid="system-notice-text"]').text()).toBe('旧版提醒原文')
    withContent.unmount()
    // content 也空（纯 source 载荷）→ 空行仍在流里（不静默丢消息），但不出结构化短语
    const empty = mount(SystemNotice, { props: { message: scMessage({ source: 'threshold-reminder' }) } })
    expect(empty.find('[data-testid="system-notice-text"]').text()).toBe('')
    empty.unmount()
  })
})

// ── 跨会话 agent 文本行（card-09-2）────────────────────────────────────────
// details 只承载来源标注（不进 LLM），content 是送给目标 agent 的原文。UI 用有界来源短语
// 占行内主体，完整原文挂悬停详情；details 畸形 → 降级兜底 system 行，不静默丢消息。

function crossSendMessage(over: Omit<Partial<Message>, 'details'> & { details?: unknown } = {}): Message {
  return {
    id: 'cs-1',
    role: 'system',
    customType: SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
    content: '请把这段需求按模块拆成任务：先做鉴权重构，再补端到端测试，最后更新文档。',
    details: {
      schemaVersion: 1,
      kind: 'agent-cross-session-send',
      sourceSessionId: 'abcd1234-5678-90ef-1234-567890abcdef',
      sourceLabel: '需求梳理会话',
      sourceKind: 'agent',
      targetSessionId: 'target-session-1',
      deliveryId: 'delivery-1',
      sentAt: '2026-12-08T10:00:00.000Z',
    },
    display: true,
    status: 'complete',
    timestamp: NOW,
    ...over,
  } as unknown as Message
}

describe('SystemNotice 跨会话 agent 文本行（card-09-2）', () => {
  afterEach(() => {
    document.querySelector('[data-testid="system-notice-detail"]')?.remove()
  })

  it('details 合法 → 行内只有有界来源短语，完整原文进悬停详情（不挤塌横线）', async () => {
    const wrapper = mount(SystemNotice, { props: { message: crossSendMessage() } })
    const row = wrapper.find('.system-notice')
    expect(row.exists()).toBe(true)
    expect(row.find('[data-testid="system-notice-text"]').text()).toBe('来自会话 需求梳理会话 的 agent 消息')
    // 长原文不内联（方案 A 纪律：行内 flex 不被无界载荷压塌）
    expect(row.text()).not.toContain('请把这段需求')
    // 两端渐隐横线完整保留（族规格不被本分支破坏）
    expect(row.findAll('span.h-px')).toHaveLength(2)

    const detail = await openDetailAndQuery(wrapper)
    expect(detail).not.toBeNull()
    expect(detail?.querySelector('[data-testid="system-notice-detail-body"]')?.textContent).toBe(
      crossSendMessage().content,
    )
    expect(detail?.textContent).toContain('消息原文')
    wrapper.unmount()
  })

  it('sourceLabel 缺失 → 短语回退 sourceSessionId 短 id（8 字符）', () => {
    const details = { ...(crossSendMessage().details as Record<string, unknown>) }
    delete details.sourceLabel
    const wrapper = mount(SystemNotice, { props: { message: crossSendMessage({ details }) } })
    expect(wrapper.find('[data-testid="system-notice-text"]').text()).toBe('来自会话 abcd1234 的 agent 消息')
    wrapper.unmount()
  })

  it('details 畸形 → 降级兜底 system 行，原文仍可见（不静默消失）', () => {
    const wrapper = mount(SystemNotice, {
      props: { message: crossSendMessage({ details: { kind: 'agent-cross-session-send' } }) },
    })
    const row = wrapper.find('.system-notice')
    expect(row.exists()).toBe(true)
    expect(row.find('svg').classes()).toContain('lucide-info')
    expect(row.find('[data-testid="system-notice-text"]').text()).toContain('请把这段需求')
    wrapper.unmount()
  })

  it('来源与原文只用文本节点渲染：含 HTML 的原文不会变成真实元素', async () => {
    const raw = '<img src=x onerror="window.__crossSendXss=1">'
    const wrapper = mount(SystemNotice, { props: { message: crossSendMessage({ content: raw }) } })
    expect(wrapper.find('img').exists()).toBe(false)
    const detail = await openDetailAndQuery(wrapper)
    expect(detail?.querySelector('[data-testid="system-notice-detail-body"]')?.textContent).toBe(raw)
    expect(detail?.querySelector('img')).toBeNull()
    expect((window as unknown as Record<string, unknown>).__crossSendXss).toBeUndefined()
    wrapper.unmount()
  })
})
