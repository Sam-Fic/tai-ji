/**
 * mobile-r2-s2-static —— 阶段 2 静态断言（acceptance T11；check id s2-render-input）。
 * 断言面：① 恒等写守卫——mobile-renderer 交付面零 `scrollTop =` 直写（design N-2）；
 * ② command Sheet 删除面——CommandSheet.vue 不存在 + 全 src 零引用 + sheet-manager
 * 词表零 command 槽 + locales 零残留（s1 T12 同形）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const repoRoot = process.cwd()
const srcRoot = join(repoRoot, 'packages/mobile-renderer/src')

export const meta = { id: 's2-render-input', title: 's2 静态断言：恒等写守卫 + command Sheet 删除面' }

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

  // ① 恒等写守卫：消息流交付面零 scrollTop = 直写（N-2 交付面 = G1 触达域：views/ 消息流与
  // features/ 浮层域；SessionsScreen 列表滚动恢复不在窗口化范围，spec §9.2.3 只约束消息流）
  const streamDomain = files.filter((f) => f.includes(join('views', '')) || f.includes(join('features', '')))
  for (const f of streamDomain) {
    const src = readFileSync(f, 'utf-8')
    if (/\.scrollTop\s*=[^=]/.test(src)) {
      problems.push(`恒等写守卫：${relative(repoRoot, f)} 出现 scrollTop 直写（N-2：滚动写入由窗口化框架接管）`)
    }
  }

  // ② command Sheet 删除面
  if (existsSync(join(srcRoot, 'features/CommandSheet.vue'))) {
    problems.push('command 删除面：features/CommandSheet.vue 仍存在（G5：`/` 候选承接，Sheet 删除）')
  }
  for (const f of files) {
    const src = readFileSync(f, 'utf-8')
    if (/CommandSheet/.test(src)) {
      problems.push(`command 删除面：${relative(repoRoot, f)} 残留 CommandSheet 引用`)
    }
    if (/openSheet\(\s*['"]command['"]\s*\)/.test(src)) {
      problems.push(`command 删除面：${relative(repoRoot, f)} 残留 openSheet('command') 调用`)
    }
  }
  // sheet-manager 词表
  const sm = join(srcRoot, 'shell/sheet-manager.ts')
  if (existsSync(sm) && /['"]command['"]/.test(readFileSync(sm, 'utf-8'))) {
    problems.push('command 删除面：shell/sheet-manager.ts 词表残留 command 槽')
  }
  // locales 残留
  const localesDir = join(srcRoot, 'locales')
  if (existsSync(localesDir)) {
    for (const f of walk(localesDir)) {
      const src = readFileSync(f, 'utf-8')
      if (/commandSheet|commandTitle|command_empty|commandEmpty/.test(src)) {
        problems.push(`command 删除面：${relative(repoRoot, f)} 残留 command Sheet 文案键`)
      }
    }
  }

  return { ok: problems.length === 0, problems, summary: problems.length === 0 ? '恒等写零命中 + command 删除面全净' : `${problems.length} 条残留` }
}


// CLI 入口（与 mobile-r2-s1-static 同输出契约：命中 `[PASS] <id>` exit 0；失败 `[FAIL] <id> <原因>` exit 1）
const invoked = process.argv[1] && process.argv[1].endsWith('mobile-r2-s2-static.mjs')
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
