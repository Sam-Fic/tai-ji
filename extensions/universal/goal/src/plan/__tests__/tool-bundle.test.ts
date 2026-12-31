// src/__tests__/tool-bundle.test.ts —— plan 集成池 5→1 机械合并载体
// （i18n + prompts + state + templates + tool）；源文件见各节横幅，describe 与
// `it` 名逐字保留，断言零改动。重名顶层标识符改名（沿 parity-bundle 先例）：
// prompts/templates 两节的 createdDirs / mkTmpDir / 文件级 afterEach 同名同形，
// 加节前缀（promptTpl 区分），文件级 hook 改名挂各 describe。
//
// 合并依据（集成组合并分析报告 batch-small-a §2，报告存 workspace .tmp/integration-merge-analysis/，不入库）：纯槽位收益（5→1 省 4 槽位，本包
// 槽位上界 176ms/文件为轻包最高档），本体全在 30ms 以下。mock 并集 = test-setup-mocks
// 布景（typebox / pi-ai / execution-notice / exec-skills / widget）随载体首行 import
// 对全文件生效；实施时逐项核对传递 import 面：state/templates/prompts/i18n 四节被测
// 模块（../state.js / ../templates.js / ../prompts.js / ../i18n.js）均不 import 被 mock
// 模块（execution-notice 的真导出 extractPlanSteps 由 test-setup-mocks 工厂展开
// actual 承载——templates 对齐守卫消费它）。node:fs 全程不 mock（plan 无 fs 布景），
// 各节 mkdtemp 自建自删不变。
//
// 门控语义：五源文件已入 test-guard/integration-fs-pool.json 池，默认档不收集；
// 本载体保持 mkdtemp 夹具形态在册（fs-pool 判据），TAIJI_TEST_INTEGRATION=1 真跑。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 共享 mock 布景（pi-ai / execution-notice / exec-skills / widget）：
// 首行 import 保证注册先于被 mock 模块加载（tool 节原约束，全载体生效）
import "./test-setup-mocks";

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { PLAN_SELF_REVIEW_MAX_BYTES, UI_FORM_MARKER } from "@zhushanwen/extension-protocol";
import { EXTENSIONS_ROOT_ENV } from "@zhushanwen/pi-ext-kit/guards";
import { Text } from "@earendil-works/pi-tui";
import { detectExecSkills } from "../exec-skills/index.js";
import { getLogger } from "@zhushanwen/pi-ext-kit/logger";

import { extractPlanSteps, handlePlanComplete } from "../execution-notice.js";
import { DEFAULT_UI_LOCALE, dictionaryKeys, readUiLocale, t } from "../i18n.js";
import { buildPlanModePrompt } from "../prompts.js";
import {
  capPlanRequirement,
  DEFAULT_PLAN_STATE,
  freshPendingSelect,
  getPlanState,
  MAX_PLAN_REQUIREMENT_LENGTH,
  persistPlanState,
  type PlanAbortControllers,
  type PlanSessionMap,
  type PlanState,
  reconstructPlanState,
  resetPlanState,
  clearRoundFields,
  createPlanCtx,
} from "../state.js";
import {
  formatAvailablePlans,
  getBuiltinTemplateDir,
  listTemplates,
} from "../templates.js";
import { buildPlanSummary, PLAN_ACTIONS, registerPlanTool, validateAction } from "../tool.js";
import { updatePlanWidget } from "../widget.js";
import { ALL_TOOL_NAMES, createExecCapture, createTestCtx } from "./test-setup";

// ======================================================================
// ← src/__tests__/i18n.test.ts（plan i18n：u-locale-channel 消费端）
// ======================================================================

describe("plan i18n（u-locale-channel 消费端）", () => {
  const tmpRoots: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    while (tmpRoots.length > 0) {
      const root = tmpRoots.pop();
        if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  });

  it("zh/en 双侧词典 key 集合严格对齐（漂移即红灯）", () => {
    expect(dictionaryKeys("zh-CN").sort()).toEqual(dictionaryKeys("en-US").sort());
    expect(dictionaryKeys("en-US").length).toBeGreaterThan(0);
  });

  it("t() 回落链：locale 命中 → 键缺失回落键名（禁空串）；缺参占位符原样保留", () => {
    expect(t("exec.execute", {}, "zh-CN")).toBe("执行");
    expect(t("exec.execute", {}, "en-US")).toBe("Execute");
    expect(t("exec.nonexistent", {}, "zh-CN")).toBe("exec.nonexistent");
    expect(t("exec.viaSkill", {}, "en-US")).toContain("{name}");
    expect(t("exec.viaSkill", { name: "dev-flow" }, "en-US")).toContain("dev-flow");
  });

  it("readUiLocale：ui-preferences.json zh-CN 命中 + 值域外回落", () => {
    const root = mkdtempSync(join(tmpdir(), "plan-i18n-test-"));
    tmpRoots.push(root);
    vi.stubEnv("TAIJI_AGENT_DATA_DIR", root);

    writeFileSync(join(root, "ui-preferences.json"), JSON.stringify({ v: 1, locale: "zh-CN" }));
    expect(readUiLocale()).toBe("zh-CN");

    // 值域外回落：换新目录（readUiLocale 有 (mtimeMs,size,filePath) 模块缓存，
    // 同尺寸同 mtime 的原地重写可能命中缓存，换 filePath 强制重读）
    const root2 = mkdtempSync(join(tmpdir(), "plan-i18n-test-"));
    tmpRoots.push(root2);
    vi.stubEnv("TAIJI_AGENT_DATA_DIR", root2);
    writeFileSync(join(root2, "ui-preferences.json"), JSON.stringify({ v: 1, locale: "fr-FR" }));
    expect(readUiLocale()).toBe(DEFAULT_UI_LOCALE);
  });

  it("readUiLocale：env 缺失 / 文件缺失 / JSON 损坏 → 回落 en-US 不出声", () => {
    vi.stubEnv("TAIJI_AGENT_DATA_DIR", join(tmpdir(), "plan-i18n-missing-dir"));
    expect(readUiLocale()).toBe("en-US");

    vi.stubEnv("TAIJI_AGENT_DATA_DIR", undefined);
    expect(readUiLocale()).toBe("en-US");
  });
});

// ======================================================================
// ← src/__tests__/prompts.test.ts（buildPlanModePrompt：注入段装配锚）
// ======================================================================

// ── tmp 脚手架（测试红线：写删目标全部 mkdtempSync 自建自删，禁触真实数据目录）──

const promptCreatedDirs: string[] = [];

function mkPromptTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  promptCreatedDirs.push(dir);
  return dir;
}

const promptAfterEach = () => {
  for (const dir of promptCreatedDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
};

/**
 * 注入段项目级源锚点回归锁（U1）：planFilePath = <projectRoot>/.tmp/plans/
 * <slug>/plan.md（slug 目录嵌套）——从 planFilePath 逆推项目级源曾因层级差致
 * 注入段扫浅层 .agents/plans（几乎恒不存在）→ 项目级模板
 * 投放（G2）从注入清单完全消失，而 select-template 侧用 listTemplates({
 * projectRoot: ctx.cwd }) 正确（两路不同源）。本组用例按真实层级构造
 * planFilePath，锁死「注入段项目级源 = PlanPromptInput.projectRoot 的
 * .agents/plans」——旧签名（无 projectRoot 字段）在类型层即编译失败。
 */
describe("注入段项目级模板源锚点 = PlanPromptInput.projectRoot（ctx.cwd，D2/U1）", () => {
  afterEach(promptAfterEach);

  it("projectRoot/.agents/plans 下的模板进 <available-plans>（name + location 绝对路径）", () => {
    const projectRoot = mkPromptTmpDir("plan-prompt-proj-");
    const templateName = `project-tpl-${randomUUID().slice(0, 8)}`;
    const plansDir = join(projectRoot, ".agents", "plans");
    fs.mkdirSync(plansDir, { recursive: true });
    const templatePath = join(plansDir, `${templateName}.md`);
    fs.writeFileSync(templatePath, "# project skeleton\n\n## Implementation Steps\n");

    const prompt = buildPlanModePrompt({
      requirement: "integrate project-level template source",
      planFilePath: join(projectRoot, ".tmp", "plans", "some-slug", "plan.md"),
      projectRoot,
      skills: [],
    });

    // UUID 后缀名不与运行机真实 ~/.agents/plans、内置 5 模板撞名——containment 断言确定
    expect(prompt).toContain("<available-plans>");
    expect(prompt).toContain(`<name>${templateName}</name>`);
    expect(prompt).toContain(`<location>${templatePath}</location>`);
  });

  it("planDir 逆推层级（<projectRoot>/.tmp/plans/.agents/plans）不是项目级源——放在那里的模板不进清单", () => {
    const projectRoot = mkPromptTmpDir("plan-prompt-trap-");
    const trapName = `trap-tpl-${randomUUID().slice(0, 8)}`;
    const trapDir = join(projectRoot, ".tmp", "plans", ".agents", "plans");
    fs.mkdirSync(trapDir, { recursive: true });
    fs.writeFileSync(join(trapDir, `${trapName}.md`), "# wrong anchor\n");

    const prompt = buildPlanModePrompt({
      requirement: "wrong anchor must not surface",
      planFilePath: join(projectRoot, ".tmp", "plans", "some-slug", "plan.md"),
      projectRoot,
      skills: [],
    });

    expect(prompt).not.toContain(`<name>${trapName}</name>`);
    expect(prompt).not.toContain(`<location>${join(trapDir, `${trapName}.md`)}</location>`);
  });
});

describe("Phase D 段注入 buildPlanModePrompt（对齐测试的装配侧锚）", () => {
  afterEach(promptAfterEach);

  it("Phase D 段的两个注入分支（模板流程 / --template 直传）都携带该段（若装配漏注入，exec-options-alignment 的散文锚测不到）", () => {
    const projectRoot = mkPromptTmpDir("plan-prompt-phased-");
    const base = {
      requirement: "add dark mode",
      planFilePath: join(projectRoot, ".tmp", "plans", "add-dark-mode", "plan.md"),
      projectRoot,
      skills: [],
    };

    // 分支一：无 --skills 的模板流程（prompts.ts else-if 注入路径）
    const templateFlow = buildPlanModePrompt(base);
    expect(templateFlow).toContain("Phase D: Completion");
    expect(templateFlow).toContain("picks an execution method in the completion dialog");

    // 分支二：--template 直传变体（prompts.ts if 注入路径；技能流程分支无 Phase D 属设计现状，不锚定）
    const directFlow = buildPlanModePrompt({
      ...base,
      template: { absPath: "/tmp/plans-templates/feature.md", content: "# Feature\n## Implementation Steps\n1. Do it" },
    });
    expect(directFlow).toContain("Phase D: Completion");
    expect(directFlow).toContain("Template (via --template)");
  });
});

describe("Phase C.5 自审清单 + D8 重挂请求纪律 + selfReview 必带（D9②/D8）", () => {
  afterEach(promptAfterEach);

  it("模板流程：C.5 四项清单在产物纪律段之后注入，submit-review 指引必带 selfReview，重挂请求直接重提", () => {
    const projectRoot = mkPromptTmpDir("plan-prompt-c5-");
    const prompt = buildPlanModePrompt({
      requirement: "add dark mode",
      planFilePath: join(projectRoot, ".tmp", "plans", "add-dark-mode", "plan.md"),
      projectRoot,
      skills: [],
    });

    // Phase C.5 自审清单（D9②）：四项 + 先修文档再提交
    expect(prompt).toContain("Phase C.5: Self-Review Before Submission");
    expect(prompt).toContain("Requirement coverage");
    expect(prompt).toContain("Assumption audit");
    expect(prompt).toContain("[UNVERIFIED]");
    expect(prompt).toContain("Chapter completeness");
    expect(prompt).toContain("Acceptance realism");
    // C.5 段落在产物纪律段之后（D9② 注入位固定）
    expect(prompt.indexOf("## Deliverable Discipline")).toBeLessThan(prompt.indexOf("Phase C.5"));
    // 自审硬门的提示词侧：submit-review 必带 selfReview（无豁免）
    expect(prompt).toContain("selfReview is REQUIRED every time");
    expect(prompt).toContain("plan(action='submit-review', selfReview=");
    // D8 提示词纪律：收到重挂请求直接 submit-review（不再让用户猜/让 agent 无指令）
    expect(prompt).toContain("asks to re-submit the plan review");
    expect(prompt).toContain("IMMEDIATELY");
  });

  it("技能流程同样注入 C.5（自审硬门对每次 submit-review 生效，不随模板/技能流程分叉）", () => {
    const projectRoot = mkPromptTmpDir("plan-prompt-c5s-");
    const prompt = buildPlanModePrompt({
      requirement: "refactor auth",
      planFilePath: join(projectRoot, ".tmp", "plans", "refactor-auth", "plan.md"),
      projectRoot,
      skills: [{ name: "tech-design", skillPath: "/skills/tech-design/SKILL.md" }],
    });

    expect(prompt).toContain("Phase C.5: Self-Review Before Submission");
    expect(prompt).toContain("selfReview is REQUIRED every time");
  });
});

// ======================================================================
// ← src/__tests__/state.test.ts（PlanState：重建 / 持久化 / 终态矩阵）
// ======================================================================

describe("PlanState", () => {
  it("DEFAULT_PLAN_STATE has correct defaults", () => {
    expect(DEFAULT_PLAN_STATE.isActive).toBe(false);
    expect(DEFAULT_PLAN_STATE.planFilePath).toBe("");
    expect(DEFAULT_PLAN_STATE.requirement).toBe("");
    expect(DEFAULT_PLAN_STATE.templateName).toBe("");
    expect(DEFAULT_PLAN_STATE.skills).toEqual([]);
    expect(DEFAULT_PLAN_STATE.docs).toEqual([]);
    // D1/D2：缺省态 = 生命周期 'idle'（无 plan）；selfReview/resumeHint 无值
    expect(DEFAULT_PLAN_STATE.state).toBe("idle");
    expect(DEFAULT_PLAN_STATE.selfReview).toBeUndefined();
    expect(DEFAULT_PLAN_STATE.resumeHint).toBeUndefined();
  });

  it("getPlanState returns cached state if exists", () => {
    const sessions: PlanSessionMap = new Map();
    const cached: PlanState = { ...DEFAULT_PLAN_STATE, isActive: true };
    sessions.set("session-1", cached);

    const mockCtx = {
      sessionManager: { getLeafId: () => null, getEntries: () => [] },
    } as unknown as ExtensionContext;

    const result = getPlanState(sessions, "session-1", mockCtx);
    expect(result).toBe(cached);
  });

  it("getPlanState reconstructs from sessionManager if not cached", () => {
    const sessions: PlanSessionMap = new Map();
    const mockCtx = {
      sessionManager: {
        getLeafId: () => null,
        getEntries: () => [
          {
            type: "custom",
            customType: "plan-state",
            data: { isActive: true, phase: "writing", planFilePath: ".tmp/plans/test/plan.md", requirement: "test", templateName: "feature-plan" },
          },
        ],
      },
    } as unknown as ExtensionContext;

    const result = getPlanState(sessions, "session-2", mockCtx);
    expect(result.isActive).toBe(true);
    expect(sessions.get("session-2")).toBe(result);
  });
});

describe("State persistence", () => {
  it("persistPlanState calls appendEntry with the full schema (state/selfReview/resumeHint 取代式 — D2；无 phase — D6)", () => {
    const mockPi = { appendEntry: vi.fn() } as unknown as ExtensionAPI;
    const state: PlanState = {
      isActive: true,
      planFilePath: ".tmp/plans/test/plan.md",
      requirement: "test requirement",
      templateName: "feature-plan",
      skills: ["tech-design"],
      docs: [{ fileName: "design.md", absPath: "/p/design.md", sourceSkill: "tech-design", version: 2 }],
      state: "reviewing",
      selfReview: "covered all 3 requirements",
      resumeHint: "resubmit",
    };

    persistPlanState(mockPi, state);

    // 精确匹配：新写 entry 全字段 schema（D2 取代式——只落 state/resumeHint/selfReview，
    // reviewState/reviewStateSource 停写）；无值 optional 字段为 undefined
    // （JSON 序列化自然消失——D4）
    expect(mockPi.appendEntry).toHaveBeenCalledWith("plan-state", {
      isActive: true,
      planFilePath: ".tmp/plans/test/plan.md",
      requirement: "test requirement",
      templateName: "feature-plan",
      templateProvided: undefined,
      skills: ["tech-design"],
      docs: [{ fileName: "design.md", absPath: "/p/design.md", sourceSkill: "tech-design", version: 2 }],
      state: "reviewing",
      selfReview: "covered all 3 requirements",
      resumeHint: "resubmit",
      lastSubmitReviewDocsFingerprint: undefined,
    });
    // 停写断言（取代式演进，D2）：旧键不得回写
    const entry = (mockPi.appendEntry as ReturnType<typeof vi.fn>).mock.calls[0][1] as Record<string, unknown>;
    expect("reviewState" in entry).toBe(false);
    expect("reviewStateSource" in entry).toBe(false);
  });

  it("reconstructPlanState returns DEFAULT_PLAN_STATE when no entries", () => {
    const mockCtx = {
      sessionManager: { getLeafId: () => null, getEntries: () => [] },
    } as unknown as ExtensionContext;

    const state = reconstructPlanState(mockCtx);
    expect(state).toEqual(DEFAULT_PLAN_STATE);
  });

  it("reconstructPlanState restores state/selfReview/resumeHint from new-schema entries (D1/D2)", () => {
    const mockCtx = {
      sessionManager: {
        getLeafId: () => null,
        getEntries: () => [
          {
            type: "custom",
            customType: "plan-state",
            data: {
              isActive: true,
              planFilePath: ".tmp/plans/auth/plan.md",
              requirement: "auth",
              templateName: "",
              skills: ["tech-design", "dev-flow"],
              docs: [{ fileName: "design.md", absPath: "/p/design.md", sourceSkill: "tech-design", version: 1 }],
              state: "dispatching",
              selfReview: "all covered",
              resumeHint: "resubmit",
            },
          },
        ],
      },
    } as unknown as ExtensionContext;

    const state = reconstructPlanState(mockCtx);
    expect(state.isActive).toBe(true);
    expect(state.skills).toEqual(["tech-design", "dev-flow"]);
    expect(state.docs).toEqual([
      { fileName: "design.md", absPath: "/p/design.md", sourceSkill: "tech-design", version: 1 },
    ]);
    expect(state.state).toBe("approved"); // wire 旧值 dispatching 在领域边界收窄（applyPlanStateEntry：dispatching→approved，批准事实保留）——内存态只见五值词表
    expect(state.selfReview).toBe("all covered");
    expect(state.resumeHint).toBe("resubmit");
  });

  it("旧 entry 无 state：reviewState 映射（awaiting→reviewing / revising→planning）+ reviewStateSource→resumeHint 同义映射（D2 读方①）", () => {
    const entryFor = (data: Record<string, unknown>) => ({
      sessionManager: {
        getEntries: () => [{ type: "custom", customType: "plan-state", data }],
      },
    }) as unknown as ExtensionContext;

    expect(
      reconstructPlanState(entryFor({ isActive: true, planFilePath: "/p/plan.md", requirement: "r", templateName: "", reviewState: "awaiting" })).state,
    ).toBe("reviewing");
    expect(
      reconstructPlanState(entryFor({ isActive: true, planFilePath: "/p/plan.md", requirement: "r", templateName: "", reviewState: "revising" })).state,
    ).toBe("planning"); // wire revising（读侧透传）在领域边界收窄为 planning（修订归规划期，8→5）
    // reviewStateSource:'resubmit' → resumeHint:'resubmit'（同义映射，consumers.md 二①）
    expect(
      reconstructPlanState(entryFor({ isActive: true, planFilePath: "/p/plan.md", requirement: "r", templateName: "", reviewState: "awaiting", reviewStateSource: "resubmit" })).resumeHint,
    ).toBe("resubmit");
    // 新字段优先于旧字段映射（混装过渡格：同 entry 双写形态也取新值）
    expect(
      reconstructPlanState(entryFor({ isActive: true, planFilePath: "/p/plan.md", requirement: "r", templateName: "", state: "approved", reviewState: "awaiting" })).state,
    ).toBe("approved");
  });

  it("old four-field entries (no new fields) reconstruct with field-level fallback (D4 兼容读)", () => {
    const mockCtx = {
      sessionManager: {
        getLeafId: () => null,
        getEntries: () => [
          {
            type: "custom",
            customType: "plan-state",
            data: {
              isActive: true,
              phase: "brainstorming",
              planFilePath: ".tmp/plans/legacy/plan.md",
              requirement: "legacy",
              templateName: "feature-plan",
            },
          },
        ],
      },
    } as unknown as ExtensionContext;

    const state = reconstructPlanState(mockCtx);
    expect(state.isActive).toBe(true);
    expect(state.planFilePath).toBe(".tmp/plans/legacy/plan.md");
    // 新字段降级为空清单/无值（前端据此显示「（未指定）」+ 单文件形态）
    expect(state.skills).toEqual([]);
    expect(state.docs).toEqual([]);
    // D2 读方①：无 state 无 reviewState → 按 isActive 推断（isActive=true → planning）
    expect(state.state).toBe("planning");
  });

  it("malformed new-field values are dropped, not propagated (垃圾数据不进内存态)", () => {
    const mockCtx = {
      sessionManager: {
        getLeafId: () => null,
        getEntries: () => [
          {
            type: "custom",
            customType: "plan-state",
            data: {
              isActive: true,
              planFilePath: "/p/plan.md",
              requirement: "",
              templateName: "",
              skills: ["ok", 42, null],
              docs: [{ fileName: "good.md", absPath: "/p/good.md", sourceSkill: "", version: 1 }, "junk", { bad: true }],
              state: "bogus-state",
              selfReview: 42,
              resumeHint: "explain",
              reviewState: "corrupted",
            },
          },
        ],
      },
    } as unknown as ExtensionContext;

    const state = reconstructPlanState(mockCtx);
    expect(state.skills).toEqual(["ok"]);
    expect(state.docs).toEqual([
      { fileName: "good.md", absPath: "/p/good.md", sourceSkill: "", version: 1 },
    ]);
    // state 值域外垃圾按缺失处理 → 落旧字段映射（reviewState 也坏）→ 按 isActive 推断
    expect(state.state).toBe("planning");
    expect(state.selfReview).toBeUndefined();
    // resumeHint 值域检查：'resubmit' 之外（含旧 'explain' 存量值）按无值处理
    expect(state.resumeHint).toBeUndefined();
  });

  it("reconstructPlanState ignores the legacy phase field in old entries (D6 兼容读 — V5②)", () => {
    // 旧版（含 phase）写的 entry：重开后 plan mode 重建正常，phase 被白名单式读取自然忽略
    const mockCtx = {
      sessionManager: {
        getLeafId: () => null,
        getEntries: () => [
          {
            type: "custom",
            customType: "plan-state",
            data: {
              isActive: true,
              phase: "brainstorming",
              planFilePath: ".tmp/plans/legacy/plan.md",
              requirement: "legacy",
              templateName: "feature-plan",
            },
          },
        ],
      },
    } as unknown as ExtensionContext;

    const state = reconstructPlanState(mockCtx);
    // D2/D9：重建产物键集 = 四现状 + state/selfReview/resumeHint + skills/docs + 指纹
    //（reviewState/reviewStateSource 不再是内存态字段，仅映射读）
    expect(Object.keys(state).sort()).toEqual(["docs", "isActive", "lastSubmitReviewDocsFingerprint", "planFilePath", "requirement", "resumeHint", "selfReview", "skills", "state", "templateName", "templateProvided"]);
    expect(state.isActive).toBe(true);
  });

  it("lastSubmitReviewDocsFingerprint persists and reconstructs (E3 重挂恢复)；非 string 值按无既往提交丢弃", () => {
    const mockPi = { appendEntry: vi.fn() } as unknown as ExtensionAPI;
    const state: PlanState = {
      isActive: true,
      planFilePath: ".tmp/plans/auth/plan.md",
      requirement: "auth",
      templateName: "",
      skills: [],
      docs: [{ fileName: "design.md", absPath: "/p/design.md", sourceSkill: "", version: 1 }],
      state: "reviewing",
      lastSubmitReviewDocsFingerprint: "design.md:1",
    };

    persistPlanState(mockPi, state);

    // 用持久化 entry 走冷启动重建（E3：submit-review 崩溃 → 重开 session 后恢复快照，
    // 重提交无变化检测仍能比对到上次基线）
    const persisted = (mockPi.appendEntry as ReturnType<typeof vi.fn>).mock.calls[0][1];
    const reopenCtx = {
      sessionManager: { getLeafId: () => null, getEntries: () => [{ type: "custom", customType: "plan-state", data: persisted }] },
    } as unknown as ExtensionContext;
    expect(reconstructPlanState(reopenCtx).lastSubmitReviewDocsFingerprint).toBe("design.md:1");

    // 垃圾数据不进内存态：非 string 指纹按无既往提交处理（不警告语义）
    const badCtx = {
      sessionManager: {
        getLeafId: () => null,
        getEntries: () => [
          {
            type: "custom",
            customType: "plan-state",
            data: { ...persisted, lastSubmitReviewDocsFingerprint: 42 },
          },
        ],
      },
    } as unknown as ExtensionContext;
    expect(reconstructPlanState(badCtx).lastSubmitReviewDocsFingerprint).toBeUndefined();
  });

  it("resumeHint persists and reconstructs（D2）；旧 reviewStateSource 同义映射 / 垃圾值按无值处理", () => {
    const mockPi = { appendEntry: vi.fn() } as unknown as ExtensionAPI;
    const state: PlanState = {
      isActive: true,
      planFilePath: ".tmp/plans/auth/plan.md",
      requirement: "auth",
      templateName: "",
      skills: [],
      docs: [{ fileName: "design.md", absPath: "/p/design.md", sourceSkill: "", version: 1 }],
      state: "reviewing",
      resumeHint: "resubmit",
    };

    persistPlanState(mockPi, state);

    // 持久化 entry 走冷启动重建：resubmit 等待态跨重开可恢复（E3 重挂同款受益）
    const persisted = (mockPi.appendEntry as ReturnType<typeof vi.fn>).mock.calls[0][1];
    const reopenCtx = {
      sessionManager: { getLeafId: () => null, getEntries: () => [{ type: "custom", customType: "plan-state", data: persisted }] },
    } as unknown as ExtensionContext;
    expect(reconstructPlanState(reopenCtx).resumeHint).toBe("resubmit");

    // 旧 entry（升级前落盘）无该字段且无旧 reviewStateSource → 无值（renderer 渲染通用降级文案）
    const legacyCtx = {
      sessionManager: {
        getLeafId: () => null,
        getEntries: () => [
          {
            type: "custom",
            customType: "plan-state",
            data: { isActive: true, planFilePath: "/p/plan.md", requirement: "r", templateName: "", reviewState: "awaiting" },
          },
        ],
      },
    } as unknown as ExtensionContext;
    expect(reconstructPlanState(legacyCtx).resumeHint).toBeUndefined();

    // 旧版 'explain' 存量值（explain 交互已删）与垃圾值一并按无值处理（值域检查白名单只认 'resubmit'）
    const explainCtx = {
      sessionManager: {
        getLeafId: () => null,
        getEntries: () => [
          { type: "custom", customType: "plan-state", data: { ...persisted, resumeHint: "explain" } },
        ],
      },
    } as unknown as ExtensionContext;
    expect(reconstructPlanState(explainCtx).resumeHint).toBeUndefined();

    // 值域检查：'resubmit' 之外的垃圾值按无值处理（与 readResumeHint 同风格）
    const badCtx = {
      sessionManager: {
        getLeafId: () => null,
        getEntries: () => [
          { type: "custom", customType: "plan-state", data: { ...persisted, resumeHint: "bogus" } },
        ],
      },
    } as unknown as ExtensionContext;
    expect(reconstructPlanState(badCtx).resumeHint).toBeUndefined();
  });

  it("templateProvided 直传标记：新字段直读 + 旧 templateProvidedPath 映射（双字段合并后 entry 级旧字段映射——select-template 直传防御行为等价）", () => {
    const entryFor = (data: Record<string, unknown>) => ({
      sessionManager: {
        getEntries: () => [{ type: "custom", customType: "plan-state", data }],
      },
    }) as unknown as ExtensionContext;

    // 新形态直读：templateProvided=true → 直传格（防御拦截源）
    expect(
      reconstructPlanState(entryFor({ isActive: true, planFilePath: "/p/plan.md", requirement: "r", templateName: "t", templateProvided: true })).templateProvided,
    ).toBe(true);
    // 模板流程格：字段缺失
    expect(
      reconstructPlanState(entryFor({ isActive: true, planFilePath: "/p/plan.md", requirement: "r", templateName: "" })).templateProvided,
    ).toBeUndefined();
    // 旧双字段形态重放：templateProvidedPath 存在即直传（值不保留——路径无消费方）
    expect(
      reconstructPlanState(entryFor({ isActive: true, planFilePath: "/p/plan.md", requirement: "r", templateName: "t", templateProvidedPath: "/x/t.md" })).templateProvided,
    ).toBe(true);
    // 垃圾值不进内存态：非 true 直读值与旧字段非 string 一并按模板流程处理
    expect(
      reconstructPlanState(entryFor({ isActive: true, planFilePath: "/p/plan.md", requirement: "r", templateName: "", templateProvided: "yes", templateProvidedPath: 42 })).templateProvided,
    ).toBeUndefined();
  });

  it("selfReview 重建读侧 4KB 截断防御（D9③/R3：超长旧 entry 不整段进内存态，E3 回传恒有界）", () => {
    const oversized = "s".repeat(PLAN_SELF_REVIEW_MAX_BYTES + 100);
    const mockCtx = {
      sessionManager: {
        getEntries: () => [
          { type: "custom", customType: "plan-state", data: { isActive: true, state: "reviewing", selfReview: oversized } },
        ],
      },
    } as unknown as ExtensionContext;
    const restored = reconstructPlanState(mockCtx).selfReview;
    expect(restored).toBeDefined();
    expect(restored!.length).toBeLessThan(oversized.length);
    expect(PLAN_SELF_REVIEW_MAX_BYTES - restored!.length).toBeLessThan(4);
  });
});

describe("clearRoundFields（D4 per-round 字段清理单函数出口）", () => {
  /** 构造带全部 per-round 字段残留的状态（上一轮 submit-review + E3 重挂后的形态）。 */
  function stateWithRoundResidue(): PlanState {
    return {
      ...DEFAULT_PLAN_STATE,
      isActive: true,
      state: "reviewing",
      selfReview: "上一轮的 selfReview",
      resumeHint: "resubmit",
      lastSubmitReviewDocsFingerprint: "design.md:2",
      docs: [{ fileName: "design.md", absPath: "/p/design.md", sourceSkill: "tech-design", version: 2 }],
    };
  }

  it("三字段（selfReview/resumeHint/指纹）一并清除——单出口锚：per-round 字段集只在本函数表达", () => {
    const state = stateWithRoundResidue();
    clearRoundFields(state);
    expect(state.selfReview).toBeUndefined();
    expect(state.resumeHint).toBeUndefined();
    expect(state.lastSubmitReviewDocsFingerprint).toBeUndefined();
  });

  it("非本轮字段不动：isActive/state/docs 等跨轮字段保持原值", () => {
    const state = stateWithRoundResidue();
    clearRoundFields(state);
    expect(state.isActive).toBe(true);
    expect(state.state).toBe("reviewing");
    expect(state.docs).toEqual([
      { fileName: "design.md", absPath: "/p/design.md", sourceSkill: "tech-design", version: 2 },
    ]);
  });

  it("幂等：无残留状态上重复调用不抛错、不引入新值", () => {
    const state = stateWithRoundResidue();
    clearRoundFields(state);
    clearRoundFields(state);
    expect(state.resumeHint).toBeUndefined();
    // delete 移除键本身（与 persistPlanState 序列化时 undefined 值键自然消失同形态）：
    // 清理后键集 = 跨轮字段集，per-round 三键不残留
    expect(Object.keys(state).sort()).toEqual(
      ["docs", "isActive", "planFilePath", "requirement", "skills", "state", "templateName"],
    );
  });
});

describe("resetPlanState 终态矩阵（D5/E10）", () => {
  function setupActiveSession() {
    const sessions: PlanSessionMap = new Map();
    const mockCtx = {
      sessionManager: { getLeafId: () => null, getEntries: () => [] },
    } as unknown as ExtensionContext;
    sessions.set("session-1", {
      isActive: true,
      planFilePath: ".tmp/plans/auth/plan.md",
      requirement: "refactor auth",
      templateName: "feature-plan",
      skills: ["tech-design", "dev-flow"],
      docs: [{ fileName: "design.md", absPath: "/p/design.md", sourceSkill: "tech-design", version: 2 }],
      state: "reviewing",
      selfReview: "prev self-review",
      resumeHint: "resubmit",
      lastSubmitReviewDocsFingerprint: "design.md:2",
    });
    const mockPi = { appendEntry: vi.fn() } as unknown as ExtensionAPI;
    return { sessions, mockCtx, mockPi };
  }

  it("isActive=false + state=terminal(exited) + selfReview/resumeHint/指纹 cleared + skills cleared + docs KEPT", () => {
    const { sessions, mockCtx, mockPi } = setupActiveSession();

    const state = resetPlanState(mockPi, sessions, "session-1", mockCtx);

    expect(state.isActive).toBe(false);
    // 终态矩阵（D3 连带段）：默认 terminal='exited'
    expect(state.state).toBe("exited");
    // selfReview/resumeHint 随退出失效（clearRoundFields 单函数出口的 reset 调用点，S15 断言）
    expect(state.selfReview).toBeUndefined();
    expect(state.resumeHint).toBeUndefined();
    expect(state.skills).toEqual([]);
    // docs 保留：产物 tab 与 isActive 解耦，执行期/退出后都可回看产物
    expect(state.docs).toEqual([
      { fileName: "design.md", absPath: "/p/design.md", sourceSkill: "tech-design", version: 2 },
    ]);
  });

  it("reset entry persists the terminal matrix and the session cache is cleaned up", () => {
    const { sessions, mockCtx, mockPi } = setupActiveSession();

    resetPlanState(mockPi, sessions, "session-1", mockCtx);

    expect(mockPi.appendEntry).toHaveBeenCalledWith("plan-state", {
      isActive: false,
      planFilePath: "",
      requirement: "",
      templateName: "",
      templateProvided: undefined,
      skills: [],
      docs: [{ fileName: "design.md", absPath: "/p/design.md", sourceSkill: "tech-design", version: 2 }],
      state: "exited",
      selfReview: undefined,
      resumeHint: undefined,
      lastSubmitReviewDocsFingerprint: undefined,
    });
    expect(sessions.has("session-1")).toBe(false);
  });

  it("reset entry persisted → reopen reconstructs docs from it (产物 tab 跨重开留存)", () => {
    const { sessions, mockCtx, mockPi } = setupActiveSession();
    resetPlanState(mockPi, sessions, "session-1", mockCtx);

    // 模拟重开：用 reset 落盘的 entry 数据走冷启动重建
    const persisted = (mockPi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1];
    const reopenCtx = {
      sessionManager: { getLeafId: () => null, getEntries: () => [{ type: "custom", customType: "plan-state", data: persisted }] },
    } as unknown as ExtensionContext;

    const state = reconstructPlanState(reopenCtx);
    expect(state.isActive).toBe(false);
    expect(state.docs).toEqual([
      { fileName: "design.md", absPath: "/p/design.md", sourceSkill: "tech-design", version: 2 },
    ]);
    expect(state.skills).toEqual([]);
  });

  it("fingerprint snapshot is cleared on reset (新 plan 轮次从无既往提交重新计数)", () => {
    const { sessions, mockCtx, mockPi } = setupActiveSession();
    const active = sessions.get("session-1");
    if (!active) throw new Error("setupActiveSession must seed session-1");
    active.lastSubmitReviewDocsFingerprint = "design.md:2";

    const state = resetPlanState(mockPi, sessions, "session-1", mockCtx);

    // 指纹随退出失效（同 reviewState 同款 delete）；docs 保留不影响——
    // 保留的 docs 不作为下一轮检测基线，reset 后首次 submit-review 不警告
    expect(state.lastSubmitReviewDocsFingerprint).toBeUndefined();
    expect(state.docs).toHaveLength(1);
  });
  it("terminal 参数（D3 连带段）：complete 终局传 'completed' 不被 reset 覆写为 'exited'", () => {
    const { sessions, mockCtx, mockPi } = setupActiveSession();

    const state = resetPlanState(mockPi, sessions, "session-1", mockCtx, "completed");

    expect(state.state).toBe("completed");
    const lastEntry = (mockPi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as PlanState;
    expect(lastEntry.state).toBe("completed");
  });

  describe("空 slug 目录清理（P3-10）", () => {
    const tmpRoots: string[] = [];

    function makePlanRoot(withFile: boolean): string {
      const root = mkdtempSync(join(tmpdir(), "plan-state-test-"));
      tmpRoots.push(root);
      const slugDir = join(root, "my-slug");
      mkdirSync(slugDir);
      if (withFile) writeFileSync(join(slugDir, "notes.txt"), "leftover");
      return join(slugDir, "plan.md");
    }

    afterEach(() => {
      while (tmpRoots.length > 0) {
        const root = tmpRoots.pop();
        if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      }
    });

    it("未产文档即退出：空 slug 目录随 reset 删除", () => {
      const planFilePath = makePlanRoot(false);
      const slugDir = join(planFilePath, "..");
      const sessions: PlanSessionMap = new Map();
      const mockCtx = { sessionManager: { getLeafId: () => null, getEntries: () => [] } } as unknown as ExtensionContext;
      sessions.set("s1", { ...DEFAULT_PLAN_STATE, isActive: true, planFilePath, requirement: "r", templateName: "", skills: [], docs: [] });
      const mockPi = { appendEntry: vi.fn() } as unknown as ExtensionAPI;

      resetPlanState(mockPi, sessions, "s1", mockCtx);

      expect(existsSync(slugDir)).toBe(false);
    });

    it("目录有残留文件：保留不删（保守，不做递归删除）", () => {
      const planFilePath = makePlanRoot(true);
      const slugDir = join(planFilePath, "..");
      const sessions: PlanSessionMap = new Map();
      const mockCtx = { sessionManager: { getLeafId: () => null, getEntries: () => [] } } as unknown as ExtensionContext;
      sessions.set("s1", { ...DEFAULT_PLAN_STATE, isActive: true, planFilePath, requirement: "r", templateName: "", skills: [], docs: [] });
      const mockPi = { appendEntry: vi.fn() } as unknown as ExtensionAPI;

      resetPlanState(mockPi, sessions, "s1", mockCtx);

      expect(existsSync(slugDir)).toBe(true);
    });
  });
});

describe("freshPendingSelect（E10 生命周期 + D-B1-2 dissolvedBy 直传原语）", () => {
  it("registers the pending select per session and creates a fresh one on each call", () => {
    const controllers: PlanAbortControllers = new Map();

    const first = freshPendingSelect(controllers, "s1");
    expect(controllers.get("s1")).toBe(first);

    // 禁复用：第二次调用必须新建（复用已 abort 的 controller 会让 select 瞬时静默取消）
    const second = freshPendingSelect(controllers, "s1");
    expect(second).not.toBe(first);
    expect(controllers.get("s1")).toBe(second);
  });

  it("dissolvedBy 缺省 undefined（外部解散不打标——等待处按「非 'self' 即外部」分派）", () => {
    const controllers: PlanAbortControllers = new Map();
    const pending = freshPendingSelect(controllers, "s1");
    expect(pending.dissolvedBy).toBeUndefined();
  });

  it("markDissolved('self') 一次置位且对同一闭包可读（来源随挂起闭包直达等待处）", () => {
    const controllers: PlanAbortControllers = new Map();
    const pending = freshPendingSelect(controllers, "s1");
    pending.markDissolved("self");
    expect(pending.dissolvedBy).toBe("self");
    // 闭包身份天然携带轮次记忆：另一个挂起（新轮次）的来源变量独立，不受前轮打标污染
    const next = freshPendingSelect(controllers, "s1");
    expect(next.dissolvedBy).toBeUndefined();
  });
});

describe("createPlanCtx / dissolveAll（D-B4-3 单 ctx 对象：两表收敛 + 解散方法承载 exitPlanMode 入口动作）", () => {
  it("两表为空 Map 且独立：states / controllers 各自可读写", () => {
    const planCtx = createPlanCtx();
    expect(planCtx.states.size).toBe(0);
    expect(planCtx.controllers.size).toBe(0);
    const pending = freshPendingSelect(planCtx.controllers, "s1");
    expect(planCtx.controllers.get("s1")).toBe(pending);
  });

  it("dissolveAll：全部挂起 markDissolved 打标 + controller.abort + 注册表清空（exitPlanMode ① 的承载）", () => {
    const planCtx = createPlanCtx();
    const abortSpy = vi.fn();
    const first = freshPendingSelect(planCtx.controllers, "s1");
    const second = freshPendingSelect(planCtx.controllers, "s2");
    vi.spyOn(first.controller, "abort").mockImplementation(abortSpy);
    vi.spyOn(second.controller, "abort").mockImplementation(abortSpy);

    planCtx.dissolveAll("self");

    // 来源随闭包直达等待处（D-B1-2）：打标先于 abort 不可在此直接断言（同步序列），
    // 但两挂起都必须置位 + 中止；注册表不留已 dissolved 条目
    expect(first.dissolvedBy).toBe("self");
    expect(second.dissolvedBy).toBe("self");
    expect(abortSpy).toHaveBeenCalledTimes(2);
    expect(planCtx.controllers.size).toBe(0);
  });

  it("dissolveAll 无挂起时为 no-op（无挂起退出的幂等形态）", () => {
    const planCtx = createPlanCtx();
    expect(() => planCtx.dissolveAll("self")).not.toThrow();
    expect(planCtx.controllers.size).toBe(0);
  });
});

describe("requirement 长度封顶（MF-1-3：session.planState 帧不登记 LARGE_FIELD_REGISTRY 的有界前提代码化）", () => {
  it("capPlanRequirement: ≤64KB 原样返回；超长截断 + 省略标记（含被省略字符数）", () => {
    const short = "重构 auth 模块";
    expect(capPlanRequirement(short)).toBe(short);

    // 恰好等于上限：不截断（边界含端）
    const exact = "x".repeat(MAX_PLAN_REQUIREMENT_LENGTH);
    expect(capPlanRequirement(exact)).toBe(exact);

    const long = "y".repeat(MAX_PLAN_REQUIREMENT_LENGTH + 5000);
    const capped = capPlanRequirement(long);
    expect(capped).not.toBe(long);
    expect(capped.length).toBeLessThan(long.length);
    expect(capped.startsWith("y".repeat(MAX_PLAN_REQUIREMENT_LENGTH))).toBe(true);
    expect(capped).toContain("5000 characters omitted");
  });

  it("重建读侧同样封顶：封顶前旧版 entry 的超长 requirement 不整段进内存态（派生帧恒有界）", () => {
    const oversized = "z".repeat(MAX_PLAN_REQUIREMENT_LENGTH * 2);
    const mockCtx = {
      sessionManager: {
        getLeafId: () => null,
        getEntries: () => [
          { type: "custom", customType: "plan-state", data: { isActive: true, requirement: oversized } },
        ],
      },
    } as unknown as ExtensionContext;

    const state = reconstructPlanState(mockCtx);
    expect(state.requirement.length).toBeLessThan(oversized.length);
    expect(state.requirement).toContain("characters omitted");
  });

  it("非 string requirement（含缺失）仍归空串（白名单读取语义不变）", () => {
    const mockCtx = {
      sessionManager: {
        getLeafId: () => null,
        getEntries: () => [
          { type: "custom", customType: "plan-state", data: { isActive: false, requirement: 123 } },
        ],
      },
    } as unknown as ExtensionContext;
    expect(reconstructPlanState(mockCtx).requirement).toBe("");
  });
});

// ======================================================================
// ← src/__tests__/templates.test.ts（templates：三源合并发现器 / 注入段拼装）
// ======================================================================

const BUILTIN_TEMPLATE_NAMES = [
  "feature-plan",
  "bugfix-plan",
  "refactor-plan",
  "research-plan",
  "implementation-plan",
];

// ── tmp 脚手架（测试红线：写删目标全部 mkdtempSync 自建自删，禁触真实数据目录）──

const tplCreatedDirs: string[] = [];

function mkTplTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  tplCreatedDirs.push(dir);
  return dir;
}

/** 在 dir 下写一个模板 md（返回绝对路径；目录按需创建） */
function writeTemplate(dir: string, file: string, content = "# skeleton\n\n## Implementation Steps\n"): string {
  fs.mkdirSync(dir, { recursive: true });
  const full = join(dir, file);
  fs.writeFileSync(full, content);
  return full;
}

/** 指向 tmp 命名空间但永不创建的路径——existsSync 防御跳过该源（隔离默认 ~/.agents/plans） */
function absentDir(label: string): string {
  return join(tmpdir(), `plan-absent-${label}-${randomUUID()}`);
}

/** 发现视图用隔离源（用户级缺位 → 只剩内置源，不受运行机真实 ~/.agents/plans 干扰） */
function isolatedSources(): { userPlansDir: string } {
  return { userPlansDir: absentDir("user") };
}

const tplAfterEach = () => {
  for (const dir of tplCreatedDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  vi.restoreAllMocks();
};

describe("builtin source（双形态探测零改动沿用）", () => {
  afterEach(tplAfterEach);

  it("getBuiltinTemplateDir returns valid path", () => {
    const dir = getBuiltinTemplateDir();
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("目录入参注入 tmp 隔离后恰为内置 5 条（TemplateInfo 双字段形态，无 source 等多余字段）", () => {
    const templates = listTemplates({ userPlansDir: absentDir("user"), projectRoot: absentDir("proj") });
    expect(templates.map((t) => t.name).sort()).toEqual([...BUILTIN_TEMPLATE_NAMES].sort());
    for (const t of templates) {
      expect(t).toEqual({ name: t.name, path: t.path });
    }
  });

  it("无参调用（默认路径内部推导）恒含内置 5 名", () => {
    // 默认用户源 = 运行机真实 ~/.agents/plans（可能存在），只断言内置 5 名恒在、
    // 调用不炸；全集断言必须在外部目录受控前提下才成立（见上一用例）
    const names = listTemplates().map((t) => t.name);
    for (const n of BUILTIN_TEMPLATE_NAMES) {
      expect(names).toContain(n);
    }
  });
});

describe("builtin source（env 资源根 override：TAIJI_EXTENSIONS_ROOT）", () => {
  let tplEnvSaved: string | undefined;

  beforeEach(() => {
    tplEnvSaved = process.env[EXTENSIONS_ROOT_ENV];
  });

  afterEach(() => {
    if (tplEnvSaved === undefined) delete process.env[EXTENSIONS_ROOT_ENV];
    else process.env[EXTENSIONS_ROOT_ENV] = tplEnvSaved;
    tplAfterEach();
  });

  it("env 命中 + templates/ 在场 → 返回 env 包目录下的 templates（优先于双形态探测）", () => {
    const envRoot = mkTplTmpDir("plan-env-root-");
    const envTemplates = join(envRoot, "pi-goal", "templates");
    writeTemplate(envTemplates, "env-root-only.md");
    process.env[EXTENSIONS_ROOT_ENV] = envRoot;

    expect(getBuiltinTemplateDir()).toBe(envTemplates);
    // 消费端接线：内置源发现走 env 根（用户/项目源隔离注入，防真实 ~/.agents 干扰）
    const templates = listTemplates({ userPlansDir: absentDir("user"), projectRoot: absentDir("proj") });
    expect(templates.map((t) => t.name)).toEqual(["env-root-only"]);
  });

  it("env 命中但 templates/ 缺失 → 回退现双形态探测（不指向 env 根）", () => {
    const envRoot = mkTplTmpDir("plan-env-root-absent-");
    process.env[EXTENSIONS_ROOT_ENV] = envRoot;

    const dir = getBuiltinTemplateDir();
    expect(dir).not.toContain(envRoot);
    expect(dir).not.toContain(join(envRoot, "pi-goal"));
  });
});

describe("三源合并发现器（D2/D4）", () => {
  afterEach(tplAfterEach);

  it("三源目录入参注入：内置 + 用户 + 项目全出现且 location 指向各自路径；非 .md 不进清单", () => {
    const builtinDir = mkTplTmpDir("plan-3s-builtin-");
    writeTemplate(builtinDir, "alpha.md");
    const userDir = mkTplTmpDir("plan-3s-user-");
    writeTemplate(userDir, "beta.md");
    fs.writeFileSync(join(userDir, "notes.txt"), "not a template");
    const projectRoot = mkTplTmpDir("plan-3s-project-");
    const projectPlanPath = writeTemplate(join(projectRoot, ".agents", "plans"), "gamma.md");

    const templates = listTemplates({ builtinDir, userPlansDir: userDir, projectRoot });
    expect(templates.map((t) => t.name).sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(templates.find((t) => t.name === "gamma")?.path).toBe(projectPlanPath);
  });

  it("同名遮蔽 last-writer-wins：项目 > 用户 > 内置（同名只出现一次，location 指向胜者）", () => {
    const builtinDir = mkTplTmpDir("plan-sh-builtin-");
    writeTemplate(builtinDir, "shared.md");
    const userDir = mkTplTmpDir("plan-sh-user-");
    const userShared = writeTemplate(userDir, "shared.md");
    const projectRoot = mkTplTmpDir("plan-sh-project-");
    const projectShared = writeTemplate(join(projectRoot, ".agents", "plans"), "shared.md");

    // 项目级胜
    let templates = listTemplates({ builtinDir, userPlansDir: userDir, projectRoot });
    expect(templates.filter((t) => t.name === "shared")).toHaveLength(1);
    expect(templates.find((t) => t.name === "shared")?.path).toBe(projectShared);

    // 撤项目级 → 用户级胜
    fs.rmSync(projectShared);
    templates = listTemplates({ builtinDir, userPlansDir: userDir, projectRoot });
    expect(templates.find((t) => t.name === "shared")?.path).toBe(userShared);

    // 撤用户级 → 内置胜
    fs.rmSync(userShared);
    templates = listTemplates({ builtinDir, userPlansDir: userDir, projectRoot });
    expect(templates.find((t) => t.name === "shared")?.path).toBe(join(builtinDir, "shared.md"));
  });

  it("目录不存在或为空 → 该源静默跳过，合并清单为空不抛错", () => {
    const templates = listTemplates({
      builtinDir: mkTplTmpDir("plan-empty-builtin-"),
      userPlansDir: absentDir("user"),
      projectRoot: absentDir("proj"),
    });
    expect(templates).toEqual([]);
  });

  it("existsSync 通过但 readdir 失败（权限/TOCTOU，U3）→ 该源降级为空清单 + warn，不向上抛（进入链半进入态防御）", () => {
    // 目录位放普通文件：existsSync 恒真、readdirSync 恒炸（ENOTDIR）——确定性
    // 复现「存在性防御通过后枚举失败」，零 mock；命令层进入顺序 persist →
    // setActiveTools → buildPlanModePrompt，此处 throw 会留半进入态
    const warnSpy = vi.spyOn(getLogger("goal/plan"), "warn");
    const builtinDir = mkTplTmpDir("plan-scan-ok-");
    writeTemplate(builtinDir, "fine.md");
    const fileAsDir = join(mkTplTmpDir("plan-scan-filedir-"), "file.md");
    fs.writeFileSync(fileAsDir, "not a directory");

    const templates = listTemplates({ builtinDir, userPlansDir: fileAsDir });
    expect(templates.map((t) => t.name)).toEqual(["fine"]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[1]).toMatchObject({ dir: fileAsDir });
  });
});

describe("空发现 warn（bundle 布局事故信号）", () => {
  afterEach(tplAfterEach);

  it("内置源扫描为空落 warn（即使外部源有模板遮蔽信号也照落），data 携带探测目录", () => {
    const warnSpy = vi.spyOn(getLogger("goal/plan"), "warn");
    const emptyBuiltin = mkTplTmpDir("plan-warn-empty-");
    const userDir = mkTplTmpDir("plan-warn-user-");
    writeTemplate(userDir, "only-user.md");

    const templates = listTemplates({ builtinDir: emptyBuiltin, userPlansDir: userDir });
    expect(templates.map((t) => t.name)).toEqual(["only-user"]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[1]).toEqual({ builtinDir: emptyBuiltin });
  });

  it("内置源非空不 warn", () => {
    const warnSpy = vi.spyOn(getLogger("goal/plan"), "warn");
    const builtinDir = mkTplTmpDir("plan-warn-ok-");
    writeTemplate(builtinDir, "fine.md");

    listTemplates({ builtinDir, userPlansDir: absentDir("user") });
    expect(warnSpy.mock.calls).toEqual([]);
  });
});

describe("<available-plans> 段拼装纯函数（D6）", () => {
  afterEach(tplAfterEach);

  it("空清单返回空串（不注入段）", () => {
    expect(formatAvailablePlans([])).toBe("");
  });

  it("条目 name+location 两字段 + guide 行，name 码点序（'Alpha' < 'zeta'）", () => {
    const section = formatAvailablePlans([
      { name: "zeta", path: "/plans/zeta.md" },
      { name: "Alpha", path: "/plans/Alpha.md" },
    ]);
    expect(section).toBe(
      "<available-plans>\n" +
      "Pick a template from this list, then call plan(action='select-template', templateName='<name>').\n" +
      "  <plan><name>Alpha</name><location>/plans/Alpha.md</location></plan>\n" +
      "  <plan><name>zeta</name><location>/plans/zeta.md</location></plan>\n" +
      "</available-plans>",
    );
  });

  it("码点序而非 locale 序（'-'(0x2D) < 'b'(0x62)，'z'(0x7A) < 'é'(0xE9)）", () => {
    const section = formatAvailablePlans([
      { name: "ab", path: "/1" },
      { name: "a-c", path: "/2" },
      { name: "é", path: "/3" },
      { name: "z", path: "/4" },
    ]);
    // guide 行里的 '<name>' 占位符无结束标签，正则只命中真实条目
    const order = [...section.matchAll(/<name>([^<]*)<\/name>/g)].map((m) => m[1]);
    expect(order).toEqual(["a-c", "ab", "z", "é"]);
  });

  it("全字段 escapeXml（name 与 location 均转义）", () => {
    const section = formatAvailablePlans([
      { name: 'tag<&>"\'plan', path: '/tmp/a&b<c>"d\'.md' },
    ]);
    expect(section).toContain("<name>tag&lt;&amp;&gt;&quot;&apos;plan</name>");
    expect(section).toContain("<location>/tmp/a&amp;b&lt;c&gt;&quot;d&apos;.md</location>");
  });
});

describe("template ↔ extractPlanSteps alignment guard (D4)", () => {
  afterEach(tplAfterEach);

  // 检查对象：模板生成端的步骤节标题与解析端正则同仓同测，漂移即红——
  // ① 模板标题改名 → 恰一节断言失败；
  // ② 解析正则与标题脱节 → 提取退化到 fallback 收进其他节的噪音项 → toEqual 失败。
  it.each(BUILTIN_TEMPLATE_NAMES)("template '%s' has exactly one '## Implementation Steps' section that extractPlanSteps consumes", (name) => {
    // 胜者 path 直读（读取侧已随 select-template 单次扫描复用收敛——不另有按名读取 API）
    const winner = listTemplates(isolatedSources()).find((t) => t.name === name);
    expect(winner).toBeDefined();
    const content = winner ? fs.readFileSync(winner.path, "utf-8") : "";

    expect(content.match(/^## Implementation Steps$/gm)).toHaveLength(1);

    const plan = content
      // 在第一个非步骤节标题后放噪音编号项（模拟 Requirements 等节含编号列表）
      .replace(/^(## (?!Implementation Steps).+)$/m, "$1\n1. noise-from-other-section")
      // 在步骤节标题后填编号步骤（模拟 AI 按模板写 plan.md）
      .replace(/^## Implementation Steps$/m, "## Implementation Steps\n1. Real step A\n2. Real step B");
    expect(extractPlanSteps(plan)).toEqual(["Real step A", "Real step B"]);
  });
});

// ======================================================================
// ← src/__tests__/tool.test.ts（registerPlanTool：注册档位 / action 分发 / 收尾）
// ======================================================================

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
  // --- per-action 全量渲染器（PLAN_FULL_RENDERERS 查表逐格）---
  describe("per-action renderers（renderFullByAction 查表逐格）", () => {
    /** mock theme：renderPlanResult 只消费 fg，直通便于断言纯文本 */
    const renderTheme = {
      fg: (_token: string, text: string) => text,
    } as unknown as Theme;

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

    function renderText(pi: { registerTool: unknown }, details: unknown, options: unknown = { expanded: true }): string {
      const component = renderFn(pi)(
        { content: [{ type: "text", text: "content-fallback" }], details },
        options,
        renderTheme,
      );
      return component.render(400).join("\n").split("\n").map((line) => line.trimEnd()).join("\n");
    }

    it.each([
      {
        name: "enter：标题 + 技能行（有技能）",
        details: { action: "enter", requirement: "plan the thing", skills: ["planning"] },
        markers: ["✓ 已进入计划模式", "技能: planning", "只读规划"],
      },
      {
        name: "enter：无技能时技能行省略",
        details: { action: "enter", requirement: "plan the thing", skills: [] },
        markers: ["✓ 已进入计划模式"],
        absent: ["技能:"],
      },
      {
        name: "select-template：模板名标题 + 章节顺序提示",
        details: { action: "select-template", templateName: "feature-plan" },
        markers: ["✓ feature-plan", "按模板章节顺序写 plan.md"],
      },
      {
        name: "complete：execModeSource=no-exec-skills 直通明示",
        details: { action: "complete", execMode: "execute", planFilePath: "docs/plan.md", execModeSource: "no-exec-skills" },
        markers: ["✓ Plan 已批准 → execute", "docs/plan.md", "无 plan-exec 技能，直接执行", "工具集已恢复"],
      },
      {
        name: "complete：execModeSource=no-ask 自动批准明示",
        details: { action: "complete", execMode: "execute", planFilePath: "docs/plan.md", execModeSource: "no-ask" },
        markers: ["no-ask 模式自动批准执行"],
        absent: ["无 plan-exec 技能"],
      },
      {
        name: "complete：常规来源无直通行",
        details: { action: "complete", execMode: "execute", planFilePath: "docs/plan.md" },
        markers: ["✓ Plan 已批准 → execute", "工具集已恢复"],
        absent: ["直接执行", "自动批准"],
      },
      {
        name: "complete-cancelled：入口解散（self）",
        details: { action: "complete-cancelled", source: "self", reason: "" },
        markers: ["✗ Plan mode 已退出", "工具集已恢复"],
        absent: ["执行方式选择已中断"],
      },
      {
        name: "complete-cancelled：外部解散（批准事实保留）",
        details: { action: "complete-cancelled", source: "external", reason: "用户切走" },
        markers: ["✗ 执行方式选择已中断", "用户切走 · 计划保持已批准态，可再调 plan(complete)"],
        absent: ["工具集已恢复"],
      },
      {
        name: "complete-later：批准未派发（不是解散）",
        details: { action: "complete-later", choice: "稍后执行" },
        markers: ["✓ 计划已批准 · 未派发执行", "稍后执行 · 需要时说『执行』或再调 plan(complete)"],
      },
      {
        name: "abort：退出 + 工具集恢复",
        details: { action: "abort" },
        markers: ["✗ Plan mode 已退出", "工具集已恢复"],
      },
      {
        name: "register-doc：文件名 + 版本 + 登记 hint",
        details: { action: "register-doc", fileName: "design.md", version: 2 },
        markers: ["✓ design.md (v2)", "产物已登记 · 全部完成后 plan(submit-review)"],
      },
      {
        name: "submit-review：gui 通道等待审批条",
        details: { action: "submit-review", channel: "gui", docsCount: 2 },
        markers: ["✓ 审阅请求已提交（2 份文档）", "等待用户在 GUI 审批条操作"],
        absent: ["文档已就绪"],
      },
      {
        name: "submit-review：text 通道文档就绪",
        details: { action: "submit-review", channel: "text", docsCount: 1 },
        markers: ["文档已就绪，等待用户在对话中反馈"],
        absent: ["GUI 审批条"],
      },
      {
        name: "review-dismissed：搁置非失败（plan 模式保持）",
        details: { action: "review-dismissed", docsCount: 3 },
        markers: ["✓ 审阅已搁置（3 份文档保留）", "plan 模式保持，进度不变 · 等用户指示"],
      },
      {
        name: "review-error：未提交 + 原因",
        details: { action: "review-error", reason: "docs missing" },
        markers: ["✗ 审阅请求未提交", "docs missing"],
      },
    ])("$name", ({ details, markers, absent }) => {
      const { pi } = setup();
      const text = renderText(pi, details);
      for (const marker of markers) expect(text).toContain(marker);
      for (const marker of absent ?? []) expect(text).not.toContain(marker);
    });

    it("无 details（非本工具形态结果）→ content 文本直通", () => {
      const { pi } = setup();
      expect(renderText(pi, undefined)).toBe("content-fallback");
    });
  });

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

    it("does not advance when user picks Not now — later 边（reviewing→approved 入口锚）+ later 文案，不进解散文案桶（A9 反向）", async () => {
      const { exec, ctx, pi, sessions } = setup();
      // 首次批准路径（reviewing 种子）：入口 'later' 边落 approved 锚（8→5 收窄后取代旧
      // dispatching 锚，表单挂起前落盘）；approved 重入场景无此写（setup 默认种即该形态）
      sessions.set("test-session", {
        ...DEFAULT_PLAN_STATE,
        isActive: true,
        planFilePath: "/tmp/test-project/.tmp/plans/auth/plan.md",
        requirement: "refactor auth",
        state: "reviewing",
        docs: [{ fileName: "design.md", absPath: "/tmp/test-project/.tmp/plans/auth/design.md", sourceSkill: "", version: 1 }],
      });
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
      // later 边落盘：approved（批准事实保留，留在 plan mode）——入口锚唯一写，
      // Not now 选择零写出口（避免同值重复 entry）
      const entries = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as { state?: string });
      expect(entries).toHaveLength(1);
      expect(entries.at(-1)?.state).toBe("approved");
      expect(pi.setActiveTools).not.toHaveBeenCalled();
    });

    it("turn abort during the pending execution-method select dissolves the dialog → 收尾②外部解散（入口 later 锚已落 approved，解散零写保持，MF-1-8）", async () => {
      const { exec, ctx, pi, sessions } = setup();
      // reviewing 种子：入口 'later' 边先落 approved 锚（表单挂起前），外部解散不再写
      //（执行方式表单的解散不消费 review_aborted——那是 submit-review 审批挂起的边）
      sessions.set("test-session", {
        ...DEFAULT_PLAN_STATE,
        isActive: true,
        planFilePath: "/tmp/test-project/.tmp/plans/auth/plan.md",
        requirement: "refactor auth",
        state: "reviewing",
        docs: [{ fileName: "design.md", absPath: "/tmp/test-project/.tmp/plans/auth/design.md", sourceSkill: "", version: 1 }],
      });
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
      expect(entries).toHaveLength(1);
      expect(entries.at(-1)?.state).toBe("approved");
    });

    it("resets state and restores tools on execute — exec_chosen 边（approved→completed 终局）", async () => {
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
      expect(handlePlanComplete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "execute", undefined, null);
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
      expect(handlePlanComplete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "execute", undefined, null);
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
      expect(handlePlanComplete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "skill:dev-flow", skillEntryPath, null);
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
      expect(handlePlanComplete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "execute", undefined, null);
      const entries = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as { state?: string });
      expect(entries.at(-1)?.state).toBe("completed");
    });

    it("execute tier carries the goal outcome into result content and details (整合档 D2)", async () => {
      const { exec, ctx } = setup();
      (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue("Execute");
      (handlePlanComplete as ReturnType<typeof vi.fn>).mockReturnValue({ started: false, reason: "no-steps" });
      const res = await exec({ action: "complete" });
      expect(handlePlanComplete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "execute", undefined, null);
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
      expect(handlePlanComplete).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), "skill:dev-flow", skillEntryPath, null);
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
      const { exec, ctx, controllers, pi, sessions } = setupGui();
      // reviewing 种子：入口 'later' 边先落 approved 锚（表单挂起前唯一写），收尾点不追加
      sessions.set("test-session", {
        ...DEFAULT_PLAN_STATE,
        isActive: true,
        planFilePath: "/tmp/test-project/.tmp/plans/auth/plan.md",
        requirement: "refactor auth",
        state: "reviewing",
        docs: [{ fileName: "design.md", absPath: "/tmp/test-project/.tmp/plans/auth/design.md", sourceSkill: "", version: 1 }],
      });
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
      // 收尾 no-op：不追加任何落盘（reset 已由命令侧落终态）——最后一条仍是入函数时落的入口锚
      const entries = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as { state?: string });
      expect(entries).toHaveLength(1);
      expect(entries.at(-1)?.state).toBe("approved");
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
