/**
 * overlay 重构真实进程层 fixture：workflow 多形态脚本与 faux 响应队列（tests-docs 枝，F19）。
 *
 * 形态覆盖（acceptance.md B6 行）：Cycle 泳道与回边（phase 循环内重入 → PhaseOccurrence
 * re-encounter）、loopNest 标记（双层循环 → loopNest=2）、扇出组（parallel 三路）、
 * pending 虚线卡（条件分支永假 → 调用点声明但零实例）、未归属分组（run 在途改写脚本 →
 * 静态骨架与实例失配 → 绑定失败进显式分组）、骨架解析失败横幅（run 终局后脚本改非法）。
 *
 * faux 队列形态同 e2e/fixtures/skill-reload-real-helpers.ts（FauxStep 统一队列或
 * model-keyed 对象；工具名 workflow_run + 平铺 { name: <脚本绝对路径> }，见
 * mainDispatchSteps 头注的工具拆分登记）。
 */
import type { FauxStep } from './launch-app-real'
import {
  FAUX_TPS,
  SUB_MODEL_A,
  mainDispatchSteps,
  makeTempDir,
  survivorSteps,
  writeUserWorkflowScripts,
} from './skill-reload-real-helpers'

export { FAUX_TPS, SUB_MODEL_A, makeTempDir }

/** reasoning 开启的槽位演员（T3 思考全档体系；四演员清单见 launch-app-real FAUX_ACTORS） */
export const REASONING_MODEL = 'faux/faux-1-reasoning'

/** 多形态探针脚本名（e2e-map E2E-REAL-01 fixture 登记 anchor） */
export const OVERLAY_SHAPES_SCRIPT = 'overlay-shapes-probe'
/** 单 agent 长流探针脚本名（运行中态钉住窗口；形态同 tray-entry-real 的 survival probe） */
export const OVERLAY_SINGLE_SCRIPT = 'overlay-single-probe'

/** 未归属改写：把 cycle 调用点 description 改名 → 在途实例绑不上新静态骨架 */
export const UNATTRIBUTED_EDIT_FROM = "description: 'cycle-step'"
export const UNATTRIBUTED_EDIT_TO = "description: 'cycle-step-renamed'"

/**
 * 多形态脚本源码（每 sub agent 一步：gate 1 + 循环 2×(2 nested + 1 cycle) + fan 3 = 11 步）。
 * tail-step 在永假分支内 = 静态声明零实例 → pending 虚线卡。
 */
export function overlayShapesScriptSource(subModel: string): string {
  return [
    '/* @pi-meta',
    `name: ${OVERLAY_SHAPES_SCRIPT}`,
    'description: overlay DAG 形态探针（Cycle 泳道/loopNest/扇出/pending）',
    "phases: ['gate', 'cycle', 'fan', 'tail']",
    '*/',
    '',
    "phase('gate');",
    'const gate = await agent({ prompt: "gate check", model: ' + JSON.stringify(subModel) + ", description: 'gate-check' });",
    '',
    'for (let i = 0; i < 2; i++) {',
    "  phase('cycle');",
    '  for (let j = 0; j < 2; j++) {',
    '    await agent({ prompt: "nested " + i + "-" + j, model: ' + JSON.stringify(subModel) + ", description: 'nested-step' });",
    '  }',
    '  await agent({ prompt: "cycle " + i, model: ' + JSON.stringify(subModel) + ", description: 'cycle-step' });",
    '}',
    '',
    "phase('fan');",
    'await parallel([',
    '  agent({ prompt: "fan a", model: ' + JSON.stringify(subModel) + ", description: 'fan-a' }),",
    '  agent({ prompt: "fan b", model: ' + JSON.stringify(subModel) + ", description: 'fan-b' }),",
    '  agent({ prompt: "fan c", model: ' + JSON.stringify(subModel) + ", description: 'fan-c' }),",
    ']);',
    '',
    'if (gate === "never-matches") {',
    "  phase('tail');",
    '  await agent({ prompt: "tail", model: ' + JSON.stringify(subModel) + ", description: 'tail-step' });",
    '}',
    'return { done: true };',
    '',
  ].join('\n')
}

/** 单 agent 长流探针（思考档位用例可指定 reasoning 演员模型） */
export function overlaySingleScriptSource(subModel: string): string {
  return [
    '/* @pi-meta',
    `name: ${OVERLAY_SINGLE_SCRIPT}`,
    'description: overlay 实例页长流探针',
    "phases: ['probe']",
    '*/',
    '',
    "phase('probe');",
    '',
    'const outcome = await agent({',
    '  prompt: "Reply with the verification text and nothing else.",',
    '  model: ' + JSON.stringify(subModel) + ',',
    '  description: "probe-step",',
    '});',
    '',
    'return outcome;',
    '',
  ].join('\n')
}

/** 子 agent 步数（含 gate 与 fan；与 overlayShapesScriptSource 内 agent 调用数一致） */
export const OVERLAY_SHAPES_SUB_STEPS = 11

/**
 * 多形态 run 的子 agent faux 队列：前置短应答逐一消费，末步长流把 run 钉在在途态
 * 跨过断言窗口（流式 chars ↔ FAUX_TPS 换算窗口，同 tray-entry-real 的窗口策略）。
 */
export function overlayShapesSubSteps(streamChars = 600): Record<string, FauxStep[]> {
  const shortSteps: FauxStep[] = []
  for (let i = 0; i < OVERLAY_SHAPES_SUB_STEPS - 1; i++) {
    shortSteps.push({ text: `shape step ${i} done.` })
  }
  const unit = 'overlay shapes probe stream line. '
  shortSteps.push({ text: unit.repeat(Math.ceil(streamChars / unit.length)) })
  return { [SUB_MODEL_A]: shortSteps }
}

/** 多形态 run 的主对话派发队列（workflow_run 起跑 + 收尾文本，run 后台在途） */
export function overlayShapesDispatchSteps(scriptPath: string): FauxStep[] {
  return mainDispatchSteps([scriptPath], '多形态探针已在后台启动。')
}


function streamTextOf(chars: number): string {
  const unit = 'overlay probe stream line. '
  return unit.repeat(Math.ceil(chars / unit.length))
}

/** 写入多形态 + 单探针两个 user 级脚本，返回绝对路径（顺序同参数表） */
export function writeOverlayWorkflowScripts(
  dataDir: string,
  subModel: string,
): { shapesPath: string; singlePath: string } {
  const [shapesPath] = writeUserWorkflowScripts(dataDir, [
    { name: OVERLAY_SHAPES_SCRIPT, source: overlayShapesScriptSource(subModel) },
  ])
  const [singlePath] = writeUserWorkflowScripts(dataDir, [
    { name: OVERLAY_SINGLE_SCRIPT, source: overlaySingleScriptSource(subModel) },
  ])
  return { shapesPath, singlePath }
}
