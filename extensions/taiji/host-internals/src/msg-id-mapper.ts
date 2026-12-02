/**
 * Client UUID ↔ user entry ID mapping.
 *
 * taiji appends `<!--taiji:msg:u-<uuid>-->` to RPC prompts. The input hook strips
 * every marker and remembers the last one. After the user message is persisted,
 * the next message_start / turn_end / agent_end hook writes a custom entry that
 * maps the client UUID to the persisted user entry ID.
 *
 * The pending slot is module-level because the input and lifecycle hooks are
 * registered by the same singleton extension instance. A failed or premature
 * flush keeps the slot for the next hook; a successful append clears it.
 */

import type {
  AgentEndEvent,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  MessageEndEvent,
  MessageStartEvent,
  TurnEndEvent,
} from '@earendil-works/pi-coding-agent'
import { getLogger } from '@zhushanwen/pi-extension-logger'

const logger = getLogger('taiji-client-msg-id-mapper')

// The sender appends the authoritative marker last, so the last match wins.
const TAG_MATCH = /<!--taiji:msg:(u-[0-9a-fA-F-]{36})-->/
const TAG_STRIP = /<!--taiji:msg:u-[0-9a-fA-F-]{36}-->/g
const ENTRY_TYPE = 'taiji.client-msg-id'

let pendingClientUuid: string | undefined
let awaitingUserPersist = false

function extractClientUuid(text: string): string | undefined {
  const matches = [...text.matchAll(new RegExp(TAG_MATCH.source, 'g'))]
  return matches[matches.length - 1]?.[1]
}

/** Test-only reset for the module-level handoff slot. */
export function __resetPendingClientUuidForTest(): void {
  pendingClientUuid = undefined
  awaitingUserPersist = false
}

export function registerMsgIdMapper(pi: ExtensionAPI): void {
  pi.on('input', (event: InputEvent) => {
    try {
      if (event.source !== 'rpc') return { action: 'continue' as const }
      const clientUuid = extractClientUuid(event.text)
      if (clientUuid === undefined) return { action: 'continue' as const }
      pendingClientUuid = clientUuid
      return { action: 'transform' as const, text: event.text.replace(TAG_STRIP, '').trimEnd() }
    } catch (error) {
      logger.error('input hook error', { detail: String(error) })
      return undefined
    }
  })

  pi.on('message_end', (event: MessageEndEvent) => {
    try {
      if (event.message.role === 'user' && pendingClientUuid !== undefined) {
        awaitingUserPersist = true
      }
    } catch (error) {
      logger.error('message_end hook error', { detail: String(error) })
    }
    return undefined
  })

  const writeMapping = (ctx: ExtensionContext): void => {
    if (pendingClientUuid === undefined) return
    const userEntryId = ctx.sessionManager.getLeafId()
    if (!userEntryId) return
    pi.appendEntry(ENTRY_TYPE, {
      clientUuid: pendingClientUuid,
      userEntryId,
    })
    pendingClientUuid = undefined
    awaitingUserPersist = false
  }

  const flush = (ctx: ExtensionContext): void => {
    if (!awaitingUserPersist) return
    try {
      writeMapping(ctx)
    } catch (error) {
      logger.error('flush error', { detail: String(error) })
    }
  }

  pi.on('message_start', (_event: MessageStartEvent, ctx: ExtensionContext) => flush(ctx))
  pi.on('turn_end', (_event: TurnEndEvent, ctx: ExtensionContext) => flush(ctx))
  pi.on('agent_end', (_event: AgentEndEvent, ctx: ExtensionContext) => flush(ctx))
}
