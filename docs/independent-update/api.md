# API 文档：自动升级兼容性判定机制（交付物自身的对外接口）

本文写「本设计提供什么」；宿主给我们的接口长什么样、依据在哪，见事实核查文档「外部接口核实表」；pi 侧契约面清单（有 / 无 schema）见本文「外部接口」节。不适用的小节保留标题并写明理由。路径均为本设计新增（执行阶段落地），行号级依据不在本文。术语沿用设计文档「背景与目标」术语首现段，通俗解释：契约 schema = 用 typebox 写的一份机器可读契约（每个 customType 一份，文件在 `packages/extension-protocol/src/contracts/`）；接受集 = 一份 schema 允许通过的全部取值（产出侧 P = 旧 pi 能写出的全部负载，消费侧 C = 新 runtime 能正确解析的全部负载）；包含判定 = 判 P ⊆ C，不成立时给出具体反例值；规范化哈希 = schema 按固定规则序列化后的 sha1，两树同一面哈希相同即免判；no-schema = 契约面改动但没有 schema 文件；产出点断言 = 产出侧写 custom 负载的唯一入口包一层 `Value.Check`，不满足即 throw；能力表 = 按平台的布尔表（值由执行层设计定）。

## 命令

统一入口 `node scripts/compat/judge.mjs <子命令>`，所有子命令支持 `--json`（stdout 输出紧凑 JSON，键值间无空格，供 case 的 `contains:` 断言）；不带 `--json` 输出人读报告。错误码以 JSON `{"error":"<CODE>"}` 打到 stdout 并以非零退出。

退出码契约（全子命令一致）：

| 退出码 | 含义 | 消解动作 |
|---|---|---|
| `0` | 定档——compatible 或 incompatible 都是计算结论（incompatible 附反例值），或校验通过 | 无需消解；incompatible 走非兼容支是合法产品结果 |
| `1` | 未定档——no-schema（to 侧 customType 无 schema / 不在 `CONTRACTS` 索引）或链上缺环 | 写 schema 与索引键（no-schema）；补历史 manifest（缺环） |
| `2` | 用法错误 | 改命令行 |
| `3` | 判定器不能判或输入损坏——undecidable（schema 含越界关键词，stdout 列出关键词）、schema 文件不可加载、索引缺键、pi 版本不可读、to 侧工作区与 tag 不一致 | 改写 schema 避开越界关键词或扩展判定器（undecidable）；修文件 / 对齐 tag（损坏） |

no-schema 与 undecidable 分两个退出码的理由：no-schema 有定义的消解路径（补 schema）与分阶段放行语义（P3 裁决：本地放行、PR 拦、release 红）；undecidable 是判定器能力边界，任何阶段都不放行、不能靠「补文件」消解——分码让 CI 日志一眼区分「作者没写 schema」与「schema 写了但判定器不认」。两态都不产出档位、不补默认值、不静默放行。

| 子命令 | 语义与参数 |
|---|---|
| `faces --tree <git-ref 或目录> [--json]` | 导出契约面哈希表：`git-ref` 形态按 `git show <ref>:packages/extension-protocol/src/contracts/**` 把每个 schema 文件与索引落仓内临时目录 `.run/compat-export/<ref>/`（保持原相对路径，`typebox` 解析到仓根 node_modules；`.run/` 已 gitignore，事实 E4），经 `tsx` 动态 import 加载 `CONTRACTS`；目录形态直接加载目录内索引。对每个面做规范化哈希（算法见「配置」节）。输出 `{ "canonicalVersion": 1, "faces": [ { "id": "<customType>", "payload": "details \| data", "sha1": "<40 hex>" } ] }`（faces 按 id 升序）。索引不可加载 / 导出文件缺 / `CONTRACTS` 非对象 → exit 3 `COMPAT_SCHEMA_UNLOADABLE` |
| `judge --from <git-ref 或目录> --to <git-ref 或目录> [--out <file>]` | 对一对版本树判定：① pi 版本规则——两树根 `package.json` 的 `@earendil-works/pi-coding-agent` 版本不等 → `decision = incompatible`，`reasons = ["pi-version-changed:<from>-><to>"]`，不进后续步骤；② `faces` 两侧导出哈希表；③ 面集合对账：from 有 to 无 → incompatible `face-removed:<id>`；④ 每面哈希相同 → compatible（`fastPath:true`，不跑判定器）；⑤ 其余面跑包含判定器（规则表见「配置」节）。输出 `{ "decision": "compatible \| incompatible \| undecidable \| no-schema", "reasons": [ "<规则>:<路径>[:<反例值>]" ], "faces": [ { "id", "decision", "fastPath" } ], "fastPath": <全部面走快速通道>, "reportHash": "<sha256>" }`。`--to` 为 git ref 且工作区 `packages/extension-protocol/src/contracts/` 与该 ref 有差异 → exit 3 `COMPAT_SCHEMA_DRIFT`（判定的 to 树必须就是发布的那棵树）；两侧均为 git ref 时全部输入按 `git show` 读取、不读工作区。to 树 `customType: '<literal>'` / `appendEntry('<literal>'` 命名的 customType 不在 `CONTRACTS` → `no-schema`，exit 1 + `COMPAT_NO_SCHEMA`。`--out` 落盘完整报告 |
| `judge --pr [--base <git-ref>]` | PR 门禁模式（P3 裁决②；pr-cr-fix 终局 gate 与 ci.yml PR job 调同一脚本）：取 `--base` 到 HEAD 的改动路径（`git diff --name-only <base>...HEAD`；`--base` 缺省取 PR 目标分支，无 PR 上下文时须显式给出，否则 exit 2）。步骤：① 面扫描——在 HEAD 树扫 `extensions/`、`packages/`、`apps/` 下 `.ts`（排除 `__tests__/` 与 `*.test.ts`）里 `customType: '<literal>'` 与 `appendEntry('<literal>'` 的字面量，每个 customType 必须是 `CONTRACTS` 的键，缺 → exit 1 + `COMPAT_NO_SCHEMA`，stdout 逐行 `<customType> -> packages/extension-protocol/src/contracts/<customType>.ts`；② 对 diff 命中的 schema 文件与索引跑一次 from=`--base` → to=HEAD 判定并打印三态（供作者参考；incompatible 不拦——是否接受不兼容是产品决定），undecidable → exit 3；全部通过 → exit 0，stdout `faces-ok`。fixture 形态 `--pr --from <dir> --to <dir>`（面扫描只扫 `--to` 目录，`--base` 可省） |
| `manifest --manifest <manifest.json> --to <release-tag> [--from-range N] [--releases-dir <dir>]` | release 阶段：先核 `git diff --quiet <to> -- packages/extension-protocol/src/contracts/`，不干净 → exit 3 `COMPAT_SCHEMA_DRIFT`；对 to 树跑面扫描，no-schema → exit 1 `COMPAT_NO_SCHEMA`（compat 整份不写）；再对支持范围内每个 from-tag（最近 N 个 release tag，N 缺省 12）取该 from 版本 Release 的 manifest.json 及其资产 digest——无顶层 `commit` 字段 → 该 from 显式跳过（报告 `skipped[].reason=anchor-missing`，不入 entries）；有 → `anchor-verify` 通过后做链式聚合（P2 裁决）：最后一环 to−1→to 用 `judge --from <to−1 tag> --to <to tag>` 现算一次、全部 from 共用；其余环（from→from+1、…、to−2→to−1）从该环 to 版本 Release 的 manifest 资产 `compat.entries` 读取（经 by-tag 直链，事实 B5；读前同样先过 `anchor-verify`），每环抄 `{ fromVersion, toVersion, decision, reasons[], source, fastPath }`，历史环 `source = manifest:<tag>`、现算环 `source = computed`；任一环历史 manifest 缺失 / 损坏 / 缺该环 `entries` → 该 from 非定档（理由 `chain.link-missing` / `chain.link-unreadable` / `chain.link-entry-missing`，exit 1 `COMPAT_UNRESOLVED`）；任一环 undecidable → exit 3 `COMPAT_UNDECIDABLE`；全环齐 → decision = 任一环 incompatible 即 incompatible、否则 compatible，`reasons[]` = incompatible 环的理由。`--releases-dir <dir>`（fixture 与本地调试用）：`<dir>/<tag>/manifest.json` 镜像各 Release 的 manifest 资产，目录集合即 release tag 全集（按 semver 排序），该模式只校验 commit 锚（digest 锚由 B-C8 / B-C9 单独覆盖）；缺省走 GitHub by-tag 直链。任一 from 非定档、锚定不一致或输入损坏 → exit 1 / 3，`compat` 字段整份不写（tmp + rename，不留半份） |
| `anchor-verify --from <git-ref> --anchor-commit <sha> [--manifest <manifest.json> --anchor-manifest-sha256 <sha256>]` | 锚定校验（`manifest` 子命令对每个 from-tag 与每个历史环先调）：`git rev-parse <from>^{commit}` 必须等于 `--anchor-commit`（from 版本 manifest 顶层 `commit` 字段）；给出 `--manifest` 时其文件 sha256 必须等于 `--anchor-manifest-sha256`（from 版本 Release 资产 digest）。任一不等 → exit 1 + `COMPAT_ANCHOR_MISMATCH`；一致 → exit 0，stdout `anchor-matched`。锚定记录来源与检出口径见「存储」节「锚定记录」 |
| `manifest-validate --manifest <manifest.json>` | 升级时同款校验（main 侧复用同一模块的 JS 版）：缺 `compat` → exit 1 + `COMPAT_MANIFEST_MISSING`；`schemaVersion` 不识别或类型错 → exit 1 + `COMPAT_MANIFEST_INVALID`；合法 → exit 0，stdout `manifest-valid` |
| `selftest --contracts <dir> [--json]` | 判定器自测试（P5 改写：等价类枚举输入）：加载 `<dir>` 下 `CONTRACTS` 全部面，对每面生成变异矩阵——enum 加值 / 删值、const 改值、叶子 type 改写（含 integer ↔ number、unknown 叶子）、required 加 / 减、可选键加 / 删、additionalProperties 切换、union 成员加 / 删——得到 (P, C) 配对；对每对按叶子守卫划分等价类并按字段分解枚举代表值（每次只变异一个字段的等价类、其余字段取合法基线——每个字面量一类 + 「其他」一类；每个 typeof 守卫一类 + 缺失一类；string / number 叶子取「空 / 非空 / 缺失」代表；必需字段缺失组合另枚举；字段间独立性由 schema 内无跨字段约束保证，跨字段约束关键词已列为 undecidable），规模 = 字段数 × 每字段类数（调研报告第 2.4 节的全乘积估算约 2.6×10^7，按字段分解后为数千量级），用 typebox `Value.Check` 得真值：P 接受的代表值全部被 C 接受 ⇒ 真值 compatible；存在 P 接受而 C 拒绝的代表值 ⇒ 真值 incompatible 且该值即反例。断言：判定器结论与真值一致；判 incompatible 时判定器给出的反例经 `Value.Check(P)` 为真且 `Value.Check(C)` 为假。输出 `{ "pairs": <n>, "mismatches": 0, "counterexamplesVerified": <n> }`；mismatches > 0 → exit 1 |
| `explain <compatible \| incompatible \| undecidable \| no-schema>` | 打印该态定义、成立条件、处置（人读） |

## 工具

不适用：判定机制不注册任何 pi 工具或模型可调用工具。三态由计算给出，无复核记录、无 agent 复核环节。

## 配置

契约 schema 是仓内 TS 模块（读时校验——`faces` / `judge` / `selftest` 加载即校验，非法 exit 3），写入只走 PR。from 侧取自 git 对象，to 侧与 from 侧按规则表比对，没有「登记表差集」规则：面的增减本身即是判定输入（from 有 to 无 → incompatible；to 有 from 无 → 不参与）。

依赖声明：判定器落位包的 package.json（落位 `scripts/compat/` 时 = 仓根 `package.json`）须声明判定器实际 import 的每个依赖。仓根已声明 `typescript`；`tsx` 对仓根是 phantom dep（hoisted 布局下运行时可解析，事实 X1 限定），用到即加入仓根 devDependencies；`typebox` 已在根 node_modules（1.3.27，事实 X20），由 `packages/extension-protocol/package.json` 新增精确版本依赖 `"typebox": "1.3.27"`（与仓内 14 个扩展包同版）承接——runtime tsup `noExternal` 是否须加 typebox 由执行阶段按 `bash scripts/validate-runtime-bundle.sh` 定（AGENTS.md 规则 12②）。声明不引入新版本（lock 中仅一版），lock 只随 importer 段变化，随同一 PR 提交。

### 契约 schema 约定

| 项 | 约定 |
|---|---|
| 位置 | `packages/extension-protocol/src/contracts/<customType>.ts`，一文件一面，文件名 = customType 字面量（产出侧 subagent-core / extensions 与消费侧 shared / runtime 的既有共同依赖包；`@taiji/shared` 不是产出侧依赖，论据 X22） |
| 允许的 import | 只允许 `import { Type, type Static } from "typebox"`——单文件可由 `git show` 导出后独立加载，不依赖仓内其他模块 |
| 导出 | `const <Name>Schema = Type.Object({ … }, { additionalProperties: false })`（叶子用 `Type.String` / `Type.Number` / `Type.Literal` / `Type.Union` / `Type.Optional` / `Type.Array`；可判定子集见规则表）；`type <Name> = Static<typeof <Name>Schema>`；`const <Name>Contract = { customType, payload: "details" \| "data", stripUnknown: true, schema: <Name>Schema }`——`stripUnknown` 声明消费侧是否先 `Value.Clean` 剥离未知键（规则 `additionalProperties` 的输入；现状读侧行为 = 剥离不拒绝，事实 X12，故 bg-notify 面声明 true） |
| 索引 | `packages/extension-protocol/src/contracts/index.ts` 导出 `CONTRACTS` 对象（键 = customType，值 = 各面 Contract）——唯一登记处：判定器面枚举、`--pr` 面扫描的对照集、消费侧派发表（`COMPLETE_NOTIFY_CUSTOM_TYPES` 等）都从 `Object.keys(CONTRACTS)` 派生 |
| 产出侧类型层 | 产出侧负载字面量 `satisfies Static<typeof <Name>Schema>`（编译期越界即 tsc 红）；运行期写入经 `assertDetails`（见「产出点断言」） |
| 值域写法 | 字符串字面量联合用 `Type.Union([Type.Literal(...), …])`；消费侧接受集以此为准（不写 `Type.Unknown` / `Type.Any` 叶子——规则表把它们判为 P 侧 incompatible / C 侧 compatible，不表达业务值域） |

### 规范化哈希

`canonicalJson(value)`：对象键按 Unicode 码点升序递归排序；数组保持元素顺序（enum / union 的成员序不影响语义，但保序让算法显然确定、无需二次约定——序不同只是哈希不同、退化为全量判定，结论不受影响）；number 按 `JSON.stringify` 规则；输出紧凑 `JSON.stringify`（无空格）；`sha1 = node:crypto createHash("sha1").update(json).digest("hex")`。`canonicalVersion: 1` 随哈希表写入 manifest 顶层。单一实现 `scripts/compat/canonical.mjs`，算法变更 = 历史哈希全部不可比（设计文档非功能表「规范化序列化稳定性」行）。

### 包含判定器规则表（按序；P = from 侧 schema，C = to 侧 schema）

| 规则 | 输入形态 | 判定 | 反例形态 |
|---|---|---|---|
| `hash-identity` | 该面 P 与 C 的 sha1 相同 | compatible，`fastPath:true`，不跑以下规则 | — |
| `pi-version` | 两树根 `package.json` 的 pi 包版本不等 | 整对 incompatible，不进任何面规则 | `pi-version-changed:<from>-><to>` |
| `face-presence` | from 有 to 无的面 | incompatible（旧 pi 仍在写、新 runtime 不再消费） | `face-removed:<customType>` |
| `enum` | `Type.Union` 的 `Type.Literal` 成员集合 | P 的每个字面量 ∈ C ⇒ compatible | `enum-value-missing:<路径>:<P 有 C 无的值>`（status 枚举增值 / 收窄的归位：P.enum ⊄ C.enum 即此反例，不再有「必需字段枚举增值」特殊规则） |
| `const` | `Type.Literal` 单值（或 const 对 const） | 深等 ⇒ compatible；P 单 const ∈ C 的 enum ⇒ compatible | `const-mismatch:<路径>:<P 的值>` |
| `type 叶子包含表` | 叶子 type | 同名 type 相互包含；`integer ⊆ number`；`null` / `undefined` 各自独立；P 侧 `Type.Unknown` / `Type.Any` 叶子 ⇒ incompatible（产出集无界）；C 侧 `Type.Unknown` 叶子 ⇒ compatible | `type-not-subsumed:<路径>:<P type> not-in <C type>` / `producer-leaf-unbounded:<路径>` |
| `required` | `Type.Object` 的 required 集合 | C.required ⊆ P.required（C 要求的必需字段 P 必保证产出）⇒ compatible；P.required 多于 C.required ⇒ compatible（多出的字段按 properties 递归） | `required-missing:<路径>:<字段>` |
| `properties 递归` | P.properties 的每个键 | 键 ∈ C.properties ⇒ 对该键递归本表；键 ∉ C.properties ⇒ 交 `additionalProperties` 规则 | 反例路径带属性名前缀 |
| `additionalProperties` | P 有 C.properties 之外的键 | C 契约 `stripUnknown:true`（消费侧先 `Value.Clean` 剥离未知键）⇒ compatible；`stripUnknown:false` ⇒ incompatible | `additional-key-rejected:<路径>:<键>` |
| `anyOf`（含 `Type.Union`） | P 或 C 任一为 anyOf | P 的每个成员 ⊆ C 的某一成员 ⇒ compatible；P 单成员 ⊆ 某一 C 成员 ⇒ compatible | `union-member-uncovered:<路径>:<成员>` |
| `oneOf` | C 为 oneOf | 成员按同一属性上的 const / enum 判别值两两可区分 ⇒ 按 anyOf 规则判；否则 ⇒ undecidable | `undecidable-keyword:oneOf-indiscriminable:<路径>` |
| `array / tuple` | `Type.Array` items / `Type.Tuple` 前缀项 | items 递归；tuple 按位递归且 P 的长度 ⊆ C 允许长度 | `type-not-subsumed:<路径>[i]` / `tuple-length-not-subsumed:<路径>` |
| `bounds` | minLength / maxLength / minimum / maximum / minItems / maxItems | P 无界 ⇒ 要求 C 无界；双有界 ⇒ 区间包含 | `bounds-not-subsumed:<路径>` |
| `undecidable 关键词` | `pattern` / `format` / `patternProperties` / `propertyNames` / `not` / 嵌套 `if-then-else` / `$ref` 超过展开深度（3）/ `Record` / `Transform` / 非值类型叶子（Date / BigInt / Uint8Array / Symbol）/ P 侧 `allOf` 无充分成员（每个成员都 ⊆ C 才算充分） | ⇒ undecidable，exit 3 | `undecidable-keyword:<关键词>:<路径>`，stdout 列出全部命中关键词 |
| `no-schema` | to 树 `customType: '<literal>'` / `appendEntry('<literal>'` 命名的 customType 不在 `CONTRACTS` | ⇒ no-schema，exit 1 | `COMPAT_NO_SCHEMA` + 逐行 `<customType> -> <期望路径>` |

有限域逐值比对是证明而非概率检验：本仓契约面的叶子全是字面量联合 + 固定结构 + 数值 / 字符串叶子（无 pattern / format），全部落在可判定子集内（调研报告第 1 节结论 2）。

### 三态退出码与 P3 三阶段门禁

| 态 | 退出码 | 本地 commit / CI 非 PR job | PR 阶段（pr-cr-fix 终局 gate + ci.yml PR job） | release（manifest 写入前） |
|---|---|---|---|---|
| compatible | 0 | 放行 | 放行 | 写入 `decision = compatible` |
| incompatible | 0 | 放行 | 放行（打印反例供作者与评审参考；是否接受不兼容是产品决定） | 写入 `decision = incompatible`，发布不阻断 |
| undecidable | 3 | 不接入判定，不涉及 | 红（schema 须改写到可判定子集，或扩展判定器） | 红，compat 整份不写 |
| no-schema | 1 | 放行（`judge --pr` 不接入；手跑可见记录） | 红（补 schema 与索引键） | 红，compat 整份不写 |

### 产出点断言

```ts
// packages/extension-protocol/src/contracts/assert.ts
import { Value, type Static, type TSchema } from "typebox";
export class CompatContractViolation extends Error {
  readonly code: "COMPAT_PRODUCER_SCHEMA_VIOLATION" | "COMPAT_NO_SCHEMA";
  readonly customType: string;
  readonly errors: { path: string; message: string }[];
}
export function assertDetails<T extends TSchema>(schema: T, customType: string, value: unknown): Static<T>;
export function assertContractPayload(payload: { customType: string; details?: unknown; data?: unknown }): void;
```

语义：`assertDetails` 跑 `Value.Check(schema, value)`，为假 → throw `CompatContractViolation`（`code = COMPAT_PRODUCER_SCHEMA_VIOLATION`，`errors` 取 `[...Value.Errors(schema, value)]` 的路径与消息，如 `path = /status`），为真 → 返回 `Static<T>`；不做 `Clean`、不降级为无 details 发送（ADR-0122 ⑧）。`assertContractPayload` 按 `payload.customType` 从 `CONTRACTS` 取 schema 后调用 `assertDetails`，customType 不在索引 → throw `code = COMPAT_NO_SCHEMA`（运行时同样不静默）。单一入口 = `extensions/shared/delivery-port/src/delivery-port.ts` 的 `deliver(envelope)`（custom 通知唯一执行者，AGENTS.md「Pi Extension 源码」段）在构造投递前调用 `assertContractPayload(envelope.payload)`；不经 delivery-port 的直接 `pi.sendMessage` / `pi.appendEntry` 调用点由 `satisfies` 在编译期兜住、运行期不兜（登记边界，设计文档方案对比表 A 行「不覆盖」）。产出侧类型层：`details: Static<typeof SubagentBgNotifyDetailsSchema>` + 字面量 `satisfies`。

### 消费侧 schema 驱动

```ts
// packages/shared/src/message.ts（改造后）
import { CONTRACTS } from "@zhushanwen/extension-protocol";
export const COMPLETE_NOTIFY_CUSTOM_TYPES: ReadonlySet<string> = new Set(Object.keys(CONTRACTS).filter(isCompleteNotify));
export function parseBgNotifyDetails(details: unknown): BgNotifyDetails | null { /* = parseContract(CONTRACTS["subagent-bg-notify"], details) */ }
```

`parseContract(contract, value)`：`Value.Clean(contract.schema, value)` 剥离未知键（`stripUnknown:true` 时）→ `Value.Check` → 真返回 `Static`，假返回 `null`（与现状「必需字段非法 → 整条 null」一致，事实 C5 / X12）。可选字段非法值：schema 驱动 = 整条 null，比现状「丢字段保记录」严（调研探针 typebox-probe 对拍，论据 X21）；执行阶段按 fixture 决定是否以 lenient-optional 预处理复刻旧行为——两个选择都保证「契约集 ⊆ 接受集」，判定器以声明的 schema 为准、不受该选择影响。若因 bytes 稳定性（属性写入顺序 = JSON.stringify 序列化依赖属性序，事实 C5 writer 表）保留手写 writer，则手写解析器须通过穷举等价测试：对契约集按叶子守卫枚举等价类代表值，断言全部接受且必需字段保真（契约集 ⊆ 手写接受集）；消费侧 `apply-entry` 等价性测试族（live ≡ reload，事实 D7）照跑。

## 存储

### manifest `compat` 字段

```json
"compat": {
  "schemaVersion": 1,
  "canonicalVersion": 1,
  "generatedBy": "scripts/compat/judge.mjs@<package.json version>",
  "fromRange": 12,
  "entries": [
    { "fromVersion": "0.14.0", "decision": "compatible", "reasons": [], "fastPath": true,
      "faces": [ { "id": "subagent-bg-notify", "fromHash": "<sha1>", "toHash": "<sha1>", "decision": "compatible" } ],
      "reportHash": "<sha256>",
      "chain": [ { "fromVersion": "0.14.0", "toVersion": "0.14.1", "decision": "compatible", "reasons": [], "source": "computed", "fastPath": true } ] },
    { "fromVersion": "0.13.6", "decision": "incompatible",
      "reasons": ["enum-value-missing:status:done"],
      "faces": [ { "id": "subagent-bg-notify", "fromHash": "<sha1>", "toHash": "<sha1>", "decision": "incompatible" } ],
      "reportHash": "<sha256>",
      "chain": [ { "fromVersion": "0.13.6", "toVersion": "0.14.0", "decision": "compatible", "reasons": [], "source": "manifest:v0.14.0", "fastPath": false },
                 { "fromVersion": "0.14.0", "toVersion": "0.14.1", "decision": "compatible", "reasons": [], "source": "computed", "fastPath": true } ] }
  ]
}
```

字段语义：`fromVersion` 为 strip 前导 v 的纯三位版本号（与 `LatestReleaseInfo.version` 同口径，升级时按当前运行版本精确匹配）；`decision` 为机器结论三态之一（manifest 只写 compatible / incompatible，undecidable 与 no-schema 不进 manifest）；`reasons[]` 为带规则名的反例项，取 incompatible 环的理由；`faces[]` 逐面记录 from / to 规范化哈希与面级结论（复核「为什么 v1→v4 不兼容」时据此定位是哪一面、哪一版变了）；`fastPath` 为真表示全部面走哈希快速通道；`chain[]` 为逐环明细 `{ fromVersion, toVersion, decision, reasons[], source, fastPath }`，`source` 取 `computed`（本次 release 现算的最后一环）或 `manifest:<tag>`（抄自该环 to 版本 Release 的 manifest `entries`）；整条 `decision` = 任一环 incompatible 即 incompatible、否则 compatible；`reportHash` 指向 CI 链式聚合报告；顶层 `fromRange` 记录本次生效的支持范围（超出范围的 from 不在 `entries`）；顶层 `canonicalVersion` 标记 `faces[].*Hash` 的规范化算法版本。顶层新增 `commit` 字段（构建 checkout 的 `git rev-parse HEAD`，由 generate-manifest.sh 与 `version` / `releasedAt` 同级写入）= 锚定记录的 commit 来源。

位置与写入：release 阶段由 `manifest` 子命令写入「Merge platform manifests」步骤产出的 manifest.json，随 Release 资产发布；升级时经 by-tag 直链拉取（事实 B5）。原子性：CI 写 tmp + rename；main 侧只读。

损坏时行为：缺 `compat` → 走不兼容分支并记 `COMPAT_MANIFEST_MISSING`；`schemaVersion` 不识别或类型错 → 不兼容分支并记 `COMPAT_MANIFEST_INVALID`；`entries` 中无当前运行版本（超出 `fromRange`，或该版本缺锚被跳过）→ 不兼容分支并记 `COMPAT_FROM_ENTRY_MISSING`。三种情况都不猜、不默认兼容。

格式演进：字段带 `schemaVersion` 与 `canonicalVersion`，读侧兼容读旧格式（缺字段即走不兼容分支）；不迁移旧 manifest（旧 release 产物不可变），重建代价与处置见设计文档非功能表。

### 锚定记录（from 版本 Release 资产）

锚定记录不是独立文件：from 版本 Release 的 `manifest.json` 资产本身即记录——其顶层 `commit` 字段 = 该版本发布时 tag 解析的 commit SHA，其 GitHub 资产 digest = 内容 sha256。release 阶段对支持范围内每个 from-tag：取该 from 版本 Release 的 manifest.json 与 digest → `anchor-verify`（commit 与 `git rev-parse <from-tag>^{commit}` 比对、文件 sha256 与 digest 比对）→ 通过才读该 from 的 git 对象与链式聚合；链上每个历史环的来源 manifest 同样先过 `anchor-verify` 再读其 `entries`（P2 链式聚合与 P9 锚定共用同一 by-tag 直链依赖，论据 F-P2）。检出能力：tag 被改写（commit 不等）、资产内容损坏（sha256 不等）；不可检出：资产被整体替换且与新 tag 一致的协同改写（靠发布纪律，GitHub 侧零保护——事实 X3 否定依据，设计文档裁决记录 P9）。缺锚（旧 manifest 无 `commit` 字段）= 该 from 版本不入 entries，升级时走不兼容分支（与设计文档非功能表「格式演进」行一致）。

### 判定报告

`judge --out <file>` 指定路径，CI 落 artifact `compat-report-<from>-<to>.json`；内容 = 两侧哈希表 + 逐面结论 + 反例 + 越界关键词清单（如有）；`reportHash` = 该文件 sha256。链式聚合另落 `compat-report-chain-<from>-<to>.json`（逐环来源与抄录明细 + `skipped[]`），entry 的 `reportHash` 指向它；环级报告哈希记录在该聚合报告内，不进 manifest。无复核记录文件。

## 外部接口

pi 1.0.0 实装的扩展 API 契约面清单（调研报告第 2.7 节，GRADE 标注：A = 本仓实装核对；B = 单一官方页面；未核实 = 不当事实用）。判定器只覆盖其中「customType 键控的 custom 负载」一类；其余面在显式不做表登记归宿。

| 契约面 | 位置（dist/core/…） | 类型 | 运行时 schema | 本设计处置 | GRADE |
|---|---|---|---|---|---|
| `sendMessage` 的 `details` | extensions/types.d.ts:1213 → messages.d.ts:32 | `T = unknown` | 无 | 契约面（产出点断言 + schema） | A |
| `appendEntry(customType, data)` → `CustomEntry.data` | extensions/types.d.ts:1227 → session-manager.d.ts:81 | `T = unknown` | 无 | 契约面（payload = data） | A |
| `CustomMessageEntry.details`（落盘） | session-manager.d.ts:109 | `T = unknown` | 无 | 同 `sendMessage.details` 的持久化形态，消费侧经 session JSONL / RPC `get_entries` 读到 | A |
| `CompactionEntryDraft.details` | extensions/types.d.ts:736 | `unknown` | 无 | 本簇不建 schema（无 taiji 产出侧消费链） | A |
| `ToolResultEventResult.details` / `AgentToolResult.details` | extensions/types.d.ts:1071 / :993 | `unknown` | 无 | 工具产出 details，按工具名键控——显式不做表登记 | A |
| `BeforeAgentStartEventResult.message.details` / `SessionBeforeTreeResult.summary.details` | extensions/types.d.ts:1083 / :1102 | `unknown` | 无 | 本簇不建 schema（进程内事件，不跨版本持久） | A |
| `registerMessageRenderer<T>` / `registerEntryRenderer<T>` | extensions/types.d.ts:1207 / :1211 | 幻影 T | 无 | 渲染侧自行防御，不属判定面 | A |
| 工具入参 `ToolDefinition.parameters` | extensions/types.d.ts:451 | `TParams extends TSchema` | **有**：pi-ai validation.js:280 `Compile + Check` | pi 自己的契约，不属本判定；佐证 typebox 在 pi 进程内可用（事实 X17） | A |
| 工具产出 `ToolDefinition.outputSchema`（可选） | extensions/types.d.ts:462 | `TSchema` | 有则声明；结果侧是否强制校验未核实 | — | A / 未核实 |
| RPC `get_entries` 响应 `entries: SessionEntry[]` | modes/rpc/rpc-types.d.ts:354 | TS 接口 | 无 | 落盘 custom 负载的读通道，taiji runtime 读到即裸 JSON（事实 C5 消费链） | A |
| 下行 RPC 命令 payload（taiji → pi） | modes/rpc/rpc-types.d.ts 命令联合 | TS 接口 | 无 | 同一判定器换方向；清单未盘点，归下一簇（显式不做表） | 未核实（清单） |

## 挂点

| 挂点 | 职责边界 | 降级行为 |
|---|---|---|
| release.yml「Merge platform manifests」之后、创建 Release 之前（可插入区间 :169–220，事实 X4） | `manifest` 子命令：to 侧漂移核验 + 面扫描 → 支持范围内逐 from-tag 锚定校验 → 链式聚合（现算最后一环 + 读历史环）→ 写 `compat`（含 `chain[]` / `faces[]` 与顶层 `fromRange` / `canonicalVersion`）；manifest 顶层写 `commit` 字段 | 非定档（含链上缺环）、锚定不一致或输入损坏 → 步骤红，Release 不创建 |
| PR CI（ci.yml PR job） | `judge --pr --base <pr-base-sha>`（与 pr-cr-fix 调同一脚本，不维护两套）；PR job 的 `actions/checkout` 须改 `fetch-depth: 0`（`judge --pr` 要 diff PR base 到 head，浅克隆拿不到 base；事实 X10） | 红 = 阻断合并，与既有 invariants 同口径 |
| pr-cr-fix skill 终局 gate（P3 裁决②；skill 实体在 workspace `.agents/skills/`，symlink 共享、不入 git——AGENTS.md 规则 14） | 只加一行调用 `node scripts/compat/judge.mjs judge --pr --base <目标分支>`：customType 无 schema → 红；undecidable → 红；检查本体在 `scripts/compat/`（入 git 可 review） | 未经 pr-cr-fix 直接合并的 PR 不经此档，由 release 阶段③兜住（no-schema → 红）；本地 commit 与 CI 非 PR job 放行 |
| delivery-port `deliver(envelope)`（`extensions/shared/delivery-port/src/delivery-port.ts:653`，custom 通知唯一执行者） | 构造投递前调用 `assertContractPayload(envelope.payload)`：`Value.Check` 假 → throw，不写投递日志、不发送 | 不降级：失败显式上报（pi 进程日志 + 上层失败回执），ADR-0122 ⑧ |
| 产出侧 notifier `deliverViaPort` 的 `details`（`packages/subagent-core/src/execution/notify/notifier.ts:532`） | 类型改为 `Static<typeof SubagentBgNotifyDetailsSchema>`（替换 notifier 自有的 `BgNotifyRecord` 与 shared 的镜像接口，事实 C5 / X22），字面量 `satisfies` | 编译期拦住字面量越界；运行期由 delivery-port 断言兜 |
| 消费侧 `parseBgNotifyDetails`（`packages/shared/src/message.ts:419`）与 `COMPLETE_NOTIFY_CUSTOM_TYPES`（`packages/shared/src/message.ts:36`） | 解析改 schema 驱动（`parseContract`）；派发表从 `Object.keys(CONTRACTS)` 派生，消除单源外裸字面量（事实 C4） | 非法负载 → null（现状一致）；未知键剥离（现状一致，X12） |
| main gateway install handler：`triggerRestart` 为 true 之后、`app.quit` 之前（接缝位于替换脚本已 detached spawn 之后——`orchestrator.ts:512` → `platform-updater.ts:125-132`，脚本等父 PID 退出才换装） | `resolveCompatDisposition(manifest.compat, currentVersion)` 选分支：incompatible → 非兼容对话框已确认 → 现状 `app.quit`；compatible → `CompatibleRestartHandler.onCompatibleRestart(context)` | compat 缺失 / 损坏 / 无条目 → 不兼容支（记对应错误码） |
| main 兼容支接缝 `CompatibleRestartHandler`（接口：`onCompatibleRestart(context: { fromVersion, toVersion }): Promise<void>`；默认绑定 = 现状全量重启） | 执行层落地后替换绑定；本设计只定义接口与默认绑定 | 未绑定 → 显式回落全量重启并记 `COMPAT_EXECUTION_LAYER_UNBOUND`，不声称保留任务 |
| renderer 确认对话框两处入口：侧栏 `UpdateButton.vue:151-168`（`sidebar.update.*`）+ 设置页 `UpdateCheckCard.vue:212-231`（`settings.system.*`），共用 `useUpdateInstallActions` | 按 `latestRelease.compat.decision` 与 `keepsPiAlive`（preload 只读通道，见「preload 只读通道」行）选文案与按钮（P1 裁决）：incompatible 或缺 compat：警告文案 +「退出并升级」+「稍后」，标注「需完全退出」（B-D10）；compatible ∧ keepsPiAlive：现有标题与按钮 + 正文换 `confirmInstallKeptAlive`（去掉「将中断当前所有任务」子句）+ 标注「重启不中断 pi」（B-D8）；compatible ∧ ¬keepsPiAlive：现有文案 + 标注「兼容升级，但本平台暂不支持保活 pi，重启会中断」（B-D9）。标注行 testid 两处各加 `update-confirm-pi-interruption` / `settings-update-confirm-pi-interruption`，文案 key `piInterruptionKeptAlive` / `piInterruptionInterrupted` / `piInterruptionFullExit`（renderer locale 与 ui locale 两组同后缀，`confirmInstallKeptAlive` 同补）；非兼容变体两处同改——testid `update-confirm-incompatible` / `update-postpone`、`settings-update-confirm-incompatible` / `settings-update-confirm-postpone` | compat 缺失 → 非兼容文案；`keepsPiAlive` 取不到（通道未下发）→ 按 false 显示「会中断」，不显示「不中断」 |
| preload 只读通道 `getCompatibleRestartCapability(): { keepsPiAlive: boolean }`（P1）与 shared 纯函数 `resolvePiInterruptionLabel(decision, keepsPiAlive)` | main 启动时算一次：`keepsPiAlive = COMPATIBLE_RESTART_CAPABILITIES[process.platform] && compatibleRestartHandlerBound`——能力表是 shared 常量（按平台布尔表，初值由执行层设计定，下一簇），`compatibleRestartHandlerBound` = 兼容支接缝不是默认绑定；改能力表为 true 的前置 = 同一 PR 绑定执行层。renderer 两处弹框据 `decision` 与 `keepsPiAlive` 选标注（`kept-alive` / `interrupted` / `full-exit`） | 两条件缺一 → `keepsPiAlive=false`（B-D11：能力表被误开也不显示「不中断」） |
| shared `LatestReleaseInfo` | 新增可选字段 `compat?: CompatVerdictSummary`（`decision` / `reasons`）；preload 与 renderer `lib/ipc.ts` 全字段直通（事实 X6），类型 SSOT 在 shared；数据层到达 main 须下方三处接入 | 缺字段 = 走不兼容分支 |
| main `apps/electron/main/release-checker.ts:489-490` manifest 惰性拉取条件 | `needsManifest = targetAssets.some((a) => a.sha256 === undefined)` 须扩为「目标资产缺 sha256 或 `info.compat` 缺失」——GitHub 源由 `asset.digest` 提供 sha256 时现状不拉 manifest，compat 到不了 main | 条件不扩 → compat 恒缺失 → 升级时恒走不兼容支（B-C6） |
| main `apps/electron/main/release-checker.ts:636-652` `parseManifestAssets` | 现状只提取 `assets[*].{sha256, size}`、顶层其他键丢弃；须并列提取顶层 `compat` 原样对象（校验交给 `manifest-validate`，不在解析层裁剪） | 不接入 → compat 在解析层被丢（B-C6） |
| main `apps/electron/main/release-checker.ts:187-203` `buildLatestReleaseInfo` | 显式字段表构造 `LatestReleaseInfo`、不 spread 外部对象；须新增 `compat` 显式字段透出解析结果（缺 compat 时为 undefined，不补默认值） | 不接入 → compat 不进 `LatestReleaseInfo`（B-C7） |
| 孤儿收割判据 | 不改；登记约束：接回窗口内不得满足收割合取（事实 A7） | — |
