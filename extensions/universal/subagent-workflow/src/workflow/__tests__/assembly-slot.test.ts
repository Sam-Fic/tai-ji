// 进程装配槽三件套（assembly / pi / hooks）单测。
//
// 断言面（assembly-slot.ts 全部导出）：
// - 槽挂 globalThis[Symbol.for(workflowNextAssembly)]，跨模块世代存活（vi.resetModules
//   + 动态重导入模拟 jiti reload：新模块实例必须读到旧世代写入的同一槽内容）；
// - 形状守卫：槽键被无关形状占据时重建新槽（不把外来对象当装配态读）；
// - getWorkflowNextAssembly / requireMainSessionId 未装配未绑定 fail-fast（可操作文案）；
// - unbindMainSessionId 解绑后 stale 绑定不可读；测试重置恢复空槽。

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  _resetWorkflowNextAssemblyForTest,
  getWorkflowNextAssembly,
  getWorkflowNextService,
  processSlot,
  requireMainSessionId,
  unbindMainSessionId,
} from "../assembly-slot.ts";
import { GLOBAL_SLOT_KEYS } from "@zhushanwen/subagent-core";
import { WorkflowOpError, type WorkflowEngine } from "@zhushanwen/subagent-core/workflow";

afterEach(() => {
  _resetWorkflowNextAssemblyForTest();
});

function fakeEngine(): WorkflowEngine {
  return { hasLiveWriter: () => false } as unknown as WorkflowEngine;
}

describe("processSlot（进程槽三件套）", () => {
  it("同世代重复取用返回同一实例（assembly/pi/hooks 三字段齐备）", () => {
    const first = processSlot();
    const second = processSlot();
    expect(second).toBe(first);
    expect(first.assembly).toBeUndefined();
    expect(first.pi).toBeUndefined();
    expect(first.hooks).toBeUndefined();
  });

  it("跨模块世代存活：resetModules 后新模块实例读到旧世代写入的同一槽", async () => {
    const firstGeneration = await import("../assembly-slot.ts");
    const engine = fakeEngine();
    firstGeneration.processSlot().assembly = { engine, mainSessionId: "sess-1" };

    vi.resetModules();
    const secondGeneration = await import("../assembly-slot.ts");

    const slot = secondGeneration.processSlot();
    expect(slot.assembly?.engine).toBe(engine);
    expect(slot.assembly?.mainSessionId).toBe("sess-1");
    expect(secondGeneration.requireMainSessionId()).toBe("sess-1");
  });

  it("形状守卫：槽键被无关形状占据时重建新槽（不读外来对象）", () => {
    const slotKey = Symbol.for(GLOBAL_SLOT_KEYS.workflowNextAssembly);
    Reflect.set(globalThis, slotKey, { unrelated: true });
    const slot = processSlot();
    expect(slot.assembly).toBeUndefined();
    expect("unrelated" in slot).toBe(false);
  });

  it("测试重置清空装配（后续读取 fail-fast）", () => {
    processSlot().assembly = { engine: fakeEngine(), mainSessionId: "sess-1" };
    _resetWorkflowNextAssemblyForTest();
    expect(() => getWorkflowNextAssembly()).toThrow(/\[workflow-next\] engine not assembled yet/);
  });
});

describe("getWorkflowNextAssembly / requireMainSessionId / unbindMainSessionId", () => {
  it("未装配：getWorkflowNextAssembly 与 requireMainSessionId 均可操作 fail-fast", () => {
    expect(() => getWorkflowNextAssembly()).toThrow(/\[workflow-next\] engine not assembled yet/);
    // requireMainSessionId 先经装配判定：未装配时抛装配错误（非绑定错误）。
    expect(() => requireMainSessionId()).toThrow(/engine not assembled yet/);
  });

  it("装配但未绑定：requireMainSessionId fail-fast；绑定后可读", () => {
    processSlot().assembly = { engine: fakeEngine(), mainSessionId: undefined };
    expect(() => requireMainSessionId()).toThrow(/root session id not bound/);
    processSlot().assembly = { engine: fakeEngine(), mainSessionId: "sess-2" };
    expect(requireMainSessionId()).toBe("sess-2");
  });

  it("getWorkflowNextService：缓存同一 WorkflowService 单实例，并把引擎内部错误映射为 WorkflowOpError", async () => {
    const list = vi.fn(async () => {
      throw new Error("raw run log store failure");
    });
    const engine = { list } as unknown as WorkflowEngine;
    processSlot().assembly = { engine, mainSessionId: "sess-1" };
    const first = getWorkflowNextService();
    const second = getWorkflowNextService();
    expect(second).toBe(first);

    let thrown: unknown;
    try {
      await first.list("sess-1");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(WorkflowOpError);
    expect(thrown instanceof Error && "code" in thrown ? String(thrown.code) : "").toBe("corrupt_run_log");

    // engine 引用不变时缓存单实例；显式替换 assembly.engine 后仍返回已缓存 service（随槽生命周期）。
    expect(getWorkflowNextService()).toBe(first);
  });

  it("unbindMainSessionId：解绑后 stale 绑定不可读；未装配时 no-op 不抛", () => {
    processSlot().assembly = { engine: fakeEngine(), mainSessionId: "sess-3" };
    unbindMainSessionId();
    expect(processSlot().assembly?.mainSessionId).toBeUndefined();
    _resetWorkflowNextAssemblyForTest();
    expect(() => unbindMainSessionId()).not.toThrow();
  });
});
