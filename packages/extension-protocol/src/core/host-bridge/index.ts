/**
 * Host Bridge 共享契约桶出口（子路径 `@zhushanwen/extension-protocol/host-bridge`）。
 *
 * 纯数据与纯函数（帧/guard/错误码/方法契约/策略/槽访问器），inline 进各扩展 bundle
 * 无副作用；有状态 PiBridgeClient 在 pi-host-bridge 包，runtime 侧 HostBridgeServer
 * 在 packages/runtime/src/infra/host-bridge/。
 */
export {
  HOST_BRIDGE_PROTOCOL_VERSION,
  HOST_BRIDGE_BOOTSTRAP_COMMAND,
  HOST_BRIDGE_BOOTSTRAP_COMMAND_LINE,
  HOST_BRIDGE_CLIENT_SLOT_KEY,
  HOST_BRIDGE_CLIENT_SLOT_VERSION,
  HOST_BRIDGE_ENDPOINT_FAMILY,
  HOST_BRIDGE_FEATURES,
  BRIDGE_FRAME_TYPES,
  HOST_BRIDGE_METHODS,
  BRIDGE_ERROR_CODES,
  CHANNEL_OUTCOMES,
  BRIDGE_SENSITIVE_FIELDS,
} from './constants'
export type { HostBridgeFeature, HostBridgeMethod, BridgeErrorCode, ChannelOutcome } from './constants'

export { ChannelRpcError, isBridgeErrorPayload } from './errors'
export type { BridgeErrorPayload, ChannelRpcErrorInit } from './errors'

export { isBridgeFrame, encodeBridgeFrame, decodeBridgeFrame, createNdjsonDecoder } from './frames'
export type {
  BridgeFrame,
  BridgeHelloFrame,
  BridgeHelloOkFrame,
  BridgeCallFrame,
  BridgeResultFrame,
  BridgeCancelFrame,
  BridgeEventFrame,
  NdjsonDecoder,
} from './frames'

export {
  HOST_BRIDGE_METHOD_POLICIES,
  HOST_DIALOG_METHODS,
  HOST_DIALOG_METHOD_FRAME,
  HOST_DIALOG_FORM_QUESTIONS_KEY,
  PI_TO_RUNTIME_METHODS,
  isHostDialogMethod,
  policyForMethod,
} from './methods'
export type {
  BridgeActor,
  BridgePrincipal,
  BridgeCallContext,
  MethodPolicy,
  PiToRuntimeMethod,
} from './methods'

export {
  isBridgeBootstrapPayload,
  encodeBootstrapArg,
  decodeBootstrapArg,
  redactBridgeSensitive,
} from './bootstrap'
export type { BridgeBootstrapPayload } from './bootstrap'

export {
  awaitChildBridgeReady,
  subscribeHostLifecycle,
} from './child-ready'
export type { ChildReadySettlement } from './child-ready'

export { registerDeferredMethod, installDeferredMethods } from './deferred-methods'
export type { DeferredMethodHandler, DeferredMethodEntry } from './deferred-methods'

export {
  getHostBridgeChannel,
  setHostBridgeChannel,
  isHostBridgeReady,
  canCallHostBridge,
  callHostBridgeOrFallback,
} from './channel'
export type {
  HostBridgeChannel,
  HostBridgeSlot,
  HostBridgeState,
  HostBridgeCallOptions,
} from './channel'
