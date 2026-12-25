// run-lock 集成门控测试——withRunLogLock 的真实文件系统锁行为（mkdtemp 自建自删）。
//
// 门控理由：真实目录锁读写 + 真实属主判活（ps / kill(pid,0)），属实现依赖 IO 的协作
// 场景，按 docs/TEST-STRATEGY.md「集成测试门控约定」放集成池（TAIJI_TEST_INTEGRATION=1）。
//
// 占用构造方式（零定时器 / 零 sleep / 零重试）：shared/file-lock 的 acquireLockSync 不做
// 同进程重入豁免——它走完整的 rename 发布 CAS，锁目录被本进程自己持有同样得到
// ELOCKED。因此测试在当前进程内先 acquireLockSync 占住同一文件、断言 withRunLogLock
// 立即抛 lock_held（fn 不被调用），finally 释放持有的锁即可。无需子进程。
//
// 断言面：
// - 成功取锁执行 fn 返回结果、fn 执行期间锁在、返回后释放且可再次取锁；
// - 锁被占用 → 立即抛 WorkflowOpError code="lock_held"（message 含 runId / 路径），
//   不调用 fn（零副作用），且不夺取持有者的锁；
// - fn 抛错 → 释放后原样重抛该错误，锁可再用。

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from "../../../../../test-guard/integration-gate.ts";
import { acquireLockSync } from "../../shared/file-lock.ts";
import { WorkflowOpError } from "../application/errors.ts";
import { withRunLogLock } from "../engine/run-lock.ts";

const RUN_ID = "wf-run-lock-1";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wf-run-lock-"));
  tempDirs.push(dir);
  return dir;
}

function runLogPathIn(dir: string): string {
  return join(dir, `${RUN_ID}.jsonl`);
}

function lockDirOf(runLogPath: string): string {
  return `${runLogPath}.lock`;
}

/** 捕获同步抛出（未抛 = 直接判失败，避免把「没抛」误读成 undefined）。 */
function captureThrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected function to throw, but it returned normally");
}

/** lock_held 错误形状 + 可操作文案（含 runId 与锁路径）。 */
function expectLockHeld(fn: () => unknown, runLogPath: string): void {
  const error = captureThrown(fn);
  expect(error).toBeInstanceOf(WorkflowOpError);
  const opError = error instanceof WorkflowOpError ? error : undefined;
  expect(opError?.code).toBe("lock_held");
  expect(opError?.message).toContain(RUN_ID);
  expect(opError?.message).toContain(runLogPath);
  expect(opError?.message).toContain(lockDirOf(runLogPath));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `withRunLogLock（真实文件系统锁${INTEGRATION_TESTS_ENABLED ? "" : `；${INTEGRATION_TESTS_SKIP_REASON}`}）`,
  () => {
    it("成功取锁执行 fn 返回结果、执行期间持有锁、返回后释放并可再次取锁", () => {
      const runLogPath = runLogPathIn(makeTempDir());
      let heldInFn = false;
      const value = withRunLogLock(runLogPath, () => {
        heldInFn = existsSync(lockDirOf(runLogPath));
        return { ok: 42 };
      });
      expect(value).toStrictEqual({ ok: 42 });
      expect(heldInFn).toBe(true);
      expect(existsSync(lockDirOf(runLogPath))).toBe(false);

      expect(withRunLogLock(runLogPath, () => "again")).toBe("again");
      expect(existsSync(lockDirOf(runLogPath))).toBe(false);
    });

    it("锁被占用时立即抛 lock_held、不调用 fn（零副作用）、不夺取持有者的锁", () => {
      const runLogPath = runLogPathIn(makeTempDir());
      const release = acquireLockSync(runLogPath);
      try {
        let fnCalls = 0;
        expectLockHeld(
          () =>
            withRunLogLock(runLogPath, () => {
              fnCalls += 1;
              return "never";
            }),
          runLogPath,
        );
        expect(fnCalls).toBe(0);
        // 失败尝试不夺走 / 不破坏持有者的锁：再次尝试同样冲突失败
        expectLockHeld(() => withRunLogLock(runLogPath, () => "still-never"), runLogPath);
        expect(fnCalls).toBe(0);
        expect(existsSync(lockDirOf(runLogPath))).toBe(true);
      } finally {
        release();
      }
      // 持有者释放后即可正常取锁
      expect(existsSync(lockDirOf(runLogPath))).toBe(false);
      expect(withRunLogLock(runLogPath, () => "after-release")).toBe("after-release");
    });

    it("fn 抛错时释放锁并原样重抛该错误，锁可再次取用", () => {
      const runLogPath = runLogPathIn(makeTempDir());
      const boom = new Error("boom from fn");
      let heldInFn = false;
      const error = captureThrown(() =>
        withRunLogLock(runLogPath, () => {
          heldInFn = existsSync(lockDirOf(runLogPath));
          throw boom;
        }),
      );
      expect(heldInFn).toBe(true);
      expect(error).toBe(boom);
      expect(existsSync(lockDirOf(runLogPath))).toBe(false);
      expect(withRunLogLock(runLogPath, () => "recovered")).toBe("recovered");
    });
  },
);
