// pi runner 对外窄接口（run / cancel / setModel / steer /
// listModels / validateModel / dispose；initialize / probe / ping / read 纯协议方法随协议退役）。

import type { AgentEvent, ModelRef, SteerResult } from "./types.ts";
import type { PiModelEntry } from "./query/engine-query.ts";
import type { SpawnRunParams, SpawnRunResult, SpawnRunCallbacks } from "./runner/spawn-runner.ts";
import type { SetModelForwardOutcome } from "./runner/control-responses.ts";


export type PiRunHandle = {
  
  subagentId: string;
  
  cancel(): void;
};

export interface PiRunnerPort { // oe-exempt:20261229:framework:单实现常态接口（PiRunnerPort），测试 fake 注入用
  
  run(params: SpawnRunParams, callbacks: SpawnRunCallbacks): Promise<SpawnRunResult>;
  
  cancel(subagentId: string): Promise<void>;
  /** 按 workflow parentRunId 终止本 port 实例内该 run 的残留 task pi（镜像移除留待 close unregister）。 */
  cancelRun?(parentRunId: string): Promise<void>;
  
  setModel(subagentId: string, model: ModelRef): Promise<SetModelForwardOutcome>;
  
  steer(subagentId: string, message: string): SteerResult;
  
  listModels(): PiModelEntry[] | null;
  
  validateModel(modelRef: string | undefined): { canonicalRef: string };
  
  onEvent?(event: AgentEvent): void;
  
  dispose(): Promise<void>;
}
