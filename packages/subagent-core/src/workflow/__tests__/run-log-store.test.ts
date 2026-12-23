// run-log-store.test.ts — workflow run log 存储层（真文件系统集成门控组）。
//
// 断言面 = 只读严格读（信封/seq/首帧/中段损坏/EOF 残余尾忽略且零写盘）、持锁修复截尾、
// 单行原子追加（序列化失败零写入）、RunLogWriter seq 游标与失败回退、常规文件前置
// （目录/FIFO 不挂死）、0600/0700 权限、paths 公式。

import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  INTEGRATION_TESTS_ENABLED,
  INTEGRATION_TESTS_SKIP_REASON,
} from "../../../../../test-guard/integration-gate.ts";
import { sessionArtifactsDir } from "../../execution/assembly/session-artifacts-dir.ts";
import type { WorkflowRunEvent } from "../domain/events.ts";
import type { ExecutionOwner, ModelSelection, WorkflowRunSpec } from "../domain/types.ts";
import {
  appendRunLogEvent,
  readRunLogEvents,
  readRunLogEventsWithBytes,
  repairRunLogTail,
  RunLogStoreError,
  RunLogWriter,
  type PendingRunLogEvent,
} from "../persistence/run-log-store.ts";
import {
  decodeWorkflowModelArg,
  encodeWorkflowModelArg,
  workflowActionRepliesDir,
  workflowActionReplyPath,
  workflowRunLockPath,
  workflowRunLogPath,
  workflowRunsDir,
  workflowRunSpillDir,
} from "../persistence/paths.ts";

const SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";

const RUN_ID = "wf-0b6c0a9e-0f0e-4f4f-9a9a-0123456789ab";
const SESSION_ID = "0f0e0d0c-0b0a-0908-0706-050403020100";
const OWNER: ExecutionOwner = { pid: 4242, pidStartTimeSec: 1_700_000_000 };
const MODEL: ModelSelection = { provider: "provider-a", modelId: "model-a" };
const SPEC: WorkflowRunSpec = { scriptSource: "export default 1;", args: { goal: "g" }, workspace: "/ws" };
const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

let dir: string;
let logPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wf-run-log-"));
  logPath = workflowRunLogPath(SESSION_ID, RUN_ID, dir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

function captureError(fn: () => unknown): RunLogStoreError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(RunLogStoreError);
    return err as RunLogStoreError;
  }
  throw new Error("expected RunLogStoreError, but nothing was thrown");
}

function fullEventStream(): WorkflowRunEvent[] {
  return [
    { seq: 1, ts: 1001, type: "run.created", runId: RUN_ID, mainSessionId: SESSION_ID, owner: OWNER, spec: SPEC },
    {
      seq: 2,
      ts: 1002,
      type: "step.started",
      stepIndex: 0,
      kind: "agent",
      attempt: 1,
      name: "s0",
      phase: "p0",
      inputHash: "h0",
      model: MODEL,
    },
    {
      seq: 3,
      ts: 1003,
      type: "step.settled",
      stepIndex: 0,
      attempt: 1,
      outcome: "done",
      result: { ok: true, value: { a: 1 }, rawText: "ok" },
      spill: { ref: `wf-${RUN_ID}-1.json`, sha256: "ab".repeat(32) },
      subagentId: "sa-1",
      usage: { input: 10, output: 20 },
    },
    { seq: 4, ts: 1004, type: "model.overridden", model: { provider: "p2", modelId: "m2", thinkingLevel: "high" } },
    { seq: 5, ts: 1005, type: "run.interrupted", reason: "user_stop" },
    { seq: 6, ts: 1006, type: "run.resumed", owner: { pid: 5252 } },
    {
      seq: 7,
      ts: 1007,
      type: "run.settled",
      outcome: "completed",
      result: { done: true },
      resultSpill: { ref: `wf-${RUN_ID}-2.json`, sha256: "cd".repeat(32) },
    },
  ];
}

function linesOf(events: readonly WorkflowRunEvent[]): string {
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

function writeEvents(events: readonly WorkflowRunEvent[]): void {
  mkdirSync(dirname(logPath), { recursive: true });
  writeFileSync(logPath, linesOf(events), "utf8");
}

function createdEvents(): WorkflowRunEvent[] {
  return fullEventStream();
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`workflow run-log store（真文件系统）${SUFFIX}`, () => {
  describe("paths", () => {
    it("workflowRunsDir / workflowRunLogPath 公式", () => {
      expect(workflowRunsDir(SESSION_ID, dir)).toBe(join(dir, "ext-sessions", SESSION_ID, "workflow", "runs"));
      expect(workflowRunLogPath(SESSION_ID, RUN_ID, dir)).toBe(
        join(dir, "ext-sessions", SESSION_ID, "workflow", "runs", `${RUN_ID}.jsonl`),
      );
    });

    it("workflowRunLogPath 拒绝非法 runId（路径穿越 / 旧形态 / 空）", () => {
      for (const bad of ["../evil", "wf-../x", "wf2-1700000000000-000000000000", "", `${RUN_ID}/../x`]) {
        expect(() => workflowRunLogPath(SESSION_ID, bad, dir), bad).toThrow(/invalid workflow runId/);
      }
    });

    it("workflowRunsDir 拒绝非法 mainSessionId（同域校验防穿越）", () => {
      for (const bad of ["../evil", "a:b", "", "bad sid"]) {
        expect(() => workflowRunsDir(bad, dir), bad).toThrow(/invalid sessionId/);
      }
    });

    it("workflowRunLockPath = <runLogPath>.lock", () => {
      expect(workflowRunLockPath(logPath)).toBe(`${logPath}.lock`);
    });

    it("workflowRunSpillDir 直接复用 sessionArtifactsDir（无第二份公式）", () => {
      const expected = join(dir, "ext-sessions", SESSION_ID, "artifacts");
      expect(workflowRunSpillDir(SESSION_ID, dir)).toBe(expected);
      expect(workflowRunSpillDir(SESSION_ID, dir)).toBe(sessionArtifactsDir(SESSION_ID, dir));
    });
  });

  describe("readRunLogEvents（只读严格读）", () => {
    it("读回完整事件流（事件类型判等）", () => {
      const events = createdEvents();
      writeEvents(events);
      expect(readRunLogEvents(logPath)).toEqual(events);
    });

    it("空行被跳过（不产事件、不占 seq）", () => {
      writeEvents([createdEvents()[0] as WorkflowRunEvent]);
      const raw = readFileSync(logPath, "utf8");
      writeFileSync(logPath, `${raw}\n   \n${JSON.stringify(createdEvents()[1])}\n`, "utf8");
      expect(readRunLogEvents(logPath).map((event) => event.seq)).toEqual([1, 2]);
    });

    it("EOF 半行被忽略且零写盘（字节与目录均不变）", () => {
      writeEvents(createdEvents());
      const bytesBefore = readFileSync(logPath);
      appendFileSync(logPath, '{"seq":8,"ts":1008,"type":"run.set', "utf8");
      const bytesWithTail = readFileSync(logPath);
      const entriesBefore = readdirSync(dirname(logPath));

      const events = readRunLogEvents(logPath);
      expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(readFileSync(logPath).equals(bytesWithTail)).toBe(true);
      expect(readFileSync(logPath).equals(bytesBefore)).toBe(false);
      expect(readdirSync(dirname(logPath))).toEqual(entriesBefore);
    });

    it("完整 JSON 但缺尾换行同样按残余尾忽略（零写盘）", () => {
      writeEvents(createdEvents());
      const withoutNewline = readFileSync(logPath, "utf8").slice(0, -1);
      writeFileSync(logPath, withoutNewline, "utf8");
      const events = readRunLogEvents(logPath);
      expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(readFileSync(logPath, "utf8")).toBe(withoutNewline);
    });

    it("seq 断档 → seq_gap（含期望/实际 seq 与路径）", () => {
      const events = createdEvents();
      // seq 1, 1, 3 → 第二行就断档（expected 2, got 1）
      writeEvents([events[0] as WorkflowRunEvent, events[0] as WorkflowRunEvent, events[2] as WorkflowRunEvent]);
      const err = captureError(() => readRunLogEvents(logPath));
      expect(err.kind).toBe("seq_gap");
      expect(err.message).toContain("expected seq 2, got 1");
      expect(err.message).toContain(logPath);

      writeEvents([events[0] as WorkflowRunEvent, events[2] as WorkflowRunEvent, events[3] as WorkflowRunEvent]);
      const err2 = captureError(() => readRunLogEvents(logPath));
      expect(err2.kind).toBe("seq_gap");
      expect(err2.message).toContain("expected seq 2, got 3");
    });

    it("零终止行（0 字节 / 整文件即残余尾）→ missing（不报 first_frame_missing），且零写盘", () => {
      mkdirSync(dirname(logPath), { recursive: true });
      writeFileSync(logPath, "", "utf8");
      const empty = captureError(() => readRunLogEvents(logPath));
      expect(empty.kind).toBe("missing");
      expect(empty.message).toContain(logPath);
      expect(readFileSync(logPath, "utf8")).toBe("");

      const torn = '{"seq":1,"ts":1001,"type":"run.created","runId":"wf-0b6c';
      writeFileSync(logPath, torn, "utf8");
      const tornErr = captureError(() => readRunLogEventsWithBytes(logPath));
      expect(tornErr.kind).toBe("missing");
      expect(tornErr.message).toContain(logPath);
      expect(readFileSync(logPath, "utf8")).toBe(torn);
    });

    it("首帧缺失：首事件非 run.created → first_frame_missing；首帧 seq≠1 → seq_gap", () => {
      mkdirSync(dirname(logPath), { recursive: true });
      const events = createdEvents();
      writeEvents([{ ...(events[1] as WorkflowRunEvent), seq: 1 } as WorkflowRunEvent]);
      expect(captureError(() => readRunLogEvents(logPath)).kind).toBe("first_frame_missing");

      writeEvents([{ ...(events[0] as WorkflowRunEvent), seq: 2 } as WorkflowRunEvent]);
      expect(captureError(() => readRunLogEvents(logPath)).kind).toBe("seq_gap");
    });

    it("中段 JSON 损坏 → mid_corruption，文件字节不变", () => {
      const events = createdEvents();
      const raw = `${JSON.stringify(events[0])}\n{not json\n${JSON.stringify(events[2])}\n`;
      mkdirSync(dirname(logPath), { recursive: true });
      writeFileSync(logPath, raw, "utf8");
      const err = captureError(() => readRunLogEvents(logPath));
      expect(err.kind).toBe("mid_corruption");
      expect(err.message).toContain("line 2");
      expect(readFileSync(logPath, "utf8")).toBe(raw);
    });

    it.each([
      ["带格式版本字段 v", { seq: 1, ts: 1, v: 1, type: "run.interrupted", reason: "user_stop" }],
      ["未知事件类型", { seq: 1, ts: 1, type: "run.logged", message: "m" }],
      ["缺 ts", { seq: 1, type: "run.interrupted", reason: "user_stop" }],
      ["seq 非正整数", { seq: 0, ts: 1, type: "run.interrupted", reason: "user_stop" }],
      ["run.created 缺 spec", { seq: 1, ts: 1, type: "run.created", runId: RUN_ID, mainSessionId: SESSION_ID, owner: OWNER }],
      ["step.started 缺 model", { seq: 1, ts: 1, type: "step.started", stepIndex: 0, kind: "agent", attempt: 1, name: "s", inputHash: "h" }],
      ["step.settled outcome 非法", { seq: 1, ts: 1, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "cancelled" }],
      ["run.interrupted reason 非法", { seq: 1, ts: 1, type: "run.interrupted", reason: "bogus" }],
      ["run.settled outcome 非终态", { seq: 1, ts: 1, type: "run.settled", outcome: "running" }],
      ["step.settled spill 形状非法", { seq: 1, ts: 1, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done", spill: { ref: 1 } }],
      ["step.bound 缺 subagentId", { seq: 1, ts: 1, type: "step.bound", stepIndex: 0, attempt: 1 }],
      ["step.bound attempt 非正整数", { seq: 1, ts: 1, type: "step.bound", stepIndex: 0, attempt: 0, subagentId: "sa" }],
    ])("invalid_envelope：%s", (_label, payload) => {
      mkdirSync(dirname(logPath), { recursive: true });
      writeFileSync(logPath, `${JSON.stringify(payload)}\n`, "utf8");
      const err = captureError(() => readRunLogEvents(logPath));
      expect(err.kind).toBe("invalid_envelope");
      expect(err.message).toContain("line 1");
      expect(err.message).toContain(logPath);
    });

    it("step.bound 信封合法读写判等（run.created + step.started + step.bound）", () => {
      const startedEvent: WorkflowRunEvent = {
        seq: 2,
        ts: 1002,
        type: "step.started",
        stepIndex: 0,
        kind: "agent",
        attempt: 1,
        name: "s0",
        inputHash: "h0",
        model: MODEL,
      };
      const events: WorkflowRunEvent[] = [
        createdEvents()[0] as WorkflowRunEvent,
        startedEvent,
        { seq: 3, ts: 1003, type: "step.bound", stepIndex: 0, attempt: 1, subagentId: "sa-bound-0" },
      ];
      writeEvents(events);
      expect(readRunLogEvents(logPath)).toEqual(events);
      expect(readRunLogEventsWithBytes(logPath).events).toEqual(events);
    });

    it("非对象行（数组/字符串）→ invalid_envelope", () => {
      mkdirSync(dirname(logPath), { recursive: true });
      for (const rawLine of ["[]", '"text"', "null", "42"]) {
        writeFileSync(logPath, `${rawLine}\n`, "utf8");
        expect(captureError(() => readRunLogEvents(logPath)).kind, rawLine).toBe("invalid_envelope");
      }
    });
  });

  describe("常规文件前置（不挂死）", () => {
    it("文件缺失 → missing（含路径与 Recovery）", () => {
      const err = captureError(() => readRunLogEvents(logPath));
      expect(err.kind).toBe("missing");
      expect(err.message).toContain(logPath);
      expect(existsSync(logPath)).toBe(false);
    });

    it("路径是目录 → not_regular_file（directory）", () => {
      mkdirSync(logPath, { recursive: true });
      const err = captureError(() => readRunLogEvents(logPath));
      expect(err.kind).toBe("not_regular_file");
      expect(err.message).toContain("directory");
      expect(err.message).toContain(logPath);
    });

    it("路径是 FIFO → not_regular_file（FIFO），不永久阻塞", () => {
      mkdirSync(dirname(logPath), { recursive: true });
      execFileSync("mkfifo", [logPath]);
      const err = captureError(() => readRunLogEvents(logPath));
      expect(err.kind).toBe("not_regular_file");
      expect(err.message).toContain("FIFO");
      expect(() => repairRunLogTail(logPath)).toThrow(RunLogStoreError);
    });
  });

  describe("repairRunLogTail（持锁截尾）", () => {
    it("无残余 → droppedBytes 0，文件不变", () => {
      writeEvents(createdEvents());
      const before = readFileSync(logPath);
      expect(repairRunLogTail(logPath)).toEqual({ droppedBytes: 0 });
      expect(readFileSync(logPath).equals(before)).toBe(true);
    });

    it("EOF 半行 → 截掉并返回字节数，前缀完整读回", () => {
      const events = createdEvents();
      writeEvents(events);
      const prefix = readFileSync(logPath);
      const tail = '{"seq":8,"ts":1008,"type":"run.set';
      appendFileSync(logPath, tail, "utf8");
      expect(repairRunLogTail(logPath)).toEqual({ droppedBytes: Buffer.byteLength(tail, "utf8") });
      expect(readFileSync(logPath).equals(prefix)).toBe(true);
      expect(readRunLogEvents(logPath)).toEqual(events);
    });

    it("多字节残余尾按字节计数截除", () => {
      writeEvents(createdEvents());
      const prefix = readFileSync(logPath);
      const tail = '{"seq":8,"note":"中文半行';
      appendFileSync(logPath, tail, "utf8");
      const result = repairRunLogTail(logPath);
      expect(result.droppedBytes).toBe(Buffer.byteLength(tail, "utf8"));
      expect(readFileSync(logPath).equals(prefix)).toBe(true);
    });

    it("中段损坏仍硬拒（不截不改）", () => {
      const raw = `${JSON.stringify(createdEvents()[0])}\n{broken\n${JSON.stringify(createdEvents()[2])}\n{"seq":4`;
      mkdirSync(dirname(logPath), { recursive: true });
      writeFileSync(logPath, raw, "utf8");
      const err = captureError(() => repairRunLogTail(logPath));
      expect(err.kind).toBe("mid_corruption");
      expect(readFileSync(logPath, "utf8")).toBe(raw);
    });

    it("0 字节文件（零完整事件行）→ 删除残缺文件，文件不再存在、按 missing 读", () => {
      mkdirSync(dirname(logPath), { recursive: true });
      writeFileSync(logPath, "", "utf8");
      expect(repairRunLogTail(logPath)).toEqual({ droppedBytes: 0 });
      expect(existsSync(logPath)).toBe(false);
      expect(captureError(() => readRunLogEvents(logPath)).kind).toBe("missing");
    });

    it("仅半行 run.created 撕裂文件（首帧未落地）→ 整文件即残余尾，删除并报字节数；runId 可重建", () => {
      const torn = '{"seq":1,"ts":1001,"type":"run.created","runId":"wf-0b6c0a9e-0f0e-4f4f-9a9a-0123456789ab"';
      mkdirSync(dirname(logPath), { recursive: true });
      writeFileSync(logPath, torn, "utf8");
      expect(repairRunLogTail(logPath)).toEqual({ droppedBytes: Buffer.byteLength(torn, "utf8") });
      expect(existsSync(logPath)).toBe(false);
      expect(captureError(() => readRunLogEvents(logPath)).kind).toBe("missing");

      const events = createdEvents();
      appendRunLogEvent(logPath, events[0] as WorkflowRunEvent);
      expect(readRunLogEvents(logPath)).toEqual([events[0]]);
    });

    it("前缀 seq 断档 → seq_gap 硬拒（不截）", () => {
      const events = createdEvents();
      const raw = `${JSON.stringify(events[0])}\n${JSON.stringify(events[2])}\n{"seq":4`;
      mkdirSync(dirname(logPath), { recursive: true });
      writeFileSync(logPath, raw, "utf8");
      const err = captureError(() => repairRunLogTail(logPath));
      expect(err.kind).toBe("seq_gap");
      expect(readFileSync(logPath, "utf8")).toBe(raw);
    });
  });

  describe("appendRunLogEvent", () => {
    it("单行原子追加（带尾换行）并可读回", () => {
      const events = createdEvents();
      for (const event of events) appendRunLogEvent(logPath, event);
      const raw = readFileSync(logPath, "utf8");
      expect(raw.endsWith("\n")).toBe(true);
      expect(raw.split("\n").filter((line) => line !== "")).toHaveLength(events.length);
      expect(readRunLogEvents(logPath)).toEqual(events);
    });

    it("新建父目录 0700、新建文件 0600", () => {
      appendRunLogEvent(logPath, createdEvents()[0] as WorkflowRunEvent);
      expect(statSync(dirname(logPath)).mode & 0o777).toBe(0o700);
      expect(statSync(logPath).mode & 0o777).toBe(0o600);
    });

    it("序列化失败（BigInt / 循环引用）→ not_serializable 且零写入", () => {
      const bigintEvent = {
        seq: 1,
        ts: 1,
        type: "run.settled",
        outcome: "completed",
        result: { big: 1n },
      } as unknown as WorkflowRunEvent;
      const err = captureError(() => appendRunLogEvent(logPath, bigintEvent));
      expect(err.kind).toBe("not_serializable");
      expect(err.message).toContain(logPath);
      expect(existsSync(logPath)).toBe(false);
      expect(existsSync(dirname(logPath))).toBe(false);

      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const circularEvent = { seq: 1, ts: 1, type: "run.settled", outcome: "completed", result: circular } as unknown as WorkflowRunEvent;
      expect(captureError(() => appendRunLogEvent(logPath, circularEvent)).kind).toBe("not_serializable");
      expect(existsSync(logPath)).toBe(false);
    });

    it("序列化失败不触碰既有文件", () => {
      writeEvents(createdEvents());
      const before = readFileSync(logPath);
      const badEvent = { seq: 8, ts: 1, type: "run.settled", outcome: "completed", result: { big: 1n } } as unknown as WorkflowRunEvent;
      expect(captureError(() => appendRunLogEvent(logPath, badEvent)).kind).toBe("not_serializable");
      expect(readFileSync(logPath).equals(before)).toBe(true);
    });
  });

  describe("RunLogWriter", () => {
    function pendingCreated(): PendingRunLogEvent {
      return {
        type: "run.created",
        runId: RUN_ID,
        mainSessionId: SESSION_ID,
        owner: OWNER,
        spec: SPEC,
      };
    }

    it("seq 从 nextSeq 起始严格 +1，返回完整信封并落盘一致", () => {
      const writer = new RunLogWriter(logPath, 1);
      expect(writer.pendingSeq).toBe(1);
      const first = writer.append(pendingCreated());
      expect(first.seq).toBe(1);
      expect(writer.pendingSeq).toBe(2);
      const second = writer.append({
        type: "step.started",
        stepIndex: 0,
        kind: "effect",
        attempt: 1,
        name: "e0",
        inputHash: "h0",
        model: MODEL,
      });
      expect(second.seq).toBe(2);
      expect(writer.pendingSeq).toBe(3);
      expect(typeof first.ts).toBe("number");
      expect(readRunLogEvents(logPath)).toEqual([first, second]);
      writer.close();
    });

    it("构造从既有末 seq + 1 续写（未开始的新 writer 不重号）", () => {
      writeEvents(createdEvents());
      const writer = new RunLogWriter(logPath, 8);
      const next = writer.append({ type: "model.overridden", model: { provider: "p3", modelId: "m3" } });
      expect(next.seq).toBe(8);
      expect(readRunLogEvents(logPath).map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      writer.close();
    });

    it("序列化失败回退 seq（不消费、不落盘、无断档）", () => {
      const writer = new RunLogWriter(logPath, 1);
      writer.append(pendingCreated());
      const bad = {
        type: "run.settled",
        outcome: "completed",
        result: { big: 1n },
      } as unknown as PendingRunLogEvent;
      const err = captureError(() => writer.append(bad));
      expect(err.kind).toBe("not_serializable");
      expect(writer.pendingSeq).toBe(2);
      const next = writer.append({ type: "run.settled", outcome: "completed", result: { ok: true } });
      expect(next.seq).toBe(2);
      expect(readRunLogEvents(logPath).map((event) => event.seq)).toEqual([1, 2]);
      writer.close();
    });

    it.skipIf(IS_ROOT)("写盘失败回退 seq（EACCES），恢复后同一 seq 续写无断档", () => {
      const writer = new RunLogWriter(logPath, 1);
      writer.append(pendingCreated());
      chmodSync(logPath, 0o444);
      let thrown: unknown;
      try {
        writer.append({ type: "model.overridden", model: MODEL });
      } catch (err) {
        thrown = err;
      } finally {
        chmodSync(logPath, 0o600);
      }
      expect(thrown).toBeInstanceOf(RunLogStoreError);
      expect((thrown as RunLogStoreError).kind).toBe("io_unusable");
      expect(writer.pendingSeq).toBe(2);
      expect(readRunLogEvents(logPath).map((event) => event.seq)).toEqual([1]);
      const next = writer.append({ type: "model.overridden", model: MODEL });
      expect(next.seq).toBe(2);
      expect(readRunLogEvents(logPath).map((event) => event.seq)).toEqual([1, 2]);
      writer.close();
    });

    it("close 幂等；关闭后 append 拒绝且零写盘", () => {
      writeEvents(createdEvents());
      const before = readFileSync(logPath);
      const writer = new RunLogWriter(logPath, 8);
      writer.close();
      expect(() => writer.close()).not.toThrow();
      expect(() => writer.append({ type: "model.overridden", model: MODEL })).toThrow(/closed/);
      expect(readFileSync(logPath).equals(before)).toBe(true);
    });

    it("非法 nextSeq（0 / 非整数）构造即拒绝", () => {
      expect(() => new RunLogWriter(logPath, 0)).toThrow(/positive integer/);
      expect(() => new RunLogWriter(logPath, 1.5)).toThrow(/positive integer/);
    });
  });
});

describe("persistence/paths 公式与编解码", () => {
  it("workflowRunsDir / workflowRunLogPath / workflowRunLockPath 落 session 树内", () => {
    const runsDir = workflowRunsDir(SESSION_ID, dir);
    expect(runsDir).toContain(join("ext-sessions", SESSION_ID, "workflow", "runs"));
    const logPath = workflowRunLogPath(SESSION_ID, RUN_ID, dir);
    expect(logPath).toBe(join(runsDir, `${RUN_ID}.jsonl`));
    expect(workflowRunLockPath(logPath)).toBe(`${logPath}.lock`);
    expect(workflowRunLogPath(SESSION_ID, RUN_ID).length).toBeGreaterThan(0);
  });

  it("workflowRunLogPath 拒绝非 wf-<uuid v4> 的 runId（路径穿越防线）", () => {
    for (const bad of ["../evil", "wf-not-uuid", "", "wf-0b6c0a9e-0f0e-4f4f-9a9a-0123456789ab/../x"]) {
      expect(() => workflowRunLogPath(SESSION_ID, bad, dir), `runId=${JSON.stringify(bad)}`).toThrow(/invalid workflow runId/);
    }
  });

  it("workflowActionRepliesDir / workflowActionReplyPath：回执目录在 workflow 域下，requestId 白名单校验", () => {
    expect(workflowActionRepliesDir(SESSION_ID, dir)).toBe(
      join(dir, "ext-sessions", SESSION_ID, "workflow", "action-replies"),
    );
    expect(workflowActionReplyPath(SESSION_ID, "req-12345678", dir)).toBe(
      join(workflowActionRepliesDir(SESSION_ID, dir), "req-12345678.json"),
    );
    expect(workflowActionReplyPath(SESSION_ID, "A1b2C3d4-E5f6", dir)).toContain("A1b2C3d4-E5f6.json");
    for (const bad of ["short", "has space value", "../x".repeat(4), "a/b/c/d/e"]) {
      expect(() => workflowActionReplyPath(SESSION_ID, bad, dir), `requestId=${JSON.stringify(bad)}`).toThrow(
        /invalid workflow action requestId/,
      );
    }
  });

  it("encodeWorkflowModelArg / decodeWorkflowModelArg 往返；thinkingLevel 可选保留", () => {
    const basic = encodeWorkflowModelArg({ provider: "prov", modelId: "m/1" });
    expect(decodeWorkflowModelArg(basic)).toEqual({ provider: "prov", modelId: "m/1" });
    const withLevel = encodeWorkflowModelArg({ provider: "prov", modelId: "m:high", thinkingLevel: "high" });
    expect(decodeWorkflowModelArg(withLevel)).toEqual({ provider: "prov", modelId: "m:high", thinkingLevel: "high" });
    expect(basic).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("encode 拒绝非法形状；decode 拒绝非法 token / JSON / 形状", () => {
    const invalidModels: unknown[] = [
      null,
      [],
      "string",
      { provider: "", modelId: "m" },
      { provider: "p", modelId: "  " },
      { provider: "p", modelId: "m", thinkingLevel: "has space" },
    ];
    for (const bad of invalidModels) {
      expect(() => encodeWorkflowModelArg(bad as never)).toThrow(/invalid|must be a JSON object/);
    }
    expect(() => decodeWorkflowModelArg("not base64url!")).toThrow(/not valid base64url/);
    const badJson = Buffer.from("{oops", "utf8").toString("base64url");
    expect(() => decodeWorkflowModelArg(badJson)).toThrow(/not valid JSON/);
    const badShape = Buffer.from(JSON.stringify({ provider: "", modelId: "m" }), "utf8").toString("base64url");
    expect(() => decodeWorkflowModelArg(badShape)).toThrow(/invalid model provider/);
    const badObj = Buffer.from(JSON.stringify([1, 2]), "utf8").toString("base64url");
    expect(() => decodeWorkflowModelArg(badObj)).toThrow(/must be a JSON object/);
  });
});
