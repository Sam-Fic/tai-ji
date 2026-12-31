// engine-query 单测：pi 数据目录查询范围（listModels / validateModel / resolvePiAgentDir）。
// 纯 mock 型：node:fs 的 readFileSync 用 vi.fn 替身（内存文件表），零真 FS 触点。

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  readFileSync: vi.fn<(path: string) => string>(() => {
    throw new Error("readFileSync mock not configured");
  }),
  homedir: vi.fn<() => string>(() => "/home/tester"),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (path: string): string => mocks.readFileSync(path),
  };
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    homedir: (): string => mocks.homedir(),
  };
});

import {
  PiQueryError,
  listPiModels,
  resolvePiAgentDir,
  validatePiModel,
} from "../engine-query.ts";

/** 内存文件表 → readFileSync 替身的 ENOENT 语义（不存在即抛 code=ENOENT）。 */
function useFiles(files: Record<string, string>): void {
  mocks.readFileSync.mockImplementation((path: string) => {
    const content = files[path];
    if (content === undefined) {
      const err = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return content;
  });
}

describe("resolvePiAgentDir", () => {
  it("env 优先（含空白 trim 判空——空白值视为缺席）", () => {
    expect(resolvePiAgentDir({ PI_CODING_AGENT_DIR: "/hosted/agent" })).toBe("/hosted/agent");
    expect(resolvePiAgentDir({ PI_CODING_AGENT_DIR: "   " })).not.toBe("   ");
  });

  it("缺省回落 homedir()/.pi/agent（os 动态推导）", () => {
    mocks.homedir.mockReturnValue("/home/tester");
    expect(resolvePiAgentDir({})).toBe("/home/tester/.pi/agent");
  });
});

describe("PiQueryError", () => {
  it("code/detail/recovery 结构化携带 + name/message 组装", () => {
    const err = new PiQueryError("engine_model_unknown", "detail text", "run /model");
    expect(err.name).toBe("PiQueryError");
    expect(err.code).toBe("engine_model_unknown");
    expect(err.recovery).toBe("run /model");
    expect(err.message).toContain("engine_model_unknown");
    expect(err.message).toContain("detail text");
  });
});

describe("listPiModels", () => {
  beforeEach(() => {
    mocks.readFileSync.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("两个源都缺席 → null（无枚举情形）", () => {
    useFiles({});
    expect(listPiModels("/agent")).toBeNull();
  });

  it("models.json 有 provider 无凭据（无 auth.json、无内联 key）→ []（有配置侧无凭据）", () => {
    useFiles({
      "/agent/models.json": JSON.stringify({ providers: { alpha: { models: [{ id: "m1" }] } } }),
    });
    expect(listPiModels("/agent")).toEqual([]);
  });

  it("auth.json 键集即凭据 → 凭据 provider 的模型入清单（id 拼 provider 前缀）", () => {
    useFiles({
      "/agent/models.json": JSON.stringify({
        providers: {
          alpha: { models: [{ id: "m1", name: "Model One" }] },
          beta: { models: [{ id: "m2" }] },
        },
      }),
      "/agent/auth.json": JSON.stringify({ alpha: { apiKey: "k" } }),
    });
    expect(listPiModels("/agent")).toEqual([{ id: "alpha/m1", name: "Model One" }]);
  });

  it("models.json 内联 apiKey 也是凭据形态", () => {
    useFiles({
      "/agent/models.json": JSON.stringify({
        providers: { alpha: { apiKey: "inline-key", models: [{ id: "m1" }] } },
      }),
    });
    expect(listPiModels("/agent")).toEqual([{ id: "alpha/m1" }]);
  });

  it("store 动态面覆盖同 id 基线条目（mergeModels 语义），新 provider 追加", () => {
    useFiles({
      "/agent/models.json": JSON.stringify({
        providers: { alpha: { models: [{ id: "m1", name: "baseline" }, { id: "m2" }] } },
      }),
      "/agent/models-store.json": JSON.stringify({
        alpha: { models: [{ id: "m1", name: "dynamic" }], checkedAt: "t" },
        gamma: { models: [{ id: "m3" }] },
      }),
      "/agent/auth.json": JSON.stringify({ alpha: {}, gamma: {} }),
    });
    expect(listPiModels("/agent")).toEqual([
      { id: "alpha/m1", name: "dynamic" },
      { id: "alpha/m2" },
      { id: "gamma/m3" },
    ]);
  });

  it("models.json 损坏（坏 JSON）→ 该源降级为空，store 源仍产出清单", () => {
    useFiles({
      "/agent/models.json": "{not-json",
      "/agent/models-store.json": JSON.stringify({ alpha: { models: [{ id: "m1" }] } }),
      "/agent/auth.json": JSON.stringify({ alpha: {} }),
    });
    expect(listPiModels("/agent")).toEqual([{ id: "alpha/m1" }]);
  });

  it("models.json 是非对象 JSON（数组）→ 降级空源", () => {
    useFiles({
      "/agent/models.json": "[1,2]",
      "/agent/auth.json": JSON.stringify({}),
    });
    expect(listPiModels("/agent")).toEqual([]);
  });

  it("读文件抛非 ENOENT 错误 → 该源降级为 null 标记（不抛断链，空 provider 表 → []）", () => {
    mocks.readFileSync.mockImplementation((path: string) => {
      if (path.endsWith("models.json") || path.endsWith("models-store.json")) {
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      const err = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    });
    expect(listPiModels("/agent")).toEqual([]);
  });

  it("providers 形态坏（数组）→ 按空 provider 表处置", () => {
    useFiles({
      "/agent/models.json": JSON.stringify({ providers: [1, 2] }),
      "/agent/auth.json": JSON.stringify({}),
    });
    expect(listPiModels("/agent")).toEqual([]);
  });

  it("坏模型条目逐条丢弃：非对象条目、缺 string id、空白 id；坏 name 丢弃 name 保 id", () => {
    useFiles({
      "/agent/models.json": JSON.stringify({
        providers: {
          alpha: {
            models: [
              "not-an-object",
              { id: 42 },
              { id: "   " },
              { id: "ok-no-name" },
              { id: "ok-bad-name", name: 123 },
              { id: "ok-empty-name", name: "  " },
              { id: "ok-named", name: "Named" },
            ],
          },
        },
      }),
      "/agent/auth.json": JSON.stringify({ alpha: {} }),
    });
    expect(listPiModels("/agent")).toEqual([
      { id: "alpha/ok-no-name" },
      { id: "alpha/ok-bad-name" },
      { id: "alpha/ok-empty-name" },
      { id: "alpha/ok-named", name: "Named" },
    ]);
  });

  it("provider 值形态坏（标量 / models 非数组）→ 该 provider 产出空", () => {
    useFiles({
      "/agent/models.json": JSON.stringify({
        providers: { scalar: "oops", arr: { models: "not-array" } },
      }),
      "/agent/auth.json": JSON.stringify({ scalar: {}, arr: {} }),
    });
    expect(listPiModels("/agent")).toEqual([]);
  });
});

describe("validatePiModel", () => {
  beforeEach(() => {
    mocks.readFileSync.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ref 缺席 + settings 双默认都在 → 拼全 ref 返回", () => {
    useFiles({
      "/agent/settings.json": JSON.stringify({ defaultProvider: "prov", defaultModel: "m1" }),
    });
    expect(validatePiModel(undefined, "/agent")).toEqual({ canonicalRef: "prov/m1" });
    expect(validatePiModel("   ", "/agent")).toEqual({ canonicalRef: "prov/m1" });
  });

  it("ref 缺席 + 仅 defaultModel → 裸 model ref 返回", () => {
    useFiles({
      "/agent/settings.json": JSON.stringify({ defaultModel: "m1" }),
    });
    expect(validatePiModel(undefined, "/agent")).toEqual({ canonicalRef: "m1" });
  });

  it("ref 缺席 + settings 无默认 → engine_model_unknown（pi 无编译期缺省语义）", () => {
    useFiles({ "/agent/settings.json": JSON.stringify({}) });
    expect(() => validatePiModel(undefined, "/agent")).toThrow(PiQueryError);
  });

  it("settings.json 损坏同样按 engine_model_unknown 收口", () => {
    useFiles({ "/agent/settings.json": "{broken" });
    try {
      validatePiModel(undefined, "/agent");
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(PiQueryError);
      expect((err as PiQueryError).code).toBe("engine_model_unknown");
    }
  });

  it("有值 ref 命中清单 → canonical 全等返回", () => {
    useFiles({
      "/agent/models.json": JSON.stringify({ providers: { alpha: { models: [{ id: "m1" }] } } }),
      "/agent/auth.json": JSON.stringify({ alpha: {} }),
    });
    expect(validatePiModel("alpha/m1", "/agent")).toEqual({ canonicalRef: "alpha/m1" });
  });

  it("有值 ref 未命中 → engine_model_unknown（零宽容，不模糊匹配）", () => {
    useFiles({
      "/agent/models.json": JSON.stringify({ providers: { alpha: { models: [{ id: "m1" }] } } }),
      "/agent/auth.json": JSON.stringify({ alpha: {} }),
    });
    try {
      validatePiModel("alpha/nope", "/agent");
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(PiQueryError);
      const qErr = err as PiQueryError;
      expect(qErr.code).toBe("engine_model_unknown");
      expect(qErr.message).toContain("alpha/nope");
      expect(qErr.recovery).toContain("listModels");
    }
  });

  it("清单无枚举（两源缺席）→ 同样 engine_model_unknown", () => {
    useFiles({});
    expect(() => validatePiModel("alpha/m1", "/agent")).toThrow(PiQueryError);
  });
});
