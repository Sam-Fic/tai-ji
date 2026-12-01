import { describe, expect, it, vi } from 'vitest'
import type { IProcessManager } from '../../ports/pi-engine.js'
import { readActivePiEntries } from '../session-pi-entries.js'

function processManager(client: { exited: boolean; getEntries: ReturnType<typeof vi.fn> }): IProcessManager {
  return { getClient: () => client } as unknown as IProcessManager
}

describe('readActivePiEntries', () => {
  it('reads only the active client and normalizes the RPC data envelope', async () => {
    const getEntries = vi.fn(async () => ({ data: { entries: [{ id: 'e1' }], leafId: 'e1' } }))
    const result = await readActivePiEntries(processManager({ exited: false, getEntries }), 's1', 'e0')
    expect(getEntries).toHaveBeenCalledWith('e0')
    expect(result).toEqual({ entries: [{ id: 'e1' }], leafId: 'e1' })
  })

  it('does not activate an inactive session', async () => {
    const getEntries = vi.fn()
    const pm = { getClient: () => undefined } as unknown as IProcessManager
    expect(await readActivePiEntries(pm, 's1')).toBeUndefined()
    expect(getEntries).not.toHaveBeenCalled()
  })

  it('ignores an exited client', async () => {
    const getEntries = vi.fn()
    expect(await readActivePiEntries(processManager({ exited: true, getEntries }), 's1')).toBeUndefined()
    expect(getEntries).not.toHaveBeenCalled()
  })
})
