import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 共享 mock 布景（pi-ai / exec-skills / widget + node:fs 全桩）：
// 首行 import 保证注册先于 ../command.js 加载
import { setFsReadFileSync } from "./test-setup-fs-mock";
import "./test-setup-mocks";

// --template 直传注入的全文 fixture（vi.hoisted：vi.mock 工厂引用需先于模块体初始化）
const TEMPLATE_FILE_FIXTURE = vi.hoisted(() => "# retro skeleton\n\n## Implementation Steps\n- step one\n");

// --template 直传的全文内嵌读取（v2b：prompts 分支消费）——覆写共享 fs 桩的空串默认
setFsReadFileSync(() => TEMPLATE_FILE_FIXTURE);

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { parsePlanArgs, registerPlanCommand, resolveTemplateFile } from "../command.js";
import type { PlanAbortControllers } from "../state.js";
import { createPlanCtx, freshPendingSelect, MAX_PLAN_REQUIREMENT_LENGTH, PLAN_CONTEXT_CUSTOM_TYPE } from "../state.js";

const ALL_TOOL_NAMES = ["read", "bash", "grep", "find", "ls", "plan", "write", "edit"];
// 对齐 pi 实装注册档位：plan = direct 常驻（tool.ts 注册零 exposure 字段，pi 默认 direct，
// pi-semantics PS-91）；
// tool_search = model-only + defaultActive:false 注册（pi tool-search/index.js:11）——
// model-only 档但注册不进默认激活集，恢复集点名它 = 未 opt-in 的独立 pi 常驻激活它
const TOOL_SEARCH = "tool_search";
/**
 * 独立 pi 进入 plan 前的默认激活集（getActiveTools 语义）：不含 plan 与 tool_search。
 * plan 的排除是命令侧用例布景（激活前状态），锻炼 setActiveTools 激活路径，
 * 与 exposure 无关——注册终态 plan = direct 常驻
 */
const DEFAULT_ACTIVE_TOOLS = ALL_TOOL_NAMES.filter((n) => n !== "plan");

function createMocks() {
  let capturedHandler: (args: string, ctx: ExtensionContext) => Promise<void>;
  const planCtx = createPlanCtx();

  const pi = {
    registerCommand: vi.fn((_name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
      capturedHandler = def.handler;
    }),
    appendEntry: vi.fn(),
    setActiveTools: vi.fn(),
    getActiveTools: vi.fn(() => [...DEFAULT_ACTIVE_TOOLS]),
    sendMessage: vi.fn(),
    getCommands: vi.fn(() => []),
    getAllTools: vi.fn(() =>
      [...ALL_TOOL_NAMES, TOOL_SEARCH].map((n) => ({
        name: n,
        // plan 已转 direct 常驻（2026-10-23 裁决）；tool_search 保持 model-only 布景
        exposure: n === TOOL_SEARCH ? "model-only" : "direct",
      })),
    ),
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: "/tmp/test-project",
    sessionManager: {
      getSessionId: () => "test-session",
      getLeafId: () => null,
      getEntries: () => [] as unknown[],
    },
    ui: {
      notify: vi.fn(),
      setWidget: vi.fn(),
      setStatus: vi.fn(),
      theme: { fg: (_t: string, text: string) => text },
    },
  } as unknown as ExtensionContext;

  return {
    pi,
    ctx,
    planCtx,
    controllers: planCtx.controllers,
    getHandler: () => capturedHandler!,
  };
}

/** custom message 形态断言 helper（A2 三要素：customType/content/display + triggerTurn options；P1-P4 无 deliverAs） */
function planContextMessage(content: unknown) {
  return [{ customType: PLAN_CONTEXT_CUSTOM_TYPE, content, display: false }, { triggerTurn: true }];
}

describe("registerPlanCommand", () => {
  let pi: ExtensionAPI;
  let ctx: ExtensionContext;
  let handler: (args: string, ctx: ExtensionContext) => Promise<void>;
  let controllers: PlanAbortControllers;

  beforeEach(() => {
    vi.clearAllMocks();
    const mocks = createMocks();
    pi = mocks.pi;
    ctx = mocks.ctx;
    controllers = mocks.controllers;
    registerPlanCommand(pi, mocks.planCtx);
    handler = mocks.getHandler();
  });

  it("registers 'plan' command", () => {
    expect(pi.registerCommand).toHaveBeenCalledWith("plan", expect.objectContaining({ handler: expect.any(Function) }));
  });

  // --- abort subcommand ---

  it("abort（idle 常态格）: warn 纠偏文案 + 幂等退出——不落盘、无快照不动工具集（D-B1-1 单入口检查极性，原 info no-op 取消）", async () => {
    await handler("abort", ctx);
    expect((ctx as ReturnType<typeof createMocks>["ctx"]).ui.notify).toHaveBeenCalledWith("No active plan mode.", "warning");
    // ④ 快照式幂等（dmg-r1-2）：idle 格从未进入（无快照）→ no-op——不按 exposure
    // 档位推测重建（tool_search 实装 model-only + defaultActive:false，重建会点名激活它）
    expect(pi.setActiveTools).not.toHaveBeenCalled();
    // ② 跳过：idle 删 exit 边后 ok:false 不落盘（无噪音 exited entry）
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("abort（终态格 isActive=false）: warn 纠偏指令文案 + 不落盘（V1 ⑤ 幂等退出锚）", async () => {
    // 注入终态格：上一轮已 complete，缓存重建自 entries（空）→ 直接预置 sessions 难以
    // 穿透 handler 闭包，改走 entries 注入 completed 残留形态
    const terminalCtx = {
      ...ctx,
      sessionManager: {
        getSessionId: () => "test-session",
        getEntries: () => [
          {
            type: "custom",
            customType: "plan-state",
            data: { isActive: false, state: "completed", planFilePath: "", requirement: "", templateName: "" },
          },
        ],
      },
    } as unknown as ExtensionContext;
    await handler("abort", terminalCtx);
    expect(terminalCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Plan mode is not active"),
      "warning",
    );
    // completed 终态记录不被 exited 覆写（ok:false 跳过状态值写入，isActive=false 非坏格）
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("abort 联动（E10）：controller.abort() 先于 resetPlanState 的 entry 落盘，markDissolved('self') 先行打标", async () => {
    await handler("implement user auth", ctx);
    vi.clearAllMocks();

    // 模拟一个挂起 select 的 PendingSelect（submit-review / complete 执行方式两处共用注册表）
    const pending = freshPendingSelect(controllers, "test-session");
    const abortSpy = vi.spyOn(pending.controller, "abort");

    await handler("abort", ctx);

    // 挂起 select 被 abort（→ resolve undefined → tool execute 收尾分支 → turn 结束 → settled → busy defer 恢复）
    expect(pending.controller.signal.aborted).toBe(true);
    // D-B1-2：入口解散先打 'self' 标（同步先于 abort，等待处收尾按来源直传判别）
    expect(pending.dissolvedBy).toBe("self");
    // 顺序断言：abort 必须先于 reset entry 落盘（反序 = 挂起 select 无人 resolve → session 卡死）
    const resetCallIndex = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.findIndex(
      (c) => (c[1] as { isActive?: boolean }).isActive === false,
    );
    expect(resetCallIndex).toBeGreaterThanOrEqual(0);
    expect(abortSpy.mock.invocationCallOrder[0]).toBeLessThan(
      (pi.appendEntry as ReturnType<typeof vi.fn>).mock.invocationCallOrder[resetCallIndex],
    );
    // 注册表条目已清理
    expect(controllers.has("test-session")).toBe(false);
    // D4 回归锚·enter→abort 快照闭环（dmg-r1-2）：进入时收拢前记录的快照 = 进入前默认
    // 激活集（getActiveTools，不含 tool_search——model-only + defaultActive:false 注册不
    // 激活）；退出还原同一集合，不按 exposure 档位重建（重建会点名激活 tool_search）
    expect(pi.setActiveTools).toHaveBeenCalledTimes(1);
    expect(pi.setActiveTools).toHaveBeenCalledWith(DEFAULT_ACTIVE_TOOLS);
    const restored = (pi.setActiveTools as ReturnType<typeof vi.fn>).mock.calls[0][0] as string[];
    expect(restored).not.toContain(TOOL_SEARCH);
    expect(restored).not.toContain("plan");
  });

  // --- status subcommand ---

  it("status: notifies 'No active plan mode' when idle", async () => {
    await handler("status", ctx);
    expect((ctx as ReturnType<typeof createMocks>["ctx"]).ui.notify).toHaveBeenCalledWith("No active plan mode.", "info");
  });

  // --- already active + new args ---

  it("warns when already active and args provided", async () => {
    // First enter plan mode
    await handler("my feature", ctx);
    vi.clearAllMocks();

    // Try to enter again with different args
    await handler("another feature", ctx);
    expect((ctx as ReturnType<typeof createMocks>["ctx"]).ui.notify).toHaveBeenCalledWith(
      "Plan mode is already active. Use /plan abort to cancel first.",
      "warning",
    );
  });

  // --- enter plan mode ---

  it("enters plan mode with slugified path", async () => {
    await handler("Implement User Auth", ctx);

    // 目录落盘（原子唯一性）：plansRoot 父目录 recursive 建立 + 候选目录非 recursive mkdir
    expect(fs.mkdirSync).toHaveBeenCalledWith("/tmp/test-project/.tmp/plans", { recursive: true });
    expect(fs.mkdirSync).toHaveBeenCalledWith("/tmp/test-project/.tmp/plans/implement-user-auth");
    expect(pi.setActiveTools).toHaveBeenCalledWith(["read", "bash", "grep", "find", "ls", "plan", "ask_user"]);
    expect(pi.sendMessage).toHaveBeenCalledWith(...planContextMessage(expect.stringContaining("[PLAN MODE]")));
    expect(pi.sendMessage).toHaveBeenCalledWith(...planContextMessage(expect.stringContaining("Implement User Auth")));
    expect(pi.appendEntry).toHaveBeenCalledWith("plan-state", {
      isActive: true,
      planFilePath: "/tmp/test-project/.tmp/plans/implement-user-auth/plan.md",
      requirement: "Implement User Auth",
      templateName: "",
      templateProvided: undefined,
      skills: [],
      docs: [],
      state: "planning",
      selfReview: undefined,
      resumeHint: undefined,
      lastSubmitReviewDocsFingerprint: undefined,
    });
  });

  it("handles special characters in requirement for slug", async () => {
    await handler("Fix bug #123: 中文标题!", ctx);

    expect(fs.mkdirSync).toHaveBeenCalledWith(expect.stringContaining("/.tmp/plans/fix-bug-123"));
  });

  it("uses 'untitled' slug when no args", async () => {
    // No existing plans (readdirSync returns [])
    await handler("", ctx);

    expect(fs.mkdirSync).toHaveBeenCalledWith("/tmp/test-project/.tmp/plans/untitled");
  });

  it("超长 requirement 进入：state/entry 按 64KB 封顶，提示词仍携带全文（MF-1-3）", async () => {
    const huge = "x".repeat(MAX_PLAN_REQUIREMENT_LENGTH + 10000);
    await handler(huge, ctx);

    // entry（plan 帧数据源）封顶 + 省略标记
    const entry = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls[0][1] as { requirement: string };
    expect(entry.requirement.length).toBeLessThan(huge.length);
    expect(entry.requirement).toContain("characters omitted");
    // 进入提示词携带全文直达模型（该通路由 message content 注册表登记兜底，不在此封顶）
    const payload = (pi.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { content: string };
    expect(payload.content.length).toBeGreaterThan(MAX_PLAN_REQUIREMENT_LENGTH);
  });

  it("进入新 plan 轮次清掉 entry 重建残留的指纹基线（重置清单与 resetPlanState 对齐，MF-1-4）", async () => {
    // 旧版/异常 entry 形态：isActive=false 但指纹残留——重建进内存态后，新轮次进入
    // 不得把它当「无变化」检测基线（否则首次 submit-review 误报 unchanged）
    const staleCtx = {
      ...ctx,
      sessionManager: {
        getSessionId: () => "test-session",
        getLeafId: () => null,
        getEntries: () => [
          {
            type: "custom",
            customType: "plan-state",
            data: { isActive: false, lastSubmitReviewDocsFingerprint: "design.md:1" },
          },
        ],
      },
    } as unknown as ExtensionContext;

    await handler("second round feature", staleCtx);

    const entry = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as {
      lastSubmitReviewDocsFingerprint?: string;
    };
    expect(entry.lastSubmitReviewDocsFingerprint).toBeUndefined();
    expect(entry.isActive).toBe(true);
  });

  it("shows status when active with no args", async () => {
    await handler("my feature", ctx);
    vi.clearAllMocks();

    await handler("", ctx);
    // D6：phase 删除后 status 显示 plan 文件与模板，无档位行
    expect((ctx as ReturnType<typeof createMocks>["ctx"]).ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("my-feature/plan.md"),
      "info",
    );
    expect((ctx as ReturnType<typeof createMocks>["ctx"]).ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Template: (not selected)"),
      "info",
    );
  });

  // --- --template 直传（D5：校验 + 解析 + 最小进入）---

  /**
   * 取第一条 sendMessage 的 content 文本（fail-fast 回复 / 进入提示词共用通道），
   * 并断言 custom message 形态三要素（A2：customType/display + 无 deliverAs 时 triggerTurn）
   */
  function sentMessage(): string {
    const calls = (pi.sendMessage as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    const [payload, options] = calls[0] as [{ content: string }, Record<string, unknown>];
    expect(payload.customType).toBe(PLAN_CONTEXT_CUSTOM_TYPE);
    expect(payload.display).toBe(false);
    expect(options).toEqual({ triggerTurn: true });
    return payload.content;
  }

  // --- D10②：命令反馈 notify（display:false 注入仅 LLM 可见，用户可见性由 notify 承担） ---

  it("重入分支（存在既有 plan 文件）：notify 提示 + 选项清单仍走 display:false 注入", async () => {
    vi.mocked(fs.readdirSync).mockReturnValue(["old-plan"] as unknown as ReturnType<typeof fs.readdirSync>);
    vi.mocked(fs.statSync).mockImplementation(() => ({ isDirectory: () => true }) as unknown as fs.Stats);
    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith("/.tmp/plans/old-plan/plan.md"));
    try {
      await handler("", ctx);
    } finally {
      vi.mocked(fs.existsSync).mockImplementation(() => false);
    }

    const notify = (ctx as unknown as { ui: { notify: ReturnType<typeof vi.fn> } }).ui.notify;
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("1 existing plan file(s)"), "info");
    // LLM 注入通路不变：custom message display:false + 选项清单全文
    const message = sentMessage();
    expect(message).toContain("[PLAN MODE] Found existing plan files:");
    const calls = (pi.sendMessage as ReturnType<typeof vi.fn>).mock.calls;
    const payload = calls[0][0] as { display: boolean };
    expect(payload.display).toBe(false);
  });

  it("--skills 未知技能 fail-fast：notify error + 注入通路保留", async () => {
    await handler("复盘 --skills nope", ctx);

    const notify = (ctx as unknown as { ui: { notify: ReturnType<typeof vi.fn> } }).ui.notify;
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("unknown skill(s): nope"), "error");
    expect(sentMessage()).toContain("Failed to enter: unknown skill(s): nope");
  });

  it("--template 文件缺失 fail-fast：notify error", async () => {
    await handler("复盘 --template tpl.md", ctx);

    const notify = (ctx as unknown as { ui: { notify: ReturnType<typeof vi.fn> } }).ui.notify;
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("Template file not found"), "error");
  });

  it("进入成功：notify info 携带 planFilePath（命令反馈通道，widget 之外补可达）", async () => {
    await handler("复盘需求", ctx);

    const notify = (ctx as unknown as { ui: { notify: ReturnType<typeof vi.fn> } }).ui.notify;
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("Plan mode entered: /tmp/test-project/.tmp/plans/"),
      "info",
    );
  });

  describe("--template via /plan handler", () => {
    afterEach(() => {
      // 还原默认 existsSync=false，避免路径实现泄漏到后续用例
      vi.mocked(fs.existsSync).mockImplementation(() => false);
    });

    it("mutual exclusion with --skills: fail-fast — no entry, no tool restriction, both usage forms in reply", async () => {
      await handler("复盘 --template tpl.md --skills a", ctx);

      // 不进入计划模式（§3.1：不写 entry / 不限制工具 / 不注入计划提示词）
      expect(pi.appendEntry).not.toHaveBeenCalled();
      expect(pi.setActiveTools).not.toHaveBeenCalled();
      expect(pi.sendMessage).toHaveBeenCalledOnce();
      const message = sentMessage();
      expect(message).toContain("--template and --skills are mutually exclusive");
      expect(message).toContain("/plan <requirement> --skills a,b");
      expect(message).toContain("/plan <requirement> --template <path>");
    });

    it("missing file: fail-fast reports resolved absolute path + usage sample", async () => {
      // existsSync 默认 false（模块 mock 出厂实现）
      await handler("复盘 --template tpl.md", ctx);
      expect(pi.appendEntry).not.toHaveBeenCalled();
      expect(pi.setActiveTools).not.toHaveBeenCalled();
      const message = sentMessage();
      expect(message).toContain("Template file not found: /tmp/test-project/tpl.md");
      expect(message).toContain("e.g. /plan <requirement> --template /path/to/template.md");
    });

    it("existing non-markdown file: fail-fast reports 'Not a markdown file' (文案分家)", async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => p === "/tmp/test-project/notes.txt");
      await handler("复盘 --template notes.txt", ctx);
      expect(pi.appendEntry).not.toHaveBeenCalled();
      const message = sentMessage();
      expect(message).toContain("Not a markdown file: /tmp/test-project/notes.txt");
      expect(message).not.toContain("not found");
    });

    it("flag with no value: fail-fast (与 --skills 空值同款显式错误)", async () => {
      await handler("复盘 --template", ctx);
      expect(pi.appendEntry).not.toHaveBeenCalled();
      const message = sentMessage();
      expect(message).toContain("--template was given but no path followed it");
    });

    it("valid template: enters plan mode — basename + 直传分支（全文内嵌 + 清单段抑制，v2b 终态）", async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => p === "/tmp/test-project/docs/retro-template.md");
      await handler("retro meeting --template docs/retro-template.md", ctx);

      expect(pi.appendEntry).toHaveBeenCalledWith(
        "plan-state",
        expect.objectContaining({
          isActive: true,
          requirement: "retro meeting",
          templateName: "retro-template",
          templateProvided: true,
          skills: [],
        }),
      );
      expect(pi.setActiveTools).toHaveBeenCalledWith(["read", "bash", "grep", "find", "ls", "plan", "ask_user"]);
      const prompt = sentMessage();
      // 直传声明 + 全文内嵌（文件内容直达模型，不赌自发 read——D5）
      expect(prompt).toContain("template was provided via --template");
      expect(prompt).toContain("/tmp/test-project/docs/retro-template.md");
      expect(prompt).toContain(TEMPLATE_FILE_FIXTURE);
      expect(prompt).toContain("Do NOT call plan(action='select-template')");
      // 清单段抑制：guide 行与「模板已指定」并存会诱导画蛇添足调 select-template
      expect(prompt).not.toContain("<available-plans>");
    });

    it("spaced path with ~ prefix: whole-segment value + homedir expansion reach validation and entry", async () => {
      const spacedAbs = path.join(os.homedir(), "my plans", "retro template.md");
      vi.mocked(fs.existsSync).mockImplementation((p) => p === spacedAbs);
      await handler("retro --template ~/my plans/retro template.md", ctx);

      expect(pi.appendEntry).toHaveBeenCalledWith(
        "plan-state",
        expect.objectContaining({ isActive: true, templateName: "retro template", templateProvided: true }),
      );
      const prompt = sentMessage();
      expect(prompt).toContain(spacedAbs);
      expect(prompt).toContain(TEMPLATE_FILE_FIXTURE);
    });
  });
});

describe("parsePlanArgs (--template 整段取值语义, D5)", () => {
  it("no flag: templatePath undefined", () => {
    const parsed = parsePlanArgs("重构 auth 模块");
    expect(parsed.templatePath).toBeUndefined();
    expect(parsed.skills).toBeUndefined();
  });

  it("value = whole text after the flag — spaces preserved without quoting (整段取值)", () => {
    const parsed = parsePlanArgs("复盘事故 --template ~/docs/my retro template.md");
    expect(parsed.requirement).toBe("复盘事故");
    expect(parsed.templatePath).toBe("~/docs/my retro template.md");
  });

  it("flag at the very start leaves empty requirement", () => {
    const parsed = parsePlanArgs("--template tpl.md");
    expect(parsed.requirement).toBe("");
    expect(parsed.templatePath).toBe("tpl.md");
  });

  it("'--templatex' is not treated as the flag (word boundary)", () => {
    const parsed = parsePlanArgs("req --templatex is part of requirement");
    expect(parsed.templatePath).toBeUndefined();
    expect(parsed.requirement).toBe("req --templatex is part of requirement");
  });

  it("both flags present (either order): both parsed — caller fail-fasts mutual exclusion", () => {
    const templateFirst = parsePlanArgs("req --template a.md --skills b");
    // --template 取值 = flag 后剩余全部（到行尾，含后续 flag 字样）；--skills 按逗号切分
    expect(templateFirst.templatePath).toBe("a.md --skills b");
    expect(templateFirst.skills).toEqual(["b"]);

    const skillsFirst = parsePlanArgs("req --skills b --template a.md");
    expect(skillsFirst.templatePath).toBe("a.md");
    // --skills 同样取剩余全部按逗号切（不截断到后续 flag 字样）
    expect(skillsFirst.skills).toEqual(["b --template a.md"]);
  });
});

describe("resolveTemplateFile (D5 校验与文案分家)", () => {
  afterEach(() => {
    vi.mocked(fs.existsSync).mockImplementation(() => false);
  });

  it("empty value is an explicit error (flag given, nothing followed)", () => {
    const res = resolveTemplateFile("   ", "/tmp/test-project");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.problem).toContain("--template was given but no path followed it");
  });

  it("~ prefix expands against os.homedir and missing file reports absolute path", () => {
    const res = resolveTemplateFile("~/docs/retro.md", "/tmp/test-project");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.problem).toContain(`Template file not found: ${path.join(os.homedir(), "docs/retro.md")}`);
    }
  });

  it("~name form is not expanded (no per-user home semantics): resolves against projectDir verbatim", () => {
    // `~foo` 不是用户名展开场景（D5 最小语义：仅 `~` 本身与 `~/` 前缀展开）——
    // 按字面路径相对 projectDir 解析，不得吞进 os.homedir()
    vi.mocked(fs.existsSync).mockImplementation((p) => p === path.resolve("/tmp/test-project", "~foo/plan.md"));
    const res = resolveTemplateFile("~foo/plan.md", "/tmp/test-project");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.absPath).toBe(path.resolve("/tmp/test-project", "~foo/plan.md"));
      expect(res.absPath).not.toContain(os.homedir());
    }
  });

  it("relative path resolves against projectDir; not-found message carries usage sample", () => {
    const res = resolveTemplateFile("tpl.md", "/tmp/test-project");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.problem).toContain("Template file not found: /tmp/test-project/tpl.md");
      expect(res.problem).toContain("e.g. /plan <requirement> --template /path/to/template.md");
    }
  });

  it("existing non-markdown file reports 'Not a markdown file' (文案分家)", () => {
    vi.mocked(fs.existsSync).mockImplementation((p) => p === "/tmp/test-project/notes.txt");
    const res = resolveTemplateFile("notes.txt", "/tmp/test-project");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.problem).toContain("Not a markdown file: /tmp/test-project/notes.txt");
      expect(res.problem).not.toContain("not found");
    }
  });

  it("existing markdown file resolves ok with absolute path", () => {
    vi.mocked(fs.existsSync).mockImplementation((p) => p === "/tmp/test-project/docs/retro.md");
    const res = resolveTemplateFile("docs/retro.md", "/tmp/test-project");
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.absPath).toBe("/tmp/test-project/docs/retro.md");
  });
});
