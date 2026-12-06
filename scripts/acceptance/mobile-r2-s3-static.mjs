/**
 * mobile-r2-s3-static —— s3 静态断言（T5）：词表/能力边界文案/删除面守卫。
 * 输出契约与 s1/s2 同：命中 `[PASS] <id>` exit 0；失败 `[FAIL] <id> <原因>` exit 1。
 * （CLI 入口必须在场——s2 教训：模块加载 exit 0 不算执行。）
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(fileURLToPath(import.meta.url), '../../..')
const srcRoot = join(repoRoot, 'packages/mobile-renderer/src')

export const meta = { id: 's3-render-static', title: 's3 静态断言：runSettings 词表 + 能力边界文案 + 附件入口 + 禁止项零出现' }

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (/\.(vue|ts)$/.test(name)) out.push(p)
  }
  return out
}

export function check() {
  const problems = []
  const files = walk(srcRoot)
  const read = (p) => readFileSync(join(srcRoot, p), 'utf-8')

  // ① 词表：runSettings 在场（G4）；attachmentSource/subagentDetail 不在词表（C7 删除清单）
  const sm = read('shell/sheet-manager.ts')
  if (!sm.includes("'runSettings'")) problems.push('词表：sheet-manager 缺 runSettings 槽')
  if (sm.includes("'attachmentSource'") || sm.includes("'subagentDetail'")) problems.push('词表：C7 删除清单槽位残留（attachmentSource/subagentDetail）')

  // ② 能力边界文案双侧（G5）
  for (const loc of ['locales/zh-CN.ts', 'locales/en-US.ts']) {
    const src = read(loc)
    if (!src.includes('capabilityText')) problems.push(`能力边界：${loc} 缺 capabilityText key`)
  }

  // ③ 附件入口双触点（G6）：meta 行回形针 + 浮层合成入口；accept=image/*
  if (!read('features/Composer.vue').includes('mobile-composer-attach')) problems.push('附件：Composer meta 行缺回形针入口')
  if (!read('features/InputOverlay.vue').includes('mobile-overlay-attach')) problems.push('附件：InputOverlay 缺合成入口')
  for (const p of ['features/Composer.vue', 'features/InputOverlay.vue']) {
    if (!read(p).includes("accept = 'image/*'")) problems.push(`附件：${p} 选择器缺 accept=image/*（B4 仅图片）`)
  }
  if (!existsSync(join(srcRoot, 'features/AttachmentTray.vue'))) problems.push('附件：AttachmentTray.vue 缺失')
  if (!existsSync(join(srcRoot, 'shell/attachments.ts'))) problems.push('附件：shell/attachments.ts 缺失')

  // ④ §9.4.2 明确禁止项零出现（检查更新/清理缓存/通知触觉开关文案）
  for (const loc of ['locales/zh-CN.ts', 'locales/en-US.ts']) {
    const src = read(loc)
    for (const banned of ['检查更新', '清理缓存', '清理工具输出', 'Check for updates', 'Clear cache']) {
      if (src.includes(banned)) problems.push(`禁止项：${loc} 出现「${banned}」文案（§9.4.2 明确禁止）`)
    }
  }

  // ⑤ 运行设置不提供暂停/继续（spec §9.3.7 不新增——用户可见文案层检查）
  for (const loc of ['locales/zh-CN.ts', 'locales/en-US.ts']) {
    const src = read(loc)
    const runSettingsBlock = src.slice(src.indexOf('runSettings:'), src.indexOf('runBand:'))
    if (/暂停|继续|pause|resume/i.test(runSettingsBlock)) problems.push(`运行设置：${loc} 出现暂停/继续文案（spec §9.3.7 明示不提供）`)
  }

  return { ok: problems.length === 0, problems, summary: problems.length === 0 ? '词表/文案/附件入口/禁止项全净' : `${problems.length} 条残留` }
}

// CLI 入口（--check 语义同 s2）
const invoked = process.argv[1] && process.argv[1].endsWith('mobile-r2-s3-static.mjs')
if (invoked) {
  const result = check()
  if (result.ok) {
    console.log(`[PASS] ${meta.id} — ${result.summary}`)
  } else {
    for (const pr of result.problems) console.error(`[FAIL] ${meta.id} ${pr}`)
    console.error(`[FAIL] ${meta.id} — ${result.summary}`)
    process.exit(1)
  }
}
