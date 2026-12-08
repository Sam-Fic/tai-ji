import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { locatePiCodingAgentDist, methodWindow } from './helpers/pi-semantics-probe.js'

const PI_DIST = locatePiCodingAgentDist()
const agentSession = PI_DIST === null ? '' : readFileSync(join(PI_DIST, 'core', 'agent-session.js'), 'utf8')
const imageProcess = PI_DIST === null ? '' : readFileSync(join(PI_DIST, 'utils', 'image-process.js'), 'utf8')
const imageResize = PI_DIST === null ? '' : readFileSync(join(PI_DIST, 'utils', 'image-resize.js'), 'utf8')

describe.skipIf(PI_DIST === null)('PS-109 pi 图片归一化提示', () => {
  it('hints 追加面 = 非流式起始消息（before_agent_start 之后）+ 排队投递点；prompt() 本体不再内联归一化', () => {
    const prompt = methodWindow(agentSession, 'async prompt(text, options) {')
    expect(prompt, 'PS-109 漂移：prompt() 方法消失/改签名——复核 PS-109 锚点 dist/core/agent-session.js').not.toBe('')
    expect(prompt, 'PS-109 漂移：归一化回到 prompt() 内联（1.0.0 形态）——复核 PS-109 两路径锚点').not.toContain(
      '_normalizePromptImages',
    )
    const prepareRun = methodWindow(agentSession, 'async _prepareRun(trigger) {')
    const beforeAgentStart = prepareRun.indexOf('await this._extensionRunner.emitBeforeAgentStart(trigger')
    const normalizeIdx = prepareRun.indexOf('await this._normalizePromptImages(trigger.images)')
    const appendIdx = prepareRun.indexOf('normalized.hints.length > 0')
    expect(beforeAgentStart, 'PS-109 漂移：before_agent_start 调用点消失').toBeGreaterThanOrEqual(0)
    expect(normalizeIdx, 'PS-109 漂移：_prepareRun 内归一化调用点消失').toBeGreaterThan(beforeAgentStart)
    expect(appendIdx, 'PS-109 漂移：hints 尾附 trigger.prompt 的形态消失').toBeGreaterThan(normalizeIdx)
    const handler = methodWindow(agentSession, '_handleAgentEvent = async (event) => {')
    const queuedNormalize = handler.indexOf('await this._normalizeQueuedMessageImages(event.message)')
    const extEmit = handler.indexOf('await this._emitExtensionEvent(event)')
    expect(queuedNormalize, 'PS-109 漂移：排队消息投递点归一化消失——复核 _handleAgentEvent 锚点').toBeGreaterThan(0)
    expect(queuedNormalize, 'PS-109 漂移：排队归一化挪到事件分发之后（事件与持久化会看到未改写正文）').toBeLessThan(extEmit)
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

  it('steer / followUp 排队入列路径不做图片归一化（归一化在投递点 _handleAgentEvent）', () => {
    const steer = methodWindow(agentSession, 'async _queueSteer(text, images) {')
    const followUp = methodWindow(agentSession, 'async _queueFollowUp(text, images) {')
    expect(steer, 'PS-109 漂移：_queueSteer 方法消失/改名').not.toBe('')
    expect(followUp, 'PS-109 漂移：_queueFollowUp 方法消失/改名').not.toBe('')
    expect(steer).not.toContain('_normalizePromptImages')
    expect(followUp).not.toContain('_normalizePromptImages')
  })
})
