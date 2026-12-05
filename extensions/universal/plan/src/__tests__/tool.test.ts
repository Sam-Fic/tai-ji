import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 共享 mock 布景（pi-ai / execution-notice / exec-skills / widget）：
// 首行 import 保证注册先于 ../tool.js 加载
import "./test-setup-mocks";

import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { UI_FORM_MARKER } from "@zhushanwen/extension-protocol";
import { detectExecSkills } from "@zhushanwen/pi-exec-skills";

import { handlePlanComplete } from "../execution-notice.js";
import { createPlanCtx, DEFAULT_PLAN_STATE } from "../state.js";
import { listTemplates } from "../templates.js";
import { buildPlanSummary, PLAN_ACTIONS, registerPlanTool, validateAction } from "../tool.js";
import { updatePlanWidget } from "../widget.js";
import { ALL_TOOL_NAMES, createExecCapture, createTestCtx } from "./test-setup";

/** Build a fake pi + ctx and capture the execute callback from registerTool. */
// D4 回归锚素材（对齐 pi 实装注册档位）：plan = direct 常驻（tool.ts 注册零 exposure
// 字段，pi 默认 direct）；tool_search = model-only + defaultActive:false 注册（pi tool-search/
// index.js:11）——model-only 档但注册不进默认激活集（agent-session _isDefaultActive：
// defaultActive !== false 才默认激活），setActiveTools 点名即声明（_applyToolLoadout 只滤
// hidden），恢复集点名它 = 未 opt-in 的独立 pi 上常驻激活它
const TOOL_SEARCH = "tool_search";
/**
 * 独立 pi 进入 plan 前的默认激活集（getActiveTools 语义）：不含 plan 与
 * tool_search（model-only + defaultActive:false）。plan 的排除是本组用例布景
 * （激活前状态），锻炼 setActiveTools 激活路径，与 exposure 无关——注册终态
 * plan = direct 常驻
 */
const DEFAULT_ACTIVE_TOOLS = ALL_TOOL_NAMES.filter((n) => n !== "plan");

function setup() {
  // 单 ctx 对象（D-B4-3）：sessions/controllers 别名 = planCtx 两表（同对象），用例断言不变
  const planCtx = createPlanCtx();
  const ctx = createTestCtx();
  const { registerTool, exec } = createExecCapture(ctx);
  const pi = {
    registerTool,
    appendEntry: vi.fn(),
    setActiveTools: vi.fn(),
    getActiveTools: vi.fn(() => [...DEFAULT_ACTIVE_TOOLS]),
    getAllTools: vi.fn(() =>
      [...ALL_TOOL_NAMES, TOOL_SEARCH].map((n) => ({
        name: n,
        // plan 已转 direct 常驻（2026-10-23 裁决）；tool_search 保持 model-only 布景
        exposure: n === TOOL_SEARCH ? "model-only" : "direct",
      })),
    ),
  } as unknown as Parameters<typeof registerPlanTool>[0];
  registerPlanTool(pi, planCtx);

  // 默认前置：已批准态（approved --approve--> dispatching 重选执行方式，consumers.md §三B）——
  // complete 的审批闸口（D1 边表）要求先过 review 流程；用例可在返回后覆写 sessions
  planCtx.states.set("test-session", {
    ...DEFAULT_PLAN_STATE,
    isActive: true,
    planFilePath: "/tmp/test-project/.tmp/plans/auth/plan.md",
    requirement: "refactor auth",
    state: "approved",
    docs: [{ fileName: "design.md", absPath: "/tmp/test-project/.tmp/plans/auth/design.md", sourceSkill: "", version: 1 }],
  });

  return { pi, planCtx, sessions: planCtx.states, controllers: planCtx.controllers, ctx, exec };
}

describe("registerPlanTool", () => {
  it("registers a tool named 'plan'", () => {
    const { pi } = setup();
    expect(pi.registerTool).toHaveBeenCalledOnce();
    expect((pi.registerTool as ReturnType<typeof vi.fn>).mock.calls[0][0].name).toBe("plan");
  });

  it("exposure 注册终态（C-ext-05，2026-10-23 ADR-0136）：direct 常驻 = 不写 exposure 字段（SDK 缺省 direct，pi-semantics PS-91）", () => {
    const { pi } = setup();
    const tool = (pi.registerTool as ReturnType<typeof vi.fn>).mock.calls[0][0] as { exposure?: string };
    // 误写 "deferred" 会把 plan 入口从模型默认可见集收走（tool_search 才可激活），此处红
    expect(tool.exposure).toBeUndefined();
  });

  it("declares executionMode 'sequential'（D-B1-4：action 就地突变共享 PlanState，串行声明消除同批并行交错）", () => {
    const { pi } = setup();
    const tool = (pi.registerTool as ReturnType<typeof vi.fn>).mock.calls[0][0] as { executionMode?: string };
    expect(tool.executionMode).toBe("sequential");
  });

  it("tool description and promptSnippet no longer mention list-template (D1 删链不留兼容通道)", () => {
    const { pi } = setup();
    const tool = (pi.registerTool as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
      description: string;
      promptSnippet: string;
    };
    expect(tool.description).not.toContain("list-template");
    expect(tool.promptSnippet).not.toContain("list-template");
  });

  // --- select-template ---
  describe("select-template", () => {
    it("throws when templateName is missing", async () => {
      const { exec } = setup();
      await expect(exec({ action: "select-template" })).rejects.toThrow("templateName is required");
    });

    it("throws when template does not exist — error carries the available name list (D7 自愈闭环)", async () => {
      const { exec } = setup();
      // 内置 5 名恒在清单（外部源只增名不删内置名），断言清单形态而非全集
      await expect(exec({ action: "select-template", templateName: "nonexistent" })).rejects.toThrow(
        /Template not found: nonexistent\. Available: .*feature-plan/,
      );
    });

    it("sets templateName and persists (D6：无 phase 写入)", async () => {
      const { exec, pi, sessions } = setup();
      // 内置模板名直接断言（templates.test.ts 覆盖清单内容，这里只测选中与持久化）
      const name = "feature-plan";
      const res = await exec({ action: "select-template", templateName: name });
      expect(res.details.templateName).toBe(name);
      expect(res.details.action).toBe("select-template");
      expect(pi.appendEntry).toHaveBeenCalledWith("plan-state", expect.objectContaining({ templateName: name }));
      const state = sessions.get("test-session") as { templateName?: string; isActive?: boolean };
      expect(state?.templateName).toBe(name);
    });

    it("content carries the winner file's full text and details has no content field (D7 全文通道唯一化)", async () => {
      const { exec, ctx } = setup();
      const res = await exec({ action: "select-template", templateName: "feature-plan" });
      const text = res.content[0].text;
      // 全文到达模型可见通道（对照同参数合并视图胜者 path 的直读——与生产侧同一次
      // 扫描语义，运行机用户级遮蔽时两路拿同一胜者，断言同样成立）
      const winner = listTemplates({ projectRoot: ctx.cwd }).find((t) => t.name === "feature-plan");
      const winnerContent = winner ? fs.readFileSync(winner.path, "utf-8") : null;
      expect(winnerContent).not.toBeNull();
      expect(text).toContain(`<template>\n${winnerContent}\n</template>`);
      // details 收窄：仅 action + templateName + summary，全文不再双份持久化
      expect(res.details).toEqual({
        action: "select-template",
        templateName: "feature-plan",
        summary: "Plan template selected: feature-plan",
      });
    });

    it("resolves from the merged view: project-level .agents/plans template is selectable (D7 合并视图)", async () => {
      // tmp 自建项目根 + 项目级模板（fs-guard 红线：写删目标 mkdtempSync 自建自删）
      const projectRoot = fs.mkdtempSync(join(tmpdir(), "plan-tool-v2b-"));
      const projectTemplateDir = join(projectRoot, ".agents", "plans");
      fs.mkdirSync(projectTemplateDir, { recursive: true });
      fs.writeFileSync(join(projectTemplateDir, "v2b-project-only.md"), "# project-owned skeleton\n");
      try {
        const { exec, ctx } = setup();
        ctx.cwd = projectRoot;
        const res = await exec({ action: "select-template", templateName: "v2b-project-only" });
        expect(res.content[0].text).toContain("# project-owned skeleton");
        expect(res.details).toEqual({
          action: "select-template",
          templateName: "v2b-project-only",
          summary: "Plan template selected: v2b-project-only",
        });
      } finally {
        fs.rmSync(projectRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      }
    });

    it("--template 直传防御：报错指向已注入全文，不带三源清单 (D7)", async () => {
      const { exec, pi, sessions } = setup();
      sessions.set("test-session", {
        ...DEFAULT_PLAN_STATE,
        isActive: true,
        planFilePath: "/tmp/test-project/.tmp/plans/retro/plan.md",
        requirement: "retro",
        templateName: "retro-template",
        templateProvided: true,
      });
      const error = await exec({ action: "select-template", templateName: "retro-template" }).then(
        () => new Error("expected rejection"),
        (e: Error) => e,
      );
      expect(error.message).toContain("template was provided via --template");
      // 不带三源清单：直传文件不在清单里，清单会误导模型改选内置模板
      expect(error.message).not.toContain("Available:");
      // 防御分支不产生任何状态写入（throw 先于 persistPlanState）
      expect(pi.appendEntry).not.toHaveBeenCalled();
    });
  });

  // --- removed actions (D1 / D3) ---
  describe("removed action rejections", () => {
    it.each(["list-template", "create-template"] as const)(
      "rejects plan(action='%s') as an unknown action with the 6-action list (D1/D3)",
      async (removed) => {
        const { exec } = setup();
        await expect(
          exec(removed === "create-template" ? { action: removed, templateName: "my-plan", templateContent: "# hello" } : { action: removed }),
        ).rejects.toThrow(
          `Unknown plan action: ${removed}. Valid actions: enter, select-template, complete, abort, register-doc, submit-review`,
        );
      },
    );
  });

  // --- renderResult 兜底（MF-1-7 旧持久化 details 形态）---
  describe("renderResult fallback for legacy details forms", () => {
    /** mock theme：renderPlanResult 只消费 fg，直通便于断言纯文本 */
    const renderTheme = {
      fg: (_token: string, text: string) => text,
    } as unknown as Theme;

    /** 注册时捕获的 renderResult（真实签名 (result, options, theme)） */
    function renderFn(pi: { registerTool: unknown }): (
      result: { content: Array<{ type: string; text?: string }>; details?: unknown },
      options: unknown,
      theme: Theme,
    ) => { render: (width: number) => string[] } {
      const tool = (pi.registerTool as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
        renderResult: (
          result: { content: Array<{ type: string; text?: string }>; details?: unknown },
          options: unknown,
          theme: Theme,
        ) => { render: (width: number) => string[] };
      };
      return tool.renderResult;
    }

    it.each([
      { action: "list-template", details: { action: "list-template", templates: ["feature-plan", "bugfix"] }, text: "Available templates: feature-plan, bugfix" },
      { action: "create-template", details: { action: "create-template" }, text: "legacy entry" },
    ])("legacy/unknown action details ($action) render without throwing, falling back to the content text", ({ details, text }) => {
      const { pi } = setup();
      const render = renderFn(pi);
      // git 2ab33c46c 旧版形态：details.action 不在现版 PlanDetails 联合内（list-template 为
      // 已删 action 的历史 entry 形态）。修复前 switch 落空返回 undefined → pi TUI 渲染循环
      // 对 undefined 调 .render() TypeError；任意未知 action 同走 default 兜底（防御未来再删）。
      const result = {
        content: [{ type: "text", text }],
        details,
      };

      const component = render(result, { expanded: false }, renderTheme);

      expect(component).toBeInstanceOf(Text);
      expect(component.render(400).join("\n")).toContain(text);
    });
  });

  // --- 收起态一行摘要（details.summary 约定，见 extension-conventions.md）---
  describe("details.summary（buildPlanSummary + renderResult 折叠分支）", () => {
    const renderTheme = {
      fg: (_token: string, text: string) => text,
    } as unknown as Theme;

    function renderFn(pi: { registerTool: unknown }): (
      result: { content: Array<{ type: string; text?: string }>; details?: unknown },
      options: { expanded: boolean },
      theme: Theme,
    ) => { render: (width: number) => string[] } {
      const tool = (pi.registerTool as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
        renderResult: (
          result: { content: Array<{ type: string; text?: string }>; details?: unknown },
          options: { expanded: boolean },
          theme: Theme,
        ) => { render: (width: number) => string[] };
      };
      return tool.renderResult;
    }

    it("buildPlanSummary 六主路径 action 逐一推导（enter requirement 折行折叠 + 40 字截断）", () => {
      const requirement = "Build a user\nmanagement module\twith JWT auth and role-based access control everywhere";
      // 折行/Tab 折叠为单空格后取首 40 字 + 省略号（码点安全截断）
      expect(buildPlanSummary({}, { action: "enter", requirement, skills: [] })).toBe(
        `Plan entered: ${"Build a user management module with JWT "}…`,
      );
      expect(buildPlanSummary({}, { action: "select-template", templateName: "feature-plan" })).toBe(
        "Plan template selected: feature-plan",
      );
      expect(buildPlanSummary({}, { action: "register-doc", fileName: "design.md", version: 1 })).toBe(
        "Plan doc registered: design.md",
      );
      expect(buildPlanSummary({}, { action: "submit-review", channel: "text", docsCount: 1 })).toBe(
        "Plan submitted for review",
      );
      // gui 通道 details 只在「用户要求修订」消费点产出——措辞不误导成等待审阅
      expect(buildPlanSummary({}, { action: "submit-review", channel: "gui", docsCount: 1 })).toBe(
        "Plan review: user requested changes",
      );
      expect(
        buildPlanSummary({}, { action: "complete", planFilePath: "p.md", execMode: "execute" }),
      ).toBe("Plan completed");
      expect(buildPlanSummary({}, { action: "abort" })).toBe("Plan aborted");
    });

    it("buildPlanSummary 边缘/失败出口（review-error 等）→ 空串（不携带 summary）", () => {
      expect(buildPlanSummary({}, { action: "review-error", reason: "inactive" })).toBe("");
      expect(buildPlanSummary({}, { action: "complete-cancelled", reason: "cancelled", source: "self" })).toBe("");
      expect(buildPlanSummary({}, { action: "complete-later", choice: "Not now" })).toBe("");
      expect(buildPlanSummary({}, { action: "review-dismissed", docsCount: 1 })).toBe("");
    });

    it("折叠 + details.summary → 单行摘要（不渲染展开态 header/body）", () => {
      const { pi } = setup();
      const render = renderFn(pi);
      const component = render(
        { content: [{ type: "text", text: "ignored" }], details: { action: "abort", summary: "Plan aborted" } },
        { expanded: false },
        renderTheme,
      );
      const text = component.render(400).join("\n");
      expect(text).toContain("Plan aborted");
      expect(text).not.toContain("Plan mode 已退出");
    });

    it("展开 → 维持原全量渲染（summary 不参与展开态）", () => {
      const { pi } = setup();
      const render = renderFn(pi);
      const component = render(
        { content: [{ type: "text", text: "ignored" }], details: { action: "abort", summary: "Plan aborted" } },
        { expanded: true },
        renderTheme,
      );
      const text = component.render(400).join("\n");
      expect(text).toContain("Plan mode 已退出");
      expect(text).not.toContain("Plan aborted");
    });
  });

  // --- complete ---
  describe("complete", () => {
    beforeEach(() => {
      // goal outcome 用例经 handlePlanComplete mock 构造结果（execute 档 tryGoalInit
      // 在 execution-notice.ts 内部自理 goal-unavailable 降级，不在本文件消费方）
      (handlePlanComplete as ReturnType<typeof vi.fn>).mockReset();
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReset();
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([]);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    /** 注册时捕获的工具定义（schema 检查用）。 */
    function registeredTool(pi: { registerTool: unknown }): Record<string, unknown> {
      return ((pi.registerTool as ReturnType<typeof vi.fn>).mock.calls[0][0]) as Record<string, unknown>;
    }

    it("schema carries no isolation field (D-B1-6: compact|direct 两档分发砍除，单一直接投递路径)", async () => {
      const { pi } = setup();
      const parameters = registeredTool(pi).parameters as {
        properties: Record<string, unknown>;
      };
      expect(parameters.properties.isolation).toBeUndefined();
    });

    it("does not advance when user picks Not now — later 边（dispatching→approved）+ later 文案，不进解散文案桶（A9 反向）", async () => {
      const { exec, ctx, pi } = setup();
      // 有 plan-exec 技能才挂表单（D7②：空集直通，暂不执行档只存在于表单内）
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([
        { name: "dev-flow", description: "d", skillEntryPath: "/tmp/skills/dev-flow/SKILL.md" },
      ]);
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue("Not now");
      const res = await exec({ action: "complete" });
      expect(res.details.action).toBe("complete-later");
      expect(res.details.choice).toBe("Not now");
      // later 档文案（D3 连带段）：已批准、未派发、可再调 complete——**不得**是外部解散文案
      expect(res.content[0].text).toContain("NOT dispatched");
      expect(res.content[0].text).toContain("plan(action='complete')");
      expect(res.content[0].text).not.toContain("interrupted");
      expect(res.content[0].text).not.toContain("exited");
      // later 边落盘：approved（批准事实保留，留在 plan mode）
      const entries = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as { state?: string });
      expect(entries.at(-1)?.state).toBe("approved");
      expect(pi.setActiveTools).not.toHaveBeenCalled();
    });

    it("turn abort during the pending execution-method select dissolves the dialog → 收尾②外部解散（review_aborted→approved，MF-1-8）", async () => {
      const { exec, ctx, pi } = setup();
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([
        { name: "dev-flow", description: "d", skillEntryPath: "/tmp/skills/dev-flow/SKILL.md" },
      ]);
      // select mock 对齐 pi 实装 createDialogPromise 语义（rpc-mode.js:48）：
      // signal 已 abort 首行短路 resolve undefined；挂起中 abort → resolve undefined
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockImplementation(
        (_title: string, _labels: string[], opts: { signal?: AbortSignal }) =>
          new Promise<string | undefined>((resolve) => {
            if (opts.signal?.aborted) {
              resolve(undefined);
              return;
            }
            opts.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
          }),
      );
      const turn = new AbortController();
      const pending = exec({ action: "complete" }, turn.signal);
      turn.abort();
      const res = await pending;
      // turn abort 级联（未经入口，不打标）→ 外部解散：dispatching --review_aborted--> approved
      expect(res.details.action).toBe("complete-cancelled");
      expect(res.details.reason).toBe("cancelled");
      expect(res.details.source).toBe("external");
      expect(res.content[0].text).toContain("interrupted");
      expect(res.content[0].text).toContain("APPROVED");
      expect(pi.setActiveTools).not.toHaveBeenCalled();
      const entries = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as { state?: string });
      expect(entries.at(-1)?.state).toBe("approved");
    });

    it("resets state and restores tools on execute — exec_chosen 边（dispatching→completed 终局）", async () => {
      const { exec, ctx, pi, planCtx } = setup();
      // 进入前快照（独立 pi 默认激活集——记录侧由 activatePlanMode / session_start 承载，
      // 此处预置模拟「进入时已记录」；enter→退出全链闭环锚在 command.test.ts abort 联动用例）
      planCtx.toolSnapshots.set("test-session", [...DEFAULT_ACTIVE_TOOLS]);
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue("Execute");
      const res = await exec({ action: "complete" });
      expect(res.details.action).toBe("complete");
      expect(res.details.execMode).toBe("execute");
      // D4 回归锚（快照式恢复 dmg-r1-2）：恢复集 = 进入前快照，不是按 exposure 档位重建——
      // 快照未含 tool_search（model-only + defaultActive:false，注册不激活）则恢复后仍不含
      expect(pi.setActiveTools).toHaveBeenLastCalledWith(DEFAULT_ACTIVE_TOOLS);
      const restored = (pi.setActiveTools as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as string[];
      expect(restored).not.toContain(TOOL_SEARCH);
      expect(restored).not.toContain("plan");
      // 消费式清槽：退出后快照不再持有（重复退出不得用旧快照覆盖此后的激活）
      expect(planCtx.toolSnapshots.has("test-session")).toBe(false);
      expect(handlePlanComplete).toHaveBeenCalled();
      // 内部路径显示为相对路径（A2 边界判断正向：projectDir 后紧随分隔符才切）
      expect(res.details.planFilePath).toBe(".tmp/plans/auth/plan.md");
      // 终局落盘：terminal='completed'（防 reset 覆写 completed，D3 连带段）
      const entries = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as { state?: string; isActive?: boolean });
      expect(entries.at(-1)).toMatchObject({ state: "completed", isActive: false });
    });

    it("A2 边界锚：兄弟前缀目录（/tmp/test-project-2）不被误切进 /tmp/test-project 的相对路径", async () => {
      const { exec, ctx, sessions } = setup();
      sessions.set("test-session", {
        ...DEFAULT_PLAN_STATE,
        isActive: true,
        planFilePath: "/tmp/test-project-2/.tmp/plans/auth/plan.md",
        requirement: "refactor auth",
        state: "approved",
        docs: [{ fileName: "design.md", absPath: "/tmp/test-project-2/.tmp/plans/auth/design.md", sourceSkill: "", version: 1 }],
      });
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue("Execute");
      const res = await exec({ action: "complete" });
      // 裸 startsWith 曾把 test-project-2 误吃进 test-project 前缀（错切为 2/.tmp/...）——
      // 边界判断（分隔符或全等）后兄弟前缀原样显示
      expect(res.details.planFilePath).toBe("/tmp/test-project-2/.tmp/plans/auth/plan.md");
    });

    it("execute choice maps to execMode execute (goal + auto-parallel 整合档)", async () => {
      const { exec, ctx } = setup();
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue("Execute");
      const res = await exec({ action: "complete" });
      expect(res.details.execMode).toBe("execute");
      expect(handlePlanComplete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "execute", undefined);
    });

    it("headless (!hasUI) defaults to execute without any select (D4 三路分流第 1 路)", async () => {
      const { exec, ctx, pi, planCtx } = setup();
      ctx.hasUI = false;
      planCtx.toolSnapshots.set("test-session", [...DEFAULT_ACTIVE_TOOLS]);
      const res = await exec({ action: "complete" });
      expect(res.details.action).toBe("complete");
      expect(res.details.execMode).toBe("execute");
      expect(ctx.ui.select).not.toHaveBeenCalled(); // 不进任何 select（noOp 软门修复）
      expect(detectExecSkills).not.toHaveBeenCalled(); // 选择已预定，跳过 skill 扫描
      // 快照式恢复：还原进入前快照（快照未含 tool_search 则恢复后仍不含）
      expect(pi.setActiveTools).toHaveBeenLastCalledWith(DEFAULT_ACTIVE_TOOLS);
      expect(handlePlanComplete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "execute", undefined);
    });

    it("detected plan-exec skills lead the option set (first + second) and map to skill:<name> with skillEntryPath (D10 重排)", async () => {
      const { exec, ctx } = setup();
      const skillEntryPath = "/tmp/fixtures/skills/dev-flow/SKILL.md";
      const secondPath = "/tmp/fixtures/skills/pr-cr-fix/SKILL.md";
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([
        { name: "dev-flow", description: "Deliver a plan via dev-flow.", skillEntryPath },
        { name: "pr-cr-fix", description: "PR lifecycle.", skillEntryPath: secondPath },
        { name: "third", description: "Beyond the cap.", skillEntryPath: "/tmp/x" },
      ]);
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue("Execute via skill: dev-flow");
      const res = await exec({ action: "complete" });

      const options = (ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls[0][1] as string[];
      // skill 前置（用户裁决：第一/第二排位），第 3 个起截断；Execute/Not now 固定收尾
      expect(options).toEqual([
        "Execute via skill: dev-flow",
        "Execute via skill: pr-cr-fix",
        "Execute",
        "Not now",
      ]);
      expect(res.details.action).toBe("complete");
      expect(res.details.execMode).toBe("skill:dev-flow");
      // skillEntryPath 数据通路：CompleteChoiceOutcome → handlePlanComplete（steer 文案的路径来源）
      expect(handlePlanComplete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "skill:dev-flow", skillEntryPath);
    });

    it("D7② 空集直通（TUI）：无 plan-exec 技能不挂任何选择器，直接走执行派发链 + 文案明示", async () => {
      const { exec, ctx, pi } = setup();
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([]);
      const res = await exec({ action: "complete" });

      // 不挂执行方式选择（恒两项死表单构造性消除，S4 通过标准）
      expect(ctx.ui.select).not.toHaveBeenCalled();
      expect(res.details.action).toBe("complete");
      expect(res.details.execMode).toBe("execute");
      expect(res.details.execModeSource).toBe("no-exec-skills");
      // 仍现扫（直通判定依赖检测结果，不是跳过检测——rpc 形态与本形态同分支，原独立用例已合并）
      expect(detectExecSkills).toHaveBeenCalled();
      // 工具结果文案明示「无 plan-exec 技能，直接执行」（不静默吞掉没弹表单的事实）
      expect(res.content[0].text).toContain("No plan-exec skill was detected");
      expect(res.content[0].text).toContain("executed directly");
      // 复用既有执行派发链（goal 桥/直执 steer）+ 终局 completed
      expect(handlePlanComplete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "execute", undefined);
      const entries = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as { state?: string });
      expect(entries.at(-1)?.state).toBe("completed");
    });

    it("execute tier carries the goal outcome into result content and details (整合档 D2)", async () => {
      const { exec, ctx } = setup();
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue("Execute");
      (handlePlanComplete as ReturnType<typeof vi.fn>).mockReturnValue({ started: false, reason: "no-steps" });
      const res = await exec({ action: "complete" });
      expect(handlePlanComplete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "execute", undefined);
      expect(res.content[0].text).toContain("Goal tracking was not started (no-steps)");
      expect(res.content[0].text).toContain("Implementation Steps"); // 恢复动作
      expect(res.details.goalOutcome).toEqual({ started: false, reason: "no-steps" });
    });

    it("successful goal outcome appends the started line", async () => {
      const { exec, ctx } = setup();
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue("Execute");
      (handlePlanComplete as ReturnType<typeof vi.fn>).mockReturnValue({ started: true });
      const res = await exec({ action: "complete" });
      expect(res.content[0].text).toContain("Goal tracking started via /goal");
      expect(res.details.goalOutcome).toEqual({ started: true });
    });

    it("no goal-bridge outcome (undefined): result keeps the plain approved line", async () => {
      const { exec, ctx } = setup();
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue("Execute");
      (handlePlanComplete as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
      const res = await exec({ action: "complete" });
      expect(res.content[0].text).toMatch(/^Plan approved\. File: /);
      expect(res.content[0].text).not.toContain("Goal tracking");
      expect(res.details.goalOutcome).toBeUndefined();
      expect(res.details.isolation).toBeUndefined(); // isolation 字段随 D-B1-6 两档分发砍除退役
    });
  });

  // --- complete · GUI 路径（taiji rpc 宿主 → uiFormInteract，D4 第 2 路）---
  describe("complete via taiji form channel", () => {
    beforeEach(() => {
      vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
      (handlePlanComplete as ReturnType<typeof vi.fn>).mockReset();
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReset();
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([]);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    function setupGui() {
      const harness = setup();
      (harness.ctx as { mode?: string }).mode = "rpc";
      return harness;
    }

    /** form 帧断言辅助：单 choice 问题的 options label 清单 */
    function formOptionLabels(selectMock: ReturnType<typeof vi.fn>): Array<{ label: string; description?: string }> {
      const payload = JSON.parse(selectMock.mock.calls[0][1][0] as string) as {
        formQuestions: Array<{ options: Array<{ label: string; description?: string }> }>;
      };
      return payload.formQuestions[0].options;
    }

    it("sends a single choice question via UI_FORM_MARKER and maps the execute answer (无 tab 条单视图；D7② 有技能才挂)", async () => {
      const { exec, ctx } = setupGui();
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([
        { name: "dev-flow", description: "d", skillEntryPath: "/tmp/skills/dev-flow/SKILL.md" },
      ]);
      (ctx.ui.select as ReturnType<typeof vi.fn>)
        .mockResolvedValue(JSON.stringify({ "Execution method": "Execute" }));
      const res = await exec({ action: "complete" });

      const title = (ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(title).toBe(UI_FORM_MARKER);
      const labels = formOptionLabels(ctx.ui.select as ReturnType<typeof vi.fn>).map((o) => o.label);
      expect(labels).toEqual([
        "Execute via skill: dev-flow",
        "Execute",
        "Not now",
      ]);
      expect(res.details.action).toBe("complete");
      expect(res.details.execMode).toBe("execute");
    });

    it("skill option carries its description into the form and maps to skill:<name>", async () => {
      const { exec, ctx } = setupGui();
      const skillEntryPath = "/tmp/fixtures/skills/dev-flow/SKILL.md";
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([
        { name: "dev-flow", description: "Deliver a plan via dev-flow.", skillEntryPath },
      ]);
      (ctx.ui.select as ReturnType<typeof vi.fn>)
        .mockResolvedValue(JSON.stringify({ "Execution method": "Execute via skill: dev-flow" }));
      const res = await exec({ action: "complete" });

      const options = formOptionLabels(ctx.ui.select as ReturnType<typeof vi.fn>);
      const skillOption = options.find((o) => o.label === "Execute via skill: dev-flow");
      expect(skillOption?.description).toBe("Deliver a plan via dev-flow.");
      expect(res.details.execMode).toBe("skill:dev-flow");
      // 对话档来源标记 + 表单恰挂一次 + 无直通文案（原 rpc 非空独立用例的增量断言并入）
      expect(res.details.execModeSource).toBe("dialog");
      expect(ctx.ui.select).toHaveBeenCalledOnce();
      expect(res.content[0].text).not.toContain("No plan-exec skill");
      expect(handlePlanComplete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "skill:dev-flow", skillEntryPath);
    });

    it("timeout via undefined resolve (signal not aborted) folds to 收尾②外部解散（构造点④，review_aborted→approved）", async () => {
      // rpc 模式 GUI 用户取消 resolve undefined，与超时不可区分（signal 未 abort 折叠
      // timeout，库层 callMarkerRpc 判别），构造点③④同折 via 'dissolved' reason='cancelled'。
      // 未经入口解散（不打标）→ 外部解散：批准事实保留，文案不得声称已退出
      const { exec, ctx, pi } = setupGui();
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([
        { name: "dev-flow", description: "d", skillEntryPath: "/tmp/skills/dev-flow/SKILL.md" },
      ]);
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
      const res = await exec({ action: "complete" });
      expect(res.details.action).toBe("complete-cancelled");
      expect(res.details.reason).toBe("cancelled");
      expect(res.details.source).toBe("external");
      expect(res.content[0].text).toContain("interrupted");
      expect(res.content[0].text).toContain("plan(action='complete')");
      expect(res.content[0].text).not.toContain("has been exited");
      expect(pi.setActiveTools).not.toHaveBeenCalled();
    });

    it("命令解散（handleAbort 全序列：markDissolved('self') + controller.abort() + reset 介入）→ 收尾② no-op（dissolvedBy 判别，不落盘）", async () => {
      // 真实通道注入 = command.ts exitPlanMode 的因果链：markDissolved('self') 与
      // controller.abort() 后 resetPlanState 同步落盘（同步临界段，无让出点）——收尾点
      // 在微任务里运行时来源已置位
      const { exec, ctx, controllers, pi } = setupGui();
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([
        { name: "dev-flow", description: "d", skillEntryPath: "/tmp/skills/dev-flow/SKILL.md" },
      ]);
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        // 模拟 exitPlanMode 入口动作（真实序列：markDissolved 先于 abort）
        const pending = controllers.get("test-session");
        pending?.markDissolved("self");
        pending?.controller.abort();
        return undefined;
      });
      const res = await exec({ action: "complete" });
      expect(res.details.action).toBe("complete-cancelled");
      expect(res.details.reason).toBe("cancelled");
      expect(res.details.source).toBe("self");
      expect(res.content[0].text).toContain("has been exited");
      expect(res.content[0].text).toContain("full tool set is restored");
      // 收尾 no-op：不追加任何落盘（reset 已由命令侧落终态）——最后一条仍是入函数时的 dispatching
      const entries = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as { state?: string });
      expect(entries.at(-1)?.state).toBe("dispatching");
      expect(pi.setActiveTools).not.toHaveBeenCalled();
    });

    it("channel-error (echo payload) folds to 收尾②外部解散（构造点⑤）with channel note, no throw", async () => {
      const { exec, ctx, pi } = setupGui();
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([
        { name: "dev-flow", description: "d", skillEntryPath: "/tmp/skills/dev-flow/SKILL.md" },
      ]);
      // echo 检测：宿主不识别 UI_FORM_MARKER 时 band 单选项 = payload 自身，点选即回显
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockImplementation(async (_t: string, options: string[]) => options[0]);
      const res = await exec({ action: "complete" });
      expect(res.details.action).toBe("complete-cancelled");
      expect(res.details.reason).toBe("channel-error");
      expect(res.details.source).toBe("external");
      expect(res.content[0].text).toContain("interrupted");
      expect(res.content[0].text).toContain("channel-error"); // 构造点原因透出
      expect(res.content[0].text).toContain("upgrade taiji"); // echo 升级指引透出
      expect(pi.setActiveTools).not.toHaveBeenCalled();
    });

    it("non-json response folds to 收尾②外部解散（构造点⑤）with channel note, no throw", async () => {
      const { exec, ctx } = setupGui();
      (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([
        { name: "dev-flow", description: "d", skillEntryPath: "/tmp/skills/dev-flow/SKILL.md" },
      ]);
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue("not-json");
      const res = await exec({ action: "complete" });
      expect(res.details.action).toBe("complete-cancelled");
      expect(res.details.reason).toBe("non-json");
      expect(res.details.source).toBe("external");
      expect(res.content[0].text).toContain("interrupted");
      expect(res.content[0].text).toContain("non-json");
    });
  });

  // --- abort ---
  describe("abort", () => {
    it("resets state and cleans up session — exit 边（活跃族非终态→exited）", async () => {
      const { exec, pi, sessions, planCtx } = setup();
      // Pre-populate a session（工具层 abort 走 exitPlanMode 单入口——命令层 abort 联动的顺序断言在 command.test.ts）
      sessions.set("test-session", {
        ...DEFAULT_PLAN_STATE,
        isActive: true,
        planFilePath: "/tmp/plan.md",
        requirement: "test",
        templateName: "t",
        skills: ["tech-design"],
        docs: [{ fileName: "design.md", absPath: "/tmp/design.md", sourceSkill: "tech-design", version: 1 }],
        state: "reviewing",
      });
      // 进入前快照（真实场景由 activatePlanMode / session_start 记录，此处预置）
      planCtx.toolSnapshots.set("test-session", [...DEFAULT_ACTIVE_TOOLS]);
      const res = await exec({ action: "abort" });
      expect(res.details.action).toBe("abort");
      // 快照式恢复（dmg-r1-2）：还原进入前快照——快照未含 tool_search/plan 则恢复后仍不含
      expect(pi.setActiveTools).toHaveBeenLastCalledWith(DEFAULT_ACTIVE_TOOLS);
      const restored = (pi.setActiveTools as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as string[];
      expect(restored).not.toContain(TOOL_SEARCH);
      expect(restored).not.toContain("plan");
      expect(planCtx.toolSnapshots.has("test-session")).toBe(false);
      expect(sessions.has("test-session")).toBe(false);
      expect(updatePlanWidget).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ isActive: false, state: "exited" }));
      // 终态矩阵：reset entry 落 isActive=false + state='exited' + skills/selfReview 清空 + docs 保留
      expect(pi.appendEntry).toHaveBeenCalledWith("plan-state", expect.objectContaining({ isActive: false, state: "exited" }));
      const entry = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as Record<string, unknown>;
      expect(entry.docs).toHaveLength(1);
      expect(entry.skills).toEqual([]);
    });

    it("终态上 abort → 幂等退出：warn 纠偏 + 不覆写 completed、不落盘 + ④无快照不动工具集（D-B1-1 检查极性）", async () => {
      const { exec, pi, sessions, planCtx } = setup();
      sessions.set("test-session", {
        ...DEFAULT_PLAN_STATE,
        isActive: false,
        state: "completed",
        docs: [{ fileName: "design.md", absPath: "/tmp/design.md", sourceSkill: "", version: 1 }],
      });
      const res = await exec({ action: "abort" });
      expect(res.details).toEqual({ action: "review-error", reason: "inactive" });
      expect(res.content[0].text).toContain("Plan mode is not active");
      // ok:false 不落盘（completed 终态不被覆写为 exited）
      expect(pi.appendEntry).not.toHaveBeenCalled();
      // ④ 快照式幂等（D-B1-1：ok:false → ①③④⑤照常）：终态格从未收拢（快照已随上轮
      // 退出消费）→ 无快照即 no-op，不按 exposure 档位推测重建（分类漂移会击穿 D4）
      expect(pi.setActiveTools).not.toHaveBeenCalled();
      expect(planCtx.toolSnapshots.has("test-session")).toBe(false);
    });

    it("idle 常态格 abort → warn 纠偏文案、不落盘（D-B1-1 行为变更：噪音 exited entry 消灭，V1 ⑧ 锚）", async () => {
      const { exec, pi, sessions } = setup();
      // idle 常态格：从未进 plan（isActive=false + state='idle'——删 exit 边后 ok:false）
      sessions.set("test-session", { ...DEFAULT_PLAN_STATE });
      const res = await exec({ action: "abort" });
      expect(res.details).toEqual({ action: "review-error", reason: "inactive" });
      expect(res.content[0].text).toBe("No active plan mode.");
      // 行为变更核心断言：不落 exited 噪音 entry
      expect(pi.appendEntry).not.toHaveBeenCalled();
      // ④ 幂等恢复：从未进入 = 无快照 = 不动当前集（可观察零变化）
      expect(pi.setActiveTools).not.toHaveBeenCalled();
      expect(sessions.has("test-session")).toBe(true); // 无 reset（缓存不动）
    });

    it("坏数据格·终态残留（isActive=true + state=completed）abort → 清洗 entry（终态值不变 + isActive=false，不覆写为 exited）", async () => {
      const { exec, pi, sessions, planCtx } = setup();
      sessions.set("test-session", {
        ...DEFAULT_PLAN_STATE,
        isActive: true, // 坏格：伪 active 派生视图
        planFilePath: "/tmp/plans/auth/plan.md",
        state: "completed",
        docs: [{ fileName: "design.md", absPath: "/tmp/plans/auth/design.md", sourceSkill: "", version: 1 }],
      });
      // isActive=true 意味着本进程内收拢发生过（进入或 session_start 补收拢）→ 快照在
      planCtx.toolSnapshots.set("test-session", [...DEFAULT_ACTIVE_TOOLS]);
      const res = await exec({ action: "abort" });
      expect(res.details).toEqual({ action: "review-error", reason: "inactive" });
      // 清洗例外：唯一保留的落盘——isActive 派生视图复位 + state 取当前终态值（completed 不被 exited 覆写）
      expect(pi.appendEntry).toHaveBeenCalledWith(
        "plan-state",
        expect.objectContaining({ isActive: false, state: "completed" }),
      );
      // 快照存在即还原并清槽（收拢态工具集随清洗退出回到进入前状态）
      expect(pi.setActiveTools).toHaveBeenLastCalledWith(DEFAULT_ACTIVE_TOOLS);
      expect(planCtx.toolSnapshots.has("test-session")).toBe(false);
      expect(sessions.has("test-session")).toBe(false); // 清洗后缓存清理（重开经 entry 恢复正常态）
    });

    it("坏数据格·idle 残留（isActive=true + state=idle）abort → 清洗 entry（exited + isActive=false）", async () => {
      const { exec, pi, sessions } = setup();
      sessions.set("test-session", {
        ...DEFAULT_PLAN_STATE,
        isActive: true, // 坏格：'idle' 是值域白名单合法值 + isActive=true → 重开复活伪 active
        planFilePath: "/tmp/plans/auth/plan.md",
        state: "idle",
      });
      const res = await exec({ action: "abort" });
      expect(res.details).toEqual({ action: "review-error", reason: "inactive" });
      // 清洗例外 idle 残留形态：abort 是用户显式退出意图，exited 是本次动作的真实记录
      expect(pi.appendEntry).toHaveBeenCalledWith(
        "plan-state",
        expect.objectContaining({ isActive: false, state: "exited" }),
      );
    });
  });
});

describe("validateAction", () => {
  it("accepts valid actions", () => {
    for (const a of PLAN_ACTIONS) expect(validateAction(a)).toBe(true);
  });
  it("rejects invalid", () => {
    expect(validateAction("bogus")).toBe(false);
    expect(validateAction("list-template")).toBe(false);
  });
  it("action list contains exactly the six actions (enter added for agent self-entry; list-template removed, D1)", () => {
    expect([...PLAN_ACTIONS].sort()).toEqual(
      ["abort", "complete", "enter", "register-doc", "select-template", "submit-review"],
    );
    expect(PLAN_ACTIONS).not.toContain("create-template");
    expect(PLAN_ACTIONS).not.toContain("list-template");
  });
});
