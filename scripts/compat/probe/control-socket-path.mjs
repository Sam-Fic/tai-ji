import { buildEngineLaunchEnv } from '../../../packages/runtime/src/infra/subagent-control/engine-launch-env.ts'
import { assertSocketPathLength, getControlSocketPath } from '../../../packages/runtime/src/infra/subagent-control/paths.ts'

const dataDir = '/tmp/holder-control-fixture'
const first = getControlSocketPath(dataDir)
const second = getControlSocketPath(dataDir)
assertSocketPathLength(first)
const env = buildEngineLaunchEnv({ runtimeEnv: {}, dataDir, piAgentDir: '/tmp/pi-agent', controlSocket: first })
console.log(`path-has-pid=${/\d/.test(first) ? 1 : 0}`)
console.log(`path-stable=${first === second ? 1 : 0}`)
console.log(`env-matches-listen=${env.TAIJI_SUBAGENT_CONTROL_SOCKET === first ? 1 : 0}`)
if (first !== second || env.TAIJI_SUBAGENT_CONTROL_SOCKET !== first) process.exitCode = 1
