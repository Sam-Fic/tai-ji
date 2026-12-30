/**
 * check_chat_entrance_registry.mjs 单测（对话域一次性入场动画登记门禁）。
 *
 * 门禁对账两件事：① from/0% 帧 opacity:0 的一次性入场动画，其消费类使用串必须挂
 * chat-enter 标记（登记点 renderer style.css / 回合级对侧 aggregate-motion.css）；
 * ② 两处暂停规则在位且语义正确（A=running / B=none!important / B 通配 paused 不丢）。
 * 检查脚本自身静默放行 = 透明帧滞留防再发失效，故与被检对象同等对待进 CI。
 *
 * 端到端组在临时目录（mkdtemp 自建自删）以 --root 指向 fixture 跑真实脚本进程。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = join(fileURLToPath(new URL('.', import.meta.url)), '../../.githooks/check_chat_entrance_registry.mjs')

let tmpDirs = []
function makeTmp() {
  const dir = mkdtempSync(join(tmpdir(), 'chat-enter-registry-'))
  tmpDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  tmpDirs = []
})

/** 最小合法登记 fixture：A 规则 + notice-in（tailwind 消费）+ B 三件套 + agg-enter（类消费） */
function writeBase(dir, { style, tailwind, motion, demo, extra = [] }) {
  const put = (rel, content) => {
    const p = join(dir, rel)
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, content)
  }
  put('packages/renderer/src/style.css', style)
  put('packages/renderer/tailwind.config.ts', tailwind)
  put('packages/ui/src/features/chat/process-aggregate/aggregate-motion.css', motion)
  put('packages/ui/src/features/chat/Demo.vue', demo)
  for (const [rel, content] of extra) put(rel, content)
  return dir
}

function runCheck(root) {
  const r = spawnSync('node', [SCRIPT, '--root', root], { encoding: 'utf8' })
  return { status: r.status, output: `${r.stdout}${r.stderr}` }
}

const STYLE_OK = `/* 登记点 */
.app-hidden .chat-enter {
  animation-play-state: running !important;
}
@keyframes notice-in {
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: translateY(0); }
}
`
const TAILWIND_OK = `export default {
  theme: { extend: { animation: { 'notice-in': 'notice-in 200ms var(--ease)' } } },
}
`
const MOTION_OK = `.turn-offscreen {
  content-visibility: auto;
}
.turn-offscreen * {
  animation-play-state: paused !important;
}
.turn-offscreen .chat-enter {
  animation: none !important;
}
@keyframes agg-enter {
  from { opacity: 0; transform: translateY(9px); }
}
.agg-enter {
  animation: agg-enter 340ms var(--ease-out-soft, ease-out);
}
`
const DEMO_OK = `<template>
  <div class="demo" :class="ok ? 'agg-enter chat-enter' : ''">
    <span class="notice animate-notice-in chat-enter">n</span>
  </div>
</template>
`

function baseFixture(overrides = {}) {
  const dir = makeTmp()
  writeBase(dir, {
    style: STYLE_OK,
    tailwind: TAILWIND_OK,
    motion: MOTION_OK,
    demo: DEMO_OK,
    ...overrides,
  })
  return dir
}

describe('正例：登记齐全', () => {
  it('消费处挂标记 + 两处规则在位 → exit 0', () => {
    const { status, output } = runCheck(baseFixture())
    expect(status).toBe(0)
    expect(output).toContain('[OK]')
  })

  it('from 帧非零透明度（opacity: 0.3）不是候选，不要求登记', () => {
    const dir = baseFixture({
      style: `${STYLE_OK}\n@keyframes soft-blink {\n  from { opacity: 0.3; }\n}\n.soft-blink {\n  animation: soft-blink 1s infinite;\n}\n`,
    })
    const { status } = runCheck(dir)
    expect(status).toBe(0)
  })

  it('全 infinite 消费的候选（循环装饰动画）跳过不拦', () => {
    const dir = baseFixture({
      motion: `${MOTION_OK}\n@keyframes scan-y {\n  0% { transform: translateY(0); opacity: 0; }\n  100% { transform: translateY(12px); opacity: 0; }\n}\n.scan::after {\n  animation: scan-y 1.6s ease-in-out infinite;\n}\n`,
    })
    const { status, output } = runCheck(dir)
    expect(status).toBe(0)
    expect(output).toContain('infinite')
  })

  it('0% 帧形态与 from 帧同样识别为候选', () => {
    const dir = baseFixture({
      motion: `${MOTION_OK}\n@keyframes zero-pct {\n  0% { opacity:0; }\n}\n.zero-pct {\n  animation: zero-pct 200ms ease;\n}\n`,
      demo: DEMO_OK.replace('</div>', "  <span :class=\"p ? 'zero-pct chat-enter' : ''\">z</span>\n  </div>"),
    })
    const { status } = runCheck(dir)
    expect(status).toBe(0)
  })

  it('消费类只在扫描范围外使用 → 跳过不拦（范围外不强制标记）', () => {
    const dir = baseFixture({
      tailwind: `export default {\n  theme: { extend: { animation: { 'notice-in': 'notice-in 200ms var(--ease)', 'ask-user-slide-up': 'ask-user-slide-up var(--duration-slow) var(--ease)' } } },\n}\n`,
      style: `${STYLE_OK}\n@keyframes ask-user-slide-up {\n  from { opacity: 0; transform: translateY(8px); }\n  to { opacity: 1; transform: translateY(0); }\n}\n`,
      extra: [['packages/renderer/src/components/extension/form/FormOverlay.vue', '<template>\n  <div class="overlay animate-ask-user-slide-up">f</div>\n</template>\n']],
    })
    const { status, output } = runCheck(dir)
    expect(status).toBe(0)
    expect(output).toContain('扫描范围外')
  })
})

describe('反例：消费处缺标记', () => {
  it('类消费未挂 chat-enter → exit 1 且报文件:行', () => {
    const dir = baseFixture({ demo: DEMO_OK.replace("'agg-enter chat-enter'", "'agg-enter'") })
    const { status, output } = runCheck(dir)
    expect(status).toBe(1)
    expect(output).toContain('Demo.vue:2')
    expect(output).toContain('agg-enter')
    expect(output).toContain('chat-enter')
  })

  it('tailwind 工具类消费未挂 chat-enter → exit 1', () => {
    const dir = baseFixture({ demo: DEMO_OK.replace('animate-notice-in chat-enter', 'animate-notice-in') })
    const { status, output } = runCheck(dir)
    expect(status).toBe(1)
    expect(output).toContain('animate-notice-in')
  })

  it('注释里的旧引用不触发（引号字符串才算使用点）', () => {
    const dir = baseFixture({
      demo: `${DEMO_OK}\n<!-- 历史：.agg-enter 曾单独使用（已迁 chat-enter 登记） -->\n`,
    })
    const { status } = runCheck(dir)
    expect(status).toBe(0)
  })

  it('消费类全仓无使用点（改名残留）→ exit 1', () => {
    const dir = baseFixture({ demo: '<template>\n  <div class="demo">x</div>\n</template>\n' })
    const { status, output } = runCheck(dir)
    expect(status).toBe(1)
    expect(output).toContain('找不到使用点')
  })
})

describe('反例：登记规则漂移', () => {
  it('A 规则（.app-hidden .chat-enter）缺失 → exit 1', () => {
    const dir = baseFixture({
      style: STYLE_OK.replace('.app-hidden .chat-enter {\n  animation-play-state: running !important;\n}\n', ''),
    })
    const { status, output } = runCheck(dir)
    expect(status).toBe(1)
    expect(output).toContain('登记点缺失')
    expect(output).toContain('.app-hidden .chat-enter')
  })

  it('A 规则语义漂移（running 被改成 paused）→ exit 1', () => {
    const dir = baseFixture({
      style: STYLE_OK.replace('animation-play-state: running !important;', 'animation-play-state: paused !important;'),
    })
    const { status } = runCheck(dir)
    expect(status).toBe(1)
  })

  it('B 规则语义漂移（none 被改成 paused）→ exit 1', () => {
    const dir = baseFixture({
      motion: MOTION_OK.replace('.turn-offscreen .chat-enter {\n  animation: none !important;\n}', '.turn-offscreen .chat-enter {\n  animation-play-state: paused !important;\n}'),
    })
    const { status, output } = runCheck(dir)
    expect(status).toBe(1)
    expect(output).toContain('animation: none !important')
  })

  it('B 通配暂停规则（.turn-offscreen *）被删 → exit 1', () => {
    const dir = baseFixture({
      motion: MOTION_OK.replace('.turn-offscreen * {\n  animation-play-state: paused !important;\n}\n', ''),
    })
    const { status, output } = runCheck(dir)
    expect(status).toBe(1)
    expect(output).toContain('.turn-offscreen *')
  })
})
