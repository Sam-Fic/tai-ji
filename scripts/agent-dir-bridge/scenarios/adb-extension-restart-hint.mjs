/**
 * T4 adb-extension-restart-hint —— 目标 B 扩展页时机提示（真机 DOM，agent-dir-bridge trunk T4）。
 *
 * 装配：普通实例（无需 LLM）。步骤：打开设置 → settings-nav-extension → 等
 * extension-group-builtin 可见（builtin 组恒在）→ 断言 load-paths-restart-hint-extension
 * 可见且文本含「会话」→ 断言 extension-list-restart-hint 可见且文本含「会话」→ 截图；
 * 再切 settings-nav-skill，断言 extension 页提示不可见（提示按页归属，不串页）。
 *
 * 注意（SettingsModal 架构约束）：已访问分区 v-show 常挂载（display:none 切换、组件
 * 永不卸载）——「不串页」断言只能判 hidden（零 clientRects），不能判 detached。
 */
export const meta = {
  id: 'adb-extension-restart-hint',
  priority: 'P0',
  title: 'T4 目标B扩展页时机提示：加载路径段 + 已安装列表两处提示可见且含「会话」语义，不串页',
  covers: ['env.launch', 'env.ready'],
  requires: [],
  estimateSec: 180,
  provable: [
    'U4：扩展页「加载路径」段出现时机提示（testid=load-paths-restart-hint-extension，文本含「会话」）',
    'U5：扩展页已安装列表区出现时机提示（testid=extension-list-restart-hint，文本含「会话」；落位不依赖用户扩展存在）',
    '提示按页归属：切到技能页后 extension 页提示不可见（v-show 常挂载架构下判 display:none，非 detached）',
  ],
  notProvable: ['文案可读性与措辞一致性（人读，人工验收点——zh 文案与 agent 页 agentRestartHint 同族）'],
}

/** 打开设置 modal（幂等形态：先确认入口钮可见再点击）。 */
async function openSettings(ui, ev) {
  await ui.expectVisible('testid=sidebar-settings', { timeoutMs: 30_000 })
  await ui.click('testid=sidebar-settings')
  ev.step({ step: 'ui.open-settings', exitCode: 0, stats: {} })
}

export async function run(ctx) {
  const { ev, log, ui, instance } = ctx

  await openSettings(ui, ev)

  // ── 扩展页 ────────────────────────────────────────────────
  const navExt = 'testid=settings-nav-extension'
  await ui.expectVisible(navExt, { timeoutMs: 20_000 })
  await ui.click(navExt)
  await ui.expectVisible('testid=extension-group-builtin', { timeoutMs: 20_000 })
  ev.step({ step: 'ui.extension-page', exitCode: 0, stats: {} })

  const loadPathsHint = 'testid=load-paths-restart-hint-extension'
  await ui.expectVisible(loadPathsHint, { timeoutMs: 20_000 })
  const loadPathsText = await ui.expectText(loadPathsHint, '会话', { timeoutMs: 10_000 })
  ev.assert('U4: 加载路径段时机提示可见且含「会话」语义', loadPathsText.includes('会话'), {
    channel: 'B',
    expected: '文本含「会话」（需重开会话生效语义）',
    actual: `text="${loadPathsText.trim().slice(0, 120)}"`,
  })

  const listHint = 'testid=extension-list-restart-hint'
  await ui.expectVisible(listHint, { timeoutMs: 20_000 })
  const listText = await ui.expectText(listHint, '会话', { timeoutMs: 10_000 })
  ev.assert('U5: 已安装列表区时机提示可见且含「会话」语义（页面级落位，不依赖用户扩展存在）', listText.includes('会话'), {
    channel: 'B',
    expected: '文本含「会话」（安装/卸载/启停后需重开会话）',
    actual: `text="${listText.trim().slice(0, 120)}"`,
  })

  await ui.screenshot('adb-t4-extension-hints.png')
  ev.step({ step: 'evidence.screenshot', exitCode: 0, stats: { file: 'adb-t4-extension-hints.png' } })

  // ── 不串页：切技能页后 extension 页提示不可见 ───────────────
  // SettingsModal 已访问分区 v-show 常挂载——组件不卸载，判定 display:none（零 clientRects）。
  const navSkill = 'testid=settings-nav-skill'
  await ui.expectVisible(navSkill, { timeoutMs: 20_000 })
  await ui.click(navSkill)
  const page = await instance.page()
  const extHidden = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="load-paths-restart-hint-extension"]')
    return !el || el.getClientRects().length === 0
  })
  const skillHintVisible = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="load-paths-restart-hint-skill"]')
    return Boolean(el) && el.getClientRects().length > 0
  })
  ev.assert('提示按页归属: 技能页可见而 extension 页提示不可见（display:none）', extHidden && skillHintVisible, {
    channel: 'B',
    expected: 'skill hint 可见 + extension hint display:none',
    actual: `extHidden=${extHidden} skillHintVisible=${skillHintVisible}`,
  })

  log('T4 完成：扩展页两处提示断言通过 + 不串页验证通过')
}
