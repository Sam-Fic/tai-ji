# 设计文档：自动升级兼容性判定机制（独立升级）

> 状态：D1 设计草稿经 D2 三簇核实回写（接口表 28 行 / 环境盘点与论据 / 方案前提 45 条，宿主亲核一致）；P1–P3 经用户裁决回写（U10–U12、U14），P8 / P9 用户裁决按推荐（U13），P4–P7 按推荐落定（U13 为术语追问，见文末「裁决记录」节），设计定稿。本任务止于设计完成（U9）：acceptance 表定义完整，case 在执行阶段才跑；本文不实现、不派生执行。

## 背景与目标

taiji 由 Electron 主进程、runtime 子进程、pi 子进程三层组成。pi 由 runtime 以 stdio 三管道派生、非 detached（事实 A1），runtime 退出即带动 pi 退出。用户期望自动升级时只重启 runtime 与 renderer，pi 进程与在途任务不受影响；前提是能判定「新版本 runtime 与仍在运行的旧 pi（含其已加载的旧 extension）是否兼容」。升级时的应用内没有源码与 git 历史、无法 diff，所以判定必须在发布流水线机器产出并写入升级清单（manifest），升级时只读字段、分档处置。

术语首现（先给通俗解释，再给正式定义；后文保持术语、不再重复解释）：契约面（contract face，升级前后两侧必须保持一致的对象类别）、检测层（detection layer，一类改动的机器检测手段）、判定档位（verdict tier，判定结论的五档之一）、指纹（fingerprint，读侧代码内容哈希：对读侧解析函数源码的全量 AST 字面量与校验形态算出的 sha256 级摘要，release 阶段 from / to 两侧比对后写进 manifest，不等即读侧变过；升级时只读结果、不再比对）、语料（corpus，真实 session 记录的脱敏样本：从开发树 pi session jsonl 里取 `subagent-bg-notify` 等 custom 消息的 `details` 实际内容，脱敏后存 fixture，回放测试喂给新旧读侧；语料回放 = 旧写侧产出的历史样本喂给新读侧逐字段比对）、解释器（interpreter，读侧解析函数，如 `parseBgNotifyDetails`，决定 `details` 字节怎么变成 UI 结构；版本化解释器 = 逻辑一改就 bump `details.$v` 编号，旧版本永久保留，新旧 pi 写的记录都能读——读侧按 `details.$v` 分派到对应版本的解析函数）、能力表（capability table，按平台的布尔表：该平台走兼容升级支时 pi 进程能否真的不被杀；值取决于执行层（pi 脱离 runtime 存活 + 新 runtime 接回）是否落地，本设计不做执行层故初值全 false）、保护范围（protection scope，判定所依据、被判定改动不得改写的输入集合）。

本设计范围 = 判定机制：契约面登记 + 检测层（L0–L5）+ 五档判定（T0–T4）+ manifest `compat` 字段 + 升级时分档处置 + 版本化解释器纪律。pi 存活的执行层（stdin 持有者、资源快照、接回协议）另立项；本设计只写「判定结果 → 执行层行为」的契约约束（见「对下游执行层的契约约束」节），不设计执行层内部。

本文编号：目标 G1–G8；用户原句 U1–U14（来源 01 文件，逐字引用；U10–U14 为裁决 P1–P9 的原句，落点见文末「裁决记录」）；宿主已核实事实 A1–A12 / B1–B7 / C1–C15 / D1–D10 / E1–E4（来源 02 文件）；本草稿新引入论据 X1–X13 与裁决回写论据 F-P2（事实核查文档；X3 被 D2 证据否定，已转锚定处置）；契约面 F1–F5、检测层 L0–L5、档位 T0–T4、题目「明确不做」N1–N3（来源 03 文件）。

| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |
|---|---|---|---|---|---|
| G1 | 上层 taiji 与底层 pi 解耦：升级只重启 runtime 与 renderer、pi 保持运行——本设计交付判定机制与对执行层的契约约束 | 「我期望是可以关闭 taiji runtime 和 renderer 进行升级，但是底层 pi 可以仍然保持运行，升级也就是一瞬间退出重启，不会影响 pi 的任务继续。」 | 显式取舍：分层另立项——本设计交付判定 + manifest 字段 + 分档处置 + 对执行层的接口约束；执行层（stdin 持有者 / 资源快照 / 接回协议）不在本设计内。兼容支接缝默认绑定现状全量重启，代价 = 执行层落地前「pi 保持运行」不成立，兼容升级与现状同形，兼容升级弹框按 P1 裁决如实标注「本平台暂不支持保活 pi，重启会中断」，非兼容弹框只在不兼容时出现 | B-D3,B-D6,B-D9 | 来源原句 U1；边界 = 来源 03 文件 §二「兼容升级时 pi 进程存活」处置方向 |
| G2 | 新老版本 extension 与 runtime 的隐式交互兼容性可机器判定，含单源外的裸字面量 | 「pi 进程里各种 extension 和上层 runtime 有各种隐式交互，会不会受到影响？新老版本 extension 会不会导致和 runtime 兼容性问题？」 | 机制：契约面五分法 F1–F5 登记为判定输入；L0 指纹取全量 AST 字面量（不限于 extension-protocol 单源——事实 C4 的裸字面量实证会漏）；判定双向：新读侧对旧写侧 = 语料回放，旧读侧对新写侧 = 指纹对账 | T4,T5,T10,T12 | 来源原句 U3；样例输入输出 = 来源 03 文件 §四 第 4 行（裸字面量改名仅全量 AST 可抓） |
| G3 | 升级 UX 二分：兼容升级直接重启，非兼容升级弹框告知只能完全退出 | 「如果是兼容性的升级，那么直接重启，顺带不影响 pi 进程即可。如果是非兼容性的升级，需要弹框告知用户只能完全退出进行完整升级。」 | 机制：升级时读 manifest `compat` 按档位选分支；简化实现：兼容支保留现有单击确认对话框（P1 裁决，U10），对话框正文新增「本次重启是否中断 pi」标注行，三态文案——兼容支且本平台能力表为 true →「重启不中断 pi」、兼容支但能力表为 false（执行层未落地）→「兼容升级，但本平台暂不支持保活 pi，重启会中断」、非兼容支 →「需完全退出」；代价 = 执行层落地前能力表全 false，兼容升级与现状同形（重启会中断 pi，弹框如实标注）；非兼容支对话框换警告文案与「退出并升级」按钮 | B-D1,B-D2,B-D3,B-D6,B-D8,B-D9,B-D10,B-D11 | 来源原句 U4；裁决原句 U10（来源 01 文件）；对照物 = 现有确认对话框（接口文档「挂点」节 renderer 行） |
| G4 | manifest 字段由机器推断填值：准确推断（有影响 / 无影响）与不准确推断（可能有影响 / 可能无影响）分流，后者转人工或 agent 介入，判定方式明确可证明 | 「字段按什么口径填值，这里需要更进一步的推断方式，可以通过机器方式推断我们的变更对字段的影响，进一步推断是否需要升级。机器方式可以给出：准确推断（有影响、无影响），和不准确推断（可能有影响、可能无影响），此时再人工或者 agent 介入。最好有一些非常明确可证明的方式。」 | 机制：可证明档 = T0（契约面快照哈希相等）/ T1（破坏性规则命中）；推定档 = T2 / T3（必须附有效复核记录才定档）；未知档 = T4（登记缺口；分阶段门禁——本地 commit 与非 PR CI 放行记 `unregistered-face`、pr-cr-fix 终局 gate 红、release 红不放行，P3 裁决）；每个档位附理由与证据引用；写入 manifest 的 compat 不会自动到达 main——release-checker 的 manifest 拉取是惰性的（目标资产 sha256 齐全即跳过）、`parseManifestAssets` 只取 assets、`buildLatestReleaseInfo` 显式字段表构造，三处须显式接入（事实 X6；接口表第 29–31 行；B-C6 / B-C7） | T1,T2,T3,T6,B-C1,B-C2,B-C6,B-C7,B-C8,B-C9,B-C14,B-C15 | 来源原句 U5；规格 = 接口文档「配置」节五档规则表与「存储」节复核记录格式 |
| G5 | 协议未变但业务语义变化可识别（纯解释规则变更） | 「能否进一步优化，比如某个消息发送，里面的内容的变更可能影响解析消息的地方，这种导致的不兼容。底层基础设施协议没有变，但是业务语义可能有变化，这种能否识别出来？」 | 机制：L1 语料回放（旧语料 → 新读侧，逐字段对比 golden）+ L1′ 渲染派生快照（computed 输出）+ L3 解释器门禁（解释器文件 diff ⇒ `$v` 必须 bump）；分水岭用例 = 来源 03 文件 §四 第 5 行；旧读侧容忍边界（事实 X12）：bg-notify 读侧对未知可选键 = 忽略未知键、不拒绝（剥离，非透传），仅此形态可归 T2；status 枚举增值使旧读侧整条返回 null，归 T3 非 T2（规则 `validation.required-enum-extended`，B-C10） | B-R1,B-R2,B-R3,B-C10 | 来源原句 U6；样例输入输出 = 来源 03 文件 §四 第 2、5、6 行 |
| G6 | 把不能判断的变成可以判断的 | 「继续分析，能不能更进一步，把不能判断的变成可以判断的」 | 机制：版本化解释器把「兼容 = 语义相同」改写为「兼容 = 旧解释器仍在 ∧ 行为未变」（注册表 key 集合包含 + 语料回放）；L4 性质测试登记补齐写侧盲区（来源 03 文件 §四 第 7、8、10 行）。代价：L4 只覆盖登记过的写侧，未登记写侧恒判推定不兼容。T2「旧读侧容忍」的指纹判据 = 忽略未知键、不拒绝（事实 X12），不扩展到必需字段枚举增值（旧读侧整条返回 null，归 T3 非 T2，B-C10） | B-R4,B-R5,B-R6,B-P1,B-P2,B-C10 | 来源原句 U7；样例输入输出 = 来源 03 文件 §四 第 5 行带 bump 变体、第 7、10 行 |
| G7 | 最复杂 case（bg-notify 一个 PR 改 10 处）逐条成为验收用例，可检 / 不可检边界明确 | 「列举一个最复杂最深入的case，告诉我，比如修改了什么东西，哪些是可以检查出来的，哪些是不能检查出来的」 | 机制：10 处改动各建一对模拟改动集（before / after 迷你源码树 + 语料 + 登记表），断言判定档位与来源 03 文件 §四 预期一致；不可检 = 来源 03 文件 §3.6 硬底（用户意图 / 外部世界残余 / 无性质测试覆盖的写侧），保守判不兼容 | T3,T4,T5,T6,T7,T8,T9,B-R1,B-R2,B-R5,B-P1,B-P2,B-P3,B-P4 | 来源原句 U8；样例输入输出 = 来源 03 文件 §四 对照表 10 行与结论「该 PR 应判 T1 证明不兼容」 |
| G8 | 本任务止于设计完成，不实现、不派生执行 | 「可以，先这么做。走 <tree-plant> 进行设计，只做到设计完成即可」 | 显式取舍：止于 tree-plant root 通过；acceptance 表定义完整、执行阶段才跑；不实现、不派生 | 不可机验：流程边界由 tree-plant 的 root / finish 门禁承载（文档在场 + 任务根范围核对），不是交付物行为 | 来源原句 U9 |

### 适用性表

| 问 | 答 | 证据 |
|---|---|---|
| ① 交付物有没有破坏性操作（删除、覆盖、提交调用方既有的对象）？ | 无 | 判定机制的写面只有三类：release 阶段向 manifest 追加 `compat` 字段与顶层 `commit` 字段（生成文件，不覆盖调用方对象）、仓内复核记录与语料样本（追加写）、CI 判定报告（artifact）。升级时处置只读 manifest 并在两个既有路径间选择（现状全量退出 / 兼容支接缝），不删除、不覆盖用户对象；现状退出点为既有行为（`apps/electron/main/gateway/update-handlers.ts:520`），非本设计新增 |
| ② 有没有并发或共享状态？ | 无 | 运行时无共享可变状态：判定输入（git 对象、登记表、语料、golden）只读；升级时分支选择只读 manifest 与当前版本号；单实例锁（事实 B7，`apps/electron/main/main.ts:216`）保证升级处置单写者。风险方向：manifest 网络拉取与读取的既有竞态不属本设计（事实 B5 的 latest 前移竞态已由 by-tag 直链处置） |
| ③ 有没有不可信输入或外部进程输出？ | 有 | 判定消费三类外部输入：git diff 与源码（PR 作者可写——保护范围须过锚定校验——tag 解析后的 commit SHA + Release 资产 sha256，GitHub 侧零保护（事实 X3 否定），见方案对比「保护范围来源」列）、语料样本（session jsonl，含模型输出与工具结果文本）、agent 复核记录（外部进程输出，须经格式与报告哈希校验）。风险方向：伪造复核记录、语料投毒、登记表收窄——各有一条保护行（开关与状态转移表第 10、11、17 行） |

三问结论：①无 ②无 ③有，按三问规则为 core 流程；宿主已按 full 流程派发四文档（deepReview 已配置），流程档位由宿主裁决。本表只提示风险方向：第 ③ 问的三类输入各由一条保护行覆盖。

### 用户可见结果清单

| 可见结果 | 形态 | case/人工验收点 |
|---|---|---|
| 非兼容升级确认对话框：警告文案（进行中的后台任务将被中断，只能完全退出完成升级）+「退出并升级」按钮 +「稍后」按钮 | renderer 对话框（zh-CN / en-US 双语文案） | B-D1,B-D2,B-D7；人工验收点：真机分别点击侧栏「重启安装」与设置页「重启安装」两处入口（同构 Dialog，事实 X13），核对对话框标题、正文与两个按钮的文案，点「稍后」应用不退出 |
| 兼容升级确认对话框（标题与按钮与现状一致；正文新增「是否中断 pi」标注行，见下一行；执行层落地前能力表全 false，标注为「暂不支持保活，重启会中断」） | renderer 对话框 | B-D3,B-D9；人工验收点：真机在 compat 判定为兼容的 release 上点击「重启安装」，核对无非兼容警告文案与「退出并升级」按钮、按钮仍为「稍后再说」与「立即重启安装」、正文有「是否中断 pi」标注行 |
| 升级确认弹框的「本次重启是否中断 pi 进程」标注（三态文案）：① 兼容支且本平台能力表为 true →「重启不中断 pi」；② 兼容支但能力表为 false（执行层未落地）→「兼容升级，但本平台暂不支持保活 pi，重启会中断」；③ 非兼容支 →「需完全退出」 | renderer 对话框正文标注行（侧栏与设置页两处同构，zh-CN / en-US 双语文案） | B-D8,B-D9,B-D10；人工验收点：执行层落地前（能力表全 false）真机点击「重启安装」，核对弹框正文显示第 ② 态文案；执行层落地后核对第 ① 态 |
| 判定脚本终端输出：档位、理由、证据引用、未登记契约面清单 | CLI stdout（JSON 与人读两种形态） | T6,T10 |
| manifest.json 新增 `compat` 字段（GitHub Release 资产） | 生成文件 | B-C2,T15 |
| release 阶段判定报告（CI artifact）与未定档红灯 | CI 日志 / artifact | B-C1,B-C2 |
| 复核记录文件（推定档的 agent / 人工裁决） | 仓内生成文件 | B-C4,B-R4 |
| 写侧改动未追加语料样本时 PR 门禁红的提示文案 | CI 日志 | B-C3 |
| manifest.json `compat.entries[].chain[]`：每个 from 到本次 release 的逐环判定明细（哪一环、什么档、理由、来源是现算还是历史 manifest） | 生成文件（GitHub Release 资产） | B-C12,B-C13 |
| PR diff 命中未登记契约面路径时 pr-cr-fix 终局 gate 红的提示（列出路径，须补登记表条目或登记 `registered-tradeoff`） | CLI stdout（pr-cr-fix 调用 `judge --pr`） | B-C14,B-C15 |

### 方案对比

三个候选都满足「判定在发布流水线机器产出、升级时只读字段」（来源 03 文件 §3.1），差别在判定的证据来源与保护范围能否被被判定的改动改写。

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| A 人工声明 + 机器校验 | PR 作者在声明文件填写 compat 档位与理由；机器只校验 schema 与登记完整性；release 取各 PR 最高不兼容档写入 manifest | 声明文件与评审意见——二者都在 PR 内，作者（被委托执行改动的一方）可改写；没有不可改写屏障 | 实现最小（一个 schema + 一个校验脚本）；不满足 U5「机器方式推断」与 U6 / U7；事实 C8 的绿勾类静默降级机器发现不了，全靠评审兜底。否决 |
| B 登记表驱动的检测层管线（选定） | 契约面登记表 F1–F5 + 七层检测（L0 全量 AST 字面量、L0′ 校验形态、L1 语料回放、L1′ 渲染派生快照、L2 字段对账、L3 解释器门禁、L4 性质测试登记、L5 wire-field-locks 证据）+ 规则引擎 → 五档；release 阶段对支持范围内每个 from-tag 做**链式聚合**（相邻版本对逐环判定、取最差档，历史环读中间版本 Release 的 manifest）并写 manifest；PR 阶段承担三条硬门禁（写侧改动 ⇒ 语料追加、解释器改动 ⇒ `$v` bump、PR diff 命中未登记契约面路径 ⇒ 红，P3 裁决） | from 侧全部输入按 `git show <tag>:<path>` 读取，不读工作区；to 侧登记表与 from 侧做差集，删条目或收窄路径判证明不兼容（T12），to 侧改写被规则拒绝。保护范围锚定 = tag 解析后的 commit SHA + Release 资产 sha256 内容锚定：判定器读取 from 侧输入前先校验 `git rev-parse <tag>^{commit}` 与 from 版本 Release 的 `manifest.json` 资产 sha256 均与锚定记录一致，不一致即拒绝（`COMPAT_ANCHOR_MISMATCH`，不读输入、不写 compat），缺锚记录的 from 版本不入 entries（显式记 `anchor-missing`）。GitHub 侧零保护（rulesets 0 / Release immutable false / lightweight tag），不可改写性由 ① 本地 merge skill 发布纪律 + ② 锚定内容哈希二次校验 共同成立，缺 ② 则只是纪律承诺（论据 X3 被 D2 证据否定）。同类先例 = pi 语义门禁读登记表做版本比对而非读代码（见 scripts/check-pi-semantics.mjs:13 与 docs/pi-semantics.json:23） | 覆盖来源 03 文件 §四 的 10/10（含分水岭第 5 行与最后一公里第 7、8、10 行）；代价 = 登记表与语料是持续维护义务（写侧改动不追加样本即 PR 红），release 阶段增加判定耗时；锚定校验要求 manifest 顶层写构建 commit（旧 manifest 无该字段 = 缺锚 → 该 from 版本按未知档处置，与非功能表「格式演进」行一致），资产被整体替换且与改写后 tag 一致的协同改写不可检出、靠 ① 兑底；「旧读侧 × 新写侧」方向只做指纹对账，不真实执行旧代码（候选 C 的增量）。选定 |
| C 全量双版本真实回放（B + 两侧代码真实执行） | 在 B 之上，CI 检出 from-tag 与 to-tag 两棵工作树，旧语料 → 新读侧、新语料 → 旧读侧都真实执行，并加进程级接回演练（起旧 pi + 旧 runtime，切到新 runtime 观察帧） | 同 B；额外依赖 CI runner 能拉全历史 tag 并建 worktree（论据 X10，推断）；接回演练依赖尚不存在的执行层 | 覆盖最强（「旧读侧 × 新写侧」也有执行证据）；代价 = 每次 release 双检出 + 进程编排，与「e2e 只按改动范围跑、PR / merge / CI 门禁不跑真实进程」的仓内纪律冲突，且执行层落地前接回演练无法实现。本设计取 B；C 的双向回放登记为升级项（裁决记录 P4：按推荐不做） |

**层归属取舍（判定器落在哪一层）**：

| 落点 | 职责 | 理由 |
|---|---|---|
| `scripts/compat/`（选定） | 判定 CLI、七层检测实现、登记表校验、fixture | 只在 PR CI 与 release 阶段运行，不进 runtime bundle（不触发 tsup noExternal 与 ADR-0126 pi 词汇持有范围）；同类先例 = `scripts/check-pi-semantics.mjs`、`scripts/merge/`（AGENTS.md「发布与 CI 验证」段登记的判定脚本族）；零新依赖（`typescript` 编译器 API、`@vue/compiler-sfc`、`tsx`、`fast-check` 均已在根 node_modules，事实 X1；后三者对仓根是 phantom dep，用到须在仓根 package.json 声明，见接口文档「配置」节） |
| 新 workspace 包（如 `packages/compat-judge/`） | 同上，外加包边界与构建产物 | 判定器没有运行时消费者，建包只增加 tsup / vitest 配置与发布面（changeset 判定），无收益 |
| `packages/shared/` 内 | 判定逻辑与 schema 同包 | shared 被 renderer / runtime / main 三端打包，判定器会被带进 bundle；只有 `compat` 字段的类型定义属于 shared（main 侧消费，`apps/electron` 已依赖 `@taiji/shared`，事实 X2） |

**选定方案的判定管线（一段话）**：release 阶段对支持范围内每个 from-tag 先过 `anchor-verify` 锚定校验（tag 解析 commit SHA + from 版本 Release 的 manifest 资产 sha256，不一致即拒绝、缺锚即跳过该 from），再执行 `judge.mjs judge --from <tag> --to <release-tag>`：七层检测各自产出带标签的差异集（如 `literal.renamed`、`validation.domain-narrowed`、`replay.field-dropped`、`writer.uncovered`），规则引擎按「先证伪、再证真、再推定、剩余归未知」的顺序归档：任一破坏性规则命中即 T1；五面快照哈希相等即 T0；只剩 additive 差异且旧读侧容忍有指纹证据即 T2（容忍 = 旧读侧忽略未知键、不拒绝；必需字段枚举增值使旧读侧整条返回 null，不在容忍内，归 T3）；仍有未归类差异或写侧无性质测试登记即 T3；改动落在无条目覆盖且无 `registered-tradeoff` 登记的契约面路径或 wire 证据缺失即 T4。T2 / T3 必须附带引用报告哈希的复核记录才定档，T4 只能靠补登记表消解。**链式聚合**（P2 裁决，U11 / U14）：`entries[fromVersion].level` 不是 from→to 一步直判，而是 from 到 to 之间**每一相邻版本对**（from→from+1、…、to−1→to）各自判定后取**最差档**，档位按严重度 T0 < T2 < T3 < T1 < T4（T4 最差：任一环未知则整链未知；T1 次之：任一环不兼容则整链不兼容；T2 / T3 环带有效复核记录后才参与聚合；整链 decision = 任一环不兼容即不兼容，否则兼容）；最后一环 to−1→to 由本次 release 现算一次、全部 from 共用，其余环的历史判定从该环 to 版本 Release 的 manifest 资产 `compat.entries` 读取（经 by-tag 直链，事实 B5；与 P9 锚定同一依赖，不新增存储，论据 F-P2），逐环明细写进 `chain[]`；任一环历史 manifest 缺失 / 损坏 / 缺 `entries` → 该 from 判 T4 且 release 红（B-C11）。**支持范围**：登记表 meta `supportedFromRange` 显式登记（初值 = 近 12 个 release），超出范围的 from 不进 `entries`，升级时落 `COMPAT_FROM_ENTRY_MISSING` 走不兼容支。定档结果写入 manifest `compat.entries[]`，升级时 main 按当前运行版本取条目选分支，缺字段、缺条目、格式损坏一律按 T4 走不兼容支。**未知档分阶段门禁**（P3 裁决，U12）：① 本地 commit / CI 非 PR job：契约面改动但登记表未覆盖 → 放行，报告记 `unregistered-face`（暂时未知）；② PR 阶段（pr-cr-fix skill 终局 gate）：`judge --pr --base <ref>` 对 PR diff 命中 `roots` 下无条目覆盖的路径 → 红，须补登记表条目或显式 `registered-tradeoff` 才过（B-C14 / B-C15）；③ release 阶段：manifest 写入前全 from 全链定档（T0–T3），任一 T4 → release 红（B-C1）。该档检查本体是 `scripts/compat/` 内脚本（入 git 可 review），pr-cr-fix 只加一行调用（skill 实体在 workspace `.agents/skills/`，symlink 共享、不入 git——AGENTS.md 规则 14）。五档规则表、登记表 schema、证据文件与复核记录格式见接口文档「配置」「存储」节。

**对下游执行层的契约约束**（本设计只约束、不实现）：

1. 判定语义边界：`decision = compatible` 只对「from 版本 bundle 内的 pi 二进制 + 其已加载的 builtin extensions」（事实 B3）成立；执行层接回的 pi 必须是 from 版本的进程，不得用其他版本的 pi 冒充。
2. 资源可读性是执行层义务：旧 pi 进程已加载代码与惰性读取资源（事实 A5：theme / export-html 同目录惰性读）在重启期间必须可读——mac 靠 `.old` 整包换名保留（事实 B1），Windows 运行中 exe 被锁定（论据 A12，推断）；执行层落地前能力表全平台为 false，兼容支接缝默认回落现状全量重启（B-D6），确认弹框按能力表值标注是否中断 pi（B-D9；标注「不中断」须能力表为 true 且执行层已绑定同时成立，B-D11）；且 `installUpdate` 返回前替换脚本已 detached spawn、等父 PID 退出才换装（事实 X5 / B2），兼容支只重启 runtime 与 renderer 时脚本不会换装，执行层须重定义脚本的等待对象，本设计不改脚本。
3. 执行层不得二次判定：不改写 manifest `compat`，不在升级时自行推断兼容性；接回失败（stdin 持有者丢失、接回协议握手失败）= 失败显式上报 + 走现状全量退出，不得静默。
4. 孤儿收割边界不变：接回期间 pi 的 ppid 变化由执行层处理，本设计不改收割判据（事实 A7：`--mode rpc` + `--no-extensions` + markers + ppid 为 1 合取）；执行层须保证接回窗口内不满足收割合取。
5. 无墙钟：判定等待复核、执行层等待接回都不设超时（ADR-0190），由人工或用户手动停止收终。

### 开关与状态转移

四张表按对象类别拆分：升级时分支选择、发布门禁、保护范围与写侧纪律、写侧行为盲区。通道取值：命令通道 = renderer → main 的升级 install 请求；自动路径 = CI / 门禁脚本自动执行。会话边界「跨会话」= 重启后仍成立。

表 1 升级时分支选择（对象：重启安装分支）

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| 重启安装分支 | 判定 decision=incompatible（证明或推定不兼容） | 用户确认重启安装 | 命令通道 | 同会话 | 是 | B-D1（弹非兼容对话框，点「稍后」不退出）、B-D2（确认后走现状全量退出，兼容支 handler 零调用）、B-D10（弹框标注「需完全退出」） |
| 重启安装分支 | 判定 decision=compatible（哈希相等，或 additive 已复核） | 用户确认重启安装 | 命令通道 | 同会话 | 是 | B-D3（走兼容支 handler，无非兼容警告）、B-D8（能力表为 true 且执行层已绑定时标注「重启不中断 pi」）、B-D9（能力表为 false 时标注「暂不支持保活 pi，重启会中断」） |
| 重启安装分支 | 判定 decision=compatible 但兼容支 handler 未绑定执行层 | 用户确认重启安装 | 命令通道 | 同会话 | 是 | B-D6（显式回落现状全量重启并记 COMPAT_EXECUTION_LAYER_UNBOUND，不声称保留任务） |
| 兼容支能力表（按平台的布尔表） | 值被改写为 true 但该平台执行层未落地（兼容支 handler 仍为默认绑定） | 弹框渲染「是否中断 pi」标注 | 自动路径 | 跨会话 | 是 | B-D11（标注仍为「兼容升级，但本平台暂不支持保活 pi，重启会中断」，不显示「不中断」——keepsPiAlive = 能力表 ∧ 执行层已绑定，两条件缺一即按会中断显示） |
| 重启安装分支 | manifest 无 compat 字段（旧 release 产物） | 用户确认重启安装 | 命令通道 | 跨会话（升级后重启） | 是 | B-D4（按未知档走不兼容分支，弹非兼容对话框） |
| 重启安装分支 | compat 有字段但无当前运行版本的条目（用户跳版本且超出支持范围 `supportedFromRange`，或该 from 版本缺锚被跳过） | 用户确认重启安装 | 命令通道 | 跨会话 | 是 | B-D5（按未知档走不兼容分支） |
| 重启安装分支 | compat 字段格式损坏（schemaVersion 不识别或类型错） | 用户确认重启安装 | 命令通道 | 跨会话 | 是 | T15（manifest-validate 拒收）、B-D4（读侧同按未知档处置） |

表 2 发布门禁（对象：manifest compat 写入与复核记录）

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| manifest compat 写入 | 判定未定档（推定档无复核记录，或未知档——含 PR 阶段放行的 `unregistered-face` 到 release 仍未补登记，P3 裁决③） | release 阶段生成 manifest | 自动路径 | 跨会话 | 是 | B-C1（CI 红，整份 manifest 不含 compat 字段，不留半份） |
| manifest compat 写入 | 推定档附有效复核记录且 decision=compatible | release 阶段生成 manifest | 自动路径 | 跨会话 | 是 | B-C2（写入 decision=compatible 与 review 记录）、B-R4（解除：带 bump 的解释器变更经复核后定档） |
| manifest compat 写入 | 证明不兼容档 | release 阶段生成 manifest | 自动路径 | 跨会话 | 是 | B-C2（写入 decision=incompatible，发布不阻断） |
| manifest compat 写入 | 链上任一环的历史 manifest 缺失 / 损坏 / 缺 `entries`（支持范围内、锚定已过的 from） | release 阶段链式聚合 | 自动路径 | 跨会话 | 是 | B-C11（该 from 判 T4，理由 `chain.link-missing` / `chain.link-unreadable` / `chain.link-entry-missing`，manifest 子命令 exit 1 报 COMPAT_UNRESOLVED，compat 整份不写） |
| manifest compat 写入 | 链上全环齐备且各环已定档 | release 阶段链式聚合 | 自动路径 | 跨会话 | 是 | B-C12（聚合档位 = 各环最差档，档位序见「选定方案的判定管线」，`chain[]` 逐环写入）、B-C13（中间一环 T1 → 整链 T1、decision=incompatible） |
| 复核记录 | 缺 reviewer、rationale、reportHash 任一字段，或 reportHash 与本次判定报告不符 | release 阶段生成 manifest | 自动路径 | 跨会话 | 是 | B-C4（拒收复核记录，判定回到未定档，exit 1） |

表 3 保护范围与写侧纪律（对象：契约面登记表、解释器版本、语料）

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| 契约面登记表 | 被本次改动删除或收窄条目（PR 改写保护范围） | 判定 | 自动路径 | 跨会话 | 是 | T12（判证明不兼容：契约面差集只允许新增） |
| 契约面登记表 | 改动落在 F3 / F5 根目录下但无条目覆盖、也无 `registered-tradeoff` 登记 | PR 门禁（pr-cr-fix 终局 gate）与 release 判定；本地 commit 与非 PR CI 放行记 `unregistered-face` | 自动路径 | 跨会话 | 是 | T10（release 判定：未知档 + 报未登记契约面）、B-C14（PR 门禁 `judge --pr`：命中未登记路径 → exit 1 并列出路径）、B-C15（路径已被条目或 `registered-tradeoff` 覆盖 → exit 0）、B-C1（到 release 仍未定档 → CI 红） |
| 判定输入（登记表 / 语料 / golden） | 取自 from-tag 的 git 对象，不读工作区 | 判定 | 自动路径 | 跨会话 | 是 | T1（from 与 to 零差异即证明兼容，哈希相等）、T12（to 侧契约面条目被删时拒绝） |
| 保护范围锚定（from 侧 commit SHA / 资产 sha256） | 被改写或与 Release 资产不一致 | 判定器读取 from 侧输入 | 自动路径 | 跨会话 | 是 | B-C8（锚定不一致 → `COMPAT_ANCHOR_MISMATCH`，拒绝读取 from 侧输入、manifest 不写 compat、release 步骤红）、B-C9（锚定一致 → 放行，解除形态） |
| 解释器版本号 `details.$v` | 解释器文件有 diff 但 `$v` 未 bump | PR 提交与 release 判定 | 自动路径 | 跨会话 | 是 | B-R6（CI 红；同 case 内 bump 后转绿为解除） |
| 解释器注册表 | 旧版本标记退役但语料仍有该版本样本 | 开发者改注册表退役 | 命令通道 | 跨会话 | 是 | B-R7（退役被拒；同 case 内样本清零后退役成功为解除） |
| 语料库 | 写侧文件有 diff 但语料无该写侧新增样本 | PR 提交 | 自动路径 | 跨会话 | 是 | B-C3（PR 门禁红；同 case 内追加样本后转绿为解除） |
| F1 pi RPC 词表 | 由合法持有点路径派生，登记表与判定器不硬编码 pi 词汇 | 判定 | 自动路径 | 跨会话 | 是 | B-C5（静态扫描：判定器源码零 pi 词汇字面、零墙钟超时） |

表 4 写侧行为盲区（对象：性质测试登记与 wire 证据）

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| 写侧行为 | 写侧文件有 diff 且无性质测试登记（来源 03 文件 §四 结构事实 4 的天然盲区） | 判定 | 自动路径 | 跨会话 | 是 | T8（判推定不兼容，不判兼容）、T9 |
| 写侧行为 | 写侧文件有 diff 且登记的性质测试证据为 pass | 判定 | 自动路径 | 跨会话 | 是 | B-P1、B-P2（判推定兼容待复核；复核后经 B-C2 定档）；证据为 fail 时破坏性不降级，见 B-P4 |
| wire 协议 additive | wire 字段有 diff 且 wire-field-locks 证据为 not-run | 判定 | 自动路径 | 跨会话 | 是 | B-P3（未知档不放行；证据 pass 后转推定兼容为解除） |

## 验收是什么

本次验收的重点：对 bg-notify 10 处模拟改动集的判定档位与来源 03 文件 §四 逐行一致（含「该 PR 应判 T1」的组合用例）；非兼容判定下拒绝走兼容支的正反双向（拒绝 + 解除后恢复）；manifest 缺 `compat` 的向后兼容处置；保护范围（登记表 / 语料 / golden）取自锚定校验后的 from 侧 tag 解析 commit、被判定的改动改写不到或改写即被锚定校验拒绝（B-C8 / B-C9）；裁决回写的三组——链式聚合（缺环红 / 全环取最差档 / 中间环 T1 传染，B-C11 / B-C12 / B-C13）、PR 门禁未登记契约面拦截正反双向（B-C14 / B-C15）、弹框三态标注与能力表误开保护（B-D8 / B-D9 / B-D10 / B-D11）。验收判据 = acceptance.md 的实机 case 全绿。

## 树形拆分

任务根：
- scripts/compat/
- compat/
- packages/shared/src/
- apps/electron/main/update/
- apps/electron/main/release-checker.ts
- apps/electron/main/gateway/update-handlers.ts
- apps/electron/main/test/
- apps/electron/preload/
- packages/renderer/src/components/sidebar/UpdateButton.vue
- packages/renderer/src/components/settings/UpdateCheckCard.vue
- packages/renderer/src/composables/features/settings/
- packages/renderer/src/i18n/locales/
- packages/runtime/src/__tests__/
- packages/subagent-engine-sdk/src/__tests__/
- extensions/universal/subagent-workflow/src/__tests__/
- extensions/shared/delivery-port/
- .github/workflows/
- docs/independent-update/
- docs/architecture/
- docs/adr/decisions.md
- docs/testing/e2e-map.json
- docs/constraints.json
- AGENTS.md

禁改路径：
- apps/electron/main/update/updater-script.ts（升级替换脚本 S3 / S4 整包换名语义，属执行层）
- apps/electron/main/update/orchestrator.ts（纯逻辑编排器；兼容支接缝只在 gateway handler 层，不改 installUpdate 签名）
- apps/electron/electron-builder.yml（bundle 布局，属执行层）
- packages/runtime/src/infra/pi/（pi spawn 与 RPC 客户端，属执行层）
- packages/runtime/src/services/startup-reattach.ts（现有 reattach 全是 spawn 新 pi，属执行层）
- packages/runtime/src/services/reap-orphan-pi.ts（孤儿收割判据，本设计只约束不改）
- packages/pi-rpc/src/（pi 词汇合法持有点：判定器只读不写；F1 词表来源是 packages/runtime/src/infra/pi/pi-protocol.ts 的 `PI_EVENT_NAMES`，同属只读）
- docs/pi-semantics.json（F4 判定输入，判定机制不得改写输入）
- pnpm-lock.yaml（不新增依赖版本；判定器用到的既有依赖须在落位包 package.json 声明，lock 只随 importer 段变化）

| 枝名 | 目标 | 依赖 | case |
|---|---|---|---|
| replay | L1 语料回放（旧语料 → 新读侧逐字段对比 golden）+ L1′ 渲染派生快照 + L3 解释器门禁与 `details.$v` 约定；bg-notify 解释器 v1 首次登记；语料与 golden 的按版本冻结布局 | trunk | B-R1,B-R2,B-R3,B-R4,B-R5,B-R6,B-R7 |
| property | L4 性质测试登记表与证据消费；为 W18 失效触发集合、outbox ack 判重键、notifier 合批规则补 fast-check 性质测试（来源 03 文件 §四 第 7、8、10 行「需专门写」）；L5 wire-field-locks 证据消费 | trunk | B-P1,B-P2,B-P3,B-P4 |
| pipeline | release 阶段判定步骤（支持范围内多 from-tag、链式聚合 + 支持范围、锚定校验、写 compat 含 `chain[]`、未定档红）；PR 门禁（写侧改动 ⇒ 语料追加、解释器改动 ⇒ bump、PR diff 命中未登记契约面路径 ⇒ 红：`judge --pr` 脚本 + pr-cr-fix 终局 gate 一行调用）；复核记录格式与校验（按环一份）；compat 到达 main 的三处接入（release-checker 惰性条件 / manifest 解析 / `buildLatestReleaseInfo` 显式字段表）；必需字段枚举增值归 T3 规则；e2e-map / constraints 登记 | trunk, replay, property | B-C1,B-C2,B-C3,B-C4,B-C5,B-C6,B-C7,B-C8,B-C9,B-C10,B-C11,B-C12,B-C13,B-C14,B-C15 |
| disposition | 升级时消费：`LatestReleaseInfo.compat` 类型、main 分支选择与兼容支接缝、renderer 两处确认对话框（侧栏 `UpdateButton.vue` + 设置页 `UpdateCheckCard.vue`）分支文案（zh-CN / en-US，非兼容变体两处同改）、「是否中断 pi」三态标注（能力表 ∧ 执行层已绑定 ⇒ keepsPiAlive：shared 纯函数 + preload 只读通道，文案 key 两组同改） | trunk, pipeline | B-D1,B-D2,B-D3,B-D4,B-D5,B-D6,B-D7,B-D8,B-D9,B-D10,B-D11 |

## 非功能设计

| 项 | 类别 | 不做会怎样 | 预计多久出问题 |
|---|---|---|---|
| 判定是不可变输入（git 对象 + 登记表 + 语料 + golden）的纯函数，同一输入两次判定字节相同 | 可靠性 | 同一 PR 两次判定不同，复核记录引用的报告哈希对不上，复核结论不可追溯 | 首次复核即出现 |
| 失败显式：判定输入缺失（语料缺、golden 缺、证据未跑、登记表非法）一律非零退出且不产出档位，不补默认值不猜 | 可靠性 | 静默降级（来源 03 文件 §四 结构事实 3：改动 2 在接回场景字段丢、不崩不报错）在 release 门禁重现 | 首个缺语料的 release |
| 判定报告与复核记录同地落盘（CI artifact + 仓内 `compat/reviews/`），复核记录必须引用报告哈希 | 业务安全 | 复核记录无法证明复核的是哪份判定；推定档放行可被空白复核绕过 | 首次推定档复核 |
| manifest `compat` 字段的格式演进：带版本字段 `schemaVersion`，读侧兼容读旧格式（缺 compat ⇒ 未知档 ⇒ 不兼容分支）；不迁移旧 manifest（旧 release 产物不可变），重建代价 = 带 compat 的首个 release 之前的所有 from 版本在支持范围内只能按未知档处置（缺锚跳过、不入 entries，升级时走不兼容支），用户升级一次后即进入有 compat 的版本链；链式聚合的历史环随每次 release 自动累积，无需回填 | 可靠性 | 升级时读到旧格式 manifest 崩溃或误判兼容 | 首个带 compat 的 release 发布当天 |
| 升级时分支选择与 pi 进程零耦合：分支选择只读 manifest 与当前版本号，不探测进程、不设等待窗 | 可靠性 | 分支选择引入探测 / 等待逻辑，违反 ADR-0190 与 ADR-0122；执行层落地后两处判定分叉 | 执行层立项第一天 |

### 显式不做

| 项 | 理由 | 题目提及 | 重审触发 |
|---|---|---|---|
| N1 不做跨版本长期共存（旧 pi 接回后长期沿用旧 extension）、不做非兼容支新机制 | 题目原句「这样比较简单，不做过于复杂的兼容和风险。」——非兼容支完全走现状全量退出路径，零新机制 | 是（题目明确不做） | 执行层立项时若接回场景需要旧 extension 长期存活 |
| N2 本任务不实现、不派生执行，止于设计完成（root 通过） | 题目原句「只做到设计完成即可」 | 是（题目明确不做） | 用户裁决进入实施时 |
| N3 不做 subagent 调研 | 题目原句「不需要做 subagent 调研吧，你自己大概看看是不是就齐了？」——tree-plant 内置的 D1 / D2 派发不属调研 | 是（题目明确不做） | 随 N2 一并失效（进入实施时重审） |
| 旧读侧代码真实执行（新语料 → from-tag 读侧代码运行，候选 C 的双向回放） | 指纹对账已覆盖值域、必填键、未知键容忍三类差异；旧读侧逻辑不会被新 PR 改变，真实执行旧代码需 CI 双检出，成本高 | 否 | 首次出现推定兼容经复核放行后真实接回失败的案例 |
| 语料自动脱敏采集工具 | 语料来源 = 开发树手工脱敏采样 + 写侧单测 fixture 产出记录，量小（每写侧每次改动 1–5 条）；自动采集需处理用户 prod 数据隐私边界 | 否 | 语料追加义务连续 2 个 release 未履行（PR 门禁红反复出现） |
| 渲染像素级快照用于 L1′ | L1′ 只做 computed 输出快照（事实 D2：全仓 toMatchSnapshot 零使用，不引入 DOM 快照）；像素级已有 e2e 视觉基线（`e2e/visual-baselines/README.md:1`）按改动范围触发 | 否 | computed 相同但 DOM 渲染不同的真实 bug 出现时 |
| 判定耗时优化（增量指纹、缓存） | 首版全量扫描；release 阶段一次性运行，耗时预算 5 分钟内 | 否 | release 阶段判定步骤耗时超过 5 分钟 |
| 语料库治理（过期样本清理、容量阈值） | 语料按版本目录冻结、追加不删；量级每写侧每次改动 1–5 条，年增长约数百条、数 MB | 否 | 语料目录总量超过 20 MB 或单版本样本超过 2000 条 |
| 兼容支在 Windows 的可用性 | Windows 运行中 exe 被锁定（论据 A12，推断）无法原地替换，属执行层问题；本设计判定与平台无关，分支选择按能力表常量（首版全平台 false） | 否 | 执行层立项裁决 Windows 策略时 |
| 自动建议 `$v` bump（脚本改写写侧代码） | 门禁只红不改码；bump 由作者在同一 PR 完成 | 否 | 解释器门禁红连续 3 个 release 因同一原因重复出现 |
| 复核等待的自动放行或超时 | ADR-0190 禁令：未定档即 CI 红，等人工或 agent 写复核记录，无墙钟 | 否 | 无重审（白名单外禁令，不允许回潮） |
| PR 门禁 `judge --pr` 进 ci.yml invariants（GitHub 侧机器强制） | P3 裁决（U12）点名在 pr-cr-fix 流程加一档；进 ci.yml 须给 PR job 配 `fetch-depth: 0`（事实 X10 限定：ci.yml 11 处 checkout 除 :1067 外均 `fetch-depth: 1`），本设计不扩 CI 面；绕过 pr-cr-fix 直接合并的 PR 由 release 阶段③兜住（任一 T4 → 红） | 否（裁决只点名 pr-cr-fix） | 出现绕过 pr-cr-fix 直接合并、带未登记契约面改动、到 release 才红的 PR |

### 裁决记录

P1–P9 已全部落定，不再是待裁决。裁决原句逐字引自来源 01 文件 U10–U14：P1–P3 改变了草稿默认值，改动已回写本文各节与 acceptance / api / fact-check；P8 / P9 用户明确按推荐；P4–P7 用户只追问了术语、未给裁决原句（U13），按推荐落定并维持草稿默认值，用户可随时推翻。P4–P7 的四个术语已在「背景与目标」术语首现段改为通俗解释。

| 编号 | 裁决点（通俗解释） | 选项与取舍 | 裁决 |
|---|---|---|---|
| P1 | 兼容升级前要不要保留「单击确认重启」弹框；弹框里要不要告诉用户这次重启会不会打断 pi | 保留确认：重启会中断用户正在进行的 UI 操作，让用户选时机；零点击「直接重启」：更贴近 U4 字面，但误触成本高。弹框标注：不标注 = 用户不知道点下去会不会打断后台任务；标注 = 多一行文案，能力表与执行层状态要能传到 renderer | 用户裁决：保留确认弹框，并在弹框里标注本次重启是否中断 pi（U10「P1：重启会中断UI操作是合理的，让用户选，还是点击左上角按钮弹框进行确认重启。弹框里最好能标注好，重启是否会中断pi底层运行。」）。三态文案见「用户可见结果清单」；标注「不中断」须能力表为 true 且执行层已绑定同时成立（B-D8 / B-D9 / B-D10 / B-D11）。执行层落地后重审文案 |
| P2 | 用户跳版本升级（当前版本不是上一版）时，怎么判「当前版本的 pi 能不能配新版 runtime」 | 旧候选一「只判上一 tag」：跳版本全部落未知档；旧候选二「窗口 N=5 内 from→to 一步直判」：release 阶段要对每个 from 跑全套七层检测，耗时随范围线性增长。两个旧候选作废。链式：release 阶段只现算最后一环，其余环读历史 manifest，耗时与范围无关；保守性 = 中间某版引入过破坏性改动又改回，也按不兼容（旧 pi 其实与末态兼容），用户接受 | 用户裁决：链式聚合——相邻步全兼容才兼容（U11「P2：跳版本难道不能一个个全部判断吗？理论上也可以吧？只有全部兼容才可以吧，有一个不兼容就必须完整重启。」；U14「链式：相邻步全兼容才兼容」）。规则见「选定方案的判定管线」：每相邻版本对取最差档（严重度 T0 < T2 < T3 < T1 < T4）、历史环读中间版本 Release 的 manifest `entries`、支持范围 `supportedFromRange`（初值 = 近 12 个 release）取代窗口；B-C11 / B-C12 / B-C13 |
| P3 | 改动落在登记表没覆盖的契约面路径上（未知档）时，什么时候拦 | 任何阶段都红：登记表是保护范围，放行 = 保护范围萎缩，但本地提交就被卡住；不红：按不兼容支发布，靠事后补登记，发布时可能带着没人判过的改动。分阶段：开发时放行、合并前拦、发布前必须全定档 | 用户裁决：分三阶段（U12「P3：未知档是否 CI 红，没看懂是什么意思。未知应该是进入人工判断吧，暂时未知是可以的，最终发布是一定要知道的。应该在最终 PR 合并前拦截，其他时候可以放行。同时最终 PR 的 pr-cr-fix 流程里应该要增加一档检查。」）——① 本地 commit / CI 非 PR job：放行，记 `unregistered-face`（暂时未知）；② PR 阶段（pr-cr-fix 终局 gate）：新增一档 `judge --pr`，命中未登记路径 → 红，须补登记表条目或显式 `registered-tradeoff`；③ release：全 from 全链定档，任一 T4 → 红。检查本体 = `scripts/compat/` 内脚本，pr-cr-fix 只加一行调用；B-C14 / B-C15 |
| P4 | 兼容检查有两个方向：「新读侧读旧写侧写的记录」用回放测试（把历史样本喂给新读侧比对）；「旧读侧读新写侧写的记录」用指纹对账（比对新旧读侧代码内容哈希，不真跑旧代码）。P4 问的是第二个方向要不要真的把旧版本读侧代码跑一遍（双向回放） | 不做：指纹对账为底线，零额外 CI 成本；做：CI 双检出两棵树，覆盖「旧读侧 × 新写侧」的执行证据 | 按推荐落定：不做，候选 C 的双向回放登记为升级项。U13 原句为术语追问（「P4：双向指纹是什么意思，没看懂。」），未含显式裁决；术语已在术语首现段改为通俗解释 |
| P5 | 回放测试喂给新旧读侧的历史样本（语料）从哪来 | 手工脱敏采样 + 写侧单测 fixture 产出：量小（每写侧每次改动 1–5 条），不碰 prod 数据；自动采集工具：要处理用户 prod 数据隐私边界 | 按推荐落定：手工 + fixture（语料 = 真实 session 记录的脱敏样本，从开发树 pi session jsonl 取 `subagent-bg-notify` 等 custom 消息的 `details` 实际内容，事实 X11 已核实可得性与目录隔离）。U13 原句为术语追问（「P5：语料来源是什么？？？」），未含显式裁决 |
| P6 | 第一个纳入「版本化解释器」机制的读侧解析函数选谁 | bg-notify（`parseBgNotifyDetails`）：来源 03 文件 §四 案例全围绕它且事实 C8 有历史静默 bug；其他解释器（canvas、background-task registry）后续按同机制接入 | 按推荐落定：bg-notify（解释器 = 读侧解析函数，决定 `details` 字节怎么变成 UI 结构；版本化 = 逻辑一改就 bump `details.$v` 编号，旧版本永久保留）。U13 原句为术语追问（「P6：首个登记的版本化解释器是什么意思？」），未含显式裁决 |
| P7 | 各平台「兼容升级时 pi 能不能真的不被杀」这张表（能力表）的初始值填什么 | 全平台 false（执行层未落地）；mac 为 true（提前开兼容支但接缝无执行层，只能回落——弹框会显示「不中断」而实际中断，与事实不符） | 按推荐落定：全平台 false（能力表 = 按平台的布尔表，值取决于执行层是否落地，本设计不做执行层）。U13 原句为术语追问（「P7：兼容支能力表初值是什么东西？？？」），未含显式裁决。P1 裁决后该值直接决定弹框标注：改 true 的前置 = 同一 PR 绑定执行层，否则标注仍显示「会中断」（B-D11） |
| P8 | 判定器代码放哪 | `scripts/compat/`；新 workspace 包；shared 内 | 用户裁决：按推荐（U13「P8和P9按你推荐」）——`scripts/compat/`（理由见层归属表） |
| P9 | 保护范围锚定方式 | 双锚（tag 解析后的 commit SHA + from 版本 Release 的 manifest 资产 sha256）：tag 被改写（commit 不等）与资产内容损坏（sha256 不等）都可检出，代价 = manifest 顶层须写构建 commit、旧 manifest 缺锚的 from 版本按未知档处置、资产被整体替换且与改写后 tag 一致的协同改写不可检出（靠发布纪律）；单锚（只校验 commit SHA）：资产被替换漏检；GitHub 服务端保护（Release immutable + rulesets）：硬保护但需仓库设置权限，与本仓治理靠本地 pre-commit 与 merge skill 的现状不符 | 用户裁决：按推荐（U13「P8和P9按你推荐」）——双锚（理由 = 论据 X3 被 D2 证据否定：lightweight tag 且 GitHub 侧零保护，单靠「tag 不可改写」只是纪律承诺）。P2 链式聚合读历史 manifest 走同一 by-tag 直链依赖（论据 F-P2） |


