import { describe, expect, it } from 'vitest'
import { generateWorkflowRunId, isWorkflowRunId } from '../domain/ids.ts'
import { canonicalJsonHash } from '../../shared/canonical-json.ts'
import { agentInputHash, effectInputHash } from '../domain/input-hash.ts'
// ids.test.ts — workflow run id 生成与形态校验（wf-<uuid v4>；路径穿越防线）。
//
// 纯函数测试：零 IO、零盲等。断言面 = generateWorkflowRunId 输出形态与唯一性、
// isWorkflowRunId 严格白名单（路径穿越 / 注入 / 旧 wf2- 形态 / 大输入均拒绝）。



const VALID_ID = "wf-0b6c0a9e-0f0e-4f4f-9a9a-0123456789ab";
const RUN_ID_PATTERN = /^wf-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("generateWorkflowRunId", () => {
  it("输出形态 = wf-<uuid v4>，且通过 isWorkflowRunId", () => {
    const runId = generateWorkflowRunId();
    expect(runId).toMatch(RUN_ID_PATTERN);
    expect(runId.startsWith("wf-")).toBe(true);
    expect(isWorkflowRunId(runId)).toBe(true);
  });

  it("每次生成唯一（连续 200 次无碰撞）", () => {
    const ids = Array.from({ length: 200 }, () => generateWorkflowRunId());
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(isWorkflowRunId(id)).toBe(true);
    }
  });
});

describe("isWorkflowRunId 白名单", () => {
  const validIds = [
    VALID_ID,
    "wf-ffffffff-ffff-4fff-bfff-ffffffffffff",
    "wf-00000000-0000-4000-8000-000000000000",
    "wf-12345678-90ab-4cde-9f01-234567890abc",
  ];

  it.each(validIds)("规范 UUID v4 形态放行：%s", (runId) => {
    expect(isWorkflowRunId(runId)).toBe(true);
  });

  it("无跨调用状态（有效 / 非法交替调用结果稳定）", () => {
    for (let i = 0; i < 3; i += 1) {
      expect(isWorkflowRunId(VALID_ID)).toBe(true);
      expect(isWorkflowRunId("wf-not-a-uuid")).toBe(false);
    }
  });
});

describe("isWorkflowRunId 非法输入拒绝", () => {
  const invalidIds: Array<[label: string, runId: string]> = [
    ["空字符串", ""],
    ["仅前缀", "wf-"],
    ["旧 wf2- 时间戳形态", "wf2-1700000000000-abcdef123456"],
    ["旧 wf2- + uuid 形态", `wf2-${VALID_ID.slice(3)}`],
    ["无前缀裸 uuid", VALID_ID.slice(3)],
    ["大写前缀", "WF-0b6c0a9e-0f0e-4f4f-9a9a-0123456789ab"],
    ["大写 UUID", "wf-0B6C0A9E-0F0E-4F4F-9A9A-0123456789AB"],
    ["UUID v1（版本半字节非 4）", "wf-0b6c0a9e-0f0e-1f4f-9a9a-0123456789ab"],
    ["variant 半字节非 8/9/a/b", "wf-0b6c0a9e-0f0e-4f4f-ca9a-0123456789ab"],
    ["长度偏短", "wf-0b6c0a9e-0f0e-4f4f-9a9a-0123456789a"],
    ["长度偏长", `${VALID_ID}a`],
    ["尾随换行", `${VALID_ID}\n`],
    ["首尾空格", ` ${VALID_ID}`],
    ["尾随斜杠 + 子路径", `${VALID_ID}/evil`],
    ["文件名后缀", `${VALID_ID}.jsonl`],
    ["路径穿越段", "../../etc/passwd"],
    ["前缀 + 路径穿越", "wf-../../etc/passwd"],
    ["绝对路径", "/etc/passwd"],
    ["前缀 + 绝对路径", "wf-/etc/passwd"],
    ["编码穿越段", "wf-..%2f..%2fetc%2fpasswd"],
    ["反斜杠穿越", "wf-..\\..\\etc\\passwd"],
    ["空字节注入", `${VALID_ID}\u0000`],
    ["前缀后 UUID 带分隔符", "wf-0b6c0a9e-0f0e-4f4f-9a9a-0123456789ab:extra"],
    ["大写入（十万字符同前缀）", `wf-${"a".repeat(100_000)}`],
    ["大写入（无前缀大串）", "a".repeat(100_000)],
    ["有效 id + 大写入后缀", `${VALID_ID}${"a".repeat(100_000)}`],
    ["有效 id 后接 hex 延展", `${VALID_ID}deadbeef`],
  ];

  it.each(invalidIds)("%s → false", (_label, runId) => {
    expect(isWorkflowRunId(runId)).toBe(false);
  });

  it("运行时非字符串输入 fail-closed（不裸 TypeError）", () => {
    const nonStrings: unknown[] = [undefined, null, 42, {}, [], { runId: VALID_ID }];
    for (const value of nonStrings) {
      expect(isWorkflowRunId(value as unknown as string)).toBe(false);
    }
  });
});

// ===== 并入自 input-hash.test.ts（机械合并：test-growth 文件数棘轮）=====
describe("merged:input-hash.test.ts", () => {
// input-hash 单测——agent / effect 两种步骤的输入哈希（设计 §2.2 / I8）。
//
// 断言面 = agentInputHash / effectInputHash 的对外行为：
// - hex sha256 64 字符、同输入稳定；
// - canonical 序列化：字段插入序与嵌套对象键序无关；
// - 只取精确键：model / thinkingLevel 等额外字段不参与哈希；
// - prompt / name / agent / schema 任一变化都改变哈希；
// - undefined 键由 canonical 跳过（缺席 ≡ 显式 undefined）；schema null 是真实值；
// - agent / effect 两个 kind 的哈希互不串（键集不同即不同哈希）。



const HEX64 = /^[0-9a-f]{64}$/;

describe("agentInputHash", () => {
  it("返回 hex sha256（64 字符）且同输入稳定", () => {
    const opts = { prompt: "do work", name: "step-a", agent: "coder", schema: { type: "object" } };
    const first = agentInputHash(opts);
    const second = agentInputHash({ ...opts });
    expect(first).toMatch(HEX64);
    expect(second).toBe(first);
    expect(first).toBe(canonicalJsonHash({
      prompt: "do work",
      name: "step-a",
      agent: "coder",
      schema: { type: "object" },
    }));
  });

  it("canonical：字段插入序与嵌套键序无关", () => {
    const a = agentInputHash({
      prompt: "p",
      name: "n",
      agent: "ag",
      schema: { properties: { b: { type: "string" }, a: { type: "number" } }, type: "object" },
    });
    const b = agentInputHash({
      schema: { type: "object", properties: { a: { type: "number" }, b: { type: "string" } } },
      agent: "ag",
      name: "n",
      prompt: "p",
    });
    expect(a).toBe(b);
  });

  it("只取精确键：model / thinkingLevel 等额外字段不参与哈希", () => {
    const plain = agentInputHash({ prompt: "p", name: "n", agent: "ag" });
    // 变量传递绕过字面量多余属性检查：模拟调用方把整个 opts（含模型字段）传入
    const optsWithExtras = {
      prompt: "p",
      name: "n",
      agent: "ag",
      model: "some/model",
      thinkingLevel: "high",
      reuse: true,
    };
    expect(agentInputHash(optsWithExtras)).toBe(plain);
  });

  it("prompt / name / agent / schema 任一变化都改变哈希", () => {
    const base = { prompt: "p", name: "n", agent: "ag", schema: { type: "object" } };
    const baseHash = agentInputHash(base);
    const variants: Array<{ prompt: string; name: string; agent?: string; schema?: unknown }> = [
      { ...base, prompt: "p2" },
      { ...base, name: "n2" },
      { ...base, agent: "ag2" },
      { ...base, schema: { type: "string" } },
      { ...base, schema: { type: "object", additionalProperties: false } },
    ];
    for (const variant of variants) {
      expect(agentInputHash(variant)).not.toBe(baseHash);
    }
  });

  it("undefined 键跳过：agent / schema 缺席 ≡ 显式 undefined", () => {
    const absent = agentInputHash({ prompt: "p", name: "n" });
    const explicitUndefined = agentInputHash({
      prompt: "p",
      name: "n",
      agent: undefined,
      schema: undefined,
    });
    expect(explicitUndefined).toBe(absent);
    expect(absent).toBe(canonicalJsonHash({ prompt: "p", name: "n" }));
    expect(agentInputHash({ prompt: "p", name: "n", agent: "ag" })).not.toBe(absent);
    expect(agentInputHash({ prompt: "p", name: "n", schema: null })).not.toBe(absent);
  });
});

describe("effectInputHash", () => {
  it("返回 hex sha256 且只取 name / input 两键", () => {
    const hash = effectInputHash({ name: "write-file", input: { path: "a.txt", content: "hi" } });
    expect(hash).toMatch(HEX64);
    expect(hash).toBe(canonicalJsonHash({ name: "write-file", input: { path: "a.txt", content: "hi" } }));
    const optsWithExtras = {
      name: "write-file",
      input: { path: "a.txt", content: "hi" },
      model: "some/model",
      thinkingLevel: "high",
    };
    expect(effectInputHash(optsWithExtras)).toBe(hash);
  });

  it("input 的 canonical 键序无关；name / input 变化改变哈希", () => {
    const a = effectInputHash({ name: "eff", input: { b: 1, a: 2 } });
    const b = effectInputHash({ name: "eff", input: { a: 2, b: 1 } });
    expect(a).toBe(b);
    expect(effectInputHash({ name: "eff2", input: { a: 2, b: 1 } })).not.toBe(a);
    expect(effectInputHash({ name: "eff", input: { a: 3, b: 1 } })).not.toBe(a);
  });

  it("input 为 undefined 时该键跳过（JSON 语义）", () => {
    expect(effectInputHash({ name: "eff", input: undefined })).toBe(canonicalJsonHash({ name: "eff" }));
    expect(effectInputHash({ name: "eff", input: null })).not.toBe(
      effectInputHash({ name: "eff", input: undefined }),
    );
  });
});

describe("agent / effect 两口径不串", () => {
  it("同语义载荷在两种 kind 下产不同哈希（键集不同）", () => {
    const agentHash = agentInputHash({ prompt: "p", name: "n" });
    const effectHash = effectInputHash({ name: "n", input: { prompt: "p" } });
    expect(agentHash).not.toBe(effectHash);
    expect(agentHash).not.toBe(effectInputHash({ name: "n", input: "p" }));
  });
});
})
