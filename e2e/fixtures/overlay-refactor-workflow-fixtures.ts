/**
 * overlay 重构真实进程层 fixture：workflow 多形态脚本与 faux 响应队列（tests-docs 枝，F19）。
 *
 * 形态覆盖（acceptance.md B6 行）：Cycle 泳道与回边（phase 循环内重入 → PhaseOccurrence
 * re-encounter）、loopNest 标记（双层循环 → loopNest=2）、扇出组（Promise.all 同名调用点
 * 三路并发）、pending 虚线卡（永假分支调用点声明但零实例，静态归属 fan 相位列）、
 * 未归属分组（变量名派发跨两个 wildcard 声明点 → 绑定器⑤异形拒绑 → 显式分组；
 * 骨架 = journal 首帧冻结源码——运行中改写脚本文件不影响骨架，故未归属只能由绑定器
 * 拒绑通道确定性产生）、骨架解析失败横幅（独立 broken 探针 run：@pi-meta 合法但
 * 语法体非法 → parsed:false，随实例页呈现横幅）。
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
  writeUserWorkflowScripts,
} from './skill-reload-real-helpers'

export { FAUX_TPS, SUB_MODEL_A, makeTempDir }

/** reasoning 开启的槽位演员（T3 思考全档体系；四演员清单见 launch-app-real FAUX_ACTORS） */
export const REASONING_MODEL = 'faux/faux-1-reasoning'

/**
 * 多形态脚本源码（每 sub agent 一步：gate 1 + 循环 2×(2 nested + 1 cycle) + fan 3 +
 * extra 变量名 2 = 12 步）。并发方言 = Promise.all（沙箱 8 形参无 parallel 全局——
 * worker-script-builder WORKER_SANDBOX_HOST_NAMES）。
 *
 * 模型分槽（faux 队列按进程播种、每子进程只消费自己队列的队首——launch-app-real
 * faux-llm-ext 的 per-process 播种语义）：短步槽 SUB_MODEL_A（即时完成）；扇出槽
 * SHAPES_FAN_MODEL（队首 = 中等长流，三路并发同时流式 → 同卡时间重叠 → 扇出组 ×3；
 * 名字 fan-<i> 互异 → 不触发引擎 I7 同名互斥；静态名 = 'fan-' + i 模式声明点，三路
 * 全部绑到同一调用点 → 同卡）；钉住槽 SHAPES_PIN_MODEL（队首 = 长流，extra 两步把 run
 * 钉在在途态跨过断言窗）。tail-step 在永假分支内且静态归属 fan 相位（源码序最近的
 * phase 调用）= 声明零实例 → fan 列 pending 虚线卡。extra 两步经变量名（wildcard 声明
 * 点）派发：同相位两个 wildcard 候选 shapeKey 互异 → 绑定器⑤异形拒绑 → 未归属显式
 * 分组（确定性，不依赖文件改写）。
 */
function overlayShapesScriptSource(models: { short: string; fan: string; pin: string }): string {
  const short = JSON.stringify(models.short)
  const fan = JSON.stringify(models.fan)
  const pin = JSON.stringify(models.pin)
  return [
    '/* @pi-meta',
    `name: overlay-shapes-probe`,
    'description: overlay DAG 形态探针（Cycle 泳道/loopNest/扇出/pending）',
    "phases: ['gate', 'cycle', 'fan']",
    '*/',
    '',
    "phase('gate');",
    'const gate = await agent({ prompt: "gate check", name: "gate-check", model: ' + short + ' });',
    '',
    'for (let i = 0; i < 2; i++) {',
    "  phase('cycle');",
    '  for (let j = 0; j < 2; j++) {',
    '    await agent({ prompt: "nested " + i + "-" + j, name: "nested-step", model: ' + short + ' });',
    '  }',
    '  await agent({ prompt: "cycle " + i, name: "cycle-step", model: ' + short + ' });',
    '}',
    '',
    "phase('fan');",
    'const fans = [];',
    'for (let i = 1; i <= 3; i++) {',
    '  fans.push(agent({ prompt: "fan " + i, name: "fan-" + i, model: ' + fan + ' }));',
    '}',
    'await Promise.all(fans);',
    '',
    "const extraAName = 'extra-a';",
    'const extraA = await agent({ prompt: "extra a", name: extraAName, model: ' + pin + ' });',
    "const extraBName = 'extra-b';",
    'const extraB = await agent({ prompt: "extra b", name: extraBName, model: ' + pin + ' });',
    '',
    'if (gate === "never-matches") {',
    '  await agent({ prompt: "tail", name: "tail-step", model: ' + short + ' });',
    '}',
    'return { done: true };',
    '',
  ].join('\n')
}

/** 单 agent 长流探针（思考档位用例可指定 reasoning 演员模型） */
export function overlaySingleScriptSource(subModel: string): string {
  return [
    '/* @pi-meta',
    `name: overlay-single-probe`,
    'description: overlay 实例页长流探针',
    "phases: ['probe']",
    '*/',
    '',
    "phase('probe');",
    '',
    'const outcome = await agent({',
    '  prompt: "Reply with the verification text and nothing else.",',
    '  model: ' + JSON.stringify(subModel) + ',',
    '  name: "probe-step",',
    '});',
    '',
    'return outcome;',
    '',
  ].join('\n')
}

/** 骨架解析失败探针脚本名（B6 横幅段；@pi-meta 合法 + 语法体非法 → parsed:false） */
const OVERLAY_BROKEN_SCRIPT = 'overlay-broken-probe'

/** 非法语法体脚本源码（静态安全检查通过——无 require/import；Worker 构造期 SyntaxError → run failed） */
function overlayBrokenScriptSource(): string {
  return [
    '/* @pi-meta',
    `name: ${OVERLAY_BROKEN_SCRIPT}`,
    'description: 骨架解析失败横幅探针',
    "phases: ['probe']",
    '*/',
    '',
    'this is not valid javascript !!!',
    '',
  ].join('\n')
}

/** 写入骨架解析失败探针脚本，返回绝对路径（writeUserWorkflowScripts 首位） */
export function writeOverlayBrokenScript(dataDir: string): string {
  const [brokenPath] = writeUserWorkflowScripts(dataDir, [
    { name: OVERLAY_BROKEN_SCRIPT, source: overlayBrokenScriptSource() },
  ])
  return brokenPath
}

/**
 * 多形态 run 的子 agent faux 队列（模型分槽，每槽只看重队首——per-process 播种语义）：
 * - SUB_MODEL_A（短步槽）：队首短应答，gate/nested/cycle/tail 逐一即时完成；
 * - SHAPES_FAN_MODEL（扇出槽）：队首中等长流（fanChars ≈ 15s），三路并发同时流式 →
 *   同卡时间重叠 → 扇出组 ×3；
 * - SHAPES_PIN_MODEL（钉住槽）：队首长流（pinChars ≈ 100s），extra 两步把 run 钉在
 *   在途态跨过断言窗。
 */
const SHAPES_FAN_MODEL = 'faux/faux-1-c'
/** 钉住槽演员（复用 reasoning 演员——全档体系，同时供 T3 思考全档段复用） */
const SHAPES_PIN_MODEL = 'faux/faux-1-reasoning'

/** 钉住槽默认长流字符数（≈ 100s，把 run 钉在在途态跨过断言窗） */
const SHAPES_PIN_DEFAULT_CHARS = 4000
/** 扇出槽默认中等流字符数（≈ 15s，三路并发同卡时间重叠） */
const SHAPES_FAN_DEFAULT_CHARS = 600

export function overlayShapesSubSteps(
  pinChars = SHAPES_PIN_DEFAULT_CHARS,
  fanChars = SHAPES_FAN_DEFAULT_CHARS,
): Record<string, FauxStep[]> {
  return {
    [SUB_MODEL_A]: [{ text: 'ok.' }],
    [SHAPES_FAN_MODEL]: [{ text: streamTextOf(fanChars) }],
    [SHAPES_PIN_MODEL]: [{ text: streamTextOf(pinChars) }],
  }
}

/** 多形态 run 的主对话派发队列（workflow_run 起跑 + 收尾文本，run 后台在途） */
export function overlayShapesDispatchSteps(scriptPath: string): FauxStep[] {
  return mainDispatchSteps([scriptPath], '多形态探针已在后台启动。')
}


function streamTextOf(chars: number): string {
  const unit = 'overlay probe stream line. '
  return unit.repeat(Math.ceil(chars / unit.length))
}

/**
 * 写入多形态探针脚本（模型分槽：short/fan/pin 三槽——模型语义见 overlayShapesScriptSource）。
 */
export function writeOverlayShapesScript(dataDir: string): string {
  const [shapesPath] = writeUserWorkflowScripts(dataDir, [
    {
      name: 'overlay-shapes-probe',
      source: overlayShapesScriptSource({ short: SUB_MODEL_A, fan: SHAPES_FAN_MODEL, pin: SHAPES_PIN_MODEL }),
    },
  ])
  return shapesPath
}

/**
 * 写入单步探针脚本（可重名调用——同名覆盖同文件；需多脚本变体时传不同 scriptName）。
 * 返回绝对路径。单 agent 调用：跑完后 run 即终局；subModel 队首为长流时该调用流式钉住
 * run 在途（窗口 ≈ chars/(4×TPS)）。
 */
export function writeOverlaySingleScript(dataDir: string, scriptName: string, subModel: string): string {
  const [scriptPath] = writeUserWorkflowScripts(dataDir, [
    { name: scriptName, source: overlaySingleScriptSource(subModel) },
  ])
  return scriptPath
}
