/**
 * 回显面脱敏（workflow 存储域唯一实现）。
 *
 * 分工（与 `extensions/universal/base-tool-enhance/src/background/redact.ts` 同一先例）：
 * - **磁盘原文不脱敏**：`<runId>.jsonl` 与 spill 文件是回放依据 + 事后取证源。resume 必须
 *   逐字重建脚本见过的历史步骤结果，一旦写入即不可逆——脱敏后的 `***REDACTED***` 会被
 *   当作真实历史结果回放给脚本（依据失真 = 脚本据此算出错误结论），取证也同时失真。
 * - **只在模型/用户可见的回显面脱敏**：`statusView` 步骤结果、`workflow_control status`
 *   文本、`workflow-result` 通知正文与 `details`（经 delivery-port 写入主会话 JSONL，
 *   跨会话持久）、`session_read` 投影。
 *
 * 为什么写侧不脱敏：`JournalWriter.append` 是所有回放/折叠/对账共用的单一事实源入口，
 * 在它上面脱敏等于让「磁盘事实」与「脚本见过的事实」分叉；回放保真（I6）优先于落盘
 * 清洁度，清洁度只属于回显面。
 *
 * 判定方向一律「宁可多遮」：误遮只损失一行可读性（原文仍在磁盘与取证面），漏遮等于
 * 凭据进入模型上下文。因此长串判定不追求精确熵估计，只做形态判据。
 *
 * 覆盖形态：前缀型 token（`sk-` / `sk-ant-` / `gh*_` / `github_pat_` / `xox*` / `glpat-` /
 * `AIza` / `hf_` / `r8_` / `npm_` / `AKIA`·`ASIA`）、`Bearer <token>`、PEM 私钥块（成对
 * 或截断）、`password=` 类赋值（含引号包裹的 JSON / shell 形态）、已部分遮蔽的
 * `sk-****abcd`（保留的尾字符本身即泄露）、base64 编码的上述形态、长高熵串。
 *
 * 有意不覆盖：纯 hex 长串（git sha / 摘要与用户真实内容同形，误遮让输出不可核对）、
 * URL 内嵌凭据外的路径段、自然语言描述（如「我的密码是 hunter2」——无形态锚点）。
 */

import type { RunLogEntry, Step, StepOutcomeEnvelope, WorkflowRun } from "../domain/types.ts";

/** 遮蔽占位（不含任何原值字符）。 */
export const REDACTED_MASK = "***REDACTED***";

/** 长高熵串最小长度（与 findings F09-1 / base-tool-enhance 口径一致）。 */
const LONG_TOKEN_MIN_LENGTH = 32;
/** base64 长度取模单位。 */
const BASE64_CHUNK_MODULUS = 4;
/** 可解码 base64 显形的最小字符数（过短不判凭据）。 */
const MIN_DECODED_CREDENTIAL_LENGTH = 8;

/** 前缀型 token：前缀保留（类型可辨），值整体遮蔽。`sk-ant-` 必须先于 `sk-`。 */
const PREFIX_TOKEN_SOURCE = "\\b(sk-ant-|sk-|github_pat_|gh[pousr]_|xox[baprs]-|glpat-|AIza|hf_|r8_|npm_|AKIA|ASIA)[A-Za-z0-9_-]{8,}";

/** 已部分遮蔽的 token（`sk-****MASKED`）：可见尾段仍是原值片段，整体遮掉。 */
const MASKED_TOKEN_SOURCE = "\\b(sk-ant-|sk-|github_pat_|gh[pousr]_|xox[baprs]-|glpat-|AIza|hf_)\\*{2,}[A-Za-z0-9_-]*";

/** Authorization 头形态。 */
const BEARER_SOURCE = "\\bBearer\\s+[A-Za-z0-9\\-._~+/]{8,}=*";

/**
 * 赋值型凭据：键名命中 + `=`/`:` 分隔 + 值（JSON/JS 引号、shell 引号、裸值三种形态）。
 *
 * 键名两侧允许任意标识符字符（`db_password` / `clientSecret` / `X-Api-Key`），大小写不敏感；
 * 键名后允许一个闭合引号（JSON `"password": "x"` 形态——引号在分隔符之前）。
 */
const ASSIGNMENT_KEYWORD_SOURCE =
	"[A-Za-z0-9_-]*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|client[_-]?secret|private[_-]?key|authorization|credential)s?";

const ASSIGNMENT_SOURCE = `((?:"[A-Za-z0-9_.-]*${ASSIGNMENT_KEYWORD_SOURCE}["']?|'[A-Za-z0-9_.-]*${ASSIGNMENT_KEYWORD_SOURCE}['"]?|\\b${ASSIGNMENT_KEYWORD_SOURCE})\\s*[=:]\\s*)(?:"(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'|[^\\s,;&"'}]+)`;

/** PEM 私钥块：成对（label 回引）或截断（吃到文本末尾）。 */
const PEM_BLOCK_SOURCE = "-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY-----([\\s\\S]*?)(-----END \\1 PRIVATE KEY-----|$)";

const PREFIX_TOKEN_PATTERN = new RegExp(PREFIX_TOKEN_SOURCE, "g");
const MASKED_TOKEN_PATTERN = new RegExp(MASKED_TOKEN_SOURCE, "g");
const BEARER_PATTERN = new RegExp(BEARER_SOURCE, "gi");
const ASSIGNMENT_PATTERN = new RegExp(ASSIGNMENT_SOURCE, "gi");
const PEM_BLOCK_PATTERN = new RegExp(PEM_BLOCK_SOURCE, "g");

/** base64 候选：只认长度 4 的倍数的标准 base64 串（URL-safe 变体由 `-`/`_` 天然排除）。 */
const BASE64_CANDIDATE_PATTERN = /[A-Za-z0-9+/]{16,}={0,2}/g;

/** 长高熵串候选（base64 字母表 + `=`，不含路径分隔符与标识符连字符）。 */
const LONG_TOKEN_PATTERN = new RegExp(`[A-Za-z0-9+=]{${LONG_TOKEN_MIN_LENGTH},}`, "g");

/** 纯 hex（git sha / 摘要）不判为密钥：用户核对内容时不可误遮。 */
const PURE_HEX_PATTERN = /^[0-9a-fA-F]+$/;

/** 纯数字值不是凭据（`tokenBudget: 12000` 这类配置值不该被遮掉）。 */
const NUMERIC_VALUE_PATTERN = /^-?\d+(?:\.\d+)?$/;

/**
 * 认证方案关键字（`Authentication: Bearer`）：方案名本身不携带凭据，遮掉它会把
 * 「谁在认证」这一可诊断信息一并丢失，且后面的 token 由 Bearer/前缀规则单独遮掉。
 */
const AUTH_SCHEME_WORDS = new Set(["bearer", "basic", "digest", "negotiate", "token"]);

/**
 * 单条文本的脱敏判据（供 base64 解码结果复用）：不含 `g` 标志，避免 `lastIndex` 状态。
 * 只做「形态存在」判定，不做掩码替换。
 */
const SECRET_FORM_PROBES: readonly RegExp[] = [
  new RegExp(PREFIX_TOKEN_SOURCE),
  new RegExp(MASKED_TOKEN_SOURCE),
  new RegExp(BEARER_SOURCE, "i"),
  new RegExp(ASSIGNMENT_SOURCE, "i"),
  new RegExp(PEM_BLOCK_SOURCE),
];

/** 文本是否含任一凭据形态（base64 解码结果的判定入口）。 */
function containsSecretForm(text: string): boolean {
  return SECRET_FORM_PROBES.some((probe) => probe.test(text));
}

/** 长串是否按密钥遮蔽：三字符类齐全才算高熵；纯 hex 不遮。 */
function isHighEntropyLongToken(token: string): boolean {
  if (PURE_HEX_PATTERN.test(token)) return false;
  return /[A-Z]/.test(token) && /[a-z]/.test(token) && /[0-9]/.test(token);
}

/** PEM 块掩码：保留 BEGIN/END 骨架（便于识别类型），body 全遮。 */
function maskPemBlock(label: string, end: string): string {
  return `-----BEGIN ${label}PRIVATE KEY-----${REDACTED_MASK}${end}`;
}

/**
 * base64 编码的凭据：解码后命中任一形态判据 → 整串遮蔽。
 *
 * 只对「可解码为可打印文本」的候选生效——二进制 base64（图片/压缩包）解码后含控制字符，
 * 不当作被编码的凭据，避免把正常产物糊掉。
 */
function maskIfEncodedSecret(token: string): string {
  if (token.length % BASE64_CHUNK_MODULUS !== 0) return token;
  let decoded: string;
  try {
    decoded = Buffer.from(token, "base64").toString("utf8");
  } catch {
    return token;
  }
  if (decoded.length < MIN_DECODED_CREDENTIAL_LENGTH) return token;
  if (!/^[\x20-\x7e\s]+$/.test(decoded)) return token;
  return containsSecretForm(decoded) ? REDACTED_MASK : token;
}

/**
 * 赋值型掩码：保留 `键= / 键:` 与引号形态，值整体替换。
 *
 * 幂等：值已是掩码占位时原样返回（重复调用结果不变）。
 */
function maskAssignment(match: string, keyWithDelimiter: string): string {
  const value = match.slice(keyWithDelimiter.length);
  if (NUMERIC_VALUE_PATTERN.test(value)) return match;
  const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
  const inner = quote === "" ? value : value.slice(1, -1);
  if (inner === REDACTED_MASK) return match;
  if (AUTH_SCHEME_WORDS.has(inner.toLowerCase())) return match;
  return `${keyWithDelimiter}${quote}${REDACTED_MASK}${quote}`;
}

/**
 * 回显面脱敏入口：所有模型/用户可见文本在渲染或投递前经过本函数。
 * 纯函数、无状态、幂等（对已脱敏文本再跑一遍结果不变）。
 */
export function redactSecrets(text: string): string {
  if (text === "") return text;
  let out = text;
  // 已部分遮蔽的形态先处理：通用前缀规则不认 `*`，否则 `sk-****abcd` 会原样穿过。
  // 幂等：已脱敏形态（`sk-***REDACTED***`）原样保留，不再叠一层掩码。
  out = out.replace(MASKED_TOKEN_PATTERN, (match: string, prefix: string) => {
    const visibleTail = match.slice(prefix.length).replace(/^\*+/, "");
    return visibleTail.startsWith("REDACTED") ? match : `${prefix}${REDACTED_MASK}`;
  });
  out = out.replace(PEM_BLOCK_PATTERN, (_match, label: string, _body: string, end: string) => maskPemBlock(label, end));
  out = out.replace(PREFIX_TOKEN_PATTERN, (_match, prefix: string) => `${prefix}${REDACTED_MASK}`);
  out = out.replace(BEARER_PATTERN, `Bearer ${REDACTED_MASK}`);
  out = out.replace(ASSIGNMENT_PATTERN, maskAssignment);
  out = out.replace(BASE64_CANDIDATE_PATTERN, (token: string) => maskIfEncodedSecret(token));
  out = out.replace(LONG_TOKEN_PATTERN, (token: string) => (isHighEntropyLongToken(token) ? REDACTED_MASK : token));
  return out;
}

/** 键名敏感判据（归一化后比对；`X-Api-Key` / `client_secret` / `apiKey` 同族）。 */
const SENSITIVE_KEY_SUFFIXES: readonly string[] = [
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "apikey",
  "accesskey",
  "secretkey",
  "privatekey",
  "credential",
  "authorization",
  "cookie",
];

/** 递归深度上限：脚本结果可能很深，超过上限的子树按不可判定处理（整树遮蔽）。 */
const MAX_ECHO_DEPTH = 12;

/** 键名是否指向凭据（宁可多遮：`skipToken` 这类键也会命中）。 */
function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[_-]/g, "");
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized === suffix || normalized.endsWith(suffix));
}

/** 普通对象判据（自有原型或 null 原型；类实例/Date/Buffer 不深入改写形态）。 */
function isPlainRecord(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 记录级回显投影（`Record<string, unknown>` 形态的入参：脚本 args 等）。 */
function redactEchoRecordEntries(record: Record<string, unknown>, depth: number, seen: WeakSet<object>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (isSensitiveKey(key) && typeof entry !== "number" && typeof entry !== "boolean" && entry !== null) {
      out[key] = REDACTED_MASK;
      continue;
    }
    out[key] = walkEchoValue(entry, depth + 1, seen);
  }
  return out;
}

function walkEchoValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (typeof value !== "object" || value === null) return value;
  if (depth >= MAX_ECHO_DEPTH) return REDACTED_MASK;
  if (seen.has(value)) return REDACTED_MASK;
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map((entry) => walkEchoValue(entry, depth + 1, seen));
    seen.delete(value);
    return out;
  }
  if (!isPlainRecord(value)) {
    seen.delete(value);
    return value;
  }
  const out = redactEchoRecordEntries(value, depth, seen);
  seen.delete(value);
  return out;
}

/**
 * 结构化回显投影：对象/数组递归脱敏，键名敏感的值整体遮蔽。
 *
 * 类型形态保持原样（字符串仍是字符串、数组仍是数组），调用方不需要额外转换即可直接
 * 序列化进 `details` / 通知正文 / status 文本。
 */
export function redactForEcho(value: unknown): unknown {
  return walkEchoValue(value, 0, new WeakSet<object>());
}

/** 步骤信封回显投影（成功信封的 value/rawText、失败信封的 error.message）。 */
function redactStepEnvelopeEcho(envelope: StepOutcomeEnvelope): StepOutcomeEnvelope {
  if (!envelope.ok) {
    return { ...envelope, error: { ...envelope.error, message: redactSecrets(envelope.error.message) } };
  }
  return { ...envelope, value: redactForEcho(envelope.value), rawText: redactSecrets(envelope.rawText) };
}

/**
 * run 视图回显投影（`statusView` / 浮层 / 托盘详情共用）。
 *
 * 只投影回显面，不改磁盘事实：`scriptSource` / `args` / `logs` / 步骤结果 / 终局结果
 * 这五类文本是模型上下文（`workflow_control status` 回吐、`session_read` 读 journal 投影、
 * 通知 details）的实际载体，必须过滤；时间戳/计数/模型名等结构字段原样保留。
 */
export function redactRunViewEcho(view: WorkflowRun): WorkflowRun {
  const steps = new Map<number, Step>();
  for (const [index, step] of view.steps) {
    steps.set(index, {
      ...step,
      ...(step.result !== undefined ? { result: redactStepEnvelopeEcho(step.result) } : {}),
      ...(step.error !== undefined ? { error: redactSecrets(step.error) } : {}),
    });
  }
  return {
    ...view,
    spec: {
      ...view.spec,
      args: redactEchoRecordEntries(view.spec.args, 0, new WeakSet<object>()),
      scriptSource: redactSecrets(view.spec.scriptSource),
    },
    logs: view.logs.map((entry): RunLogEntry => ({ ...entry, message: redactSecrets(entry.message) })),
    steps,
    ...(view.settlement !== undefined
      ? {
        settlement: {
          ...view.settlement,
          ...(view.settlement.result !== undefined ? { result: redactForEcho(view.settlement.result) } : {}),
          ...(view.settlement.error !== undefined ? { error: redactSecrets(view.settlement.error) } : {}),
        },
      }
      : {}),
  };
}
