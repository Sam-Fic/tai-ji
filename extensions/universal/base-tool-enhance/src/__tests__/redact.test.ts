// src/__tests__/redact.test.ts
//
// prune F09-1 修复锚：回显面脱敏（redactSecrets）的形态覆盖 + 误伤边界。
//
// 误伤与漏遮在本机制里不对称：漏遮 = 凭据进入模型上下文（远端 LLM / 会话记录 /
// 通知流），误遮 = 用户看不到真实输出（原文仍在 .log / registry.json，可自行查）。
// 因此这里两侧都要锁：每种凭据形态必须被遮；git sha / 普通标识符 / 路径必须原样。
import { describe, expect, it } from "vitest";

import { redactSecrets } from "../background/redact";

const MASK = "***REDACTED***";

describe("redactSecrets: 前缀型 token（保留前缀便于识别类型）", () => {
	it("sk- token", () => {
		const secret = "sk-ATTACKq9W3xY7zSECRET0123456789abcdef";
		const out = redactSecrets(`echo 'api_key=${secret}' && sleep 3`);
		expect(out).toBe(`echo 'api_key=sk-${MASK}' && sleep 3`);
		expect(out).not.toContain(secret);
	});

	it("sk-ant- token keeps the longer prefix (sk- rule must not swallow 'ant-')", () => {
		const secret = "sk-ant-api03-AbCdEf0123456789GhIjKl";
		const out = redactSecrets(`ANTHROPIC_API_KEY=${secret}`);
		expect(out).toBe(`ANTHROPIC_API_KEY=sk-ant-${MASK}`);
	});

	it("GitHub ghp_ / gho_ tokens", () => {
		expect(redactSecrets("ghp_AbCdEf0123456789GhIjKlMnOpQr")).toBe(`ghp_${MASK}`);
		expect(redactSecrets("gho_AbCdEf0123456789GhIjKlMnOpQr")).toBe(`gho_${MASK}`);
	});

	it("github_pat_ token", () => {
		expect(redactSecrets("github_pat_11ABCDEFG0123456789_abcdefghij")).toBe(`github_pat_${MASK}`);
	});

	it("Slack xoxb- token", () => {
		expect(redactSecrets("xoxb-1234567890-abcdefghijkl")).toBe(`xoxb-${MASK}`);
	});

	it("AWS AKIA access key id", () => {
		expect(redactSecrets("AKIAIOSFODNN7EXAMPLE")).toBe(`AKIA${MASK}`);
	});
});

describe("redactSecrets: Bearer / PEM / 长高熵串", () => {
	it("Bearer <token>", () => {
		expect(redactSecrets("curl -H 'Authorization: Bearer abcDEF123456ghiJKL'")).toBe(
			`curl -H 'Authorization: Bearer ${MASK}'`,
		);
	});

	it("PEM private key block masked as a whole (header/footer kept, body gone)", () => {
		const pem = [
			"-----BEGIN RSA PRIVATE KEY-----",
			"MIIEowIBAAKCAQEA1234567890abcdefghij",
			"kLmNoPqRsTuVwXyZ0123456789",
			"-----END RSA PRIVATE KEY-----",
		].join("\n");
		const out = redactSecrets(`cat <<'EOF' > key.pem\n${pem}\nEOF`);
		expect(out).toContain(`-----BEGIN RSA PRIVATE KEY-----${MASK}-----END RSA PRIVATE KEY-----`);
		expect(out).not.toContain("MIIEowIBAAKCAQEA1234567890abcdefghij");
	});

	it("unterminated PEM (truncated receipt window) masks through end of text", () => {
		const out = redactSecrets("echo \"plain: BEGIN PRIVATE KEY\\nMIInjectedSecretBody1234567890");
		expect(out).toBe("echo \"plain: BEGIN PRIVATE KEY\\nMIInjectedSecretBody1234567890");

		const out2 = redactSecrets("-----BEGIN PRIVATE KEY-----\nMIInjectedSecretBody1234567890");
		expect(out2).toBe(`-----BEGIN PRIVATE KEY-----${MASK}`);
	});

	it("long high-entropy run masked", () => {
		const token = "AbCdEf0123456789GhIjKlMnOpQrStUv";
		expect(redactSecrets(`token ${token} done`)).toBe(`token ${MASK} done`);
	});
});

describe("redactSecrets: 不误伤用户真实要看的内容", () => {
	it("40-char git sha (pure hex) untouched", () => {
		const sha = "f98a27ae05b1234567890abcdef0123456789abc";
		expect(sha).toHaveLength(40);
		expect(redactSecrets(`commit ${sha}`)).toBe(`commit ${sha}`);
	});

	it("64-char hex digest untouched", () => {
		const digest = "a".repeat(64);
		expect(redactSecrets(digest)).toBe(digest);
	});

	it("long lowercase identifiers and paths untouched", () => {
		const text = "pnpm --filter @zhushanwen/pi-base-tool-enhance run extensions:typecheck";
		expect(redactSecrets(text)).toBe(text);
		expect(redactSecrets("/Users/someone/Code/project/packages/renderer/src/components/Foo.vue")).toBe(
			"/Users/someone/Code/project/packages/renderer/src/components/Foo.vue",
		);
	});

	it("normal prose and numbers untouched", () => {
		const text = "Tests: 42 passed, 3 failed (exit 1) in 13.2s";
		expect(redactSecrets(text)).toBe(text);
		expect(redactSecrets("")).toBe("");
	});

	it("already masked text is stable (idempotent)", () => {
		const once = redactSecrets("sk-ATTACKq9W3xY7zSECRET0123456789abcdef");
		expect(redactSecrets(once)).toBe(once);
	});
});
