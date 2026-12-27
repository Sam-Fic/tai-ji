// tool-non-json-response.test.ts — 行为微变①（D8）：非 JSON 回包 → throw + 留痕
//
// [HISTORICAL] 改前行为（D8 前）：executeTool 对回包 try JSON.parse、catch 后
// parsed=undefined，非 JSON 字符串静默当成功文本返回（content[0].text = raw、无
// isError）——runtime 协议漂移对 agent 不可辨。D8
//（docs/architecture/ext-simplify-17-shared-extraction.md §3.3，有意微变）统一为
// 对齐 plugin-bridge 形态：logger.error 留痕（callMarkerRpc 原语经注入的 log 承担）
// + 错误路径 throw（W4 范式：execute throw → pi agent-loop catch 置 isError:true——
// pi-agent-core dist/agent-loop.js executePreparedToolCall，1.0.0 实读 catch :581-588；
// 1.0.0 起正常 return 的 isError 也被尊重（同文件 :579，0.84.4 才硬编码 false），本包
// 失败恒走 throw、两版语义等价（语义登记 PS-56）。

import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
// logger mock helper 必须先于 extension-harness（其 import 链触发被 mock 模块加载）
import { createLoggerModuleMock, getLoggerMock } from "./helpers/logger-mock.ts";
import { createToolHarness, expectToolRejects, runToolForText } from "./helpers/extension-harness.ts";

vi.mock("@zhushanwen/pi-ext-kit/logger", () => createLoggerModuleMock());

const loggerMock = getLoggerMock();

describe("D8 行为微变①：非 JSON 回包 → throw + 留痕", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("非 JSON 回包 → throw 提示文本（不再静默当成功文本返回；pi 侧置 isError:true）", async () => {
		await expectToolRejects(
			createToolHarness(vi.fn().mockResolvedValue("plain text response")),
			"send_to_session",
			{ sessionId: "s1", prompt: "hi" },
			/non-JSON/,
			"call-1",
		);
		// 改前对照：text 曾是 raw 本身（'plain text response'）静默当成功
	});

	it("留痕：logger.error 收到 non-JSON 消息 + responseHead（原语经注入 log 承担）", async () => {
		await expectToolRejects(
			createToolHarness(vi.fn().mockResolvedValue("plain text response")),
			"list_sessions",
			{},
			/non-JSON/,
			"call-2",
		);
		expect(loggerMock.error).toHaveBeenCalled();
		const [msg, detail] = loggerMock.error.mock.calls.at(-1)!;
		expect(msg).toContain("[session-manager]");
		expect(msg).toContain("non-JSON");
		expect(detail).toMatchObject({ responseHead: "plain text response" });
	});

	it("对照：合法 JSON 回包仍走成功路径（raw 透传、无 isError 字段、无留痕）", async () => {
		const result = await runToolForText(
			createToolHarness(vi.fn().mockResolvedValue('{"queued":true}')),
			"send_to_session",
			{ sessionId: "s1", prompt: "hi" },
			"call-3",
		);
		expect(Object.hasOwn(result, "isError")).toBe(false);
		expect(result.content[0].text).toBe('{"queued":true}');
		expect(loggerMock.error).not.toHaveBeenCalled();
	});
});
