
export const GLOBAL_SLOT_KEYS = {
  
  hostServices: "@zhushanwen/subagent-core.host-services",
  
  notifyPorts: "@zhushanwen/subagent-core.notify-ports",
  
  coreSpawnedChildrenMirror: "@zhushanwen/subagent-core.coreSpawnedChildrenMirror",
  
  channelHandshake: "@zhushanwen/subagent-core.channelHandshake",
  
  modelService: "@zhushanwen/subagent-core.model-service",
  
  service: "@zhushanwen/subagent-core.service",
  
  dialogQueue: "@zhushanwen/subagent-core.dialogQueue",
  
  workflowDomainState: "@zhushanwen/subagent-core.workflowDomainState",
  
  workflowNextAssembly: "@zhushanwen/subagent-core.workflowNextAssembly",
  
  workflowNextEventPublisher: "@zhushanwen/subagent-core.workflowNextEventPublisher",
  
  loggerFacadeCache: "@zhushanwen/subagent-core.loggerFacadeCache",
  
  engineDataDirWarnState: "@zhushanwen/subagent-core.engineDataDirWarnState",
  
  activeDialogQueueRef: "@zhushanwen/subagent-core.activeDialogQueueRef",
  
  atomicWriteTmpSeq: "@zhushanwen/subagent-core.atomicWriteTmpSeq",
  
  fileLockProcessState: "@zhushanwen/subagent-core.fileLockProcessState",
  
  workflowLiveRunActors: "@zhushanwen/subagent-core.workflowLiveRunActors",
  effectiveModelStamps: "@zhushanwen/subagent-core.effectiveModelStamps",
} as const;


export type GlobalSlotName = keyof typeof GLOBAL_SLOT_KEYS;
