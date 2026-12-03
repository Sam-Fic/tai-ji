// src/config-value-template.ts
//
// 配置值模板语法的纯解析器（零依赖、零 IO、零进程状态）：pi 凭据 / 请求头配置值里的
// `$ENV_VAR`、`${ENV_VAR}` 引用，`$$` / `$!` 转义对，其余字面量。
//
// 语义权威 = pi 实装 @earendil-works/pi-coding-agent dist/core/resolve-config-value.js
// parseConfigValueTemplate / resolveTemplate / getTemplateEnvVarNames（逐分支镜像）。
//
// 为什么是单源：taiji 侧有两处消费同一套语法——runtime 凭据 resolver 的模板展开（解析 +
// 取值，判「实例凭据是否已配置」）与 buildPiOutboundEnv 的引用名收集（只取引用名，实例
// 凭据引用的环境变量按名单放行给 pi 子进程，由 pi 侧展开）。两处各自解析时，语法一旦
// 漂移就会出现「resolver 判已配置、pi 子进程却收不到该变量」的静默鉴权失败。放在本包：
// resolver 所在的 runtime 依赖本包，而本包零生产依赖（tsup 无 noExternal，产物自包含），
// 是两侧都能到达的最低层。
//
// command 形态（`!` 前缀）不是模板：引用名为空（pi 同语义——command 不引用环境变量）。
// 是否执行 command 不归本模块（本模块零副作用，不执行任何命令）。

/** 模板片段：字面量，或一个环境变量引用。相邻字面量在解析期合并（pi appendLiteral 同款）。 */
export type ConfigValueTemplatePart =
  | { type: "literal"; value: string }
  | { type: "env"; name: string };

/** `${NAME}` 花括号形态里合法的变量名。 */
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** `$NAME` 裸形态的变量名前缀（取到首个非法字符为止）。 */
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
/** `$` 之后的转义对与 `${` 都是 2 个字符。 */
const DOLLAR_PREFIX_LENGTH = 2;

function appendLiteral(parts: ConfigValueTemplatePart[], value: string): void {
  if (!value) return;
  const previous = parts[parts.length - 1];
  if (previous !== undefined && previous.type === "literal") {
    previous.value += value;
    return;
  }
  parts.push({ type: "literal", value });
}

/**
 * 模板 → 片段序列。逐分支对应 pi resolve-config-value.js parseConfigValueTemplate：
 * `$$` / `$!` 是转义的字面量；`${` 找不到 `}` 或名字非法时整段按字面量；`$` 后跟合法
 * 变量名前缀即引用；其余 `$` 是字面量。
 */
export function parseConfigValueTemplate(template: string): ConfigValueTemplatePart[] {
  const parts: ConfigValueTemplatePart[] = [];
  let index = 0;
  while (index < template.length) {
    const dollarIndex = template.indexOf("$", index);
    if (dollarIndex < 0) {
      appendLiteral(parts, template.slice(index));
      break;
    }
    appendLiteral(parts, template.slice(index, dollarIndex));
    const nextChar = template[dollarIndex + 1];
    if (nextChar === "$" || nextChar === "!") {
      appendLiteral(parts, nextChar);
      index = dollarIndex + DOLLAR_PREFIX_LENGTH;
      continue;
    }
    if (nextChar === "{") {
      const endIndex = template.indexOf("}", dollarIndex + DOLLAR_PREFIX_LENGTH);
      if (endIndex < 0) {
        appendLiteral(parts, "$");
        index = dollarIndex + 1;
        continue;
      }
      const name = template.slice(dollarIndex + DOLLAR_PREFIX_LENGTH, endIndex);
      if (ENV_VAR_NAME_RE.test(name)) {
        parts.push({ type: "env", name });
      } else {
        appendLiteral(parts, template.slice(dollarIndex, endIndex + 1));
      }
      index = endIndex + 1;
      continue;
    }
    const match = template.slice(dollarIndex + 1).match(ENV_VAR_NAME_PREFIX_RE);
    if (match) {
      parts.push({ type: "env", name: match[0] });
      index = dollarIndex + 1 + match[0].length;
      continue;
    }
    appendLiteral(parts, "$");
    index = dollarIndex + 1;
  }
  return parts;
}

/**
 * 模板展开（pi resolveTemplate 同语义）：任一引用取不到值 → 整值 undefined（凭据不可用，
 * 不产出半截值）。readEnv = 取值函数（调用方决定环境来源）。
 */
export function resolveConfigValueTemplate(
  parts: readonly ConfigValueTemplatePart[],
  readEnv: (name: string) => string | undefined,
): string | undefined {
  let resolved = "";
  for (const part of parts) {
    if (part.type === "literal") {
      resolved += part.value;
      continue;
    }
    const value = readEnv(part.name);
    if (value === undefined) return undefined;
    resolved += value;
  }
  return resolved;
}

/**
 * command 形态判定（pi isCommandConfigValue 镜像）：`!` 前缀的配置值是待执行的命令，不是
 * 模板——不引用环境变量。本模块只做判定，不执行命令。
 */
export function isCommandConfigValue(config: unknown): config is string {
  return typeof config === "string" && config.startsWith("!");
}

/** 模板引用的环境变量名（去重，按首次出现顺序；pi getTemplateEnvVarNames 同语义）。 */
export function collectConfigValueEnvNames(template: string): string[] {
  // pi getConfigValueEnvVarNames 同语义：command 形态不是模板，零引用名
  if (isCommandConfigValue(template)) return [];
  const names: string[] = [];
  for (const part of parseConfigValueTemplate(template)) {
    if (part.type === "env" && !names.includes(part.name)) names.push(part.name);
  }
  return names;
}

/**
 * provider-instances.json 解析结果 → 实例凭据配置值引用的环境变量名。
 *
 * 取每个启用实例的 apiKey 与 headers 值（两者 pi 都按同一套配置值语法解析：apiKey 经
 * composeApiKeyAuth，headers 经 resolveHeadersOrThrow）。停用实例不注册进 pi，不取。
 * 形态不符的条目 / 字段跳过不抛——损坏的可见信号归 runtime instancesCorrupted 与 pi 侧
 * 实例桥，这里只回答「哪些变量名被引用」，值由调用方另行取。
 */
export function instanceCredentialEnvNames(parsedInstancesFile: unknown): Set<string> {
  const names = new Set<string>();
  if (typeof parsedInstancesFile !== "object" || parsedInstancesFile === null) return names;
  const instances = (parsedInstancesFile as { instances?: unknown }).instances;
  if (!Array.isArray(instances)) return names;
  for (const entry of instances) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as { enabled?: unknown; apiKey?: unknown; headers?: unknown };
    if (record.enabled === false) continue;
    if (typeof record.apiKey === "string") {
      for (const name of collectConfigValueEnvNames(record.apiKey)) names.add(name);
    }
    if (typeof record.headers === "object" && record.headers !== null && !Array.isArray(record.headers)) {
      for (const headerValue of Object.values(record.headers as Record<string, unknown>)) {
        if (typeof headerValue !== "string") continue;
        for (const name of collectConfigValueEnvNames(headerValue)) names.add(name);
      }
    }
  }
  return names;
}
