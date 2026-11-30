# 设计文档：自动升级兼容性判定机制（独立升级）

> 状态：D1 重做——判定机制按用户方向性裁决（U15 形式化计算判定、U17 基于真实逻辑非版本号）由候选 B（登记表驱动七层检测 + 五档 + `$v` 版本化解释器）整体替换为方案 A（契约 schema 单一事实源 + 规范化哈希快速通道 + 包含判定器三态），调研实证回写论据 X14–X22 / X24（事实核查文档）；执行层按 U16 进设计范围，本簇只建占位（方案对比表 2、枝表 `holder` 行、裁决记录 P7），下一簇填充。P1–P3、P8、P9 裁决不变；P5 / P6 / P7 改写见文末「裁决记录」。本任务止于设计完成（U9）：acceptance 表定义完整，case 在执行阶段才跑；本文不实现、不派生执行。

## 背景与目标

taiji 由 Electron 主进程、runtime 子进程、pi 子进程三层组成。pi 由 runtime 以 stdio 三管道派生、非 detached（事实 A1），runtime 退出即带动 pi 退出。用户期望自动升级时只重启 runtime 与 renderer，pi 进程与在途任务不受影响；前提是能判定「新版本 runtime 与仍在运行的旧 pi（含其已加载的旧 extension）是否兼容」。升级时的应用内没有源码与 git 历史、无法 diff，所以判定必须在发布流水线机器产出并写入升级清单（manifest），升级时只读字段、分档处置。

术语首现（先给通俗解释，再给正式定义；后文保持术语、不再重复解释）：契约面（contract face，升级前后两侧必须保持一致的对象类别——本设计的契约面 = 每个 customType 一份的 custom 负载，即 pi 进程内 extension 写入 session 的 `details` / `data` 对象）、契约 schema（contract schema，用 typebox `Type.Object` 写的一份机器可读契约：声明该负载每个字段的类型、字面量值域、必需性；文件在 `packages/extension-protocol/src/contracts/<customType>.ts`，是契约面的唯一事实源——没有单独的登记表）、接受集（acceptance set，一份 schema 允许通过的全部取值；产出侧接受集 P = 旧 pi 能写出的全部负载，消费侧接受集 C = 新 runtime 能正确解析的全部负载）、包含判定（subsumption judgment，判定 P ⊆ C 是否成立：成立则旧 pi 写出的每一条新 runtime 都认，不成立时给出一个具体的反例值）、规范化哈希（canonical hash，把 schema 按固定规则序列化（对象键排序、数组保序）后取 sha1；两棵代码树同一面的哈希相同 ⇒ schema 相同 ⇒ 接受集相同，不必再判）、no-schema（契约面改动但没有对应的 schema 文件——「暂时未知」，补 schema 即消解）、产出点断言（producer assertion，产出侧写 custom 负载的唯一入口包一层 typebox `Value.Check`，不满足 schema 即 throw、不写入 session——把「代码只产出 schema 内的值」从证明义务变成运行时事实）、能力表（capability table，按平台的布尔表：该平台走兼容升级支时 pi 进程能否真的不被杀；值由执行层设计定，本簇不预设）、保护范围（protection scope，判定所依据、被判定改动不得改写的输入集合）、执行层（execution layer，让 pi 脱离 runtime 存活并被新 runtime 接回的机制：stdin 持有者、输出缓冲、接回协议；本簇只留位）。

本设计范围 = 判定机制（契约 schema + 规范化哈希快速通道 + 包含判定器三态 + 产出点断言 + 消费侧 schema 驱动）+ manifest `compat` 字段 + 升级时分档处置 + 执行层的设计位（U16：执行层必须做，设计由下一簇在本文件预留的表与枝中填充）。判定方向单一：from 树 = 旧 pi（产出侧 P），to 树 = 新 runtime（消费侧 C）；「旧消费侧 × 新产出侧」在升级流程中不发生（兼容升级 = pi 旧 / runtime 新，非兼容升级 = 全部重启），不再判定。

本文编号：目标 G1–G8；用户原句 U1–U18（来源 01 文件，逐字引用；U10–U14 为裁决 P1–P9 的原句，U15–U18 为本次重写的依据，落点见文末「裁决记录」）；宿主已核实事实 A1–A12 / B1–B7 / C1–C15 / D3–D4 / D7 / D9 / E1–E4 / X1–X10 / X12–X13 / F-P2 与调研实证 X14–X22 / X24（事实核查文档；X3 被 D2 证据否定，已转锚定处置）；三态 compatible / incompatible / undecidable + no-schema；题目「明确不做」N1–N3（来源 03 文件）。

| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |
|---|---|---|---|---|---|
| G1 | 上层 taiji 与底层 pi 解耦：升级只重启 runtime 与 renderer、pi 保持运行——本设计交付判定机制、对执行层的契约约束与执行层设计位 | 「我期望是可以关闭 taiji runtime 和 renderer 进行升级，但是底层 pi 可以仍然保持运行，升级也就是一瞬间退出重启，不会影响 pi 的任务继续。」 | 显式取舍：执行层在设计范围内（U16），其设计由下一簇填充（方案对比表 2 与枝表 `holder` 行只建占位）；本簇交付判定 + manifest 字段 + 分档处置 + 对执行层的接口约束。兼容支接缝默认绑定现状全量重启，代价 = 执行层落地前「pi 保持运行」不成立，兼容升级与现状同形，兼容升级弹框按 P1 裁决如实标注「本平台暂不支持保活 pi，重启会中断」，非兼容弹框只在不兼容时出现 | B-D3,B-D6,B-D9 | 来源原句 U1；边界 = 来源 03 文件 §二「兼容升级时 pi 进程存活」处置方向 |
| G2 | 新老版本 extension 与 runtime 的隐式交互兼容性可机器判定，含单源外的裸字面量 | 「pi 进程里各种 extension 和上层 runtime 有各种隐式交互，会不会受到影响？新老版本 extension 会不会导致和 runtime 兼容性问题？」 | 机制：契约面 = 每个 customType 一份契约 schema，`CONTRACTS` 索引即登记（不再有登记表）；判定 = 两树 schema 规范化哈希表比对（相同 ⇒ compatible）→ 包含判定器 P ⊆ C；裸字面量问题（事实 C4）由「仓内每个 customType 字面量必须是 `CONTRACTS` 的键」的扫描消解（B-S1 / B-C14）；方向单一 from 产出侧 → to 消费侧（保活 pi → 新 runtime），反向在升级流程中不发生；下行 RPC 命令 payload 的 schema 化归下一簇（显式不做表） | T1,T3,T4,T5,B-J1 | 来源原句 U3；样例输入输出 = 来源 03 文件 §四 第 4 行（customType 改名 = 面移除，由 `CONTRACTS` 键差集抓到） |
| G3 | 升级 UX 二分：兼容升级直接重启，非兼容升级弹框告知只能完全退出 | 「如果是兼容性的升级，那么直接重启，顺带不影响 pi 进程即可。如果是非兼容性的升级，需要弹框告知用户只能完全退出进行完整升级。」 | 机制：升级时读 manifest `compat` 按 decision 选分支；简化实现：兼容支保留现有单击确认对话框（P1 裁决，U10），对话框正文新增「本次重启是否中断 pi」标注行，三态文案——兼容支且本平台能力表为 true →「重启不中断 pi」、兼容支但能力表为 false（该平台执行层无解，初值由执行层设计定）→「兼容升级，但本平台暂不支持保活 pi，重启会中断」、非兼容支 →「需完全退出」；代价 = 执行层落地前兼容升级与现状同形（重启会中断 pi，弹框如实标注）；非兼容支对话框换警告文案与「退出并升级」按钮 | B-D1,B-D2,B-D3,B-D6,B-D8,B-D9,B-D10,B-D11 | 来源原句 U4；裁决原句 U10（来源 01 文件）；对照物 = 现有确认对话框（接口文档「挂点」节 renderer 行） |
| G4 | manifest 字段由机器推断填值：准确推断（有影响 / 无影响）与不准确推断（可能有影响 / 可能无影响）分流，后者转人工或 agent 介入，判定方式明确可证明 | 「字段按什么口径填值，这里需要更进一步的推断方式，可以通过机器方式推断我们的变更对字段的影响，进一步推断是否需要升级。机器方式可以给出：准确推断（有影响、无影响），和不准确推断（可能有影响、可能无影响），此时再人工或者 agent 介入。最好有一些非常明确可证明的方式。」 | 机制：机器判定 = 哈希恒等或包含判定，输出三态 + no-schema：compatible / incompatible 都是计算结论（incompatible 附具体反例值，是证明不是推定）；undecidable 显式列出越界关键词（不猜、不放行）；no-schema = 契约面未写 schema（U5「不准确推断转人工」在本机制中只剩这一种，消解动作 = 写 schema），按 P3 分阶段：本地放行、PR 拦、release 红；推定档与复核记录取消；写入 manifest 的 compat 不会自动到达 main——release-checker 的 manifest 拉取是惰性的、`parseManifestAssets` 只取 assets、`buildLatestReleaseInfo` 显式字段表构造，三处须显式接入（事实 X6；接口表；B-C6 / B-C7） | T1,T2,T3,B-C1,B-C2,B-C6,B-C7,B-C14,B-C17 | 来源原句 U5；规格 = 接口文档「配置」节三态退出码与「存储」节 entries 格式 |
| G5 | 协议未变但业务语义变化可识别 | 「能否进一步优化，比如某个消息发送，里面的内容的变更可能影响解析消息的地方，这种导致的不兼容。底层基础设施协议没有变，但是业务语义可能有变化，这种能否识别出来？」 | 机制：值域 / 形状 / 必需性 / 面存在性 / pi 版本五类语义变化全部进 schema 与判定器——status 枚举变化 = `enum` 逐值规则（事实 X12 归位：P.enum ⊄ C.enum → incompatible，反例 = P 有 C 无的值；消费侧扩值域 → compatible，B-C10）；同名字段改形状 = `type` 叶子包含；新面 / 删面 = `CONTRACTS` 键差集。边界（如实）：消费侧解释规则（outcome 兜底、去重键，事实 C8 / C9）与产出侧内部行为（合批规则）不改 schema，判定为 compatible——它们对新旧记录一视同仁，不是接回场景的契约变更；若产品要求某条解释规则冻结，须把它的表达移入 schema（如字段必填且由产出侧给出） | T3,T5,T16,B-C10,B-J2 | 来源原句 U6；样例输入输出 = 来源 03 文件 §四 第 1、2 行（值域收窄 / 改形状 → incompatible 附反例） |
| G6 | 把不能判断的变成可以判断的 | 「继续分析，能不能更进一步，把不能判断的变成可以判断的」 | 机制：人工介入从三处（圈登记表范围 / 写每面规则 / bump 解释器版本）收到一处（写 schema），之后全机器：哈希恒等免判、包含判定机器跑、产出侧越界由编译期 `satisfies` + 运行时产出点断言变成显式失败、消费侧接受集由 schema 驱动构造性成立；U15「版本号没变 ⇒ 一定兼容」做成构造性事实 = 规范化哈希相同 ⇒ 接受集相同；仍不能判的只剩越界关键词（undecidable 显式列出）与绕过产出点断言的写入（登记边界，靠 delivery-port 单一入口纪律） | T1,B-S2,B-S3,B-J7,B-J9 | 来源原句 U7；样例输入输出 = 来源 03 文件 §四 第 3 行（新增可选键 → compatible，无需复核） |
| G7 | 最复杂 case（bg-notify 一个 PR 改 10 处）逐条成为验收用例，可检 / 不可检边界明确 | 「列举一个最复杂最深入的case，告诉我，比如修改了什么东西，哪些是可以检查出来的，哪些是不能检查出来的」 | 机制：10 处改动各一对模拟改动集（before / after 迷你树：contracts/ + 产出侧文件 + 根 package.json），断言三态与反例。可检 = 1（enum 收窄）/ 2（result 改形状）/ 3（新增可选，compatible）/ 4（customType 改名 = 面移除）；按定义不是契约变更 = 5 / 6 / 10（消费侧解释规则 / 产出侧内部行为，schema 不变 → 哈希快速通道 compatible，T16）与 7 / 9（runtime 内部行为 / 引擎协议，不在契约面集合）；10 处全施加 → incompatible（T6）；不可检 = 绕过产出点断言的写入（T17 划清判定器与断言的分工）与 schema 外的解释规则 | T3,T4,T5,T6,T16,T17,B-C10 | 来源原句 U8；样例输入输出 = 来源 03 文件 §四 对照表 10 行与结论「该 PR 应判 T1 证明不兼容」（本设计落为 incompatible） |
| G8 | 本任务止于设计完成，不实现、不派生执行 | 「可以，先这么做。走 <tree-plant> 进行设计，只做到设计完成即可」 | 显式取舍：止于 tree-plant root 通过；acceptance 表定义完整、执行阶段才跑；不实现、不派生 | 不可机验：流程边界由 tree-plant 的 root / finish 门禁承载（文档在场 + 任务根范围核对），不是交付物行为 | 来源原句 U9 |

### 适用性表

| 问 | 答 | 证据 |
|---|---|---|
| ① 交付物有没有破坏性操作（删除、覆盖、提交调用方既有的对象）？ | 无 | 写面只有三类：release 阶段向 manifest 追加 `compat` 字段与顶层 `commit` 字段（生成文件，不覆盖调用方对象）、CI 判定报告（artifact）、仓内新增文件（契约 schema、`CONTRACTS` 索引、产出点断言模块——新增代码，不覆盖调用方对象；消费侧 `parseBgNotifyDetails` 改为 schema 驱动是替换实现，行为以 B-S3 等价测试约束）。升级时处置只读 manifest 并在两个既有路径间选择，不删除、不覆盖用户对象；现状退出点为既有行为（`apps/electron/main/gateway/update-handlers.ts:520`），非本设计新增 |
| ② 有没有并发或共享状态？ | 无 | 运行时无共享可变状态：判定输入（git 对象中的 schema 文件、根 package.json 的 pi 版本）只读；产出点断言在 pi 进程内同步执行、失败即 throw 不留状态；升级时分支选择只读 manifest 与当前版本号；单实例锁（事实 B7，`apps/electron/main/main.ts:216`）保证升级处置单写者。风险方向：manifest 网络拉取与读取的既有竞态不属本设计（事实 B5 的 latest 前移竞态已由 by-tag 直链处置） |
| ③ 有没有不可信输入或外部进程输出？ | 有 | 判定消费两类外部输入：PR 作者可写的 schema 文件与产出侧代码（保护范围：from 侧取 `git show <from-tag>:<path>` 的 git 对象 + P9 双锚校验；to 侧在 release 流程中必须是 `--to` tag 的干净检出，工作区改写被拒绝——开关与状态转移表 3「schema 文件在工作区被改写」行）；pi 进程内产出侧写出的负载（运行时由产出点断言 fail-fast 兜住，绕过断言的写入登记为边界）。风险方向：schema 被改写、产出侧越界、判定器越界关键词——各由一条保护行覆盖 |

三问结论：①无 ②无 ③有，按三问规则为 core 流程；宿主已按 full 流程派发四文档（deepReview 已配置），流程档位由宿主裁决。本表只提示风险方向：第 ③ 问的两类输入各由保护行覆盖（表 3）。

### 用户可见结果清单

| 可见结果 | 形态 | case/人工验收点 |
|---|---|---|
| 非兼容升级确认对话框：警告文案（进行中的后台任务将被中断，只能完全退出完成升级）+「退出并升级」按钮 +「稍后」按钮 | renderer 对话框（zh-CN / en-US 双语文案） | B-D1,B-D2,B-D7；人工验收点：真机分别点击侧栏「重启安装」与设置页「重启安装」两处入口（同构 Dialog，事实 X13），核对对话框标题、正文与两个按钮的文案，点「稍后」应用不退出 |
| 兼容升级确认对话框（标题与按钮与现状一致；正文新增「是否中断 pi」标注行；能力表为 false 的平台标注「暂不支持保活，重启会中断」） | renderer 对话框 | B-D3,B-D9；人工验收点：真机在 compat 判定为兼容的 release 上点击「重启安装」，核对无非兼容警告文案与「退出并升级」按钮、按钮仍为「稍后再说」与「立即重启安装」、正文有「是否中断 pi」标注行 |
| 升级确认弹框的「本次重启是否中断 pi 进程」标注（三态文案）：① 兼容支且本平台能力表为 true →「重启不中断 pi」；② 兼容支但能力表为 false →「兼容升级，但本平台暂不支持保活 pi，重启会中断」；③ 非兼容支 →「需完全退出」 | renderer 对话框正文标注行（侧栏与设置页两处同构，zh-CN / en-US 双语文案） | B-D8,B-D9,B-D10；人工验收点：能力表为 false 的平台真机点击「重启安装」，核对弹框正文显示第 ② 态文案；能力表为 true 的平台核对第 ① 态 |
| 判定脚本终端输出：三态结论；incompatible 列出反例值与路径（如 `enum-value-missing:status:done`）、undecidable 列出越界关键词、no-schema 列出 customType 与期望 schema 路径 | CLI stdout（JSON 与人读两种形态） | T3,B-J7,B-C14 |
| 判定器自测试输出（配对数 / 与穷举真值不一致数 / 反例经 typebox 复核数） | CLI stdout | B-J9 |
| 产出点断言失败：pi 进程日志出现错误码 `COMPAT_PRODUCER_SCHEMA_VIOLATION`，含值路径（如 `/status`），该通知不写入 session（显式失败，ADR-0122） | pi 进程日志（会话树内 logs） | B-S2；人工验收点：执行阶段构造越界负载跑 notifier 单路径，核对日志中的错误码与值路径 |
| manifest.json 新增 `compat` 字段（GitHub Release 资产）：每 from 一条 entry，含 `decision`、`faces[]`（各面 from / to 哈希）、`chain[]` 逐环三态与来源 | 生成文件 | B-C2,T15 |
| release 阶段判定报告（CI artifact）与 undecidable / no-schema 红灯 | CI 日志 / artifact | B-C1,B-C17 |
| PR 门禁：`judge --pr` 对无 schema 的 customType 报 `COMPAT_NO_SCHEMA`（逐行列出 customType 与期望路径），pr-cr-fix 终局 gate 与 ci.yml PR job 同红 | CLI stdout（pr-cr-fix 调用 `judge --pr`）；CI check 失败 | B-C14,B-C15,B-C16 |

### 方案对比

判定机制与执行层分两张表。判定机制表在本簇定稿；执行层表本簇只建表头与占位行（U16 要求执行层进设计，内容归下一簇）。

判定机制四个候选（A 选定、B 原选定现弃、C 弃、D 可选交叉验证）都满足「判定在发布流水线机器产出、升级时只读字段」（来源 03 文件 §3.1），差别在判定是否为计算证明、人工介入位置、保护范围能否被被判定的改动改写。

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| A 契约 schema 包含判定（选定） | 每个 customType 一份 typebox schema（`packages/extension-protocol/src/contracts/<customType>.ts`，`Type.Static` 推导 TS 类型供产出侧 `satisfies`），`CONTRACTS` 索引即登记；两树各导出规范化哈希表（对象键排序 + 数组保序 + sha1），某面哈希相同 ⇒ compatible（恒等式，免判）；不同 ⇒ 包含判定器 P ⊆ C（enum / const 逐值、type 叶子包含表、required(C) ⊆ required(P)、properties 递归、additionalProperties 与消费侧剥离对齐、anyOf 成员包含；越界关键词 ⇒ undecidable 显式列出）三态 + no-schema；产出点 `assertDetails` 运行时断言把「代码 ⊆ schema」变成运行时事实；消费侧 schema 驱动使「schema ⊆ 接受集」构造性成立 | from 侧 schema 取 `git show <from-tag>:packages/extension-protocol/src/contracts/**`（git 对象，不读工作区，实验命令改不到）；from-tag 解析经 P9 双锚（tag 解析 commit SHA + from 版本 Release 的 manifest 资产 sha256，事实 X3 否定 GitHub 侧保护）；to 侧 = release tag 的 git 对象，release 流程要求工作区与 `--to` tag 一致（B-C19）；pi 版本取两树根 `package.json` 的 git 对象。to 侧 schema 本身可被 PR 改写，但改写即改变契约声明、判定随之变化——没有「登记表」与「schema」两份可各改一处 | 人工介入一处（写 schema，每面几十行）后全机器；判定是证明（有限域逐值比对，incompatible 必附反例），无复核记录；覆盖：值域 / 形状 / 必需性 / 面存在性 / pi 版本五类语义变化。不覆盖（如实）：绕过产出点断言的写入（登记边界，delivery-port 单一入口纪律）、schema 外的消费侧解释规则（按定义不是契约变更，G5）、下行 RPC 命令 payload 与工具产出 `details`（盘点归下一簇，显式不做表）。选定 |
| B 登记表驱动七层检测（原选定，现弃） | `compat/contract-faces.json` 登记表（faces / roots / tradeoffs / writers）+ 七层检测（L0 全量 AST 字面量 / L0′ 校验形态 / L1 语料回放 / L1′ 渲染派生快照 / L2 字段对账 / L3 解释器门禁 / L4 性质测试登记 / L5 wire-field-locks）+ 规则引擎 → 五档 T0–T4（T2 / T3 推定档须复核记录定档）+ `$v` 版本化解释器与 bump 门禁 | from 侧输入按 `git show <tag>:<path>` 读取、P9 双锚同 A；登记表与语料是持续维护的数据文件，PR 作者可改写（删条目 / 收窄路径靠差集规则事后拦），且登记表与代码是两份事实 | 弃因 = U15「应该有一个非人工的，有一个可以直接采取逻辑的形式化证明的方式来判断」与 U17「我们的逻辑是基于版本的？不是基于真实逻辑的吗？」：五档中 T2 / T3 靠复核记录定档，不是计算判定；人工介入三处（圈范围：登记表 paths / roots；写规则：每面 rules / snapshot / writers；bump 版本：解释器 diff ⇒ `$v`）；L1 语料回放来源被追问（U13） |
| C oasdiff 规则集派（弃） | 把 details 契约手写成 OpenAPI 片段，用 oasdiff breaking 检查（自定义 severity 把响应枚举加值升为 error） | OpenAPI 文档与 schema 双重维护（两份事实）；oasdiff 为 Go 二进制（npm 同名包是占位包，论据 X15） | 弃因 = 调研 2.1 语义相反（论据 X14）：规则集派的破坏性定义是「跟随契约的客户端」，`response-property-enum-value-added` 定为 Info，而本仓消费侧是封闭世界 `===` 链，新值即拒收——系统性漏掉本仓最常见破坏形态，须逐条调 severity |
| D jsound SMT（可选交叉验证） | schema 导出 JSON Schema，Z3 判 `P ∧ ¬C` 是否 UNSAT；UNSAT ⇒ 兼容，SAT ⇒ 反例 | 同 A（schema 文件） | 语义与 A 一致且关键词覆盖更广（含 pattern），但是研究原型（GitHub 4 stars、PyPI 404，论据 X16）且需 Python + Z3 运行环境；本仓契约面全在 A 的可判定子集内，故不作判定依据，列为可选交叉验证（显式不做表） |

| 执行层候选 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| （下一簇填充）骨架已点名三个候选：E1 sidecar 持有进程、E2 main 直持、E3 fd 传递，可增减；每个候选须逐项回答子问题 S1–S9（pi 父进程 / stdin 不关闭 / stdout 缓冲续读 / 孤儿收割放过 / pi 二进制替换 / subagent control socket / 接回语义 / Windows 文件锁 / 正典退出不变）+ 保护范围来源 + 与 ADR-0190 / ADR-0122 的相容性 | — | — | — |

**层归属取舍（判定器落在哪一层）**：

| 落点 | 职责 | 理由 |
|---|---|---|
| `scripts/compat/`（选定） | 判定 CLI、规范化哈希、包含判定器、自测试、`--pr` 门禁、manifest 写入 | 只在 PR CI 与 release 阶段运行，不进 runtime bundle（不触发 tsup noExternal 与 ADR-0126 pi 词汇持有范围）；同类先例 = `scripts/check-pi-semantics.mjs`、`scripts/merge/`（AGENTS.md「发布与 CI 验证」段登记的判定脚本族）；零新依赖（`typescript` 编译器 API、`tsx`、`typebox` 均已在根 node_modules，事实 X1；`tsx` 对仓根是 phantom dep，用到须在仓根 package.json 声明，见接口文档「配置」节） |
| `packages/extension-protocol/src/contracts/`（契约 schema 落点，选定） | 契约 schema、`CONTRACTS` 索引、`assertDetails` 产出点断言 | 产出侧（subagent-core、extensions）与消费侧（shared、runtime）都已依赖 `@zhushanwen/extension-protocol`，customType 常量单源也在此包（事实 C3、X22）；该包在 runtime 侧内联编译、extension 侧 esbuild inline（事实 C1），两侧拿到同一份 schema。不放 `packages/shared/`：产出侧 subagent-core 不依赖 `@taiji/shared`，放那里要新增包依赖边并把 renderer 侧类型带进 pi 进程 |
| 新 workspace 包（如 `packages/compat-judge/`） | 同 `scripts/compat/`，外加包边界与构建产物 | 判定器没有运行时消费者，建包只增加 tsup / vitest 配置与发布面（changeset 判定），无收益 |

**选定方案的判定管线（一段话）**：release 阶段对支持范围内每个 from-tag 先过 `anchor-verify` 锚定校验（tag 解析 commit SHA + from 版本 Release 的 manifest 资产 sha256，不一致即拒绝、缺锚即跳过该 from），再对 from / to 两棵树各执行 `judge.mjs faces --tree <ref>`：`git show <ref>:packages/extension-protocol/src/contracts/**` 落仓内临时目录，经 tsx 加载 `CONTRACTS` 索引（from 侧索引不可加载 = exit 3），对每个面做规范化序列化（对象键按码点升序、数组保序）取 sha1，得到「面 → sha1」哈希表；pi 版本取两树根 `package.json` 的 `@earendil-works/pi-coding-agent` 版本，不等 ⇒ 不进判定器，整对判 incompatible（理由 `pi-version-changed`，T13）。随后 `judge --from <tag> --to <release-tag>`：① 哈希快速通道——某面两侧 sha1 相同 ⇒ 该面 compatible（恒等式，不跑判定器，`fastPath:true`）；② 面集合对账——from 有 to 无的面 ⇒ incompatible（`face-removed:<face>`，旧 pi 仍在写而新 runtime 不再消费）；to 有 from 无的面不参与（无旧产出者）；③ 不同哈希的面跑包含判定器 P ⊆ C（规则表见接口文档）：enum / const 逐值、type 叶子包含表、required(C) ⊆ required(P)、properties 递归、additionalProperties 与消费侧剥离对齐、anyOf 成员包含；任一面给出反例 ⇒ incompatible，`reasons[]` 带反例值与路径（如 `enum-value-missing:status:done`）；任一面遇越界关键词（pattern / format / 嵌套 if-then-else / not / Record / `$ref` 超过展开深度 / oneOf 成员不可区分）⇒ undecidable，exit 3，列出关键词，不静默放行；to 树出现无 schema 的 customType ⇒ no-schema，exit 1。**链式聚合**（P2 裁决，U11 / U14）：`entries[fromVersion].decision` = from 到 to 之间**每一相邻版本对**各自判定后聚合——任一环 incompatible ⇒ 整链 incompatible；全部 compatible ⇒ compatible；任一环非定档 ⇒ 该 from 非定档、release 红。每环三态 `{ fromVersion, toVersion, decision, reasons[], source, fastPath }`，最后一环 to−1→to 由本次现算（`source = computed`），其余环从该环 to 版本 Release 的 manifest `compat.entries` 抄录（`source = manifest:<tag>`，经 by-tag 直链，事实 B5，读前过 `anchor-verify`），任一环历史 manifest 缺失 / 损坏 / 缺 `entries` ⇒ 该 from 非定档、release 红（B-C11）。方案 A 下链式聚合是充分的：每版只有一份 schema，产出侧与消费侧同源于它（产出集 ⊆ schema、接受集 ⊇ schema），相邻对判的就是 schema 包含 S_i ⊆ S_{i+1}，而包含关系传递，链全兼容即 from 版产出集 ⊆ to 版接受集；保守性不变（中间某版改了又改回仍判不兼容）。**支持范围**：`--from-range N`（初值 = 近 12 个 release），超出范围的 from 不进 `entries`，升级时落 `COMPAT_FROM_ENTRY_MISSING` 走不兼容支。定档结果写入 manifest `compat.entries[]`，升级时 main 按当前运行版本取条目选分支，缺字段、缺条目、格式损坏一律走不兼容支。**no-schema 分阶段门禁**（P3 裁决，U12）：① 本地 commit / CI 非 PR job：`judge --pr` 不接入，放行（开发者手跑可见 no-schema 记录）；② PR 阶段（pr-cr-fix 终局 gate + ci.yml PR job，U18）：`judge --pr --base <ref>` 对 to 侧做面扫描——仓内 `customType: '<literal>'` / `appendEntry('<literal>'` 命名的每个 customType 必须是 `CONTRACTS` 的键，缺 ⇒ exit 1 + `COMPAT_NO_SCHEMA` 逐行列出 customType 与期望路径（B-C14）；对 PR 改动的 schema 文件顺带跑一次 from=base → to=HEAD 判定并打印三态（仅供参考，不拦 incompatible），undecidable ⇒ exit 3 红；③ release：manifest 写入前全 from 全链定档，任一 undecidable（exit 3）或 to 侧 no-schema（exit 1）⇒ release 红（B-C1 / B-C17）。检查本体是 `scripts/compat/` 内脚本（入 git 可 review），pr-cr-fix 只加一行调用（skill 实体在 workspace `.agents/skills/`，symlink 共享、不入 git——AGENTS.md 规则 14）。规则表、哈希算法、产出点断言与 `chain[]` 格式见接口文档「配置」「存储」节。

**对下游执行层的契约约束**（本设计只约束、不实现；执行层设计归下一簇）：

1. 判定语义边界：`decision = compatible` 只对「from 版本 bundle 内的 pi 二进制 + 其已加载的 builtin extensions」（事实 B3）成立；执行层接回的 pi 必须是 from 版本的进程，不得用其他版本的 pi 冒充；pi 版本变化已在判定中直接判 incompatible（T13），执行层不得接回不同 pi 版本的进程。
2. 资源可读性是执行层义务：旧 pi 进程已加载代码与惰性读取资源（事实 A5：theme / export-html 同目录惰性读）在重启期间必须可读——mac 靠 `.old` 整包换名保留（事实 B1），Windows 运行中 exe 被锁定（事实 A12）；能力表初值由执行层设计定（下一簇），值为 false 的平台兼容支接缝回落现状全量重启（B-D6），确认弹框按能力表值标注是否中断 pi（B-D9；标注「不中断」须能力表为 true 且执行层已绑定同时成立，B-D11）；且 `installUpdate` 返回前替换脚本已 detached spawn、等父 PID 退出才换装（事实 X5 / B2），兼容支只重启 runtime 与 renderer 时脚本不会换装，执行层须重定义脚本的等待对象，本设计不改脚本。
3. 执行层不得二次判定：不改写 manifest `compat`，不在升级时自行推断兼容性；接回失败（stdin 持有者丢失、接回协议握手失败）= 失败显式上报 + 走现状全量退出，不得静默。
4. 孤儿收割边界不变：接回期间 pi 的 ppid 变化由执行层处理，本设计不改收割判据（事实 A7：`--mode rpc` + `--no-extensions` + markers + ppid 为 1 合取）；执行层须保证接回窗口内不满足收割合取。
5. 无墙钟：判定等待、执行层等待接回都不设超时（ADR-0190），由人工或用户手动停止收终。

### 开关与状态转移

三张表按对象类别拆分：升级时分支选择、发布门禁、保护范围与契约纪律。通道取值：命令通道 = renderer → main 的升级 install 请求，或 pi 进程内 agent 活动触发的产出侧写入；自动路径 = CI / 门禁脚本自动执行。会话边界「跨会话」= 重启后仍成立。

表 1 升级时分支选择（对象：重启安装分支）

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| 重启安装分支 | 判定 decision=incompatible（包含判定给出反例，或面移除 / pi 版本变化） | 用户确认重启安装 | 命令通道 | 同会话 | 是 | B-D1（弹非兼容对话框，点「稍后」不退出）、B-D2（确认后走现状全量退出，兼容支 handler 零调用）、B-D10（弹框标注「需完全退出」） |
| 重启安装分支 | 判定 decision=compatible（哈希相同，或包含判定 P ⊆ C 成立） | 用户确认重启安装 | 命令通道 | 同会话 | 是 | B-D3（走兼容支 handler，无非兼容警告）、B-D8（能力表为 true 且执行层已绑定时标注「重启不中断 pi」）、B-D9（能力表为 false 时标注「暂不支持保活 pi，重启会中断」） |
| 重启安装分支 | 判定 decision=compatible 但兼容支 handler 未绑定执行层 | 用户确认重启安装 | 命令通道 | 同会话 | 是 | B-D6（显式回落现状全量重启并记 COMPAT_EXECUTION_LAYER_UNBOUND，不声称保留任务） |
| 兼容支能力表（按平台的布尔表） | 值被改写为 true 但该平台执行层未落地（兼容支 handler 仍为默认绑定） | 弹框渲染「是否中断 pi」标注 | 自动路径 | 跨会话 | 是 | B-D11（标注仍为「兼容升级，但本平台暂不支持保活 pi，重启会中断」，不显示「不中断」——keepsPiAlive = 能力表 ∧ 执行层已绑定，两条件缺一即按会中断显示） |
| 重启安装分支 | manifest 无 compat 字段（旧 release 产物） | 用户确认重启安装 | 命令通道 | 跨会话（升级后重启） | 是 | B-D4（按不兼容分支处置，弹非兼容对话框）；T15（manifest-validate 报 COMPAT_MANIFEST_MISSING） |
| 重启安装分支 | compat 有字段但无当前运行版本的条目（用户跳版本且超出支持范围，或该 from 版本缺锚被跳过） | 用户确认重启安装 | 命令通道 | 跨会话 | 是 | B-D5（按不兼容分支处置） |
| 重启安装分支 | compat 字段格式损坏（schemaVersion 不识别或类型错） | 用户确认重启安装 | 命令通道 | 跨会话 | 是 | T15（manifest-validate 拒收）、B-D4（读侧同按不兼容分支处置） |

表 2 发布门禁（对象：manifest compat 写入）

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| manifest compat 写入 | 任一环 undecidable（schema 含越界关键词），或 from 侧索引 / schema 不可加载 | release 阶段生成 manifest | 自动路径 | 跨会话 | 是 | B-C1（exit 3，CI 红，整份 manifest 不含 compat 字段，不留半份） |
| manifest compat 写入 | to 树（release tag）产出侧出现无 schema 的 customType（no-schema，含 PR 阶段放行后到 release 仍未补 schema） | release 阶段生成 manifest | 自动路径 | 跨会话 | 是 | B-C17（exit 1 报 COMPAT_NO_SCHEMA，compat 整份不写，release 步骤红） |
| manifest compat 写入 | 全部 from 全链定档（compatible 或 incompatible） | release 阶段生成 manifest | 自动路径 | 跨会话 | 是 | B-C2（每 from 写 entry：decision、faces[] 哈希、chain[] 逐环三态；incompatible 照常写入，发布不阻断——非兼容升级是合法产品结果） |
| manifest compat 写入 | 链上任一环的历史 manifest 缺失 / 损坏 / 缺 `entries`（支持范围内、锚定已过的 from） | release 阶段链式聚合 | 自动路径 | 跨会话 | 是 | B-C11（该 from 非定档，理由 `chain.link-missing` / `chain.link-unreadable` / `chain.link-entry-missing`，manifest 子命令 exit 1 报 COMPAT_UNRESOLVED，compat 整份不写） |
| manifest compat 写入 | 链上全环齐备且各环已定档 | release 阶段链式聚合 | 自动路径 | 跨会话 | 是 | B-C12（聚合 = 任一环不兼容即不兼容否则兼容，`chain[]` 逐环写入）、B-C13（中间一环 incompatible → 整链 incompatible） |

表 3 保护范围与契约纪律（对象：schema 文件、产出点、判定器）

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| 契约 schema 文件（from 侧输入） | 取自 from-tag 的 git 对象（`git show <from-tag>:<path>`），不读工作区；to 侧取 release tag 的 git 对象 | 判定 | 自动路径 | 跨会话 | 是 | B-C12（manifest 子命令对 git tag 现算末环，两侧均读 git 对象） |
| 契约 schema 文件（to 侧工作区） | release 流程中工作区的 contracts 与 `--to` tag 不一致（未提交或未打 tag 的改写） | `judge` / `manifest` 导出 to 侧 schema | 自动路径 | 跨会话 | 是 | B-C19（exit 3 报 COMPAT_SCHEMA_DRIFT，不读工作区、不产出档位；把 tag 移到 HEAD 使工作区与 tag 一致后放行） |
| 保护范围锚定（from 侧 commit SHA / 资产 sha256） | 被改写或与 Release 资产不一致 | 判定器读取 from 侧输入 | 自动路径 | 跨会话 | 是 | B-C8（锚定不一致 → `COMPAT_ANCHOR_MISMATCH`，拒绝读取 from 侧输入、manifest 不写 compat、release 步骤红）、B-C9（锚定一致 → 放行） |
| 契约面改动但无 schema 文件（no-schema） | to 侧 `customType: '<literal>'` / `appendEntry('<literal>'` 命名的 customType 不是 `CONTRACTS` 的键 | 本地 commit 与非 PR CI 放行（不接入）；PR 门禁（pr-cr-fix 终局 gate 与 ci.yml PR job）`judge --pr`；release `manifest` | 自动路径 | 跨会话 | 是 | B-C14（PR 门禁 exit 1 报 COMPAT_NO_SCHEMA 并逐行列出 customType 与期望路径）、B-C15（补 schema 与索引键后 exit 0；同 diff 的 incompatible 不拦）、B-C17（release 仍 no-schema → exit 1 红） |
| 产出点负载 | `assertDetails(schema, details)` 的 `Value.Check` 为 false（产出侧写出 schema 外的值） | pi 进程内写 custom 负载（delivery-port `deliver` 单一入口） | 命令通道 | 同会话 | 是 | B-S2（throw COMPAT_PRODUCER_SCHEMA_VIOLATION，错误含值路径，不写入 session；合法负载原样返回）；B-S4（编译期 `satisfies` 先于运行期拦住字面量越界） |
| 包含判定器 | schema 含越界关键词（pattern / format / 嵌套 if-then-else / not / Record / `$ref` 超过展开深度 / oneOf 成员不可区分 / 非值类型叶子） | 判定 | 自动路径 | 跨会话 | 是 | B-J6（oneOf 不可区分 → undecidable）、B-J7（逐关键词 → exit 3 + `undecidable-keyword:<关键词>:<路径>`，不输出 compatible）；PR 与 release 同红（B-C1） |
| 判定器源码 | 含 pi 事件名字面（词表应由 `packages/runtime/src/infra/pi/pi-protocol.ts:834` 的 `PI_EVENT_NAMES` 派生）或含墙钟分支决策 | 静态扫描 | 自动路径 | 跨会话 | 是 | B-C5（零 pi 事件名词表、零 setTimeout / setInterval / Date.now 分支决策） |

## 验收是什么

本次验收的重点：包含判定器每条规则正反各一（含 X12 归位的 status 枚举两向，B-C10 / T3）与越界关键词全部 undecidable（B-J6 / B-J7）；哈希快速通道与规范化稳定性（T1 / B-J8）；产出点断言 fail-fast 与消费侧 schema 驱动等价（B-S2 / B-S3）；判定器自测试与穷举真值一致（B-J9）；非兼容判定下拒绝走兼容支（B-D1 / B-D3）；manifest 缺 `compat` 的向后兼容处置（B-D4 / T15）；保护范围取自锚定校验后的 git 对象、工作区改写被拒（B-C8 / B-C9 / B-C19）；no-schema 的三阶段门禁（PR 拦 B-C14 / 解除 B-C15 / release 红 B-C17）；裁决回写的三组——链式聚合（B-C11 / B-C12 / B-C13）、PR 门禁进 CI（B-C16）、弹框三态标注与能力表误开保护（B-D8 / B-D9 / B-D10 / B-D11）。验收判据 = acceptance.md 的实机 case 全绿。

## 树形拆分

任务根：
- scripts/compat/
- packages/extension-protocol/src/
- packages/extension-protocol/package.json
- packages/shared/src/
- packages/subagent-core/src/execution/notify/
- extensions/shared/delivery-port/
- apps/electron/main/update/
- apps/electron/main/release-checker.ts
- apps/electron/main/gateway/update-handlers.ts
- apps/electron/main/test/
- apps/electron/preload/
- packages/renderer/src/components/sidebar/UpdateButton.vue
- packages/renderer/src/components/settings/UpdateCheckCard.vue
- packages/renderer/src/composables/features/settings/
- packages/renderer/src/i18n/locales/
- packages/ui/src/locale/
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
- packages/pi-rpc/src/（pi 词汇合法持有点：判定器只读不写；`PI_EVENT_NAMES` 来源是 packages/runtime/src/infra/pi/pi-protocol.ts，同属只读）
- docs/pi-semantics.json（既有 pi 语义登记，本设计不改其内容；pi 版本门禁仍由 scripts/check-pi-semantics.mjs 独立执行）
- pnpm-lock.yaml（不新增依赖版本；extension-protocol 声明 typebox 只改 importer 段，随同一 PR 提交）

| 枝名 | 目标 | 依赖 | case |
|---|---|---|---|
| contracts | 契约 schema 文件（`packages/extension-protocol/src/contracts/<customType>.ts`，首批 = 当前后台通知相关 customType：subagent-bg-notify / managed-session-notify / workflow-result，以及 canvas 自定义类型按盘点补齐）+ `CONTRACTS` 索引（唯一登记处，消费侧派发表与判定器面枚举同源）+ `assertDetails` 产出点断言（delivery-port `deliver` 单一入口包装 + notifier 产出侧 `satisfies`）+ 消费侧 schema 驱动改造（`parseBgNotifyDetails` → `Value.Clean` + `Value.Check`；`COMPLETE_NOTIFY_CUSTOM_TYPES` 从 `CONTRACTS` 派生；若保留手写 writer 则穷举等价测试）；extension-protocol 声明 typebox 依赖 | trunk | B-S1,B-S2,B-S3,B-S4 |
| judge | 规范化哈希（`canonical.mjs` 单一实现）+ 包含判定器规则表与越界关键词清单 + 自测试（变异矩阵 × 等价类枚举，与 typebox `Value.Check` 真值对拍）+ `faces` 面枚举 + `judge --pr` 面扫描 + pi 版本规则 + 链式聚合 + `manifest` 写入（含 `chain[]` / `faces[]`）+ 锚定校验调用；bg-notify 10 处改动模拟改动集 fixture | trunk, contracts | T1,T2,T3,T4,T5,T6,T13,T15,T16,T17,B-J1,B-J2,B-J3,B-J4,B-J5,B-J6,B-J7,B-J8,B-J9,B-J10,B-C1,B-C2,B-C10,B-C11,B-C12,B-C13,B-C19 |
| pipeline | CI 接入：release.yml 判定步骤（支持范围内多 from-tag、锚定校验、写 compat、undecidable / no-schema 红灯）；PR 门禁接线（`judge --pr`：pr-cr-fix 终局 gate 一行调用 + ci.yml PR job 同跑 + `fetch-depth: 0`）；compat 到达 main 的三处接入（release-checker 惰性条件 / manifest 解析 / `buildLatestReleaseInfo` 显式字段表）；判定器静态扫描；e2e-map / constraints 登记 | trunk, judge | B-C5,B-C6,B-C7,B-C8,B-C9,B-C14,B-C15,B-C16,B-C17 |
| dialog | 升级时消费：`LatestReleaseInfo.compat` 类型、main 分支选择与兼容支接缝、renderer 两处确认对话框（侧栏 `UpdateButton.vue` + 设置页 `UpdateCheckCard.vue`）分支文案（zh-CN / en-US，非兼容变体两处同改）、「是否中断 pi」三态标注（能力表 ∧ 执行层已绑定 ⇒ keepsPiAlive：shared 纯函数 + preload 只读通道，文案 key 两组同改） | trunk, judge | B-D1,B-D2,B-D3,B-D4,B-D5,B-D6,B-D7,B-D8,B-D9,B-D10,B-D11 |
| holder | 执行层（下一簇填充）：子问题 S1–S9 的落地枝；本簇只建枝行占位，不编造内容 | trunk, judge | 无（本簇只建枝行；S1–S9 各至少一条 case 由下一簇补） |
| docs | 文档同步：契约 schema 单一事实源与产出点断言进 docs/architecture 与 AGENTS.md 文档索引、constraints.json 登记产出点断言约束、docs/adr/decisions.md 登记契约 schema 决策；`$v` 恢复路径首次启用时另立 ADR（本簇不立） | trunk, contracts | 不可机验：文档同步由收尾盘点核对（dev-flow D4 第 5 步承接），不是交付物行为 |

## 非功能设计

| 项 | 类别 | 不做会怎样 | 预计多久出问题 |
|---|---|---|---|
| 判定是不可变输入（git 对象中的 schema 文件 + pi 版本号）的纯函数，同一输入两次判定字节相同 | 可靠性 | 同一 PR 两次判定不同，manifest 记录的 `faces[]` 哈希不可复核 | 首次复核即出现 |
| 失败显式：判定输入缺失（索引不可加载、schema 文件缺、pi 版本不可读）或越界（undecidable 关键词）一律非零退出且不产出档位，不补默认值不猜 | 可靠性 | 静默降级（来源 03 文件 §四 结构事实 3：字段丢、不崩不报错）在 release 门禁重现 | 首个带越界关键词的 schema |
| schema 规范化序列化稳定性（键序）：哈希快速通道依赖规范化算法不变——对象键按 Unicode 码点升序递归排序、数组保序、紧凑 `JSON.stringify`、sha1；算法写死在 `scripts/compat/canonical.mjs` 单一实现并带 `canonicalVersion: 1` 写入 manifest 顶层；算法一变，历史哈希全部不可比 | 可靠性 | 同一 schema 两次导出哈希不同 → 快速通道失效退化为全量判定（结论仍正确但 release 耗时上升）；或算法漂移使 manifest 记录的 `faces[].fromHash / toHash` 跨版本不可比，复核「为什么 v1→v4 不兼容」失去锚点 | 首次改动序列化实现或 typebox 升级改变 schema 对象形态时 |
| 产出点断言零静默：`assertDetails` 失败即 throw、不写入 session、不降级为无 details 发送（ADR-0122 ⑧ 失败显式上报） | 可靠性 | 越界值写入 session，被新 runtime 拒收或被旧 runtime 剥离，通知静默丢失 | 首个产出侧类型漂移 |
| 判定器可判定子集显式：越界关键词清单是接口的一部分，清单外关键词出现一律 undecidable，不是 compatible | 业务安全 | pattern 等被当作恒真放行，漏判不兼容 | 首个带 pattern / format 的契约 schema |
| manifest `compat` 字段的格式演进：带版本字段 `schemaVersion`（三态格式自本设计首次发布起即为版本 1，此前无 compat 字段落盘）与 `canonicalVersion`，读侧兼容读旧格式（缺 compat ⇒ 走不兼容分支）；不迁移旧 manifest（旧 release 产物不可变），重建代价 = 带 compat 的首个 release 之前的所有 from 版本在支持范围内只能缺锚跳过、不入 entries，升级时走不兼容分支，用户升级一次后即进入有 compat 的版本链；链式聚合的历史环随每次 release 自动累积，无需回填 | 可靠性 | 升级时读到旧格式 manifest 崩溃或误判兼容 | 首个带 compat 的 release 发布当天 |
| 升级时分支选择与 pi 进程零耦合：分支选择只读 manifest 与当前版本号，不探测进程、不设等待窗 | 可靠性 | 分支选择引入探测 / 等待逻辑，违反 ADR-0190 与 ADR-0122；执行层落地后两处判定分叉 | 执行层落地第一天 |

### 显式不做

| 项 | 理由 | 题目提及 | 重审触发 |
|---|---|---|---|
| N1 不做跨版本长期共存（旧 pi 接回后长期沿用旧 extension）、不做非兼容支新机制 | 题目原句「这样比较简单，不做过于复杂的兼容和风险。」——非兼容支完全走现状全量退出路径，零新机制 | 是（题目明确不做） | 执行层设计时若接回场景需要旧 extension 长期存活 |
| N2 本任务不实现、不派生执行，止于设计完成（root 通过） | 题目原句「只做到设计完成即可」 | 是（题目明确不做） | 用户裁决进入实施时 |
| N3 不做 subagent 调研 | 题目原句「不需要做 subagent 调研吧，你自己大概看看是不是就齐了？」——tree-plant 内置的 D1 / D2 派发不属调研 | 是（题目明确不做） | 随 N2 一并失效（进入实施时重审） |
| `$v` 恢复路径 | `$v` 版本化解释器已删除为判定前提（U17：判定基于真实逻辑而非版本号）；只在包含判定判 incompatible 且产品决定仍走兼容支时才启用——新读侧内嵌旧 schema 解析分支、记录带 `$v` 路由。它是非兼容发生后的处置手段，不是判定依据；本设计不实现，首次启用时登记 ADR | 否 | 第一次出现「判 incompatible 但产品决定仍走兼容支」的裁决 |
| jsound 交叉验证 | 语义与判定器一致（`P ∧ ¬C` UNSAT）且覆盖关键词更广，但为研究原型（论据 X16）；本仓契约面全在判定器可判定子集内，自测试已与 typebox 穷举真值对拍 | 否 | 判定器自测试（B-J9）出现与穷举真值不一致 |
| 判定器扩展到 pattern / format 的正则包含判定 | ECMA 正则含回溯引用时包含关系不可判定；本仓契约面无 pattern / format，出现即 undecidable 红灯 | 否 | 首个带 pattern / format 的契约 schema 出现（undecidable 红灯即信号） |
| 下行 RPC 命令 payload 的 schema 化 | 同一判定器换方向即可（P = 新 runtime 发出的命令，C = 旧 pi 接受的命令），但清单未盘点（调研未核实项）且执行层会改变 runtime 与 pi 的通道拓扑，归下一簇与 S1–S9 一并定；下行不兼容的既有防线 = `sendCommand` 检查 `success`（AGENTS.md 规则 5）显式失败 | 否 | 执行层设计定稿（下一簇） |
| 工具产出 `details` 的 schema 化（`AgentToolResult.details`，renderer `ToolRow` 直读，事实 D4） | 按工具名键控的契约面，盘点与键名规则待做；本簇只覆盖 customType 键控的面 | 否 | 首次出现旧 pi 工具结果被新 renderer 误读的 bug |
| 消费侧手写解析器的定理证明（LemmaScript 路线） | schema 驱动后接受集构造性等于 schema，无需证明；若选择保留手写 writer 则用穷举等价测试（契约集 ⊆ 手写接受集） | 否 | 选择保留手写 writer 且等价类规模超出可枚举范围 |
| 兼容支在 Windows 的可用性 | Windows 运行中 exe 被锁定（事实 A12）无法原地替换，属执行层问题；本设计判定与平台无关，分支选择按能力表常量（初值由执行层设计定，下一簇） | 否 | 执行层设计裁决 Windows 策略时 |

### 裁决记录

P1–P9 已全部落定，不再是待裁决。裁决原句逐字引自来源 01 文件 U10–U18：P1–P3 改变了草稿默认值；P8 / P9 用户明确按推荐；P5 / P6 / P7 原为术语追问（U13）按推荐落定，本次按 U15 / U16 / U17 的方向性裁决改写（改写只动「选项与取舍」「裁决」两列，U13 原句保留）。判定机制整体由候选 B 换为方案 A 的依据 = U15「应该有一个非人工的，有一个可以直接采取逻辑的形式化证明的方式来判断，是一种类似于数学lean形式化证明的东西，可以直接通过计算判断出兼容性。」与 U17（P6 行逐字引用）；执行层进设计范围的依据 = U16（P7 行逐字引用）。

| 编号 | 裁决点（通俗解释） | 选项与取舍 | 裁决 |
|---|---|---|---|
| P1 | 兼容升级前要不要保留「单击确认重启」弹框；弹框里要不要告诉用户这次重启会不会打断 pi | 保留确认：重启会中断用户正在进行的 UI 操作，让用户选时机；零点击「直接重启」：更贴近 U4 字面，但误触成本高。弹框标注：不标注 = 用户不知道点下去会不会打断后台任务；标注 = 多一行文案，能力表与执行层状态要能传到 renderer | 用户裁决：保留确认弹框，并在弹框里标注本次重启是否中断 pi（U10「P1：重启会中断UI操作是合理的，让用户选，还是点击左上角按钮弹框进行确认重启。弹框里最好能标注好，重启是否会中断pi底层运行。」）。三态文案见「用户可见结果清单」；标注「不中断」须能力表为 true 且执行层已绑定同时成立（B-D8 / B-D9 / B-D10 / B-D11）。执行层设计定稿后重审文案 |
| P2 | 用户跳版本升级（当前版本不是上一版）时，怎么判「当前版本的 pi 能不能配新版 runtime」 | 只判上一 tag：跳版本全部无条目；窗口内 from→to 一步直判：release 阶段要对每个 from 跑全套检测，耗时随范围线性增长（候选 B 时代的顾虑）。链式：release 阶段只现算最后一环，其余环读历史 manifest，耗时与范围无关；保守性 = 中间某版引入过破坏性改动又改回，也按不兼容（旧 pi 其实与末态兼容），用户接受。方案 A 下每环判定只读两棵树的 git 对象（成本与 git 读取同阶），链式全兼容蕴含 from→to 兼容（见「选定方案的判定管线」）；历史环改为 git 重算可去掉对历史 manifest 的依赖（B-C11 缺环形态随之消失），本簇按裁决保留读 manifest 的机制，是否改为 git 重算待用户裁决 | 用户裁决：链式聚合——相邻步全兼容才兼容（U11「P2：跳版本难道不能一个个全部判断吗？理论上也可以吧？只有全部兼容才可以吧，有一个不兼容就必须完整重启。」；U14「链式：相邻步全兼容才兼容」）。规则见「选定方案的判定管线」：每相邻版本对取三态、历史环读中间版本 Release 的 manifest `entries`、支持范围 `--from-range`（初值 = 近 12 个 release）；B-C11 / B-C12 / B-C13 |
| P3 | 契约面改动但没有 schema（no-schema，候选 B 时代称未知档）时，什么时候拦 | 任何阶段都红：本地提交就被卡住；不红：按不兼容支发布，靠事后补 schema，发布时可能带着没人判过的改动。分阶段：开发时放行、合并前拦、发布前必须全定档 | 用户裁决：分三阶段（U12「P3：未知档是否 CI 红，没看懂是什么意思。未知应该是进入人工判断吧，暂时未知是可以的，最终发布是一定要知道的。应该在最终 PR 合并前拦截，其他时候可以放行。同时最终 PR 的 pr-cr-fix 流程里应该要增加一档检查。」）——① 本地 commit / CI 非 PR job：放行（`judge --pr` 不接入）；② PR 阶段（pr-cr-fix 终局 gate + ci.yml PR job，U18「加到CI」）：`judge --pr`，customType 无 schema → 红，须补 schema 与索引键；③ release：全 from 全链定档，任一 undecidable 或 to 侧 no-schema → 红。检查本体 = `scripts/compat/` 内脚本，pr-cr-fix 只加一行调用，ci.yml PR job 同跑（GitHub 侧机器强制，绕过 pr-cr-fix 也拦）；B-C14 / B-C15 / B-C16 / B-C17 |
| P4 | 兼容检查有两个方向：「新消费侧读旧产出侧写的记录」与「旧消费侧读新产出侧写的记录」。候选 B 时代第二个方向用指纹对账（P4 问的是要不要真的把旧读侧代码跑一遍） | 方案 A 下只判一个方向：升级流程里 pi 永远是旧的、runtime 永远是新的（兼容升级 = 保活旧 pi 接新 runtime；非兼容升级 = 全部重启到新版本），「旧消费侧 × 新产出侧」不发生；反向只在回滚出现，而回滚就是完全重启。故不做反向判定，也不做旧读侧代码真实执行 | 按推荐落定：单向 from 产出侧 → to 消费侧。U13 原句为术语追问（「P4：双向指纹是什么意思，没看懂。」），未含显式裁决；候选 B 的双向指纹随候选 B 一并作废 |
| P5 | 判定器自测试的输入从哪来（原问：回放测试喂给新旧读侧的历史样本从哪来） | 候选 B 时代：手工脱敏采样真实 session 记录作语料——来源被追问，且它是对每次变更的判定层。方案 A：判定器不需要真实样本，自测试输入 = 按契约 schema 的叶子守卫机械划分等价类后的枚举代表值（每个字面量一类 + 「其他」一类；每个 typeof 守卫一类 + 缺失一类），由判定器自己生成变异矩阵，真值由 typebox `Value.Check` 穷举给出 | 按 U15 追问改写：语料降为判定器自测试的等价类枚举输入，不采集真实 session 数据。U13 原句为术语追问（「P5：语料来源是什么？？？」）；U15 追问「这一点可能还要派 mid 进行更深度的搜索和调研。」的结论见调研报告第 2.4 节（穷举 = 证明的充要条件）。case B-J9 |
| P6 | 版本号 `$v` 在判定里的位置（原问：第一个纳入版本化解释器的读侧解析函数选谁） | 候选 B 时代：读侧逻辑一改就 bump `details.$v`、门禁强制——版本号成了判定依据。方案 A：判定基于 schema 的真实包含关系，与任何版本号无关；`$v` 只在判 incompatible 后产品仍决定走兼容支时作为恢复路径启用 | 按 U17 改写（「P6：这里bump版本是要做什么？我们的逻辑是基于版本的？不是基于真实逻辑的吗？」）：删除为判定前提，保留为非兼容后恢复路径（显式不做表）。U13 原句为术语追问（「P6：首个登记的版本化解释器是什么意思？」），随候选 B 作废 |
| P7 | 各平台「兼容升级时 pi 能不能真的不被杀」这张表（能力表）的初始值填什么 | 候选 B 时代：全平台 false（执行层不在范围内，提前开兼容支只能回落）；mac 为 true（执行层未绑定时弹框会显示「不中断」而实际中断）。方案 A：执行层就在本设计范围内，初值 = 执行层在该平台九项子问题是否全部有解，由执行层设计给出 | 按 U16 改写（「P7：执行层当前也要做啊，这是啥意思？执行层不做我们做这个有什么意义？？？」）：由执行层设计（下一簇）定，不再预设全 false。U13 原句为术语追问（「P7：兼容支能力表初值是什么东西？？？」）。P1 裁决后该值直接决定弹框标注：改 true 的前置 = 同一 PR 绑定执行层，否则标注仍显示「会中断」（B-D11） |
| P8 | 判定器代码放哪 | `scripts/compat/`；新 workspace 包；shared 内 | 用户裁决：按推荐（U13「P8和P9按你推荐」）——`scripts/compat/`（理由见层归属表） |
| P9 | 保护范围锚定方式 | 双锚（tag 解析后的 commit SHA + from 版本 Release 的 manifest 资产 sha256）：tag 被改写（commit 不等）与资产内容损坏（sha256 不等）都可检出，代价 = manifest 顶层须写构建 commit、旧 manifest 缺锚的 from 版本跳过、资产被整体替换且与改写后 tag 一致的协同改写不可检出（靠发布纪律）；单锚（只校验 commit SHA）：资产被替换漏检；GitHub 服务端保护（Release immutable + rulesets）：硬保护但需仓库设置权限，与本仓治理靠本地 pre-commit 与 merge skill 的现状不符 | 用户裁决：按推荐（U13「P8和P9按你推荐」）——双锚（理由 = 论据 X3 被 D2 证据否定：lightweight tag 且 GitHub 侧零保护，单靠「tag 不可改写」只是纪律承诺）。P2 链式聚合读历史 manifest 走同一 by-tag 直链依赖（论据 F-P2） |
