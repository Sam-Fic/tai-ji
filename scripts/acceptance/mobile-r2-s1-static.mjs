#!/usr/bin/env node
/**
 * mobile-v3 重构阶段 1（IA 骨架）静态探针（acceptance.md T12 的机器判据，随交付物入库）。
 *
 * 用法：
 *   node scripts/acceptance/mobile-r2-s1-static.mjs --check <id>   单检（acceptance 行命令形态）
 *   node scripts/acceptance/mobile-r2-s1-static.mjs                无参数 = 跑全部检查（供人工）
 *
 * 输出契约：命中 `[PASS] <id>` exit 0；失败 `[FAIL] <id> <原因>` exit 1。
 *
 * 检查形态全部只读：读任务仓源文件 + 运行 node 断言 route.ts 编译产物（navigateRoute
 * 表外转移 throw），不写任何文件、零 npm 依赖（node 内置模块）。
 *
 * 检 id × 实现状态（acceptance.md T12 ①-⑦）：
 *   ia-shell-removal   已实现（trunk，T12：BottomNav/ActivityScreen 物理删除 + 四态路由 +
 *                      activity 表外 throw + locales 零残留 + 「更多」保持 command）
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..')
const M = 'packages/mobile-renderer/src'

/** 读取仓库相对路径文件；不存在返回 null */
function read(rel) {
  const p = resolve(REPO_ROOT, rel)
  return existsSync(p) ? readFileSync(p, 'utf8') : null
}

const checks = {
  /**
   * T12 ①-⑦：IA 骨架移除的静态全量断言。
   * ① BottomNav.vue / ActivityScreen.vue 文件不存在
   * ② 全 src 零 import / 组件标签引用（__tests__ 豁免——历史注释性提及不算引用）
   * ③ ShellRoute 类型无 'activity'
   * ④ DESTINATION_DOMAINS = ['sessions']
   * ⑤ navigateRoute('activity') 表外 throw（tsx 运行探针）
   * ⑥ locales 零 mobile.nav.* 残留（zh-CN/en-US 双侧）
   * ⑦ ChatScreen 不回引已删除的 command sheet（词表封闭）
   */
  'ia-shell-removal': () => {
    const problems = [
      ...checkPhysicalRemoval(),
      ...checkRouteShape(),
      ...checkNavigateThrow(),
      ...checkLocaleResidue(),
      ...checkChatMoreStatusQuo(),
    ]
    return problems
  },
}

/** ①② 物理删除 + 全 src 零引用（排除 __tests__） */
function checkPhysicalRemoval() {
  const problems = []
  for (const rel of [`${M}/components/BottomNav.vue`, `${M}/screens/ActivityScreen.vue`]) {
    if (existsSync(resolve(REPO_ROOT, rel))) problems.push(`${rel} 仍存在（须物理删除，不保留空壳）`)
  }
  const hits = execFileSync('grep', ['-rl', '--include=*.vue', '--include=*.ts', '-e', 'BottomNav', '-e', 'ActivityScreen', resolve(REPO_ROOT, M)], { encoding: 'utf8' })
    .split('\n')
    .filter((l) => l.trim() !== '' && !l.includes('__tests__'))
  if (hits.length > 0) problems.push(`src 内仍有引用（非测试）：\n${hits.map((h) => `  ${h.replace(REPO_ROOT + '/', '')}`).join('\n')}`)
  return problems
}

/** ③④ route.ts 形态：ShellRoute 类型 + DESTINATION_DOMAINS 收敛 */
function checkRouteShape() {
  const problems = []
  const route = read(`${M}/shell/route.ts`)
  if (route === null) {
    problems.push(`${M}/shell/route.ts 不存在`)
    return problems
  }
  const typeDecl = route.match(/export type ShellRoute = ([^\n]+)/)
  if (!typeDecl) problems.push('ShellRoute 类型声明未找到')
  else if (typeDecl[1].includes('activity')) problems.push(`ShellRoute 仍含 'activity'：${typeDecl[1].trim()}`)
  const domains = route.match(/DESTINATION_DOMAINS[^=]*=\s*\[([^\]]*)\]/)
  if (!domains) problems.push('DESTINATION_DOMAINS 清单未找到')
  else if (domains[1].trim() !== "'sessions'") problems.push(`DESTINATION_DOMAINS 应收敛为 ['sessions']，实际 [${domains[1].trim()}]`)
  return problems
}

/** ⑤ navigateRoute('activity') throw 探针（tsx 直引源码运行；node 环境注入 window stub） */
function checkNavigateThrow() {
  const problems = []
  let probe
  try {
    probe = execFileSync(
      'pnpm',
      [
        '--filter', '@taiji/mobile-renderer', 'exec', 'tsx', '-e',
        `globalThis.window = { addEventListener() {}, removeEventListener() {} }; const r = require('./src/shell/route'); r.resetRouteForTesting(); r.navigateRoute('sessions'); try { r.navigateRoute('activity'); console.log('NO_THROW'); } catch { console.log('THROWN'); }`,
      ],
      { encoding: 'utf8', cwd: resolve(REPO_ROOT, 'packages/mobile-renderer'), timeout: 60000 },
    )
  } catch (err) {
    problems.push(`navigateRoute('activity') 探针运行失败：${String(err).slice(0, 200)}`)
    return problems
  }
  if (!probe.includes('THROWN')) problems.push(`navigateRoute('activity') 未 throw（表外转移须 fail-fast）：${probe.trim().slice(-120)}`)
  return problems
}

/** ⑥ locales 零 mobile.nav.* / tabs.activity 残留（双侧） */
function checkLocaleResidue() {
  const problems = []
  for (const loc of ['zh-CN', 'en-US']) {
    const locSrc = read(`${M}/locales/${loc}.ts`)
    if (locSrc === null) {
      problems.push(`locales/${loc}.ts 不存在`)
      continue
    }
    if (/mobile\s*\.\s*nav\b/.test(locSrc)) problems.push(`${loc}.ts 仍含 mobile.nav.* key`)
    const tabsBlock = locSrc.match(/tabs:\s*\{([^}]*)\}/)
    if (tabsBlock && /activity/.test(tabsBlock[1])) problems.push(`${loc}.ts mobile.tabs 仍含 activity key`)
  }
  return problems
}

/** ⑦ command sheet 已随功能删除（SheetName 词表无 'command'）：ChatScreen 不得回引已删除 API */
function checkChatMoreStatusQuo() {
  const problems = []
  const chat = read(`${M}/screens/ChatScreen.vue`)
  if (chat === null) problems.push('ChatScreen.vue 不存在')
  else if (chat.includes("openSheet('command')")) problems.push('ChatScreen 仍引用已删除的 command sheet（词表已无该槽）')
  return problems
}

const id = process.argv[2] === '--check' ? process.argv[3] : null
const run = id ? (checks[id] ? { [id]: checks[id] } : null) : checks
if (!run) {
  console.error(`[FAIL] 未知检查 id：${id}（可用：${Object.keys(checks).join('、')}）`)
  process.exit(1)
}
let failed = 0
for (const [name, fn] of Object.entries(run)) {
  const problems = fn()
  if (problems.length === 0) console.log(`[PASS] ${name}`)
  else {
    failed++
    console.error(`[FAIL] ${name}\n${problems.map((p) => `  - ${p}`).join('\n')}`)
  }
}
process.exit(failed > 0 ? 1 : 0)
