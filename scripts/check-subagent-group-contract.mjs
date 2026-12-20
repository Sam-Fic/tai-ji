#!/usr/bin/env node
// scripts/check-subagent-group-contract.mjs
//
// subagent 组身份（groupId）登记表机器检查——[subagent-domain-redesign]。
//
// 设计基线：.tmp/subagent-domain-redesign-plan.md §5.1（实体表 + 不变量 G1/G2 +
// 持久化载体表）/ §7 门禁行（本脚本即该行的落位形态；M1 首批落登记表，M2 起随行为
// 落地扩登记）。
//
// 现行契约（M2 已接行为）：groupId 是「登记表内单源流转」字段——只允许出现在
// 登记表列出的四处声明域（identity / 事件 / manifest / 读模型）及其单源管线透传位；
// 行为面消费（组通知 / 静默漏斗 / tracker 判定 / list 过滤）必须经这些登记位流转。
// 任何登记表外的出现（新的声明、新的消费点、散落的字面量）即红——把「组身份单源」
// 从口头承诺变成机器判定；新增消费点必须显式扩登记表（每条带 why），评审面收敛到
// 一次登记 diff。
//
// 检查语义：
//   R1 白名单出现域：扫描根（subagent-core / shared / runtime session 投影 / extensions
//      源码）内任何含 `groupId` 标识符的源文件必须在登记表（DECLARATION_SITES ∪
//      PLUMBING_SITES）内；测试夹具文件豁免（fixture 不是声明也不是消费，同
//      check-system-notice-contract 的 SKIP_SUFFIXES 惯例）。
//   R2 声明位锚点：四处声明域逐条验证声明仍存在且形态 = 单值可选 string
//      （`groupId?: string` 或 `groupId: string | undefined`）——不变量 G2「一个
//      subagent 至多属一组」的可判定形态：单值字段；数组/映射/集合形态（多组）
//      一律不匹配声明正则即红。
//   R3 G1 写点唯一性（文本级兜底）：`groupId` 的事件写入只允许 buildCreatedEventPayload
//      一处（条件 spread 形态）——created 即创建期，别处落键 = 违反「组身份不可变、
//      只写一次」。管线透传位的读侧 spread / 投影赋值不受本条约束（只拦「写事件」）。
//
// 退出码：0 全绿 / 1 白名单外出现或声明锚点破坏。
// 接线：pre-commit（.githooks/install-hooks.sh，锚点路径 staged 触发，对齐 B0
//       check-rename-freeze 的注册模式）；不设独立 SKIP_* 开关（R1 后惯例，
//       SKIP_ALL_CHECKS 总开关兜底）。
// 自检：node scripts/check-subagent-group-contract.mjs --self-test（引擎正反例）。

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SELF = relative(ROOT, fileURLToPath(import.meta.url)).replaceAll("\\", "/");

// ── 登记表（约定落在代码里：本表即组身份单源契约的现行 SSOT，无平行规约文档）────

/**
 * 四处声明域（设计 §5.1 持久化载体表的 M1 落位）。decl 锚 = 声明行判据；
 * singleValue 正则 = G2 单值可判定形态（匹配失败即红）。
 */
const DECLARATION_SITES = [
  {
    id: "identity",
    what: "SubagentState.groupId（创建期身份域，G1 不可变）",
    file: "packages/subagent-core/src/execution/domain/subagent-model.ts",
    decl: "readonly groupId?: string;",
  },
  {
    id: "event",
    what: "SubagentCreatedEvent.groupId（事件，旧事件缺席 = 不成组）",
    file: "packages/subagent-core/src/execution/persistence/subagent-events.ts",
    decl: "groupId?: string;",
  },
  {
    id: "manifest",
    what: "SubagentManifest.groupId（派生索引，可丢可重建，eventsStamp 水位机制不动）",
    file: "packages/subagent-core/src/execution/persistence/manifest-store.ts",
    decl: "groupId?: string;",
  },
  {
    id: "read-model-core-view",
    what: "SubagentView.groupId（core 读模型——fold/manifest 三通道投影透出）",
    file: "packages/subagent-core/src/execution/assembly/types.ts",
    decl: "groupId?: string;",
  },
  {
    id: "read-model-core-item",
    what: "SubagentListItem.groupId（list 侧透传位）",
    file: "packages/subagent-core/src/execution/assembly/types.ts",
    decl: "groupId?: string;",
  },
  {
    id: "read-model-shared",
    what: "Subagent.groupId（shared wire 契约读模型，runtime 投影透出）",
    file: "packages/shared/src/subagent.ts",
    decl: "groupId?: string",
  },
];

/**
 * 单源管线透传位（M1 全量——写事件单点、fold 读入、manifest 双向投影、内存源派生、
 * list 投影、创建参数面、wire 投影）。M1 后新增任何 groupId 出现文件必须登记本表
 * 并附 why；散落消费（读取 groupId 做行为判定）在 M1 是契约违反，直接红。
 */
const PLUMBING_SITES = [
  { file: "packages/subagent-core/src/execution/persistence/subagent-execution.ts", why: "createSubagentState identity 参数面 + 对象构造透传（创建期写点唯一入口）" },
  { file: "packages/subagent-core/src/execution/service/subagent-access.ts", why: "createRegisteredRecord identity 参数面（groupId 形参 → createSubagentState）" },
  { file: "packages/subagent-core/src/execution/service/run-orchestration.ts", why: "deps 接口 createRegisteredRecord 签名（形参面透传）" },
  { file: "packages/subagent-core/src/execution/service/workflow-dispatch.ts", why: "deps 接口 createRegisteredRecord 签名（形参面透传）" },
  { file: "packages/subagent-core/src/execution/subagent-service.ts", why: "deps 装配闭包两处转发（run-orchestration / workflow-dispatch 接线）" },
  { file: "packages/subagent-core/src/execution/persistence/subagent-entry-write.ts", why: "buildCreatedEventPayload 帧载荷条件落键（R3 唯一写点）+ buildAdoptedManifestProjection 收编投影" },
  { file: "packages/subagent-core/src/execution/persistence/subagent-store-rebuild.ts", why: "fold 身份域读入（identityFromFoldSource/identityFromFold）+ buildRecord 落位 + manifest 双向投影 + recordToSubagent 内存源派生" },
  { file: "packages/subagent-core/src/execution/persistence/session-reconstructor.ts", why: "SubagentIdentityFields 类型通道（fold 重建路径载体；entry 解析不产出）" },
  { file: "packages/subagent-core/src/execution/assembly/subagent-actions-core.ts", why: "recordToListItem list 投影透传" },
  { file: "packages/runtime/src/services/session/events-projection-subagent-arbiter.ts", why: "projectV2Subagent wire 投影透出（shared 读模型生产端）" },
  { file: "packages/subagent-core/src/shared/run-vocabulary.ts", why: "GROUP_MAX_MEMBERS 常量定义（§6.1，M2 消费；本批定义+导出+单测锁值）" },
  { file: "packages/subagent-core/src/index.ts", why: "GROUP_MAX_MEMBERS barrel 导出（对齐 SLUG_MAX_LENGTH 导出惯例）" },
  // ── M2 行为批（每条带 why——§7 M2 范围的落点域）──
  { file: "packages/subagent-core/src/execution/domain/group-types.ts", why: "M2 组域叶子：GROUP_ID 常量/指纹（G5）/due 纯函数/边沿词表/collectId 构造——判定可表驱动单测的词汇单源" },
  { file: "packages/subagent-core/src/execution/persistence/group-result-file.ts", why: "M2 交付文件：路径公式（subagent-group-<groupId>-<n>.md）+ 内容装配（行范围）+ 原子写" },
  { file: "packages/subagent-core/src/execution/notify/group-tracker.ts", why: "M2 组跟踪器：成员表 + 账本读（readGroupLedger 覆盖集/交付序号）+ due 判定 + fold 重建（rebuildGroupMembers）" },
  { file: "packages/subagent-core/src/execution/notify/group-delivery.ts", why: "M2 组交付：文件写 + 有界通知（≤4KB 阶梯）+ port.deliver（collectKey group: 前缀）+ 组级 pending 注销" },
  { file: "packages/subagent-core/src/execution/notify/group-assembly.ts", why: "M2 service 装配工厂（createGroupTracker/runGroupSessionReconcile——壳行数门禁约束的闭包本体外移）" },
  { file: "packages/subagent-core/src/execution/notify/notify-host.ts", why: "M2 pending 登记路由单漏斗（emitPendingRegisterForRecord/revive 对组成员改走 group:<id> 组级）" },
  { file: "packages/subagent-core/src/execution/persistence/subagent-store.ts", why: "M2 六原语组边沿发射（setMemberEdgeObserver）+ settleTurn 成员级 pending 注销对组成员跳过（组级 pending 语义）+ [MF-1/G1] 冷读路径身份补齐（probeAndCache 从 fold 补 groupId / projectIndexEntries 索引投影 / identityBaseFromIndexEntry 索引命中拷贝清单 / getFullRecord 全量重建对 light 补齐）" },
  { file: "packages/shared/src/message.ts", why: "M2 组通知 wire 读模型：parseSubagentGroupNotifyDetails 防御解析（契约 SubagentGroupNotifyContract 镜像）" },
  { file: "packages/core/src/domain/chat/notify-summary.ts", why: "M2 GUI 聚合：subagent-group-notify 计入 count/failedCount + 折叠明细行（FoldedNoticeType 第六成员）" },
  { file: "extensions/universal/subagent-workflow/src/interface/tool/subagent-tool-schema.ts", why: "M2 工具面 schema：subagent_start group 参数 + subagent_manage listParam.group 过滤（注释提及 groupId 进文件名的值域理由）" },
  // ── [conformance MF-1 / G1] 冷读路径补齐批（组身份跨重启三路径）──
  { file: "packages/subagent-core/src/execution/persistence/sessions-index.ts", why: "[MF-1] SessionsIndexEntry.groupId 索引维度（v5 升版作废旧索引一次性重探）+ loadIndex 可选 string 守卫——索引命中路径组身份可读" },
  { file: "packages/subagent-core/src/execution/assembly/cold-lookup.ts", why: "[MF-1] resumeColdRecord（冷记录 resume 重建）组身份透传（同 origin/engine 惯例走 createSubagentState）——冷复活成员不再退化成员级通知/pending、tracker 边沿不再忽略" },
  // ── [conformance D21] pi TUI 渲染面 ──
  { file: "extensions/universal/subagent-workflow/src/interface/gui/group-notify-render.ts", why: "[D21] subagent-group-notify 的 pi 独立形态 messageRenderer（details.groupId 防御解析作视觉判据；只读展示，无行为面）" },
  // ── [组交付覆盖位] 对账候选排除（组派发通知重复修复）──
  { file: "packages/subagent-core/src/execution/notify/notify-reconcile.ts", why: "排除位三（组交付覆盖位）：ReconcileNotifyRecord 判据子面加 groupId/parentSubagentId + isExcludedReconcileRecord 经 isGroupMemberOfOwnBaseline（G4 单源）排除本派发者组员补投候选——组交付已承载完成信号，不排除则对账边沿复活成第二条全文通知；patchFile 在场豁免（组文件成员行无 patch 字段，git apply 指引由补投 closed 载荷唯一承载）", },
];

/** 扫描根：与登记表覆盖面一致（extensions 根含 M2 未来落位域，提前进扫描面）。 */
const SCAN_ROOTS = [
  "packages/subagent-core/src",
  "packages/shared/src",
  "packages/runtime/src/services/session",
  "extensions",
];

/** 测试夹具 / 生成产物 / 类型声明不参与（fixture 与断言不是声明也不是生产行为）。 */
const SKIP_SUFFIXES = [".test.ts", ".test.tsx", ".spec.ts", ".d.ts"];
const SKIP_DIRS = new Set(["node_modules", "dist", "__tests__", "coverage", "mocks", "e2e", "probe"]);

/** groupId 标识符出现（词边界；注释/字符串中的提及同算——声明域文件内注释本来就在登记文件内）。 */
const GROUP_ID_RE = /\bgroupId\b/;

/**
 * G2 单值可判定形态：可选 string 字段（字段声明允许 prettier 折行前的单行形态）。
 * `readonly` 前缀可选（内存实体带、wire 契约不带）；数组和索引形态（`string[]` /
 * `Record<...>` / `Set<...>`）不匹配 = 多组形态直接红。
 */
const SINGLE_VALUE_DECL_RE = /^(?:readonly\s+)?groupId\?\s*:\s*string(?:\s*\|\s*undefined)?\s*;?$/;

/** R3 事件写点判据：条件 spread 形态（buildCreatedEventPayload 单点）。 */
const FRAME_WRITE_SNIPPET = "record.groupId !== undefined ? { groupId: record.groupId } : {}";

function listSourceFiles(root) {
  const abs = resolve(ROOT, root);
  if (!existsSync(abs)) return [];
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) {
        if (!SKIP_DIRS.has(name)) walk(p);
        continue;
      }
      if (!/\.(ts|tsx|mjs|js|vue)$/.test(name)) continue;
      if (SKIP_SUFFIXES.some((s) => name.endsWith(s))) continue;
      out.push(p);
    }
  };
  walk(abs);
  return out;
}

// 每条规则一个收集函数（各返违规数组），collectViolations 只做同序拼接——
// 顺序契约 = R1→R7 逐条呈报，与单函数时代逐字一致。

function collectR1WhitelistViolations() {
  const violations = [];
  const allowed = new Set([
    ...DECLARATION_SITES.map((s) => s.file),
    ...PLUMBING_SITES.map((s) => s.file),
    SELF,
  ]);
  const hits = [];
  for (const root of SCAN_ROOTS) {
    for (const file of listSourceFiles(root)) {
      const rel = relative(ROOT, file).replaceAll("\\", "/");
      if (allowed.has(rel)) continue;
      const content = readFileSync(file, "utf8");
      if (GROUP_ID_RE.test(content)) hits.push(rel);
    }
  }
  if (hits.length > 0) {
    violations.push(
      `R1 groupId 白名单外出现（${hits.length} 文件）：\n` +
        hits.map((f) => `    - ${f}`).join("\n") +
        `\n  现行契约 = 登记表内单源流转；新出现位必须先登记 PLUMBING_SITES/DECLARATION_SITES（附 why，单次登记 diff 评审）。`,
    );
  }
  return violations;
}

function collectR2DeclarationViolations() {
  const violations = [];
  for (const site of DECLARATION_SITES) {
    const abs = resolve(ROOT, site.file);
    if (!existsSync(abs)) {
      violations.push(`R2 声明锚点缺失：${site.id}（${site.file} 不存在——锚点漂移须更新登记表路径）`);
      continue;
    }
    const lines = readFileSync(abs, "utf8").split("\n");
    const declLine = lines.find((l) => l.includes("groupId") && /groupId\??\s*:/.test(l));
    if (declLine === undefined) {
      violations.push(`R2 声明丢失：${site.id}（${site.what}）——${site.file} 内无 groupId 字段声明行`);
      continue;
    }
    if (!SINGLE_VALUE_DECL_RE.test(declLine.trim())) {
      violations.push(
        `R2 G2 单值形态破坏：${site.id} 声明行非「单值可选 string」形态——\n` +
          `    实际：${declLine.trim()}\n` +
          `    期望：groupId?: string（单值字段；数组/映射/集合 = 一个成员属多组，违反 G2）`,
      );
    }
  }
  return violations;
}

function collectR3FrameWriteViolations() {
  const violations = [];
  const writer = resolve(ROOT, "packages/subagent-core/src/execution/persistence/subagent-entry-write.ts");
  const writerContent = readFileSync(writer, "utf8");
  if (!writerContent.includes(FRAME_WRITE_SNIPPET)) {
    violations.push(
      `R3 subagent-created 事件写点漂移：buildCreatedEventPayload 的条件落键形态不在场——\n` +
        `    期望片段：${FRAME_WRITE_SNIPPET}\n` +
        `    G1 = 组身份创建期一次写入；事件写入点漂移须更新本判据并确认仍单点。`,
    );
  }
  const frameWriteOccurrences = collectR3SecondWriterSuspects();
  if (frameWriteOccurrences.length > 0) {
    violations.push(
      `R3 第二事件写点嫌疑（构造 subagent-created 事件且出现 groupId）：\n` +
        frameWriteOccurrences.map((f) => `    - ${f}`).join("\n") +
        `\n  事件写入唯一合法宿主 = subagent-entry-write.ts 的 buildCreatedEventPayload。`,
    );
  }
  return violations;
}

function collectR3SecondWriterSuspects() {
  const frameWriteOccurrences = [];
  const declarationFiles = new Set(DECLARATION_SITES.map((s) => s.file));
  for (const root of SCAN_ROOTS) {
    for (const file of listSourceFiles(root)) {
      const rel = relative(ROOT, file).replaceAll("\\", "/");
      if (rel === SELF || declarationFiles.has(rel)) continue;
      const content = readFileSync(file, "utf8");
      if (content.includes("type: \"subagent-created\"") || content.includes("type: 'subagent-created'")) {
        if (content.includes("groupId") && rel !== "packages/subagent-core/src/execution/persistence/subagent-entry-write.ts") {
          frameWriteOccurrences.push(rel);
        }
      }
    }
  }
  return frameWriteOccurrences;
}

// R4 组交付通知已登记进完成通知轻量清单（isCompleteNotify 单源防漂移——漏登记则
// 对话流会把组通知当原始 custom 条目渲染 + 不作 turn 边界触发器）。
function collectR4CompleteNotifyViolations() {
  const violations = [];
  const completeNotify = readFileSync(resolve(ROOT, "packages/extension-protocol/src/contracts/complete-notify.ts"), "utf8");
  if (!completeNotify.includes("subagent-group-notify")) {
    const contractImported = completeNotify.includes("SubagentGroupNotifyContract");
    violations.push(
      contractImported
        ? "R4 SubagentGroupNotifyContract 已 import 但未进 COMPLETE_NOTIFY_CONTRACTS 清单（漏登记员——parity 用例会红）。"
        : "R4 subagent-group-notify 契约未登记进 contracts/complete-notify.ts（完成通知轻量清单少员）。",
    );
  }
  return violations;
}

// R5 组通知已在 system-notices 登记表（未登记进不了对话流通道——check-system-notice-contract 拦）。
function collectR5SystemNoticeViolations() {
  const violations = [];
  const registry = readFileSync(resolve(ROOT, "packages/extension-protocol/src/system-notices/registry.ts"), "utf8");
  if (!registry.includes("subagent-group-notify")) {
    violations.push("R5 subagent-group-notify 未登记进 system-notices/registry.ts（对话流通道表少行）。")
  }
  return violations;
}

// R6 G3 fail-fast 在场（originFields × groupId 双收 throw——workflow 成员不进组的
// 机器锚；判据 = createRegisteredRecord 内的守卫文案片段）。
function collectR6FailFastViolations() {
  const violations = [];
  const recordAccess = readFileSync(resolve(ROOT, "packages/subagent-core/src/execution/service/subagent-access.ts"), "utf8");
  if (!recordAccess.includes("G3 invariant violation")) {
    violations.push(
      "R6 G3 守卫漂移：createRegisteredRecord 内 originFields × groupId 双收 fail-fast 文案不在场——互斥检查被删即 workflow 成员可带组，恢复该守卫或走用户裁决改约。",
    );
  }
  return violations;
}

// R7 组无自有世代字段（G5 事实指纹幂等键的否定面——组级 epoch 是第二事实源，设计 §6.3 明令不用）。
function collectR7EpochViolations() {
  const violations = [];
  const groupEpochHits = [];
  for (const root of SCAN_ROOTS) {
    for (const file of listSourceFiles(root)) {
      const rel = relative(ROOT, file).replaceAll("\\", "/");
      if (rel === SELF) continue;
      if (/\bgroupEpoch\b/.test(readFileSync(file, "utf8"))) groupEpochHits.push(rel);
    }
  }
  if (groupEpochHits.length > 0) {
    violations.push(
      `R7 组级 epoch 字段出现（交付序号必须由账本条数派生，指纹由成员事实派生）：\n` +
        groupEpochHits.map((f) => `    - ${f}`).join("\n"),
    );
  }
  return violations;
}

function collectViolations() {
  return [
    ...collectR1WhitelistViolations(),
    ...collectR2DeclarationViolations(),
    ...collectR3FrameWriteViolations(),
    ...collectR4CompleteNotifyViolations(),
    ...collectR5SystemNoticeViolations(),
    ...collectR6FailFastViolations(),
    ...collectR7EpochViolations(),
  ];
}

// ── 自检（--self-test：引擎正反例，不触仓库）──────────────────────

function selfTest() {
  const cases = [
    ["readonly groupId?: string;", true],
    ["groupId?: string;", true],
    ["groupId?: string", true],
    ["groupId?: string | undefined;", true],
    ["groupId?: string[];", false],
    ["groupId?: Record<string, string>;", false],
    // 非可选形态（无 ?）：违反 additive 缺席语义（旧事件/存量子代理无键必须合法），声明域不允许
    ["groupId: string;", false],
    ["groupId: string | undefined;", false],
    ["groupIds?: string[];", false],
    ["groupId?: { id: string };", false],
  ];
  let failed = 0;
  for (const [line, expect] of cases) {
    const got = SINGLE_VALUE_DECL_RE.test(line.trim());
    if (got !== expect) {
      console.error(`  self-test FAIL: ${JSON.stringify(line)} expect ${expect} got ${got}`);
      failed++;
    }
  }
  const snippet = "record.groupId !== undefined ? { groupId: record.groupId } : {}";
  if (snippet !== FRAME_WRITE_SNIPPET) {
    console.error("  self-test FAIL: FRAME_WRITE_SNIPPET 自引用不一致");
    failed++;
  }
  if (failed > 0) {
    console.error(`--self-test 红：${failed} 例失败`);
    process.exit(1);
  }
  console.log(`--self-test 绿：${cases.length + 1} 例（声明形态正反例 + 写点片段自引用）`);
}

// ── 入口 ─────────────────────────────────────────────────────

if (process.argv.includes("--self-test")) {
  selfTest();
  process.exit(0);
}

const violations = collectViolations();
if (violations.length > 0) {
  console.error(`[subagent-group-contract] ✗ ${violations.length} 项违规：\n`);
  for (const v of violations) console.error(`  ✗ ${v}\n`);
  console.error("  恢复动作：把出现位登记进本脚本登记表（附 why，走单次登记 diff 评审）；");
  console.error("  声明锚点漂移 = 更新登记表路径。");
  process.exit(1);
}
console.log(
  `[subagent-group-contract] ✓ groupId 登记表检查通过（声明 ${DECLARATION_SITES.length} 处 + 管线 ${PLUMBING_SITES.length} 处白名单；G1 帧写点唯一；G2 单值形态）`,
);
