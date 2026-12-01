import { SubagentBgNotifyContract } from '../../../../packages/extension-protocol/src/contracts/subagent-bg-notify'
import type { Static } from 'typebox'

export const details = { id: 'a', status: 'paused', agent: 'x', startedAt: 1 } satisfies Static<typeof SubagentBgNotifyContract.producerSchema>
