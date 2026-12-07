import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { locatePiCodingAgentDist, locatePiDist } from './helpers/pi-semantics-probe.js'

const PI_DIST = locatePiCodingAgentDist()
const agentSession = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'core', 'agent-session.js'), 'utf8')
const sessionManager = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'core', 'session-manager.js'), 'utf8')
const rpcMode = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'modes', 'rpc', 'rpc-mode.js'), 'utf8')
const extensionTypes = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'core', 'extensions', 'types.d.ts'), 'utf8')
const PI_AGENT_CORE_DIST = locatePiDist('pi-agent-core', 'agent.js')
const agentLoop = PI_AGENT_CORE_DIST === null ? '' : readFileSync(join(PI_AGENT_CORE_DIST, 'agent-loop.js'), 'utf8')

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
    expect(emits).toHaveLength(5)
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
    expect(endEmit, 'PS-110 漂移：兜底路径 message_end 不再位于补发 message_start 之后').toBeGreaterThan(startEmit)
  })
})
