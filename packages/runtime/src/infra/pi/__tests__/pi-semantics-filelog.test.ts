import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { locatePiCodingAgentDist, locatePiDist, methodWindow } from './helpers/pi-semantics-probe.js'

const PI_DIST = locatePiCodingAgentDist()
const mainJs = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'main.js'), 'utf8')
const agentSession = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'core', 'agent-session.js'), 'utf8')
const sessionManager = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'core', 'session-manager.js'), 'utf8')
const rpcMode = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'modes', 'rpc', 'rpc-mode.js'), 'utf8')
const extensionTypes = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'core', 'extensions', 'types.d.ts'), 'utf8')
const imageProcess = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'utils', 'image-process.js'), 'utf8')
const imageResize = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'utils', 'image-resize.js'), 'utf8')
const PI_AGENT_CORE_DIST = locatePiDist('pi-agent-core', 'agent.js')
const agentLoop = PI_AGENT_CORE_DIST === null ? '' : readFileSync(join(PI_AGENT_CORE_DIST, 'agent-loop.js'), 'utf8')
// 并入自 pi-semantics-image-hint.test.ts（test-growth files 棘轮并簇，同探针家族同宿主；
// 2026-12-10 去重：原并入带来的重复声明组与本文件上方逐字重名致 PARSE_ERROR，删重复声明组，测试引用落原生段）

describe.skipIf(PI_DIST === null || PI_DIST === undefined)('filelog pi semantics', () => {
  it('public event dispatch precedes session persistence', () => {
    const handler = agentSession.slice(agentSession.indexOf('_handleAgentEvent = async'))
    const dispatch = handler.indexOf('await this._emitExtensionEvent(event)')
    const publicEmit = handler.indexOf('this._emit(event.type === "agent_end"')
    const persistence = handler.indexOf('// Handle session persistence')
    expect(dispatch).toBeGreaterThanOrEqual(0)
    expect(publicEmit).toBeGreaterThan(dispatch)
    expect(persistence).toBeGreaterThan(publicEmit)
  })

  it('message_end carries no entry id and is emitted before appendMessage', () => {
    const handler = agentSession.slice(agentSession.indexOf('_handleAgentEvent = async'))
    const persistence = handler.indexOf('// Handle session persistence')
    const messageEnd = handler.indexOf('if (event.type === "message_end")', persistence)
    const appendMessage = handler.indexOf('this.sessionManager.appendMessage(event.message)', messageEnd)
    const publicEmit = handler.indexOf('this._emit(event.type === "agent_end"')
    expect(messageEnd).toBeGreaterThan(persistence)
    expect(appendMessage).toBeGreaterThan(messageEnd)
    expect(publicEmit).toBeLessThan(messageEnd)
    expect(handler.slice(publicEmit, messageEnd)).not.toContain('entryId')
  })

  it('pi entry_appended is not emitted by ordinary message persistence', () => {
    const emits = [...agentSession.matchAll(/_emit\(\{ type: "entry_appended", entry \}\)/g)]
    expect(emits).toHaveLength(6)
    for (const emit of emits) {
      const context = agentSession.slice(Math.max(0, (emit.index ?? 0) - 400), (emit.index ?? 0) + 200)
      expect(context).not.toContain('appendMessage(')
    }
    expect(agentSession).toContain('appendCustomMessageEntry(event.message.customType')
    expect(agentSession).toContain('appendContextEdit(targetId, null)')
  })

  it('message persistence appends synchronously before returning the entry id', () => {
    const append = sessionManager.slice(sessionManager.indexOf('appendMessage(message) {'))
    const method = append.slice(0, append.indexOf('\n    /**', 1))
    expect(method).toContain('this._appendEntry(entry)')
    expect(method).toContain('return entry.id')
    const persist = sessionManager.slice(sessionManager.indexOf('_persist(entry) {'))
    const body = persist.slice(0, persist.indexOf('\n    _appendEntry', 1))
    expect(body).toContain('appendFileSync(this.sessionFile, `${JSON.stringify(entry)}\\n`)')
    expect(body).not.toMatch(/await\s+append/)
  })

  it('tree navigation is exposed only through extension command context', () => {
    expect(rpcMode).not.toMatch(/case\s+["']navigate/)
    expect(rpcMode).toContain('navigateTree: async')
    expect(extensionTypes).toContain('navigateTree(targetId: string')
  })
})

// PS-110：abort 早于流 start 时占位气泡恒建（chat-log turn-stopped 投影守卫前提）。
// 消费点见 packages/core/src/domain/chat/effects/notice-record.ts；既有人读锚点
// docs/chat-log/fact-check.parts/A.md L20（agent-loop.js:316-319）。
// ── PS-109（并入自 pi-semantics-image-hint.test.ts）─────────────────────────
// PS-109 pi 图片归一化提示的语义锁（test-growth files 棘轮并簇并入，锚点与断言原样保留）。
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

// PS-110：abort 早于流 start 时占位气泡恒建（chat-log turn-stopped 投影守卫前提）。
// 消费点见 packages/core/src/domain/chat/effects/notice-record.ts；既有人读锚点
// docs/chat-log/fact-check.parts/A.md L20（agent-loop.js:316-319）。
describe.skipIf(PI_AGENT_CORE_DIST === null)('pi-agent-core streamAssistantResponse 无 partial 收敛（PS-110）', () => {
  it('done/error 分支：无 partial 时先 emit message_start{finalMessage} 再 message_end', () => {
    const branch = agentLoop.slice(agentLoop.indexOf('case "done":'))
    const finalMessage = branch.indexOf('const finalMessage = await result()')
    const noPartialGuard = branch.indexOf('if (!addedPartial) {', finalMessage)
    const startEmit = branch.indexOf('type: "message_start", message: { ...finalMessage }', noPartialGuard)
    const endEmit = branch.indexOf('type: "message_end", message: finalMessage', noPartialGuard)
    expect(finalMessage, 'PS-110 漂移：done/error 分支的 finalMessage 取值消失——复核 agent-loop.js').toBeGreaterThanOrEqual(0)
    expect(noPartialGuard, 'PS-110 漂移：done/error 分支不再以 !addedPartial 守卫 message_start——占位气泡恒建前提破裂').toBeGreaterThan(finalMessage)
    expect(startEmit, 'PS-110 漂移：无 partial 时不再补发 message_start{finalMessage}').toBeGreaterThan(noPartialGuard)
    expect(endEmit, 'PS-110 漂移：message_end 不再位于补发 message_start 之后').toBeGreaterThan(startEmit)
  })

  it('循环后兜底路径：addedPartial=false 的 else 分支同样先 emit message_start 再 message_end', () => {
    const fallback = agentLoop.slice(agentLoop.lastIndexOf('const finalMessage = await result();'))
    const partialGuard = fallback.indexOf('if (addedPartial) {')
    const elseBranch = fallback.indexOf('else {', partialGuard)
    const startEmit = fallback.indexOf('type: "message_start", message: { ...finalMessage }', elseBranch)
    const endEmit = fallback.indexOf('type: "message_end", message: finalMessage', startEmit)
    expect(partialGuard, 'PS-110 漂移：兜底路径不再以 addedPartial 分叉——复核 agent-loop.js').toBeGreaterThanOrEqual(0)
    expect(elseBranch, 'PS-110 漂移：兜底路径的 else（无 partial）分支消失').toBeGreaterThan(partialGuard)
    expect(startEmit, 'PS-110 漂移：兜底路径无 partial 时不再补发 message_start{finalMessage}').toBeGreaterThan(elseBranch)
    expect(endEmit, 'PS-110 漂移：message_end 不再位于补发 message_start 之后').toBeGreaterThan(startEmit)
  })
})

// PS-109：pi 图片归一化提示语义（原 pi-semantics-image-hint.test.ts，dev-merge 质量门并簇）。
// PS-117：--session <不存在绝对路径> 新建并保留显式路径（宿主派发即知 sessionFile 的语义锚）。
// 消费方：subagent-core createRegisteredRecord 生成 <sessionsDir>/<subagentId>.jsonl →
// ctx.sessionFile → pi-subagent-cli spawn-args 组装 --session <path>（fresh run）。
describe.skipIf(PI_DIST === null || PI_DIST === undefined)('PS-117 --session 显式路径新建并保留', () => {
  it('resolveSessionPath：路径形态参数按 path 直通 resolvePath（含 / \\ 或 .jsonl 后缀）', () => {
    const start = mainJs.indexOf('async function resolveSessionPath(sessionArg, cwd, sessionDir) {')
    expect(start, 'PS-117 漂移：resolveSessionPath 函数消失/改名——复核 PS-117 锚点 dist/main.js').toBeGreaterThanOrEqual(0)
    const win = mainJs.slice(start, start + 1400)
    expect(win, 'PS-117 漂移：路径判定分支消失（--session 可能被当 session id 前缀解析）').toContain(
      'sessionArg.includes("/") || sessionArg.includes("\\\\") || sessionArg.endsWith(".jsonl")',
    )
    expect(win, 'PS-117 漂移：path 分支不再直通 resolvePath(sessionArg, cwd)').toContain(
      'return { type: "path", path: resolvePath(sessionArg, cwd) }',
    )
  })

  it('createSessionManager --session path 分支 → openSessionOrExit → SessionManager.open(path, sessionDir)', () => {
    const openStart = mainJs.indexOf('function openSessionOrExit(path, sessionDir) {')
    expect(openStart, 'PS-117 漂移：openSessionOrExit 消失/改名').toBeGreaterThanOrEqual(0)
    expect(mainJs.slice(openStart, openStart + 400)).toContain('return SessionManager.open(path, sessionDir);')
    const createStart = mainJs.indexOf('export async function createSessionManager(parsed, cwd, sessionDir, settingsManager) {')
    expect(createStart, 'PS-117 漂移：createSessionManager 消失/改名').toBeGreaterThanOrEqual(0)
    const win = mainJs.slice(createStart, createStart + 5000)
    expect(win, 'PS-117 漂移：--session path 分支不再走 openSessionOrExit(resolved.path, sessionDir)').toContain(
      'return openSessionOrExit(resolved.path, sessionDir);',
    )
  })

  it('_setSessionFile 不存在路径分支：newSession() 后回填 sessionFile = explicitPath（保留显式路径）', () => {
    const win = methodWindow(sessionManager, '_setSessionFile(sessionFile, preloadedFileEntries) {')
    expect(win, 'PS-117 漂移：_setSessionFile 方法消失/改签名——复核 session-manager.js').not.toBe('')
    expect(
      win,
      'PS-117 漂移：不存在路径分支不再保留 explicitPath（--session <path> 的落点会被 newSession 时间戳文件名取代）',
    ).toMatch(/else \{\s*const explicitPath = this\.sessionFile;\s*this\.newSession\(\);\s*this\.sessionFile = explicitPath;/)
  })

  it('newSession 文件名带 timestamp+sessionId（--session-id 无法预知路径，必须用 --session 绝对路径）', () => {
    const win = methodWindow(sessionManager, 'newSession(options) {')
    expect(win, 'PS-117 漂移：newSession 方法消失/改名').not.toBe('')
    expect(win).toContain('const fileTimestamp = timestamp.replace(/[:.]/g, "-");')
    expect(win).toContain('this.sessionFile = join(this.getSessionDir(), `${fileTimestamp}_${this.sessionId}.jsonl`);')
  })

  it('_persist 首写延迟门控：!flushed 且无 user/assistant 消息时早退（首条消息前文件不存在，读侧须容忍）', () => {
    const win = methodWindow(sessionManager, '_persist(entry) {')
    expect(win, 'PS-117 漂移：_persist 方法消失/改名').not.toBe('')
    expect(win).toContain('if (!this.flushed) {')
    expect(win).toContain('if (!this._hasConversation())')
    // 首写前父目录可新建（openSync "wx" 前先 mkdirSync recursive）——宿主预写的
    // <sessionsDir>/<subagentId>.jsonl 父目录在 pi 首次 flush 前可能不存在（
    // --session 显式路径的父目录由 pi 侧建，宿主只生成路径字符串）。
    expect(win, 'PS-117 漂移：首写不再确保父目录在（父目录缺失 → openSync "wx" ENOENT）').toContain(
      'mkdirSync(dirname(this.sessionFile), { recursive: true });',
    )
    expect(win).toContain('const fd = openSync(this.sessionFile, "wx");')
  })
})

// 依据锚点与消费方见 docs/pi-semantics.json PS-109 条目（guard 指向本文件）。
describe.skipIf(PI_DIST === null || PI_DIST === undefined)('PS-109 pi 图片归一化提示', () => {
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
