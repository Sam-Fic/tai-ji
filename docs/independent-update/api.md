# API 文档：自动升级兼容性判定机制（交付物自身的对外接口）

本文写「本设计提供什么」；宿主给我们的接口长什么样、依据在哪，见事实核查文档「外部接口核实表」；pi 侧契约面清单（有 / 无 schema）见本文「外部接口」节。不适用的小节保留标题并写明理由。路径均为本设计新增（执行阶段落地），行号级依据不在本文。术语沿用设计文档「背景与目标」术语首现段，通俗解释：契约 schema = 用 typebox 写的一份机器可读契约（每个 customType 一份，文件在 `packages/extension-protocol/src/contracts/`）；接受集 = 一份 schema 允许通过的全部取值（产出侧 P = 旧 pi 能写出的全部负载，消费侧 C = 新 runtime 能正确解析的全部负载）；包含判定 = 判 P ⊆ C，不成立时给出具体反例值；规范化哈希 = schema 按固定规则序列化后的 sha1，两树同一面哈希相同即免判；no-schema = 契约面改动但没有 schema 文件；产出点断言 = 产出侧写 custom 负载的唯一入口包一层 `Value.Check`，不满足即 throw；能力表 = 按平台的布尔表（值 = 执行层在该平台九项子问题是否全部有解，取值 mac true / win false / linux false；第三簇起不再手写，由文件系统语义按公式派生，见「跨平台端口」章）；端口 = 跨平台抽象的一种形态——一份接口说「能做什么」、每个平台一个实现说「在这台 OS 上怎么做」、一个工厂是唯一选择点（第三簇新增「跨平台端口」章与「升级脚本模板」节）；holder = 替 runtime 持有 pi 三条管道的长生命周期持有者进程（第二簇新增「holder 协议」章）；平台包 = taiji 自发的 pi 二进制 npm 分发包 `@zhushanwen/pi-binary-<platform>-<arch>`（第四簇新增「pi 分发协议」章）；runtime-cache = 数据目录内 pi 运行文件的版本化缓存区 `<dataDir>/runtime-cache/pi-<版本>/`；SRI = registry 元数据 `dist.integrity`（sha512）承载的完整性校验格式。

## 命令

统一入口 `node scripts/compat/judge.mjs <子命令>`，所有子命令支持 `--json`（stdout 输出紧凑 JSON，键值间无空格，供 case 的 `contains:` 断言）；不带 `--json` 输出人读报告。错误码以 JSON `{"error":"<CODE>"}` 打到 stdout 并以非零退出。

退出码契约（全子命令一致）：

| 退出码 | 含义 | 消解动作 |
|---|---|---|
| `0` | 定档——compatible 或 incompatible 都是计算结论（incompatible 附反例值），或校验通过 | 无需消解；incompatible 走非兼容支是合法产品结果 |
| `1` | 未定档——no-schema（to 侧 customType 无 schema / 不在 `CONTRACTS` 索引），或链上 tag 缺失（`COMPAT_CHAIN_LINK_MISSING`，no-schema 口径：每环 git 现算，tag 不存在或其 contracts 路径在 git 对象中缺失） | 写 schema 与索引键（no-schema）；补 tag / 修复历史提交中的 contracts 路径（链上 tag 缺失） |
| `2` | 用法错误 | 改命令行 |
| `3` | 判定器不能判或输入损坏——undecidable（schema 含越界关键词，stdout 列出关键词）、 schema 文件不可加载、索引缺键、 pi 版本不可读、 to 侧工作区与 tag 不一致 | 改写 schema 避开越界关键词或扩展判定器（undecidable）；修文件 / 对齐 tag（损坏） |

no-schema 与 undecidable 分两个退出码的理由：no-schema 有定义的消解路径（补 schema）与分阶段放行语义（P3 裁决：本地放行、 PR 拦、 release 红）；undecidable 是判定器能力边界，任何阶段都不放行、不能靠「补文件」消解——分码让 CI 日志一眼区分「作者没写 schema」与「schema 写了但判定器不认」。两态都不产出档位、不补默认值、不静默放行。

| 子命令 | 语义与参数 |
|---|---|
| `faces --tree <git-ref 或目录> [--json]` | 导出契约面哈希表：`git-ref` 形态按 `git show <ref>:packages/extension-protocol/src/contracts/**` 把每个 schema 文件与索引落仓内临时目录 `.run/compat-export/<ref>/`（保持原相对路径，`typebox` 解析到仓根 node_modules；`.run/` 已 gitignore，事实 E4），经 `tsx` 动态 import 加载 `CONTRACTS`；目录形态直接加载目录内索引。对每个面做规范化哈希（算法见「配置」节）。输出 `{ "canonicalVersion": 1, "faces": [ { "id": "<customType>", "payload": "details \| data", "sha1": "<40 hex>" } ] }`（faces 按 id 升序）。索引不可加载 / 导出文件缺 / `CONTRACTS` 非对象 → exit 3 `COMPAT_SCHEMA_UNLOADABLE` |
| `judge --from <git-ref 或目录> --to <git-ref 或目录> [--out <file>]` | 对一对版本树判定：① pi 版本规则（原 T13 短路）随分发解耦收窄移除（第四簇，P17）：判定器不再因 pi 版本不等判 incompatible、不再短路面判定——面判定照跑（渡口窗口内旧 pi 写出的负载仍由新 runtime 读取）；pi 版本契约的承载点移至发布组合验证（C-proc-08 四包版本门禁 +  docs/pi-semantics.json  verifiedWith 探针）与 manifest `piVersion` + `piAssets` 锚定（「pi 分发协议」章）；pi 版本 bump 是 pi 独立升级支的正常输入而非 taiji 侧不兼容证据；② `faces` 两侧导出哈希表；③ 面集合对账：from 有 to 无 → incompatible `face-removed:<id>`；④ 每面哈希相同 → compatible（`fastPath:true`，不跑判定器）；⑤ 其余面跑包含判定器（规则表见「配置」节）。输出 `{ "decision": "compatible \| incompatible \| undecidable \| no-schema", "reasons": [ "<规则>:<路径>[:<反例值>]" ], "faces": [ { "id", "decision", "fastPath" } ], "fastPath": <全部面走快速通道>, "reportHash": "<sha256>" }`。`--to` 为 git ref 且工作区 `packages/extension-protocol/src/contracts/` 与该 ref 有差异 → exit 3 `COMPAT_SCHEMA_DRIFT`（判定的 to 树必须就是发布的那棵树）；两侧均为 git ref 时全部输入按 `git show` 读取、不读工作区。to 树 `customType: '<literal>'` / `appendEntry('<literal>'` 命名的 customType 不在 `CONTRACTS` → `no-schema`，exit 1 + `COMPAT_NO_SCHEMA`。`--out` 落盘完整报告 |
| `judge --pr [--base <git-ref>]` | PR 门禁模式（P3 裁决②；pr-cr-fix 终局 gate 与 ci.yml PR job 调同一脚本）：取 `--base` 到 HEAD 的改动路径（`git diff --name-only <base>...HEAD`；`--base` 缺省取 PR 目标分支，无 PR 上下文时须显式给出，否则 exit 2）。步骤：① 面扫描——在 HEAD 树扫 `extensions/`、 `packages/`、 `apps/` 下 `.ts`（排除 `__tests__/` 与 `*.test.ts`）里 `customType: '<literal>'` 与 `appendEntry('<literal>'` 的字面量，每个 customType 必须是 `CONTRACTS` 的键，缺 → exit 1 + `COMPAT_NO_SCHEMA`，stdout 逐行 `<customType> -> packages/extension-protocol/src/contracts/<safeName>.ts`；② 对 diff 命中的 schema 文件与索引跑一次 from=`--base` → to=HEAD 判定并打印三态（供作者参考；incompatible 不拦——是否接受不兼容是产品决定），undecidable → exit 3；全部通过 → exit 0，stdout `faces-ok`。fixture 形态 `--pr --from <dir> --to <dir>`（面扫描只扫 `--to` 目录，`--base` 可省） |
| `manifest --manifest <manifest.json> --to <release-tag> [--from-range N] [--releases-dir <dir>]` | release 阶段：先核 `git diff --quiet <to> -- packages/extension-protocol/src/contracts/`，不干净 → exit 3 `COMPAT_SCHEMA_DRIFT`；对 to 树跑面扫描，no-schema → exit 1 `COMPAT_NO_SCHEMA`（compat 整份不写）；再对支持范围内每个 from-tag（最近 N 个 release tag，N 缺省 12）做链式聚合（P2 裁决，本簇落定 git 重算）：链 = from→from+1→…→to 的每个相邻 tag 对，**每环各跑一次 `judge --from <tag_i> --to <tag_{i+1}>`，两侧 schema 均取 git 对象，不读任何中间版本的 manifest**；每环抄 `{ fromVersion, toVersion, decision, reasons[], source: "computed", fastPath }`；任一 tag 不存在 → 该 from 非定档，exit 1 `COMPAT_CHAIN_LINK_MISSING`（理由 `chain.link-tag-missing:<tag>`）；历史端 tag 的 contracts 路径在 git 对象中缺失（早于契约机制的 release）→ 该 from 条目跳过披露（`skipped: true` + `skippedReason: 'chain.link-tree-missing:<tag>'`，无 decision / faces / chain），不产结论、manifest 照常落盘 exit 0；TO 侧（`<release-tag>` 自己）缺树仍 exit 1；任一环 undecidable → exit 3 `COMPAT_UNDECIDABLE`；全环齐 → decision = 任一环 incompatible 即 incompatible、否则 compatible，`reasons[]` = incompatible 环的理由。锚定与链解耦（P9）：链上每个 tag 若有该版本 Release manifest 且含 `commit`，须等于 `git rev-parse <tag>^{commit}`，否则 exit 1 `COMPAT_ANCHOR_MISMATCH`；manifest 缺席或缺 `commit` → 该 tag 记入 `anchors[]` 为 `anchor-missing`，链照算。`--releases-dir <dir>`（fixture 与本地调试用，仅提供锚定用的 manifest 镜像）： scripts/compat/fixtures/bc09/manifest.json ，缺省走 GitHub by-tag 直链取各 tag 的 manifest（只为锚定，不为链数据）。任一 from 非定档、锚定不一致或输入损坏 → exit 1 / 3，`compat` 字段整份不写（tmp + rename，不留半份） |
| `anchor-verify --from <git-ref> --anchor-commit <sha> [--manifest <manifest.json> --anchor-manifest-sha256 <sha256>] [--pi-registry <url>]` | 锚定校验（`manifest` 子命令对每个 from-tag 与链上每个有 Release manifest 的中间 tag 调；P9 本簇与链解耦后职责 = manifest 资产完整性，不再是链数据的前置）：`git rev-parse <from>^{commit}` 必须等于 `--anchor-commit`（该版本 manifest 顶层 `commit` 字段）；给出 `--manifest` 时其文件 sha256 必须等于 `--anchor-manifest-sha256`（Release 资产 digest）。任一不等 → exit 1 + `COMPAT_ANCHOR_MISMATCH`；一致 → exit 0，stdout `anchor-matched`。链数据只取 git 对象，锚定失败阻断的是 manifest 写入（不让被改写 tag 的历史混入记录），不是计算本身。锚定记录来源与检出口径见「存储」节「锚定记录」。第四簇扩 pi 资产校验（P17，与 P9 双锚同构）：`--manifest` 含顶层 `piVersion` 与 `piAssets` 时，逐平台包向 registry 元数据查询 `versions[<piVersion>].dist.integrity`，与 `piAssets["<platform>-<arch>"].integrity` 比对——registry 缺省 npmmirror，`--pi-registry <url>` 可指 npmjs；不等 → exit 1 + `COMPAT_PI_ANCHOR_MISMATCH`；registry 查询失败 / 超时 → exit 3（远程网络超时属 ADR-0190 白名单） |
| `manifest-validate --manifest <manifest.json>` | 升级时同款校验（main 侧复用同一模块的 JS 版）：缺 `compat` → exit 1 + `COMPAT_MANIFEST_MISSING`；`schemaVersion` 不识别或类型错 → exit 1 + `COMPAT_MANIFEST_INVALID`；合法 → exit 0，stdout `manifest-valid` |
| `selftest --contracts <dir> [--json]` | 判定器自测试（P5 改写：等价类枚举输入）：加载 `<dir>` 下 `CONTRACTS` 全部面，对每面生成变异矩阵——enum 加值 / 删值、 const 改值、叶子 type 改写（含 integer ↔ number、 unknown 叶子）、 required 加 / 减、可选键加 / 删、 additionalProperties 切换、 union 成员加 / 删——得到 (P, C) 配对；对每对按叶子守卫划分等价类并按字段分解枚举代表值（每次只变异一个字段的等价类、其余字段取合法基线——每个字面量一类 + 「其他」一类；每个 typeof 守卫一类 + 缺失一类；string / number 叶子取「空 / 非空 / 缺失」代表；必需字段缺失组合另枚举；字段间独立性由 schema 内无跨字段约束保证，跨字段约束关键词已列为 undecidable），规模 = 字段数 × 每字段类数（调研报告第 2.4 节的全乘积估算约 2.6×10^7，按字段分解后为数千量级），用 typebox `Value.Check` 得真值：P 接受的代表值全部被 C 接受 ⇒ 真值 compatible；存在 P 接受而 C 拒绝的代表值 ⇒ 真值 incompatible 且该值即反例。断言：判定器结论与真值一致；判 incompatible 时判定器给出的反例经 `Value.Check(P)` 为真且 `Value.Check(C)` 为假。输出 `{ "pairs": <n>, "mismatches": 0, "counterexamplesVerified": <n> }`；mismatches > 0 → exit 1 |
| `explain <compatible \| incompatible \| undecidable \| no-schema>` | 打印该态定义、成立条件、处置（人读） |

## 工具

不适用：判定机制不注册任何 pi 工具或模型可调用工具。三态由计算给出，无复核记录、无 agent 复核环节。

## 配置

契约 schema 是仓内 TS 模块（读时校验——`faces` / `judge` / `selftest` 加载即校验，非法 exit 3），写入只走 PR。from 侧取自 git 对象，to 侧与 from 侧按规则表比对，没有「登记表差集」规则：面的增减本身即是判定输入（from 有 to 无 → incompatible；to 有 from 无 → 不参与）。

依赖声明：判定器落位包的 package.json（落位 `scripts/compat/` 时 = 仓根  package.json ）须声明判定器实际 import 的每个依赖。仓根已声明 `typescript`；`tsx` 对仓根是 phantom dep（hoisted 布局下运行时可解析，事实 X1 限定），用到即加入仓根 devDependencies；`typebox` 已在根 node_modules（1.3.27，事实 X20），由  packages/extension-protocol/package.json  新增精确版本依赖 `"typebox": "1.3.27"`（与仓内 14 个扩展包同版）承接——runtime tsup `noExternal` 是否须加 typebox 由执行阶段按  scripts/validate-runtime-bundle.sh  定（ AGENTS.md 规则 12②）。声明不引入新版本（lock 中仅一版），lock 只随 importer 段变化，随同一 PR 提交。

### 契约 schema 约定

| 项 | 约定 |
|---|---|
| 位置 | `packages/extension-protocol/src/contracts/<safeName>.ts`，一文件一面；`safeName` = customType 中除 `[A-Za-z0-9._-]` 外字符编码为 `__`，目录分隔 `/` 保留（如 `pi-scheduler:dispatched` →  packages/extension-protocol/src/contracts/pi-scheduler__dispatched.ts ）；文件名不得含 Windows 非法字符，`CONTRACTS` 键与 `Contract.id` 始终是原始 customType（产出侧 subagent-core / extensions 与消费侧 shared / runtime 的既有共同依赖包；`@taiji/shared` 不是产出侧依赖，论据 X22） |
| 允许的 import | 只允许 `import { Type, type Static } from "typebox"`——单文件可由 `git show` 导出后独立加载，不依赖仓内其他模块 |
| 导出 | `const <Name>ProducerSchema = Type.Object({ … }, { additionalProperties: false })`（当前 producer 输出集 P）；`const <Name>Schema = Type.Object({ … }, { additionalProperties: false })`（consumer 接受集 C，可显式包含 legacy 枚举 / optional 形态）；`type <Name>Producer = Static<typeof <Name>ProducerSchema>`；`type <Name> = Static<typeof <Name>Schema>`；`const <Name>Contract = { customType, payload: "details" \| "data", stripUnknown: true, producerSchema: <Name>ProducerSchema, schema: <Name>Schema, isCompleteNotify?: boolean }`——`producerSchema` 供产出点断言与 from 侧包含判定，`schema` 供消费侧解析与 to 侧包含判定；`stripUnknown` 声明消费侧是否先 `Value.Clean` 剥离未知键；`isCompleteNotify` 是机器可判的完成通知标记，供 `COMPLETE_NOTIFY_CUSTOM_TYPES` 派生，不再依赖隐式约定 |
| 索引 |  packages/extension-protocol/src/contracts/index.ts  导出 `CONTRACTS` 对象（键 = customType，值 = 各面 Contract）——唯一登记处：判定器面枚举、 `--pr` 面扫描的对照集、消费侧派发表（`COMPLETE_NOTIFY_CUSTOM_TYPES` 等）都从 `Object.keys(CONTRACTS)` 派生 |
| 产出侧类型层 | 产出侧负载字面量 `satisfies Static<typeof <Name>ProducerSchema>`（编译期越界即 tsc 红）；运行期写入经 `assertDetails`（校验 `producerSchema`，见「产出点断言」） |
| 值域写法 | 字符串字面量联合用 `Type.Union([Type.Literal(...), …])`；消费侧接受集以此为准（不写 `Type.Unknown` / `Type.Any` 叶子——规则表把它们判为 P 侧 incompatible / C 侧 compatible，不表达业务值域） |

### 规范化哈希

`canonicalJson(value)`：对象键按 Unicode 码点升序递归排序；数组保持元素顺序（enum / union 的成员序不影响语义，但保序让算法显然确定、无需二次约定——序不同只是哈希不同、退化为全量判定，结论不受影响）；number 按 `JSON.stringify` 规则；输出紧凑 `JSON.stringify`（无空格）；`sha1 = node:crypto createHash("sha1").update(json).digest("hex")`。`canonicalVersion: 1` 随哈希表写入 manifest 顶层。单一实现  scripts/compat/canonical.mjs ，算法变更 = 历史哈希全部不可比（设计文档非功能表「规范化序列化稳定性」行）。

### 包含判定器规则表（按序；P = from 侧 schema，C = to 侧 schema）

| 规则 | 输入形态 | 判定 | 反例形态 |
|---|---|---|---|
| `hash-identity` | 该面 P 与 C 的 sha1 相同 | compatible，`fastPath:true`，不跑以下规则 | — |
| `pi-version`（T13，第四簇收窄移除，P17） | 原规则：两树根  package.json  的 pi 包版本不等 ⇒ 整对 incompatible、不进任何面规则（反例形态 `pi-version-changed:<from>-><to>`）。分发解耦后移除：pi 版本 bump 是 pi 独立升级支的正常输入；pi 版本契约承载点 = C-proc-08 发布组合验证 + manifest `piVersion` 锚定（「pi 分发协议」章）；pi-bump 对照照跑面规则 | —（不再短路） | — |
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

语义：`assertDetails` 跑 `Value.Check(schema, value)`，为假 → throw `CompatContractViolation`（`code = COMPAT_PRODUCER_SCHEMA_VIOLATION`，`errors` 取 `[...Value.Errors(schema, value)]` 的路径与消息，如 `path = /status`），为真 → 返回 `Static<T>`；不做 `Clean`、不降级为无 details 发送（ADR-0122 ⑧）。`assertContractPayload` 按 `payload.customType` 从 `CONTRACTS` 取 schema 后调用 `assertDetails`，customType 不在索引 → throw `code = COMPAT_NO_SCHEMA`（运行时同样不静默）。单一入口 =  extensions/universal/notify/src/delivery-port/delivery-port.ts  的 `deliver(envelope)`（custom 通知唯一执行者，AGENTS.md「Pi Extension 源码」段）在构造投递前调用 `assertContractPayload(envelope.payload)`；不经 delivery-port 的直接 `pi.sendMessage` / `pi.appendEntry` 调用点在生产构造单点处运行期 `assertDetails` 兜住（fail-fast，C-ext-33 语义——载荷漂移显式失败、不静默写 transcript；现行落实点：subagent-workflow `notifyDone`、session-manager `notify-delivery`、subagent-core `notifier`、base-tool-enhance 完成通知 `buildNotifyDetails` 与 pending 对账 `appendEntry` 写点），编译期 `satisfies` 为字面量构造点的类型层补充（见「产出侧类型层」行）；`details` 结构性缺席的直发点（scheduler 派发兜底——契约空对象、无 required）不设运行期断言，豁免登记在写点注释。产出侧类型层：`details: Static<typeof SubagentBgNotifyDetailsSchema>` + 字面量 `satisfies`；绕过全部产出点断言的未来新写入仍属设计文档方案对比表 A 行「不覆盖」登记边界，靠 delivery-port 单一入口纪律与 CR 把关。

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
  "generatedBy": " scripts/compat/judge.mjs（读 package.json 的 changeset 声明） version>",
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
      "chain": [ { "fromVersion": "0.13.6", "toVersion": "0.14.0", "decision": "incompatible", "reasons": ["enum-value-missing:status:done"], "source": "computed", "fastPath": false },
                 { "fromVersion": "0.14.0", "toVersion": "0.14.1", "decision": "compatible", "reasons": [], "source": "computed", "fastPath": true } ],
      "anchors": [ { "tag": "v0.13.6", "status": "matched" }, { "tag": "v0.14.0", "status": "anchor-missing" } ] }
  ]
}
```

字段语义：条目有两种形态——现算条目（本段以下字段齐备）与跳过条目 `{ fromVersion, skipped: true, skippedReason }`（历史端契约树缺失的披露，见 manifest 命令行；读侧不得对跳过条目产任何兼容性结论，升级按当前版本匹配到跳过条目时同无条目处置）。`fromVersion` 为 strip 前导 v 的纯三位版本号（与 `LatestReleaseInfo.version` 同口径，升级时按当前运行版本精确匹配）；`decision` 为机器结论三态之一（manifest 只写 compatible / incompatible，undecidable 与 no-schema 不进 manifest）；`reasons[]` 为带规则名的反例项，取 incompatible 环的理由；`faces[]` 逐面记录 from / to 规范化哈希与面级结论（复核「为什么 v1→v4 不兼容」时据此定位是哪一面、哪一版变了）；`fastPath` 为真表示全部面走哈希快速通道；`chain[]` 为逐环明细 `{ fromVersion, toVersion, decision, reasons[], source, fastPath }`，`source` 单值 `computed`（每环均由两棵树的 git 对象现算，P2 本簇落定；无其他取值）；整条 `decision` = 任一环 incompatible 即 incompatible、否则 compatible；`anchors[]` 逐 tag 记录锚定结果（`matched` / `anchor-missing`，P9 与链解耦后仅作完整性记录）；`reportHash` 指向 CI 链式聚合报告；顶层 `fromRange` 记录本次生效的支持范围（超出范围的 from 不在 `entries`）；顶层 `canonicalVersion` 标记 `faces[].*Hash` 的规范化算法版本。顶层新增 `commit` 字段（构建 checkout 的 `git rev-parse HEAD`，由 generate-manifest.sh 与 `version` / `releasedAt` 同级写入）= 锚定记录的 commit 来源；顶层另于第四簇新增 `piVersion` 与 `piAssets`（pi 分发锚定，同批写入，见「pi 分发协议」章）。

位置与写入：release 阶段由 `manifest` 子命令写入「Merge platform manifests」步骤产出的 manifest.json，随 Release 资产发布；升级时经 by-tag 直链拉取（事实 B5）。原子性：CI 写 tmp + rename；main 侧只读。

损坏时行为：缺 `compat` → 走不兼容分支并记 `COMPAT_MANIFEST_MISSING`；`schemaVersion` 不识别或类型错 → 不兼容分支并记 `COMPAT_MANIFEST_INVALID`；`entries` 中无当前运行版本，或匹配到的是跳过条目（无结论；超出 `fromRange`、缺锚被跳过、历史端契约树缺失同理）→ 不兼容分支并记 `COMPAT_FROM_ENTRY_MISSING`。三种情况都不猜、不默认兼容。

格式演进：字段带 `schemaVersion` 与 `canonicalVersion`，读侧兼容读旧格式（缺字段即走不兼容分支）；不迁移旧 manifest（旧 release 产物不可变），重建代价与处置见设计文档非功能表。

### 锚定记录（链上各版本 Release 资产；P9 与链解耦）

锚定记录不是独立文件：某版本 Release 的  scripts/compat/fixtures/bc09/manifest.json  资产本身即记录——其顶层 `commit` 字段 = 该版本发布时 tag 解析的 commit SHA，其 GitHub 资产 digest = 内容 sha256。release 阶段对链上每个 tag：取该版本 Release 的 manifest.json 与 digest → `anchor-verify`（commit 与 `git rev-parse <tag>^{commit}` 比对、文件 sha256 与 digest 比对）→ 不一致 = tag 被改写或资产损坏，exit 1 `COMPAT_ANCHOR_MISMATCH`，manifest 不写 compat、 release 步骤红；一致或 manifest 缺席 / 缺 `commit`（`anchor-missing`，旧 release 产物）→ 链照算（链数据只取 git 对象，P2 本簇落定），entry 的 `anchors[]` 如实记录。检出能力：tag 被改写（commit 不等）、资产内容损坏（sha256 不等）；不可检出：资产被整体替换且与新 tag 一致的协同改写（靠发布纪律，GitHub 侧零保护——事实 X3 否定依据，设计文档裁决记录 P9）。缺锚（旧 manifest 无 `commit` 字段）不再是 from 版本不入 entries 的理由——第一簇「缺锚跳过」随 git 重算退役。

### 判定报告

`judge --out <file>` 指定路径，CI 落 artifact `compat-report-<from>-<to>.json`；内容 = 两侧哈希表 + 逐面结论 + 反例 + 越界关键词清单（如有）；`reportHash` = 该文件 sha256。链式聚合另落 `compat-report-chain-<from>-<to>.json`（逐环现算明细 + 每环报告哈希 + `anchors[]`），entry 的 `reportHash` 指向它；环级报告哈希记录在该聚合报告内，不进 manifest。无复核记录文件。

## holder 协议（执行层 E1；实现归 holder 枝）

本章写执行层对外提供的接口：进程拓扑、两条通道、 socket 帧表、缓冲与水位、运行态文件、渡口序列要点、路径变更与错误码。机制理由与状态机见设计文档「执行层设计」节；崩溃语义逐进程开关见设计文档表 4。

### 进程与通道

| 项 | 接口 |
|---|---|
| holder 进程 | main 以 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` 派生  packages/create-taiji-plugin/src/index.cjs （与 runtime 同机制，`apps/electron/main/holder/` 打包产物，electron-builder `asarUnpack` 增加 `dist/pi-holder/**/*`）；argv：`--socket <path> --pid-file <path> --data-dir <dir>`；env 经 `buildSafeEnv`，不注入任何 token（认证靠通道隔离） |
| stdin（生命线 + main 专属控制） | main 持写端；holder 挂 `data` 监听使流 flowing（否则 Node 不递送 'end'，事实 A14）；控制帧为一行 JSON：`{"type":"enter-ferry","appVersion":"0.14.0","expected":{"toAppVersion":"0.14.1","piBinarySha256":"<64 hex>"}}`；写端全部关闭 = EOF = 生命线结束；渡口期间升级脚本以 `stdio[3]` 共持写端（ apps/electron/main/update/platform-updater.ts:125  的 spawn 由 `stdio: 'ignore'` 改为 `['ignore','ignore','ignore', fd]`，fd 提供者由 main 启动时注入，orchestrator 零改动） |
| stdout / stderr | holder 日志；spawn 期直写 holder 自持文件 `<dataDir>/logs/pi-holder-stderr.log`（打包态 stdio 第三项 = 文件 fd，main 开后即关副本，读者唯一归 holder；见「运行态文件」行；pi stderr 亦经此落盘；dev 形态 `inherit` 直通终端） |
| 控制 socket | 经 `IpcEndpoint.addressFor(dataDir, 'pi-holder')` 构造（「跨平台端口」章）：POSIX `<dataDir>/run/pi-holder.sock`、 win32 `\\.\pipe\taiji-pi-holder-<dataDir 哈希>`，路径固定不含 pid，监听前 `assertAddressLength`；协议 = LF 分隔 JSON（与 pi rpc jsonl 同形， node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/jsonl.js:18  的对端），一行一帧；pi stdout 行作为字符串原样放在帧的 `lines[]` 内，holder 不解析 |
| 连接角色 | runtime 连接：发协议帧（hello / resume / ack / checkpoint / stdin / spawn / kill）；main 连接（仅启动期）：发 `attach`。`enter-ferry` 不在 socket 协议内（收到即 `HOLDER_UNKNOWN_FRAME`） |

### socket 帧表

| 方向 | 帧 | 语义 |
|---|---|---|
| runtime → holder | `hello { runtimeId }` | 握手；holder 回 `hello-ok` |
| holder → runtime | `hello-ok { holderPid, state, instances: [ { instanceId, sessionId, pid, spawnedAt, checkpoint, head, paused, attached } ], holderAppVersion?: string }` | `state` ∈ normal / ferry / shutting-down；`checkpoint` = 当前续读点字节偏移，`head` = 已缓冲末尾；`attached` = 是否已有消费者；`holderAppVersion`（可选） = holder 活进程自报宿主版本（`TAIJI_APP_VERSION`），main 侧版本门（`isHolderAdoptable`）的事实源——旧 holder 无此字段；缺失 / 不可解析 = 不可接管（见「挂点」表版本门行） |
| runtime → holder | `spawn { sessionId, cmd, args, cwd, env, sessionLogPath }` | 派生新 pi（env 由 runtime 经 `buildOutboundChildEnv` 组装后序列化传入，C-proc-09 出站契约在 runtime 侧保持）；回 `spawned { instanceId, sessionId, pid }`（instanceId 由 holder 生成，单调） |
| runtime → holder | `resume { instanceId }` | 接管 / 续读：holder 从 `checkpoint` 起按批发 `frames`，到 `head` 后转 live；一个实例同时只允许一个 attached 消费者，否则 `HOLDER_INSTANCE_BUSY` |
| holder → runtime | `frames { instanceId, from, to, lines: [ <pi stdout 原行> ] }` | 一批 = 当前可读到 `head` 的全部行（单批 ≤ 1 MiB）；每批之后等 `ack` 才发下一批（credit = 1，流量控制；重放恰好一次的保证） |
| runtime → holder | `ack { instanceId, offset }` | 已处理到 offset；holder 据此发下一批（非裁剪点） |
| runtime → holder | `checkpoint { instanceId, offset }` | 安全续读点，必须是 pi 事件边界（runtime 在 `packages/runtime/src/infra/pi/` 内判定，ADR-0126），≤ 已 ack 的 offset；holder 裁剪 offset 之前的缓冲；`paused` 时若裁剪后低于上界一半则 `pi.stdout.resume()` 并回 `resumed { instanceId }` |
| holder → runtime | `paused { instanceId, bufferedBytes }` / `resumed { instanceId }` | 缓冲上界事件（见下节） |
| runtime → holder | `stdin { instanceId, data }` / `stdin { instanceId, end: true }` | 写 pi stdin（runtime 的 `sendRaw` / `sendCommand` 出口改写此处）；`end` 仅用于显式关闭（现状无调用方，保留语义位） |
| runtime → holder | `kill { instanceId }` | SIGKILL pi + 快照后代（与现状 `kill()` 的 `killPiProcess` 等价， packages/runtime/src/infra/pi/rpc-client.ts:1176）；回 `exit` |
| holder → runtime | `stderr { instanceId, text, truncated }` | pi stderr 镜像（尾部环形，上限沿用 `STDERR_CRASH_MAX_BYTES` = 1 000 000 字节， packages/runtime/src/infra/pi/rpc-client.ts:152） |
| holder → runtime | `exit { instanceId, code, signal, stderrTail }` | pi 退出；之后实例从实例表移除 |
| holder → 任意 | `error { code, message, instanceId? }` | 错误码见下表 |
| main → holder | `attach { appVersion, piBinarySha256 }` | 新 main 接管（仅 state = ferry 且身份与 expected 一致时成功）；回 `attach-ok { instances[] }` / `attach-rejected { reason }` |

错误码：`HOLDER_UNKNOWN_FRAME`（不认识的帧，含 socket 上的 enter-ferry）/ `HOLDER_INSTANCE_BUSY`（第二消费者）/ `HOLDER_INSTANCE_NOT_FOUND` / `HOLDER_SOCKET_UNAVAILABLE`（runtime 侧：socket 文件不存在或 connect 失败，runtime 视为致命）/ `COMPAT_FERRY_REJECTED:<reason>`（main 侧日志：异常渡口，reason ∈ version-mismatch / sha-mismatch / no-update-credential / holder-state / holder-version-unsupported——末者为 main 启动期版本门拒绝接管，非 attach 应答 reason，见「挂点」表版本门行）。

### 缓冲与水位（S3）

- 每实例一个字节环形缓冲，保存 stdout 从 `checkpoint` 到 `head` 的原字节（LF 分帧在发送时切）；`HOLDER_BUFFER_MAX_BYTES = 64 MiB`（常量，`TAIJI_HOLDER_BUFFER_MAX_BYTES` env 可覆盖以测溢出——TAIJI_ 前缀经出站 env 白名单透传 holder 子进程，B-H4）。
- 溢出处置：`head - checkpoint > HOLDER_BUFFER_MAX_BYTES` → `pi.stdout.pause()`（holder 停止读 pi 的 stdout 管道）→ 内核管道缓冲满 → pi 的 `writeRawStdout` + `waitForRawStdoutBackpressure`（ node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:14 引入）阻塞其输出，pi 不丢数据、不被杀、事件循环在其他路径继续；`paused` 帧上报；消费方 checkpoint 推进使缓冲低于上界一半 → `resume()`。不丢字节、不杀进程、不定时。
- 恰好一次语义：重放起点 = 消费方最后一次 `checkpoint`，终点 = `head`，每批一确认；runtime 对一个实例的一生只从 checkpoint 起消费一次；runtime 死后其已处理未 checkpoint 的尾部会重放给新 runtime（新 runtime 是新进程，不构成重复）；runtime↔renderer 的推送语义不变（ADR-0097 快照回放 / 重连重放）。
- pi session 日志 tee（架构约定 4）移到 holder：`spawn` 帧的 `sessionLogPath` 由 runtime 给出（`<sessionTree>/logs/pi-<date>.jsonl`），holder 追加写全部 stdout 原字节与 `_spawn_boundary` 行（含 runtimeId），无消费方窗口也有取证。

### 运行态文件

| 文件 | 写者 | 内容与约定 |
|---|---|---|
| `<dataDir>/run/pi-holder.json` | holder（唯一写者，tmp + rename，0600） | `{ holderPid, socketPath, mode: "normal" \| "ferry", appVersion, piBinarySha256, mainPid, expected?: { toAppVersion, piBinarySha256 }, instances: [ { instanceId, sessionId, pid } ], updatedAt }`；新 main 只当连接提示，处置以 `hello` 自报状态或 `ps` 身份门为准；holder 自退前删除（best-effort） |
| `<dataDir>/run/pi-holder.sock` | holder（listen 前.unlink 旧文件） | 控制 socket；残留文件 connect 得 ECONNREFUSED → 当无 holder |
| `<dataDir>/logs/pi-holder-stderr.log`（固定名；每次 `start()` 轮转——fresh 启动与 pi-only restart 皆然，上一代改名 `.1` 单代覆盖） | holder（fd 2 直写；`HolderSupervisor.start()` 每次调用打开 fd：上一代 rename `.1` → openSync `w` 0600 → spawn stdio 第三项传入 → main 即关自己副本，仅打包态；dev 形态 `inherit` 直通终端） | holder / pi stderr；无轮转（Node 无 dup2，fd 持有者换不了文件）；不入超龄清理（log-retention 固定名排除——unlink 后写入进孤儿 inode 静默丢失）；上一代 `.1` 无写者，随 `pi-` 前缀 mtime 超龄清理。restart 亦触发轮转的取证影响：`.1` 保留窗口 = 到下一次 `start()` 为止而非按龄——pi-only 升级（`restartRuntimeOntoCachedPi` → `holder.restart()`）在同一 app 生命周期内会再轮转覆盖既有 `.1`，需要留底的 stderr 证据须在下一次 start 前取走 |
| `<dataDir>/update/pi-holder-ferry.fifo` | —（无写方；`EnterFerry.ackFifo` 为 [HISTORICAL] 退役字段：main 不再发送，holder 解析即丢弃不回传） | 旧渡口 ack FIFO 单发机制的遗留：ack 通道已迁标志文件（下行）；残留磁盘旧 FIFO 文件无消费方，无害 |
| `<dataDir>/update/pi-holder-ferry-ack` | 新 main（writeFerryAck，tmp+rename 原子写；失败落 updater.log 留痕） | 渡口 ack 标志文件：attach 完成事实持久化，mac 升级脚本 S5b 轮读（替代 FIFO 单发——FIFO 写有 ENXIO/ENOENT 竞态且单发丢失即永久等） |

### 渡口序列要点（细节见设计文档「执行层设计」节）

1. install handler 兼容支：`installUpdate` 内 `prepareUpdate` spawn 脚本带 `stdio[3] = holder stdin 写端 fd`；handler 在 `app.quit()` 前向 holder stdin 写 `enter-ferry`。
2. mac 脚本模板：S5 `open "$APP" 3<&-`；S5b 清残留后轮读 ack 标志文件（`rm -f "$ACK_FLAG"` + `until [ -f "$ACK_FLAG" ]; do sleep 0.5; done`，无墙钟上限）；`fail()` 不变。脚本内任何长命子命令 `3<&-`（B-H28 静态断言）。linux 脚本模板不进渡口，只做 PID 等待去上限（「升级脚本模板」节，B-H29 / B-H30）。
3. before-quit：兼容支只 `runtime.stop()`；其他退出 `runtime.stop()` 后 `holder.stdin.end()` + await holder exit。
4. 新 main 启动早期：pid 文件 mode = ferry → connect → `hello` → 版本门（`isHolderAdoptable`，不达标 → 拒绝接管 + fresh，见「挂点」表版本门行）→ `attach`（身份比对）→ `attach-ok` → 写 ack 标志文件 → 派生 runtime（env `TAIJI_PI_HOLDER_SOCKET`）→ runtime `hello` / `resume`；`attach-rejected` 或无升级凭 → 杀光重启 + `COMPAT_FERRY_REJECTED`。
5. 残留 holder（非渡口）：connect → `hello`（先过版本门，不达标 = `COMPAT_FERRY_REJECTED:holder-version-unsupported`）→ 自报非 ferry → `ps` 身份门（cmdline 含  packages/create-taiji-plugin/src/index.cjs ）→ SIGKILL holder 与记录的 pi pid → 等 socket 关 → 新 holder。

### 升级脚本模板（mac / linux）

| 项 | 变更 |
|---|---|
| mac 模板（ apps/electron/main/update/updater-script.ts  MAC 段；S5 333–343） | `open "$APP"` 343 → `open "$APP" 3<&-`；S5b 按 ferryWait 生成期二选一拼接：`{{FERRY_ACK_WAIT_BLOCK}}` 在脚本生成期替换为 ack 标志文件轮读块（渡口升级：`rm -f "$ACK_FLAG"` 清残留 + 双出口轮等「ack 在场或 holder pid `kill -0` 消亡即收」，存在性轮询无墙钟上限）或非渡口跳过行（脚本文本不含等待码），日志 `[stage] S5b ferry-ack wait` / `ferry-ack received`；`fail()` 226–230 不变（直接 exit → fd 3 关闭 → holder 收 pi）。模板变量 `{{ACK_FLAG}}` = `<dataDir>/update/pi-holder-ferry-ack`（常量在 update/constants.ts） |
| linux 模板 PID 等待与 mac 统一（ apps/electron/main/update/updater-script.ts  LINUX_UPDATER_TEMPLATE 351 起；U21「linux 升级脚本有既有 60s 等待上限，改了。」） | 现状 398–410：`wait_loops` 计数（403）、 `-gt 120` → `fail "app still running"`（406–407），120 × 0.5s = 60s 墙钟——ADR-0190 存量清查漏项（mac S0b 241–249 已无上限，注释 242「等父退出无上限（时间机制删除裁决）」）。改为与 mac S0b 同形：`while kill -0 "$PARENT_PID" 2>/dev/null; do sleep 0.5; done`——删计数、删比较、删失败分支；头部注释 349–350「PID 等待 + 60s 超时 abort」改写为「PID 等待无上限（时间机制删除裁决）」；`PARENT_PID` 缺失的 `fail "internal error"`（399–402）保留——那是契约违反不是时间判定。linux 不走渡口（能力表 false），不加 fd 3 / FIFO；后台拉起 `"{{APP_IMAGE_PATH}}" &`（448）不变 |
| 两平台统一后的等待语义 | 脚本等父进程退出 = 事件驱动（`kill -0` 失败即出循环），无上限；父进程存活期间 ` update-result.json` 不写 failed；父进程退出后 sha256 → 备份 → 换装 → done。挂死由用户强制退出收终（ADR-0190）。case：B-H29（模板静态：无计数 / `-gt` / `timeout` / `app still running`）、 B-H30（行为：父进程存活期间持续等待不写 failed，父进程退出后走到 done） |

### 配套路径变更

| 项 | 变更 |
|---|---|
| subagent control socket 路径 | `getControlSocketPath()` 改经端口取稳定地址 `addressFor(dataDir, 'subagent-control')` 去 pid：POSIX `<dataDir>/run/subagent-control.sock`（win32 `\\.\pipe\taiji-subagent-control-<dataDir 哈希>`——pipe 名无路径段，以 dataDir 哈希隔离多 dataDir）；pi env `TAIJI_SUBAGENT_CONTROL_SOCKET`（ packages/runtime/src/infra/subagent-control/engine-launch-env.ts:67 ）值跨 runtime 重启仍有效；重连 = 每通道 connect（现状）+ hello runtimeId 拒旧（事实 A10） |
| 孤儿收割判据 | 不改（ packages/runtime/src/services/reap-orphan-pi.ts:21  四条合取）；holder 持有的 pi ppid = holder 不命中；holder 死后 ppid = 1 照收（backstop） |
| runtime 启动 IPC |  packages/runtime/src/index.ts  增加 `process.on('disconnect', shutdown)`（先例  packages/runtime/src/services/plugin-service/plugin-bootstrap-process.ts:56 ）：main 崩溃 = IPC 断 = runtime 自退（U20 行 7） |
| 能力表 | shared 派生产物（P15，不再手写布尔）：`COMPATIBLE_RESTART_CAPABILITIES[p] = deriveCompatRestartCapabilities(deriveFsSemantics(p)).keepsPiAlive`，分发解耦前取值 darwin true / win32 false / linux false（P7 取值；P14 linux 维持），第四簇（P17）起公式改锚 `piOutsideBundle`、分发解耦落地后三平台设计层 true 已由 CI 探针实证（run 46599981808，A37 / B-PD8）；`keepsPiAlive = COMPATIBLE_RESTART_CAPABILITIES[process.platform] && compatibleRestartHandlerBound`（P1 不变，dialog 枝消费点零改动）；归因清单 `blockingTerms` 经 `deriveCompatRestartCapabilities(deriveFsSemantics(p))` 取（B-D9 / B-D11 文案可引用首个否决项） |
| runtime ↔ holder 连接语义 | socket close 对 runtime 是致命（广播 runtime-failed 后退出，不重连不定时）；holder 死 ⇒ pi 收 EOF ⇒ reaper 兜底 |

### 配置

| 项 | 约定 |
|---|---|
| `MIN_ADOPTABLE_HOLDER_VERSION = '0.13.15'`（`apps/electron/main/holder/adoptable-version.ts`） | holder 可接管最低版本地板（main 启动期版本门的比较基准）。值 = 本修复首发版本（首个携带守卫 A 与 spawn 期文件 stderr 的 holder 版本）；发布 bump 步骤须核对该值与实际首发版本一致（首发版本变更时同步改此常量） |
| 比较规则（`isHolderAdoptable`，唯一消费点 = 启动处置 `hello` 之后、`attach` 之前） | `major.minor.patch` 三段数值逐段比较；三段相等时预发布段低于同三段正式版（两个预发布按 semver identifier 序：数字段数值比、数字段低于字母段）；不可解析一律 fail-closed（含旧 holder 缺 `TAIJI_APP_VERSION` 时的 `'unknown'`、前导零等非法段）；字段缺失 = 不可解析 = 不可接管 |
| 结果语义 | `true` = 可接管（随后按 `hello.state` / 升级凭据分支走 attach 或 stale 处置）；`false` = 不可接管 → `COMPAT_FERRY_REJECTED:holder-version-unsupported` → 既有 `killStaleHolder` 链 → fresh 启动（见「挂点」表版本门行） |

## 跨平台端口（执行层前置枝 platform-ports；纯重构，行为不变）

本章写三个端口的接口定义、实现落点、工厂唯一选择点、与 ADR-0200 纪律的接入，以及由 `FsSemantics` 派生的能力表。选型理由见设计文档方案对比「跨平台抽象形态」表与裁决记录 P15。三个端口的共同形态：接口声明「能做什么」，每个平台一个实现说「在这台 OS 上怎么做」，一个工厂函数是唯一读 `process.platform` 的地方——与既有 `createPlatformUpdater()`（ apps/electron/main/update/platform-updater.ts:238 ，A 类 bundle 换装策略接口）同形态。三类分叉的变化原因各异（进程树语义 / IPC 端点形态 / 文件系统语义），且是「可用操作集合不同」而非「同一意图不同值」，所以是端口 + 实现而不是 ADR-0200 的能力位；唯一能表示成能力位的是文件系统语义，`FsSemantics` 做成与 `ChromeCapabilities`（ packages/shared/src/platform-capabilities.ts:33 ）并列的能力契约。

### ProcessTreeOps（进程树操作）

```ts
// apps/electron/main/supervisor/process-tree/process-tree-ops.ts
export interface ProcessTreeOps {
  /** 后代 pid 枚举（含孙及以下）；与 getDescendantPids 同义——收进后 getDescendantPids 成为一行委托 */
  enumerateDescendants(rootPid: number): number[]
  /** 整树杀：倒序先杀后代再杀根，全部 SIGKILL（posix）；windows 走 taskkill /PID /T /F */
  killTree(rootPid: number, precomputedDescendants?: number[]): void
  /** 优雅停止信号可用性：POSIX SIGTERM 可被目标 handler 捕获做清理（pi 的 killTrackedDetachedChildren，事实 A13）；Windows 无等价物 */
  readonly gracefulSignalAvailable: boolean
  /** 安全杀判定：自身 pid / 非法 pid 恒 false；win32 按 process name 白名单，posix 按 comm 名 */
  isSafeToKill(pid: number, ownPid: number): boolean
}
export function createProcessTreeOps(platform: NodeJS.Platform): ProcessTreeOps
export function getProcessTreeOps(): ProcessTreeOps  // 模块级单例，首次调用选一次
```

实现：`posixProcessTreeOps`（`pgrep -P` BFS + `process.kill(pid, 'SIGKILL')`，comm 名判定）/ `windowsProcessTreeOps`（`taskkill.exe /PID <pid> /T /F`，`SAFE_KILL_NAMES` 白名单判定——现  apps/electron/main/supervisor/process-tree/windows.ts:5  的 `terminateWindowsProcessTree` 与  apps/electron/main/supervisor/port-discoverer.ts:81  的 `isSafeToKill` win32 分支并入）。工厂 `createProcessTreeOps` 落  apps/electron/main/supervisor/process-tree/index.ts ，`switch` 三 case + default throw（表外 fail-fast）。`gracefulSignalAvailable` 是 holder 选「SIGTERM 收 pi 还是直接 SIGKILL」的唯一依据（裁决 P12 的 posix 结论由该位承载；win32 为 false 时 holder 直接走树杀，渡口在 win32 本就永不启用）。散点收进清单： apps/electron/main/supervisor/process-control.ts:554 （`getDescendantPids` win32 守卫）/ `:575`（`killProcessTree` win32 → taskkill）/ `:613`（`stopRuntimeProcess` win32 分支）、  apps/electron/main/supervisor/port-discoverer.ts:81 （`isSafeToKill`）/ `:157`（`isOwnStaleRuntimePid` win32 提前返回）。

### IpcEndpoint（IPC 端点）

```ts
// packages/runtime/src/infra/subagent-control/endpoint/ipc-endpoint.ts
export interface IpcEndpoint {
  /** 端点地址。family 区分通道族（subagent / subagent-control / pi-holder）；instanceKey 为空 = 跨重启稳定地址（S6、 holder 控制 socket），
   *  非空 = 调用方自带的实例键（现状 pid）。posix 以 dataDir 为根天然隔离多 dataDir；
   *  win32 pipe 名无路径段，稳定地址以 dataDir 哈希 8 位隔离 */
  addressFor(dataDir: string, family: string, instanceKey?: string): string
  /** 启动探活：尝试连接判断是否有人监听；win32 named pipe 无文件系统残留，探活恒 false（现状「启动探活跳过」） */
  probe(addr: string): boolean
  /** 监听后是否留下文件系统残留（socket 文件）需要清扫 */
  readonly leavesFileResidue: boolean
  /** 地址长度门禁：posix unix socket 104 字节上限 fail-fast（macOS listen 静默失败的防线）；win32 no-op */
  assertAddressLength(addr: string): void
}
export function createIpcEndpoint(platform: NodeJS.Platform): IpcEndpoint
export function getIpcEndpoint(): IpcEndpoint  // 模块级单例
```

实现：`unixSocketEndpoint`——`addressFor` = `join(<dataDir>/run, family + (instanceKey ? '-' + instanceKey : '') + '.sock')`，`leavesFileResidue` true，`assertAddressLength` 按 `UNIX_SOCKET_PATH_MAX_BYTES = 104`（ packages/runtime/src/infra/subagent-control/paths.ts:61  既有常量）throw；`namedPipeEndpoint`——`addressFor` = `\\.\pipe\taiji-<family>-<instanceKey ?? dataDir 哈希 8 位>`，`probe` false，`leavesFileResidue` false，`assertAddressLength` no-op。工厂 `createIpcEndpoint` 落  packages/runtime/src/infra/subagent-control/endpoint/index.ts 。散点收进： packages/runtime/src/infra/subagent-control/paths.ts:50 （`getControlSocketPath` win32 分支）/ `:64`（`assertSocketPathLength` win32 跳过）。现状字串逐字保持（B-P4）：`getControlSocketPath(dataDir)` = `getIpcEndpoint().addressFor(dataDir, 'subagent', String(process.pid))` → posix `<dataDir>/run/subagent-<pid>.sock`、 win32 `\\.\pipe\taiji-subagent-<pid>`；`assertSocketPathLength(p)` = `getIpcEndpoint().assertAddressLength(p)`。消费方改调用（holder 枝）：S6 = `addressFor(dataDir, 'subagent-control')` → posix `<dataDir>/run/subagent-control.sock`、 win32 `\\.\pipe\taiji-subagent-control-<dataDir 哈希>`；holder 控制 socket = `addressFor(dataDir, 'pi-holder')` → posix `<dataDir>/run/pi-holder.sock`、 win32 `\\.\pipe\taiji-pi-holder-<dataDir 哈希>`。

### FsSemantics（文件系统语义）与派生能力表

```ts
// packages/shared/src/fs-semantics.ts
export type CompatPlatform = 'darwin' | 'win32' | 'linux'
export interface FsSemantics {
  /** 换装以单次原子 rename 完成（mac S4 / linux 换装 mv，失败回滚）；win NSIS 安装器非单次 rename。不进 keepsPiAlive 公式，供升级脚本回滚设计消费 */
  readonly bundleReplaceIsAtomic: boolean
  /** 渡口换装（main 退出 + bundle 替换）后，运行中 pi 二进制的已驻留页与未驻留页 fault 仍可用。
   *  mac：inode 存活（A11 / A22）；win32：rename 前提被文件锁否决（A12）；linux AppImage：挂载随主进程退出卸载（A27） */
  readonly runningBinarySurvivesRename: boolean
  /** 换装后 dirname(execPath) 路径惰性读解析到新内容（mac A22；linux 挂载拆除后 ENOENT，A27；win32 前提不成立） */
  readonly lazyReadResolvesNewContentAfterReplace: boolean
  /** 运行中文件锁阻止换装（win32 true，A12；mac / linux 脚本在旧 bundle 运行中 mv，A15 / A16） */
  readonly fileLockBlocksReplace: boolean
  /** stdio[3] 写端继承（渡口收尾依赖）：POSIX true（mac 探针 A21；linux L4 验 EOF / SIGTERM 但未验 stdio[3] 继承，保持未实证）；win32 保守 false（Windows W5 / W6 未直接验 fd 继承，保持未实证，fact-check 未核实风险）。端口差异（ProcessTreeOps / IpcEndpoint 吸收），不进第四簇后的能力表公式 */
  readonly supportsFdInheritance: boolean
  /** pi 运行文件位于数据目录 runtime-cache（分发解耦落地后三平台均 true，P17）：bundle 换装与 pi 运行文件零接触。
   *  第四簇新增事实位，是分发解耦后能力表公式的唯一入参；三平台设计层 true，已由 CI 探针实证（run 46599981808，A37；B-PD8 同步实证状态） */
  readonly piOutsideBundle: boolean
}
export function deriveFsSemantics(platform: CompatPlatform): FsSemantics  // 纯函数，无 IO
export interface CompatRestartCapabilities {
  readonly keepsPiAlive: boolean
  /** 公式中取 false 的项，按公式顺序；空数组 = 无否决项 */
  readonly blockingTerms: readonly string[]
}
export function deriveCompatRestartCapabilities(fs: FsSemantics): CompatRestartCapabilities
export const COMPATIBLE_RESTART_CAPABILITIES: Readonly<Record<CompatPlatform, boolean>>  // [p] = deriveCompatRestartCapabilities(deriveFsSemantics(p)).keepsPiAlive
```

派生规则（唯一公式，`deriveCompatRestartCapabilities` 内写死）。分发解耦前（platform-ports 枝形态，B-P5–B-P7 档案）：`keepsPiAlive = fs.runningBinarySurvivesRename && fs.lazyReadResolvesNewContentAfterReplace && !fs.fileLockBlocksReplace && fs.supportsFdInheritance`，`blockingTerms` 按该顺序取 false 项名（`fileLockBlocksReplace` 以「取反后为 false」计）。第四簇起（P17，分发解耦落地）：`keepsPiAlive = fs.piOutsideBundle`（单事实位）——pi 不在 bundle 后，换装文件锁 / 挂载 / 惰性读语义不再约束 pi（`runningBinarySurvivesRename` / `fileLockBlocksReplace` 降为升级脚本自身换装的回滚设计输入），windows 的 fd 继承等端口差异由 `ProcessTreeOps` / `IpcEndpoint` 端口吸收、不进公式；`blockingTerms` = `piOutsideBundle` 为 false 时的该项名。能力表 `COMPATIBLE_RESTART_CAPABILITIES` 的每一项都是派生链调用结果，不是布尔字面量——派生函数是唯一产出方（B-P8 / B-PD8）；改能力表 = 改 `deriveFsSemantics` 里的平台事实位，而每个事实位都追溯到一条登记事实。

| 字段 | darwin | win32 | linux（AppImage，唯一发布形态 A28） | 依据 |
|---|---|---|---|---|
| bundleReplaceIsAtomic | true | false | true | mac S4 单次 `mv $APP.new $APP`（A15 :324–331，失败回滚）；linux `mv $NEW_FILE $APP`（A16 :433–437，失败回滚）；win NSIS 安装器多文件替换非单次 rename（A12 域，未逐项实证，不入公式） |
| runningBinarySurvivesRename | true | false | false | mac inode 存活（A11 / A22 探针）；win32 rename 被文件锁否决（A12）；linux 挂载随主进程退出卸载，未驻留代码页 fault SIGBUS 风险（A27，上游源码实证、本机无法复核） |
| lazyReadResolvesNewContentAfterReplace | true | false | false | mac S4 后惰性读得 v2（A22）；win32 换装前提不成立；linux 挂载拆除后路径查找 ENOENT（A27）；deb / rpm 形态为 true（A29）但未发布 |
| fileLockBlocksReplace | false | true | false | mac / linux 脚本在旧 bundle 运行中 mv（A15 / A16；electron-updater 亦在旧进程存活时 rename 换装，A27 说明列）；win32 运行中 exe 被锁致安装器失败（A12） |
| supportsFdInheritance | true | false（未实证） | true（未实证） | mac 探针 A21（fd 3 持有 / 脚本退出即 EOF）；win32 保守 false（Windows W5 / W6 未直接验 fd 继承，保持未实证）；linux 保守沿用 POSIX true（L4 验 EOF / SIGTERM 但未验 stdio[3] 继承，保持未实证）。win / linux 该位均未实证，不影响第四簇后 `keepsPiAlive = piOutsideBundle` 公式 |
| piOutsideBundle（第四簇新增，P17） | true（CI 探针实证） | true（CI 探针实证） | true（CI 探针实证） | 分发解耦落地后三平台均 true：pi 二进制 + theme + export-html 经平台 npm 包落数据目录 runtime-cache（普通文件系统），bundle 换装与 pi 运行文件零接触；三平台 CI run 46599981808 全绿（A37），能力表 true 不等于执行层已绑定，`keepsPiAlive` 仍须与 `compatibleRestartHandlerBound` 合取 |
| keepsPiAlive（派生） | true | false | false | blockingTerms：darwin 无；win32 = runningBinarySurvivesRename, fileLockBlocksReplace, supportsFdInheritance（首要否决项 fileLockBlocksReplace，B-P6）；linux = runningBinarySurvivesRename, lazyReadResolvesNewContentAfterReplace（首要否决项 runningBinarySurvivesRename，根因 = 挂载语义 A27，B-P7）——本行为分发解耦前档案；第四簇公式改锚 piOutsideBundle 后三平台 true（CI 探针已实证，A37；见上行与 B-PD8） |

取值与第二簇手写表 `{ darwin: true, win32: false, linux: false }` 逐项相等（B-P8 的「行为与收进前一致」）；P7 的取值不变，变的是产出形态——本段为分发解耦前（platform-ports 枝）档案。第四簇起（P17）：能力表改由 `keepsPiAlive = fs.piOutsideBundle` 派生，分发解耦落地后三平台设计层 true 已由 CI 探针实证（run 46599981808，A37 / B-PD8）；Windows W1 / W4 实证数据目录子进程在锁与安装窗口内存活，Linux L1–L3 实证 AppImage 主进程退出后数据目录子进程存活且资源可读；A27 的 AppImage 内代码页 fault 形态仍为 C 级收尾，不由本探针直接验证。B-P5–B-P8 钉住 platform-ports 枝（分发解耦前）形态，B-PD8 钉住分发解耦后形态，两表按枝执行时序各自成立。

### 与 ADR-0200 纪律的接入

| 件 | 接入 |
|---|---|
| 门禁  .githooks/check_platform_divergences.py  | 扫描范围已是全仓 staged 新增行（`SCAN_EXCLUDE` 137–139 之外全扫），无需扩；改的是允许清单 `PLATFORM_SITE_ALLOWLIST`（30 起）：`apps/electron/main/update/*`（75）与 `apps/electron/main/supervisor/*`（77）两条整目录 `process-platform` 放行收窄为端口实现文件 + 工厂文件——保留  apps/electron/main/update/platform-updater.ts （`createPlatformUpdater` 既有 switch，238–242），新增 `apps/electron/main/supervisor/process-tree/*`、 `packages/runtime/src/infra/subagent-control/endpoint/*`、  packages/shared/src/fs-semantics.ts （`platform-literal` 模式：派生函数按 'darwin' / 'win32' / 'linux' 字面 switch）；`apps/electron/main/holder/*` 不放行——holder 只消费端口。效果：端口实现文件之外新增 `process.platform` 分支 → 红（B-P9） |
| 语义登记  docs/architecture/cross-platform-divergences.md  | 加「升级与进程编排」小节，落既有「七、进程 / 环境 / 更新（main 层）」节下续接（7.11 起；该文档「四」已是「DPI 与缩放」，任务书的「四」与现状撞号，按文档现状归七）；三个真变异各一条：`gracefulSignalAvailable`（os-capability，7.1 win 无优雅停机已有条目，续接）、 `leavesFileResidue`（os-capability）、 `fileLockBlocksReplace`（os-capability，7.5 win 无更新回滚已有条目，续接），各含退役条件 |
| constraints.json | 新增一条 machine 型约束：三端口工厂是 `apps/electron/main/{update,supervisor,holder}/` 与 `packages/runtime/src/infra/` 内唯一 `process.platform` 持有点，执行方式 =  .githooks/check_platform_divergences.py  允许清单（与 C-ui-01 同机制、不同作用域），platform-ports 枝同 PR 登记， scripts/validate-constraints.mjs  校验 |
| 测试形态 | 既有套件是行为基线： apps/electron/main/test/process-control.test.ts （8 用例）、  apps/electron/main/test/port-discoverer.test.ts （13）、  packages/runtime/src/__tests__/infra/subagent-control/sweep.test.ts （20）；`fs-semantics` 的契约测试与  packages/shared/src/__tests__/platform-capabilities.test.ts  同形态（派生纯函数逐平台断言）；既有套件未覆盖的分支由 B-P2 / B-P4 的同输入对拍补齐 |

## pi 分发协议（第四、五簇；实现归 pi-dist 枝）

本章写 pi 二进制与 taiji 安装包解耦后的分发接口：平台包命名与内容、 registry 源选择、直链与校验、幂等判断、下载流程状态机、数据目录布局与查找链、 manifest 锚定与发布流程约束。机制理由见设计文档方案对比「pi 分发」表与裁决记录 P17–P20；分发事实依据见事实核查文档 A31–A37。

### 平台包

| 项 | 约定 |
|---|---|
| 命名 | `@zhushanwen/pi-binary-<platform>-<arch>`：platform ∈ darwin / win32 / linux，arch ∈ arm64 / x64；版本号 = pi 上游版本逐字一致（如 1.0.0，精确版本无范围前缀——与 esbuild optionalDependencies 同版钉定惯例一致，事实 A31） |
| 包内容 | `package/bin/pi-<binary>`（Bun 编译 pi 二进制，二进制名沿用现网惯例 `pi-<platform>-<arch>`，win32 为 `pi-windows-<arch>.exe`）+ `package/theme/` + `package/export-html/`——解压产物 = 现网 resources/pi 同构布局，pi 执行形态零变化、只换分发通道 |
| 来源链 | taiji CI 下载上游 Bun 二进制 tar.gz → 过上游 SHA256SUMS 验签（事实 A34；GRADE B，宿主 API 限流未复现，fact-check 说明列注明）→ 重打包 → `npm publish`；上游 SHA256SUMS 不透传到终端，终端校验以平台包自身 `dist.integrity` 为准 |
| 直链 | `https://registry.npmmirror.com/<pkg>/-/<file>.tgz`（302 → cdn.npmmirror.com）与 `https://registry.npmjs.org/<pkg>/-/<file>.tgz` 同构，均为 npm registry 协议标准形态（事实 A31）；双源使用顺序由「registry 源选择」小节的决策表产出，不做预探测定时器、不做周期探测任务 |

### registry 源选择（第五簇，P20）

- 双源与角色：npmmirror（`registry.npmmirror.com`，国内镜像）与 npmjs（`registry.npmjs.org`，国外主站）——对应 release 双源 github / gitcode 的角色：npmjs 占 github 位（主站 / 权威源位）、 npmmirror 占 gitcode 位（镜像位）。
- **决策表与探测形态复用  apps/electron/main/update/source-resolver.ts  既有裁决（显式偏好 / 代理短路 / 并行探测 / 可达判定 / 无缓存），不新建第二套判断**（单一事实源纪律）。顺序表由 `resolveRegistryOrder` 产出（与 `resolveSourceOrder` 同构的纯函数，落 `apps/electron/main/update/` 幂等下载模块旁，update 层内聚）。决策表三条逐条同构：
  1. 显式偏好：设置里有下载源偏好则映射到 registry 对——github 位偏好 → [npmjs, npmmirror]、 gitcode 位偏好 → [npmmirror, npmjs]（偏好语义 = 优先级而非独占）；没有则默认 auto。
  2. 代理短路：auto + 解析出代理 URL → [npmjs, npmmirror]（能配代理 = npmjs 可达概率高，跳过探测省一次网络往返）。
  3. auto + 无代理：并行探测两 registry 主域（探测请求 = GET + `Range: bytes=0-0` 对 tarball 直链，与既有探测形态一致；不用 HEAD——沿用既有探测形态裁决），可达者排前、均可达 npmjs 优先（tie-break）、均不可达回退 [npmjs, npmmirror]。
- 继承的三条判定语义（与 source-resolver 逐字同义）：① 可达判定 = 任何完成的 HTTP 响应即链路通（含非 2xx——探测目的是「链路通」不是「内容对」；registry 内容真值仍由 integrity 校验与 manifest `piAssets` 锚定承载）；② 探测传 `disableFlagPersistence: true`——探测失败不得翻转进程级下载偏好，污染后续真实下载编排；③ 无结果缓存——每次下载流程做一次新鲜探测，显式偏好与代理短路路径零网络直接映射；无周期探测任务（ADR-0190）。
- 与 tarball 下载的衔接：顺序表首位源下载或 integrity 校验失败 → 显式失败上报（人工重试收终）；用户重试时沿顺序表自然走到第二源；单次流程内不自动切源重试（ADR-0190）。npmmirror 同步窗口内直链 404 同走此路径，消费侧可先调 sync API 后人工重试（事实 A33）。

### integrity 与幂等

- integrity 消费：GET registry 元数据取 `dist.integrity`（SRI `sha512-...`）→ 下载 tarball → ssri 校验。版本端点 `{base}/<包名>/<piVersion>` 正常返回版本文档（顶层 `dist`）；镜像同步窗口内同一端点可能返回整包元数据（`versions[<piVersion>].dist`）——两种形状都收；registry 元数据不可被下载者改写，manifest `piAssets` 登记值与 registry 元数据双源一致才放行（B-PD6）。
- 幂等判断（P18）：下载前先查 `<dataDir>/runtime-cache/pi-<semver>/` 已存在且校验通过（二进制在场 + `dist.integrity` 复验通过）→ 跳过下载；版本不符 → 下载新版本到新目录，旧版本目录保留（多版本共存利于回滚，69MB/版本；清理 = 保留当前 + 上一版本、删除更旧，触发时机 = 下载新版本成功后）。
- 校验失败：tarball 损坏 / integrity 不符 → 显式失败，不落 runtime-cache（不写半份目录），失败原因显式上报（ADR-0122 ⑧）。

### 下载流程状态机（事件驱动，无墙钟）

| 当前状态 | 事件 | 下一状态 | 动作 |
|---|---|---|---|
| 未安装 / 版本不符 | 安装器（在线安装包）启动 | 预下载中 | 安装器阶段拉取目标平台包（用户可见进度）；失败 → 标记待首启引导 |
| 预下载中 | 下载 + 校验成功 | 完成 | 解压落 `runtime-cache/pi-<版本>/`；清理更旧版本（保留当前 + 上一版本） |
| 预下载失败 / 离线安装包 | 首次启动 | 首启下载 | 拉起 holder 与 runtime 之前先下载（每进程一次，引导条显示已下载量、不提供重试）；成功 → 完成；失败 → 首启引导并照常启动 runtime（回落 PATH 上的 pi 或显式报错） |
| 首启引导 | 用户点击重试 | 应用侧下载中 | 复用同一幂等下载模块（同一数据目录同一版本进程内单飞）；成功 → 重启 runtime 接上新 pi；再次失败 → 回首启引导，等待下一次人工动作 |
| 已装版本 == 目标版本 | 任意检查点 | — | 跳过（幂等正向，B-PD2） |

应用侧 pi 升级支（T13 收窄，P17；ADR-0204 修订）：目标 manifest 顶层的 `piVersion` / `piAssets` 由 `compat-ingest` 并入 compat 后到达升级侧。应用版本不变的 release：`piVersion` ≠ 本地已装版本且判定 compatible → 下载新 pi → 重启 pi（会话短暂中断，taiji 本体不动——无 bundle 换装）。应用版本有变化的 release：下载阶段把清单声明的 pi 与应用包并行预取到 runtime-cache（版本目录并存，运行中 pi 全程零接触），两者就绪才替换应用；预取失败即中止安装、应用包登记保留。换了 pi 版本的升级不进渡口（渡口以新旧 pi 二进制相同为前提），直接全量重启。新 pi 版本的发现通道不设定时器：升级检查事件与首启事件驱动，无周期轮询（ADR-0190 白名单外不建周期任务）。

### 数据目录布局与查找链

```
<dataDir>/runtime-cache/pi-<version>/
 ├─ pi-<binary>        # pi-<platform>-<arch>（win32 为 pi-windows-<arch>.exe）
 ├─ theme/
 └─ export-html/
```

`find-pi-executable`（ packages/runtime/src/infra/pi/find-pi-executable.ts ）查找链更新：packaged 态由「bundle resources/pi」改为「runtime-cache 优先——`<dataDir>/runtime-cache/pi-<pin 版本>/<binaryName>` 命中即返回；缺失 → PATH 回退（`findPiOnPath`，仍缺失显式报错）」；dev 态不变（`apps/electron/resources/pi` 仍由  scripts/prepare-pi-resources.sh  供给，dev 不走分发解耦）。runtime-cache 目录推导入  packages/shared/src/paths.ts  具名函数（引擎级目录，不进 session 树——ADR-0141 豁免清单同族）。

### manifest 锚定与发布流程约束

- manifest 顶层新增 `piVersion`（字符串，pi 上游版本）与 `piAssets`（`{ "<platform>-<arch>": { "integrity": "sha512-...", "tarball": "<registry 直链>" } }`）； generate-manifest.sh 同批写入，与 P9 双锚同构——release 阶段 `anchor-verify` 对 `piAssets` 逐平台包向 registry 元数据复验（B-PD6）；升级时 main 按目标平台包下载后以 `piAssets.integrity` 复验。
- 发布流程约束：每 pi 版本 `npm publish` 一次平台包序列（按当前支持的平台矩阵）；平台包版本 = pi 上游版本逐字一致，C-proc-08 四包版本门禁（根 package.json / packages/core / packages/runtime / docs/pi-semantics.json verifiedWith 同值）扩展为「四包 + 平台包序列」一致——bump pi 的 PR 同批发平台包并更新 manifest pin； scripts/check-pi-semantics.mjs  版本门禁照跑。
- holder attach 的 bundle 身份（`piBinarySha256`）随分发解耦改指「runtime-cache 当前运行版本的 pi 二进制 sha256」——pi 版本相同时新旧两侧取值恒等，比对语义不变。

## 外部接口

pi 1.0.0 实装的扩展 API 契约面清单（调研报告第 2.7 节，GRADE 标注：A = 本仓实装核对；B = 单一官方页面；未核实 = 不当事实用）。判定器只覆盖其中「customType 键控的 custom 负载」一类；其余面在显式不做表登记归宿。

| 契约面 | 位置（dist/core/…） | 类型 | 运行时 schema | 本设计处置 | GRADE |
|---|---|---|---|---|---|
| `sendMessage` 的 `details` | node_modules/@earendil-works/pi-coding-agent/dist/extensions/types.d.ts:1213 → node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/messages.d.ts:32 | `T = unknown` | 无 | 契约面（产出点断言 + schema） | A |
| `appendEntry(customType, data)` → `CustomEntry.data` | node_modules/@earendil-works/pi-coding-agent/dist/extensions/types.d.ts:1227 → node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/session-manager.d.ts:81 | `T = unknown` | 无 | 契约面（payload = data） | A |
| `CustomMessageEntry.details`（落盘） | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/session-manager.d.ts:109 | `T = unknown` | 无 | 同 `sendMessage.details` 的持久化形态，消费侧经 session JSONL / RPC `get_entries` 读到 | A |
| `CompactionEntryDraft.details` | node_modules/@earendil-works/pi-coding-agent/dist/extensions/types.d.ts:736 | `unknown` | 无 | 本簇不建 schema（无 taiji 产出侧消费链） | A |
| `ToolResultEventResult.details` / `AgentToolResult.details` | node_modules/@earendil-works/pi-coding-agent/dist/extensions/types.d.ts:1071 / :993 | `unknown` | 无 | 工具产出 details，按工具名键控——显式不做表登记 | A |
| `BeforeAgentStartEventResult.message.details` / `SessionBeforeTreeResult.summary.details` | node_modules/@earendil-works/pi-coding-agent/dist/extensions/types.d.ts:1083 / :1102 | `unknown` | 无 | 本簇不建 schema（进程内事件，不跨版本持久） | A |
| `registerMessageRenderer<T>` / `registerEntryRenderer<T>` | node_modules/@earendil-works/pi-coding-agent/dist/extensions/types.d.ts:1207 / :1211 | 幻影 T | 无 | 渲染侧自行防御，不属判定面 | A |
| 工具入参 `ToolDefinition.parameters` | node_modules/@earendil-works/pi-coding-agent/dist/extensions/types.d.ts:451 | `TParams extends TSchema` | **有**：pi-ai node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/validation.js:280 `Compile + Check` | pi 自己的契约，不属本判定；佐证 typebox 在 pi 进程内可用（事实 X17） | A |
| 工具产出 `ToolDefinition.outputSchema`（可选） | node_modules/@earendil-works/pi-coding-agent/dist/extensions/types.d.ts:462 | `TSchema` | 有则声明；结果侧是否强制校验未核实 | — | A / 未核实 |
| RPC `get_entries` 响应 `entries: SessionEntry[]` | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-types.d.ts:354 | TS 接口 | 无 | 落盘 custom 负载的读通道，taiji runtime 读到即裸 JSON（事实 C5 消费链） | A |
| 下行 RPC 命令 payload（taiji → pi） | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-types.d.ts:14（`RpcCommand` 联合，34 种 type）+ :406（`RpcExtensionUIRequest`） | TS 接口 | 无 | 本簇盘点完成：runtime 对 pi 的 17 种在用命令 type 全部落在 pi 自有联合内，taiji 自有下行类型为零；该面不建单面 schema（设计文档显式不做表）：pi 版本契约的承载点 = C-proc-08 四包版本门禁 +  docs/pi-semantics.json  verifiedWith 探针 + manifest `piVersion` / `piAssets` 锚定（T13 已随分发解耦收窄为 pi 独立升级支，原「版本不等 ⇒ incompatible」规则退役，见「判定管线段」）；runtime 与 pi 之间新增的 holder 转发不改变 payload 内容（holder 不解析） | A（本簇盘点：`packages/runtime/src` 内 sendCommand type 字面量 17 种与 pi 联合逐项对上） |

## 挂点

| 挂点 | 职责边界 | 降级行为 |
|---|---|---|
| release.yml「Merge platform manifests」之后、创建 Release 之前（可插入区间 :169–220，事实 X4） | `manifest` 子命令：to 侧漂移核验 + 面扫描 → 支持范围内逐 from-tag 锚定校验 → 链式聚合（现算最后一环 + 读历史环）→ 写 `compat`（含 `chain[]` / `faces[]` 与顶层 `fromRange` / `canonicalVersion`）；manifest 顶层写 `commit` 字段 | 非定档（含链上缺环）、锚定不一致或输入损坏 → 步骤红，Release 不创建 |
| PR CI（ ci.yml PR job） | `judge --pr --base <pr-base-sha>`（与 pr-cr-fix 调同一脚本，不维护两套）；PR job 的 `actions/checkout` 须改 `fetch-depth: 0`（`judge --pr` 要 diff PR base 到 head，浅克隆拿不到 base；事实 X10） | 红 = 阻断合并，与既有 invariants 同口径 |
| pr-cr-fix skill 终局 gate（P3 裁决②；skill 实体在 workspace `.agents/skills/`，symlink 共享、不入 git—— AGENTS.md 规则 14） | 只加一行调用 `node scripts/compat/judge.mjs judge --pr --base <目标分支>`：customType 无 schema → 红；undecidable → 红；检查本体在 `scripts/compat/`（入 git 可 review） | 未经 pr-cr-fix 直接合并的 PR 不经此档，由 release 阶段③兜住（no-schema → 红）；本地 commit 与 CI 非 PR job 放行 |
| delivery-port `deliver(envelope)`（ extensions/universal/notify/src/delivery-port/delivery-port.ts:653 ，custom 通知唯一执行者） | 构造投递前调用 `assertContractPayload(envelope.payload)`：`Value.Check` 假 → throw，不写投递日志、不发送 | 不降级：失败显式上报（pi 进程日志 + 上层失败回执），ADR-0122 ⑧ |
| 产出侧 notifier `deliverViaPort` 的 `details`（ packages/subagent-core/src/execution/notify/notifier.ts:532 ） | 类型改为 `Static<typeof SubagentBgNotifyDetailsSchema>`（替换 notifier 自有的 `BgNotifyRecord` 与 shared 的镜像接口，事实 C5 / X22），字面量 `satisfies` | 编译期拦住字面量越界；运行期由 delivery-port 断言兜 |
| 消费侧 `parseBgNotifyDetails`（ packages/shared/src/message.ts:419 ）与 `COMPLETE_NOTIFY_CUSTOM_TYPES`（ packages/shared/src/message.ts:36 ） | 解析改 schema 驱动（`parseContract`）；派发表从 `Object.keys(CONTRACTS)` 派生，消除单源外裸字面量（事实 C4） | 非法负载 → null（现状一致）；未知键剥离（现状一致，X12） |
| main gateway install handler：`triggerRestart` 为 true 之后、 `app.quit` 之前（接缝位于替换脚本已 detached spawn 之后—— apps/electron/main/update/orchestrator.ts:512  → ` apps/electron/main/update/platform-updater.ts:125-132`，脚本等父 PID 退出才换装） | `resolveCompatDisposition(manifest.compat, currentVersion)` 选分支：incompatible → 非兼容对话框已确认 → 现状 `app.quit`；compatible → `CompatibleRestartHandler.onCompatibleRestart(context)`；兼容支且能力表为 true 时在 `app.quit()` 前向 holder stdin 写 `enter-ferry`（api.md「holder 协议」） | compat 缺失 / 损坏 / 无条目 → 不兼容支（记对应错误码）；能力表 false 平台不写 enter-ferry，走 B-D6 回落 |
| main 兼容支接缝 `CompatibleRestartHandler`（接口：`onCompatibleRestart(context: { fromVersion, toVersion }): Promise<void>`；默认绑定 = 现状全量重启） | 执行层落地后替换绑定；本设计只定义接口与默认绑定 | 未绑定 → 显式回落全量重启并记 `COMPAT_EXECUTION_LAYER_UNBOUND`，不声称保留任务 |
| renderer 确认对话框两处入口：侧栏  packages/renderer/src/components/sidebar/UpdateButton.vue:151-168`（`sidebar.update.*`）+ 设置页  packages/renderer/src/components/settings/UpdateCheckCard.vue:212-231`（`settings.system.*`），共用 `useUpdateInstallActions` | 按 `latestRelease.compat.decision` 与 `keepsPiAlive`（preload 只读通道，见「preload 只读通道」行）选文案与按钮（P1 裁决）：incompatible 或缺 compat：警告文案 +「退出并升级」+「稍后」，标注「需完全退出」（B-D10）；compatible ∧ keepsPiAlive：现有标题与按钮 + 正文换 `confirmInstallKeptAlive`（去掉「将中断当前所有任务」子句）+ 标注「重启不中断 pi」（B-D8）；compatible ∧ ¬keepsPiAlive：现有文案 + 标注「兼容升级，但本平台暂不支持保活 pi，重启会中断」（B-D9）。标注行 testid 两处各加 `update-confirm-pi-interruption` / `settings-update-confirm-pi-interruption`，文案 key `piInterruptionKeptAlive` / `piInterruptionInterrupted` / `piInterruptionFullExit`（renderer locale 与 ui locale 两组同后缀，`confirmInstallKeptAlive` 同补）；非兼容变体两处同改——testid `update-confirm-incompatible` / `update-postpone`、 `settings-update-confirm-incompatible` / `settings-update-confirm-postpone` | compat 缺失 → 非兼容文案；`keepsPiAlive` 取不到（通道未下发）→ 按 false 显示「会中断」，不显示「不中断」 |
| preload 只读通道 `getCompatibleRestartCapability(): { keepsPiAlive: boolean }`（P1）与 shared 纯函数 `resolvePiInterruptionLabel(decision, keepsPiAlive)` | main 启动时算一次：`keepsPiAlive = COMPATIBLE_RESTART_CAPABILITIES[process.platform] && compatibleRestartHandlerBound`——能力表是 shared 派生产物（darwin true / win32 false / linux false；P7 取值，P15 起由 `deriveFsSemantics` 派生，派生函数是唯一产出方 B-P8），`compatibleRestartHandlerBound` = 兼容支接缝不是默认绑定；改能力表为 true 的前置 = 同一 PR 绑定执行层。renderer 两处弹框据 `decision` 与 `keepsPiAlive` 选标注（`kept-alive` / `interrupted` / `full-exit`） | 两条件缺一 → `keepsPiAlive=false`（B-D11：能力表被误开也不显示「不中断」） |
| shared `LatestReleaseInfo` | 新增可选字段 `compat?: CompatVerdictSummary`（`decision` / `reasons`）；preload 与 renderer  packages/renderer/src/lib/ipc.ts  全字段直通（事实 X6），类型 SSOT 在 shared；数据层到达 main 须下方三处接入 | 缺字段 = 走不兼容分支 |
| main ` apps/electron/main/release-checker.ts:489-490` manifest 惰性拉取条件 | `needsManifest = targetAssets.some((a) => a.sha256 === undefined)` 须扩为「目标资产缺 sha256 或 `info.compat` 缺失」——GitHub 源由 `asset.digest` 提供 sha256 时现状不拉 manifest，compat 到不了 main | 条件不扩 → compat 恒缺失 → 升级时恒走不兼容支（B-C6） |
| main ` apps/electron/main/release-checker.ts:636-652` `parseManifestAssets` | 现状只提取 `assets[*].{sha256, size}`、顶层其他键丢弃；须并列提取顶层 `compat` 原样对象（校验交给 `manifest-validate`，不在解析层裁剪） | 不接入 → compat 在解析层被丢（B-C6） |
| main ` apps/electron/main/release-checker.ts:187-203` `buildLatestReleaseInfo` | 显式字段表构造 `LatestReleaseInfo`、不 spread 外部对象；须新增 `compat` 显式字段透出解析结果（缺 compat 时为 undefined，不补默认值） | 不接入 → compat 不进 `LatestReleaseInfo`（B-C7） |
| 孤儿收割判据 | 不改；登记约束：holder 持有的 pi ppid = holder ≠ 1，天然不命中四条合取（S4）；holder 死后 pi ppid = 1 照收（backstop）；`reclaimOwnStaleRuntime`（ apps/electron/main/supervisor/port-discoverer.ts:171 ）只杀 runtime 子树，残留 holder 由启动期处置（api.md「渡口序列要点」5） | — |
| main before-quit 链（ apps/electron/main/main.ts:453 ；现有 `runtime.stop()` 链 :479） | 在 `runtime.stop()` 之后挂 holder 收尾：非升级退出 → `holder.stdin.end()` + await holder exit（与 await runtime exit 同形）；升级（兼容支已写 enter-ferry）→ 跳过 holder 收尾 | holder 挂起不退 → app 退出挂起，用户强制退出收终（ADR-0190）；下次启动残留处置兼底（表 5） |
| main 启动期（派生 runtime 之前）holder 处置 | 读 pid 文件 → connect → `hello`：ferry 且有升级凭（` update-result.json` status = done 且 version = 本版本）→ `attach` → 写 ack 标志文件（`writeFerryAck`）→ 派生 runtime；否则 stale → `ps` 身份门 → SIGKILL → 等 socket 关 → 新 holder | connect 失败 = 无 holder，全新启动；不等待不定时 |
|  apps/electron/main/update/platform-updater.ts:125  脚本 spawn | `stdio: 'ignore'` → `['ignore','ignore','ignore', holderStdinWriteFd]`（fd 提供者由 main 启动时注入 platform-updater 模块，orchestrator 零改动）；仅 mac / linux 脚本（win 不走渡口） | 提供者未注入（holder 未运行）→ 退回 `stdio: 'ignore'`，升级仍可进行但不保 pi |
| mac 升级脚本模板（ apps/electron/main/update/updater-script.ts:343  `open` 行） | `open "$APP" 3<&-`；S5b ack 标志文件轮读（`{{ACK_FLAG}}` 模板变量 = `<dataDir>/update/pi-holder-ferry-ack`，常量在 ` update/constants.ts`） | 轮读 = 事件等待，无墙钟上限；`fail()` 路径不变 |
| linux 升级脚本模板 PID 等待段（ apps/electron/main/update/updater-script.ts:398 ） | 删 `wait_loops` 计数与 `-gt 120 → fail "app still running"` 分支，循环体与 mac S0b 同形（U21「linux 升级脚本有既有 60s 等待上限，改了。」）；头部注释「60s 超时 abort」同步改写；linux 不进渡口（能力表 false），不加 fd 3 / FIFO（B-H29 / B-H30） | 父进程永不退出 → 脚本持续等待，由用户强制退出收终（ADR-0190）；不再有 60s 放弃路径 |
| 三端口接入点（散点： apps/electron/main/supervisor/process-control.ts:554  / `:575` / `:613`、  apps/electron/main/supervisor/port-discoverer.ts:81  / `:157`、  packages/runtime/src/infra/subagent-control/paths.ts:50  / `:64`） | platform-ports 枝：散点改为一行委托（`getDescendantPids` → `ops.enumerateDescendants`、 `killProcessTree` → `ops.killTree`、 `isSafeToKill` → `ops.isSafeToKill`、 `getControlSocketPath` → `endpoint.addressFor(...)`、 `assertSocketPathLength` → `endpoint.assertAddressLength`）；调用方经模块级单例 `getProcessTreeOps()` / `getIpcEndpoint()` 持端口（工厂在首次调用时按 `process.platform` 选一次，选择点只在工厂内）；能力表 `COMPATIBLE_RESTART_CAPABILITIES` 改派生（「跨平台端口」章） | 纯重构行为不变：B-P2 / B-P4 同输入对拍 + 既有套件；端口实现文件之外新增 `process.platform` → 门禁红（B-P9）；能力表定义被手写字面量替换 → B-P8 红 |
| runtime  packages/runtime/src/infra/pi/rpc-client.ts:397 （spawn）/ `:467`（stdout 行读取）/ `:723`（sendRaw）/ `:1176`（kill） | 改经 holder socket：spawn → `spawn` 帧；行读取 → `frames`；sendRaw → `stdin` 帧；kill → `kill` 帧；`wireProcessHandlers` 的三流 'error' 接线改为 socket 'error' / 'close' 接线（close = 致命） | socket 不可用 → `HOLDER_SOCKET_UNAVAILABLE` 显式失败，不回退直连 spawn（否则两个 pi 父模型并存） |
| runtime  packages/runtime/src/services/startup-reattach.ts:4  restore 路径 | 先 `hello` 查 holder 已持有实例，有则 `resume`（接管），无则 `spawn`（现状） | — |
| runtime  packages/runtime/src/index.ts:1735  信号接线处 | 增加 `process.on('disconnect', () => shutdown('disconnect'))`（U20 行 7：main 崩溃 → runtime 自退） | 无 IPC 通道（CLI / 测试直跑）时事件不触发，行为不变 |
| main 启动期（派生 runtime 之前）· holder 版本门 | `disposeHolderAtStartup` 在 `hello` 之后、`attach` 之前过版本门 `isHolderAdoptable(hello.holderAppVersion)`（事实源 = `hello-ok` 的 `holderAppVersion` 字段，见「socket 帧表」；地板与比较规则见「holder 协议 · 配置」）——对 ferry 与非 ferry 残留 holder 一视同仁（版本门在状态分支之前）；不达标（字段缺失 / 不可解析 / 低于 `MIN_ADOPTABLE_HOLDER_VERSION`）→ 拒绝接管 `COMPAT_FERRY_REJECTED:holder-version-unsupported` → 既有 `killStaleHolder` 链（身份门 + 归属门 + SIGKILL + 等 socket close；ack 标志不写——attach 未发生）→ fresh 启动 | 不达标不接管、不猜；拒绝原因经 `onRejected` / `notifyRejected` 显式上报；kill 链身份门不通过 → 抛错（启动链可见失败，不静默继续） |

### 编号对照

| 编号 | 含义 |
|---|---|
| P1–P21 | 设计裁决编号（见 design.md「裁决记录」） |
| T13 | 「pi 版本不等即 incompatible」的原判定规则（已随分发解耦收窄为 pi 独立升级支） |
| S1–S9 | 执行层九项子问题 |
| A1–A37 | 设计依据的事实编号 |
| B-* | acceptance.md 的验收 case 编号 |
| card-NN | tree-plant 缺陷检查清单编号 |
| G3-C7/C8/C9 | 修剪阶段各组的发现编号前缀 |
| U1–U27 | 用户消息条目编号 |
