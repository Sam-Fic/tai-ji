import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { locatePiCodingAgentDist, methodWindow } from './helpers/pi-semantics-probe.js'

const PI_DIST = locatePiCodingAgentDist()
const agentSession = PI_DIST === null ? '' : readFileSync(join(PI_DIST, 'core', 'agent-session.js'), 'utf8')
const imageProcess = PI_DIST === null ? '' : readFileSync(join(PI_DIST, 'utils', 'image-process.js'), 'utf8')
const imageResize = PI_DIST === null ? '' : readFileSync(join(PI_DIST, 'utils', 'image-resize.js'), 'utf8')

describe.skipIf(PI_DIST === null)('PS-109 pi 图片归一化提示', () => {
  it('hints 只在非流式 prompt 路径、input 钩子之后追加到 user 文本', () => {
    const prompt = methodWindow(agentSession, 'async prompt(text, options) {')
    expect(prompt, 'PS-109 漂移：prompt() 方法消失/改签名——复核 PS-109 锚点 dist/core/agent-session.js').not.toBe('')
    const hookIdx = prompt.indexOf('this._runInputHandlers(text, options?.images')
    const normalizeIdx = prompt.indexOf('this._normalizePromptImages(currentImages)')
    const appendIdx = prompt.indexOf('normalized.hints.length > 0')
    const queuedReturnIdx = prompt.indexOf('preflightResult?.("queued")')
    expect(hookIdx, 'PS-109 漂移：input 钩子调用点消失').toBeGreaterThanOrEqual(0)
    expect(normalizeIdx, 'PS-109 漂移：_normalizePromptImages 调用点消失（图片提示不再追加？）').toBeGreaterThan(hookIdx)
    expect(appendIdx, 'PS-109 漂移：hints 尾附 userText 的形态消失').toBeGreaterThan(normalizeIdx)
    expect(queuedReturnIdx, 'PS-109 漂移：流式排队早退点消失').toBeGreaterThanOrEqual(0)
    expect(
      normalizeIdx,
      'PS-109 漂移：归一化挪到流式分流之前（steer/followUp 也会被改写？）——复核 PS-109',
    ).toBeGreaterThan(queuedReturnIdx)
  })

  it('_normalizePromptImages 收集 processImage 的 hints', () => {
    const method = methodWindow(agentSession, 'async _normalizePromptImages(images) {')
    expect(method, 'PS-109 漂移：_normalizePromptImages 方法消失/改名').not.toBe('')
    expect(method).toContain('processImage(')
    expect(method).toContain('hints.push(processed.message)')
    expect(method).toContain('hints.push(...processed.hints)')
  })

  it('提示文案由 image-process 的 conversionHint / formatDimensionNote 产出', () => {
    expect(imageProcess, 'PS-109 漂移：processImage 不再合并 formatDimensionNote').toContain('formatDimensionNote(resized)')
    expect(
      imageResize,
      'PS-109 漂移：formatDimensionNote 文案改形（[Image: original …] 前缀兜底依赖该形态）——复核 PS-109',
    ).toContain('`[Image: original ${result.originalWidth}x${result.originalHeight}, displayed at ${result.width}x${result.height}.')
  })

  it('steer / followUp 排队路径不做图片归一化', () => {
    const steer = methodWindow(agentSession, 'async _queueSteer(text, images) {')
    const followUp = methodWindow(agentSession, 'async _queueFollowUp(text, images) {')
    expect(steer, 'PS-109 漂移：_queueSteer 方法消失/改名').not.toBe('')
    expect(followUp, 'PS-109 漂移：_queueFollowUp 方法消失/改名').not.toBe('')
    expect(steer).not.toContain('_normalizePromptImages')
    expect(followUp).not.toContain('_normalizePromptImages')
  })
})
