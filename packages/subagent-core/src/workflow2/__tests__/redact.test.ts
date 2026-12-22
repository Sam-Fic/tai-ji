// redact.test.ts — 回显面脱敏单实现契约（七形态覆盖 / 非密钥不误遮 / 幂等 / 结构化投影）。
//
// 纯函数测试（零 fs / 零进程）：脱敏是形态判据，不需要真实文件系统协作。

import { describe, expect, it } from "vitest";

import { REDACTED_MASK, redactForEcho, redactRunViewEcho, redactSecrets } from "../storage/redact.ts";

const SK = "sk-proj-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const PEM = [
	"-----BEGIN PRIVATE KEY-----",
	"MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBA7C4",
	"-----END PRIVATE KEY-----",
].join("\n");

describe("redactSecrets：finding 列举的七形态", () => {
	it("sk- 前缀 token：保留前缀类型，值整体遮蔽", () => {
		const out = redactSecrets(`key=${SK} done`);
		expect(out).not.toContain(SK);
		expect(out).toContain(`sk-${REDACTED_MASK}`);
		expect(out.endsWith(" done")).toBe(true);
	});

	it("PEM 私钥块：BEGIN/END 骨架保留，body 全遮", () => {
		const out = redactSecrets(`log=${PEM}`);
		expect(out).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBA7C4");
		expect(out).toContain("-----BEGIN PRIVATE KEY-----");
		expect(out).toContain(REDACTED_MASK);
	});

	it("PEM 截断（END 缺失）：遮蔽到文本末尾，不外泄残余 key 材料", () => {
		const out = redactSecrets("part1 -----BEGIN RSA PRIVATE KEY-----\nMIIEow");
		expect(out).not.toContain("MIIEow");
		expect(out.startsWith("part1 -----BEGIN RSA PRIVATE KEY-----")).toBe(true);
	});

	it("password= 赋值形态：键名与分隔符保留，值遮蔽", () => {
		const out = redactSecrets("password=Hunter2SuperSecret rest");
		expect(out).toBe(`password=${REDACTED_MASK} rest`);
	});

	it("代码块包裹：块内 token 同样被遮（不因 ``` 包裹而失察）", () => {
		const out = redactSecrets("```\nsk-BLOCKWRAPPED-1111111111111111111111111111\n```");
		expect(out).not.toContain("BLOCKWRAPPED");
		expect(out.startsWith("```\n")).toBe(true);
	});

	it("引号包裹：单引号 / 双引号两种形态都遮", () => {
		expect(redactSecrets(`'sk-QUOTED-2222222222222222222222222222222222'`)).not.toContain("QUOTED");
		expect(redactSecrets(`"password": "Hunter2"`)).not.toContain("Hunter2");
	});

	it("部分遮蔽形态 sk-****MASKED：可见尾段一并遮掉（尾字符本身即泄露）", () => {
		const out = redactSecrets("masked=sk-****MASKED");
		expect(out).not.toContain("MASKED");
		expect(out).toBe(`masked=sk-${REDACTED_MASK}`);
	});

	it("base64 编码的凭据：解码后命中形态判据则整串遮蔽", () => {
		const encoded = Buffer.from(SK, "utf8").toString("base64");
		const out = redactSecrets(`payload=${encoded}`);
		expect(out).not.toContain(encoded);
		expect(out).toContain(REDACTED_MASK);
	});

	it("Bearer 头形态", () => {
		const out = redactSecrets("Authorization: Bearer abcdefghijklmnop1234");
		expect(out).not.toContain("abcdefghijklmnop1234");
		expect(out).toContain(`Bearer ${REDACTED_MASK}`);
	});
});

describe("redactSecrets：不误遮与幂等", () => {
	it("git sha / 普通文本 / 数值配置值保持原样", () => {
		const text = "commit 3f9a1c2b7d4e5f60718293a4b5c6d7e8f9012345 in packages/subagent-core/src/a.ts, maxTokens: 12000";
		expect(redactSecrets(text)).toBe(text);
	});

	it("幂等：对已脱敏文本再跑一遍结果不变", () => {
		const once = redactSecrets(`key=${SK} password=Hunter2 ${PEM}`);
		expect(redactSecrets(once)).toBe(once);
	});

	it("空文本恒等", () => {
		expect(redactSecrets("")).toBe("");
	});
});

describe("redactForEcho：结构化回显投影", () => {
	it("递归遮蔽字符串值，键名敏感的整值遮蔽，数值保持不变", () => {
		const echoed = redactForEcho({
			echo: SK,
			big: "X".repeat(200),
			password: "Hunter2",
			maxTokens: 12000,
			nested: [{ apiKey: "plain-but-sensitive" }, "token=" + SK],
		});
		expect(JSON.stringify(echoed)).not.toContain(SK);
		expect(JSON.stringify(echoed)).not.toContain("Hunter2");
		expect(JSON.stringify(echoed)).not.toContain("plain-but-sensitive");
		expect(JSON.stringify(echoed)).toContain("12000");
	});

	it("循环引用不抛错（回显投影不得因脚本结果自引用而崩）", () => {
		const node: Record<string, unknown> = { name: "root" };
		node.self = node;
		const echoed = redactForEcho(node);
		expect(JSON.stringify(echoed)).toContain("root");
	});

	it("非普通对象（Date 等）保持原形态，不被降级成字符串", () => {
		const date = new Date(0);
		expect(redactForEcho({ at: date })).toEqual({ at: date });
	});
});

describe("redactRunViewEcho：statusView / 浮层回显投影", () => {
	const view = {
		spec: {
			runId: "wf2-1700000000000-000000000000",
			mainSessionId: "0f0e0d0c-0b0a-0908-0706-050403020100",
			workflowName: "demo",
			displayScriptPath: "/tmp/demo.js",
			scriptSource: `const K = "${SK}";`,
			args: { apiKey: SK, region: "cn" },
		},
		lifecycle: "terminal",
		outcome: "done",
		phaseOccurrences: [],
		steps: new Map([
			[0, { stepIndex: 0, attempt: 1, name: "s0", inputHash: "h", reuse: false, startedAt: 1, status: "done", result: { ok: true, value: { echo: SK }, rawText: `raw ${SK}`, durationMs: 1 } }],
		]),
		logs: [{ seq: 2, ts: 2, level: "log", message: `pw password=Hunter2 ${SK}` }],
		logsTruncated: false,
		usageTotal: { input: 0, output: 0, totalTokens: 0 },
		settlement: { outcome: "done", settledAt: 3, result: { echo: SK } },
		seq: 3,
		lastEventTs: 3,
	} as unknown as Parameters<typeof redactRunViewEcho>[0];

	it("scriptSource / args / logs / 步骤结果 / 终局结果全部脱敏，结构字段原样保留", () => {
		const echoed = redactRunViewEcho(view);
		const flat = JSON.stringify(echoed, (_k, v: unknown) => (v instanceof Map ? [...v.entries()] : v));
		expect(flat).not.toContain(SK);
		expect(flat).not.toContain("Hunter2");
		expect(echoed.spec.runId).toBe(view.spec.runId);
		expect(echoed.spec.args.region).toBe("cn");
		expect(echoed.settlement?.settledAt).toBe(3);
		expect(echoed.steps.size).toBe(1);
	});
});
