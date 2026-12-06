import { contract as subagent_bg_notify } from './subagent-bg-notify.js'
import { contract as managed_session_notify } from './managed-session-notify.js'
import { contract as workflow_result } from './workflow-result.js'

export const CONTRACTS = {
  'subagent-bg-notify': subagent_bg_notify,
  'managed-session-notify': managed_session_notify,
  'workflow-result': workflow_result,
} as const
