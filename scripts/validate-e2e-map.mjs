#!/usr/bin/env node
/**
 * validate-e2e-map.mjs — docs/testing/e2e-map.json（SSOT）结构校验
 *
 * e2e-map.json 登记全部 e2e 资产与触发范围（消费方 scripts/select-affected-e2e.mjs），
 * 本脚本是登记自身的护栏：结构非法 / 死链 / 幽灵 asset 拦在提交前。
 * pre-commit 在 e2e-map.json / 两脚本 / 其单测变更时触发（install-hooks.sh 段）。
 *
 * 用法：node scripts/validate-e2e-map.mjs
 *
 * 校验项：
 *   - _meta：fields / consumers 非空（schema 自描述完整性）
 *   - id 唯一且格式 E2E-<域>-<两位序号>（域 = 大写字母数字）
 *   - layer / trigger 枚举合法；serial 必须显式 boolean
 *   - scope 非空，每条 glob 可编译（受限文法 <prefix>/** 或精确路径——与
 *     scripts/select-constraints.mjs 同款零依赖匹配语义，minimatch 等价子集）；
 *     精确路径（无 /** 通配）必须磁盘存在（死路径 = on-diff 触发范围失效）
 *   - assets 非空，kind 枚举合法，ref 磁盘真实存在（强校验，防幽灵资产）
 *   - authority 非空且文件存在（剥离 #锚点后按仓库根解析）
 *   - ci（可选）：对象，runnable 显式 boolean；runnable=false 必须带非空
 *     skipReason（CI 执行消费者据此跳过，跳过不得静默），runnable=true 不得带
 *     skipReason（自相矛盾）
 *   - run 命令 env 口径（v0.13.8 发布线 CI 实证的空洞绿拦截面）：凡 CI 可执行规则
 *     的 run 命令含 vitest 调用，其目标（文件精确 / 目录前缀，在 `cd <池包>` 或
 *     `--filter <池包>` 圈定的 scope 内解析）命中 test-guard/integration-fs-pool.json
 *     登记时必须带 TAIJI_TEST_INTEGRATION=1——env 关闭时池文件被 FS_POOL_EXCLUDE
 *     排除 = 0 收集，命令 exit 1 空洞快败（CI e2e-on-diff job 四轮修复的失败形态）。
 *     匹配语义与判定数据单源 = 登记表本身（禁在 bash 侧复刻第二份事实源）。
 *
 * 退出码：0 成功 / 2 校验失败（含 JSON 解析失败）
 *
 * 校验函数全部导出（errors 数组参数化——无模块级共享可变状态），
 * main 经 isMain guard 只在直接执行时运行，被测试 import 时不触发 process.exit。
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const JSON_PATH = join(REPO_ROOT, "docs/testing/e2e-map.json");
const POOL_REGISTRY_PATH = join(REPO_ROOT, "test-guard/integration-fs-pool.json");

const LAYERS = ["L1", "L2", "L2.5", "L3"];
const TRIGGERS = ["on-diff", "always", "on-release", "on-pi-bump"];
const ASSET_KINDS = ["spec", "script", "probe", "harness"];
// 与 validate-constraints.mjs 的 scope 文法一致：<prefix>/** 前缀通配或精确路径
const SCOPE_GLOB_RE = /^[\w./-]+(\/\*\*)?$/;
const ID_RE = /^E2E-[A-Z0-9]+-\d{2}$/;

// ---------- 结构校验 ----------

export function validateMeta(data, errors) {
  const meta = data?._meta;
  if (!meta || typeof meta !== "object") {
    errors.push("_meta 缺失（fields 语义说明 + consumers 列表是登记表自描述的最低要求）");
    return;
  }
  if (!meta.fields || typeof meta.fields !== "object" || Object.keys(meta.fields).length === 0) {
    errors.push("_meta.fields 为空（每个 rule 字段的语义必须登记）");
  }
  if (!Array.isArray(meta.consumers) || meta.consumers.length === 0) {
    errors.push("_meta.consumers 为空（消费方清单必须登记）");
  }
}

export function validateId(rule, seenIds, at, errors) {
  if (!rule.id || !ID_RE.test(rule.id)) errors.push(`id 格式非法（期望 E2E-<域>-<两位序号>）: ${at}`);
  if (seenIds.has(rule.id)) errors.push(`id 重复: ${rule.id}`);
  seenIds.add(rule.id);
}

export function validateLayer(rule, at, errors) {
  if (!LAYERS.includes(rule.layer)) errors.push(`${at}: layer 非法 "${rule.layer}"（合法值 ${LAYERS.join(" | ")}）`);
}

export function validateTrigger(rule, at, errors) {
  if (!TRIGGERS.includes(rule.trigger)) errors.push(`${at}: trigger 非法 "${rule.trigger}"（合法值 ${TRIGGERS.join(" | ")}）`);
}

export function validateSerial(rule, at, errors) {
  if (typeof rule.serial !== "boolean") errors.push(`${at}: serial 必须显式 boolean`);
}

export function validateScope(rule, at, errors) {
  if (!Array.isArray(rule.scope) || rule.scope.length === 0) {
    errors.push(`${at}: scope 为空`);
    return;
  }
  for (const s of rule.scope) {
    if (typeof s !== "string" || !SCOPE_GLOB_RE.test(s)) {
      errors.push(`${at}: scope 非法 glob "${s}"（只支持 <prefix>/** 或精确路径，字符集 [\\w./-]）`);
      continue;
    }
    if (!s.endsWith("/**") && !existsSync(join(REPO_ROOT, s))) {
      errors.push(
        `${at}: scope 精确路径磁盘不存在: ${s}（文件已删/改名——换成现行载体或删除该条，` +
          `否则 on-diff 触发范围失效）`,
      );
    }
  }
}

export function validateAssets(rule, at, errors) {
  if (!Array.isArray(rule.assets) || rule.assets.length === 0) {
    errors.push(`${at}: assets 为空`);
    return;
  }
  for (const a of rule.assets) {
    if (!a || !ASSET_KINDS.includes(a.kind)) {
      errors.push(`${at}: asset kind 非法 "${a?.kind}"（合法值 ${ASSET_KINDS.join(" | ")}）`);
      continue;
    }
    if (!a.ref || typeof a.ref !== "string") {
      errors.push(`${at}: asset ref 缺失（kind=${a.kind}）`);
      continue;
    }
    if (a.ref.includes("#") || a.ref.startsWith("/")) {
      errors.push(`${at}: asset ref 必须是仓库相对路径: ${a.ref}`);
      continue;
    }
    if (!existsSync(join(REPO_ROOT, a.ref))) {
      errors.push(`${at}: asset 磁盘不存在: ${a.ref}`);
    }
  }
}

export function validateAuthority(rule, at, errors) {
  if (!rule.authority || typeof rule.authority !== "string") {
    errors.push(`${at}: authority 缺失（权威文档锚点必填）`);
    return;
  }
  const path = rule.authority.split("#")[0];
  if (!path || !existsSync(join(REPO_ROOT, path))) {
    errors.push(`${at}: authority 文件不存在: ${rule.authority}`);
  }
}

export function validateCi(rule, at, errors) {
  if (rule.ci === undefined) return;
  const ci = rule.ci;
  if (!ci || typeof ci !== "object" || Array.isArray(ci)) {
    errors.push(`${at}: ci 须为对象 {runnable, skipReason}`);
    return;
  }
  if (typeof ci.runnable !== "boolean") errors.push(`${at}: ci.runnable 必须显式 boolean`);
  if (ci.runnable === false) {
    if (typeof ci.skipReason !== "string" || ci.skipReason.trim() === "") {
      errors.push(`${at}: ci.runnable=false 必须给非空 skipReason（CI 跳过不得静默）`);
    }
  } else if (ci.skipReason !== undefined) {
    errors.push(`${at}: ci.runnable=true 时不应登记 skipReason（自相矛盾：可跑却写了跳过理由）`);
  }
}

// ---------- run 命令 env 口径检查（C1） ----------

/**
 * env 前缀判定：TAIJI_TEST_INTEGRATION=1（或 =true）。左边界 = 非词字符即可——
 * run 字段存在「前置：…。执行：<命令>」散文+命令混合形态，前缀可能紧跟全角
 * 冒号等标点；禁止把判定收窄到 ASCII 空白边界（E2E-INTEG-35 首跑实证）。
 */
const ENV_PREFIX_RE = /(?<![\w=.])TAIJI_TEST_INTEGRATION=(?:1|true)(?![\w=])/;
/** 消费下一个 token 的 vitest 旗标（其值可能是含 / 的路径形态，不属收集目标）。 */
const VALUE_FLAGS = new Set(["--config", "-c", "--reporter", "--outputFile", "--dir", "--root"]);
const FILE_LIKE_RE = /\.(m|c)?[jt]sx?$/;

/**
 * 从 run 命令解析 vitest 收集目标与 env 口径。
 * 目标 = `vitest run` 之后的路径形 token（含 / 或测试文件后缀）；遇 &&/||/;/| 或
 * `--` 截断（后续属其他命令段或纯旗标过滤语义，无收集目标）。
 */
export function extractVitestRunTargets(run) {
  const hasEnv = ENV_PREFIX_RE.test(run);
  const m = /\bvitest\s+run\b/.exec(run);
  if (!m) return { hasVitest: false, hasEnv, targets: [] };
  const tokens = run.slice(m.index + m[0].length).trim().split(/\s+/).filter(Boolean);
  const targets = [];
  let skipNext = false;
  for (const tok of tokens) {
    if (skipNext) { skipNext = false; continue; }
    if (tok === "&&" || tok === "||" || tok === ";" || tok === "|" || tok === "--") break;
    if (tok.startsWith("-")) {
      if (VALUE_FLAGS.has(tok)) skipNext = true;
      continue;
    }
    if (tok.includes("/") || FILE_LIKE_RE.test(tok)) targets.push(tok);
  }
  return { hasVitest: true, hasEnv, targets };
}

/**
 * 解析 run 命令的池包 scope：`cd <dir>` 形态（dir 精确命中池包键）与
 * `--filter <arg>` 形态（arg 为池包键，或 @scope/name 与裸名按池包目录 basename
 * 收敛——workspace 包名后缀 == 目录名是登记表自身的既有形态，不另立映射表）。
 */
export function resolveScopes(run, pkgs) {
  const scopes = new Set();
  for (const m of run.matchAll(/(?:^|[\s;&(])cd\s+(\S+)/g)) {
    if (pkgs[m[1]]) scopes.add(m[1]);
  }
  for (const m of run.matchAll(/--filter[= ](\S+)/g)) {
    const arg = m[1];
    if (pkgs[arg]) { scopes.add(arg); continue; }
    const base = arg.startsWith("@") ? arg.split("/").pop() : arg;
    for (const dir of Object.keys(pkgs)) {
      if (dir.split("/").pop() === base) scopes.add(dir);
    }
  }
  return scopes;
}

/** 单个池包登记表内的 token 匹配：文件精确优先，目录前缀展开（v0.13.8 发布线实战
 *  校准：目录 token 前缀匹配是当时的漏网形态）。返回 null = 未命中。 */
function matchPoolEntries(token, entries) {
  const exact = entries.find((e) => e === token);
  const under = exact ? null : entries.find((e) => e.startsWith(token + "/"));
  if (exact || under) return { poolPath: exact ?? under, kind: exact ? "file" : "dir" };
  return null;
}

/** 仓库相对路径 token（"packages/" 前缀）：跨全部池包对账（拆自 resolvePoolHits）。 */
function matchRepoRelativeToken(token, pkgs) {
  for (const [dir, entries] of Object.entries(pkgs)) {
    if (!token.startsWith(dir + "/")) continue;
    const m = matchPoolEntries(token.slice(dir.length + 1), entries);
    if (m) return { token, poolPath: `${dir}/${m.poolPath}`, kind: m.kind };
  }
  return null;
}

/** 包相对路径 token：只在 scope 圈定的池包内对账（拆自 resolvePoolHits）。 */
function matchScopedToken(token, scopes, pkgs) {
  for (const dir of scopes) {
    const m = matchPoolEntries(token, pkgs[dir] ?? []);
    if (m) return { token, poolPath: `${dir}/${m.poolPath}`, kind: m.kind };
  }
  return null;
}

/**
 * 目标 × 池登记命中判定。targets 含 "packages/" 前缀 = 仓库相对路径（跨全部池包
 * 对账）；否则为包相对路径，只在 scope 圈定的池包内对账。判定子步骤 =
 * matchRepoRelativeToken / matchScopedToken（→ matchPoolEntries）；每 token 取
 * 首个命中池包（与原 break 语义一致）。
 */
export function resolvePoolHits(targets, scopes, pkgs) {
  const hits = [];
  for (const token of targets) {
    const m = token.startsWith("packages/")
      ? matchRepoRelativeToken(token, pkgs)
      : matchScopedToken(token, scopes, pkgs);
    if (m) hits.push(m);
  }
  return hits;
}

/** scope 内包相对目标 × 池登记：命中且命令未带 env → 红一条可操作错误。 */
export function validateRunEnvConsistency(rule, at, errors, poolDeps) {
  if (!poolDeps || typeof poolDeps !== "object") {
    errors.push(`${at}: 池登记表未注入（env 口径检查缺判定数据）——调用方必须传 loadPoolRegistry() 结果`);
    return;
  }
  if (poolDeps.error) {
    errors.push(`${at}: ${poolDeps.error}`);
    return;
  }
  const run = rule.run ?? "";
  if (!/vitest/.test(run)) return;
  if (rule.ci?.runnable === false) return;
  const { hasVitest, hasEnv, targets } = extractVitestRunTargets(run);
  if (!hasVitest || hasEnv || targets.length === 0) return;
  const hits = resolvePoolHits(targets, resolveScopes(run, poolDeps.pkgs), poolDeps.pkgs);
  if (hits.length === 0) return;
  const detail = hits
    .map((h) => `${h.poolPath}${h.kind === "dir" ? "（目录前缀）" : ""}`)
    .join("、");
  errors.push(
    `${at}: run 命令的 vitest 目标命中集成池登记但未带 TAIJI_TEST_INTEGRATION=1——` +
      `env 关闭时池文件被排除即 0 收集（空洞绿/快败）。命中：${detail}。恢复：给 run 命令加 ` +
      `TAIJI_TEST_INTEGRATION=1 前缀；目标不该入池则改测试文件本身（登记表唯一同源 = ` +
      `scripts/integration-fs-pool-scan.mjs，禁手改登记）`,
  );
}

/** 读集成池登记表为 env 口径检查的判定数据（结构非法/读取失败 = fail-strict 出声）。 */
export function loadPoolRegistry() {
  let raw;
  try {
    raw = JSON.parse(readFileSync(POOL_REGISTRY_PATH, "utf-8"));
  } catch (err) {
    return {
      error: `集成池登记表读取失败：test-guard/integration-fs-pool.json（${err instanceof Error ? err.message : String(err)}）` +
        "。恢复：node scripts/gen-integration-fs-pool.mjs 重新生成后重跑",
    };
  }
  if (!raw?.packages || typeof raw.packages !== "object" || Array.isArray(raw.packages)) {
    return {
      error: "集成池登记表结构非法（缺 packages 对象）。恢复：node scripts/gen-integration-fs-pool.mjs 重新生成后重跑",
    };
  }
  return { pkgs: raw.packages };
}

/** 校验整张登记表，返回错误清单（空数组 = 通过）。poolDeps = loadPoolRegistry() 结果。 */
export function validate(data, poolDeps) {
  const errors = [];
  validateMeta(data, errors);

  const rules = data?.rules;
  if (!Array.isArray(rules) || rules.length === 0) errors.push("rules 为空数组");

  const seenIds = new Set();
  for (const rule of rules ?? []) {
    const at = rule.id || "(missing id)";
    validateId(rule, seenIds, at, errors);
    if (!rule.summary) errors.push(`${at}: summary 缺失`);
    if (!rule.run) errors.push(`${at}: run（可运行命令）缺失`);
    if (!rule.owner) errors.push(`${at}: owner 缺失`);
    validateLayer(rule, at, errors);
    validateTrigger(rule, at, errors);
    validateSerial(rule, at, errors);
    validateScope(rule, at, errors);
    validateAssets(rule, at, errors);
    validateAuthority(rule, at, errors);
    validateCi(rule, at, errors);
    if (rule.note !== undefined && typeof rule.note !== "string") errors.push(`${at}: note 须为字符串`);
    if (rule.run) validateRunEnvConsistency(rule, at, errors, poolDeps);
  }
  return errors;
}

// ---------- main ----------

function main() {
  let data;
  try {
    data = JSON.parse(readFileSync(JSON_PATH, "utf-8"));
  } catch (err) {
    console.error(`[validate-e2e-map] e2e-map.json 解析失败：${JSON_PATH}`);
    console.error(`  原因：${err instanceof Error ? err.message : String(err)}`);
    console.error("  恢复动作：修复 docs/testing/e2e-map.json 的 JSON 语法后重跑 node scripts/validate-e2e-map.mjs");
    process.exit(2);
  }
  const errors = validate(data, loadPoolRegistry());

  if (errors.length > 0) {
    console.error(`[validate-e2e-map] 结构校验失败（${errors.length} 处）：`);
    for (const e of errors) console.error(`  - ${e}`);
    console.error("  恢复动作：按上方明细修正 docs/testing/e2e-map.json 后重跑 node scripts/validate-e2e-map.mjs");
    process.exit(2);
  }
  console.log(`[validate-e2e-map] OK：${data.rules.length} 条 rule，结构校验通过（asset 引用磁盘存在）`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(join(process.argv[1])).href;
if (isMain) main();
