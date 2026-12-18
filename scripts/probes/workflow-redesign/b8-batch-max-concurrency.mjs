/**
 * B8（branch-templates-compat）：subagent_batch maxConcurrency 并发限流 —— 已退役登记。
 *
 * 退役原因（v0.13.13 workflow2 引擎切换 + B13/B14 legacy 清理）：
 * - 驱动面 `subagent_batch` 工具与内置模板 `packages/subagent-core/workflows/batch.js`
 *   已删除；`maxConcurrency` 参数在现行扩展/引擎/共享源码里已无任何等价参数——
 *   `workflow_run` 参数 = name / args / slug / model / thinkingLevel，`subagent_start`
 *   是单成员发起（组追加 `group` 只做结果聚合，不表达并发度）。原断言面（越界 0/21
 *   前置拒绝、6 任务 peak ≤ 2 限流、不传参 peak = 6 全并行）描述的是该工具的参数
 *   语义，已无被测对象。
 * - 替代面：并发度改由 workflow 脚本自身结构表达（`Promise.all` 扇出 / 脚本侧节流），
 *   在途并发观测走 journal `step.started` / `step.settled` 计水（现行承接：并发 batch
 *   见 t2-trunk-batch-abort-e2e.mjs，单点扇出绑定见 b16-real-binder-and-naming.mjs，
 *   扇出组并发数断言见 b12-overlay-viz-tokens.mjs）；运行级 / 成员级 model·thinkingLevel
 *   覆盖走 `workflow_run` 的 model/thinkingLevel 参数与脚本内 `agent({ model })`。
 *
 * 本文件保留为退役登记 + 现行 surface 静态护栏（防旧面回潮）：断言退役事实仍成立
 * （batch.js 不在盘、subagent_batch 不再注册为工具、maxConcurrency 不再出现在生产源码、
 * 替代面 review-fix-loop.js 模板与 workflow_run 工具在册）。
 *
 * 运行：node scripts/probes/workflow-redesign/b8-batch-max-concurrency.mjs（exit 0 + B8_RETIRED）
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { repo, obs, fact, finish } from './_lib.mjs'

/** 生产源码扫描根（不含 tests 与探针自身——退役断言只对出荷面成立）。 */
const SCAN_ROOTS = [
  join(repo, 'packages', 'subagent-core', 'src'),
  join(repo, 'packages', 'subagent-core', 'workflows'),
  join(repo, 'extensions', 'universal', 'subagent-workflow', 'src'),
]

/** 递归列出 .ts/.js/.cjs 生产文件（剥 __tests__ 与 *.test.*）。 */
function prodFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue
      out.push(...prodFiles(p))
      continue
    }
    if (!/\.(ts|js|cjs)$/.test(entry.name)) continue
    if (/\.test\.(ts|js|cjs)$/.test(entry.name)) continue
    out.push(p)
  }
  return out
}

try {
  const files = SCAN_ROOTS.flatMap(prodFiles)
  const hitsOf = (re) => {
    const hits = []
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      if (re.test(text)) hits.push(file.slice(repo.length + 1))
    }
    return hits
  }

  // ① 旧驱动面退役：batch.js 不在盘。
  obs(
    'B8/retired/batch-template-absent',
    !existsSync(join(repo, 'packages', 'subagent-core', 'workflows', 'batch.js')),
    'packages/subagent-core/workflows/batch.js 已删除',
  )
  // ② 工具注册面退役：生产源码零 `name: "subagent_batch"` 注册。
  const batchToolHits = hitsOf(/name:\s*["']subagent_batch["']/)
  fact('B8/retired/batch-tool-hits', batchToolHits)
  obs('B8/retired/subagent-batch-tool-absent', batchToolHits.length === 0, { hits: batchToolHits })
  // ③ 参数面退役：maxConcurrency 无等价参数，生产源码零出现。
  const maxConcHits = hitsOf(/\bmaxConcurrency\b/)
  fact('B8/retired/max-concurrency-hits', maxConcHits)
  obs('B8/retired/max-concurrency-param-absent', maxConcHits.length === 0, { hits: maxConcHits })
  // ④ 替代面在册（指路可用）：workflow_run 工具注册 + 内置模板 review-fix-loop.js 在盘。
  const workflowRunHits = hitsOf(/name:\s*["']workflow_run["']/)
  obs('B8/retired/replacement-surface-present', workflowRunHits.length >= 1 && existsSync(join(repo, 'packages', 'subagent-core', 'workflows', 'review-fix-loop.js')), {
    workflowRunRegistrations: workflowRunHits,
  })

  if (finish('B8') === 0) {
    process.stdout.write('RETIRED B8: subagent_batch maxConcurrency 参数随 v0.13.13 退役；并发度改由 workflow 脚本结构表达（workflow_run + Promise.all），在途并发观测走 step.started/step.settled 计水。\n')
    process.stdout.write('B8_RETIRED\n')
    process.exit(0)
  }
  process.exit(1)
} catch (err) {
  process.stdout.write(`FATAL ${err && err.stack ? err.stack : String(err)}\n`)
  obs('B8/fatal', false, String(err && err.message ? err.message : err))
  process.exit(1)
}
