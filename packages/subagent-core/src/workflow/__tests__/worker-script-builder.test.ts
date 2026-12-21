// worker-script-builder 单测——生成源码的契约断言（纯字符串）+ 实机 worker 行为验证。
//
// 纯字符串面：形参表与 WORKFLOW_FACADE_NAMES 单源一致、只读 facade 白名单不含写 /
// 执行成员、无截断 / 有损改写痕迹、scriptSource JSON 内联且 args/ctx 不入源码、生成
// 确定性、隔离盾代码在位。
// 实机面（经 WorkflowWorkerHost 跑真实 worker_threads 线程，事件驱动零定时器）：
// $CTX/$ARGS 深度冻结、fs 读通 + 写成员缺席、os/path 冻结可用、require/process 被拦、
// return 不可克隆 → value_not_clonable、throw 长文本原样不截断、log 长文本与循环引用。

import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { WorkflowWorkerHost, type WorkerExitInfo } from "../sandbox/worker-host.ts";
import { buildWorkerScript, type WorkerPayload } from "../sandbox/worker-script-builder.ts";
import type { WorkerOutbound, WorkerScriptContext } from "../sandbox/worker-protocol.ts";
import { WORKFLOW_FACADE_NAMES } from "../sandbox/static-check.ts";

const TEST_CTX: WorkerScriptContext = {
  runId: "wf-00000000-0000-4000-8000-000000000001",
  createdAt: 1700000000000,
  workspace: "/workspace",
};

const TEST_PAYLOAD: WorkerPayload = { scriptSource: "return 1;", args: {}, ctx: TEST_CTX };

/** 在真实 worker 线程跑一段脚本并收集到退出为止的全部出站帧。 */
async function runWorker(
  scriptSource: string,
  options: { args?: Record<string, unknown>; ctx?: WorkerScriptContext } = {},
): Promise<{ messages: WorkerOutbound[]; exit: WorkerExitInfo }> {
  const messages: WorkerOutbound[] = [];
  let resolveExit!: (info: WorkerExitInfo) => void;
  const exitPromise = new Promise<WorkerExitInfo>((resolve) => {
    resolveExit = resolve;
  });
  const host = new WorkflowWorkerHost({
    payload: { scriptSource, args: options.args ?? {}, ctx: options.ctx ?? TEST_CTX },
    onMessage: (message) => {
      messages.push(message);
    },
    onExit: (info) => resolveExit(info),
  });
  host.start();
  try {
    const exit = await exitPromise;
    return { messages, exit };
  } finally {
    await host.dispose();
  }
}

function findFrame<T extends WorkerOutbound["type"]>(
  messages: readonly WorkerOutbound[],
  type: T,
): Extract<WorkerOutbound, { type: T }> | undefined {
  for (const message of messages) {
    if (message.type === type) return message as Extract<WorkerOutbound, { type: T }>;
  }
  return undefined;
}

function returnValueOf(messages: readonly WorkerOutbound[]): unknown {
  const frame = findFrame(messages, "return");
  if (frame === undefined) {
    throw new Error(`expected a return frame, got: ${JSON.stringify(messages.map((m) => m.type))}`);
  }
  return frame.value;
}

describe("worker-script-builder：生成源码字符串契约", () => {
  it("形参名严格由 WORKFLOW_FACADE_NAMES 单源生成，逐名有 facade 取值登记", () => {
    const source = buildWorkerScript(TEST_PAYLOAD);
    expect(source).toContain(JSON.stringify([...WORKFLOW_FACADE_NAMES]));
    expect(source).toContain("new __AsyncFunction(...__FACADE_NAMES, __body)");
    expect(source).toContain("'\"use strict\";");
    expect(source).toContain("+ __scriptSource");
    for (const name of WORKFLOW_FACADE_NAMES) {
      expect(source).toContain(`${JSON.stringify(name)}: `);
    }
    // 旧实现的 branch / require 形参名不得回流（新协议无 branch 通道，require 只能被禁）。
    expect(source).not.toContain('"branch"');
    expect(source).not.toContain('"$META"');
  });

  it("注入只读冻结 fs / os / path facade：读成员在白名单，写 / 执行成员不出现", () => {
    const source = buildWorkerScript(TEST_PAYLOAD);
    for (const readMember of [
      "readFileSync",
      "readdirSync",
      "statSync",
      "lstatSync",
      "existsSync",
      "accessSync",
      "realpathSync",
      "readlinkSync",
      "createReadStream",
      "readFile",
      "readdir",
      "stat",
      "lstat",
      "access",
      "realpath",
      "readlink",
      "homedir",
      "tmpdir",
      "platform",
      "arch",
      "type",
      "release",
      "cpus",
    ]) {
      expect(source, readMember).toContain(`"${readMember}"`);
    }
    expect(source).toContain("__fsFacade.promises = __fsPromisesFacade");
    expect(source).toContain("__osFacade.EOL = __nodeOs.EOL");
    expect(source).toContain("Object.freeze(__fsPromisesFacade)");
    expect(source).toContain("Object.freeze(__fsFacade)");
    expect(source).toContain("Object.freeze(__osFacade)");
    expect(source).toContain("const __pathFacade = Object.freeze(");

    for (const forbiddenMember of [
      "writeFileSync",
      "writeFile",
      "appendFileSync",
      "unlinkSync",
      "mkdirSync",
      "rmSync",
      "renameSync",
      "copyFileSync",
      "chmodSync",
      "createWriteStream",
      "execSync",
      "spawnSync",
      "openSync",
      "truncateSync",
    ]) {
      expect(source, forbiddenMember).not.toContain(`"${forbiddenMember}"`);
    }
  });

  it("无截断 / 有损改写痕迹（旧 slice 限额与 JSON 归一已删）", () => {
    const source = buildWorkerScript(TEST_PAYLOAD);
    expect(source).not.toContain(".slice(");
    expect(source).not.toContain("substring(");
    expect(source).not.toContain("substr(");
    expect(source).not.toContain("2000");
    expect(source).not.toContain("8000");
    expect(source).not.toContain("__jsonSafeReturn");
    expect(source).not.toContain("import.meta");
    expect(source).toContain("value_not_clonable");
  });

  it("隔离盾在位：globalThis.require 覆写抛错 + process 删除兜底", () => {
    const source = buildWorkerScript(TEST_PAYLOAD);
    expect(source).toContain("sandbox_require_forbidden");
    expect(source).toContain('Object.defineProperty(globalThis, "require"');
    expect(source).toContain("delete globalThis.process");
  });

  it("scriptSource 以 JSON 字面量内联；args / ctx 不进源码；生成确定", () => {
    const scriptSource = 'const s = `tick ${"x"} quote\\"`; return s;';
    const payload: WorkerPayload = {
      scriptSource,
      args: { secretArgsMarker: "ARGS_SECRET_MARKER" },
      ctx: { runId: "wf-x", createdAt: 1, workspace: "/CTX_SECRET_MARKER" },
    };
    const first = buildWorkerScript(payload);
    const second = buildWorkerScript(payload);
    expect(first).toBe(second);
    expect(first).toContain(JSON.stringify(scriptSource));
    expect(first).not.toContain("ARGS_SECRET_MARKER");
    expect(first).not.toContain("CTX_SECRET_MARKER");
    expect(first).toContain("__workerData.args");
    expect(first).toContain("__workerData.ctx");
  });
});

describe("worker-script-builder：$ARGS / $CTX 深度冻结（真实 worker）", () => {
  it("顶层与嵌套对象 / 数组均 frozen，strict 下写入抛错且值不变", async () => {
    const script = `
      let assignThrew = false;
      try { $ARGS.nested.value = 999; } catch (_) { assignThrew = true; }
      let pushThrew = false;
      try { $ARGS.list.push(3); } catch (_) { pushThrew = true; }
      return {
        ctxFrozen: Object.isFrozen($CTX),
        argsFrozen: Object.isFrozen($ARGS),
        nestedFrozen: Object.isFrozen($ARGS.nested),
        listFrozen: Object.isFrozen($ARGS.list),
        assignThrew,
        pushThrew,
        nestedValue: $ARGS.nested.value,
        listLength: $ARGS.list.length,
        ctxKeys: Object.keys($CTX),
        ctxValues: [$CTX.runId, $CTX.createdAt, $CTX.workspace],
      };
    `;
    const { messages } = await runWorker(script, {
      args: { nested: { value: 1 }, list: [1, 2] },
    });
    expect(returnValueOf(messages)).toEqual({
      ctxFrozen: true,
      argsFrozen: true,
      nestedFrozen: true,
      listFrozen: true,
      assignThrew: true,
      pushThrew: true,
      nestedValue: 1,
      listLength: 2,
      ctxKeys: ["runId", "createdAt", "workspace"],
      ctxValues: [TEST_CTX.runId, TEST_CTX.createdAt, TEST_CTX.workspace],
    });
  });
});

describe("worker-script-builder：只读 facade（真实 worker）", () => {
  it("fs 读通道可用（readFileSync / promises.readFile / readdirSync / statSync）", async () => {
    const script = `
      const syncText = fs.readFileSync($ARGS.filePath, "utf8");
      const asyncText = await fs.promises.readFile($ARGS.filePath, "utf8");
      const entries = fs.readdirSync(path.dirname($ARGS.filePath));
      return {
        nonEmpty: syncText.length > 0,
        sameLength: syncText.length === asyncText.length,
        hasSelf: entries.includes("worker-script-builder.test.ts"),
        exists: fs.existsSync($ARGS.filePath),
        isFile: fs.statSync($ARGS.filePath).isFile(),
        parentDir: path.basename(path.dirname($ARGS.filePath)),
      };
    `;
    const { messages } = await runWorker(script, { args: { filePath: fileURLToPath(import.meta.url) } });
    expect(returnValueOf(messages)).toEqual({
      nonEmpty: true,
      sameLength: true,
      hasSelf: true,
      exists: true,
      isFile: true,
      parentDir: "__tests__",
    });
  });

  it("fs / os / path facade 冻结，写成员不在对象上（undefined）；os / path 只读可用", async () => {
    const script = `
      return {
        writeFileSync: typeof fs.writeFileSync,
        writeFile: typeof fs.writeFile,
        appendFileSync: typeof fs.appendFileSync,
        mkdirSync: typeof fs.mkdirSync,
        promisesWriteFile: typeof fs.promises.writeFile,
        promisesMkdir: typeof fs.promises.mkdir,
        fsFrozen: Object.isFrozen(fs),
        promisesFrozen: Object.isFrozen(fs.promises),
        osFrozen: Object.isFrozen(os),
        pathFrozen: Object.isFrozen(path),
        osTmpdir: typeof os.tmpdir(),
        osHomedir: typeof os.homedir(),
        osEol: typeof os.EOL,
        joined: path.join("a", "b"),
        base: path.basename("/x/y.txt"),
      };
    `;
    const { messages } = await runWorker(script);
    expect(returnValueOf(messages)).toEqual({
      writeFileSync: "undefined",
      writeFile: "undefined",
      appendFileSync: "undefined",
      mkdirSync: "undefined",
      promisesWriteFile: "undefined",
      promisesMkdir: "undefined",
      fsFrozen: true,
      promisesFrozen: true,
      osFrozen: true,
      pathFrozen: true,
      osTmpdir: "string",
      osHomedir: "string",
      osEol: "string",
      joined: "a/b",
      base: "y.txt",
    });
  });

  it("脚本调用 fs.writeFileSync 被拒（TypeError → script_threw）", async () => {
    const script = `
      fs.writeFileSync(${JSON.stringify(fileURLToPath(import.meta.url))}, "never-write");
      return "unreachable";
    `;
    const { messages } = await runWorker(script);
    const error = findFrame(messages, "error");
    expect(error?.code).toBe("script_threw");
    expect(error?.message).toContain("writeFileSync");
    expect(findFrame(messages, "return")).toBeUndefined();
  });
});

describe("worker-script-builder：require / process 隔离（真实 worker）", () => {
  it("require 与 globalThis.require 均抛 sandbox_require_forbidden（descriptor 冻结）", async () => {
    const script = `
      const outcomes = [];
      for (const invoke of [() => require("node:fs"), () => globalThis.require("node:fs")]) {
        try {
          invoke();
          outcomes.push({ blocked: false });
        } catch (err) {
          outcomes.push({ blocked: true, code: err.code, message: err.message });
        }
      }
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, "require");
      return { outcomes, writable: descriptor.writable, configurable: descriptor.configurable };
    `;
    const { messages } = await runWorker(script);
    const value = returnValueOf(messages) as {
      outcomes: Array<{ blocked: boolean; code?: string; message?: string }>;
      writable?: boolean;
      configurable?: boolean;
    };
    expect(value.outcomes).toHaveLength(2);
    for (const outcome of value.outcomes) {
      expect(outcome.blocked).toBe(true);
      expect(outcome.code).toBe("sandbox_require_forbidden");
      expect(outcome.message).toContain("sandbox_require_forbidden");
    }
    expect(value.writable).toBe(false);
    expect(value.configurable).toBe(false);
  });

  it("裸 require 调用让脚本以 error 帧 sandbox_require_forbidden 收场", async () => {
    const { messages } = await runWorker('require("node:fs"); return "unreachable";');
    const error = findFrame(messages, "error");
    expect(error?.code).toBe("sandbox_require_forbidden");
    expect(error?.message).toContain("node:fs");
    expect(findFrame(messages, "return")).toBeUndefined();
  });

  it("process 通道被屏蔽：typeof 为 undefined，访问 process.env 抛 ReferenceError", async () => {
    const script = `
      let referenceErrorName = "";
      try {
        process.env;
      } catch (err) {
        referenceErrorName = err.name;
      }
      return {
        typeofProcess: typeof process,
        globalProcess: typeof globalThis.process,
        referenceErrorName,
      };
    `;
    const { messages } = await runWorker(script);
    expect(returnValueOf(messages)).toEqual({
      typeofProcess: "undefined",
      globalProcess: "undefined",
      referenceErrorName: "ReferenceError",
    });
  });
});

describe("worker-script-builder：返回 / 异常 / 日志不截断（真实 worker）", () => {
  it("返回值不可结构化克隆 → error 帧 value_not_clonable，不发 return 帧", async () => {
    const { messages } = await runWorker("return { callback: () => 1 };");
    const error = findFrame(messages, "error");
    expect(error?.code).toBe("value_not_clonable");
    expect(error?.message.length).toBeGreaterThan(0);
    expect(findFrame(messages, "return")).toBeUndefined();
  });

  it("throw 的 5000 字符 message 原样进 error 帧（script_threw，不截断）", async () => {
    const longMessage = "e".repeat(5000);
    const { messages } = await runWorker(`throw new Error(${JSON.stringify(longMessage)});`);
    const error = findFrame(messages, "error");
    expect(error?.code).toBe("script_threw");
    expect(error?.message).toBe(longMessage);
    expect(error?.message).toHaveLength(5000);
  });

  it("log 的 5000 字符 message 原样（不截断）", async () => {
    const longMessage = "l".repeat(5000);
    const { messages } = await runWorker(`log(${JSON.stringify(longMessage)}); return "done";`);
    const log = findFrame(messages, "log");
    expect(log?.level).toBe("log");
    expect(log?.message).toBe(longMessage);
    expect(log?.message).toHaveLength(5000);
    expect(returnValueOf(messages)).toBe("done");
  });

  it("log 安全序列化多参数与循环引用（标注 [Circular] 而非丢内容 / 崩溃）", async () => {
    const script = `
      const circular = { name: "node", count: 2 };
      circular.self = circular;
      log("text", circular, 42, true, null, undefined, 10n);
      log(circular);
      return "done";
    `;
    const { messages } = await runWorker(script);
    const logs = messages.filter((m): m is Extract<WorkerOutbound, { type: "log" }> => m.type === "log");
    expect(logs).toHaveLength(2);
    expect(logs[0]?.message).toBe(
      'text {"name":"node","count":2,"self":"[Circular]"} 42 true null undefined 10n',
    );
    expect(logs[1]?.message).toBe('{"name":"node","count":2,"self":"[Circular]"}');
    expect(returnValueOf(messages)).toBe("done");
  });

  it("含反引号与 ${ 字面量的 scriptSource 原样执行（JSON 内联不破版）", async () => {
    const scriptSource = 'const text = `value=${"x"}`; return text;';
    const { messages } = await runWorker(scriptSource);
    expect(returnValueOf(messages)).toBe("value=x");
  });
});
