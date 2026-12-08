import type { IProcessManager } from '../ports/pi-engine.js'

/** 只读当前活跃 pi 的 entry 段；不激活会话，供快照回复后的 leaf 核对。 */
export async function readActivePiEntries(
  pm: IProcessManager,
  sessionId: string,
  since?: string,
): Promise<{ entries: unknown[]; leafId: string | null } | undefined> {
  const client = pm.getClient(sessionId)
  if (client === undefined || client.exited) return undefined
  const raw: unknown = await client.getEntries(since)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const envelope = raw as Record<string, unknown>
  const data = typeof envelope['data'] === 'object' && envelope['data'] !== null && !Array.isArray(envelope['data'])
    ? envelope['data'] as Record<string, unknown>
    : envelope
  if (!Array.isArray(data['entries'])) return undefined
  return {
    entries: data['entries'],
    leafId: typeof data['leafId'] === 'string' ? data['leafId'] : null,
  }
}
