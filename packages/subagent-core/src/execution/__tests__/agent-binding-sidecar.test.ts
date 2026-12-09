// src/execution/__tests__/agent-binding-sidecar.test.ts
//
// [unified-delivery-semantics v13.1 波 7 前置] spawn 链角色标记 sidecar 写点单测
//（mock 型：真实临时目录 + 真实 fs，无进程/无网络）。守则逐条断言：
//   - JSONL 不存在绝不建 sidecar（[规则 #6]，延迟写入窗口）→ false（调用方重试）；
//   - 落盘内容与 runtime readAgentBinding 契约一致（spawnSource/parentAgentSessionId/version）；
//   - 幂等：一致重复调用零重写、settled=true；异内容不覆盖；
//   - zcode 形态（无 sessionFile）/ 父 id 缺失 → false；
//   - sessionIdOfPiSessionFile：pi 命名 `<ts>_<sessionId>.jsonl` 解析 + 非匹配形态 undefined。
//
// fixture 一律 mkdtempSync 自建自删（tmpdir），不触碰真实数据目录。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  parentAgentSessionIdOf,
  sessionIdOfPiSessionFile,
  writeSubagentRoleBinding,
} from "../persistence/agent-binding-sidecar.ts";
import type { RecordExecutionState } from "../domain/record-model.ts";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-binding-sidecar-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

function makeRecord(over: Partial<RecordExecutionState> = {}): RecordExecutionState {
  return {
    id: "sa-test",
    agent: "general-purpose",
    model: undefined,
    thinkingLevel: undefined,
    task: "t",
    slug: "s",
    startedAt: 1,
    rootSessionId: "root-1",
    parentRecordId: undefined,
    depth: 0,
    status: "running",
    turns: [],
    turnCount: 0,
    totalTokens: 0,
    lastError: undefined,
    round: 0,
    endedAt: undefined,
    result: undefined,
    error: undefined,
    agentResult: undefined,
    controller: undefined,
    ...over,
  } as RecordExecutionState;
}

describe("writeSubagentRoleBinding（spawn 链角色标记写点）", () => {
  it("JSONL 不存在绝不建 sidecar（[规则 #6]）→ false", () => {
    const sessionFile = path.join(dir, "sa-child.jsonl");
    const record = makeRecord({ sessionFile });
    expect(writeSubagentRoleBinding(record, "root-1")).toBe(false);
    expect(fs.existsSync(`${sessionFile}.agent.json`)).toBe(false);
  });

  it("落盘内容与 runtime readAgentBinding 契约一致 + 返回 true", () => {
    const sessionFile = path.join(dir, "2026-12-09T10-00-00-000Z_sa-child.jsonl");
    fs.writeFileSync(sessionFile, "");
    const record = makeRecord({ sessionFile });
    expect(writeSubagentRoleBinding(record, "root-1")).toBe(true);
    const raw = JSON.parse(fs.readFileSync(`${sessionFile}.agent.json`, "utf8"));
    expect(raw).toEqual({ spawnSource: "agent", parentAgentSessionId: "root-1", version: 1 });
  });

  it("幂等：同内容重复调用 settled=true 零改写（mtime 不变）", () => {
    const sessionFile = path.join(dir, "x_sa-child.jsonl");
    fs.writeFileSync(sessionFile, "");
    const record = makeRecord({ sessionFile });
    expect(writeSubagentRoleBinding(record, "root-1")).toBe(true);
    const before = fs.statSync(`${sessionFile}.agent.json`).mtimeMs;
    expect(writeSubagentRoleBinding(record, "root-1")).toBe(true);
    expect(fs.statSync(`${sessionFile}.agent.json`).mtimeMs).toBe(before);
  });

  it("异内容不覆盖（另一写者已介入，越权覆盖禁止）且 settled=true", () => {
    const sessionFile = path.join(dir, "x_sa-child.jsonl");
    fs.writeFileSync(sessionFile, "");
    fs.writeFileSync(`${sessionFile}.agent.json`, JSON.stringify({ spawnSource: "user", version: 1 }));
    const record = makeRecord({ sessionFile });
    expect(writeSubagentRoleBinding(record, "root-1")).toBe(true);
    expect(JSON.parse(fs.readFileSync(`${sessionFile}.agent.json`, "utf8"))).toEqual({
      spawnSource: "user",
      version: 1,
    });
  });

  it("zcode 形态（sessionFile 缺失）与父 id 缺失 → false 零写入", () => {
    const record = makeRecord({ engineHandle: { sessionRef: { sessionId: "z", dbPath: "/d" }, poolKey: "shared" } });
    expect(writeSubagentRoleBinding(record, "root-1")).toBe(false);
    expect(writeSubagentRoleBinding(makeRecord({ sessionFile: path.join(dir, "y.jsonl") }), undefined)).toBe(false);
    expect(fs.readdirSync(dir)).toHaveLength(0);
  });
});

describe("parentAgentSessionIdOf（父会话供源）", () => {
  it("顶层（无父 record）→ rootSessionId", () => {
    const record = makeRecord({});
    expect(parentAgentSessionIdOf(record, () => undefined)).toBe("root-1");
  });

  it("嵌套（父 record 已回填 pi sessionFile）→ 父 record 的 session id", () => {
    const record = makeRecord({ parentRecordId: "sa-parent", rootSessionId: "root-1" });
    expect(
      parentAgentSessionIdOf(record, (id) =>
        id === "sa-parent" ? "/d/2026-12-09T10-00-00-000Z_parent-sid.jsonl" : undefined,
      ),
    ).toBe("parent-sid");
  });

  it("嵌套但父 sessionFile 未回填 → 回落 rootSessionId（后续 transition 重试面）", () => {
    const record = makeRecord({ parentRecordId: "sa-parent", rootSessionId: "root-1" });
    expect(parentAgentSessionIdOf(record, () => undefined)).toBe("root-1");
  });
});

describe("sessionIdOfPiSessionFile（pi 会话文件名解析）", () => {
  it("标准命名 `<ts>_<sessionId>.jsonl` → sessionId", () => {
    expect(sessionIdOfPiSessionFile("/d/2026-12-09T10-00-00-000Z_abc-123.jsonl")).toBe("abc-123");
  });

  it("非匹配形态 → undefined（诚实未知）", () => {
    expect(sessionIdOfPiSessionFile("/d/no-suffix")).toBeUndefined();
    expect(sessionIdOfPiSessionFile("/d/nounderscore.jsonl")).toBeUndefined();
    expect(sessionIdOfPiSessionFile("/d/_tail.jsonl")).toBeUndefined();
  });
});
