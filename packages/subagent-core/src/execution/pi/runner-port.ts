// PiRunnerPort 实装（单实现）：装配点注入宿主侧能力（raw stdout 转发、UI 请求），
// run 直接驱动 runSpawnOnce；cancel/setModel/steer/dispose 作用于本实例私有的
// active-children 账本。账本实例私有（非模块级全局）的语义后果：dispose 只杀
// 本实例拉起的 task pi——pi 宿主进程内每个 port 实例（每个窗口/会话面）互不越权，
// dispose 才敢被真正接线（模块级全局表时代它是全局杀开关，生产零调用）。

import { resolvePiAgentDir, listPiModels, validatePiModel, type PiModelEntry } from "./query/engine-query.ts";
import { createActiveChildRegistry } from "./runner/active-children.ts";
import { killPiProcess } from "@zhushanwen/pi-rpc";
import type { ModelRef } from "./types.ts";
import type { PiRunnerPort } from "./port.ts";
import type { SpawnRunParams, SpawnRunCallbacks, SpawnRunResult } from "./runner/spawn-runner.ts";
import { runSpawnOnce } from "./runner/spawn-runner.ts";
import {
  setModelOnActiveChild,
  steerActiveChild,
  type SetModelForwardOutcome,
} from "./runner/control-responses.ts";

export type { SetModelForwardOutcome };

export function createPiRunnerPort(): PiRunnerPort {
  const registry = createActiveChildRegistry();
  let disposePromise: Promise<void> | undefined;
  return {
    run(params: SpawnRunParams, callbacks: SpawnRunCallbacks): Promise<SpawnRunResult> {
      // 新 run 开始即开启新一轮生命周期：port 跨 initSession 复用时再次 dispose 仍需收割新子进程。
      disposePromise = undefined;
      return runSpawnOnce(params, callbacks, registry);
    },

    async cancel(subagentId: string): Promise<void> {
      const child = registry.get(subagentId);
      if (child === undefined) return;
      await killPiProcess(child);
    },

    async cancelRun(parentRunId: string): Promise<void> {
      await registry.killByParentRun?.(parentRunId);
    },

    async setModel(subagentId: string, model: ModelRef): Promise<SetModelForwardOutcome> {
      return setModelOnActiveChild(registry, subagentId, model);
    },

    steer(subagentId: string, message: string) {
      return steerActiveChild(registry, subagentId, message);
    },

    listModels(): PiModelEntry[] | null {
      try {
        return listPiModels(resolvePiAgentDir());
      } catch {
        return null;
      }
    },

    validateModel(modelRef: string | undefined): { canonicalRef: string } {
      return validatePiModel(modelRef, resolvePiAgentDir());
    },

    dispose(): Promise<void> {
      // 幂等：本 port 实例只收割一次账本；并发/重复 dispose 共享同一 promise。
      disposePromise ??= registry.killAll().then(() => undefined);
      return disposePromise;
    },
  };
}
