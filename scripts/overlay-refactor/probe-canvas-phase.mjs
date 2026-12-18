/**
 * overlay 重构·画布阶段派生探针（验收 B13）：canvasPhaseOfEntry 走 phaseOfFacts 单源。
 *
 * 运行（仓根执行）：node --import tsx scripts/overlay-refactor/probe-canvas-phase.mjs
 * 通过 = stdout 含 canvas-phase-ok 且 exit 0；失败 = 逐条列出期望/实际并 exit 1。
 *
 * 覆盖边界：
 * - converged 优先（其余信号齐全仍判已收敛）；
 * - 审查中两通道：openMustFix > 0 或 reviewStatus === 'in-progress'；
 * - 审查停回终态（max-rounds / escalated / stuck）与 review 自身收敛（converged）不算审查中；
 * - 其余（含从未审查 reviewStatus=null）判生长中；
 * - 单源一致性：canvasPhaseOfEntry ≡ phaseOfFacts 同输入；
 * - 待修复计数 = entry.openMustFix 契约直读（>0 驱动审查中，派生不丢失不重算）。
 *
 * 导入说明：canvas-display.ts 为纯函数模块（唯一 import 为 type-only，运行时完全擦除），
 * 本探针直接相对导入，不触 store / WS / 真实 fs / 网络。
 */
import {
  canvasPhaseOfEntry,
  phaseOfFacts,
} from '../../packages/renderer/src/components/canvas/canvas-display.ts'

const failures = []

/** 最小合法 CanvasListEntry（契约形状：extension-protocol canvas/state.ts CanvasListEntry）。 */
function entry(partial = {}) {
  return {
    canvasId: 'cvs-probe',
    ownerSessionId: 'sid-probe',
    name: '探针画布',
    statement: 's',
    converged: false,
    openMustFix: 0,
    reviewStatus: null,
    ...partial,
  }
}

function check(name, actual, expected) {
  if (actual !== expected) {
    failures.push(`${name}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
  }
}

// ① converged 优先：即便有待修复与进行中审查也判已收敛
check(
  'converged=true（openMustFix>0 与 in-progress 并存）→ converged',
  canvasPhaseOfEntry(entry({ converged: true, openMustFix: 2, reviewStatus: 'in-progress' })),
  'converged',
)

// ② 审查中两通道
check('openMustFix=2 → reviewing', canvasPhaseOfEntry(entry({ openMustFix: 2 })), 'reviewing')
check('openMustFix=1 → reviewing', canvasPhaseOfEntry(entry({ openMustFix: 1 })), 'reviewing')
check(
  "reviewStatus='in-progress'（无待修复）→ reviewing",
  canvasPhaseOfEntry(entry({ reviewStatus: 'in-progress' })),
  'reviewing',
)

// ③ 仅 in-progress 算审查中：审查停回终态与 review 自身收敛都不算
for (const status of ['max-rounds', 'escalated', 'stuck']) {
  check(
    `reviewStatus='${status}'（无待修复）→ growing`,
    canvasPhaseOfEntry(entry({ reviewStatus: status })),
    'growing',
  )
}
check(
  "reviewStatus='converged'（画布未收敛）→ growing",
  canvasPhaseOfEntry(entry({ reviewStatus: 'converged' })),
  'growing',
)

// ④ 其余生长中
check('默认条目（从未审查）→ growing', canvasPhaseOfEntry(entry()), 'growing')
check('reviewStatus=null 显式 → growing', canvasPhaseOfEntry(entry({ reviewStatus: null })), 'growing')

// ⑤ 单源一致性：canvasPhaseOfEntry ≡ phaseOfFacts 同输入（单源派生不漂移）
check(
  '单源一致（reviewing 形态）',
  canvasPhaseOfEntry(entry({ reviewStatus: 'in-progress' })),
  phaseOfFacts({ converged: false, openMustFix: 0, reviewInProgress: true }),
)
check(
  '单源一致（growing 形态）',
  canvasPhaseOfEntry(entry()),
  phaseOfFacts({ converged: false, openMustFix: 0, reviewInProgress: false }),
)
check(
  '单源一致（converged 形态）',
  canvasPhaseOfEntry(entry({ converged: true })),
  phaseOfFacts({ converged: true, openMustFix: 0, reviewInProgress: false }),
)

// ⑥ 待修复计数 = entry.openMustFix（契约直读；>0 驱动审查中）
const counted = entry({ openMustFix: 3 })
check('待修复计数透传（openMustFix 原值）', counted.openMustFix, 3)
check('待修复计数>0 驱动 reviewing', canvasPhaseOfEntry(counted), 'reviewing')

if (failures.length > 0) {
  console.error(`canvas-phase-FAIL（${failures.length} 项）`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('canvas-phase-ok')
