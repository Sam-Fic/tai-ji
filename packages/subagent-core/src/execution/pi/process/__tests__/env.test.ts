// 出站 env 构建与嵌套防护单测（纯函数，零 env 真读写——env 对象全部显式入参）。

import { describe, expect, it, beforeEach, afterEach } from "vitest";

import { buildOutboundChildEnv, DEFAULT_OUTBOUND_ENV_PREFIXES, ENGINE_ENV_DENY_LIST } from "../env.ts";
import { ENV_WHITELIST_PREFIXES, SPAWN_ENV_OUTBOUND_DENY_LIST } from "@taiji/shared";
import {
  getEngineDataDir,
  resetDataDirWarnForTests,
  TAIJI_DATA_DIR_ENV,
} from "../data-dir.ts";
import { configureCore, resetCoreForTests, type HostServices } from "../../../../core/host-services.ts";
import {
  buildNestedSpawnEnv,
  ExecutionNestingContext,
  NESTED_SPAWN_ENV,
} from "../nesting-guard.ts";

describe("buildOutboundChildEnv", () => {
  it("parentEnv 值透传（显式 prefixes 下）；undefined 值丢弃", () => {
    const out = buildOutboundChildEnv({ parentEnv: { A: "1", B: undefined, C: "3" }, prefixes: ["A", "C"] });
    expect(out).toEqual({ A: "1", C: "3" });
  });

  it("缺省 prefixes = 出站白名单镜像：非白名单键不继承（deny-by-default，非全量拷贝）", () => {
    const out = buildOutboundChildEnv({
      parentEnv: { PATH: "/usr/bin", TAIJI_X: "keep", A: "drop", ELECTRON_RUN_AS_NODE: "1" },
    });
    expect(out).toEqual({ PATH: "/usr/bin", TAIJI_X: "keep" });
  });

  it("prefixes 过滤（大小写不敏感）：命中前缀才继承", () => {
    const out = buildOutboundChildEnv({
      parentEnv: { TAIJI_X: "keep", taiji_y: "keep-lower", OTHER: "drop" },
      prefixes: ["TAIJI_"],
    });
    expect(out).toEqual({ TAIJI_X: "keep", taiji_y: "keep-lower" });
  });

  it("extras 覆盖同名继承值；extras undefined 值删除已继承键", () => {
    const out = buildOutboundChildEnv({
      parentEnv: { A: "inherited", B: "inherited" },
      extras: { A: "override", B: undefined, C: "new" },
    });
    expect(out).toEqual({ A: "override", C: "new" });
  });

  it("deny 清单剥离（防外泄；deny 是白名单之上的第二层，白名单放行的 deny 键仍被剥）", () => {
    const parentEnv: Record<string, string> = {};
    for (const key of ENGINE_ENV_DENY_LIST) parentEnv[key] = "secret";
    parentEnv["TAIJI_SAFE"] = "ok";
    const out = buildOutboundChildEnv({ parentEnv, extras: { TAIJI_RUNTIME_TOKEN: "from-extras" } });
    expect(out).toEqual({ TAIJI_SAFE: "ok" });
  });

  it("deny 剥离大小写不敏感", () => {
    const out = buildOutboundChildEnv({
      parentEnv: { taiji_runtime_token: "leak", TAIJI_AGENT_PACKAGED: "1", TAIJI_OK: "y" },
    });
    expect(out).toEqual({ TAIJI_OK: "y" });
  });
});

describe("出站契约对账（subagent-core 本地构建器 ↔ @taiji/shared SSOT）", () => {
  // F9 自包含约束下本地持同形实现（npm 独立发布不可依赖 private 的 @taiji/shared），
  // 本组断言锁定「缺省前缀集合一致 + 本地 deny ⊇ shared deny」两契约，漂移即红。
  it("DEFAULT_OUTBOUND_ENV_PREFIXES 逐项一致于 shared ENV_WHITELIST_PREFIXES", () => {
    expect([...DEFAULT_OUTBOUND_ENV_PREFIXES]).toEqual([...ENV_WHITELIST_PREFIXES]);
  });

  it("ENGINE_ENV_DENY_LIST ⊇ shared SPAWN_ENV_OUTBOUND_DENY_LIST", () => {
    for (const denied of SPAWN_ENV_OUTBOUND_DENY_LIST) {
      expect(ENGINE_ENV_DENY_LIST).toContain(denied);
    }
  });
});

describe("buildNestedSpawnEnv", () => {
  it("注入统一标记 TAIJI_AGENT_SUBAGENT=1", () => {
    expect(buildNestedSpawnEnv({})[NESTED_SPAWN_ENV]).toBe("1");
  });

  it("剥离各引擎原生嵌套标记（精确名 + pi 前缀族），其余键保留", () => {
    const out = buildNestedSpawnEnv({
      KEEP: "yes",
      CLAUDECODE: "1",
      ZSW_NESTED: "1",
      PI_SUBAGENT_DEPTH: "2",
      PI_SUBAGENT_PARENT: "x",
      // 前缀判定按精确前缀——相似但非前缀的键保留
      NOT_PI_SUBAGENT: "keep",
    });
    expect(out).toEqual({ KEEP: "yes", NOT_PI_SUBAGENT: "keep", TAIJI_AGENT_SUBAGENT: "1" });
  });

  it("返回新对象，不改入参（spawn env 组装链多层 spread 安全）", () => {
    const base = { A: "1", CLAUDECODE: "1" };
    const out = buildNestedSpawnEnv(base);
    expect(base).toEqual({ A: "1", CLAUDECODE: "1" });
    expect(out).not.toBe(base);
  });
});

describe("ExecutionNestingContext", () => {
  it("顶层无基线 → current()/baseline() 均 null", () => {
    const ctx = new ExecutionNestingContext();
    expect(ctx.current()).toBeNull();
    expect(ctx.baseline()).toBeNull();
  });

  it("setBaseline 建立进程级兜底：ALS 无 store 时 current() 回落基线", () => {
    const ctx = new ExecutionNestingContext();
    ctx.setBaseline({ subagentId: "sa-root", depth: 0 });
    expect(ctx.baseline()).toEqual({ subagentId: "sa-root", depth: 0 });
    expect(ctx.current()).toEqual({ subagentId: "sa-root", depth: 0 });
  });

  it("run() 包裹期间 current() 读到包裹身份；退出后回落基线（ALS 断裂兜底）", () => {
    const ctx = new ExecutionNestingContext();
    ctx.setBaseline({ subagentId: "sa-root", depth: 0 });
    let seenInside: unknown;
    ctx.run({ subagentId: "sa-child", depth: 1 }, () => {
      seenInside = ctx.current();
    });
    expect(seenInside).toEqual({ subagentId: "sa-child", depth: 1 });
    expect(ctx.current()).toEqual({ subagentId: "sa-root", depth: 0 });
  });

  it("run() 返回值透传（泛型）", () => {
    const ctx = new ExecutionNestingContext();
    const out = ctx.run({ subagentId: "sa", depth: 1 }, () => 7);
    expect(out).toBe(7);
  });

  it("enterWith 挂入当前异步链（后续同一链上 current() 可读）", async () => {
    const ctx = new ExecutionNestingContext();
    ctx.enterWith({ subagentId: "sa-enter", depth: 2 });
    await Promise.resolve();
    expect(ctx.current()).toEqual({ subagentId: "sa-enter", depth: 2 });
  });
});

// 引擎数据目录解析单测：env 优先段 / 回退宿主数据根 + warn-once / 未配置显式报错。
// dataRoot 端口经 configureCore 注入（内存值），零真 FS 触点。

function makeHost(dataRoot: string): HostServices {
  return { dataRoot: () => dataRoot, log: () => {} };
}

describe("getEngineDataDir", () => {
  beforeEach(() => {
    resetCoreForTests();
    resetDataDirWarnForTests();
  });

  afterEach(() => {
    resetCoreForTests();
    resetDataDirWarnForTests();
  });

  it("env 在场（trim 后非空）→ 权威通道直取，无回退无 warn", () => {
    let warnCalls = 0;
    const countWarn = (): void => {
      warnCalls += 1;
    };
    expect(getEngineDataDir({ [TAIJI_DATA_DIR_ENV]: "/hosted/data" }, countWarn)).toBe("/hosted/data");
    expect(getEngineDataDir({ [TAIJI_DATA_DIR_ENV]: "  spaced  " }, countWarn)).toBe("spaced");
    expect(warnCalls).toBe(0);
  });

  it("env 空白值视为缺席 → 回退宿主数据根 + warn 一次（warn-once）", () => {
    configureCore(makeHost("/fallback/root"));
    const warns: string[] = [];
    expect(getEngineDataDir({}, (m) => warns.push(m))).toBe("/fallback/root");
    expect(getEngineDataDir({ [TAIJI_DATA_DIR_ENV]: "" }, (m) => warns.push(m))).toBe("/fallback/root");
    expect(getEngineDataDir({ [TAIJI_DATA_DIR_ENV]: "   " }, (m) => warns.push(m))).toBe("/fallback/root");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(TAIJI_DATA_DIR_ENV);
  });

  it("warn-once 标记是进程级槽：换 warn 函数也不再重复告警；reset 解除", () => {
    configureCore(makeHost("/fallback/root"));
    getEngineDataDir({}, () => {});
    const secondWarns: string[] = [];
    getEngineDataDir({}, (m) => secondWarns.push(m));
    expect(secondWarns).toHaveLength(0);
    resetDataDirWarnForTests();
    getEngineDataDir({}, (m) => secondWarns.push(m));
    expect(secondWarns).toHaveLength(1);
  });

  it("宿主未 configureCore → 显式报错（取代缺省静默漂目录）", () => {
    expect(() => getEngineDataDir({}, () => {})).toThrow();
  });

  it("导出的 env 名与 shared paths SSOT 变量同名", () => {
    expect(TAIJI_DATA_DIR_ENV).toBe("TAIJI_AGENT_DATA_DIR");
  });
});
