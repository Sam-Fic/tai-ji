// run-repository 集成测试（真文件系统：mkdtemp 自建自删；TAIJI_TEST_INTEGRATION=1 门控）。
//
// 覆盖：createRun 写 seq=1 不覆盖既有文件；冷事务 stage 校验先行（失败零写入零 seq）；
// 跨进程锁冲突 lock_held；EOF 残余尾持锁修复；只读查询不写盘；actor 路径不取跨进程锁；
// per-run 串行队列；hasLiveWriter 三态；publishEvent 事件序列。

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  INTEGRATION_TESTS_ENABLED,
  INTEGRATION_TESTS_SKIP_REASON,
} from "../../../../../test-guard/integration-gate.ts";
import { acquireLockSync } from "../../shared/file-lock.ts";
import { WorkflowOpError } from "../application/errors.ts";
import { IllegalTransitionError } from "../application/errors.ts";
import { RunInvariantError } from "../domain/apply.ts";
import type { ExecutionOwner, WorkflowRunSpec } from "../domain/types.ts";
import { RunLogWriter, readRunLogEvents } from "../persistence/run-log-store.ts";
import {
  RunRepository,
  type RunEventPublisherInput,
} from "../persistence/run-repository.ts";
import { workflowRunLogPath } from "../persistence/paths.ts";
import { RunActor } from "../engine/run-actor.ts";
import {
  FakeWorkflowPorts,
  HOST_DEFAULT,
  makeOwnerProbes,
  writeManualRun,
} from "./helpers/engine-harness.ts";

const RUN_ID = "wf-11111111-1111-4111-8111-111111111111";
const SESSION = "sess-repo";
const SPEC: WorkflowRunSpec = { scriptSource: "/* @pi-meta */", args: {}, workspace: "/ws" };
const OWNER: ExecutionOwner = { pid: process.pid, pidStartTimeSec: 1_700_000_000 };

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wf-repo-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

function captureThrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected function to throw");
}

async function captureRejected(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected promise to reject");
}

function makeRepo(dataDir: string, extra: { ownerProbes?: ReturnType<typeof makeOwnerProbes>; published?: RunEventPublisherInput[] } = {}): RunRepository {
  return new RunRepository({
    ports: new FakeWorkflowPorts("/ws"),
    dataDir,
    ...(extra.ownerProbes !== undefined ? { ownerProbes: extra.ownerProbes } : {}),
    ...(extra.published !== undefined ? { publishEvent: (input) => extra.published!.push(input) } : {}),
  });
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `RunRepository（真实 fs${INTEGRATION_TESTS_ENABLED ? "" : `；${INTEGRATION_TESTS_SKIP_REASON}`}）`,
  () => {
    it("createRun 写 seq=1 run.created 并发布事件；已存在文件拒绝覆盖（字节不变）", async () => {
      const dataDir = makeTempDir();
      const published: RunEventPublisherInput[] = [];
      const repo = makeRepo(dataDir, { published });
      const created = await repo.createRun({ mainSessionId: SESSION, runId: RUN_ID, owner: OWNER, spec: SPEC });
      expect(created.run.seq).toBe(1);
      expect(created.run.status).toBe("running");
      expect(created.events).toHaveLength(1);
      expect(created.events[0]?.type).toBe("run.created");
      expect(published).toHaveLength(1);
      expect(published[0]?.event.seq).toBe(1);
      const bytesBefore = readFileSync(created.runLogPath, "utf8");
      const err = await captureRejected(repo.createRun({ mainSessionId: SESSION, runId: RUN_ID, owner: OWNER, spec: SPEC }));
      expect(err).toBeInstanceOf(WorkflowOpError);
      expect((err as WorkflowOpError).code).toBe("invalid_params");
      expect(readFileSync(created.runLogPath, "utf8")).toBe(bytesBefore);
    });

    it("冷事务 stage 校验先行：RunInvariantError / IllegalTransitionError 零写入零 seq；commit 落盘并发布", async () => {
      const dataDir = makeTempDir();
      const published: RunEventPublisherInput[] = [];
      const repo = makeRepo(dataDir, { published });
      const created = await repo.createRun({ mainSessionId: SESSION, runId: RUN_ID, owner: OWNER, spec: SPEC });
      const bytesBefore = readFileSync(created.runLogPath, "utf8");

      const invariantErr = await captureRejected(
        repo.mutateRun({ mainSessionId: SESSION, runId: RUN_ID }, (ctx) => {
          ctx.stage({
            type: "step.started",
            stepIndex: 1,
            kind: "agent",
            attempt: 1,
            name: "bad-index",
            inputHash: "h",
            model: HOST_DEFAULT,
          });
          ctx.commit();
        }),
      );
      expect(invariantErr).toBeInstanceOf(RunInvariantError);
      expect(readFileSync(created.runLogPath, "utf8")).toBe(bytesBefore);

      const illegalErr = await captureRejected(
        repo.mutateRun({ mainSessionId: SESSION, runId: RUN_ID }, (ctx) => {
          ctx.stage({ type: "run.resumed", owner: OWNER });
          ctx.commit();
        }),
      );
      expect(illegalErr).toBeInstanceOf(IllegalTransitionError);
      expect(readFileSync(created.runLogPath, "utf8")).toBe(bytesBefore);
      const freshRunId = "wf-22222222-2222-4222-8222-222222222222";
      const fresh = await repo.createRun({ mainSessionId: SESSION, runId: freshRunId, owner: OWNER, spec: SPEC });
      const freshBytes = readFileSync(fresh.runLogPath, "utf8");
      const err2 = await captureRejected(
        repo.mutateRun({ mainSessionId: SESSION, runId: freshRunId }, (ctx) => {
          ctx.stage({ type: "model.overridden", model: HOST_DEFAULT });
          ctx.stage({
            type: "step.started",
            stepIndex: 5,
            kind: "agent",
            attempt: 1,
            name: "bad",
            inputHash: "h",
            model: HOST_DEFAULT,
          });
        }),
      );
      expect(err2).toBeInstanceOf(RunInvariantError);
      expect(readFileSync(fresh.runLogPath, "utf8")).toBe(freshBytes);

      const publishedBefore = published.length;
      const result = await repo.mutateRun({ mainSessionId: SESSION, runId: freshRunId }, (ctx) => {
        ctx.stage({ type: "model.overridden", model: { provider: "p", modelId: "m" } });
        ctx.commit();
      });
      expect(result.run.seq).toBe(2);
      expect(result.run.modelOverride).toEqual({ provider: "p", modelId: "m" });
      expect(published.length).toBe(publishedBefore + 1);
      expect(published.at(-1)?.event.seq).toBe(2);
      expect(readRunLogEvents(fresh.runLogPath)).toHaveLength(2);
    });

    it("同 runId 并发 mutateRun 串行执行（seq 无交错）+ 跨进程锁被占用时 lock_held 零写入", async () => {
      const dataDir = makeTempDir();
      const repo = makeRepo(dataDir);
      const created = await repo.createRun({ mainSessionId: SESSION, runId: RUN_ID, owner: OWNER, spec: SPEC });
      const first = repo.mutateRun({ mainSessionId: SESSION, runId: RUN_ID }, (ctx) => {
        ctx.stage({ type: "model.overridden", model: { provider: "a", modelId: "1" } });
        ctx.commit();
      });
      const second = repo.mutateRun({ mainSessionId: SESSION, runId: RUN_ID }, (ctx) => {
        ctx.stage({ type: "model.overridden", model: { provider: "b", modelId: "2" } });
        ctx.commit();
      });
      const results = await Promise.all([first, second]);
      expect(results.map((r) => r.run.seq)).toEqual([2, 3]);
      const events = readRunLogEvents(created.runLogPath);
      expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);

      const release = acquireLockSync(created.runLogPath);
      try {
        const err = await captureRejected(
          repo.mutateRun({ mainSessionId: SESSION, runId: RUN_ID }, (ctx) => {
            ctx.stage({ type: "model.overridden", model: { provider: "c", modelId: "3" } });
            ctx.commit();
          }),
        );
        expect(err).toBeInstanceOf(WorkflowOpError);
        expect((err as WorkflowOpError).code).toBe("lock_held");
        expect(readRunLogEvents(created.runLogPath)).toHaveLength(3);
      } finally {
        release();
      }
    });

    it("EOF 残余尾：冷事务持锁截尾后追加；只读 readRun 忽略残余尾且不写盘", async () => {
      const dataDir = makeTempDir();
      const repo = makeRepo(dataDir);
      const created = await repo.createRun({ mainSessionId: SESSION, runId: RUN_ID, owner: OWNER, spec: SPEC });
      const original = readFileSync(created.runLogPath, "utf8");
      const withTail = `${original}{"seq":2,"ts":1,"type":"model.over`;
      writeFileSync(created.runLogPath, withTail, "utf8");

      const read = repo.readRun(SESSION, RUN_ID);
      expect(read.run.seq).toBe(1);
      expect(readFileSync(created.runLogPath, "utf8")).toBe(withTail);

      const result = await repo.mutateRun({ mainSessionId: SESSION, runId: RUN_ID }, (ctx) => {
        ctx.stage({ type: "model.overridden", model: { provider: "p", modelId: "m" } });
        ctx.commit();
      });
      expect(result.run.seq).toBe(2);
      expect(readRunLogEvents(created.runLogPath).map((e) => e.seq)).toEqual([1, 2]);
    });

    it("actor 路径不取跨进程锁；actor 关闭/注销后 mutateActor 返回 undefined；listRunIds 只读", async () => {
      const dataDir = makeTempDir();
      const repo = makeRepo(dataDir);
      const created = await repo.createRun({ mainSessionId: SESSION, runId: RUN_ID, owner: OWNER, spec: SPEC });
      const actor = new RunActor({
        run: created.run,
        events: created.events,
        writer: new RunLogWriter(created.runLogPath, created.run.seq + 1),
        runLogPath: created.runLogPath,
        artifactsDir: created.artifactsDir,
      });
      repo.registerActor(actor);
      expect(repo.getActor(SESSION, RUN_ID)).toBe(actor);
      const release = acquireLockSync(created.runLogPath);
      try {
        const result = await repo.mutateActor(actor, (ctx) => {
          expect(ctx.viaActor).toBe(true);
          ctx.stage({ type: "model.overridden", model: { provider: "p", modelId: "m" } });
          ctx.commit();
        });
        expect(result?.run.seq).toBe(2);
        expect(actor.run.seq).toBe(2);
        expect(actor.events).toHaveLength(2);
      } finally {
        release();
      }
      expect(repo.listRunIds(SESSION)).toEqual([RUN_ID]);
      expect(repo.listRunIds("no-such-session")).toEqual([]);

      actor.close();
      expect(repo.getActor(SESSION, RUN_ID)).toBeUndefined();
      expect(await repo.mutateActor(actor, () => undefined)).toBeUndefined();
      repo.unregisterActor(actor);
    });

    it("hasLiveWriter：actor 命中 / 磁盘 running owner 三态（alive→true, dead→false, unknown→true）/ 终态 false", async () => {
      const dataDir = makeTempDir();
      const deadPid = 999_999;
      const unknownPid = 4242;
      const probes = makeOwnerProbes({
        isPidAlive: (pid) => {
          if (pid === deadPid) return false;
          if (pid === unknownPid) return true;
          return true;
        },
        readStartTimeSec: (pid) => (pid === process.pid ? 1_700_000_000 : undefined),
      });
      const repo = makeRepo(dataDir, { ownerProbes: probes });
      const created = await repo.createRun({ mainSessionId: SESSION, runId: RUN_ID, owner: OWNER, spec: SPEC });
      expect(repo.hasLiveWriter(SESSION, RUN_ID)).toBe(true);

      const deadRunId = "wf-33333333-3333-4333-8333-333333333333";
      writeManualRun({
        dataDir,
        mainSessionId: SESSION,
        runId: deadRunId,
        scriptSource: SPEC.scriptSource,
        owner: { pid: deadPid, pidStartTimeSec: 100 },
      });
      expect(repo.hasLiveWriter(SESSION, deadRunId)).toBe(false);

      const unknownRunId = "wf-44444444-4444-4444-8444-444444444444";
      writeManualRun({
        dataDir,
        mainSessionId: SESSION,
        runId: unknownRunId,
        scriptSource: SPEC.scriptSource,
        owner: { pid: unknownPid },
      });
      expect(repo.hasLiveWriter(SESSION, unknownRunId)).toBe(true);

      await repo.mutateRun({ mainSessionId: SESSION, runId: RUN_ID }, (ctx) => {
        ctx.stage({ type: "run.settled", outcome: "completed" });
        ctx.commit();
      });
      expect(repo.hasLiveWriter(SESSION, RUN_ID)).toBe(false);
      expect(repo.hasLiveWriter(SESSION, "wf-99999999-9999-4999-8999-999999999999")).toBe(false);
      expect(existsSync(workflowRunLogPath(SESSION, RUN_ID, dataDir))).toBe(true);
      expect(captureThrown(() => workflowRunLogPath(SESSION, "../bad", dataDir))).toBeInstanceOf(Error);
    });

    it("publishEvent 事件序列与落盘事件一致（createRun + 多次 mutateRun）", async () => {
      const dataDir = makeTempDir();
      const published: RunEventPublisherInput[] = [];
      const repo = makeRepo(dataDir, { published });
      const created = await repo.createRun({ mainSessionId: SESSION, runId: RUN_ID, owner: OWNER, spec: SPEC });
      await repo.mutateRun({ mainSessionId: SESSION, runId: RUN_ID }, (ctx) => {
        ctx.stage({ type: "model.overridden", model: { provider: "p", modelId: "m" } });
        ctx.commit();
      });
      const events = readRunLogEvents(created.runLogPath);
      expect(published.map((p) => p.event)).toEqual(events);
      expect(published.every((p) => p.runId === RUN_ID && p.mainSessionId === SESSION)).toBe(true);
      expect(published.every((p) => p.run.seq === p.event.seq)).toBe(true);
    });
  },
);
