// ownership 单测——classifyOwnerLiveness 三态矩阵（fake probes）+ toOwnerAlive 映射 +
// currentExecutionOwner + isOwnerAlive 真实探针绑定。
//
// 断言面：
// - pid 非法（0 / -1 / 1.5 / NaN）→ unknown（记录损坏 fail-closed，不探针、不猜测）；
// - kill 判死 → dead（不再读 start time）；
// - kill 判活但记录缺 pidStartTimeSec → unknown（即使探针能读时间，也不拿来当证据）；
// - kill 判活且记录 / 探针 start time 相等 → alive，不等 → dead（pid 复用）；
// - kill 判活但探针读不到 start time → unknown；
// - toOwnerAlive 三态映射（unknown 不折算成 false）；
// - currentExecutionOwner = 本进程 pid（start time 可读才携带）；
// - isOwnerAlive 绑定真实 probes：本进程 → alive（start time 不可读的环境按 unknown）。
//
// 零 IO 写盘、零 mkdtemp、零盲等：判定是纯函数 + 可注入探针。

import { describe, expect, it } from "vitest";

import {
  classifyOwnerLiveness,
  currentExecutionOwner,
  isOwnerAlive,
  toOwnerAlive,
  type OwnerProbes,
} from "../engine/ownership.ts";
import type { ExecutionOwner, OwnerAlive, OwnerLiveness } from "../domain/types.ts";
import { readPidStartTimeSec } from "../../shared/file-lock.ts";

/** fake 探针 + 调用记录（断言「不该读时间时不读」「非法 pid 不探针」）。 */
function makeProbes(options: { alive: boolean; startTimeSec: number | undefined }): {
  probes: OwnerProbes;
  aliveCalls: number[];
  startTimeCalls: number[];
} {
  const aliveCalls: number[] = [];
  const startTimeCalls: number[] = [];
  const probes: OwnerProbes = {
    isPidAlive: (pid) => {
      aliveCalls.push(pid);
      return options.alive;
    },
    readStartTimeSec: (pid) => {
      startTimeCalls.push(pid);
      return options.startTimeSec;
    },
  };
  return { probes, aliveCalls, startTimeCalls };
}

describe("classifyOwnerLiveness 三态矩阵（fake probes）", () => {
  it.each<[string, number]>([
    ["0", 0],
    ["-1", -1],
    ["1.5（非整数）", 1.5],
    ["NaN", Number.NaN],
  ])("pid=%s → unknown，且不调用任何探针", (_label, pid) => {
    const { probes, aliveCalls, startTimeCalls } = makeProbes({ alive: true, startTimeSec: 100 });
    expect(classifyOwnerLiveness({ pid, pidStartTimeSec: 100 }, probes)).toBe("unknown");
    expect(aliveCalls).toStrictEqual([]);
    expect(startTimeCalls).toStrictEqual([]);
  });

  it("kill 判死 → dead（即使记录带 start time，也不再读时间）", () => {
    const { probes, aliveCalls, startTimeCalls } = makeProbes({ alive: false, startTimeSec: 100 });
    expect(classifyOwnerLiveness({ pid: 4242, pidStartTimeSec: 100 }, probes)).toBe("dead");
    expect(aliveCalls).toStrictEqual([4242]);
    expect(startTimeCalls).toStrictEqual([]);
  });

  it("kill 判活 + 记录缺 pidStartTimeSec → unknown（即使探针能读时间）", () => {
    const { probes, aliveCalls, startTimeCalls } = makeProbes({ alive: true, startTimeSec: 100 });
    expect(classifyOwnerLiveness({ pid: 4242 }, probes)).toBe("unknown");
    expect(aliveCalls).toStrictEqual([4242]);
    expect(startTimeCalls).toStrictEqual([]);
  });

  it("kill 判活 + 记录 / 探针 start time 相等 → alive", () => {
    const { probes, startTimeCalls } = makeProbes({ alive: true, startTimeSec: 1_700_000_000 });
    expect(classifyOwnerLiveness({ pid: 4242, pidStartTimeSec: 1_700_000_000 }, probes)).toBe("alive");
    expect(startTimeCalls).toStrictEqual([4242]);
  });

  it("kill 判活 + start time 不等 → dead（原 owner 已死、pid 被复用）", () => {
    const { probes } = makeProbes({ alive: true, startTimeSec: 1_700_000_111 });
    expect(classifyOwnerLiveness({ pid: 4242, pidStartTimeSec: 1_700_000_000 }, probes)).toBe("dead");
  });

  it("kill 判活 + 探针读不到 start time（undefined）→ unknown", () => {
    const { probes, startTimeCalls } = makeProbes({ alive: true, startTimeSec: undefined });
    expect(classifyOwnerLiveness({ pid: 4242, pidStartTimeSec: 1_700_000_000 }, probes)).toBe("unknown");
    expect(startTimeCalls).toStrictEqual([4242]);
  });
});

describe("toOwnerAlive 三态映射", () => {
  it.each<[OwnerLiveness, OwnerAlive]>([
    ["alive", true],
    ["dead", false],
    ["unknown", "unknown"],
  ])("%s → %s", (liveness, expected) => {
    expect(toOwnerAlive(liveness)).toBe(expected);
  });
});

describe("currentExecutionOwner", () => {
  it("返回本进程 pid；start time 可读则携带正整数，读不到则省略字段（不塞假值）", () => {
    const owner: ExecutionOwner = currentExecutionOwner();
    expect(owner.pid).toBe(process.pid);

    const readable = readPidStartTimeSec(process.pid);
    if (readable === undefined) {
      expect("pidStartTimeSec" in owner).toBe(false);
    } else {
      expect(owner.pidStartTimeSec).toBe(readable);
      expect(Number.isInteger(owner.pidStartTimeSec)).toBe(true);
      expect(owner.pidStartTimeSec).toBeGreaterThan(0);
    }
    expect(Object.keys(owner).sort()).toStrictEqual(readable === undefined ? ["pid"] : ["pid", "pidStartTimeSec"]);
  });
});

describe("isOwnerAlive（真实 probes 绑定）", () => {
  it("本进程 owner：start time 可读 → alive，读不到 → unknown（不写死环境）", () => {
    const readable = readPidStartTimeSec(process.pid);
    const expected: OwnerLiveness = readable === undefined ? "unknown" : "alive";
    expect(isOwnerAlive(currentExecutionOwner())).toBe(expected);
  });

  it("本进程存活但记录缺 pidStartTimeSec → unknown（无法防 pid 复用，fail-closed）", () => {
    expect(isOwnerAlive({ pid: process.pid })).toBe("unknown");
  });
});
