// spill.test.ts — workflow 结果溢出（spill）持久化面（真文件系统集成门控组）。
//
// 断言面 = 阈值边界（131072 不溢 / 131073 溢）、wf-<runId>-<part>.json 命名（runId 自带
// wf- 前缀 → wf-wf-...）、完整 StepOutcomeEnvelope 回读、sha256 篡改拒绝、绝对路径 /
// `..` 拒绝、part 续号不覆盖、无旁文件、权限 0600/0700、序列化失败零写入。

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  INTEGRATION_TESTS_ENABLED,
  INTEGRATION_TESTS_SKIP_REASON,
} from "../../../../../test-guard/integration-gate.ts";
import type { SpillRef, StepOutcomeEnvelope } from "../domain/types.ts";
import { RunLogStoreError } from "../persistence/run-log-store.ts";
import {
  maxSpillPart,
  parseSpillPart,
  readSpillEnvelope,
  resolveSpillRef,
  SPILL_THRESHOLD_BYTES,
  spillFileName,
  spillOutcomeEnvelope,
} from "../persistence/spill.ts";

const SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : "";

const RUN_ID = "wf-0b6c0a9e-0f0e-4f4f-9a9a-0123456789ab";
const OTHER_RUN_ID = "wf-12345678-90ab-4cde-9f01-234567890abc";
const IS_WIN32 = process.platform === "win32";

let dir: string;
let artifactsDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wf-spill-"));
  artifactsDir = join(dir, "artifacts");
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

function sha256Of(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 构造 JSON UTF-8 字节数恰为 targetBytes 的 ok 信封（纯 ASCII 填充）。 */
function envelopeOfBytes(targetBytes: number): StepOutcomeEnvelope {
  const base = Buffer.byteLength(JSON.stringify({ ok: true, value: "", rawText: "r" }), "utf8");
  const padding = targetBytes - base;
  if (padding < 0) throw new Error(`target too small: ${targetBytes}`);
  return { ok: true, value: "A".repeat(padding), rawText: "r" };
}

function bytesOf(envelope: StepOutcomeEnvelope): Buffer {
  return Buffer.from(JSON.stringify(envelope), "utf8");
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`workflow spill persistence（真文件系统）${SUFFIX}`, () => {
  describe("命名 / 续号锚", () => {
    it("SPILL_THRESHOLD_BYTES = 131072（128 KiB）", () => {
      expect(SPILL_THRESHOLD_BYTES).toBe(131_072);
    });

    it("spillFileName = wf-<runId>-<part>.json（runId 自带 wf- 前缀 → wf-wf-...）", () => {
      expect(RUN_ID.startsWith("wf-")).toBe(true);
      expect(spillFileName(RUN_ID, 1)).toBe(`wf-${RUN_ID}-1.json`);
      expect(spillFileName(RUN_ID, 1).startsWith("wf-wf-")).toBe(true);
      expect(spillFileName(RUN_ID, 12)).toBe(`wf-${RUN_ID}-12.json`);
    });

    it("spillFileName 拒绝非法 runId 与非正整数 part", () => {
      expect(() => spillFileName("../evil", 1)).toThrow(/invalid workflow runId/);
      expect(() => spillFileName("wf2-1700000000000-000000000000", 1)).toThrow(/invalid workflow runId/);
      for (const part of [0, -1, 1.5, Number.NaN]) {
        expect(() => spillFileName(RUN_ID, part), String(part)).toThrow(/positive integer/);
      }
    });

    it("parseSpillPart 按 wf-<runId>- 前缀切片解析正整数（含双 wf 前缀 round-trip）", () => {
      expect(parseSpillPart(spillFileName(RUN_ID, 1), RUN_ID)).toBe(1);
      expect(parseSpillPart(spillFileName(RUN_ID, 37), RUN_ID)).toBe(37);
      expect(parseSpillPart(`/tmp/whatever/${spillFileName(RUN_ID, 4)}`, RUN_ID)).toBe(4);
      expect(parseSpillPart(spillFileName(RUN_ID, 1), OTHER_RUN_ID)).toBeUndefined();
      expect(parseSpillPart(spillFileName(OTHER_RUN_ID, 1), RUN_ID)).toBeUndefined();
      for (const bad of [
        `wf-${RUN_ID}-0.json`,
        `wf-${RUN_ID}--1.json`,
        `wf-${RUN_ID}-1.5.json`,
        `wf-${RUN_ID}-01.json`,
        `wf-${RUN_ID}-abc.json`,
        `wf-${RUN_ID}-1.txt`,
        "random.json",
      ]) {
        expect(parseSpillPart(bad, RUN_ID), bad).toBeUndefined();
      }
    });

    it("maxSpillPart 取最高 part（无 ref / 外来 ref / 非法形态 → 0）", () => {
      expect(maxSpillPart(RUN_ID, [])).toBe(0);
      const refs: SpillRef[] = [
        { ref: spillFileName(RUN_ID, 2), sha256: "ab".repeat(32) },
        { ref: spillFileName(RUN_ID, 9), sha256: "ab".repeat(32) },
        { ref: spillFileName(OTHER_RUN_ID, 100), sha256: "ab".repeat(32) },
        { ref: "not-a-spill.json", sha256: "ab".repeat(32) },
      ];
      expect(maxSpillPart(RUN_ID, refs)).toBe(9);
      expect(maxSpillPart(RUN_ID, [spillFileName(RUN_ID, 3), spillFileName(RUN_ID, 5)])).toBe(5);
      expect(maxSpillPart(RUN_ID, [spillFileName(OTHER_RUN_ID, 7)])).toBe(0);
    });
  });

  describe("spillOutcomeEnvelope / readSpillEnvelope", () => {
    it("阈值边界：恰好 131072 字节不溢（undefined，零副作用）", () => {
      const envelope = envelopeOfBytes(SPILL_THRESHOLD_BYTES);
      expect(bytesOf(envelope).byteLength).toBe(SPILL_THRESHOLD_BYTES);
      expect(spillOutcomeEnvelope(envelope, { artifactsDir, runId: RUN_ID, part: 1 })).toBeUndefined();
      expect(existsSync(artifactsDir)).toBe(false);
    });

    it("阈值边界：131073 字节溢出（ref / 64 位 hex sha256 / 实际字节摘要一致）", () => {
      const envelope = envelopeOfBytes(SPILL_THRESHOLD_BYTES + 1);
      expect(bytesOf(envelope).byteLength).toBe(SPILL_THRESHOLD_BYTES + 1);
      const spill = spillOutcomeEnvelope(envelope, { artifactsDir, runId: RUN_ID, part: 1 });
      expect(spill).toBeDefined();
      const ref = spill as SpillRef;
      expect(ref.ref).toBe(spillFileName(RUN_ID, 1));
      expect(ref.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(ref.sha256).toBe(sha256Of(readFileSync(join(artifactsDir, ref.ref))));
    });

    it("完整 StepOutcomeEnvelope 落盘并原样读回（ok:true）", () => {
      const envelope: StepOutcomeEnvelope = {
        ok: true,
        value: { payload: "A".repeat(140_000), nested: { n: 7, arr: [1, 2, 3] } },
        rawText: "raw-text-complete",
      };
      const spill = spillOutcomeEnvelope(envelope, { artifactsDir, runId: RUN_ID, part: 1 }) as SpillRef;
      expect(spill).toBeDefined();
      expect(readSpillEnvelope(spill, artifactsDir)).toEqual(envelope);
    });

    it("完整 StepOutcomeEnvelope 落盘并原样读回（ok:false）", () => {
      const envelope: StepOutcomeEnvelope = {
        ok: false,
        error: { code: "agent_failed", message: "E".repeat(140_000) },
      };
      const spill = spillOutcomeEnvelope(envelope, { artifactsDir, runId: RUN_ID, part: 2 }) as SpillRef;
      expect(spill).toBeDefined();
      expect(readSpillEnvelope(spill, artifactsDir)).toEqual(envelope);
    });

    it("无旁文件：artifacts 目录只含 spill 文件；文件 0600 / 目录 0700", () => {
      const envelope = envelopeOfBytes(SPILL_THRESHOLD_BYTES + 10);
      const spill = spillOutcomeEnvelope(envelope, { artifactsDir, runId: RUN_ID, part: 1 }) as SpillRef;
      expect(readdirSync(artifactsDir)).toEqual([spill.ref]);
      if (!IS_WIN32) {
        expect(statSync(join(artifactsDir, spill.ref)).mode & 0o777).toBe(0o600);
        expect(statSync(artifactsDir).mode & 0o777).toBe(0o700);
      }
    });

    it("part 续号：写 part 2 不覆盖 part 1（两代文件并存且各自可读回）", () => {
      const first: StepOutcomeEnvelope = { ok: true, value: `first-${"A".repeat(140_000)}`, rawText: "1" };
      const second: StepOutcomeEnvelope = { ok: true, value: `second-${"B".repeat(140_000)}`, rawText: "2" };
      const spill1 = spillOutcomeEnvelope(first, { artifactsDir, runId: RUN_ID, part: 1 }) as SpillRef;
      const spill2 = spillOutcomeEnvelope(second, { artifactsDir, runId: RUN_ID, part: 2 }) as SpillRef;
      expect(spill1.ref).not.toBe(spill2.ref);
      expect(maxSpillPart(RUN_ID, [spill1]) + 1).toBe(2);
      expect(spill2.ref).toBe(spillFileName(RUN_ID, maxSpillPart(RUN_ID, [spill1]) + 1));
      expect(maxSpillPart(RUN_ID, [spill1, spill2])).toBe(2);
      expect(parseSpillPart(spill1.ref, RUN_ID)).toBe(1);
      expect(parseSpillPart(spill2.ref, RUN_ID)).toBe(2);
      expect(readSpillEnvelope(spill1, artifactsDir)).toEqual(first);
      expect(readSpillEnvelope(spill2, artifactsDir)).toEqual(second);
      expect(readdirSync(artifactsDir).sort()).toEqual([spill1.ref, spill2.ref].sort());
    });

    it("序列化失败（BigInt）→ not_serializable 且零写入", () => {
      const envelope = {
        ok: true,
        value: { big: 1n, pad: "A".repeat(140_000) },
        rawText: "r",
      } as unknown as StepOutcomeEnvelope;
      const err = captureError(() => spillOutcomeEnvelope(envelope, { artifactsDir, runId: RUN_ID, part: 1 }));
      expect(err.kind).toBe("not_serializable");
      expect(existsSync(artifactsDir)).toBe(false);
    });

    it("spill 内容被改写（sha256 失配）→ mid_corruption 硬拒", () => {
      const envelope = envelopeOfBytes(SPILL_THRESHOLD_BYTES + 100);
      const spill = spillOutcomeEnvelope(envelope, { artifactsDir, runId: RUN_ID, part: 1 }) as SpillRef;
      const filePath = join(artifactsDir, spill.ref);
      writeFileSync(filePath, `${JSON.stringify({ ok: true, value: "TAMPERED", rawText: "x" })}\n`, "utf8");
      const err = captureError(() => readSpillEnvelope(spill, artifactsDir));
      expect(err.kind).toBe("mid_corruption");
      expect(err.message).toContain(spill.sha256);
      expect(err.message).toContain(filePath);
    });

    it("事件内 sha256 记录错误 → mid_corruption（即使文件本身完好）", () => {
      const envelope = envelopeOfBytes(SPILL_THRESHOLD_BYTES + 100);
      const spill = spillOutcomeEnvelope(envelope, { artifactsDir, runId: RUN_ID, part: 1 }) as SpillRef;
      const wrong: SpillRef = { ref: spill.ref, sha256: "f".repeat(64) };
      expect(captureError(() => readSpillEnvelope(wrong, artifactsDir)).kind).toBe("mid_corruption");
    });

    it("摘要匹配但内容非法 JSON → mid_corruption", () => {
      mkdirSync(artifactsDir, { recursive: true });
      const bytes = Buffer.from("{not json", "utf8");
      writeFileSync(join(artifactsDir, "broken.json"), bytes);
      const spill: SpillRef = { ref: "broken.json", sha256: sha256Of(bytes) };
      expect(captureError(() => readSpillEnvelope(spill, artifactsDir)).kind).toBe("mid_corruption");
    });

    it("摘要匹配但信封形状非法 → invalid_envelope", () => {
      mkdirSync(artifactsDir, { recursive: true });
      const badShapes = [
        { ok: true, rawText: "missing value" },
        { ok: "yes", value: 1, rawText: "r" },
        { ok: false, error: { code: "x" } },
        { ok: false },
        { value: 1 },
      ];
      badShapes.forEach((shape, index) => {
        const name = `bad-${index}.json`;
        const bytes = Buffer.from(JSON.stringify(shape), "utf8");
        writeFileSync(join(artifactsDir, name), bytes);
        const spill: SpillRef = { ref: name, sha256: sha256Of(bytes) };
        expect(captureError(() => readSpillEnvelope(spill, artifactsDir)).kind, name).toBe("invalid_envelope");
      });
    });

    it("spill 文件缺失 → missing；路径是目录 → not_regular_file", () => {
      const missing: SpillRef = { ref: spillFileName(RUN_ID, 1), sha256: "a".repeat(64) };
      expect(captureError(() => readSpillEnvelope(missing, artifactsDir)).kind).toBe("missing");

      mkdirSync(join(artifactsDir, missing.ref), { recursive: true });
      expect(captureError(() => readSpillEnvelope(missing, artifactsDir)).kind).toBe("not_regular_file");
    });
  });

  describe("resolveSpillRef（只接受相对基名）", () => {
    it("basename 形态解析为 artifacts 目录内绝对路径", () => {
      expect(resolveSpillRef(spillFileName(RUN_ID, 1), artifactsDir)).toBe(
        join(artifactsDir, spillFileName(RUN_ID, 1)),
      );
    });

    it("拒绝绝对路径 / `..` 段 / 分隔符逃逸 / 空串 / 点段", () => {
      const bad = [
        "/etc/passwd",
        join(artifactsDir, "x.json"),
        "../escape.json",
        "..",
        ".",
        "",
        "nested/x.json",
        "nested\\x.json",
        "..\\escape.json",
      ];
      for (const ref of bad) {
        const err = captureError(() => resolveSpillRef(ref, artifactsDir));
        expect(err.kind, ref).toBe("invalid_envelope");
        expect(err.message).toContain("spill ref rejected");
      }
    });
  });
});
