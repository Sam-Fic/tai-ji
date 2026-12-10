/**
 * 高置信密钥遮蔽纯函数测试（表驱动；g3-card-09-P1 修复回归锚）。
 *
 * 验收基准：遮蔽后文本不含完整密钥形态（原文任何命中都不得整体出现），
 * 含遮蔽形（首尾各 4 字符 + ***）；非密钥文本零改动（低置信误遮蔽 = 篡改语义）。
 */
import { describe, expect, it } from "vitest";

import { maskSecrets } from "../secret-mask";

describe("maskSecrets — 高置信密钥词形（表驱动）", () => {
	it.each([
		[
			"openai sk- 形态",
			"use this key sk-abc123XYZdef-456ghi to call the api",
			"sk-a***6ghi",
		],
		[
			"github ghp_ 形态",
			"ghp_0123456789abcdefghijklmnopqrstuvwxyzAB",
			"ghp_***yzAB",
		],
		[
			"github fine-grained github_pat_ 形态",
			"github_pat_11AAAAA0bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			"gith***bbbb",
		],
		[
			"aws AKIA 形态",
			"AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE and the secret",
			"AKIA***MPLE",
		],
		[
			"slack xox 形态",
			// 拼接构造：整串字面量形似真实 Slack token，会触发 GitHub push protection 拦截推送
			["xoxb", "123456789012", "abcdefghijklmn"].join("-"),
			"xoxb***klmn",
		],
		[
			"PEM 私钥块（含 END）",
			"paste:\n-----BEGIN RSA PRIVATE KEY-----\nMIICdWIBADANBgkqhkiG9w0BAQEFAASC\n-----END RSA PRIVATE KEY-----\ndone",
			"----***----",
		],
		[
			"PEM 私钥块 END 缺失（粘贴截断，吞到串尾）",
			"-----BEGIN PRIVATE KEY-----MIICdWIBADANBgkqhkiG9w0BAQEFAASC",
			"----***AASC",
		],
		[
			"单行化 PEM（换行已变空格仍整块命中）",
			"-----BEGIN PRIVATE KEY----- MIICdWIBADANBgkq ----END PRIVATE KEY-----",
			"----***----",
		],
		[
			"同串多密钥逐个遮蔽",
			"sk-aaaaaaaaaaaaaaaaaaaa then xoxp-aaaaaaaaaaaaaaaaaaaa",
			"sk-a***aaaa then xoxp***aaaa",
		],
	])("%s → 含遮蔽形、不含完整原文", (_name, input, masked) => {
		const out = maskSecrets(input);
		expect(out).toContain(masked);
		expect(out).not.toContain(input);
	});

	it("原文中任何密钥命中都不得整体出现（验收基准：无原文有遮蔽形）", () => {
		const secret = "sk-prod-abcdef0123456789abcdef";
		const out = maskSecrets(`deploy with ${secret} tonight`);
		expect(out).not.toContain(secret);
		expect(out).toBe("deploy with sk-p***cdef tonight");
	});
});

describe("maskSecrets — 低置信形态零误伤（遮蔽是止损不是内容审查）", () => {
	it.each([
		["sk- 前缀过短（<10 尾段）", "short key sk-abc123 kept", "short key sk-abc123 kept"],
		["AKIA 长度不足 16", "AKIA12345 kept", "AKIA12345 kept"],
		["AKIA 小写不命中", "akiaIOSFODNN7EXAMPLE kept", "akiaIOSFODNN7EXAMPLE kept"],
		["xox 缺家族字母", "xoxz-123456789012 kept", "xoxz-123456789012 kept"],
		["普通文本", "fix the login bug in module A", "fix the login bug in module A"],
		["sk- 出现在普通词形中（no- 前缀不满足 sk-）", "task sk- repair", "task sk- repair"],
	])("%s → 原样返回", (_name, input, expected) => {
		expect(maskSecrets(input)).toBe(expected);
	});
});
