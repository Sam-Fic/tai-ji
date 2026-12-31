/**
 * W3 合包兼容对拍（case-g-goal-parity-01）：
 * - customType / 命令 / 槽键字面量逐字不变（NO_ASK_SLOT_KEY 保留；goalInit slot 退役）
 * - 模板可发现（源码形态 + bundle 形态登记双探测）
 * - skills 两个 SKILL.md 可达且 name 不变
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { NO_ASK_SLOT_KEY } from "@zhushanwen/extension-protocol";
import { describe, expect, it } from "vitest";

import { getBuiltinTemplateDir, listTemplates } from "../plan/templates.js";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("W3 pi-goal 合包兼容对拍", () => {
	it("槽键字面量：NO_ASK_SLOT_KEY 不变；goalInit slot 已退役（源码零残留 + 工厂不挂 globalThis）", () => {
		expect(NO_ASK_SLOT_KEY).toBe(Symbol.for("@zhushanwen/pi-goal.noAsk"));

		// goalInit slot 字面量在生产源码中零残留（tests 除外）
		const offenders: string[] = [];
		const walk = (dir: string): void => {
			for (const d of readdirSync(dir, { withFileTypes: true })) {
				if (d.name === "__tests__" || d.name === "node_modules") continue;
				const abs = join(dir, d.name);
				if (d.isDirectory()) walk(abs);
				else if (d.name.endsWith(".ts")) {
					const codeLines = readFileSync(abs, "utf8")
						.split("\n")
						.filter((line) => {
							const t = line.trim();
							return !(t.startsWith("*") || t.startsWith("//") || t.startsWith("/*"));
						});
					if (codeLines.some((line) => line.includes("@zhushanwen/pi-goal.goalInit") || line.includes("GOAL_INIT_SLOT_KEY"))) {
						offenders.push(abs);
					}
				}
			}
		};
		walk(join(PKG_DIR, "src"));
		expect(offenders).toEqual([]);
	});

	it("customType 字面量逐字不变（goal-state / goal-history / goal:log / goal-context / plan-state / plan-context / todo-context / pi-scheduler:dispatched）", () => {
		const expectLiterals: Array<[string, string]> = [
			["src/persistence.ts", "goal-state"],
			["src/persistence.ts", "goal-history"],
			["src/adapters/event-handlers/before-agent-start.ts", "goal:log"],
			["src/adapters/event-handlers/before-agent-start.ts", "goal-context"],
			["src/plan/state.ts", "plan-state"],
			["src/plan/state.ts", "plan-context"],
			["src/todo/handlers.ts", "todo-context"],
			["src/scheduler/runtime.ts", "'pi-scheduler:'"],
			["src/scheduler/runtime.ts", "}dispatched"],
		];
		for (const [rel, literal] of expectLiterals) {
			const content = readFileSync(join(PKG_DIR, rel), "utf8");
			expect(content, `${rel} 应含字面量 ${literal}`).toContain(literal);
		}
	});

	it("斜杠命令字面量逐字不变（/goal /no-ask /plan /todos /schedule）", () => {
		const cases: Array<[string, string]> = [
			["src/index.ts", 'registerCommand("goal"'],
			["src/index.ts", 'registerCommand("no-ask"'],
			["src/plan/command.ts", 'registerCommand("plan"'],
			["src/todo/commands.ts", 'registerCommand("todos"'],
			["src/scheduler/commands.ts", "registerCommand('schedule'"],
		];
		for (const [rel, literal] of cases) {
			const content = readFileSync(join(PKG_DIR, rel), "utf8");
			expect(content, `${rel} 应含 ${literal}`).toContain(literal);
		}
	});

	it("模板可发现：源码形态指向 goal/templates 且非空；bundle 形态登记表 goal→templates", async () => {
		const dir = getBuiltinTemplateDir();
		expect(dir).toBe(join(PKG_DIR, "templates"));
		expect(existsSync(dir)).toBe(true);
		const templates = listTemplates({ builtinDir: dir, userPlansDir: "/nonexistent", projectRoot: undefined });
		expect(templates.map((t) => t.name)).toContain("feature-plan");

		// bundle 形态：staged 资产登记表把 goal 映射到 templates（bundle-extensions 据此拷贝）
		const stagedAssetDirs = (await import("../../../../../scripts/lib/staged-asset-dirs.mjs")) as {
			PACKAGE_ASSET_DIRS: Record<string, string[]>;
		};
		expect(stagedAssetDirs.PACKAGE_ASSET_DIRS["goal"]).toEqual(["templates"]);
	});

	it("skills 两个 SKILL.md 可达且 name 不变（plan-ext-config / scheduler-ext-config）", () => {
		const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as {
			pi: { skills?: string[] };
			files: string[];
		};
		expect(pkg.pi.skills).toEqual(["./skills"]);
		expect(pkg.files).toContain("skills/");
		expect(pkg.files).toContain("templates/");

		const cases: Array<[string, string]> = [
			["plan-ext-config", "skills/plan-ext-config/SKILL.md"],
			["scheduler-ext-config", "skills/scheduler-ext-config/SKILL.md"],
		];
		for (const [name, rel] of cases) {
			const content = readFileSync(join(PKG_DIR, rel), "utf8");
			expect(content).toContain(`name: ${name}`);
		}
	});
});
