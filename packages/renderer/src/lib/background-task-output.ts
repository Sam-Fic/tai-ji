/**
 * background-task-output —— 后台命令输出尾部的逐行展示分类（纯函数，零 Vue / DOM）。
 *
 * 数据面保持原样（output 回执 text 原样落盘）；本模块只做展示层转换：
 * - stripAnsiSequences：剥离 CSI / OSC / 简单 ESC 转义序列（输出可能带颜色控制码）；
 * - classifyBackgroundTaskOutputLine：按行首/关键字做着色分档（对齐 source/spec.md §5.4）——
 *   ✓ 成功行 success、FAIL / ✗ 错误行 danger、$ 命令行 accent、> 提示行 dim、汇总行加粗、
 *   ^C / [ 提示行 dim。
 * 消费方以文本节点逐行渲染（禁止把输出拼进 innerHTML）。
 */
export type BackgroundTaskOutputTone = 'plain' | 'ok' | 'err' | 'cmd' | 'dim' | 'sum'

export interface BackgroundTaskOutputLine { // oe-exempt:20261217:framework:后台命令输出逐行着色结果形状（解析器单实现返回契约）
  text: string
  tone: BackgroundTaskOutputTone
}

/** ANSI 转义序列：CSI（ESC [ 或 8-bit CSI U+009B）、OSC（ESC ] 或 8-bit OSC U+009D）与单字符 ESC 序列 */
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])|\u009b[0-?]*[ -/]*[@-~]|\u009d[^\u0007\u001b]*(?:\u0007|\u001b\\)/g

/** 剥掉 ANSI 转义序列（展示行永远是纯文本） */
export function stripAnsiSequences(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, '')
}

/** 行分档（与 source/index.html bashLineClass 同序：先成功/失败，再前缀，最后汇总/提示） */
export function classifyBackgroundTaskOutputLine(line: string): BackgroundTaskOutputTone {
  const trimmed = line.trim()
  if (trimmed.startsWith('\u2713')) return 'ok'
  if (trimmed.includes('FAIL') || trimmed.includes('\u2717')) return 'err'
  if (trimmed.startsWith('$')) return 'cmd'
  if (trimmed.startsWith('>')) return 'dim'
  if (/^(RUN\b|Test Files|Tests|Duration)/.test(trimmed)) return 'sum'
  if (/^(\^C|\[)/.test(trimmed)) return 'dim'
  return 'plain'
}

/** 原始输出文本 → 逐行展示模型（先整体剥 ANSI 再按行分类；空输出零行，让面板空态占位可达） */
export function backgroundTaskOutputLines(raw: string): BackgroundTaskOutputLine[] {
  if (raw === '') return []
  return stripAnsiSequences(raw)
    .split('\n')
    .map((line) => ({ text: line, tone: classifyBackgroundTaskOutputLine(line) }))
}
