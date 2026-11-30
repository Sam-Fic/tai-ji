# API 文档：自动升级兼容性判定机制（交付物自身的对外接口）

本文写「本设计提供什么」；宿主给我们的接口长什么样、依据在哪，见事实核查文档「外部接口核实表」。不适用的小节保留标题并写明理由。路径均为本设计新增（执行阶段落地），行号级依据不在本文。术语沿用设计文档「背景与目标」术语首现段，通俗解释：指纹 = 读侧代码内容哈希（对解析函数源码算 sha256 级摘要，release 阶段新旧比对写进 manifest，不等即读侧变过）；语料 = 真实 session 记录的脱敏样本（从开发树 pi session jsonl 里取 `subagent-bg-notify` 等 custom 消息的 `details` 实际内容，脱敏后存 fixture，回放测试喂给新旧读侧）；解释器 = 读侧解析函数（如 `parseBgNotifyDetails`，决定 `details` 字节怎么变成 UI 结构），版本化 = 逻辑一改就 bump `details.$v` 编号，旧版本永久保留，新旧 pi 写的记录都能读；能力表 = 按平台的布尔表（该平台走兼容升级支时 pi 进程能否真的不被杀，值取决于执行层是否落地，初值全 false）。

## 命令

统一入口 `node scripts/compat/judge.mjs <子命令>`，所有子命令支持 `--json`（stdout 输出紧凑 JSON，键值间无空格，供 case 的 `contains:` 断言）；不带 `--json` 输出人读报告。错误码以 JSON `{"error":"<CODE>"}` 打到 stdout 并以非零退出。

退出码契约（全子命令一致）：`0` 已定档 / 校验通过；`1` 未定档（推定档无复核记录、未知档）或校验拒绝；`2` 用法错误；`3` 输入缺失或损坏（登记表非法、语料 / golden 不可读、证据文件缺失）——不产出档位、不补默认值。

| 子命令 | 语义与参数 |
|---|---|
| `judge --from <git-ref 或目录> --to <git-ref 或目录> [--corpus <dir>] [--evidence <json>] [--review <json>] [--out <file>]` | 对一对版本树跑七层检测与规则引擎，输出判定：`level`（T0–T4）、`decision`（compatible / incompatible / unresolved）、`reasons[]`（带标签的差异项）、`faces[]`、`interpreterVersions[]`、`reportHash`。from 为 git ref 时全部输入按 `git show <ref>:<path>` 读取（不读工作区）；为目录时读目录（fixture 与本地调试用）。`--review` 给出且校验通过时推定档定档；`--out` 落盘完整报告（七层原始差异 + 规则命中）。`judge --pr [--base <git-ref>]`（P3 裁决②，PR 门禁模式，pr-cr-fix 终局 gate 调用）：不跑七层检测、不产出档位，只核登记覆盖——取 `--base` 到 HEAD 的改动路径（`git diff --name-only <base>...HEAD`；`--base` 缺省取 PR 目标分支，无 PR 上下文时须显式给出，否则 exit 2）；fixture 形态为 `--pr --from <dir> --to <dir>`（两目录文件集差异）+ `--registry <json>`（缺省读仓内 `compat/contract-faces.json`）。落在 `roots` 下、既无 `faces[].paths` 覆盖也无 `tradeoffs[].paths` 登记的路径 → exit 1 + `COMPAT_UNREGISTERED_FACE`，stdout 逐行列出路径；无剩余 → exit 0，stdout `registered`（经 tradeoff 放行的路径另标 `registered-tradeoff`） |
| `manifest --manifest <manifest.json> --to <release-tag> [--from-range N] [--releases-dir <dir>]` | release 阶段：对支持范围内每个 from-tag（最近 N 个 release tag，N 缺省取登记表 meta `supportedFromRange`，初值 12）先取该 from 版本 Release 的 manifest.json 及其资产 digest——无顶层 `commit` 字段 → 该 from 显式跳过（报告 `skipped[].reason=anchor-missing`，不入 entries）；有 → `anchor-verify` 通过后做链式聚合（P2 裁决）：最后一环 to−1→to 用 `judge --from <to−1 tag> --to <to tag>` 现算一次、全部 from 共用；其余环（from→from+1、…、to−2→to−1）从该环 to 版本 Release 的 manifest 资产 `compat.entries` 读取（经 by-tag 直链，事实 B5；读前同样先过 `anchor-verify`），每环抄 `{ fromVersion, toVersion, level, decision, reasons[], source }`，历史环 `source = manifest:<tag>`、现算环 `source = computed`；任一环历史 manifest 缺失 / 损坏 / 缺该环 `entries` → 该 from 判 T4（理由 `chain.link-missing` / `chain.link-unreadable` / `chain.link-entry-missing`）；全环齐 → `level` = 各环最差档（严重度 T0 < T2 < T3 < T1 < T4），`decision` = 任一环不兼容即 incompatible、否则 compatible，整链定档要求每环已定档（历史 T2 / T3 环带其 review，现算环为 T2 / T3 时须本次复核记录），`reasons[]` = 最差档环的理由。`--releases-dir <dir>`（fixture 与本地调试用）：`<dir>/<tag>/manifest.json` 镜像各 Release 的 manifest 资产，目录集合即 release tag 全集（按 semver 排序），该模式只校验 commit 锚（digest 锚由 B-C8 / B-C9 单独覆盖）；缺省走 GitHub by-tag 直链。任一 from 未定档、锚定不一致或输入损坏 → exit 1 / 3，`compat` 字段整份不写（tmp + rename，不留半份） |
| `anchor-verify --from <git-ref> --anchor-commit <sha> [--manifest <manifest.json> --anchor-manifest-sha256 <sha256>]` | 锚定校验（`manifest` 子命令对每个 from-tag 先调）：`git rev-parse <from>^{commit}` 必须等于 `--anchor-commit`（from 版本 manifest 顶层 `commit` 字段）；给出 `--manifest` 时其文件 sha256 必须等于 `--anchor-manifest-sha256`（from 版本 Release 资产 digest）。任一不等 → exit 1 + `COMPAT_ANCHOR_MISMATCH`；一致 → exit 0，stdout `anchor-matched`。锚定记录来源与检出口径见「存储」节「锚定记录」 |
| `manifest-validate --manifest <manifest.json>` | 升级时同款校验（main 侧复用同一模块的 JS 版）：缺 `compat` → exit 1 + `COMPAT_MANIFEST_MISSING`；`schemaVersion` 不识别或类型错 → exit 1 + `COMPAT_MANIFEST_INVALID`；合法 → exit 0，stdout `manifest-valid` |
| `interp-gate --base <git-ref>` 或 `--from <dir> --to <dir>` | 解释器门禁：解释器文件 diff 非空 ⇒ 注册表 `current` 必须大于 from 侧的 `current`，否则 `COMPAT_INTERPRETER_NOT_BUMPED`；退役版本在语料中仍有样本 ⇒ `COMPAT_INTERPRETER_RETIRE_BLOCKED`；通过时 exit 0 |
| `corpus-gate --base <git-ref>` 或 `--from <dir> --to <dir>` | 语料门禁：写侧文件 diff 非空 ⇒ 该写侧 id 下语料新增至少 1 个样本且 golden 同步，否则 `COMPAT_CORPUS_NOT_EXTENDED`；通过时 exit 0 |
| `scan --root <dir>` | 输出 L0 扫描清单（文件路径 + 字面量计数），供 T11 断言扫描范围含单源外路径 |
| `review-validate --review <json> --report-hash <sha256 或含哈希的文件>` | 复核记录格式校验：缺 reviewer / rationale / reportHash 任一，或 reportHash 与本次报告不符 → `COMPAT_REVIEW_INVALID`；通过时 exit 0 |
| `registry-validate` | 校验三份登记表（契约面 / 解释器 / 性质测试）schema；非法 exit 3 |
| `explain <T0..T4>` | 打印档位定义、成立条件、处置（人读） |

## 工具

不适用：判定机制不注册任何 pi 工具或模型可调用工具。agent 复核通过 CI 任务说明（含 `judge --out` 报告路径）与 `review-validate` 完成，复核记录由 agent 或人写入 `compat/reviews/`。

## 配置

三份登记表均为仓内 JSON，读时校验（judge / gate 子命令读入即校验，非法 exit 3），写入只走 PR（原子性由 git 承担）。from 侧登记表取自 tag 对象，to 侧与 from 侧做差集：只允许新增条目，删条目或收窄路径 → T1。

依赖声明：判定器落位包的 package.json（落位 `scripts/compat/` 时 = 仓根 `package.json`）须声明判定器实际 import 的每个依赖。仓根只声明 `typescript`；`tsx` / `fast-check` / `@vue/compiler-sfc` 对仓根是 phantom dep（hoisted 布局下运行时可解析，事实 X1 限定），用到即加入仓根 devDependencies，不用不声明。声明不引入新版本（lock 中各仅一版），lock 只随 importer 段变化，随同一 PR 提交。

### 契约面登记表 `compat/contract-faces.json`

```json
{
  "schemaVersion": 1,
  "meta": { "supportedFromRange": 12 },
  "faces": [
    {
      "id": "F2-bg-notify-details",
      "kind": "F2",
      "paths": ["packages/extension-protocol/src/extensions/subagent-notify/**", "packages/shared/src/message.ts"],
      "snapshot": ["ast-literals", "validation-shape", "field-reconcile"],
      "rules": ["literal-removed", "literal-renamed", "domain-narrowed", "required-added", "field-renamed", "field-shape-changed"]
    }
  ],
  "roots": { "F3": ["packages/extension-protocol/src/background-task*", "extensions/shared/delivery-port/src/**", "packages/extension-protocol/src/extensions/canvas/**"], "F5": ["packages/shared/src/paths.ts"] },
  "tradeoffs": [
    { "paths": ["packages/extension-protocol/src/background-task-legacy.ts"], "reason": "示例：roots 下显式不纳入契约面判定的路径，须写明理由与登记版本", "registeredAt": "0.14.0" }
  ],
  "writers": [
    { "id": "notifier-batching", "paths": ["extensions/universal/session-manager/src/notify-delivery.ts"], "corpusDir": "compat/corpus/notifier-batching" },
    { "id": "w18-invalidation", "paths": ["packages/runtime/src/services/session/event-interpreter.ts"], "corpusDir": "compat/corpus/w18-invalidation" }
  ]
}
```

字段：`faces[].kind` 取 F1–F5；`paths` 为路径 glob；`snapshot` 取 `ast-literals` / `validation-shape` / `corpus-replay` / `render-derived` / `field-reconcile` / `registry-diff` / `check-evidence`；`rules` 为该面启用的规则标签；`roots` 声明必须被条目覆盖的目录（落在 roots 下但无条目覆盖、也无 `tradeoffs` 登记 → T4 `unregistered-face`；PR 阶段由 `judge --pr` 拦截）；`meta.supportedFromRange` = 支持范围（近 N 个 release 进 `entries`，P2 裁决，取代窗口）；`tradeoffs[]` 登记 roots 下显式不纳入判定的路径（`paths` + `reason` + `registeredAt`；`judge --pr` 视同已覆盖并标 `registered-tradeoff`，release 判定对该路径改动不归 T4）；`writers` 登记写侧（文件改动 ⇒ 语料门禁 + 性质测试登记要求）。F1 的 pi RPC 词表不在登记表硬编码，由 `packages/runtime/src/infra/pi/pi-protocol.ts:834` 的 `PI_EVENT_NAMES` 常量数组派生（与 `.githooks/check_pi_type_leak.py:41-42` 的事件名词表同源；`packages/pi-rpc/src/` 是合法持有点但不持事件名词表）。

### 五档规则表（规则引擎按序首匹配）

| 档 | 名称 | 成立条件 | 处置 |
|---|---|---|---|
| T1 | 证明不兼容 | 任一破坏性规则命中：`literal.renamed` / `literal.removed`（词表字面量）、`validation.domain-narrowed`、`validation.required-added`、`field.renamed`、`field.shape-changed`、`replay.rejected`、`replay.field-dropped`、`replay.changed`（登记面字段）、`render.changed`（语义派生字段：outcome / 状态图形 / 摘要文本）、`property.failed`（登记的性质测试证据为 fail）、`registry.face-removed` / `registry.face-narrowed`、`interp.retired-with-samples`、`f4.pi-semantics-changed`、`f5.formula-sync-failed` | 自动走非兼容支（弹框） |
| T0 | 证明兼容 | 五面快照哈希 from == to；写侧 diff 为空或全部有性质测试证据 pass；`locks` 证据 pass | 自动走兼容支 |
| T2 | 推定兼容 | 无 T1 命中且剩余差异全为 additive：`literal.added`、`validation.domain-widened`（读侧值域扩大）、`field.added-optional`、`interp.added`（新版本加入、旧版本保留）、`registry.face-added`；回放与派生零变化；写侧改动均有性质测试证据 pass；旧读侧容忍有指纹证据：from 侧该 payload 的校验形态为「未知键忽略、不拒绝（剥离）」且新写侧值域 ⊆ 旧读侧值域（事实 X12：容忍只对可选键成立，旧读侧看不到新键；必需字段枚举增值不在容忍内） | 需复核记录；未复核 = 未定档（exit 1） |
| T3 | 推定不兼容 | 无 T1 / T2 命中，仍有未归类差异：非词表字面量变更、`validation.strength-changed`、`validation.required-enum-extended`（必需字段枚举增值：旧读侧 `===` 链外新值 → 整条返回 null，如 `status`——不归 T2）、非语义派生字段变化、`writer.uncovered`（写侧文件改动无性质测试登记或证据缺失） | 需复核记录；未复核 = 未定档；默认不兼容 |
| T4 | 未知 | 改动落在 `roots` 下无条目覆盖且无 `tradeoffs` 登记（`unregistered-face`）；链式聚合时任一环历史 manifest 缺失 / 损坏 / 缺 `entries`（`chain.link-*`）；wire 字段改动但 `locks` 证据 `not-run`；升级时 manifest 缺 `compat`、缺 from 条目（超出支持范围或缺锚跳过）或格式损坏 | 分阶段（P3 裁决）：本地 commit 与 CI 非 PR job 放行记 `unregistered-face`；pr-cr-fix 终局 gate `judge --pr` 红；release 红不放行；升级时按不兼容支 |

输入缺失（语料 / golden / 登记表不可读）不归 T4：exit 3，不产出档位。

### 解释器注册表 `compat/interpreters.json` 与 `details.$v` 约定

```json
{
  "schemaVersion": 1,
  "interpreters": {
    "bg-notify": {
      "file": "packages/shared/src/message.ts",
      "symbol": "parseBgNotifyDetails",
      "dispatch": "details.$v",
      "current": 1,
      "versions": { "1": { "status": "active", "since": "0.13.6" } }
    }
  }
}
```

`details.$v` 约定：可解释负载（custom entry 的 `details` 对象）可携带整数 `$v`，缺省 = 1（唯一允许的隐式规则，因 session jsonl 是只追加历史，旧样本不可能回填）。读侧按 `$v` 分派到对应版本的解释器函数；三纪律：① 缺 `$v` = v1；② 解释器文件 diff 非空 ⇒ `current` 必须 bump（`interp-gate`），否则 CI 红；③ 旧版本退役（`status` 改 `retired`）依据 = 语料中该版本样本数为 0（事实退役，`interp-gate` 校验）。写侧在 v2 出现前不加 `$v` 字段（避免向旧读侧引入新键）。

### 性质测试登记 `compat/properties.json`

```json
{ "schemaVersion": 1, "properties": [
  { "id": "w18-trigger-set", "pins": ["packages/runtime/src/services/session/event-interpreter.ts"],
    "test": "packages/runtime/src/__tests__/w18-trigger-set.property.test.ts", "evidenceKey": "w18-trigger-set" }
] }
```

`pins` 为写侧源码路径；`test` 为 fast-check 性质测试文件（在包内 vitest 跑，不进 case）；`evidenceKey` 对应证据文件 `properties.<key>` 的结果。写侧文件改动时：有登记且证据 pass → T2；有登记且证据 fail → T1（`property.failed`，与 L2 等静态命中双保险）；无登记或证据缺失 → T3。

### 证据文件 `--evidence <json>`（CI 产出，判定器只读）

```json
{ "locks": "pass | fail | not-run", "formulaSync": "pass | fail | not-run", "properties": { "<evidenceKey>": "pass | fail | not-run" } }
```

`locks` 的取值来源 = `pnpm --filter @zhushanwen/subagent-engine-sdk typecheck` 的退出码（0 → pass，非 0 → fail，未跑 → not-run），不是 junit：wire-field-locks 是 type-level 编译锁，vitest 运行时断言恒真，junit 在交集非 never 时仍绿，作证据即假绿。`formulaSync` 同理取 `node scripts/check-artifact-dir-formula-sync.mjs` 退出码；`properties.*` 取包内 vitest junit 的用例级结果。

### 复核记录 `compat/reviews/<from>-<to>.json`

```json
{ "from": "v0.13.6", "to": "v0.14.0", "level": "T2", "decision": "compatible",
  "reviewer": { "kind": "agent | human", "id": "<agent 名或 GitHub 账号>" },
  "rationale": "至少一句，引用报告中的证据项",
  "reportHash": "<judge --out 报告的 sha256>", "at": "2026-01-01T00:00:00Z" }
```

生效方式：读时校验（`review-validate` 与 `judge --review` 读入即校验），`reportHash` 必须等于本次判定报告哈希，否则记录无效。链式聚合下复核记录按**环**（相邻版本对）一份、不按整链：现算环 to−1→to 为 T2 / T3 时本 release 只需写这一份（`compat/reviews/<to−1>-<to>.json`，全部 from 共用）；历史环的复核记录随其 entry 抄进 `chain[]`，不重写。

## 存储

### manifest `compat` 字段

```json
"compat": {
  "schemaVersion": 1,
  "generatedBy": "scripts/compat/judge.mjs@<package.json version>",
  "fromRange": 12,
  "entries": [
    { "fromVersion": "0.14.0", "level": "T2", "decision": "compatible",
      "reasons": ["field.added-optional:details.cost"], "faces": ["F2-bg-notify-details"],
      "interpreterVersions": ["bg-notify@1"], "reportHash": "<sha256>",
      "review": { "kind": "agent", "id": "<id>", "rationale": "<原文>", "at": "<ISO 8601>" },
      "chain": [ { "fromVersion": "0.14.0", "toVersion": "0.14.1", "level": "T2", "decision": "compatible",
                   "reasons": ["field.added-optional:details.cost"], "source": "computed" } ] },
    { "fromVersion": "0.13.6", "level": "T2", "decision": "compatible",
      "reasons": ["field.added-optional:details.cost"], "faces": ["F2-bg-notify-details"],
      "interpreterVersions": ["bg-notify@1"], "reportHash": "<sha256>",
      "review": { "kind": "agent", "id": "<id>", "rationale": "<原文>", "at": "<ISO 8601>" },
      "chain": [ { "fromVersion": "0.13.6", "toVersion": "0.14.0", "level": "T0", "decision": "compatible", "reasons": [], "source": "manifest:v0.14.0" },
                 { "fromVersion": "0.14.0", "toVersion": "0.14.1", "level": "T2", "decision": "compatible",
                   "reasons": ["field.added-optional:details.cost"], "source": "computed" } ] },
    { "fromVersion": "0.13.0", "level": "T1", "decision": "incompatible",
      "reasons": ["validation.domain-narrowed:status", "literal.renamed:managed-session-notify"],
      "faces": ["F2-bg-notify-details"], "interpreterVersions": ["bg-notify@1"], "reportHash": "<sha256>",
      "chain": [ { "fromVersion": "0.13.0", "toVersion": "0.13.6", "level": "T1", "decision": "incompatible",
                   "reasons": ["validation.domain-narrowed:status", "literal.renamed:managed-session-notify"], "source": "manifest:v0.13.6" },
                 { "fromVersion": "0.13.6", "toVersion": "0.14.0", "level": "T0", "decision": "compatible", "reasons": [], "source": "manifest:v0.14.0" },
                 { "fromVersion": "0.14.0", "toVersion": "0.14.1", "level": "T2", "decision": "compatible",
                   "reasons": ["field.added-optional:details.cost"], "source": "computed" } ] }
  ]
}
```

字段语义：`fromVersion` 为 strip 前导 v 的纯三位版本号（与 `LatestReleaseInfo.version` 同口径，升级时按当前运行版本精确匹配）；`level` 为机器档位，链式聚合下 = 从 from 到 to 每一相邻版本对判定的最差档（严重度 T0 < T2 < T3 < T1 < T4：T4 最差，任一环未知则整链未知；T1 次之，任一环不兼容则整链不兼容；T2 / T3 环须带有效复核记录才参与聚合）；`chain[]` 为逐环明细 `{ fromVersion, toVersion, level, decision, reasons[], source }`，`source` 取 `computed`（本次 release 现算的最后一环）或 `manifest:<tag>`（抄自该环 to 版本 Release 的 manifest `entries`，复核时据此解释「为什么 v1→v4 不兼容」），历史 T2 / T3 环另带其 `review`；`decision` 为最终处置（T0 → compatible；T1 → incompatible；T2 / T3 → 复核记录的 decision；T4 不进 manifest；整链 = 任一环不兼容即 incompatible，否则 compatible）；`reasons[]` 为带标签的差异项，取最差档环的理由；`interpreterVersions[]` 为 to 版本仍保留的解释器版本集合（执行层接回旧 pi 的前提之一）；`reportHash` 指向 CI 链式聚合报告；顶层 `fromRange` 记录本次生效的支持范围（超出范围的 from 不在 `entries`）。顶层新增 `commit` 字段（构建 checkout 的 `git rev-parse HEAD`，由 generate-manifest.sh 与 `version` / `releasedAt` 同级写入）= 锚定记录的 commit 来源。

位置与写入：release 阶段由 `manifest` 子命令写入「Merge platform manifests」步骤产出的 manifest.json，随 Release 资产发布；升级时经 by-tag 直链拉取（事实 B5）。原子性：CI 写 tmp + rename；main 侧只读。

损坏时行为：缺 `compat` → 按未知档走不兼容支并记 `COMPAT_MANIFEST_MISSING`；`schemaVersion` 不识别或类型错 → 不兼容支并记 `COMPAT_MANIFEST_INVALID`；`entries` 中无当前运行版本（超出 `fromRange`，或该版本缺锚被跳过）→ 不兼容支并记 `COMPAT_FROM_ENTRY_MISSING`。三种情况都不猜、不默认兼容。

格式演进：字段带 `schemaVersion`，读侧兼容读旧格式（缺字段即未知档）；不迁移旧 manifest（旧 release 产物不可变），重建代价与处置见设计文档非功能表。

### 锚定记录（from 版本 Release 资产）

锚定记录不是独立文件：from 版本 Release 的 `manifest.json` 资产本身即记录——其顶层 `commit` 字段 = 该版本发布时 tag 解析的 commit SHA，其 GitHub 资产 digest = 内容 sha256。release 阶段对支持范围内每个 from-tag：取该 from 版本 Release 的 manifest.json 与 digest → `anchor-verify`（commit 与 `git rev-parse <from-tag>^{commit}` 比对、文件 sha256 与 digest 比对）→ 通过才进入链式聚合；链上每个历史环的来源 manifest 同样先过 `anchor-verify` 再读其 `entries`（P2 链式聚合与 P9 锚定共用同一 by-tag 直链依赖，论据 F-P2）。检出能力：tag 被改写（commit 不等）、资产内容损坏（sha256 不等）；不可检出：资产被整体替换且与新 tag 一致的协同改写（靠发布纪律，GitHub 侧零保护——事实 X3 否定依据，设计文档裁决记录 P9）。缺锚（旧 manifest 无 `commit` 字段）= 该 from 版本不入 entries，升级时按未知档走不兼容支（与设计文档非功能表「格式演进」行一致）。

### 语料与 golden `compat/corpus/<writer-id>/<interpreter-version>/`

样本为 `*.jsonl`（真实 entry 形态，脱敏），golden 为 `golden/*.json`（from 版本解释器对每个样本的输出）。追加写、按版本目录冻结、不删不改；from 侧按 tag 对象读取。写侧改动 ⇒ 同 PR 追加样本（`corpus-gate`）。

### 判定报告与复核记录

判定报告：`judge --out <file>` 指定路径，CI 落 artifact `compat-report-<from>-<to>.json`；内容 = 七层原始差异 + 规则命中 + 最终档位；`reportHash` = 该文件 sha256。链式聚合另落 `compat-report-chain-<from>-<to>.json`（逐环来源与抄录明细，供复核解释「为什么 v1→v4 不兼容」），entry 的 `reportHash` 指向它；环级报告哈希记录在该聚合报告内，不进 manifest。复核记录落 `compat/reviews/`（仓内，随 PR 提交）。

## 挂点

| 挂点 | 职责边界 | 降级行为 |
|---|---|---|
| release.yml「Merge platform manifests」之后、创建 Release 之前（可插入区间 :169–220，事实 X4） | `manifest` 子命令：支持范围内逐 from-tag 锚定校验 → 链式聚合（现算最后一环 + 读历史环）→ 写 `compat`（含 `chain[]` 与顶层 `fromRange`）；manifest 顶层写 `commit` 字段 | 未定档（含链上缺环）、锚定不一致或输入损坏 → 步骤红，Release 不创建 |
| PR CI（ci.yml PR job） | `interp-gate` + `corpus-gate` + `registry-validate` + `judge --pr --base <pr-base-sha>`（与 pr-cr-fix 调同一脚本，不维护两套）；PR job 的 `actions/checkout` 须改 `fetch-depth: 0`（`judge --pr` 要 diff PR base 到 head，浅克隆拿不到 base；事实 X10） | 红 = 阻断合并，与既有 invariants 同口径 |
| pr-cr-fix skill 终局 gate（P3 裁决②；skill 实体在 workspace `.agents/skills/`，symlink 共享、不入 git——AGENTS.md 规则 14） | 只加一行调用 `node scripts/compat/judge.mjs judge --pr --base <目标分支>`：PR diff 命中 `roots` 下无条目覆盖、无 `tradeoffs` 登记的路径 → 红；检查本体在 `scripts/compat/`（入 git 可 review） | 未经 pr-cr-fix 直接合并的 PR 不经此档，由 release 阶段③兜住（任一 T4 → 红）；本地 commit 与 CI 非 PR job 放行记 `unregistered-face` |
| main gateway install handler：`triggerRestart` 为 true 之后、`app.quit` 之前（接缝位于替换脚本已 detached spawn 之后——`orchestrator.ts:512` → `platform-updater.ts:125-132`，脚本等父 PID 退出才换装） | `resolveCompatDisposition(manifest.compat, currentVersion)` 选分支：incompatible → 非兼容对话框已确认 → 现状 `app.quit`；compatible → `CompatibleRestartHandler.onCompatibleRestart(context)` | compat 缺失 / 损坏 / 无条目 → 不兼容支（记对应错误码） |
| main 兼容支接缝 `CompatibleRestartHandler`（接口：`onCompatibleRestart(context: { fromVersion, toVersion, interpreterVersions }): Promise<void>`；默认绑定 = 现状全量重启） | 执行层落地后替换绑定；本设计只定义接口与默认绑定 | 未绑定 → 显式回落全量重启并记 `COMPAT_EXECUTION_LAYER_UNBOUND`，不声称保留任务 |
| renderer 确认对话框两处入口：侧栏 `UpdateButton.vue:151-168`（`sidebar.update.*`）+ 设置页 `UpdateCheckCard.vue:212-231`（`settings.system.*`），共用 `useUpdateInstallActions` | 按 `latestRelease.compat.decision` 与 `keepsPiAlive`（preload 只读通道，见「preload 只读通道」行）选文案与按钮（P1 裁决）：incompatible 或缺 compat：警告文案 +「退出并升级」+「稍后」，标注「需完全退出」（B-D10）；compatible ∧ keepsPiAlive：现有标题与按钮 + 正文换 `confirmInstallKeptAlive`（去掉「将中断当前所有任务」子句）+ 标注「重启不中断 pi」（B-D8）；compatible ∧ ¬keepsPiAlive：现有文案 + 标注「兼容升级，但本平台暂不支持保活 pi，重启会中断」（B-D9；执行层落地前全平台为此态）。标注行 testid 两处各加 `update-confirm-pi-interruption` / `settings-update-confirm-pi-interruption`，文案 key `piInterruptionKeptAlive` / `piInterruptionInterrupted` / `piInterruptionFullExit`（renderer locale 与 ui locale 两组同后缀，`confirmInstallKeptAlive` 同补）；非兼容变体两处同改——testid `update-confirm-incompatible` / `update-postpone`、`settings-update-confirm-incompatible` / `settings-update-postpone` | compat 缺失 → 非兼容文案；`keepsPiAlive` 取不到（通道未下发）→ 按 false 显示「会中断」，不显示「不中断」 |
| preload 只读通道 `getCompatibleRestartCapability(): { keepsPiAlive: boolean }`（P1）与 shared 纯函数 `resolvePiInterruptionLabel(decision, keepsPiAlive)` | main 启动时算一次：`keepsPiAlive = COMPATIBLE_RESTART_CAPABILITIES[process.platform] && compatibleRestartHandlerBound`——能力表是 shared 常量（按平台布尔表，初值全 false），`compatibleRestartHandlerBound` = 兼容支接缝不是默认绑定；改能力表为 true 的前置 = 同一 PR 绑定执行层。renderer 两处弹框据 `decision` 与 `keepsPiAlive` 选标注（`kept-alive` / `interrupted` / `full-exit`） | 两条件缺一 → `keepsPiAlive=false`（B-D11：能力表被误开也不显示「不中断」） |
| shared `LatestReleaseInfo` | 新增可选字段 `compat?: CompatVerdictSummary`（`level` / `decision` / `reasons`）；preload 与 renderer `lib/ipc.ts` 全字段直通（事实 X6），类型 SSOT 在 shared；数据层到达 main 须下方三处接入 | 缺字段 = 未知档 |
| main `apps/electron/main/release-checker.ts:489-490` manifest 惰性拉取条件 | `needsManifest = targetAssets.some((a) => a.sha256 === undefined)` 须扩为「目标资产缺 sha256 或 `info.compat` 缺失」——GitHub 源由 `asset.digest` 提供 sha256 时现状不拉 manifest，compat 到不了 main | 条件不扩 → compat 恒缺失 → 升级时恒走不兼容支（B-C6） |
| main `apps/electron/main/release-checker.ts:636-652` `parseManifestAssets` | 现状只提取 `assets[*].{sha256, size}`、顶层其他键丢弃；须并列提取顶层 `compat` 原样对象（校验交给 `manifest-validate`，不在解析层裁剪） | 不接入 → compat 在解析层被丢（B-C6） |
| main `apps/electron/main/release-checker.ts:187-203` `buildLatestReleaseInfo` | 显式字段表构造 `LatestReleaseInfo`、不 spread 外部对象；须新增 `compat` 显式字段透出解析结果（缺 compat 时为 undefined，不补默认值） | 不接入 → compat 不进 `LatestReleaseInfo`（B-C7） |
| 孤儿收割判据 | 不改；登记约束：接回窗口内不得满足收割合取（事实 A7） | — |
