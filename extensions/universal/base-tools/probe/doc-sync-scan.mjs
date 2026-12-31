/**
 * B7（bg-enable 枝）：文档同步静态扫描（acceptance.md B7，轻量）。
 *
 * 断言（G5 文档同步 + G2 代码清理的机器对账）：
 *   ① SKILL.md 不再含「同时失效」与「D14 降级」降级描述；
 *   ② SKILL.md 载明新语义（subagent 与主进程同语义）；
 *   ③ bash-tool.ts 不再消费 isSubagentProcess（import 与调用点均不在）；
 *   ④ subagent-guard.ts 处置符合裁决：文件删除（无消费方形态）或头注释载明
 *      「降级已退役（subagent-bash-bg 裁决）」事实记录（有消费方形态——现行：
 *      user-bash-interceptor 的 `!` 通道包装格判定）。
 *   ⑤ 阴性断言的正对照腿（F08-2）：内嵌 legacy 样本文本跑同一 not-contains 谓词
 *      必须转红——证明扫描谓词非恒真（若 legacy 文本回归，本探针必红）。
 *
 * 替代真机路径的说明：T1/T2/B1 已真机覆盖新语义，本探针只做文本层对账。
 *
 * 用法：node extensions/universal/base-tools/probe/doc-sync-scan.mjs
 */

import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_MD = join(PKG_ROOT, "skills/base-tool-enhance-ext-config/SKILL.md");
const BASH_TOOL_TS = join(PKG_ROOT, "src/enhance/bash-tool.ts");
const SUBAGENT_GUARD_TS = join(PKG_ROOT, "src/enhance/background/subagent-guard.ts");
const USER_BASH_INTERCEPTOR_TS = join(PKG_ROOT, "src/enhance/user-bash-interceptor.ts");

/**
 * 降级描述的 not-contains 谓词（①的两条核心字面，单点抽出——正对照腿复用同一谓词，
 * 防「谓词本身恒真」的假阴性防线）。返回 true = 命中 legacy 文本（扫描必须红）。
 */
function containsLegacyDowngradePhrasing(text) {
	return text.includes("同时失效") || text.includes("D14 降级");
}

/**
 * 正对照 fixture：base 版 SKILL.md 第 60 行的同族 legacy 句式（F08-2——攻击侧
 * git show 核实该文本真实存在过；此处内嵌同字面样本，扫描谓词对其必须命中）。
 * 探针输出不回显命中字面量所在行（not-contains 谓词不回显被检字面量的原则同样适用于
 * fixture 自身——fixture 仅供谓词自检，不进入控制台输出）。
 */
const LEGACY_FIXTURE_TEXT = [
	"## 降级行为",
	"",
	"当子代理形态下 bash 与交付门禁同时失效时，进入 D14 降级路径。",
	"",
].join("\n");

let failed = 0;
function check(ok, label, detail = "") {
	if (!ok) {
		failed += 1;
		console.error(`[b7] FAIL ${label}${detail ? ` — ${detail}` : ""}`);
		return;
	}
	console.log(`[b7] PASS ${label}`);
}

const skill = readFileSync(SKILL_MD, "utf8");
check(!containsLegacyDowngradePhrasing(skill), "SKILL.md: legacy downgrade phrasing absent"); // 输出不回显被检字面量，防 not-contains 谓词误伤
// F08-2 正对照腿：同一谓词对内嵌 legacy 样本文本必须命中（非恒真证明——阴性断言的
// 判据自检；谓词恒真（永不命中）时本腿红）
check(
	containsLegacyDowngradePhrasing(LEGACY_FIXTURE_TEXT),
	"positive control: legacy fixture trips the scan (predicate is not vacuously true)",
);
check(skill.includes("subagent 同语义"), "SKILL.md documents new parity semantics");

const bashTool = readFileSync(BASH_TOOL_TS, "utf8");
check(!bashTool.includes("isSubagentProcess"), "bash-tool.ts no longer imports/consumes isSubagentProcess", "grep isSubagentProcess");
check(!/\bsubagent\s*\|\|/.test(bashTool), "bash-tool.ts idle 前置例外不再含 subagent 项", "pattern: subagent ||");

// subagent-guard.ts 处置：删除（不存在）或事实记录（降级已退役头注释）；若文件仍在
// 且 bash 路径外仍有消费方（现行 = user-bash-interceptor），头注释必须载明现状归属。
if (!existsSync(SUBAGENT_GUARD_TS)) {
	check(true, "subagent-guard.ts removed (no remaining consumer)");
} else {
	const guard = readFileSync(SUBAGENT_GUARD_TS, "utf8");
	check(
		guard.includes("降级已退役"),
		"subagent-guard.ts header records the retirement decision (subagent-bash-bg)",
	);
	const interceptor = readFileSync(USER_BASH_INTERCEPTOR_TS, "utf8");
	check(
		interceptor.includes("isSubagentProcess"),
		"remaining consumer (user-bash-interceptor `!` channel) still imports the guard",
	);
}

if (failed > 0) {
	console.error(`PROBE FAIL B7 doc-sync-scan: ${failed} check(s) failed`);
	process.exit(1);
}
console.log("PROBE PASS B7 doc-sync-scan");
