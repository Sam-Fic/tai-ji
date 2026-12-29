// src/index.ts
//
// @zhushanwen/pi-rpc —— pi 进程 RPC 公共层 barrel。
//
// 消费者：runtime（主 agent rpc-client 薄壳）+ pi-subagent-cli（stdin-writer /
// spawn-args 归并）。zcode 不经过此层（app-server 是另一协议，仅语义层对齐）。
// 设计权威源：docs/architecture/subagent-permanent-session-model.md §3.3。

export type {
  PiMessage,
  PiEventListener,
  PiInputDisposition,
  StreamingBehavior,
} from './types.ts'

export {
  PI_SPAWN_MODE_ARGS,
  PI_SPAWN_NO_EXTENSIONS,
  PI_SPAWN_SKILL_FLAG,
  PI_SPAWN_EXTENSION_FLAG,
  appendSkillArgs,
  appendExtensionArgs,
  appendToolArgs,
  toolOptionConflict,
  buildPiMainAgentArgs,
  buildPiSubagentSpawnArgs,
  parseSpawnModelRef,
} from './spawn-args.ts'
export type {
  PiMainAgentSpawnOptions,
  PiSubagentSpawnParams,
  SpawnModelRef,
} from './spawn-args.ts'

export {
  attachLfOnlyLineReader,
  createPendingRegistry,
  EARLY_FRAME_BUFFER_MAX,
  createEarlyFrameBuffer,
  tryWriteStdinLine,
  isBrokenPipeError,
} from './frame.ts'
export type {
  PendingRegistration,
  PendingRegistry,
  EarlyFrameBuffer,
  StdinWriteOutcome,
} from './frame.ts'

export {
  serializeCommandFrame,
  buildPromptParams,
  buildSteerParams,
  buildFollowUpParams,
  buildSwitchSessionParams,
  buildPromptCommandFrame,
  buildInternalCustomMessageParams,
  buildGetStateCommandFrame,
  buildGetCommandsCommandFrame,
  buildSetModelCommandFrame,
  buildUiResponseFrame,
  buildExtensionUiResponsePayload,
} from './commands.ts'
export type { PromptImageAttachment, UiResponseShape } from './commands.ts'

export { killPiProcess, KillSignalError } from './kill-chain.ts'
export type { KillableChild, KillOutcome } from './kill-chain.ts'

export { buildPiOutboundEnv } from './env.ts'
export type { BuildChildEnvFn, PiOutboundEnvOptions } from './env.ts'

export {
  parseConfigValueTemplate,
  resolveConfigValueTemplate,
  collectConfigValueEnvNames,
  isCommandConfigValue,
} from './config-value-template.ts'
export type { ConfigValueTemplatePart } from './config-value-template.ts'
