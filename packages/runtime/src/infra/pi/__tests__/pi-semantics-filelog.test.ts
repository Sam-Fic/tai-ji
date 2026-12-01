import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { locatePiCodingAgentDist } from './helpers/pi-semantics-probe.js'

const PI_DIST = locatePiCodingAgentDist()
const agentSession = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'core', 'agent-session.js'), 'utf8')
const sessionManager = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'core', 'session-manager.js'), 'utf8')
const rpcMode = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'modes', 'rpc', 'rpc-mode.js'), 'utf8')
const extensionTypes = PI_DIST === null || PI_DIST === undefined ? '' : readFileSync(join(PI_DIST, 'core', 'extensions', 'types.d.ts'), 'utf8')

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
