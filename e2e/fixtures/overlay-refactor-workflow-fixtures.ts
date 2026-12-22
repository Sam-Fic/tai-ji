/**
 * overlay 重构真实进程层 fixture：workflow 单步探针脚本与 faux 流式文本（tests-docs 枝，F19）。
 *
 * faux 队列形态同 e2e/fixtures/skill-reload-real-helpers.ts（FauxStep 统一队列或
 * model-keyed 对象；工具名 workflow_run + 平铺 { name: <脚本绝对路径> }，见
 * mainDispatchSteps 头注的工具拆分登记）。所有探针脚本共享 meta name
 * `overlay-single-probe`（同名 run 列表 / L2 tab 消歧断言的事实来源）。
 */
import {
  FAUX_TPS,
  SUB_MODEL_A,
  makeTempDir,
  writeUserWorkflowScripts,
} from './skill-reload-real-helpers'

export { FAUX_TPS, SUB_MODEL_A, makeTempDir }

/** reasoning 开启的槽位演员（全档体系；四演员清单见 launch-app-real FAUX_ACTORS） */
export const REASONING_MODEL = 'faux/faux-1-reasoning'

/**
 * 长流演员文本默认字符数（≈ chars/(4×FAUX_TPS) 秒窗口；4000 chars 在 FAUX_TPS=10 下
 * ≈100s，确保短步 run 已 completed 时长流 run 仍稳定 running）。
 */
export const OVERLAY_STREAM_DEFAULT_CHARS = 4000

/** 生成指定长度（约数，按 unit 向上取整）的长流响应文本 */
export function overlayStreamText(chars = OVERLAY_STREAM_DEFAULT_CHARS): string {
  const unit = 'overlay probe stream line. '
  return unit.repeat(Math.ceil(chars / unit.length))
}

/** 单 agent 长流探针（思考档位用例可指定 reasoning 演员模型；subModel 为 provider/modelId） */
export function overlaySingleScriptSource(subModel: string): string {
  return [
    '/* @pi-meta',
    'name: overlay-single-probe',
    'description: overlay 单步长流探针',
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
    'if (!outcome.ok) throw new Error(outcome.error.code + ": " + outcome.error.message);',
    'return outcome.value;',
    '',
  ].join('\n')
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
