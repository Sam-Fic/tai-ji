import { describe, expect, it } from "vitest";

import {
	buildDegradationHintLine,
	buildDownshiftNotice,
	buildSwitchNotice,
	buildThresholdReminder,
} from "../reminder.js";
import { buildSameModelInstruction, buildTranscriptPointer, CHECKPOINT_PREAMBLE } from "../prompts.js";

describe("buildThresholdReminder（D3/D4：数据投递不强制）", () => {
	it("agent 通道：只带档位（配置常量），不含会过期的用量数字；三条件自查与可忽略出口保留", () => {
		const msg = buildThresholdReminder([200_000], 215_000, 1_000_000, 0);
		// 用量数字不进 agent 文案：nextTurn 延迟注入时它们已过期（2026-11-29 用户报）
		expect(msg).not.toContain("215K");
		expect(msg).not.toContain("21.5%");
		expect(msg).toContain("200K");
		expect(msg).toContain("compact_context");
		// 三条件压缩进一行序号列表，语义不减
		expect(msg).toContain("①当前任务的一个阶段已完成并验证");
		expect(msg).toContain("②后续工作不再依赖将被压缩的早期细节");
		expect(msg).toContain("③上下文已超阈值");
		expect(msg).toContain("忽略本提示继续工作");
		expect(msg.split("\n")).toHaveLength(2);
	});

	it("多档合并为一条消息", () => {
		const msg = buildThresholdReminder([200_000, 400_000], 430_000, 1_000_000, 0);
		expect(msg).toContain("200K（第 1 档）、400K（第 2 档）");
	});

	it("累计压缩 ≥2 次附降智提示（D13-12）", () => {
		const without = buildThresholdReminder([200_000], 215_000, 1_000_000, 1);
		const with_ = buildThresholdReminder([200_000], 215_000, 1_000_000, 2);
		expect(without).not.toContain("compacted multiple times");
		expect(with_).toContain("compacted multiple times");
		expect(with_.split("\n")).toHaveLength(3);
	});
});

describe("buildSwitchNotice（D5 跨界通知）", () => {
	it("不可用/可用两态文案含模型 ID，且不断言会过期的会话级状态", () => {
		const unavailableNotice = buildSwitchNotice("unavailable", "deepseek/deepseek-chat");
		expect(unavailableNotice).toContain("deepseek/deepseek-chat");
		expect(unavailableNotice).toContain("当前不可用");
		// 不再断言「本会话将使用 pi 原生压缩行为」——nextTurn 延迟注入期间可能已再切一次
		expect(unavailableNotice).not.toContain("本会话将使用");
		expect(buildSwitchNotice("available", "zai/glm")).toContain("当前可用");
	});
});

describe("buildDownshiftNotice（D5 窗口收缩）", () => {
	it("窗口变大或未触线返回 null", () => {
		expect(buildDownshiftNotice(100_000, 200_000, 1_000_000)).toBeNull();
		expect(buildDownshiftNotice(100_000, 1_000_000, 500_000)).toBeNull();
		expect(buildDownshiftNotice(null, 1_000_000, 200_000)).toBeNull();
	});

	it("切小窗且 tokens 超内建触发线 → 建议压缩（只带窗口常量，不带会漂移的用量）", () => {
		const notice = buildDownshiftNotice(190_000, 1_000_000, 200_000);
		expect(notice).not.toContain("190K");
		expect(notice).toContain("200K");
		expect(notice).toContain("建议尽快压缩");
	});
});

describe("prompts（D13-6/7/8/9 + D12）", () => {
	it("same-model 指令：首尾 TEXT ONLY 双保险 + 结构化模板 + 先验合并规则", () => {
		const instruction = buildSameModelInstruction();
		expect(instruction.startsWith("CRITICAL: Respond with TEXT ONLY")).toBe(true);
		expect(instruction.endsWith("REMINDER: Respond with TEXT ONLY. Do NOT call any tools. Output only the checkpoint text.")).toBe(true);
		expect(instruction).toContain("## Goal");
		expect(instruction).toContain("## Files and Code");
		expect(instruction).toContain("## Errors and Fixes");
		expect(instruction).toContain("do NOT copy it forward verbatim");
	});

	it("custom_instructions 追加 focus 段", () => {
		const instruction = buildSameModelInstruction("保留验证结果");
		expect(instruction).toContain('Additional focus from the calling agent');
		expect(instruction).toContain("保留验证结果");
	});

	it("transcript 指针含路径", () => {
		expect(buildTranscriptPointer("/tmp/s.jsonl")).toContain("/tmp/s.jsonl");
	});

	it("落回包裹语存在（D13-9）", () => {
		expect(CHECKPOINT_PREAMBLE).toContain("without acknowledging this checkpoint");
	});
});
