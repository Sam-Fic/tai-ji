/**
 * /subagent-model 命令 handler 测试（subagent-model-switch §7.1.1，U6）。
 *
 * 覆盖（通道契约：全程不抛 + 一切结果落结果文件）：
 * - 合法 payload → service.setModel 桩 → 结果文件内容 = 应答（core SetModelReply 原样）；
 * - service.setModel 抛错 → 错误 envelope 文件且 handler 不抛；
 * - 非法 JSON（无 requestId）→ 零文件 + handler 不抛（runtime 超时路径承接）；
 * - 字段校验失败（requestId 在场）→ invalid_payload envelope；
 * - service 未就绪 → subagent_runtime_not_ready envelope；
 * - 注册形态：命令名 / TUI 模式指引（内部 RPC 通道，无 TUI 分支）。
 *
 * mock 策略：runSubagentModelRpc 依赖注入点直驱（不 mock barrel）；落盘全在 mkdtemp tmp。
 * 运行：cd extensions/universal/subagent-workflow && npx vitest run src/interface/command/__tests__/subagent-model.test.ts
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { getSubagentModelSwitchResultsDir } from "@zhushanwen/subagent-core";

import { runSubagentModelRpc, runSubagentModelSwitch } from "../subagent-model.ts";
import type { SubagentModelCommandDeps } from "../subagent-model.ts";
import subagentsWorkflowExtension from "../../../index.ts";
import { _resetWorkflowNextAssemblyForTest } from "../../../workflow/assembly-slot.ts";

vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: () => "/home/user/.pi/agent",
}));

// ── fixture ──────────────────────────────────────────────────

let root: string;
/** 信箱分区键（根会话 id fixture——非真实 pi sid 形态，纯目录名）。 */
const ROOT_SID = "sid-model-switch";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "subagent-model-cmd-"));
  // handler 经 shared getDataDir() 推导信箱目录（无显式 dataDir 入参）——数据根经 env
  // 注入，与生产链（ENV_WHITELIST_PREFIXES 注入 pi 进程）同形态。
  vi.stubEnv("TAIJI_AGENT_DATA_DIR", root);
});

afterEach(() => {
  _resetWorkflowNextAssemblyForTest();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

interface StubService { // oe-exempt:20261006:test:测试专用服务桩装配单实现为常态
  setModel: ReturnType<typeof vi.fn>;
  chatActions: { getRecordForAction: ReturnType<typeof vi.fn> };
}

function stubService(): StubService {
  return {
    setModel: vi.fn(async () => ({
      scope: "chat",
      reply: { kind: "recorded", notice: "已记录，下次执行生效。" },
    })),
    chatActions: {
      getRecordForAction: vi.fn(() => ({ id: "sa-1" }) as never),
    },
  };
}

function deps(service: StubService | null): { deps: SubagentModelCommandDeps; resultsDir: string } {
  // [session-store-layout-inversion D2/D3] 分区键 = 根会话 id；resultsDir 即信箱新布局
  //（<root>/<rootSid>/subagents/model-switch 的 tmp 等价物——公式由 core 单源，
  // handler 用 deps.resolveMainSessionId 推导，测试经同一 env 数据根断言同一目录）。
  const resultsDir = getSubagentModelSwitchResultsDir(ROOT_SID, root);
  return {
    deps: {
      getService: () => service as never,
      resolveMainSessionId: () => ROOT_SID,
    },
    resultsDir,
  };
}

function rpcCtx(mode: "rpc" | "tui" = "rpc"): { ctx: ExtensionCommandContext; notifies: Array<{ msg: string; level: string }> } {
  const notifies: Array<{ msg: string; level: string }> = [];
  const ctx = {
    mode,
    ui: { notify: (msg: string, level: string) => notifies.push({ msg, level }) },
    cwd: join(root, "proj"),
  };
  return { ctx: ctx as never, notifies };
}

const VALID_ARGS = JSON.stringify({
  requestId: "req-abc",
  subagentId: "sa-1",
  provider: "zai-coding-cn",
  modelId: "glm-5.3-flash",
  thinkingLevel: "high",
});

function resultFile(requestId: string): string {
  // [session-store-layout-inversion D2/D3] 分区键 = 根会话 id（不再有 enc 段）——布局
  // 单源在 core path-encoding（getSubagentModelSwitchResultsDir），测试按同一 env 数据
  // 根派生锚，与 handler 落点同源。
  return join(getSubagentModelSwitchResultsDir(ROOT_SID, root), `${requestId}.json`);
}

// ── 成功路 ───────────────────────────────────────────────────

describe("/subagent-model — 成功路（payload → setModel → 结果文件）", () => {
  it("合法 payload：setModel 桩收到 target/model/thinkingLevel，结果文件 = 应答原样", async () => {
    const service = stubService();
    const { deps: d } = deps(service);
    const { ctx } = rpcCtx();

    await runSubagentModelRpc(d, VALID_ARGS, ctx);

    expect(service.chatActions.getRecordForAction).toHaveBeenCalledWith("sa-1");
    expect(service.setModel).toHaveBeenCalledWith(
      { domain: "chat", record: { id: "sa-1" } },
      { provider: "zai-coding-cn", modelId: "glm-5.3-flash" },
      "high",
    );
    const raw = readFileSync(resultFile("req-abc"), "utf8");
    expect(JSON.parse(raw)).toEqual({ scope: "chat", reply: { kind: "recorded", notice: "已记录，下次执行生效。" } });
  });

  it("handler 不抛（即使 setModel 桩 resolve 失败也不向上传播）", async () => {
    const service = stubService();
    service.setModel.mockResolvedValue({ scope: "error", message: "目录无此模型（最接近的候选：X）" });
    const { deps: d } = deps(service);
    const { ctx } = rpcCtx();

    await expect(runSubagentModelRpc(d, VALID_ARGS, ctx)).resolves.toBeUndefined();
    const envelope = JSON.parse(readFileSync(resultFile("req-abc"), "utf8")) as { scope: string };
    expect(envelope.scope).toBe("error");
  });
});

// ── 失败路：envelope 且不抛 ──────────────────────────────────

describe("/subagent-model — 失败路（envelope 落盘 + 全程不抛）", () => {
  it("service.setModel 抛错：错误 envelope 文件 + handler 不抛", async () => {
    const service = stubService();
    service.setModel.mockRejectedValue(Object.assign(new Error("thinking 档位 max 在模型 X 上不可用"), { code: "thinking_level_unavailable" }));
    const { deps: d } = deps(service);
    const { ctx } = rpcCtx();

    await expect(runSubagentModelRpc(d, VALID_ARGS, ctx)).resolves.toBeUndefined();

    const envelope = JSON.parse(readFileSync(resultFile("req-abc"), "utf8")) as {
      error: { code: string; message: string; recovery: string };
    };
    expect(envelope.error.code).toBe("thinking_level_unavailable");
    expect(envelope.error.message).toContain("不可用");
    expect(envelope.error.recovery).toContain("重试切换");
  });

  it("getRecordForAction 抛错（目标不存在）：envelope + handler 不抛", async () => {
    const service = stubService();
    service.chatActions.getRecordForAction.mockImplementation(() => {
      throw new Error("record sa-ghost not found");
    });
    const { deps: d } = deps(service);
    const { ctx } = rpcCtx();

    await expect(runSubagentModelRpc(d, VALID_ARGS, ctx)).resolves.toBeUndefined();

    const envelope = JSON.parse(readFileSync(resultFile("req-abc"), "utf8")) as { error: { code: string } };
    expect(envelope.error.code).toBe("subagent_model_switch_failed");
  });

  it("非法 JSON（无 requestId）：零文件 + handler 不抛 + warning notify", async () => {
    const { deps: d } = deps(stubService());
    const { ctx, notifies } = rpcCtx();

    await expect(runSubagentModelRpc(d, "not-json{", ctx)).resolves.toBeUndefined();
    expect(existsSync(resultFile("req-abc"))).toBe(false);
    expect(notifies[0]?.level).toBe("warning");
  });

  it("字段校验失败（缺 provider）：invalid_payload envelope", async () => {
    const { deps: d } = deps(stubService());
    const { ctx } = rpcCtx();

    const args = JSON.stringify({ requestId: "req-bad", subagentId: "sa-1", modelId: "m" });
    await runSubagentModelRpc(d, args, ctx);

    const envelope = JSON.parse(readFileSync(resultFile("req-bad"), "utf8")) as {
      error: { code: string; message: string };
    };
    expect(envelope.error.code).toBe("invalid_payload");
    expect(envelope.error.message).toContain("provider");
  });

  it("缺 subagentId：invalid_payload envelope（workflow run 级切换归 workflow_control setModel）", async () => {
    const { deps: d } = deps(stubService());
    const { ctx } = rpcCtx();

    const args = JSON.stringify({ requestId: "req-both", provider: "p", modelId: "m" });
    await runSubagentModelRpc(d, args, ctx);

    const envelope = JSON.parse(readFileSync(resultFile("req-both"), "utf8")) as { error: { code: string; message: string } };
    expect(envelope.error.code).toBe("invalid_payload");
    expect(envelope.error.message).toContain("subagentId");
  });

  it("service 未就绪（session_start 前）：subagent_runtime_not_ready envelope", async () => {
    const { deps: d } = deps(null);
    const { ctx } = rpcCtx();

    await runSubagentModelRpc(d, VALID_ARGS, ctx);

    const envelope = JSON.parse(readFileSync(resultFile("req-abc"), "utf8")) as { error: { code: string } };
    expect(envelope.error.code).toBe("subagent_runtime_not_ready");
  });
});

// ── 注册形态 ─────────────────────────────────────────────────

describe("注册形态 — 生产组合根（唯一注册点，workflow/commands.ts）", () => {
  interface CapturedCommand { // oe-exempt:20261006:test:测试专用命令捕获结构单实现为常态（同 commands-resume.test.ts 先例）
    name: string;
    description: string;
    handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  }

  function captureCommand(): CapturedCommand {
    const commands: CapturedCommand[] = [];
    const noop = (): void => {
      /* no-op */
    };
    const api = {
      registerCommand: (name: string, def: Omit<CapturedCommand, "name">) => {
        commands.push({ name, ...def });
      },
      on: noop,
      registerTool: noop,
      registerMessageRenderer: noop,
      appendEntry: noop,
      sendMessage: noop,
      events: { emit: noop, on: noop },
    };
    _resetWorkflowNextAssemblyForTest();
    subagentsWorkflowExtension(api as never);
    const matched = commands.filter((c) => c.name === "subagent-model");
    // 单注册：第二份 registerCommand 定义会被 pi loader 的 commands.set 后写覆盖。
    expect(matched).toHaveLength(1);
    return matched[0]!;
  }

  it("命令名 = subagent-model；TUI 模式 = 指引提示（内部 RPC 通道无 TUI 分支）", async () => {
    const cmd = captureCommand();
    expect(cmd.name).toBe("subagent-model");
    const { ctx, notifies } = rpcCtx("tui");
    await cmd.handler(VALID_ARGS, ctx);
    expect(notifies[0]?.level).toBe("warning");
    expect(notifies[0]?.msg).toContain("internal taiji GUI channel");
  });
});

// ── 执行内核（Host Bridge subagent.model_set 延迟方法共用）──────────────
// 契约 = 与命令 handler 同一执行体（runSubagentModelSwitch）：payload 校验 →
// service.setModel → 结构化结果（SetModelReply / 错误 envelope）直接返回；全程不抛。
// 回执承载形态分家在调用方——命令路写结果文件（上方用例覆盖），桥接路直接返回本对象
//（不落文件）。

describe("runSubagentModelSwitch — 执行内核（桥接路与命令路共用）", () => {
  it("合法 payload：setModel 收到 target/model/thinkingLevel，结构化结果直接返回（零文件）", async () => {
    const service = stubService();
    const { deps: d, resultsDir } = deps(service);

    const result = await runSubagentModelSwitch(d, {
      requestId: "req-kernel",
      subagentId: "sa-1",
      provider: "zai-coding-cn",
      modelId: "glm-5.3-flash",
      thinkingLevel: "high",
    });

    expect(result).toEqual({ scope: "chat", reply: { kind: "recorded", notice: "已记录，下次执行生效。" } });
    expect(service.setModel).toHaveBeenCalledWith(
      { domain: "chat", record: { id: "sa-1" } },
      { provider: "zai-coding-cn", modelId: "glm-5.3-flash" },
      "high",
    );
    // 桥接路跳过结果文件（信箱目录零写入）
    expect(existsSync(join(resultsDir, "req-kernel.json"))).toBe(false);
  });

  it("service.setModel 抛错：错误 envelope 直接返回（code/recovery 与命令路结果文件同形），全程不抛", async () => {
    const service = stubService();
    service.setModel.mockRejectedValue(
      Object.assign(new Error("thinking 档位 max 在模型 X 上不可用"), { code: "thinking_level_unavailable" }),
    );
    const { deps: d } = deps(service);

    const result = (await runSubagentModelSwitch(d, {
      requestId: "req-kernel-err",
      subagentId: "sa-1",
      provider: "p",
      modelId: "m",
    })) as { scope: string; error: { code: string; message: string; recovery: string } };

    expect(result.scope).toBe("error");
    expect(result.error.code).toBe("thinking_level_unavailable");
    expect(result.error.message).toContain("不可用");
    expect(result.error.recovery).toContain("重试切换");
  });

  it("service 未就绪（null）：subagent_runtime_not_ready envelope 直接返回", async () => {
    const { deps: d } = deps(null);
    const result = (await runSubagentModelSwitch(d, {
      requestId: "req-kernel-notready",
      subagentId: "sa-1",
      provider: "p",
      modelId: "m",
    })) as { error: { code: string } };
    expect(result.error.code).toBe("subagent_runtime_not_ready");
  });

  it("字段校验失败（缺 provider）：invalid_payload envelope 直接返回（service 未触达）", async () => {
    const service = stubService();
    const { deps: d } = deps(service);

    const result = (await runSubagentModelSwitch(d, {
      requestId: "req-kernel-bad",
      subagentId: "sa-1",
      modelId: "m",
    })) as { error: { code: string; message: string } };

    expect(result.error.code).toBe("invalid_payload");
    expect(result.error.message).toContain("provider");
    expect(service.setModel).not.toHaveBeenCalled();
  });
});
