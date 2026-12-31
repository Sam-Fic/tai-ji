/**
 * 失焦时对话内容入场动画回归：真实 Chromium + 生产 CSS。
 *
 * html.app-hidden 由 boot/hidden-animation-pause.ts 在窗口失焦时挂载；
 * style.css 不应让以下有限入场动画停在 opacity:0。
 * 登记机制：一次性入场动画消费处必须与 chat-enter 标记类同串出现
 * （.app-hidden .chat-enter { animation-play-state: running !important }，登记点 style.css）；
 * 门禁 = .githooks/check_chat_entrance_registry.mjs。本 fixture 的入场元素同挂 chat-enter。
 *
 * 运行：npx playwright test e2e/visual/hidden-animation-pause.spec.ts --project=visual-chromium
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, test } from '@playwright/test'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

const globalCss = readFileSync(resolve(repoRoot, 'packages/renderer/src/style.css'), 'utf8')
const aggregateMotionCss = readFileSync(
  resolve(repoRoot, 'packages/ui/src/features/chat/process-aggregate/aggregate-motion.css'),
  'utf8',
)

function readScopedCss(relativePath: string): string {
  const source = readFileSync(resolve(repoRoot, relativePath), 'utf8')
  // 清单成员可以没有样式块（动画改走 WAAPI 或上移 aggregate-motion.css 等共享文件）——无 <style>
  // 即无 scoped CSS 可聚合，返回空串继续；每个 target 的 running/播完断言独立守护动画定义仍在。
  if (!source.includes('<style')) return ''
  const match = source.match(/<style scoped>([\s\S]*?)<\/style>/)
  // 有样式块但非 <style scoped> 字面形态（全局 style / lang 变体）：动画归属需人工核对，保持 throw
  if (!match) throw new Error(`存在 <style> 块但非 <style scoped> 字面形态，需人工核对动画归属：${relativePath}`)
  return match[1]
}

const css = [
  globalCss,
  // Tailwind 的 animate-notice-in 由 packages/renderer/tailwind.config.ts 生成；
  // page.setContent 不经过 Tailwind 编译，这里补等价工具类，keyframes 仍取生产 style.css。
  '.animate-notice-in { animation: notice-in 200ms var(--ease); }',
  aggregateMotionCss,
  ...[
    'packages/ui/src/features/chat/ProcessAggregateBlock.vue',
    'packages/ui/src/features/chat/process-aggregate/AggregateExpandedBody.vue',
    'packages/ui/src/features/chat/process-aggregate/SegmentThinkingRow.vue',
    'packages/ui/src/features/chat/Turn.vue',
  ].map(readScopedCss),
].join('\n')

const targets = [
  '.agg-text-enter',
  '.agg-enter',
  '.agg-body-in',
  '.agg-row-in',
  '.agg-think-tx',
  '.animate-notice-in',
  '.trace--just-done .trace-blk',
] as const

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

test.describe('hidden-animation-pause：对话内容入场动画', () => {
  test('持续装饰动画在 html.app-hidden 下仍暂停', async ({ page }) => {
    await page.setContent(`<!doctype html>
      <html class="app-hidden">
        <head><style>${globalCss}\n${aggregateMotionCss}</style></head>
        <body><span class="agg-cursor"></span></body>
      </html>`)

    const playStates = await page.locator('.agg-cursor').evaluate((element) =>
      element.getAnimations().map((animation) => animation.playState),
    )
    expect(playStates).not.toHaveLength(0)
    expect(playStates).toEqual(playStates.map(() => 'paused'))
  })

  for (const selector of targets) {
    test(`${selector} 在 html.app-hidden 下完成入场`, async ({ page }) => {
      await page.setContent(`<!doctype html>
        <html class="app-hidden">
          <head><style>${css}</style></head>
          <body>
            <div class="trace trace--just-done">
              <div class="trace-blk chat-enter"><div class="agg-enter chat-enter"></div></div>
              <div class="agg-text-enter chat-enter"></div>
              <div class="animate-notice-in chat-enter"></div>
              <div class="agg-body-in chat-enter"><div class="agg-row-in chat-enter"></div></div>
              <div class="agg-think-tx chat-enter"></div>
            </div>
          </body>
        </html>`)

      const target = page.locator(selector)
      await expect(target).toHaveCount(1)

      const observed = await target.evaluate((element) => ({
        opacity: getComputedStyle(element).opacity,
        playStates: element.getAnimations().map((animation) => animation.playState),
      }))
      expect(observed.playStates).not.toHaveLength(0)
      expect(
        observed.playStates,
        `${selector} 失焦入场动画应继续运行，当前 opacity=${observed.opacity}`,
      ).toEqual(observed.playStates.map(() => 'running'))

      await page.evaluate((animationSelector) => {
        const element = document.querySelector(animationSelector)
        if (!element) throw new Error(`动画元素不存在：${animationSelector}`)
        return Promise.all(element.getAnimations().map((animation) => animation.finished))
      }, selector)

      await expect(target).toHaveCSS('opacity', '1')
    })
  }
})
