// runner 测试共用 fake child 工厂（test-growth metrics 重复块消重：同构 5 行工厂体收敛单源）。
// vi.fn 属池准入白名单（非七特征），本文件可被零特征池文件一阶引用。
import { EventEmitter } from "node:events";
import { vi } from "vitest";

export type FakeStdin = {
  write: ReturnType<typeof vi.fn<(chunk: string) => boolean>>;
  destroyed: boolean;
  end?: ReturnType<typeof vi.fn<() => void>>;
};

export type FakeChild = EventEmitter & {
  pid: number | undefined;
  exitCode: number | null;
  signalCode: string | null;
  stdin: FakeStdin | null;
};

/** 结构子集 fake ChildProcess：pid 可指定；withStdinEnd = stdin 带 end（EOF 收割观测用）。 */
export function makeFakeChild(opts: { pid?: number; withStdinEnd?: boolean } = {}): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = opts.pid ?? 501;
  child.exitCode = null;
  child.signalCode = null;
  child.stdin =
    opts.withStdinEnd === true
      ? { write: vi.fn(() => true), destroyed: false, end: vi.fn() }
      : { write: vi.fn(() => true), destroyed: false };
  return child;
}

/** 读侧帧捕获：stdin 已写入行逐行 JSON 解析（回写帧断言共用）。 */
export function writtenFrames(child: FakeChild): Array<Record<string, unknown>> {
  if (child.stdin === null) return [];
  return child.stdin.write.mock.calls.map((args) =>
    JSON.parse(String(args[0]).replace(/\n$/, "")) as Record<string, unknown>,
  );
}
