/**
 * T5 adb-skill-restart-hint —— 目标 C 技能页时机提示 + 子代理页回归（真机 DOM，trunk T5）。
 *
 * 装配同 T4（普通实例）。步骤：settings-nav-skill → 断言 load-paths-restart-hint-skill
 * 可见、文本含「会话」且含「即时」（两层语义：列表即时 / 模型侧重开会话）→ 截图 →
 * settings-nav-agent → 断言 load-paths-restart-hint-agent 可见且文本含「重开会话」
 * （既有提示不回归——同组件 LoadPaths.vue 被改，顺带断言）。
 */
export const meta = {
  id: 'adb-skill-restart-hint',
  priority: 'P0',
  title: 'T5 目标C技能页时机提示：两层语义（列表即时/模型侧重开会话）+ 子代理页既有提示不回归',
  covers: ['env.launch', 'env.ready'],
  requires: [],
  estimateSec: 180,
  provable: [
    'U6：技能页「加载路径」段出现时机提示（testid=load-paths-restart-hint-skill，文本含「会话」+「即时」两层语义）',
    'U7：子代理页既有提示不回归（testid=load-paths-restart-hint-agent 可见且含「重开会话」——同组件改动零回归）',
  ],
  notProvable: ['文案可读性（人工验收点：zh 文案与 agentRestartHint 措辞同族）'],
}

export async function run(ctx) {
  const { ev, log, ui } = ctx

  await ui.expectVisible('testid=sidebar-settings', { timeoutMs: 30_000 })
  await ui.click('testid=sidebar-settings')
  ev.step({ step: 'ui.open-settings', exitCode: 0, stats: {} })

  // ── 技能页（两层语义） ────────────────────────────────────
  const navSkill = 'testid=settings-nav-skill'
  await ui.expectVisible(navSkill, { timeoutMs: 20_000 })
  await ui.click(navSkill)

  const skillHint = 'testid=load-paths-restart-hint-skill'
  await ui.expectVisible(skillHint, { timeoutMs: 20_000 })
  const skillText = await ui.expectText(skillHint, '会话', { timeoutMs: 10_000 })
  const hasInstant = skillText.includes('即时')
  ev.assert('U6: 技能页时机提示可见且两层语义齐备（「会话」+「即时」）', skillText.includes('会话') && hasInstant, {
    channel: 'B',
    expected: '文本含「会话」（模型侧重开会话）+「即时」（列表即时生效）',
    actual: `text="${skillText.trim().slice(0, 120)}"`,
  })
  await ui.screenshot('adb-t5-skill-hint.png')
  ev.step({ step: 'evidence.screenshot', exitCode: hasInstant ? 0 : 1, stats: { file: 'adb-t5-skill-hint.png' } })

  // ── 子代理页回归断言 ──────────────────────────────────────
  const navAgent = 'testid=settings-nav-agent'
  await ui.expectVisible(navAgent, { timeoutMs: 20_000 })
  await ui.click(navAgent)

  const agentHint = 'testid=load-paths-restart-hint-agent'
  await ui.expectVisible(agentHint, { timeoutMs: 20_000 })
  const agentText = await ui.expectText(agentHint, '重开会话', { timeoutMs: 10_000 })
  ev.assert('U7: 子代理页既有提示不回归（可见且含「重开会话」）', agentText.includes('重开会话'), {
    channel: 'B',
    expected: '文本含「重开会话」（改后需重开会话生效）',
    actual: `text="${agentText.trim().slice(0, 120)}"`,
  })
  await ui.screenshot('adb-t5-agent-hint-regression.png')

  log('T5 完成：技能页两层语义断言 + 子代理页回归断言通过')
}
