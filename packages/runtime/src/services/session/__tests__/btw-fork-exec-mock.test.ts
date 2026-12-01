// btw-fork-exec-mock.test.ts —— fork bootstrap（forkViaCliPi RPC 握手交付）的
// mock 双轨单测（默认档）。
//
// 与集成门控 btw-lifecycle.test.ts 的 forkViaCliPi 用例（真 fake-pi 子进程 + 真实
// pi 二进制探针，describe.skipIf(TAIJI_TEST_INTEGRATION)）构成同一行为面的双轨：
// coverage gate 本地跑不开集成门控，RPC 握手重写的新增行需 mock 形态在默认档覆盖。
// spawn 全 mock（子进程 = EventEmitter + PassThrough 流，握手帧手动投递，确定性
// 收口）——零子进程、零墙钟等待；fork 时序保真（写序 / 交付完整性）由集成门控侧
// 承载。
//
// readSessionHeader / hasDanglingToolCall / inspectSourceState 纯函数段由
// btw-lifecycle.test.ts 默认档 describe 覆盖，不在本文件重复。

import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: mocks.spawn };
});

import { forkViaCliPi } from "../btw-fork-exec.js";

/**
 * fake bootstrap 子进程：真实 PassThree 流收口（stdin 可写可断言帧内容、stdout 可
 * 投递握手回应、stderr 可注入诊断），exit/error 事件手动发 + kill spy（EventEmitter）。
 * kill 在 RPC 握手交付下不应被任何路径调用（issue #80：宿主不再终止引导进程）。
 */
interface FakeChild extends EventEmitter {
  // oe-exempt:20261105:test:mock 夹具契约面（stub 形状接口，单实现为测试常态）
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => true);
  return child;
}

let dir: string;
let fakeChild: FakeChild;
/** stdin 收到的字节（握手帧断言用）。 */
let stdinWrites: string;
let stdinEnded: boolean;

const SRC = join(tmpdir(), "btw-fork-exec-mock-src.jsonl");

/** 握手回应帧（id 必须配对才会被认）。 */
function responseFrame(overrides: Record<string, unknown>): string {
  return `${JSON.stringify({ id: "btw-fork-bootstrap", type: "response", command: "get_state", ...overrides })}\n`;
}

/** 投递一段 stdout 数据（可任意切分，验证跨 chunk 行拼装）。 */
function pushStdout(...chunks: string[]): void {
  for (const chunk of chunks) fakeChild.stdout.write(chunk);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "btw-fork-exec-mock-"));
  fakeChild = makeFakeChild();
  stdinWrites = "";
  stdinEnded = false;
  // 每次 spawn 造一个新 fake child：stdin 是有状态的流（end 后不可再写），forkViaCliPi
  // 在回应路径会 end 掉 stdin，同一 child 复用会吞掉后续调用的握手帧。
  mocks.spawn.mockImplementation(() => {
    const child = makeFakeChild();
    child.stdin.on("data", (chunk: Buffer) => { stdinWrites += chunk.toString("utf8") });
    child.stdin.on("end", () => { stdinEnded = true });
    fakeChild = child;
    return child as unknown as import("node:child_process").ChildProcessWithoutNullStreams;
  });
  try {
    writeFileSync(SRC, '{"type":"session","id":"src"}\n{"type":"message","id":"e1"}\n');
  } catch {
    // src fixture 只作路径字面量（forkViaCliPi 不读源），写入失败无碍
  }
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  rmSync(SRC, { force: true });
  vi.clearAllMocks();
});

/** 跨微任务链 flush（Promise.race / exited 汇合口的推进；非墙钟等待）。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

/**
 * 走到「回应已被认」这一步：spawn 断言 + stdin 握手帧断言后投递成功回应。
 * 同一 fakeChild 可被连续多次调用复用（上一个调用已 settle 的监听对后续无扰）。
 * 返回值装在对象里（非 thenable）：裸返回 forkViaCliPi 的 promise 会被
 * `await spawnAndRespond(...)` 的 thenable adoption 连带等待——而 exit 事件只能由
 * 拿到 promise 之后的测试代码发出，裸 promise 即自死锁。
 */
async function spawnAndRespond(sessionFile: string, chunks?: string[]): Promise<{ p: Promise<string> }> {
  stdinWrites = ""; // 复用同一 fakeChild 时清零帧累积，握手帧断言只看本次
  stdinEnded = false;
  const p = forkViaCliPi({ piCommand: "/fake/pi", sourceFile: SRC, threadDir: dir, cwd: dir });
  await flush();

  // spawn 参数：--mode rpc --fork <源> --session-dir <线目录>（reap-orphan-pi 判据②的 argv 面）
  // + stdio 三管道（RPC 握手的三条通道，无 'ignore'）
  expect(mocks.spawn).toHaveBeenCalledWith(
    "/fake/pi",
    ["--mode", "rpc", "--fork", SRC, "--session-dir", dir],
    expect.objectContaining({ cwd: dir, stdio: ["pipe", "pipe", "pipe"] }),
  );

  // 启动后立即发出的唯一一条握手命令
  expect(JSON.parse(stdinWrites.trim())).toEqual({ id: "btw-fork-bootstrap", type: "get_state" });

  pushStdout(...(chunks ?? [responseFrame({ success: true, data: { sessionFile } })]));
  await flush();
  return { p };
}

describe("forkViaCliPi mock 双轨（默认档，RPC 握手交付）", () => {
  it("成功路径：回应即交付声明 → 关 stdin → 等退出 → 退出码 0 返回声明路径；kill 全程未被调用", async () => {
    const forkFile = join(dir, "fresh.jsonl");
    const { p } = await spawnAndRespond(forkFile);

    expect(stdinEnded).toBe(true); // 回应后关闭 stdin（pi 自退的触发面）
    fakeChild.emit("exit", 0);
    await expect(p).resolves.toBe(forkFile);
    expect(fakeChild.kill).not.toHaveBeenCalled(); // 宿主不再终止引导进程（issue #80）
  });

  it("跨 chunk 的回应帧与非 JSON 行、启动期事件帧一律跳过，只认 id 配对的 response", async () => {
    const forkFile = join(dir, "noisy.jsonl");
    // 回应帧拆两段（行拼装）+ 前置噪声（扩展直写 stdout 的非 JSON 行、启动期事件、
    // id 不配对的旧回应）
    const frame = responseFrame({ success: true, data: { sessionFile: forkFile } });
    const { p } = await spawnAndRespond(forkFile, [
      'not-json\n{"type":"event","name":"session_start"}\n',
      responseFrame({ id: "other-request", success: true, data: { sessionFile: "/elsewhere.jsonl" } }),
      frame.slice(0, 40),
      frame.slice(40),
    ]);

    fakeChild.emit("exit", 0);
    await expect(p).resolves.toBe(forkFile);
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("回应声明线目录外路径 / 指向调用前已有线文件 → 拒绝（不删不登记），等退出后按失败回落", async () => {
    writeFileSync(join(dir, "pre-existing.jsonl"), '{"type":"session","id":"old"}\n');
    const outside = join(tmpdir(), "outside-thread-dir.jsonl");

    const { p: pOutside } = await spawnAndRespond(outside);
    fakeChild.emit("exit", 0);
    await expect(pOutside).rejects.toThrow(/outside the thread dir/);

    const { p: pPreExisting } = await spawnAndRespond(join(dir, "pre-existing.jsonl"));
    fakeChild.emit("exit", 0);
    await expect(pPreExisting).rejects.toThrow(/pre-existing thread file/);
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("success=false 回应 → 等退出 → 清本次新增残留 → fork_failed 携拒绝原因", async () => {
    const { p } = await spawnAndRespond("/x.jsonl", [responseFrame({ success: false, error: "fork source is empty or invalid" })]);
    // pi 回应前已写出半个文件（异常形态的残留）
    writeFileSync(join(dir, "half-written.jsonl"), '{"type":"session","id":"half"}\n');
    fakeChild.emit("exit", 1);

    await expect(p).rejects.toMatchObject({
      code: "fork_failed",
      message: expect.stringContaining("rejected (fork source is empty or invalid)"),
    });
    expect(mocks.spawn).toHaveBeenCalled();
    // 残留被清：线目录回到调用前形态（pre-existing 无，新增无）
    expect(readdirSync(dir)).toEqual([]);
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("回应前异常退出（源不可 fork 的 exit 1 形态）→ fork_failed 携 stderr 尾三行，新增 .jsonl 残留被清", async () => {
    const p = forkViaCliPi({ piCommand: "/fake/pi", sourceFile: SRC, threadDir: dir, cwd: dir });
    await flush();
    expect(JSON.parse(stdinWrites.trim())).toEqual({ id: "btw-fork-bootstrap", type: "get_state" });

    writeFileSync(join(dir, "orphan.jsonl"), '{"type":"session","id":"orphan"}\n');
    fakeChild.stderr.write("Cannot fork: source session file is empty or invalid\nl2\nl3\nl4\n");
    // emit 与 rejects 处理器挂接之间不得插入事件循环等待：rejected promise 无处理器的
    // 窗口跨过宏任务轮转会被 Node 记为 unhandledRejection（vitest 判测试文件有错）
    fakeChild.emit("exit", 1);

    await expect(p).rejects.toThrow(/exited \(code 1\).*l2 \| l3 \| l4/s);
    expect(readdirSync(dir)).toEqual([]); // orphan 残留被清
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("spawn 'error' 事件（ENOENT 形态）→ fork_failed 携原因（M1-b：不 uncaught、不挂起）", async () => {
    const p = forkViaCliPi({ piCommand: "/no/such/pi", sourceFile: SRC, threadDir: dir, cwd: dir });
    await flush();

    fakeChild.emit("error", new Error("spawn /no/such/pi ENOENT"));

    await expect(p).rejects.toThrow(/spawn failed.*spawn \/no\/such\/pi ENOENT — source=/s);
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("stdin 错误（EPIPE 形态：子进程先退 + 写端管道断裂）→ 吞噬不 uncaught，失败裁决仍由退出事实给出", async () => {
    const p = forkViaCliPi({ piCommand: "/fake/pi", sourceFile: SRC, threadDir: dir, cwd: dir });
    await flush();

    // 真实 EPIPE 形态：引导进程先退（stdin 读端关闭），宿主随后的 write/end 以 error
    // 报在 stdin 流上。forkViaCliPi 对 stdin error 只监听吞噬（错误不携裁决权）——
    // 若吞噬缺失，destroy(error) 派发的 error 事件无人接即 uncaughtException，vitest
    // 直接判本测试文件错误；测试通过本身即「无 uncaughtException」的断言。
    fakeChild.stdin.destroy(new Error("write EPIPE"));
    fakeChild.emit("exit", 1);

    await expect(p).rejects.toMatchObject({
      code: "fork_failed",
      message: expect.stringContaining("exited (code 1)"),
    });
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("线目录不可读（readdir EACCES）→ 基线 fail-fast fork_failed，不以空保护集引导", async () => {
    // chmod 0o000 注入 readdir EACCES（session-residue-cleanup.test.ts 同款注入形态；
    // mkdirSync(recursive) 对已存在目录幂等通过，失败落在基线枚举）。空保护集会把
    // 既有线文件当 fresh 清掉——基线不可知必须 fail-fast（权限恢复先于自删 teardown）。
    const blocked = join(dir, "locked");
    mkdirSync(blocked, { recursive: true });
    writeFileSync(join(blocked, "pre-existing.jsonl"), '{"type":"session","id":"old"}\n');
    chmodSync(blocked, 0o000);

    try {
      await expect(forkViaCliPi({ piCommand: "/fake/pi", sourceFile: SRC, threadDir: blocked, cwd: dir })).rejects.toMatchObject({
        code: "fork_failed",
        message: expect.stringContaining("thread dir unreadable"),
      });
    } finally {
      chmodSync(blocked, 0o755);
    }
    expect(existsSync(join(blocked, "pre-existing.jsonl"))).toBe(true); // 未进入引导，既有文件未触
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("清理点线目录读失败（回应前退出 + 目录被锁）→ 残留未知文案留痕，不冒充无残留", async () => {
    // 基线快照在目录可读时取得；之后 readdir 失败 → 清理点 fresh 未知：不清任何文件
    //（未知态不冒充「无残留」），fork_failed 文案留痕指引手工核对。
    const p = forkViaCliPi({ piCommand: "/fake/pi", sourceFile: SRC, threadDir: dir, cwd: dir });
    await flush();
    const leftover = join(dir, "half-written.jsonl");
    writeFileSync(leftover, '{"type":"session","id":"half"}\n');
    chmodSync(dir, 0o000);
    try {
      fakeChild.emit("exit", 1);
      await expect(p).rejects.toMatchObject({
        code: "fork_failed",
        message: expect.stringContaining("residue state unknown: thread dir unreadable"),
      });
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(existsSync(leftover)).toBe(true); // 残留未知 → 不清（含手工核对指引）
  });

  it("spawn 同步抛（参数侧异常）→ fork_failed（进程未起、无残留）", async () => {
    mocks.spawn.mockImplementation(() => {
      throw new Error("bad options");
    });
    const p = forkViaCliPi({ piCommand: "/fake/pi", sourceFile: SRC, threadDir: dir, cwd: dir });

    await expect(p).rejects.toThrow(/pi fork bootstrap spawn failed.*bad options/s);
  });

  it("回应后异常退出（exit code 3）→ 只删声明的交付文件，其他新增文件不碰，fork_failed", async () => {
    const declared = join(dir, "declared.jsonl");
    const { p } = await spawnAndRespond(declared);
    writeFileSync(declared, '{"type":"session","id":"declared"}\n');
    writeFileSync(join(dir, "other-fresh.jsonl"), '{"type":"session","id":"other"}\n');
    fakeChild.emit("exit", 3);

    await expect(p).rejects.toMatchObject({ code: "fork_failed", message: expect.stringContaining("exited (code 3)") });
    expect(existsSync(declared)).toBe(false); // 交付声明在场但进程没干净收尾 → 删声明文件
    expect(existsSync(join(dir, "other-fresh.jsonl"))).toBe(true); // 并发引导的文件不误删
    expect(fakeChild.kill).not.toHaveBeenCalled();
  });

  it("无定时器：全流程只挂事件回调，零 setTimeout/setInterval 挂起（ADR-0190 相容）", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
    try {
      const forkFile = join(dir, "no-timer.jsonl");
      const { p } = await spawnAndRespond(forkFile);
      fakeChild.emit("exit", 0);
      await expect(p).resolves.toBe(forkFile);
      expect(vi.getTimerCount()).toBe(0); // 无任何定时器被调度
    } finally {
      vi.useRealTimers();
    }
  });
});
