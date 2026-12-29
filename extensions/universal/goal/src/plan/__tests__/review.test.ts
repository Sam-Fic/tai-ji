import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 共享 mock 布景（pi-ai / execution-notice / exec-skills / widget）：
// 首行 import 保证注册先于 ../tool.js 加载
import "./test-setup-mocks";

// 条目 7 降级锚：unknown-decision 的版本错配 warn 留痕经 extension-logger，捕获断言要点
const { loggerWarn } = vi.hoisted(() => ({ loggerWarn: vi.fn() }));
vi.mock("@zhushanwen/pi-ext-kit/logger", () => ({
  getLogger: () => ({ warn: loggerWarn, error: vi.fn() }),
}));

import { handlePlanComplete } from "../execution-notice.js";
import { ARTIFACT_MARKER, PLAN_REVIEW_MARKER, UI_FORM_MARKER } from "@zhushanwen/extension-protocol";
import {
	HOST_BRIDGE_CLIENT_SLOT_KEY,
	HOST_BRIDGE_CLIENT_SLOT_VERSION,
	setHostBridgeChannel,
} from "@zhushanwen/extension-protocol/host-bridge";
import { detectExecSkills } from "../exec-skills/index.js";
import type { PlanDocMeta } from "@zhushanwen/extension-protocol";
import type { PlanState } from "../state.js";
import { createPlanCtx, DEFAULT_PLAN_STATE, PLAN_CONTEXT_CUSTOM_TYPE } from "../state.js";
import { registerPlanTool } from "../tool.js";

const ALL_TOOL_NAMES = ["read", "bash", "grep", "find", "ls", "plan", "write", "edit"];

/** 已激活、规划中且带一份已登记文档的状态（submit-review 的合法前置：planning --submit--> reviewing） */
function activeStateWithDocs(): PlanState {
  const doc: PlanDocMeta = {
    fileName: "design.md",
    absPath: "/tmp/test-project/.tmp/plans/auth/design.md",
    sourceSkill: "tech-design",
    version: 1,
  };
  return {
    ...DEFAULT_PLAN_STATE,
    isActive: true,
    planFilePath: "/tmp/test-project/.tmp/plans/auth/plan.md",
    requirement: "refactor auth",
    skills: ["tech-design"],
    docs: [doc],
    state: "planning",
  };
}

/** no-ask 谓词注入（W3：同包直读 GoalSession 状态，测试经 createPlanCtx 注入闭包） */
let noAskActiveForTest = false;

function setup(state?: PlanState) {
  // 单 ctx 对象（D-B4-3）：sessions/controllers 别名 = planCtx 两表（同对象），用例断言不变
  const planCtx = createPlanCtx({ isNoAskActive: () => noAskActiveForTest });
  let executeFn: (id: string, p: Record<string, unknown>, sig?: AbortSignal, upd?: unknown, ctx?: unknown) => Promise<unknown>;
  const pi = {
    registerTool: vi.fn((tool) => { executeFn = tool.execute; }),
    appendEntry: vi.fn(),
    setActiveTools: vi.fn(),
    sendMessage: vi.fn(),
    getCommands: vi.fn(() => []),
    getAllTools: vi.fn(() => ALL_TOOL_NAMES.map((n) => ({ name: n }))),
  } as unknown as Parameters<typeof registerPlanTool>[0];
  registerPlanTool(pi, planCtx);

  const ctx = {
    sessionId: "test-session",
    cwd: "/tmp/test-project",
    // D4 三路分流 ctx 形态字段：审批 approve → complete 在 taiji 形态走 uiFormInteract（rpc）
    hasUI: true,
    mode: "rpc" as const,
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => "test-session", getLeafId: () => null, getEntries: () => [] },
    ui: { select: vi.fn(), notify: vi.fn() },
  };

  if (state) planCtx.states.set("test-session", state);

  const exec = (params: Record<string, unknown>, signal?: AbortSignal) =>
    executeFn!("tc0", params, signal, undefined, ctx);
  return { pi, sessions: planCtx.states, ctx, controllers: planCtx.controllers, exec };
}

/** 构造 docs 非空的激活态并放入 sessions（多数用例的前置） */
function setupActive() {
  const harness = setup(activeStateWithDocs());
  return harness;
}

/** submit-review 的自审参数（D9① 硬门：每次必带） */
const SELF_REVIEW = "3 requirements covered; 2 assumptions verified; chapters complete.";

/** 落盘 entry 序列辅助：全部 plan-state entry 的 data */
function persistedEntries(pi: { appendEntry: unknown }): PlanState[] {
  return (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as PlanState);
}

beforeEach(() => {
  // 默认按独立 pi 形态跑（无宿主信号）；taiji 分支用例内 stubEnv 覆盖
  vi.stubEnv("TAIJI_AGENT_EXT_LOG", "");
  noAskActiveForTest = false;
});

afterEach(() => {
  vi.unstubAllEnvs();
  noAskActiveForTest = false;
  // exec-skills 模块 mock 归位空集（同 fsm-consumption.test.ts afterEach）
  (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([]);
});

describe("register-doc（D10）", () => {
  it("registers a document with derived absPath and persists it", async () => {
    const { exec, pi } = setup(activeStateWithDocs());
    const res = await exec({ action: "register-doc", fileName: "impl-plan.md", sourceSkill: "dev-flow" });
    expect(res.details).toEqual({
      action: "register-doc",
      fileName: "impl-plan.md",
      version: 1,
      summary: "Plan doc registered: impl-plan.md",
    });
    expect(pi.appendEntry).toHaveBeenCalledWith(
      "plan-state",
      expect.objectContaining({
        docs: [
          expect.objectContaining({ fileName: "design.md", version: 1 }),
          expect.objectContaining({ fileName: "impl-plan.md", absPath: "/tmp/test-project/.tmp/plans/auth/impl-plan.md", version: 1 }),
        ],
      }),
    );
    // 无生命周期事件（9 事件表无 register-doc 员）：persist 携带 state 现值，无转移写
    expect(pi.appendEntry).toHaveBeenCalledWith("plan-state", expect.objectContaining({ state: "planning" }));
  });

  it("re-registering the same fileName bumps version in place (version+1 覆盖)", async () => {
    const { exec } = setup(activeStateWithDocs());
    await exec({ action: "register-doc", fileName: "design.md" });
    const res = await exec({ action: "register-doc", fileName: "design.md" });
    expect(res.details).toEqual({
      action: "register-doc",
      fileName: "design.md",
      version: 3,
      summary: "Plan doc registered: design.md",
    });
  });

  it("throws when fileName is missing (programming error)", async () => {
    const { exec } = setup(activeStateWithDocs());
    await expect(exec({ action: "register-doc" })).rejects.toThrow("fileName is required");
  });

  it("rejects path traversal in fileName — absPath 不得逃出 plan 目录", async () => {
    const { exec, pi } = setup(activeStateWithDocs());
    for (const bad of ["../secret.md", "sub/dir.md", "back\\slash.md", "..", "."]) {
      await expect(exec({ action: "register-doc", fileName: bad })).rejects.toThrow(
        "fileName must be a plain file name inside the plan directory",
      );
    }
    // 全部拒绝：零状态写入（throw 先于 persistPlanState）
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("returns an error result when plan mode is not active (前置条件用 result 错误)", async () => {
    const { exec } = setup();
    const res = await exec({ action: "register-doc", fileName: "design.md" });
    expect(res.details).toEqual({ action: "review-error", reason: "inactive" });
  });
});

describe("register-doc 发布快照（GUI 宿主）", () => {
  function setupGuiDraft(draftContent: string | null) {
    const dir = mkdtempSync(join(tmpdir(), "plan-publish-"));
    const planDir = join(dir, "auth");
    mkdirSync(planDir, { recursive: true });
    const planFilePath = join(planDir, "plan.md");
    if (draftContent !== null) writeFileSync(join(planDir, "design.md"), draftContent, "utf8");
    const state = { ...activeStateWithDocs(), planFilePath, docs: [] };
    const harness = setup(state);
    return { dir, harness };
  }

  it("GUI：先发布 artifacts/plan/<slugDir>/<fileName> 快照，成功才持久化 artifactId", async () => {
    vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
    const { dir, harness } = setupGuiDraft("# 草稿正文");
    try {
      (harness.ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue(
        JSON.stringify({ ref: { artifactId: "test-session/plan/auth/design.md", revision: "r1" } }),
      );
      const res = await harness.exec({ action: "register-doc", fileName: "design.md", sourceSkill: "tech-design" });
      expect(res.details).toEqual({
        action: "register-doc",
        fileName: "design.md",
        version: 1,
        summary: "Plan doc registered: design.md",
      });
      const calls = (harness.ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls;
      expect(calls).toHaveLength(1);
      const [marker, options] = calls[0] as [string, string[]];
      expect(marker).toBe(ARTIFACT_MARKER);
      const payload = JSON.parse(options[0]!) as { action: string; params: Record<string, unknown> };
      expect(payload.action).toBe("publish");
      expect(payload.params).toMatchObject({
        namespace: "plan",
        subDir: "auth",
        fileName: "design.md",
        content: "# 草稿正文",
        kind: "markdown",
        format: "markdown",
        supportingFiles: [],
      });
      const entry = (harness.pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1] as PlanState;
      expect(entry.docs[0]).toMatchObject({
        fileName: "design.md",
        version: 1,
        artifactId: "test-session/plan/auth/design.md",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("GUI：发布失败 → review-error publish-failed，state 与 entry 均不动", async () => {
    vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
    const { dir, harness } = setupGuiDraft("# 草稿正文");
    try {
      (harness.ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue(
        JSON.stringify({ error: { code: "artifact_store_unwritable", message: "EACCES", recover: "检查写权限后重试" } }),
      );
      const res = await harness.exec({ action: "register-doc", fileName: "design.md" });
      expect(res.details).toEqual({ action: "review-error", reason: "publish-failed" });
      expect(res.content[0].text).toContain("register-doc 发布失败");
      expect(harness.pi.appendEntry).not.toHaveBeenCalled();
      expect(harness.sessions.get("test-session")?.docs).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("GUI：草稿文件缺失 → publish-failed（不发 marker）", async () => {
    vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
    const { dir, harness } = setupGuiDraft(null);
    try {
      const res = await harness.exec({ action: "register-doc", fileName: "design.md" });
      expect(res.details).toEqual({ action: "review-error", reason: "publish-failed" });
      expect(harness.ctx.ui.select).not.toHaveBeenCalled();
      expect(harness.pi.appendEntry).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("非 GUI：不发 marker，四字段本地登记（无 artifactId）", async () => {
    const { dir, harness } = setupGuiDraft("# 草稿正文");
    try {
      const res = await harness.exec({ action: "register-doc", fileName: "design.md", sourceSkill: "tech-design" });
      expect(res.details).toMatchObject({ action: "register-doc", fileName: "design.md", version: 1 });
      expect(harness.ctx.ui.select).not.toHaveBeenCalled();
      const entry = (harness.pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1] as PlanState;
      expect(entry.docs[0]).toEqual({
        fileName: "design.md",
        absPath: join(dir, "auth", "design.md"),
        sourceSkill: "tech-design",
        version: 1,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });
});

describe("submit-review E6 双检查 + D9① 自审硬门", () => {
  it("guard 1: inactive plan mode → error result, no select is hung", async () => {
    const { exec, ctx } = setup();
    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });
    expect(res.details).toEqual({ action: "review-error", reason: "inactive" });
    // A9 收紧语义：未激活 ≠ 批准——禁止实施、等用户指示（禁「wrap up」类歧义表述）
    expect(res.content[0].text).toContain("not active");
    expect(res.content[0].text).toContain("No plan has been approved");
    expect(res.content[0].text).toContain("do not implement any changes");
    expect(res.content[0].text).toContain("wait for further user instructions");
    expect(ctx.ui.select).not.toHaveBeenCalled();
  });

  it("guard 2: no registered docs → error result telling the agent to register first", async () => {
    const { exec, ctx } = setup({
      ...DEFAULT_PLAN_STATE,
      isActive: true,
      planFilePath: "/tmp/test-project/.tmp/plans/auth/plan.md",
      state: "planning",
    });
    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });
    expect(res.details).toEqual({ action: "review-error", reason: "no-docs" });
    expect(res.content[0].text).toContain("register-doc");
    expect(ctx.ui.select).not.toHaveBeenCalled();
  });

  it("guard 3（D9① 硬门，无豁免）: selfReview 缺失/空 → tool result 纠偏，不挂 select、零状态写入", async () => {
    for (const bad of [undefined, "", "   "]) {
      const { exec, ctx, pi } = setupActive();
      const res = await exec({ action: "submit-review", ...(bad === undefined ? {} : { selfReview: bad }) });

      expect(res.details).toEqual({ action: "review-error", reason: "no-self-review" });
      // 纠偏指令即自审清单（对照需求核覆盖 / 假设审计 / 章节完整性 / 验收可执行）+ 重调形态
      expect(res.content[0].text).toContain("self-review");
      expect(res.content[0].text).toContain("selfReview");
      expect(res.content[0].text).toContain("requirement");
      expect(res.content[0].text).toContain("[UNVERIFIED]");
      expect(ctx.ui.select).not.toHaveBeenCalled();
      // gate 判定先于一切写入：拒收不更新任何快照
      expect(pi.appendEntry).not.toHaveBeenCalled();
    }
  });
});

describe("submit-review 宿主分流（TAIJI_AGENT_EXT_LOG）", () => {
  it("standalone pi (no signal): no select, text soft-gate result (E8), state=reviewing + selfReview persisted", async () => {
    const { exec, ctx, pi } = setupActive();
    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    expect(ctx.ui.select).not.toHaveBeenCalled();
    expect(res.details).toEqual({
      action: "submit-review",
      channel: "text",
      docsCount: 1,
      summary: "Plan submitted for review",
    });
    expect(res.content[0].text).toContain("directly in the conversation");
    // E8 软门修订闭环：text result 就近携带与 formatReviewComments revise 对齐的指令
    expect(res.content[0].text).toContain("rewrite the file");
    expect(res.content[0].text).toContain("register-doc");
    expect(res.content[0].text).toContain("plan(action='submit-review') again");
    // 挂起前落 reviewing（transition 'submit'，E3 崩溃恢复按 state 查表依赖此持久态）+ selfReview
    expect(pi.appendEntry).toHaveBeenCalledWith(
      "plan-state",
      expect.objectContaining({ state: "reviewing", selfReview: SELF_REVIEW }),
    );
  });

  it("taiji host (signal=1): hangs PLAN_REVIEW_MARKER select with PlanReviewRequest payload (docs+selfReview) and a fresh signal", async () => {
    vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
    const { exec, ctx, controllers } = setupActive();
    // 在挂起窗口内（select 尚未 resolve）断言注册表登记——abort 联动必须能找到 controller
    let hungSignal: AbortSignal | undefined;
    (ctx.ui.select as ReturnType<typeof vi.fn>).mockImplementation(
      async (_title: string, _options: string[], opts: { signal?: AbortSignal }) => {
        hungSignal = opts.signal;
        expect(controllers.get("test-session")?.controller.signal).toBe(opts.signal);
        return undefined;
      },
    );

    await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    expect(ctx.ui.select).toHaveBeenCalledOnce();
    const [title, options, opts] = (ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls[0] as [string, string[], { signal?: AbortSignal }];
    expect(title).toBe(PLAN_REVIEW_MARKER);
    expect(options).toHaveLength(1);
    // D9③：payload 携带 selfReview（写侧截断单点）
    expect(JSON.parse(options[0])).toEqual({
      docs: [expect.objectContaining({ fileName: "design.md", version: 1 })],
      selfReview: SELF_REVIEW,
    });
    // E10：挂起 select 必须携带 AbortSignal
    expect(opts.signal).toBeInstanceOf(AbortSignal);
    expect(hungSignal).toBe(opts.signal);
    // select settled 后 controller 即弃（注册表不留已 settled 的条目）
    expect(controllers.has("test-session")).toBe(false);
  });

  it("env 泄漏的非 rpc 形态（signal=1 但 mode='tui'）：回落文本软门，不挂 marker select（与 resolveCompleteChoice 分流对齐）", async () => {
    // 独立 pi TUI 继承了 TAIJI_AGENT_EXT_LOG=1（env 泄漏）时，宿主没有 marker 路由——
    // 只判 env 会挂 \x00 marker select，pi TUI 渲染成乱码对话；分流条件必须同查 ctx.mode
    vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
    const { exec, ctx } = setupActive();
    (ctx as { mode?: string }).mode = "tui";

    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    expect(ctx.ui.select).not.toHaveBeenCalled();
    expect(res.details).toEqual({
      action: "submit-review",
      channel: "text",
      docsCount: 1,
      summary: "Plan submitted for review",
    });
    expect(res.content[0].text).toContain("directly in the conversation");
  });
});

describe("E3 降级态用户输入重提（放行语义，F-W3-1 另一半）", () => {
  it("state=reviewing + resumeHint='resubmit'（E3 降级残留）时重调 submit-review → 照常重挂 select + resumeHint 清除（reviewing 自环降级，恢复触发权在用户的路径必须放行）", async () => {
    vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
    const { exec, ctx, pi } = setup({
      ...activeStateWithDocs(),
      state: "reviewing",
      resumeHint: "resubmit",
      selfReview: SELF_REVIEW,
      lastSubmitReviewDocsFingerprint: "design.md:1",
    });
    (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ decision: "dismiss" }));

    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    // 放行：不因降级态残留而拒绝重挂（用户点「重新提交审批」按钮 = 显式重提意图）
    expect(ctx.ui.select).toHaveBeenCalledOnce();
    // select 应答被正常消费（链路完整走通到 decision 消费段）
    expect(res.details).toMatchObject({ action: "review-dismissed" });
    // 重挂落盘（倒数第二条；最后一条是 dismiss 应答的转移落盘）：reviewing 自环
    //（状态值不变）+ resumeHint 清除（降级等待解除，clearRoundFields 单函数出口的
    // 重挂起点调用点；persistPlanState 显式携带键，undefined 经 JSON 序列化自然消失——
    // 按值语义断言）
    const entries = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as Record<string, unknown>);
    expect(entries.at(-2)).toMatchObject({ state: "reviewing" });
    expect(entries.at(-2)?.resumeHint).toBeUndefined();
  });
});

// ── bridge 通道（C3 切流：ui-dialog 特性 → plan.review 方法）──
// Host Bridge READY 且声明 ui-dialog → 直发 plan.review bridge 方法（params =
// {docs, selfReview}，旧链 options[0] JSON 同形状的对象形态），select 不被调；
// 应答 = 三键审批 JSON 字符串（同一 renderer 应答值），null 折叠取消分支。
// 无槽 / feature 未声明 → fallback 旧链（上方 taiji host describe 全部用例即
// fallback 路径形态）。
describe("submit-review — bridge 通道 (plan.review bridge method)", () => {
	function mountBridgeChannel(callReturn: Promise<unknown>): { call: ReturnType<typeof vi.fn> } {
		const call = vi.fn(() => callReturn);
		setHostBridgeChannel({
			version: HOST_BRIDGE_CLIENT_SLOT_VERSION,
			channel: {
				state: "ready",
				features: () => ["ui-dialog"],
				call,
				on: () => () => {},
				registerMethod: () => () => {},
			},
		});
		return { call };
	}
	function unmountBridgeChannel(): void {
		delete (globalThis as Record<string | symbol, unknown>)[Symbol.for(HOST_BRIDGE_CLIENT_SLOT_KEY)];
	}

	it("bridge 直发 plan.review（params = docs + selfReview），select 不被调，approve JSON 照常消费", async () => {
		vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
		const approveResponse = JSON.stringify({ decision: "approve", version: 1 });
		const { call } = mountBridgeChannel(Promise.resolve(approveResponse));
		try {
			const { exec, ctx } = setupActive();
			const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });
			// approve 分支消费链完整走通（executeComplete 入口）
			expect(ctx.ui.select).not.toHaveBeenCalled();
			expect(call).toHaveBeenCalledOnce();
			const [method, params] = call.mock.calls[0]!;
			expect(method).toBe("plan.review");
			const p = params as { docs: unknown[]; selfReview: string };
			expect(p.docs).toEqual([expect.objectContaining({ fileName: "design.md", version: 1 })]);
			expect(p.selfReview).toBe(SELF_REVIEW);
			// approve 后链与旧 select 同链走完（对齐 fallback 全链用例断言：complete + execMode）
			expect(res.details.action).toBe("complete");
			expect(handlePlanComplete).toHaveBeenCalled();
		} finally {
			unmountBridgeChannel();
		}
	});

	it("bridge 终结回填 null → 折叠取消分支（review-interrupted 收尾），fallback 不触发", async () => {
		vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
		const { call } = mountBridgeChannel(Promise.resolve(null));
		try {
			const { exec, ctx, pi } = setupActive();
			const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });
			expect(ctx.ui.select).not.toHaveBeenCalled();
			expect(res.content[0].text).toContain("review was interrupted");
			// 取消收尾：reviewing --review_aborted--> planning 落盘（非 'self' 外部解散同路径）
			const entries = persistedEntries(pi);
			expect(entries.at(-1)).toMatchObject({ state: "planning" });
		} finally {
			unmountBridgeChannel();
		}
	});
});

describe("turn abort 级联（execute signal → 挂起 select 解散，MF-1-8）", () => {
	/** select mock 对齐 pi 实装 createDialogPromise 语义（rpc-mode.js:48）：signal 已 abort 首行短路 resolve undefined；挂起中 abort → resolve undefined */
  function selectHonoringSignal(ctx: { ui: { select: unknown } }): void {
    (ctx.ui.select as ReturnType<typeof vi.fn>).mockImplementation(
      (_title: string, _options: string[], opts: { signal?: AbortSignal }) =>
        new Promise<string | undefined>((resolve) => {
          if (opts.signal?.aborted) {
            resolve(undefined);
            return;
          }
          opts.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
        }),
    );
  }

  it("submit-review 挂起窗口内 turn abort → select 解散 → 收尾①外部解散（review_aborted → planning 落盘，非批准）", async () => {
    vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
    const { exec, ctx, pi } = setupActive();
    selectHonoringSignal(ctx);

    const turn = new AbortController();
    const pending = exec({ action: "submit-review", selfReview: SELF_REVIEW }, turn.signal);
    turn.abort();
    const res = await pending;

    // 收尾① 非入口解散（turn abort 级联不打标，dissolvedBy 缺省）→ 外部解散：reviewing --review_aborted--> planning
    expect(res.details).toEqual({ action: "review-error", reason: "review-interrupted" });
    // A9 语义：中断 ≠ 批准，result 文本显式禁止实施
    expect(res.content[0].text).toContain("NOT an approval");
    expect(res.content[0].text).toContain("planning");
    // review_aborted 边落盘（D3 连带段）：审批条随之收敛、不复活
    const entries = persistedEntries(pi);
    expect(entries.at(-1)).toMatchObject({ isActive: true, state: "planning" });
  });

  it("execute 进入时 turn signal 已 abort → controller 即刻置 abort 态，select 首行短路解散", async () => {
    vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
    const { exec, ctx } = setupActive();
    selectHonoringSignal(ctx);

    const turn = new AbortController();
    turn.abort();
    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW }, turn.signal);

    expect(res.details).toEqual({ action: "review-error", reason: "review-interrupted" });
    expect(ctx.ui.select).toHaveBeenCalledOnce();
  });
});

describe("重提交无变化检测（docs 快照指纹，E8 机制级兜底）", () => {
  it("首次 submit-review：无警告行，details 仅 channel/docsCount", async () => {
    const { exec } = setupActive();
    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    expect(res.content[0].text).not.toContain("no documents changed");
    expect(res.details).toEqual({
      action: "submit-review",
      channel: "text",
      docsCount: 1,
      summary: "Plan submitted for review",
    });
  });

  it("register-doc 后重提交：无警告且快照指纹随 version 更新落盘", async () => {
    const { exec, pi } = setupActive();
    await exec({ action: "submit-review", selfReview: SELF_REVIEW });
    // 修订闭环：rewrite 后重登记，version 1 → 2；自审对象是新版本（D9① 无豁免）→ 换新 selfReview
    await exec({ action: "register-doc", fileName: "design.md" });
    const res = await exec({ action: "submit-review", selfReview: "v2 self-review: all covered." });

    expect(res.content[0].text).not.toContain("no documents changed");
    expect(res.details).toEqual({
      action: "submit-review",
      channel: "text",
      docsCount: 1,
      summary: "Plan submitted for review",
    });
    const lastEntry = persistedEntries(pi).at(-1)!;
    expect(lastEntry.lastSubmitReviewDocsFingerprint).toBe("design.md:2");
  });

  it("未 register-doc 重提交：result 末行追加警告，details 不携带信号字段", async () => {
    const { exec, pi } = setupActive();
    await exec({ action: "submit-review", selfReview: SELF_REVIEW });
    // 未改文档的重提交（E3 同值回传形态）不触防照抄门（指纹未变）
    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    expect(res.content[0].text).toContain(
      "Note: no documents changed since the last submit-review. " +
      "If the user requested changes, you MUST rewrite the file(s) and re-register each via plan(action='register-doc') BEFORE calling submit-review again.",
    );
    // 追加为末行（追加一行契约）
    expect(res.content[0].text.split("\n").at(-1)).toMatch(/^Note: no documents changed/);
    expect(res.details).toEqual({
      action: "submit-review",
      channel: "text",
      docsCount: 1,
      summary: "Plan submitted for review",
    });
    // 重提交不改写快照基线：指纹仍是上次值（docs 确实没变）
    const lastEntry = persistedEntries(pi).at(-1)!;
    expect(lastEntry.lastSubmitReviewDocsFingerprint).toBe("design.md:1");
  });

  it("gui 分支（revise 后未改文档重提交）同样追加警告，details 不携带信号字段", async () => {
    vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
    const { exec, ctx } = setupActive();
    const comments = [{ quote: "第二节", comment: "补失败分支" }];
    (ctx.ui.select as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(JSON.stringify({ decision: "revise", comments }))
      .mockResolvedValueOnce(JSON.stringify({ decision: "revise", comments }));

    const first = await exec({ action: "submit-review", selfReview: SELF_REVIEW });
    expect(first.content[0].text).not.toContain("no documents changed");
    expect(first.details).toEqual({
      action: "submit-review",
      channel: "gui",
      docsCount: 1,
      summary: "Plan review: user requested changes",
    });

    // 未 register-doc 直接重调 submit-review → 警告
    const second = await exec({ action: "submit-review", selfReview: SELF_REVIEW });
    expect(second.content[0].text).toContain(
      "Note: no documents changed since the last submit-review",
    );
    expect(second.details).toEqual({
      action: "submit-review",
      channel: "gui",
      docsCount: 1,
      summary: "Plan review: user requested changes",
    });
  });
});

describe("decision 消费（taiji 形态）", () => {
  function setupTaiji() {
    vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
    return setupActive();
  }

  it("approve → transition reviewing→dispatching 落盘后再挂 exec-choice，终局 completed（D5 阶段不倒退）", async () => {
    const { exec, ctx, pi } = setupTaiji();
    // 有 plan-exec 技能 → 挂执行方式表单（D7②：空集直通无表单窗，本用例锁 form 挂起窗的 D5 时序）
    (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([
      { name: "dev-flow", description: "d", skillEntryPath: "/tmp/skills/dev-flow/SKILL.md" },
    ]);
    (ctx.ui.select as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(JSON.stringify({ decision: "approve" }))
      .mockResolvedValueOnce(JSON.stringify({ "Execution method": "Execute" }));

    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    expect(ctx.ui.select).toHaveBeenCalledTimes(2);
    expect(res.details.action).toBe("complete");
    expect(res.details.execMode).toBe("execute");
    expect(handlePlanComplete).toHaveBeenCalled();
    // D5：approve 消费后、exec-choice 挂起前落盘 dispatching（取代「先清 reviewState」）——
    // 挂起期间 derivePhase(dispatching)='approved'，阶段③不倒退（F5 不复活）
    const activeEntries = persistedEntries(pi).filter((e) => e.isActive === true);
    expect(activeEntries.at(-1)?.state).toBe("approved");
    // 终局 reset：terminal='completed'（不被 reset 覆写为 'exited'）+ docs 保留
    expect(pi.appendEntry).toHaveBeenCalledWith(
      "plan-state",
      expect.objectContaining({ isActive: false, state: "completed", docs: expect.any(Array) }),
    );
    const lastEntry = persistedEntries(pi).at(-1)!;
    expect(lastEntry.docs).toHaveLength(1);
  });

  it("dismiss → reviewing --dismiss--> planning 落盘 + 搁置文案（不实施、询问下一步）", async () => {
    const { exec, ctx, pi } = setupTaiji();
    (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValueOnce(JSON.stringify({ decision: "dismiss" }));

    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    // D3 消费方②③：dismiss 分支显式结果 + tool result 语义（搁置 ≠ 批准 ≠ 取消）
    expect(res.details).toEqual({ action: "review-dismissed", docsCount: 1 });
    expect(res.content[0].text).toContain("set this review aside");
    expect(res.content[0].text).toContain("Do not implement any changes");
    // dismiss 边落盘：planning（被搁置的审批不复活——F1/F2/F3 构造性消除）
    const entries = persistedEntries(pi);
    expect(entries.at(-1)).toMatchObject({ isActive: true, state: "planning" });
    // 非破坏：不杀 turn（无 setActiveTools / 无解散文案）
    expect(pi.setActiveTools).not.toHaveBeenCalled();
    expect(res.content[0].text).not.toContain("interrupted");
  });

  it("revise → comments injected with explicit deliverAs:'steer' + state=revising persisted", async () => {
    const { exec, ctx, pi } = setupTaiji();
    const comments = [{ quote: "第二节流程图", comment: "这里应该补一个失败分支" }];
    (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      JSON.stringify({ decision: "revise", comments }),
    );

    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    // custom message 三要素 + streaming steer options 断言（A6）：deliverAs:'steer' 排队至
    // 下一次 LLM 调用，triggerTurn:true 覆盖非 streaming 窗口的开轮语义
    expect(pi.sendMessage).toHaveBeenCalledWith(
      { customType: PLAN_CONTEXT_CUSTOM_TYPE, content: expect.stringContaining("第二节流程图"), display: false },
      { deliverAs: "steer", triggerTurn: true },
    );
    expect(res.details.action).toBe("submit-review");
    // revise 边落盘（reviewing --revise--> planning；领域边界收窄 wire revising→planning）
    expect(pi.appendEntry).toHaveBeenCalledWith(
      "plan-state",
      expect.objectContaining({ state: "planning", isActive: true }),
    );
  });

  it("交错窗：dismiss 时审批已被推进（state 非 reviewing）→ out-of-order + 不落盘不报成功", async () => {
    const { exec, ctx, pi, sessions } = setupTaiji();
    (ctx.ui.select as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      // 交错窗模拟：select settle 后、回执消费前，state 已被其他操作从 reviewing 推走
      (sessions.get("test-session")! as { state: string }).state = "planning";
      return Promise.resolve(JSON.stringify({ decision: "dismiss" }));
    });

    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    expect(res.details).toEqual({ action: "review-error", reason: "out-of-order" });
    expect(res.content[0].text).toContain("no longer be set aside");
    expect(res.content[0].text).toContain("Do not implement");
    // 零副作用：无 dismiss 边写入（submit 边的 reviewing 落盘不算）、不杀 turn
    expect(pi.appendEntry).not.toHaveBeenCalledWith(
      "plan-state",
      expect.objectContaining({ state: "planning", isActive: true }),
    );
    expect(pi.setActiveTools).not.toHaveBeenCalled();
  });

  it("交错窗：revise 时审批已被推进 → out-of-order + 评论不注入（副作用收敛到转移成功之后）", async () => {
    const { exec, ctx, pi, sessions } = setupTaiji();
    const comments = [{ quote: "第二节", comment: "补失败分支" }];
    (ctx.ui.select as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      (sessions.get("test-session")! as { state: string }).state = "planning";
      return Promise.resolve(JSON.stringify({ decision: "revise", comments }));
    });

    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    expect(res.details).toEqual({ action: "review-error", reason: "out-of-order" });
    expect(res.content[0].text).toContain("revision comments cannot be injected");
    // 评论不进队、无 revise 边落盘——否则 agent 拿着成功文案空跑一轮
    expect(pi.sendMessage).not.toHaveBeenCalled();
    expect(pi.appendEntry).not.toHaveBeenCalledWith(
      "plan-state",
      expect.objectContaining({ state: "revising", isActive: true }),
    );
  });

  it("E5: unparseable select response → warn + re-hang prompt, nothing injected into the conversation", async () => {
    const { exec, ctx, pi } = setupTaiji();
    (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValueOnce("this is not json");

    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    expect(res.details).toEqual({ action: "review-error", reason: "bad-response" });
    expect(res.content[0].text).toContain("submit-review");
    // 垃圾数据不进流：没有任何 decision 注入
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("条目 7 降级：unknown decision（合法 JSON、值域外）→ 落 malformed 同款 bad-response 引导重挂 + warn 留痕版本错配信号", async () => {
    const { exec, ctx, pi } = setupTaiji();
    (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      JSON.stringify({ decision: "nonsense" }),
    );

    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    // 独立 version-mismatch 出口已删（原子发版不可达，唯一窗口 dev-link 版本错开）：
    // 应答与 malformed 同款出口（报错返回、引导重挂）
    expect(res.details).toEqual({ action: "review-error", reason: "bad-response" });
    expect(res.content[0].text).toContain("re-hang");
    // warn 留痕要点：decision 值域外 + 可能宿主/扩展版本错配 + 对齐动作
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.stringContaining("decision out of domain"),
      expect.objectContaining({ decision: "nonsense" }),
    );
    expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining("version mismatch"), expect.anything());
    expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining("dev-link"), expect.anything());
    // 垃圾/错配数据不进流
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("E5: malformed shape (decision ok but comments broken) → bad-response with re-hang guidance", async () => {
    const { exec, ctx, pi } = setupTaiji();
    (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      JSON.stringify({ decision: "revise", comments: [{ quote: 1, comment: null }] }),
    );

    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    expect(res.details).toEqual({ action: "review-error", reason: "bad-response" });
    expect(res.content[0].text).toContain("re-hang");
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("echo 回显（旧 taiji 宿主不识别 PLAN_REVIEW_MARKER）→ 升级指引错误，不引导重挂（MF-1-9，判定先于 parse）", async () => {
    const { exec, ctx, pi } = setupTaiji();
    // 宿主把 marker select 降级普通单选项：用户点选回显 payload 自身（合法 JSON，
    // parse 会成功但形状检查必败——echo 判定必须先于 parse，否则重挂 → 再回显循环）
    (ctx.ui.select as ReturnType<typeof vi.fn>).mockImplementation(
      async (_title: string, options: string[]) => options[0],
    );

    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    expect(res.details).toEqual({ action: "review-error", reason: "bad-response" });
    expect(res.content[0].text).toContain("upgrade taiji");
    // 不引导重挂：重挂会同样回显，形成重复弹错循环
    expect(res.content[0].text).not.toContain("re-hang");
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("dismissed select (undefined, 无 reset 介入) → 收尾①外部解散：中断≠批准，停止审批循环等指示", async () => {
    const { exec, ctx, pi } = setupTaiji();
    (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValueOnce(undefined);

    const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    // 非入口解散（无 markDissolved 打标）→ 外部解散，review_aborted → planning 已落盘
    expect(res.details).toEqual({ action: "review-error", reason: "review-interrupted" });
    // A9 收紧语义：中断 ≠ 批准——禁止实施、等用户指示（不再引导自动重挂）
    expect(res.content[0].text).toContain("interrupted");
    expect(res.content[0].text).toContain("NOT an approval");
    expect(res.content[0].text).toContain("Do not implement any changes");
    expect(res.content[0].text).toContain("Wait for the user's instructions");
    // 未消费 decision、未恢复工具集
    expect(pi.sendMessage).not.toHaveBeenCalled();
    expect(pi.setActiveTools).not.toHaveBeenCalled();
  });
});

describe("submit-review 转移落盘（D4 clearRoundFields 重挂起点调用点）", () => {
  it("重挂起点清 resumeHint 并重置 docs 指纹（不变量：resumeHint 只描述当前降级等待的原因，不跨轮残留）", async () => {
    // 上一轮 E3 重挂残留 resumeHint='resubmit'；本用例重提交（重挂起新 pending）
    const { exec, pi } = setup({ ...activeStateWithDocs(), state: "reviewing", resumeHint: "resubmit" });

    await exec({ action: "submit-review", selfReview: SELF_REVIEW });

    // 挂起点落盘的 entry 不携带上一轮 hint——残留会让降级态渲染「会话已重启」文案，
    // 而本轮已重新挂起（C-U2 同型残留）
    const hangEntry = persistedEntries(pi).find((e) => e.state === "reviewing");
    expect(hangEntry).toBeDefined();
    expect(hangEntry!.resumeHint).toBeUndefined();
    expect(hangEntry!.selfReview).toBe(SELF_REVIEW);
    // 重挂起点重置 docs 指纹为本轮基线（原「自环重挂」独立用例的独有断言并入）
    expect(hangEntry!.lastSubmitReviewDocsFingerprint).toBe("design.md:1");
  });

  it("submit from approved/dispatching → out-of-order 纠偏（FSM 合法性兜底，不落盘）", async () => {
    for (const st of ["approved", "dispatching"] as const) {
      const { exec, pi, ctx } = setup({ ...activeStateWithDocs(), state: st });
      const res = await exec({ action: "submit-review", selfReview: SELF_REVIEW });

      expect(res.details).toEqual({ action: "review-error", reason: "out-of-order" });
      expect(res.content[0].text).toContain("plan(action='complete')");
      expect(pi.appendEntry).not.toHaveBeenCalled();
      expect(ctx.ui.select).not.toHaveBeenCalled();
    }
  });
});

// PLAN_ACTIONS 六值固定的保留者在 tool.test.ts「action list contains exactly the six actions」
// （同断言更强：另钉已删 action 不在列）——此处不再重复守护。

// ── no-ask 全托管直通（E19/E20，自 no-ask-direct.test.ts 并簇）────────────
// mock 型逻辑测试：createPlanCtx 注入闭包控制 isNoAskActive（W3 同包直读，不经 slot），
// 不触碰 fs/network。锁三件事：
//  ① submit-review 直通（E19）：激活时落盘后跳过审批 select，直接消费 approve 分支同款
//     executeComplete——reviewing --submit--> reviewing 落盘后 approve → exec_chosen →
//     completed 全链走完，零交互挂起（ui.select 不被触达）；
//  ② resolveCompleteChoice 直通（E20）：激活时执行方式选择不挂表单，pickedBy 取新枚举
//     "no-ask"，结果文案/details.execModeSource 明示自动批准事实；
//  ③ 非激活零变化（计划内不拦点）：审批 select 与执行方式表单照常挂起（PLAN_REVIEW_
//     MARKER / UI_FORM_MARKER 两条 marker 通道可达），直通分支不误触发。

/** 注入 no-ask 谓词（W3：同包直读闭包，createPlanCtx 注入位）。 */
function setNoAsk(active: boolean): void {
  noAskActiveForTest = active;
}

/** 已批准待派发（review_aborted / later 边落点；complete 的合法前置：approved --approve--> dispatching） */
function approvedState(): PlanState {
  return { ...activeStateWithDocs(), state: "approved" };
}

describe("no-ask 激活：submit-review 直通 executeComplete 跳审批 select", () => {
  // 模块级 handlePlanComplete mock 跨用例累计：直通次数断言需从本 describe 用例前清零
  beforeEach(() => {
    vi.mocked(handlePlanComplete).mockClear();
  });

  it("激活 → 不挂审批 select，approve → exec_chosen → completed 全链直通走完", async () => {
    setNoAsk(true);
    const h = setup(activeStateWithDocs());

    const res = await h.exec({ action: "submit-review", selfReview: SELF_REVIEW });

    // 零交互挂起：审批 select 不被触达（无人值守下没有审批主体，挂起即停摆）
    expect(h.ctx.ui.select).not.toHaveBeenCalled();
    // 直通消费 approve 分支同款 executeComplete：goal 桥以 execute 档调用
    expect(handlePlanComplete).toHaveBeenCalledTimes(1);
    expect((handlePlanComplete as ReturnType<typeof vi.fn>).mock.calls[0]?.[3]).toBe("execute");
    // FSM 全边落盘：reviewing（submit）→ approved（approve，wire dispatching→approved）→ completed（exec_chosen 终局）
    const states = persistedEntries(h.pi).map((e) => e.state);
    expect(states).toContain("reviewing");
    expect(states).toContain("approved");
    expect(states.at(-1)).toBe("completed");
    // 结果形状 = complete 终局（execModeSource 锁 no-ask 新枚举）
    expect(res.details).toMatchObject({
      action: "complete",
      execMode: "execute",
      execModeSource: "no-ask",
    });
  });

  it("直通结果文案明示自动批准事实（completeResultText no-ask 档新文案）", async () => {
    setNoAsk(true);
    const h = setup(activeStateWithDocs());

    const res = await h.exec({ action: "submit-review", selfReview: SELF_REVIEW });

    expect(res.content[0].text).toContain("Plan approved. File: .tmp/plans/auth/plan.md");
    expect(res.content[0].text).toContain("no-ask 模式自动批准执行（未弹审批与执行方式表单）");
  });
});

describe("no-ask 激活：complete 执行方式直通（pickedBy no-ask）", () => {
  it("approved 态 + 激活 → 不挂执行方式表单，pickedBy no-ask 直通 execute", async () => {
    setNoAsk(true);
    const h = setup(approvedState());

    const res = await h.exec({ action: "complete" });

    expect(h.ctx.ui.select).not.toHaveBeenCalled();
    expect(res.details).toMatchObject({
      action: "complete",
      execMode: "execute",
      execModeSource: "no-ask",
    });
  });
});

describe("no-ask 非激活：审批与执行方式交互照常挂起（fail-open）", () => {
  it("submit-review 非激活 → 审批 select 照常挂起（PLAN_REVIEW_MARKER 通道可达）", async () => {
    setNoAsk(false);
    const h = setup(activeStateWithDocs());
    vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
    // 审批应答 dismiss（取消 ≠ 批准，A9）——证明 select 真被挂起且应答进入原分流
    (h.ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue(JSON.stringify({ decision: "dismiss" }));

    const res = await h.exec({ action: "submit-review", selfReview: SELF_REVIEW });

    const calls = (h.ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0]?.[0]).toBe(PLAN_REVIEW_MARKER);
    // dismiss 决策走原 dismiss 边分流（reviewing --dismiss--> planning，直通分支未误触发）
    expect(res.details).toMatchObject({ action: "review-dismissed", docsCount: 1 });
  });

  it("complete 非激活（有 plan-exec 技能）→ 执行方式表单照常挂起（UI_FORM_MARKER 通道可达）", async () => {
    setNoAsk(false);
    const h = setup(approvedState());
    vi.stubEnv("TAIJI_AGENT_EXT_LOG", "1");
    (detectExecSkills as ReturnType<typeof vi.fn>).mockReturnValue([
      { name: "dev-flow", description: "d", skillEntryPath: "/tmp/skills/dev-flow/SKILL.md" },
    ]);
    (h.ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue(
      JSON.stringify({ "Execution method": "Not now" }),
    );

    const res = await h.exec({ action: "complete" });

    const calls = (h.ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0]?.[0]).toBe(UI_FORM_MARKER);
    // 表单「暂不执行」档走原 later 边（直通分支未误触发）
    expect(res.details).toMatchObject({ action: "complete-later", choice: "Not now" });
  });
});
