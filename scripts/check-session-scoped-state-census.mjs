#!/usr/bin/env node
/**
 * useSessionScopedState 全仓调用点 census 检查（独立脚本）。
 *
 * 扫描设施迁自 packages/core/src/domain/chat/__tests__/store-merged-merged.test.ts 的
 * 「C-1 census 静态锁」describe 块（该测试后续改为薄包装消费本脚本）。锁的目标：
 * per-session 状态 composable（ADR-0049 useSessionScopedState 工厂）的调用入口边界——
 * 清单外出现新调用点（新文件，或已有文件内新增）即红，审阅其 scope 上下文
 * （检查上线后无 scope 误调用零运行时信号，观测损失已登记，入口静态锁是唯一防线）。
 *
 * 匹配口径（与原 C-1 测试逐字一致，改动即破坏计数兼容）：
 * - 调用点模式 = /useSessionScopedState\s*[<(]/（裸括号 + 泛型双形态，含空白变体；
 *   import 引用不命中）；计数用 g 变体（同行多调用不漏计）。
 * - 工厂定义行（`function useSessionScopedState`）不算调用点。
 * - 扫描范围 = 全仓非测试 .ts/.tsx/.vue；剪枝 node_modules/dist/build/coverage/
 *   test-results 与点前缀目录、__tests__ 目录、.spec./.test. 后缀文件。
 *
 * 退出码契约：0=合规（census 与快照逐文件一致）；3=census 与快照不符（新增/消失/
 * 计数变化，输出 diff）；1=脚本自身异常（仓库根缺失等）。
 *
 * 快照修正流程：有意新增/迁移/删除调用点后重跑本脚本，按输出 diff 更新下方
 * CENSUS_SNAPSHOT（逐文件清单而非总数——防「+1 处新调用 +1 处删除」净额抵消漏检），
 * 并在 commit message 说明变更理由。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const CALL_PATTERN = /useSessionScopedState\s*[<(]/
// 计数专用全局变体（g 标志的 lastIndex 状态会让重复 .test 结果翻转，只用于 match）
const CALL_PATTERN_G = new RegExp(CALL_PATTERN.source, 'g')
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'test-results'])

/**
 * 实测快照（来源：console-noise-triage §2 前提 3 census + C-1 实施期复测，两期口径
 * 一致；创生时点 13 个文件各 1 处非测试调用点，含模块级 2 处 drawer/control.ts 与
 * useSessionTrace.ts；后续增量见下方各 [注记]，来源在括号内标注）。
 * [display-containers §6.6 W0 五字段迁出] 新增 drawer/selection/ 五处内容域/瞬时参数分区
 * （subagent/workflow/bash-task/btw/transient——选中态迁出 DrawerControlState 的落点）。
 * [2026-10-19 drawer workflow tab 删除] 移除 drawer/selection/workflow.ts 调用点（1 处）。
 * [display-containers §7.1 u-w1-core] 新增 bottom-drawer/control.ts（底抽屉 per-session
 * 开合分区，bindDrawerSessionId 同款模块级单例）。
 * [quality-gates，main 线 5c190c7bb] 新增 BtwPanel.vue / useBtwTabData.ts 两处（非本设计引入，
 * 快照增量对账用注记——免翻 commit message 即可解释 21-13-6=2 差值）。
 * [branch-review-minors 清算，dev-0.11.2 线] 新增 useLoadMoreHistory.ts（ADR-0049 存量迁移：
 * slowLine/loadMoreError 等实例级 + watch(sessionId) 复位态转 Map 分区，updateFor 捕获 sid）。
 * [chat-flow-consistency D1 补提交] +2：useQueueEditAnchor.ts（U6 锚定分区自 composer-shell
 * 拆出成独立 composable）、useQueueRows.ts（U7 桌面撤销单飞 cancelling 分区——
 * QueueUiPartition.cancelling 存撤销中条目 clientUuid）。
 * [drawer-restyle 修剪修复] composer 草稿分区迁入 Pinia store composerDrafts.ts（跨 Composer 实例重挂保真，
 * 替换原 composer-shell.ts 内 useSessionScopedState 调用点）。 */
export const CENSUS_SNAPSHOT = {
  'packages/core/src/domain/bottom-drawer/control.ts': 1,
  'packages/core/src/domain/drawer/control.ts': 1,
  'packages/core/src/domain/drawer/selection/bash-task.ts': 1,
  'packages/core/src/domain/drawer/selection/btw.ts': 1,
  'packages/core/src/domain/drawer/selection/subagent.ts': 1,
  'packages/core/src/domain/drawer/selection/tool-call.ts': 1,
  'packages/core/src/domain/drawer/selection/transient.ts': 1,
  'packages/dom-core/src/composer/input/history.ts': 1,
  'packages/renderer/src/components/panel/MessageStream.vue': 1,
  'packages/renderer/src/components/panel/BtwPanel.vue': 1,
  'packages/renderer/src/components/panel/tray/TrayNativePanel.vue': 1,
  'packages/renderer/src/composables/features/file-tree/useGitStatus.ts': 1,
  'packages/renderer/src/composables/features/model/useContextUsage.ts': 1,
  'packages/renderer/src/composables/features/model/useGenStats.ts': 1,
  'packages/renderer/src/composables/features/sidebar/useBackgroundTasks.ts': 1,
  'packages/renderer/src/composables/features/trace/useSessionTrace.ts': 1,
  'packages/renderer/src/composables/panel/useBtwTabData.ts': 1,
  'packages/renderer/src/stores/composerDrafts.ts': 1,
  'packages/renderer/src/composables/panel/useLoadMoreHistory.ts': 1,
  'packages/renderer/src/composables/panel/useQueueEditAnchor.ts': 1,
  'packages/renderer/src/composables/panel/useQueueRows.ts': 1,
  // [model-tiers wave-2] composer 档位入口 per-session 分区（E17：session/config 档位 view
  // 拉取 + 广播 updateFor(capturedSid)，ADR-0049 Map 分区范式）
  'packages/renderer/src/composables/panel/useModelTiers.ts': 1,
  'packages/renderer/src/composables/panel/useSkillNoticeStream.ts': 1,
  'packages/core/src/domain/artifact/artifact-store.ts': 1, // artifacts + preview + comment 基建：artifact/comment renderer 侧 per-session Map 分区（ADR-0049）
  'packages/renderer/src/stores/canvas.ts': 1, // session-store-layout-inversion u-canvas：canvas store 迁 ADR-0049 Map 分区范式
  // [workflow-domain-redesign B5/G5-4] workflow-next 新域 store（per-session 分区：runs/byRun/loading/loadError/loaded，ADR-0049 Map 分区范式，updateFor(capturedSid) 显式写）
  'packages/renderer/src/stores/workflow-next.ts': 1,
  'packages/renderer/src/stores/plan-store.ts': 1,
  'packages/ui/src/extension-host/dialog-request-queue.ts': 1,
}

/** 收集非测试源码（.ts/.tsx/.vue）中的工厂调用点：{ 扫描根相对路径: 调用次数 }。
 *  rootDir 缺省 = 仓库根（CLI / pre-commit 全仓形态）；单测传 fixture 目录验证
 *  扫描机制本身（剪枝/排除/计数），不递归全仓（单测层只测逻辑、高负载极快）。
 *  不可读目录 stderr 告警后跳过（降级显形，不计入违规判定）。 */
export function collectCallSites(rootDir = REPO_ROOT) {
  const out = {}
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      console.error(`[census] 目录不可读，跳过: ${dir}（${e.code ?? e.message}）`)
      return
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
        walk(abs)
        continue
      }
      if (!entry.isFile()) continue
      if (!/\.(ts|tsx|vue)$/.test(entry.name)) continue
      if (/\.(spec|test)\.(ts|tsx|vue)$/.test(entry.name)) continue // 测试文件
      if (abs.includes(`${path.sep}__tests__${path.sep}`)) continue
      const count = countFactoryCalls(abs)
      if (count > 0) out[path.relative(rootDir, abs)] = count
    }
  }
  walk(rootDir)
  return out
}

/** 单文件工厂调用计数：逐行匹配 CALL_PATTERN（定义行排除——`export function
 *  useSessionScopedState<T>(` 同样命中锁模式但非调用点；计数用 g 变体防 lastIndex 状态翻转）。 */
function countFactoryCalls(abs) {
  const lines = readFileSync(abs, 'utf8').split('\n')
  let count = 0
  for (const line of lines) {
    if (!CALL_PATTERN.test(line)) continue
    // 工厂定义行非调用点
    if (line.includes('function useSessionScopedState')) continue
    count += (line.match(CALL_PATTERN_G) ?? []).length
  }
  return count
}

/**
 * census 与快照对账（纯函数）：返回 null（一致）或 diff 描述列表。
 * @returns {string[] | null}
 */
export function compareCensusToSnapshot(actual) {
  const diffs = []
  for (const [file, count] of Object.entries(actual)) {
    if (!(file in CENSUS_SNAPSHOT)) diffs.push(`  + 新增调用点: ${file} (${count} 处)`)
    else if (CENSUS_SNAPSHOT[file] !== count) diffs.push(`  ~ 计数变化: ${file} 快照 ${CENSUS_SNAPSHOT[file]} → 实际 ${count}`)
  }
  for (const [file, count] of Object.entries(CENSUS_SNAPSHOT)) {
    if (!(file in actual)) diffs.push(`  - 消失调用点: ${file} (快照 ${count} 处)`)
  }
  return diffs.length > 0 ? diffs : null
}

function main() {
  if (!statSync(REPO_ROOT).isDirectory()) {
    console.error(`[census] 仓库根不存在: ${REPO_ROOT}`)
    process.exit(1)
  }
  const actual = collectCallSites()
  const total = Object.values(actual).reduce((a, b) => a + b, 0)
  const snapshotTotal = Object.values(CENSUS_SNAPSHOT).reduce((a, b) => a + b, 0)
  console.log(`[census] useSessionScopedState 调用点 census：实际 ${Object.keys(actual).length} 文件 / ${total} 处（快照 ${Object.keys(CENSUS_SNAPSHOT).length} 文件 / ${snapshotTotal} 处）`)
  for (const file of Object.keys(actual).sort()) {
    console.log(`  ${actual[file]}  ${file}`)
  }
  const diffs = compareCensusToSnapshot(actual)
  if (diffs) {
    console.error('[census] census 与快照不符（清单外新调用点即红——先审阅其 scope 上下文是否满足 ADR-0049 分区范式；有意变更则按脚本头注释更新 CENSUS_SNAPSHOT）：')
    for (const d of diffs) console.error(d)
    process.exit(3)
  }
  process.exit(0)
}

// 缺省 CLI 形态；import 消费导出纯函数（vitest 薄包装）不触发主流程
if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? '')).href) {
  main()
}
