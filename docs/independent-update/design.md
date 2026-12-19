# 设计文档：自动升级兼容性判定机制（独立升级）

> 状态：设计完成，进入实现阶段（U27 / P21）。第六簇同步三平台 CI 探针全绿证据（run 46599981808，head ebb18c6f1）：macos 19/19、 linux 19/19、 windows 15/15，skipped=0、 failed=0；能力表三平台设计层 true 已由 CI 探针实证（A37），执行层尚未绑定前 `keepsPiAlive=false` 的产品语义不变。第五簇（U26 修订：registry 源按网络环境选择）——在第四簇基础上落实一项新裁决（P20，见文末「裁决记录」）：pi 分发协议的 registry 双源选择复用 apps/electron/main/update/source-resolver.ts:1 的同构决策表（显式偏好 → 代理短路 → auto 无代理并行探测；可达判定 / disableFlagPersistence / 无缓存三条语义逐字继承），接口落接口文档「registry 源选择」小节，case B-PD10 / B-PD11。第四簇（U24–U25 修订：pi 分发与 taiji release 解耦）——在第三簇基础上落实三项新裁决（P17–P19，见文末「裁决记录」）：① pi 二进制分发改走 taiji 自发平台 npm 包（方案对比第 4 张「pi 分发」表，esbuild 模式，npmmirror 双直链 + registry 元数据 integrity 校验，P17）；② 下载幂等与时机（下载前先判断本地已有对应版本；pi 严格不进安装包，首启主动下载到 runtime-cache、失败落引导显式上报人工重试，P18；安装器预下载保留为可选构建开关，默认关闭）；③ pi 扩展留 bundle 不解耦（P19）。随之改写三处：S5（二进制替换惰性读）随分发解耦作废（P11 行保留档案）；T13 收窄为 pi 独立升级支（只下载新 pi + 重启 pi，taiji 本体不动；「pi 版本相同的 taiji 升级走渡口」规则不变）；能力表派生公式改锚新事实位 piOutsideBundle（三平台 true，已由 CI 探针实证，A37）+ 渡口物理可用（fd 继承 ∧ 升级脚本携带 fd 3；win32 / linux 不满足，能力位仍 false）。树形拆分新增 pi-dist 枝，holder 枝改依赖它。第三簇（U19–U22 修订）在第二簇基础上落实四项裁决：① linux 升级脚本 60s 等待上限删除（U21「linux 升级脚本有既有 60s 等待上限，改了。」，与 mac 同形，保护行见表 6 第 1 行，B-H29 / B-H30）；② A27 由推断升级为事实（linux 调研上游源码实证，本机无法复核须注明）+ 新增 A28–A30，S5 裁决按平台分述（P11 改写）、 linux 能力表理由改引实证（P14 维持 false）；③ 跨平台抽象取三端口形态（U21「做成抽象和实现的模式」+ U22 宿主授权；P15）：方案对比第三张表、 `platform-ports` 枝前置于 `holder`、能力表改由 FsSemantics 派生（P7 行同步）。第二簇内容不变：判定机制已按方案 A 定稿（第一簇）；执行层（U16）：方案对比表 2（E1–E4 逐项回答 S1–S9）、崩溃语义开关表（U20 逐字进引言，12 行逐进程枚举）、执行层保护行、 holder 枝与 B-H* case、能力表取值（P7 落定：mac true / win false / linux false）；簇 1 遗留两处同批落定：链式聚合历史环改 git 重算（P2）、下行 RPC 契约面盘点完成（显式不做表登记）。P1–P3、 P8、 P9 裁决不变；P5 / P6 按第一簇改写；P10（崩溃语义）/ P11（S5 二进制替换）/ P12（pi 关闭信号）/ P13（渡口收尾）为第二簇新增；P14（linux AppImage 挂载语义下的 S5）/ P15（跨平台抽象形态）/ P16（linux 升级脚本 60s 墙钟）为第三簇新增，见文末「裁决记录」。设计阶段已完成（U9）；U27 / P21 在探针全绿后授权进入实现阶段：acceptance 表继续作为验收唯一仲裁，case 随实现逐枝执行，本文的设计与事实基线保留。

## 背景与目标

taiji 由 Electron 主进程、 runtime 子进程、 pi 子进程三层组成。pi 由 runtime 以 stdio 三管道派生、非 detached（事实 A1），runtime 退出即带动 pi 退出。用户期望自动升级时只重启 runtime 与 renderer，pi 进程与在途任务不受影响；前提是能判定「新版本 runtime 与仍在运行的旧 pi（含其已加载的旧 extension）是否兼容」。升级时的应用内没有源码与 git 历史、无法 diff，所以判定必须在发布流水线机器产出并写入升级清单（manifest），升级时只读字段、分档处置。

术语首现（先给通俗解释，再给正式定义；后文保持术语、不再重复解释）：契约面（contract face，升级前后两侧必须保持一致的对象类别——本设计的契约面 = 每个 customType 一份的 custom 负载，即 pi 进程内 extension 写入 session 的 `details` / `data` 对象）、契约 schema（contract schema，用 typebox `Type.Object` 写的一份机器可读契约：声明该负载每个字段的类型、字面量值域、必需性；文件在 `packages/extension-protocol/src/contracts 目录下的单面文件`，是契约面的唯一事实源——没有单独的登记表）、接受集（acceptance set，一份 schema 允许通过的全部取值；产出侧接受集 P = 旧 pi 能写出的全部负载，消费侧接受集 C = 新 runtime 能正确解析的全部负载）、包含判定（subsumption judgment，判定 P ⊆ C 是否成立：成立则旧 pi 写出的每一条新 runtime 都认，不成立时给出一个具体的反例值）、规范化哈希（canonical hash，把 schema 按固定规则序列化（对象键排序、数组保序）后取 sha1；两棵代码树同一面的哈希相同 ⇒ schema 相同 ⇒ 接受集相同，不必再判）、 no-schema（契约面改动但没有对应的 schema 文件——「暂时未知」，补 schema 即消解）、产出点断言（producer assertion，产出侧写 custom 负载的唯一入口包一层 typebox `Value.Check`，不满足 schema 即 throw、不写入 session——把「代码只产出 schema 内的值」从证明义务变成运行时事实）、能力表（capability table，按平台的布尔表：该平台走兼容升级支时 pi 进程能否真的不被杀；值 = 执行层在该平台九项子问题是否全部有解，第三簇取值 mac true / win false / linux false 见裁决记录 P7；第三簇起不再手写，由文件系统语义按公式派生，P15；第四簇（分发解耦，P17）起派生公式改锚新事实位 piOutsideBundle——pi 运行文件位于数据目录 runtime-cache、升级零接触，分发解耦落地后三平台设计层均 true，已由三平台 CI 探针实证 true（run 46599981808，A37；能力表 true 不等于执行层已绑定））、保护范围（protection scope，判定所依据、被判定改动不得改写的输入集合）、执行层（execution layer，让 pi 脱离 runtime 存活并被新 runtime 接回的机制）、持有者进程（holder，执行层的核心：由 main 派生、不属 runtime 子树的长生命周期 Node 进程，替 runtime 持有每个 pi 的三条 stdio 管道并转发帧；本设计选定形态 = sidecar `pi-holder`）、生命线（lifeline，holder 据以判定「我的 main 还在吗」的唯一依据：main 持有 holder stdin 管道的写端，写端全部关闭 = 内核递送 EOF = main 不在了；渡口期间升级脚本临时共持该写端；不用心跳、不用墙钟）、渡口模式（ferry mode，holder 的显式状态：升级流程在 `app.quit()` 之前经 main 专属管道写入，此后 holder 不因 main 退出而收 pi，等待新 main 经 socket 接管；非升级流程写不到这条管道，物理隔离即认证）、水位（watermark，消费方持有的流位置：runtime 对每个 pi 实例回 `ack`（流量控制）与 `checkpoint`（安全续读点，必须是 pi 事件边界），holder 只记消费方给的位置，接回时从 checkpoint 重放）、下行面（downstream face，taiji → pi 方向的 RPC 命令 payload；本簇盘点完成：34 种命令 type 全部是 pi 自有契约，taiji 自有下行类型为零，见显式不做表）、端口（port，按变化原因划出的跨平台抽象边界：一份接口声明「能做什么」，每个平台一个实现说「在这台 OS 上怎么做」，一个工厂是唯一选择点；与 ADR-0200 的能力位不同——能力位解「同一意图不同值」，端口解「可用操作集合不同」）、三端口（本设计的三个端口：进程树操作 ProcessTreeOps——后代枚举 / 树杀 / 优雅信号可用性 / 安全杀判定；IPC 端点 IpcEndpoint——socket 路径或 pipe 名的构造 / 探活 / 文件残留 / 长度门禁；文件系统语义 FsSemantics——换装是否原子 rename、运行中二进制是否存活、惰性读是否解析到新内容、文件锁是否阻止替换、 fd 继承是否可用）、文件系统语义派生（FsSemantics 的平台事实经一条公式算出能力表：每个 false 都能追溯到一条具体的 OS 语义事实，翻 true 时改的是派生规则不是表；第四簇起公式收窄为单事实位 piOutsideBundle，见上）、平台包（`@zhushanwen/pi-binary-<platform>-<arch>`，taiji 自发的 pi 二进制 npm 分发包：包内容 = Bun 编译 pi 二进制 + theme + export-html 资源，npmmirror 自动同步提供国内外双直链，P17）、 runtime-cache（数据目录内 pi 运行文件的版本化缓存区 `<dataDir>/runtime-cache/pi-<版本>/`，多版本共存利于回滚，69MB/版本，与 workspace `.pi-binary-cache` 同策略）。

本设计范围 = 判定机制（契约 schema + 规范化哈希快速通道 + 包含判定器三态 + 产出点断言 + 消费侧 schema 驱动）+ manifest `compat` 字段 + 升级时分档处置 + 执行层（U16：执行层必须做；本簇给出方案对比、 holder 状态机、渡口序列、 S1–S9 落点、崩溃语义开关表与 case，实现归 holder 枝）。崩溃语义按 U20 收紧：只有升级一个场景不杀 pi，renderer / runtime / main 的崩溃与正常退出沿用现状「杀光」语义，逐进程开关见表 4。判定方向单一：from 树 = 旧 pi（产出侧 P），to 树 = 新 runtime（消费侧 C）；「旧消费侧 × 新产出侧」在升级流程中不发生（兼容升级 = pi 旧 / runtime 新，非兼容升级 = 全部重启），不再判定。

本文编号：目标 G1–G9；用户原句 U1–U27（来源 01 文件，逐字引用；U10–U14 为裁决 P1–P9 的原句，U15–U18 为判定机制重写的依据，U19 为 holder 不在 runtime 子树的裁决，U20 为崩溃语义裁决，U21 为 linux 调研替代探针 / 60s 墙钟删除 / 跨平台抽象三项裁决的原句，U22 为宿主操作授权，U24–U25 为 pi 分发解耦裁决 P17–P19 的原句，U26 为 registry 源选择裁决 P20 的原句，U27 为探针优先、绿后直接进开发裁决 P21 的原句——落点见文末「裁决记录」）；宿主已核实事实 A1–A36 / B1–B7 / C1–C15 / D3–D4 / D7 / D9 / E1–E4 / X1–X10 / X12–X13 / X14–X22 / X24 / F-P2（事实核查文档；X3 被 D2 证据否定，已转锚定处置；A11 由本簇探针升级为事实；A27 由第三簇调研升级为事实；A31–A35 为第四簇 pi 分发调研登记；A36 为第五簇 source-resolver 同构复用登记；A37 为第六簇三平台 CI 探针全绿登记）；三态 compatible / incompatible / undecidable + no-schema；子问题 S1–S9（执行层必须解决的九项：pi 父进程 / stdin 不关闭 / stdout 续读不丢 / 孤儿收割放过 / pi 二进制替换 / subagent control socket / 接回语义 / Windows 文件锁 / 正典退出不变）；题目「明确不做」N1–N3（来源 03 文件）。

| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |
|---|---|---|---|---|---|
| G1 | 上层 taiji 与底层 pi 解耦：升级只重启 runtime 与 renderer、 pi 保持运行——本设计交付判定机制、执行层设计（E1 holder，方案对比表 2 + 「执行层设计」节）与分档处置；实现归 holder 枝 | 「我期望是可以关闭 taiji runtime 和 renderer 进行升级，但是底层 pi 可以仍然保持运行，升级也就是一瞬间退出重启，不会影响 pi 的任务继续。」 | 机制：pi 的父进程改为 holder（不在 runtime 子树，U19 第二句「before-quit 不 stop pi 的 holder，且 holder 不在 runtime 子树里，这个在我们的场景下是OK的。」）；升级 = 杀 runtime 树 + renderer，holder 渡口模式保 pi；执行层九项子问题 S1–S9 在 mac 全部有解（能力表 darwin = true），win / linux 在分发解耦前无解（P7；linux 理由第三簇改引实证，P14），第四簇起能力表派生公式改锚 piOutsideBundle、三平台设计层 true 已由 CI 探针实证（run 46599981808，A37 / B-PD8，P17 / P21）。兼容支接缝默认仍绑定现状全量重启，执行阶段 holder 枝替换绑定；能力表第三簇起由 FsSemantics 派生（P15），三端口作为执行层前置枝先收散点（纯重构，行为不变）；代价 = 执行层落地前「pi 保持运行」不成立，兼容升级弹框按 P1 裁决如实标注（keepsPiAlive = 能力表 ∧ 执行层已绑定，两条件缺一即按会中断显示） | B-D3,B-D6,B-D9,B-H1,B-H3,B-H20,B-H21,B-P1,B-P2,B-P3,B-P4,B-P5,B-P6,B-P7,B-P8,B-P9,B-PD8,B-H29,B-H30 | 来源原句 U1；边界 = 来源 03 文件 §二「兼容升级时 pi 进程存活」处置方向；崩溃边界 = 来源原句 U20（G9）；三端口与 linux 墙钟 = 来源原句 U21（P15 / P16）；pi 分发解耦 = 来源原句 U24（P17，能力表公式改锚 piOutsideBundle 的依据） |
| G2 | 新老版本 extension 与 runtime 的隐式交互兼容性可机器判定，含单源外的裸字面量 | 「pi 进程里各种 extension 和上层 runtime 有各种隐式交互，会不会受到影响？新老版本 extension 会不会导致和 runtime 兼容性问题？」 | 机制：契约面 = 每个 customType 一份契约 schema，`CONTRACTS` 索引即登记（不再有登记表）；判定 = 两树 schema 规范化哈希表比对（相同 ⇒ compatible）→ 包含判定器 P ⊆ C；裸字面量问题（事实 C4）由「仓内每个 customType 字面量必须是 `CONTRACTS` 的键」的扫描消解（B-S1 / B-C14）；方向单一 from 产出侧 → to 消费侧（保活 pi → 新 runtime），反向在升级流程中不发生；下行面本簇盘点完成：runtime 对 pi 的 34 种 RPC 命令 pi 上游的 RPC 类型声明（rpc-types 上游文件，34 种 type）） 全部是 pi 自有契约（事实 A25），taiji 自有下行类型为零，由发布组合验证整体覆盖（C-proc-08 四包版本门禁 + pi-semantics verifiedWith + manifest `piVersion` 锚定；T13 随分发解耦收窄，P17），不建 schema（显式不做表） | T1,T3,T4,T5,B-J1 | 来源原句 U3；样例输入输出 = 来源 03 文件 §四 第 4 行（customType 改名 = 面移除，由 `CONTRACTS` 键差集抓到） |
| G3 | 升级 UX 二分：兼容升级直接重启，非兼容升级弹框告知只能完全退出 | 「如果是兼容性的升级，那么直接重启，顺带不影响 pi 进程即可。如果是非兼容性的升级，需要弹框告知用户只能完全退出进行完整升级。」 | 机制：升级时读 manifest `compat` 按 decision 选分支；简化实现：兼容支保留现有单击确认对话框（P1 裁决，U10），对话框正文新增「本次重启是否中断 pi」标注行，三态文案——兼容支且本平台能力表为 true →「重启不中断 pi」、兼容支但能力表为 false（分发解耦落地前 win32 / linux 如此：win32 S8 / linux S5，P7 档案；第四簇起三平台设计层 true 已由 CI 探针实证（run 46599981808，A37，P17 / P21 / B-PD8），false 分支保留作能力表派生的兑底）→「兼容升级，但本平台暂不支持保活 pi，重启会中断」、非兼容支 →「需完全退出」；代价 = 执行层落地前兼容升级与现状同形（重启会中断 pi，弹框如实标注）；非兼容支对话框换警告文案与「退出并升级」按钮 | B-D1,B-D2,B-D3,B-D6,B-D8,B-D9,B-D10,B-D11 | 来源原句 U4；裁决原句 U10（来源 01 文件）；对照物 = 现有确认对话框（接口文档「挂点」节 renderer 行） |
| G4 | manifest 字段由机器推断填值：准确推断（有影响 / 无影响）与不准确推断（可能有影响 / 可能无影响）分流，后者转人工或 agent 介入，判定方式明确可证明 | 「字段按什么口径填值，这里需要更进一步的推断方式，可以通过机器方式推断我们的变更对字段的影响，进一步推断是否需要升级。机器方式可以给出：准确推断（有影响、无影响），和不准确推断（可能有影响、可能无影响），此时再人工或者 agent 介入。最好有一些非常明确可证明的方式。」 | 机制：机器判定 = 哈希恒等或包含判定，输出三态 + no-schema：compatible / incompatible 都是计算结论（incompatible 附具体反例值，是证明不是推定）；undecidable 显式列出越界关键词（不猜、不放行）；no-schema = 契约面未写 schema（U5「不准确推断转人工」在本机制中只剩这一种，消解动作 = 写 schema），按 P3 分阶段：本地放行、 PR 拦、 release 红；推定档与复核记录取消；写入 manifest 的 compat 不会自动到达 main——release-checker 的 manifest 拉取是惰性的、 `parseManifestAssets` 只取 assets、 `buildLatestReleaseInfo` 显式字段表构造，三处须显式接入（事实 X6；接口表；B-C6 / B-C7） | T1,T2,T3,B-C1,B-C2,B-C6,B-C7,B-C14,B-C17 | 来源原句 U5；规格 = 接口文档「配置」节三态退出码与「存储」节 entries 格式 |
| G5 | 协议未变但业务语义变化可识别 | 「能否进一步优化，比如某个消息发送，里面的内容的变更可能影响解析消息的地方，这种导致的不兼容。底层基础设施协议没有变，但是业务语义可能有变化，这种能否识别出来？」 | 机制：值域 / 形状 / 必需性 / 面存在性 / pi 版本五类语义变化全部进 schema 与判定器——status 枚举变化 = `enum` 逐值规则（事实 X12 归位：P.enum ⊄ C.enum → incompatible，反例 = P 有 C 无的值；消费侧扩值域 → compatible，B-C10）；同名字段改形状 = `type` 叶子包含；新面 / 删面 = `CONTRACTS` 键差集。边界（如实）：消费侧解释规则（outcome 兜底、去重键，事实 C8 / C9）与产出侧内部行为（合批规则）不改 schema，判定为 compatible——它们对新旧记录一视同仁，不是接回场景的契约变更；若产品要求某条解释规则冻结，须把它的表达移入 schema（如字段必填且由产出侧给出） | T3,T5,T16,B-C10,B-J2 | 来源原句 U6；样例输入输出 = 来源 03 文件 §四 第 1、 2 行（值域收窄 / 改形状 → incompatible 附反例） |
| G6 | 把不能判断的变成可以判断的 | 「继续分析，能不能更进一步，把不能判断的变成可以判断的」 | 机制：人工介入从三处（圈登记表范围 / 写每面规则 / bump 解释器版本）收到一处（写 schema），之后全机器：哈希恒等免判、包含判定机器跑、产出侧越界由编译期 `satisfies` + 运行时产出点断言变成显式失败、消费侧接受集由 schema 驱动构造性成立；U15「版本号没变 ⇒ 一定兼容」做成构造性事实 = 规范化哈希相同 ⇒ 接受集相同；仍不能判的只剩越界关键词（undecidable 显式列出）与绕过产出点断言的写入（登记边界，靠 delivery-port 单一入口纪律） | T1,B-S2,B-S3,B-J7,B-J9 | 来源原句 U7；样例输入输出 = 来源 03 文件 §四 第 3 行（新增可选键 → compatible，无需复核） |
| G7 | 最复杂 case（bg-notify 一个 PR 改 10 处）逐条成为验收用例，可检 / 不可检边界明确 | 「列举一个最复杂最深入的case，告诉我，比如修改了什么东西，哪些是可以检查出来的，哪些是不能检查出来的」 | 机制：10 处改动各一对模拟改动集（before / after 迷你树：contracts/ + 产出侧文件 + 根 package.json），断言三态与反例。可检 = 1（enum 收窄）/ 2（result 改形状）/ 3（新增可选，compatible）/ 4（customType 改名 = 面移除）；按定义不是契约变更 = 5 / 6 / 10（消费侧解释规则 / 产出侧内部行为，schema 不变 → 哈希快速通道 compatible，T16）与 7 / 9（runtime 内部行为 / 引擎协议，不在契约面集合）；10 处全施加 → incompatible（T6）；不可检 = 绕过产出点断言的写入（T17 划清判定器与断言的分工）与 schema 外的解释规则 | T3,T4,T5,T6,T16,T17,B-C10 | 来源原句 U8；样例输入输出 = 来源 03 文件 §四 对照表 10 行与结论「该 PR 应判 T1 证明不兼容」（本设计落为 incompatible） |
| G8 | 设计阶段已完成，按 U27 / P21 进入实现阶段 | 「可以，先这么做。走 <tree-plant> 进行设计，只做到设计完成即可」 | U9 划定设计阶段边界；U27 / P21 在设计完成且探针全绿后解除该边界，转入实现。四文档与 root 基线保留，实现按树形拆分逐枝交付 | 不可机验：阶段边界由来源原句 U9 / U27 与 tree-plant root / finish 门禁承载，不是交付物行为 | 来源原句 U9；后续授权 = 来源原句 U27（P21） |
| G9 | 崩溃语义：只有升级一个场景不杀 pi；renderer 崩溃不波及 runtime 与 pi；main 崩溃或退出杀光，不留用户不知道的孤儿进程 | 「但是有一个点，就是如果是因为一些意外导致的崩溃或者退出，比如renderer崩溃应该不影响runtime和pi，但是main崩溃了，或者退出了，应该也是要杀光吧？否则会出现用户不知道的孤儿进程。也就是说，只有升级这一个场景是特殊的不杀，其他都是和原来一样，这个能做到吗？」 | 机制：holder 的生死只由事实信号决定——main 持 holder stdin 写端（正常退出 = main 显式 end；崩溃 = 内核关闭写端）→ EOF → holder 收 pi；升级 = main 在 quit 前经专属管道置渡口模式，并把 holder stdin 写端 fd 传给升级脚本（脚本存活期间 holder 不收 EOF）；runtime 补 IPC disconnect → shutdown（现状 main 崩溃时 runtime 孤儿到下次启动收割，事实 A18 / A17）；全链路无心跳、无墙钟判死（ADR-0190）。逐进程开关见表 4（12 行） | B-H10,B-H11,B-H12,B-H13,B-H14,B-H15,B-H16,B-H17,B-H18,B-H19,B-H20,B-H21 | 来源原句 U20；逐进程枚举 = 开关与状态转移表 4；探针实证 = 事实 A21（lifeline 四场景） |

### 适用性表

| 问 | 答 | 证据 |
|---|---|---|
| ① 交付物有没有破坏性操作（删除、覆盖、提交调用方既有的对象）？ | 无 | 写面只有四类：release 阶段向 manifest 追加 `compat` 字段与顶层 `commit` 字段（生成文件，不覆盖调用方对象）、 CI 判定报告（artifact）、仓内新增文件（契约 schema、 `CONTRACTS` 索引、产出点断言模块、 holder 进程与协议模块——新增代码，不覆盖调用方对象；消费侧 `parseBgNotifyDetails` 改为 schema 驱动是替换实现，行为以 B-S3 等价测试约束）、运行时状态文件（`<dataDir>/run/pi-holder.json` 与 `pi-holder.sock`〔holder 唯一写者〕、`<dataDir>/update/pi-holder-ferry-ack`〔新 main 唯一写者〕——均在本应用数据目录内，tmp + rename 写）。进程终止（holder 对 pi 的 SIGTERM / SIGKILL 与后代清扫、下次启动对残留 holder 的 SIGKILL）对象是本应用自己派生的子进程树，与现状 `stopRuntimeProcess` / `reclaimOwnStaleRuntime` 同类，不是调用方既有对象。升级时处置只读 manifest 并在两个既有路径间选择；现状退出点为既有行为（见 apps/electron/main/gateway/update-handlers.ts:680:1），非本设计新增 |
| ② 有没有并发或共享状态？ | 有 | 判定机制无共享可变状态（输入只读、产出点断言同步执行不留状态、单实例锁事实 B7 保证升级处置单写者）。执行层有跨进程共享状态：holder 内的 pi 实例表、每实例 stdout 缓冲与 ack / checkpoint 水位、 holder 状态机（normal / ferry / shutting-down）——单写者 = holder 进程本身，main 与 runtime 只经两条通道读写（main 专属 stdin 管道写控制帧；socket 写协议帧），所有转移由事件驱动（stdin end / socket close / pi exit），无定时器；同一 pi 实例同时只允许一个消费者（runtime 视 socket 关闭为致命，B-H23）。风险方向：manifest 网络拉取与读取的既有竞态不属本设计（事实 B5 的 latest 前移竞态已由 by-tag 直链处置） |
| ③ 有没有不可信输入或外部进程输出？ | 有 | 判定消费两类外部输入：PR 作者可写的 schema 文件与产出侧代码（保护范围：from 侧取 `git show <from-tag>:<path>` 的 git 对象 + P9 双锚校验；to 侧在 release 流程中必须是 `--to` tag 的干净检出，工作区改写被拒绝——开关与状态转移表 3「schema 文件在工作区被改写」行）；pi 进程内产出侧写出的负载（运行时由产出点断言 fail-fast 兜住，绕过断言的写入登记为边界）。执行层新增三类：holder socket 的连接来源（同用户信任边界内，ADR-0122 ⑩；main 专属操作走物理隔离的 stdin 管道，socket 上的 `attach` 须携带与渡口记录一致的 bundle 身份）、 pid 文件内容（可能是被委托进程改写过的——新 main 只把它当连接提示，一切处置以 live 握手或 `ps` 身份门为准，表 5）、 pi stdout 字节流（holder 不解析，按 LF 分帧透传；解析仍在 runtime 的 pi 词汇合法持有点）。风险方向：schema 被改写、产出侧越界、判定器越界关键词、渡口标记 / pid 文件被改写、异常渡口、缓冲溢出——各由一条保护行覆盖（表 3 / 表 5） |

三问结论：①无 ②有 ③有——按三问规则升 full 流程；宿主已按 full 流程派发四文档（deepReview 已配置），档位不变。本表只提示风险方向：第 ③ 问的各类输入各由保护行覆盖（表 3 / 表 5），第 ② 问的共享状态由 holder 单写者 + 事件驱动状态机收敛（「执行层设计」节）。

### 用户可见结果清单

| 可见结果 | 形态 | case/人工验收点 |
|---|---|---|
| 非兼容升级确认对话框：警告文案（进行中的后台任务将被中断，只能完全退出完成升级）+「退出并升级」按钮 +「稍后」按钮 | renderer 对话框（zh-CN / en-US 双语文案） | B-D1,B-D2,B-D7；人工验收点：真机分别点击侧栏「重启安装」与设置页「重启安装」两处入口（同构 Dialog，事实 X13），核对对话框标题、正文与两个按钮的文案，点「稍后」应用不退出 |
| 兼容升级确认对话框（标题与按钮与现状一致；正文新增「是否中断 pi」标注行；能力表为 false 的平台标注「暂不支持保活，重启会中断」） | renderer 对话框 | B-D3,B-D9；人工验收点：真机在 compat 判定为兼容的 release 上点击「重启安装」，核对无非兼容警告文案与「退出并升级」按钮、按钮仍为「稍后再说」与「立即重启安装」、正文有「是否中断 pi」标注行 |
| 升级确认弹框的「本次重启是否中断 pi 进程」标注（三态文案）：① 兼容支且本平台能力表为 true →「重启不中断 pi」；② 兼容支但能力表为 false →「兼容升级，但本平台暂不支持保活 pi，重启会中断」；③ 非兼容支 →「需完全退出」 | renderer 对话框正文标注行（侧栏与设置页两处同构，zh-CN / en-US 双语文案） | B-D8,B-D9,B-D10；人工验收点：能力表为 false 的平台真机点击「重启安装」，核对弹框正文显示第 ② 态文案；能力表为 true 的平台核对第 ① 态 |
| 判定脚本终端输出：三态结论；incompatible 列出反例值与路径（如 `enum-value-missing:status:done`）、 undecidable 列出越界关键词、 no-schema 列出 customType 与期望 schema 路径 | CLI stdout（JSON 与人读两种形态） | T3,B-J7,B-C14 |
| 判定器自测试输出（配对数 / 与穷举真值不一致数 / 反例经 typebox 复核数） | CLI stdout | B-J9 |
| 产出点断言失败：pi 进程日志出现错误码 `COMPAT_PRODUCER_SCHEMA_VIOLATION`，含值路径（如 `/status`），该通知不写入 session（显式失败，ADR-0122） | pi 进程日志（会话树内 logs） | B-S2；人工验收点：执行阶段构造越界负载跑 notifier 单路径，核对日志中的错误码与值路径 |
| manifest.json 新增 `compat` 字段（GitHub Release 资产）：每 from 一条 entry，含 `decision`、 `faces[]`（各面 from / to 哈希）、 `chain[]` 逐环三态与来源 | 生成文件 | B-C2,T15 |
| release 阶段判定报告（CI artifact）与 undecidable / no-schema 红灯 | CI 日志 / artifact | B-C1,B-C17 |
| PR 门禁：`judge --pr` 对无 schema 的 customType 报 `COMPAT_NO_SCHEMA`（逐行列出 customType 与期望路径），pr-cr-fix 终局 gate 与 ci.yml PR job 同红 | CLI stdout（pr-cr-fix 调用 `judge --pr`）；CI check 失败 | B-C14,B-C15,B-C16 |
| 兼容升级重启后会话保留：升级重启后 pi 进程 pid 不变（`ps` 可核），对话流从水位续接，进行中的任务继续；runtime / renderer 为新进程 | 进程拓扑（`ps -o pid,ppid,command`）+ 对话流续接 | B-H1,B-H3,B-H19,B-H20,B-H21；人工验收点：mac 真机兼容升级后点「重启安装」，重启完成核对会话列表与进行中的后台任务状态未丢失 |
| 异常渡口处置提示：升级重启后 holder 的 bundle 身份与渡口记录不一致（回滚 / 用户在渡口窗口手动启动了旧版 / pid 文件被改写）→ 杀光重启，用户看到通知「升级后无法保留会话，已重新启动 pi」 | renderer 通知（zh-CN / en-US 双语文案，经既有 error 通知通道，不用顶部 banner—— AGENTS.md 规则 3）+ main 日志错误码 `COMPAT_FERRY_REJECTED:<reason>` | B-H24；人工验收点：执行阶段构造 bundle 身份不一致的渡口 fixture 后启动，核对通知文案与日志错误码 |
| holder 日志：`<dataDir>/logs/pi-holder-stderr.log`（固定名，spawn 期 stdio 第三项直写 holder 自持文件，每次 `start()` 轮转——fresh 启动与 pi-only restart 皆然，上一代改名 `.1` 单代覆盖；pi stderr 与 holder 自身错误经此落盘，无轮转——Node 无 dup2）与 `<dataDir>/run/pi-holder.json`（holder 写：pid / socket 路径 / 状态 / bundle 身份 / 实例表） | 日志文件 + 运行态文件 | B-H1,B-H18；人工验收点：真机运行后核对两个文件存在、权限 0600、内容与 `ps` 一致 |
| 升级脚本渡口收尾：mac 升级脚本在 `open 3<&-` 之后轮读 ack 标志文件（`pi-holder-ferry-ack`，无墙钟上限），新 main 接管后写 ack 才退出；失败路径（fail）直接退出 → holder 收 pi（不留孤儿） | updater 日志（`<dataDir>/update/updater.log` 既有文件）行 `[stage] S5b ferry-ack wait` / `ferry-ack received` | B-H21,B-H28；人工验收点：真机升级后看 updater 日志两行在场 |
| linux 升级脚本等待语义与 mac 统一：父进程存活期间持续等待（不再有 60s 上限），不出现 `app still running` 失败结果；父进程退出后照常换装 | updater 日志与 ` update-result.json`（U21「linux 升级脚本有既有 60s 等待上限，改了。」） | B-H29,B-H30；人工验收点：linux 真机在 app 退出慢于 60s 的场景（如 pi 挂起致 before-quit 链等待）点「重启安装」，核对不再写 failed、退出后升级完成 |

### 方案对比

判定机制与执行层分两张表；第三簇加第三张「跨平台抽象形态」，第四簇加第四张「pi 分发」。判定机制表第一簇定稿；执行层表第二簇定稿（U16）：四个候选逐行回答「保护范围来源」与 S1–S9，S1–S9 逐候选矩阵见下表；跨平台抽象表第三簇定稿（U21 第四句），在层归属表之后；pi 分发表第四簇定稿（U24 / U25），在跨平台抽象表之后。

判定机制四个候选（A 选定、 B 原选定现弃、 C 弃、 D 可选交叉验证）都满足「判定在发布流水线机器产出、升级时只读字段」（来源 03 文件 §3.1），差别在判定是否为计算证明、人工介入位置、保护范围能否被被判定的改动改写。

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| A 契约 schema 包含判定（选定） | 每个 customType 一份 typebox schema（见 packages/extension-protocol/src/contracts 目录下的单面文件:1，`Type.Static` 推导 TS 类型供产出侧 `satisfies`），`CONTRACTS` 索引即登记；两树各导出规范化哈希表（对象键排序 + 数组保序 + sha1），某面哈希相同 ⇒ compatible（恒等式，免判）；不同 ⇒ 包含判定器 P ⊆ C（enum / const 逐值、 type 叶子包含表、 required(C) ⊆ required(P)、 properties 递归、 additionalProperties 与消费侧剥离对齐、 anyOf 成员包含；越界关键词 ⇒ undecidable 显式列出）三态 + no-schema；产出点 `assertDetails` 运行时断言把「代码 ⊆ schema」变成运行时事实；消费侧 schema 驱动使「schema ⊆ 接受集」构造性成立 | from 侧 schema 取 `git show <from-tag>:packages/extension-protocol/src/contracts/**`（git 对象，不读工作区，实验命令改不到）；from-tag 解析经 P9 双锚（tag 解析 commit SHA + from 版本 Release 的 manifest 资产 sha256，事实 X3 否定 GitHub 侧保护）；to 侧 = release tag 的 git 对象，release 流程要求工作区与 `--to` tag 一致（B-C19）；pi 版本取两树根  package.json  的 git 对象。to 侧 schema 本身可被 PR 改写，但改写即改变契约声明、判定随之变化——没有「登记表」与「schema」两份可各改一处 | 人工介入一处（写 schema，每面几十行）后全机器；判定是证明（有限域逐值比对，incompatible 必附反例），无复核记录；覆盖：值域 / 形状 / 必需性 / 面存在性 / pi 版本五类语义变化。不覆盖（如实）：绕过产出点断言的写入（登记边界，delivery-port 单一入口纪律）、 schema 外的消费侧解释规则（按定义不是契约变更，G5）、下行 RPC 命令 payload（本簇盘点：34 种 type 全为 pi 自有，由 pi 版本规则覆盖，显式不做表）与工具产出 `details`（显式不做表）。选定 |
| B 登记表驱动七层检测（原选定，现弃） | ` compat/contract-faces.json` 登记表（faces / roots / tradeoffs / writers）+ 七层检测（L0 全量 AST 字面量 / L0′ 校验形态 / L1 语料回放 / L1′ 渲染派生快照 / L2 字段对账 / L3 解释器门禁 / L4 性质测试登记 / L5 wire-field-locks）+ 规则引擎 → 五档 T0–T4（T2 / T3 推定档须复核记录定档）+ `$v` 版本化解释器与 bump 门禁 | from 侧输入按 `git show <tag>:<path>` 读取、 P9 双锚同 A；登记表与语料是持续维护的数据文件，PR 作者可改写（删条目 / 收窄路径靠差集规则事后拦），且登记表与代码是两份事实 | 弃因 = U15「应该有一个非人工的，有一个可以直接采取逻辑的形式化证明的方式来判断」与 U17「我们的逻辑是基于版本的？不是基于真实逻辑的吗？」：五档中 T2 / T3 靠复核记录定档，不是计算判定；人工介入三处（圈范围：登记表 paths / roots；写规则：每面 rules / snapshot / writers；bump 版本：解释器 diff ⇒ `$v`）；L1 语料回放来源被追问（U13） |
| C oasdiff 规则集派（弃） | 把 details 契约手写成 OpenAPI 片段，用 oasdiff breaking 检查（自定义 severity 把响应枚举加值升为 error） | OpenAPI 文档与 schema 双重维护（两份事实）；oasdiff 为 Go 二进制（npm 同名包是占位包，论据 X15） | 弃因 = 调研 2.1 语义相反（论据 X14）：规则集派的破坏性定义是「跟随契约的客户端」，`response-property-enum-value-added` 定为 Info，而本仓消费侧是封闭世界 `===` 链，新值即拒收——系统性漏掉本仓最常见破坏形态，须逐条调 severity |
| D jsound SMT（可选交叉验证） | schema 导出 JSON Schema，Z3 判 `P ∧ ¬C` 是否 UNSAT；UNSAT ⇒ 兼容，SAT ⇒ 反例 | 同 A（schema 文件） | 语义与 A 一致且关键词覆盖更广（含 pattern），但是研究原型（GitHub 4 stars、 PyPI 404，论据 X16）且需 Python + Z3 运行环境；本仓契约面全在 A 的可判定子集内，故不作判定依据，列为可选交叉验证（显式不做表） |

| 执行层候选 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| E1 sidecar 持有进程（选定） | main 以 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` 派生长生命周期 `pi-holder`（与 runtime 同机制， packages/create-taiji-plugin/src/index.cjs ），不在 runtime 子树（U19）；holder 替 runtime spawn 全部 pi 并持三条 stdio；runtime 经 `<dataDir>/run/pi-holder.sock`（win32 named pipe）以 JSONL 帧收发，帧内 pi 行字节透传（holder 不解析 pi 协议）；holder 持每实例 stdout 环形缓冲，消费方回 `ack`（流量控制）与 `checkpoint`（安全续读点），接回从 checkpoint 重放恰好一次；生命线 = main 持 holder stdin 写端，写端全部关闭 = EOF = main 不在；渡口 = main 经专属 stdin 管道写 `enter-ferry` + 升级脚本以 `stdio[3]` 继承该写端 fd + 新 main 接管后写 ack 标志文件脚本才退出 | 渡口标记只经 main → holder 的 stdin 管道写入：写端 fd 只在 main 进程与升级脚本手中（脚本由 apps/electron/main/update/platform-updater.ts:125 detached spawn 并继承 `stdio[3]`），socket 上的 runtime 连接与被委托进程（pi 内 bash 工具）拿不到写端，物理隔离即认证（探针实证事实 A21）；pid 文件 `<dataDir>/run/pi-holder.json` 由 holder 唯一写（tmp + rename，0600），新 main 只当连接提示，处置以 live 握手（`hello` 回 holder 自报状态）或 `ps` 身份门为准，改写 pid 文件不能让 holder 自报的状态变样；bundle 身份 = sha256(pi 二进制) + app 版本，holder 在 enter-ferry 时记在内存，新 main attach 时自算比对，被委托进程读不到也改不了内存中的 expected | S1 有解（pi ppid = holder，`getDescendantPids(runtime)` 不含 pi）；S2 有解（stdin 写端归 holder，runtime 死不关）；S3 有解（缓冲 + ack / checkpoint 重放，上界 64 MiB 超限暂停读 pi stdout 走 pi 自带背压，不丢不杀）；S4 有解（ppid ≠ 1 天然不命中收割合取，判据不改）；S5 有解（T13 保 pi 版本相同 ⇒ 换名后同路径资源字节相同、 execPath 字串不变，探针实证事实 A22；第四簇起随分发解耦作废——pi 不在 bundle，换装零接触，P17）；S6 有解（socket 路径去 pid + 每通道 connect 即重连，事件驱动）；S7 有解（holder 代理转发，不复制 fd）；S8 无解（Windows 运行中文件锁 → 能力表 win32 = false，渡口在该平台永不启用）；S9 有解（EOF → holder SIGTERM pi → 后代清扫 → holder 自退）。代价：多一个常驻进程；pi stdout 多一跳（Unix socket 批帧，微秒量级）；runtime 的 pi spawn 路径改经 holder（见 packages/runtime/src/infra/pi/rpc-client.ts 的改动面）。与 ADR-0190 相容：全链路无定时器，生死判定只靠 EOF / socket close / pi exit 事件；与 ADR-0122 相容：消息不丢（水位重放）、失败显式（异常渡口杀光并上报）。选定 |
| E2 main 直持 | Electron main 直接 spawn pi 持 stdio；runtime 退化为纯 WS 服务，经 IPC 让 main 转发帧 | 渡口标记 = main 内存，无磁盘标记；但渡口窗口（旧 main 退出 → 新 main 起来）无人持 pi stdin 写端——必须把写端 fd 交给某个跨窗口存活的中间进程（即回到 E1），或经 SCM_RIGHTS 传给尚不存在的新 main（不可行：接收方必须已存在并 connect） | S1 部分（pi 父 = main，runtime 重启不波及；但 main 即 Electron 主进程，承担全部 pi IO 转发与缓冲）；S2 无解（main 退出即关）；S3 无解（渡口窗口无缓冲者）；S4 有解；S5 有解；S6 有解；S7 无解（渡口窗口无接管方）；S8 无解；S9 有解。渡口窗口无解 ⇒ 升级场景必杀 pi，U1 目标不成立；弃 |
| E3 fd 传递 | 旧 runtime 临死前经 Unix socket `SCM_RIGHTS` 把 pi 三条管道 fd 传给新 runtime | fd 经内核传递，无磁盘标记可改写；但要求旧 runtime 在死前完成传递，即要求善终窗口 | S1 无解（pi 仍挂 runtime 子树；A6 升级 = SIGTERM 后立即 SIGKILL 整树，无善终窗，ADR-0190 禁加宽限窗）；S2 无解；S3 无解；S4 有解；S5 有解；S6 有解；S7 形式有解实际不可达（新 runtime 在新 main 起来后才存在，旧 runtime 死时无接收方）；S8 无解（Windows 无 SCM_RIGHTS）；S9 有解。弃 |
| E4 pi 自带 server 模式 | pi 以常驻 server 模式运行，runtime 连接而非 spawn | 不适用 | A4 事实：pi CLI 只有 text / json / rpc 三模式，无 server 模式； AGENTS.md [MANDATORY] 不改 pi 源码、不 fork；S1–S9 全部依赖 pi 侧改动，不在候选（登记弃因） |

S1–S9 逐候选矩阵（有解 / 部分 / 无解；E1 列即能力表 mac 全 true 的依据，win / linux 的无解项另注）：

| 候选 | S1 pi 父进程 | S2 stdin 不关 | S3 stdout 续读 | S4 收割放过 | S5 二进制替换 | S6 control socket | S7 接回语义 | S8 Windows 文件锁 | S9 正典退出 |
|---|---|---|---|---|---|---|---|---|---|
| E1 sidecar | 有解 | 有解 | 有解 | 有解 | 有解（mac；linux AppImage 挂载随 main 退出卸载 → 无解，事实 A27） | 有解 | 有解 | 无解 | 有解 |
| E2 main 直持 | 部分 | 无解 | 无解 | 有解 | 有解 | 有解 | 无解 | 无解 | 有解 |
| E3 fd 传递 | 无解 | 无解 | 无解 | 有解 | 有解 | 有解 | 无解 | 无解 | 有解 |

第四簇注（U24 / U25，P17）：上行矩阵与 S1–S9 落点表中 S5 的分平台结论为分发解耦前的档案——pi 运行文件移入数据目录 runtime-cache 后，bundle 换装对 pi 运行文件零接触，S5 随之作废（能力位派生改锚 piOutsideBundle，B-PD8）。

**层归属取舍（判定器落在哪一层）**：

| 落点 | 职责 | 理由 |
|---|---|---|
| `scripts/compat/`（选定） | 判定 CLI、规范化哈希、包含判定器、自测试、 `--pr` 门禁、 manifest 写入 | 只在 PR CI 与 release 阶段运行，不进 runtime bundle（不触发 tsup noExternal 与 ADR-0126 pi 词汇持有范围）；同类先例 =  scripts/check-pi-semantics.mjs 、 `scripts/merge/`（AGENTS.md「发布与 CI 验证」段登记的判定脚本族）；零新依赖（`typescript` 编译器 API、 `tsx`、 `typebox` 均已在根 node_modules，事实 X1；`tsx` 对仓根是 phantom dep，用到须在仓根 package.json 声明，见接口文档「配置」节） |
| `packages/extension-protocol/src/contracts/`（契约 schema 落点，选定） | 契约 schema、 `CONTRACTS` 索引、 `assertDetails` 产出点断言 | 产出侧（subagent-core、 extensions）与消费侧（shared、 runtime）都已依赖 `@zhushanwen/extension-protocol`，customType 常量单源也在此包（事实 C3、 X22）；该包在 runtime 侧内联编译、 extension 侧 esbuild inline（事实 C1），两侧拿到同一份 schema。不放 `packages/shared/`：产出侧 subagent-core 不依赖 `@taiji/shared`，放那里要新增包依赖边并把 renderer 侧类型带进 pi 进程 |
| 新 workspace 包（如 `packages/compat-judge/`） | 同 `scripts/compat/`，外加包边界与构建产物 | 判定器没有运行时消费者，建包只增加 tsup / vitest 配置与发布面（changeset 判定），无收益 |

跨平台抽象形态三个候选（第三簇，U21 第四句「做成抽象和实现的模式」；范围 = 执行层要新增的三类分叉：进程树语义 / IPC 端点形态 / 文件系统语义——现状全是散点 `if (process.platform === 'win32')`，无抽象；OS 外壳与 bundle 换装两类已有抽象且形态正确（ADR-0200 能力契约、 `PlatformUpdater` 策略接口），不在候选内）。「保护范围来源」列的口径 = 端口实现文件是 git 对象，实验命令改不到；行为基线 = 既有测试套件，同样入 git。

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| ① 三端口按变化原因（选定） | 三个独立端口：`ProcessTreeOps`（后代枚举 / 树杀 / 优雅信号可用性 / 安全杀判定；posix 与 windows 两实现，` windows-process.ts` 的 taskkill 与  apps/electron/main/supervisor/port-discoverer.ts  的 `isSafeToKill` 并入）、 `IpcEndpoint`（socket 路径或 pipe 名构造 / 探活 / 文件残留 / 长度门禁；unixSocket 与 namedPipe 两实现）、 `FsSemantics`（五个平台事实位 + `deriveFsSemantics(platform)` 派生；能力表 = 其派生产出，不手写）；每个端口一个工厂 `switch` 是唯一 `process.platform` 持有点（与 `createPlatformUpdater` 同形态，见 apps/electron/main/update/platform-updater.ts:238）；散点收进 apps/electron/main/supervisor/process-control.ts:554（:575 / :613 同文件； apps/electron/main/supervisor/port-discoverer.ts:81 与 :157–160 同文件； packages/runtime/src/infra/subagent-control/paths.ts:50 与 :64 同文件；纪律复用 ADR-0200 四件套（门禁允许清单收窄 + 端口文件入白名单 + 分歧登记续接） | 端口实现文件 = git 对象（执行阶段新增：apps/electron/main/supervisor/process-tree/、 packages/runtime/src/infra/subagent-control/endpoint/、 packages/shared/src/fs-semantics.ts），实验命令改不到；收进前的行为基线 = 既有测试套件 apps/electron/main/test/process-control.test.ts:1 与 apps/electron/main/test/port-discoverer.test.ts:1 与 packages/runtime/src/__tests__/infra/subagent-control/sweep.test.ts:1（均在 git）；每个能力位取值可追溯到一条登记事实（mac A11 / A22、 win A12、 linux A27） | 变化原因各异（进程树 / IPC / 文件系统各自独立演化），端口边界即变化边界；holder 枝只消费端口，不再写平台分叉（现状分析预估不抽则 holder 协议再写 6–10 处 `if win32`，与现有散点形成三处平行实现）；代价 = 一次纯重构枝（platform-ports）+ 门禁允许清单收窄。选定 |
| ② 一个大 `Platform` 接口含全部操作（弃） | 单一接口聚合进程树 / IPC / 文件系统全部操作，按平台三实现 | 接口与实现文件同样入 git；但「全部操作」的集合没有单一变化原因，门禁钉不住「哪些操作属于哪个变化原因」 | 弃因：变化原因不同——进程树 / IPC / 文件系统三者各自独立演化，合一接口改一处动三处（加一个 IPC 操作要同时改接口与三个平台实现）；单接口把「可用操作集合不同」的平台差异压成接口上的 `unsupported` 分支，与三类的真实形态不符 |
| ③ 扩 ADR-0200 `ChromeCapabilities` 加字段（弃） | 在既有能力契约（见 packages/shared/src/platform-capabilities.ts:33，派生 :53）上加进程树 / IPC / 文件系统字段，消费方继续「消费能力位不判平台」 | 能力契约文件入 git（同 ① 的文件级保护）；字段取值同样可追溯登记事实 | 弃因：形态不匹配——能力位解「同一意图在不同 OS 上呈现不同」（意图统一，差异在值）；进程树 / IPC 两类是「可用操作集合不同」（POSIX 有 fd 传递 / FIFO / 可捕获信号，Windows 有 named pipe / taskkill / 文件锁），需要端口 + 实现（操作本身不同），不是布尔位；唯一能表示成能力位的是文件系统语义——① 已把 FsSemantics 做成与 ChromeCapabilities 并列的能力契约，其余两类不进能力位 |

pi 分发形态四个候选（第四簇，U24 / U25，P17）：pi 二进制与 taiji 安装包解耦后的分发通道。「保护范围来源」列口径 = 平台包 tarball 的来源真值在 registry 元数据（`versions[v].dist.integrity`，SRI sha512），registry 元数据由 registry 持有、下载者不可改写，下载后本地复验；npmmirror 与官方 registry 的 SRI 逐字一致已双实例实测（事实 A31，宿主亲核复跑一致）；上游资产进包前的验签链在 taiji CI 重打包入口（上游 SHA256SUMS，事实 A34），不透传到终端。

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| ①b taiji 自发平台二进制 npm 包（选定，P17） | taiji CI 把上游 Bun 二进制 tar.gz（过 SHA256SUMS 验签）重打包为 `@zhushanwen/pi-binary-<platform>-<arch>` 平台包序列发布 npm（esbuild / @swc / @biomejs 同构模式，平台包惯例成熟，事实 A31 / A32）；包内容 = Bun 编译 pi 二进制 + theme + export-html 资源，解压产物 = 现网 resources/pi 同构布局，pi 执行形态零变化、只换分发通道；平台矩阵 darwin / win32 / linux × arm64 / x64，主流程按当前平台选装；npmmirror 自动同步提供国内外双直链（事实 A33），registry 双源按 source-resolver 同构决策表选择（显式偏好 / 代理短路 / auto 无代理并行探测——接口文档「registry 源选择」小节，第五簇 P20） | npm 包 tarball 的来源 = registry 元数据 `dist.integrity`（sha512，SRI 格式）+ 下载后本地复验；registry 元数据不可被下载者改写；npmmirror 不改字节（A31）；上游资产进包前过 SHA256SUMS 验签（A34） | pi 执行形态零回归（对比 ①a）；单包失败态且镜像层可切（对比 ② 无镜像层）；下载量 = 单 tarball 45–59MB/平台；CI 发布链 = 本仓 @zhushanwen npm 管线现成；代价 = 维护平台矩阵与发布工作流（每 pi 版本一次）。选定（U24「其实更好的方案是不上传github，而是找到 npm 和 cnpm 等不同镜像平台的不同包的直接地址，可以直接拉取，同时支持国内和国外网络环境，这样更简单。」） |
| ①a 上游 JS npm 包（弃） | 直接消费上游 `@earendil-works/pi-coding-agent` 纯 JS 包（上游自认一等公民： install-package.json + lock），pi 以 Electron 内置 Node 跑 | 同 ①b（npm 标准 integrity） | 弃因（GRADE A 实测，事实 A32）：依赖树 122 包（AWS SDK 全家桶 12 包为主体），总下载量不低于单个 Bun 二进制（45–59MB）；Bun→Node 全行为面回归（provider / OAuth / wasm / 资源目录形态全变，仅 RPC 循环实测通过）。登记为 ①b 不可用时的降级通道（显式不做表，重审触发 = 平台包发布链受阻） |
| ② GitHub + GitCode release 双传（弃，U24 初议） | pi 版本资产上传 GitHub release 与 GitCode release 双份，安装时从两处拉取 | GitHub SHA256SUMS（上游）+ taiji 自签清单（需自建） | 弃因（事实 A35）：GitCode release 附件无成熟实例（15+ 仓库探测无一带附件、换域代理 404）、无 gh CLI 级工具链（上传 = access_token + 华为 OBS 两步流自实现）；核心卖点「国内直连」已被 ①b 的 npmmirror 自动同步覆盖。U24 原句自带演进（「其实更好的方案是不上传github…」），本候选随 P17 作废；登记 failover 备选（显式不做表，重审触发 = npmmirror 同步不可用或国内直链失效） |
| bundled 兑底（弃） | pi 二进制继续随安装包分发，解耦后仍保留 bundle 内副本作首启无网回退 | 随安装包签名体系 | 弃因：违背 U24 解耦初衷（「这样就不会进我们的打包文件了」），体积不省（安装包仍带 ~69MB）；runtime-cache 幂等下载已覆盖「本地已有版本跳过」（P18），bundle 副本与 runtime-cache 双份并存制造两套真值。显式不做表登记（重审触发见该行） |

**选定方案的判定管线（一段话）**：release 阶段对支持范围内每个 from-tag 先过 `anchor-verify` 锚定校验（tag 解析 commit SHA + from 版本 Release 的 manifest 资产 sha256，不一致即拒绝、缺锚即跳过该 from），再对 from / to 两棵树各执行 ` judge.mjs faces --tree <ref>`：`git show <ref>:packages/extension-protocol/src/contracts/**` 落仓内临时目录，经 tsx 加载 `CONTRACTS` 索引（from 侧索引不可加载 = exit 3），对每个面做规范化序列化（对象键按码点升序、数组保序）取 sha1，得到「面 → sha1」哈希表；pi 版本随 T13 收窄不再作为判定输入（第四簇，P17，见下段）。随后 `judge --from <tag> --to <release-tag>`：① 哈希快速通道——某面两侧 sha1 相同 ⇒ 该面 compatible（恒等式，不跑判定器，`fastPath:true`）；② 面集合对账——from 有 to 无的面 ⇒ incompatible（`face-removed:<face>`，旧 pi 仍在写而新 runtime 不再消费）；to 有 from 无的面不参与（无旧产出者）；③ 不同哈希的面跑包含判定器 P ⊆ C（规则表见接口文档）：enum / const 逐值、 type 叶子包含表、 required(C) ⊆ required(P)、 properties 递归、 additionalProperties 与消费侧剥离对齐、 anyOf 成员包含；任一面给出反例 ⇒ incompatible，`reasons[]` 带反例值与路径（如 `enum-value-missing:status:done`）；任一面遇越界关键词（pattern / format / 嵌套 if-then-else / not / Record / `$ref` 超过展开深度 / oneOf 成员不可区分）⇒ undecidable，exit 3，列出关键词，不静默放行；to 树出现无 schema 的 customType ⇒ no-schema，exit 1。**链式聚合**（P2 裁决，U11 / U14）：`entries[fromVersion].decision` = from 到 to 之间**每一相邻版本对**各自判定后聚合——任一环 incompatible ⇒ 整链 incompatible；全部 compatible ⇒ compatible；任一环非定档 ⇒ 该 from 非定档、 release 红。每环三态 `{ fromVersion, toVersion, decision, reasons[], source, fastPath }`，**每一环都由两棵树的 git 对象现算**（`source = computed` 单值）：`judge --from <tag_i> --to <tag_{i+1}>` 对链上每个相邻 tag 对各跑一次，两侧 schema 均取 `git show <tag>:packages/extension-protocol/src/contracts/**`，不读任何中间版本的 manifest（P2 本簇落定，裁决记录）；任一 tag 不存在 ⇒ 该 from 非定档（no-schema 口径，exit 1 报 `COMPAT_CHAIN_LINK_MISSING` 的 `chain.link-tag-missing`，B-C11）；历史端 tag 的 contracts 路径在 git 对象中缺失（早于契约机制的 release）⇒ 该条目不产结论，以 `{ fromVersion, skipped: true, skippedReason: 'chain.link-tree-missing:<tag>' }` 跳过披露后照常落盘（B-C18）；TO 侧缺树仍硬失败——本 release 必须锚定一份可解析的契约树。锚定（P9）与链解耦：链上每个 tag 若有该版本 Release manifest 且含 `commit` 字段，须等于 `git rev-parse <tag>^{commit}`，否则 `COMPAT_ANCHOR_MISMATCH` exit 1（tag 被改写的检出通道）；manifest 缺席或缺 `commit` ⇒ 该 tag 记 `anchor-missing`，链照算（git 对象自洽，判定只依赖它）。方案 A 下链式聚合是充分的：每版只有一份 schema，产出侧与消费侧同源于它（产出集 ⊆ schema、接受集 ⊇ schema），相邻对判的就是 schema 包含 S_i ⊆ S_{i+1}，而包含关系传递，链全兼容即 from 版产出集 ⊆ to 版接受集；保守性不变（中间某版改了又改回仍判不兼容）。**支持范围**：`--from-range N`（初值 = 近 12 个 release），超出范围的 from 不进 `entries`，升级时落 `COMPAT_FROM_ENTRY_MISSING` 走不兼容支。定档结果写入 manifest `compat.entries[]`，升级时 main 按当前运行版本取条目选分支，缺字段、缺条目、格式损坏一律走不兼容支。**T13 收窄**（第四簇，U24 / U25，P17）：pi 版本 bump 不再是 taiji 侧不兼容的证据——分发解耦后 pi 经平台 npm 包独立分发，pi 版本变化由 **pi 独立升级支**承接：升级时比对目标 manifest 顶层 `piVersion` 与本地已装版本（runtime-cache）→ 不等则下载新 pi（幂等，P18：先查本地已有对应版本，跳过已装）→ 重启 pi（会话短暂中断），taiji 本体不动（无 bundle 换装）；「pi 版本相同的 taiji 升级走渡口」规则不变（P10）。判定器侧的原 pi 版本规则（版本不等 ⇒ 整对判 incompatible 且短路面判定）随之退役，理由：保留短路会使「pi bump + taiji 契约面破坏」的组合 release 被误分流为 pi 升级支而漏掉面级反例——面判定照跑（渡口窗口内旧 pi 写出的负载仍由新 runtime 读取）；pi 版本契约的承载点移至发布组合验证（C-proc-08 四包版本门禁 +  docs/pi-semantics.json  verifiedWith 探针——runtime 与 pin 版本 pi 的组合在发布时已验证）与 manifest `piVersion` + `piAssets` 锚定（接口文档「pi 分发协议」章）。pi 自有下行 RPC 面（原由 T13 整体覆盖）的归宿同步改写（显式不做表）。**no-schema 分阶段门禁**（P3 裁决，U12）：① 本地 commit / CI 非 PR job：`judge --pr` 不接入，放行（开发者手跑可见 no-schema 记录）；② PR 阶段（pr-cr-fix 终局 gate + ci.yml PR job，U18）：`judge --pr --base <ref>` 对 to 侧做面扫描——仓内 `customType: '<literal>'` / `appendEntry('<literal>'` 命名的每个 customType 必须是 `CONTRACTS` 的键，缺 ⇒ exit 1 + `COMPAT_NO_SCHEMA` 逐行列出 customType 与期望路径（B-C14）；对 PR 改动的 schema 文件顺带跑一次 from=base → to=HEAD 判定并打印三态（仅供参考，不拦 incompatible），undecidable ⇒ exit 3 红；③ release：manifest 写入前全 from 全链定档，任一 undecidable（exit 3）或 to 侧 no-schema（exit 1）⇒ release 红（B-C1 / B-C17）。检查本体是 `scripts/compat/` 内脚本（入 git 可 review），pr-cr-fix 只加一行调用（skill 实体在 workspace `.agents/skills/`，symlink 共享、不入 git—— AGENTS.md 规则 14）。规则表、哈希算法、产出点断言与 `chain[]` 格式见接口文档「配置」「存储」节。

### 执行层设计（E1 holder 选定；实现归 holder 枝）

对判定机制的三条契约不变：① 判定语义边界——`decision = compatible` 只对「from 版本 runtime + 其已加载的 builtin extensions（P19：extensions 留 bundle，事实 B3）+ 运行中的 from 版本 pinned pi（分发解耦后 pi 在 runtime-cache，P17）」成立，执行层接回的 pi 必须是升级期间一直在运行的那个进程（版本不变——runtime-cache 旧版本目录零接触）；pi 版本变化随 T13 收窄不再阻断判定（P17），新版本 pi 由 pi 独立升级支在新 runtime 接管后重启换入，执行层不存在「接回不同版本进程」的形态；② 执行层不得二次判定——不改写 manifest `compat`，不在升级时自行推断兼容性，接回失败 = 失败显式上报 + 杀光重启（现状全量退出语义），不得静默；③ 无墙钟——判定等待、执行层等待接回都不设超时（ADR-0190），由人工或用户手动停止收终。孤儿收割判据不改（事实 A7），holder 持有的 pi 因 ppid ≠ 1 天然不命中合取（S4）。

**进程拓扑**（U19：holder 不在 runtime 子树）：

```
main（Electron）
 ├─ runtime（stdio pipe + ipc，现状不变）
 ├─ pi-holder（ELECTRON_RUN_AS_NODE 跑 app.asar.unpacked/dist/pi-holder/index.cjs）
 │   ├─ pi#A  stdio: stdin ← holder 持有写端 / stdout → holder 缓冲与转发 / stderr → holder 落盘与尾部缓冲
 │   └─ pi#B …
 └─ updater.sh（detached，仅渡口：stdio[3] = holder stdin 写端 fd；S5 后 open 新 app，再轮读 ack 标志文件（无墙钟））
```

holder 的 stdio：stdin = 生命线（main 持写端；holder 挂 data 监听使流 flowing，否则 Node 不递送 'end'——事实 A14）；stdout / stderr = holder 日志，spawn 期直写 holder 自持文件 `<dataDir>/logs/pi-holder-stderr.log`（打包态 stdio 第三项 = main 打开的文件 fd，spawn 返回后 main 即关副本——读者唯一归 holder，升级渡口交接后旧 main 退出不再能杀死 stderr，EPIPE 结构性不可能；文件级写失败由 holder 内 stdio error 守卫吞掉不杀进程；dev 形态 `inherit` 直通终端）；控制 socket = `<dataDir>/run/pi-holder.sock`（win32 `\\.\pipe\taiji-pi-holder-<dataDir 哈希>`，与 subagent-control 现状同形，事实 A9），路径固定不含 pid（新 main 必须在不知道 holder pid 时能找到它），监听前复用 `assertSocketPathLength` 门禁。

**两条通道、两种认证**：main → holder 的 stdin 管道 = 生命线 + main 专属控制（`enter-ferry` 一行 JSON，之后 main 退出即 EOF）；socket = runtime 协议帧 + 新 main 的 `attach`。main 专属操作不走 socket，因此 runtime 连接与被委托进程（pi 内 bash 工具）结构上发不出 `enter-ferry`；socket 上的 `attach` 必须携带 bundle 身份且与 holder 内存中的渡口记录一致，不一致 = 异常渡口。

**holder 状态机**（显式状态 / 事件 / 转移；表外转移 fail-fast：log + exit 1，pi 随之收 EOF）：

| 当前状态 | 事件 | 下一状态 | 动作 |
|---|---|---|---|
| normal | STDIN_EOF（main 正常退出或崩溃） | shutting-down | 全部 pi：快照后代 pid → SIGTERM → 等 exit → SIGKILL 残留快照 pid；全部退出后删 pid 文件、自退 |
| normal | ENTER_FERRY（stdin 收到控制行，含 expected bundle 身份；ack 通道 = 标志文件由新 main 自推导，帧不携带 ack 路径） | ferry | 写 pid 文件（mode = ferry + expected）；pi 不动 |
| ferry | STDIN_EOF | 有接管连接在场 → normal；否则 → shutting-down | 升级脚本退出（成功路径已在接管之后；失败路径无接管）→ 同上收 pi |
| ferry | MAIN_ATTACHED（socket 收 attach，bundle 身份与 expected 一致） | normal | 生命线改为该连接；pid 文件改写 mode = normal、 mainPid = 新 main |
| ferry | MAIN_ATTACHED 身份不一致 | shutting-down | 杀光（异常渡口），回 attach-rejected，自退 |
| normal（接管后，stdin 已 EOF） | MAIN_DETACHED（该连接 close） | shutting-down | 新 main 崩溃 = 杀光（表 4 第 12 行同一语义） |
| normal（接管前，stdin 未 EOF） | MAIN_DETACHED | normal | 原 main 仍在，无事 |
| shutting-down | ALL_PI_EXITED | （进程退出） | 删 pid 文件（best-effort）、 socket 文件 |

生死判定只靠三种事实：stdin 'end' 事件、 socket 'close' 事件、 pi 'exit' 事件。没有 `kill -0` 轮询、没有心跳、没有「N 秒没响应」。

**渡口序列**（升级 = 唯一不杀 pi 的场景；只在能力表为 true 的平台、且 `decision = compatible` 且执行层已绑定时进入）：

1. install handler（见 apps/electron/main/gateway/update-handlers.ts:680:1 之前，事实 A24 / X5）走兼容支：`installUpdate` 内 `prepareUpdate`（见 apps/electron/main/update/platform-updater.ts:125）detached spawn 升级脚本时 `stdio: ['ignore','ignore','ignore', holderStdinWriteFd]`（fd 提供者由 main 启动时注入 platform-updater，orchestrator 零改动）；脚本模板 S5 的 `open "$APP"` 改为 `open "$APP" 3<&-`，随后 S5b（渡口收尾，与子问题编号无关）按 ferryWait 生成期二选一拼接（非运行时开关）：脚本模板内置 `{{FERRY_ACK_WAIT_BLOCK}}` 占位，生成期替换——渡口升级（fd 3 已继承）填 ack 标志文件轮读块，非渡口升级填跳过行 `[stage] S5b skipped (non-ferry upgrade)`（脚本文本不含等待码，静态审计与排障一眼可判这份脚本会不会等）。轮读块：`rm -f "$ACK_FLAG"` 清上一轮残留 → 从 holder 自写的 pid 文件读 holder pid（路径由结果路径上溯推导，零新增注入点）→ 双出口轮等 `until [ -f "$ACK_FLAG" ] || ! kill -0 "$FERRY_HOLDER_PID"; do sleep 0.5; done`——ack 在场（attach 完成）或 holder pid 消亡（attach 被拒 / 渡口 holder 崩溃，渡口确定不会再完成）即收；`kill -0` 与 S0b 同判据（确定性事实，非墙钟）；pid 文件已缺席 = holder 已不在，直接收；pid 在但解析不出（损坏）→ 不猜，退回纯 ack 轮等——绝不因读不到 pid 提前退出（holder 在场时脚本退出 = fd 3 关闭 = holder EOF 收 pi，渡口被误杀）。存在性轮询，无墙钟上限——替代已退役的 FIFO 阻塞读：FIFO 写有 ENXIO/ENOENT 竞态且单发丢失即永久等，标志文件晚到也能被轮询看到。日志 `[stage] S5b ferry-ack wait` / `ferry-ack received`（holder 消亡未收 ack 时记 `ferry holder gone without ack`）；`fail()` 路径不变（直接 exit → fd 3 关闭）。脚本内任何长命子命令须 `3<&-`，否则脚本退出后仍有人持写端 → 永不 EOF（探针实证，事实 A21）。
2. handler 在 `app.quit()` 之前向 holder stdin 写 `enter-ferry { appVersion, expected: { toAppVersion: release.version, piBinarySha256: sha256(runtime-cache 当前版本的 pi 二进制) } }`——兼容支的前提是 pi 版本相同（目标 manifest `piVersion` = 本地已装版本，T13 收窄后仍成立），故新旧两侧取到的 pi 二进制字节相同，新 main 自算 runtime-cache 内 pi 二进制 sha256 比对即可（分发解耦后 bundle 不含 pi，P17）；换了 pi 版本的升级不进渡口、直接全量重启（ADR-0204，`ferryBlockedReason`）；app 版本须等于 `toAppVersion`，不等（回滚 / 旧版启动）= 异常渡口。
3. before-quit（见 apps/electron/main/main.ts:453:1）：兼容支跳过 holder 收尾，只 `runtime.stop()`（杀 runtime 树，pi 不在树内）；非升级退出照常 `runtime.stop()` 后 `holder.stdin.end()` 并 await holder exit（挂死由用户强制退出收终，ADR-0190）。
4. 脚本 S0b 等 main 退出（`kill -0` 循环，现状）→ S1–S5 换装 → `open 3<&-` → S5b 轮读 ack 标志文件。
5. 新 main 启动早期（派生 runtime 之前）：读 pid 文件 → mode = ferry → connect socket → `attach { appVersion, piBinarySha256 }` → `attach-ok { instances[] }` → 写 ack 标志文件（`writeFerryAck`：tmp + rename 原子单写，失败留痕 updater.log——信令必须有写者）→ 派生 runtime（env 注入 socket 路径）→ runtime `hello` → 对 holder 已持有的每个 session `resume` 而非 spawn（process-manager restore 路径先查 holder）。脚本收到 ack 退出 → fd 3 关 → EOF → holder 已有接管连接 → 忽略。
6. 异常渡口（attach 身份不一致 / 本启动不是升级后首启而 pid 文件为 ferry——以 ` update-result.json` 的 `status = done` 且 `version = 本版本` 为凭）：holder 杀光，main 记 `COMPAT_FERRY_REJECTED:<reason>` + 通知用户，走全新启动。
7. 非渡口的残留 holder（上次 main 崩溃后仍在 shutting-down，或 pi 挂起致 holder 未退）：connect → `hello` 回 `shutting-down` / `normal` 且无渡口凭 → main 以 `ps` 身份门（cmdline 含  packages/create-taiji-plugin/src/index.cjs ）核对后 SIGKILL holder 与 pid 文件记录的 pi pid → 等 socket 关（事件）→ 派生新 holder。不等待、不定时。

**S1–S9 落点**（子问题 / 机制 / 落点文件 / mac-win-linux）：

| 子问题 | 机制 | 落点文件 | mac | win | linux |
|---|---|---|---|---|---|
| S1 pi 父进程 | holder 替 runtime spawn；runtime 的 `getDescendantPids(runtime)` 不含 pi；`stopRuntimeProcess` 零改动即不再波及 pi | 新 apps/electron/main/holder 目录:1；见 packages/runtime/src/infra/pi 目录里的 packages/runtime/src/infra/pi/rpc-client.ts:397:1 spawn 改为向 holder 发 `spawn` 帧 | 有解 | 有解 | 有解 |
| S2 stdin 不关闭 | pi stdin 写端由 holder 持有；runtime 经 socket `stdin` 帧写入；runtime 死 = socket 关，holder 不动 pi stdin | holder 协议模块；见 packages/runtime/src/infra/pi 目录里的 packages/runtime/src/infra/pi/rpc-client.ts:723:1 sendRaw 改写 socket | 有解 | 有解 | 有解 |
| S3 stdout 续读不丢 | holder 持每实例环形缓冲；消费方 `ack`（每批，流量控制：一批一确认）与 `checkpoint`（pi 事件边界，runtime 在 pi 词汇合法持有点内判定）；接回从 checkpoint 重放恰好一次；上界 64 MiB（`HOLDER_BUFFER_MAX_BYTES`），超限 `pi.stdout.pause()` → pi 自带 `waitForRawStdoutBackpressure` 阻塞输出（事实 A19），`paused` 状态随 `hello` / `attach-ok` 上报，checkpoint 推进后 `resume()`；不丢、不杀、不定时。pi session 日志 tee 移到 holder（无消费方窗口也有取证） | holder 缓冲模块；见 packages/runtime/src/infra/pi 目录里的 packages/runtime/src/infra/pi/rpc-client.ts:467:1 行读取器改读 socket 帧 | 有解 | 有解 | 有解 |
| S4 孤儿收割放过 | 判据不改：pi ppid = holder ≠ 1 不命中合取；holder 死 → pi ppid = 1 → 下次 runtime 启动照收（backstop）；`reclaimOwnStaleRuntime`（见 apps/electron/main/supervisor/port-discoverer.ts:171:1）只杀 runtime 子树，不含 pi，残留 holder 由序列 7 处置 | packages/runtime/src/services/reap-orphan-pi.ts:21:1 不改 | 有解 | 有解 | 有解 |
| S5 pi 二进制替换 | **随分发解耦作废**（第四簇，U24 / U25，P17）：pi 二进制经平台 npm 包独立分发，运行文件位于数据目录 `runtime-cache/pi-<版本>/`（普通文件系统），bundle 换装与 pi 运行文件零接触——「升级换装后 pi 所在目录被 mv / rm、惰性读解析」不再是一个待解问题；分发解耦前的分平台分析保留作档案（P11 行）：mac 靠同版本 + inode 存活 + 惰性读同内容（探针 A22），linux AppImage 挂载随主进程退出卸载无解（事实 A27）——该无解面随 pi 移出 bundle 一并消失。档案原文：mac「接受」成立：T13 保 pi 版本相同 ⇒ 换装后同路径资源字节相同；`execPath` 字串不变（事实 A5），S4 后惰性读解析到新 bundle 同内容；S3→S4 毫秒窗口惰性读 ENOENT 显式失败不缓存（`getBuiltinThemes` 读失败不赋值，事实 A22）；S5 的 `rm -rf .old` 不影响运行中进程（inode 存活，探针实证 A11 / A22）；rpc 模式启动后惰性读只发生在主题切换 / HTML 导出（用户触发，不在任务链路）。linux AppImage「无解」：挂载生命周期绑定主进程而非文件（事实 A27，上游源码实证、本机无法复核）——main 退出 → keepalive 管道断裂 → FUSE 会话 SIGTERM → `umount2(MNT_DETACH)`；保活 pi 的未驻留代码页 fault SIGBUS 风险与路径惰性读 ENOENT 同时出现；「保留旧文件」类手段（mac 的 .old 保留）在 linux 全部无效（文件 rename / unlink 对活挂载无害，致死点唯一 = 主进程退出）；解封路径 = staged runtime cache（显式不做表），`PI_PACKAGE_DIR` 只重定向资源读不解代码页 mmap（A30），是配套不是替代 | apps/electron/main/update 目录里的 apps/electron/main/update/updater-script.ts:340:1 不再涉及 pi 文件（升级脚本只换 taiji bundle；linux 段 398–410 的 60s 墙钟另按 U21 删除，与 S5 无关）；pi 运行文件的获取与落位归 pi-dist 枝（runtime-cache 幂等下载） | 作废（零接触） | 作废（零接触） | 作废（零接触；分发解耦落地后能力位由 piOutsideBundle 派生，CI 探针已实证 true，A37 / B-PD8） |
| S6 subagent control socket | 路径去 pid，经 `IpcEndpoint.addressFor(dataDir, 'subagent-control')` 取稳定地址：POSIX `<dataDir>/run/subagent-control.sock`（win32 `\\.\pipe\taiji-subagent-control-<dataDir 哈希>`）；pi env `TAIJI_SUBAGENT_CONTROL_SOCKET` 值跨 runtime 重启仍有效；重连触发 = 每通道 connect（引擎派发即连，现状）+ 旧连接 EOF（显式失败，ADR-0122 ⑧）；hello 携 runtimeId 拒旧（事实 A10）；多实例隔离靠 dataDir（dev / prod 默认不同目录），同 dataDir 双开本就不支持 | packages/runtime/src/infra/subagent-control/paths.ts:49:1 | 有解 | 有解 | 有解 |
| S7 接回语义 | holder 代理转发（不复制 fd）：新 runtime `hello` → 实例表 → 逐 session `resume` → 从 checkpoint 重放 → live；帧格式 / 背压 / 水位见接口文档「holder 协议」 | holder 协议模块（见 packages/runtime/src/services/startup-reattach.ts 内）:4:1 restore 路径先查 holder | 有解 | 有解 | 有解 |
| S8 Windows | 运行中 exe 被锁定致安装器失败（事实 A12）与保 pi 物理冲突；本簇不解：能力表 win32 = false，渡口永不启用，兼容升级回落全量重启（B-D6 / B-D9）；holder 仍运行（runtime 崩溃保 pi 的 S1–S4 / S6 / S7 / S9 收益在 win 成立） | 能力表常量（shared） | — | 无解 | — |
| S9 正典退出 | main 正常退出 → `holder.stdin.end()` → EOF → holder SIGTERM pi（pi 的 SIGTERM handler 自清 tracked detached 子进程并 dispose，事实 A13；stdin EOF 路径不清子进程，故选 SIGTERM——P12）→ 快照后代清扫 → holder 自退；U1「taiji 正常的关闭退出，自然会带动 pi 关闭」保持 | apps/electron/main/main.ts:453:1 before-quit 链 | 有解 | 有解（`taskkill /T /F`） | 有解 |

**与宿主判断的三处偏离（均附源码依据，探针实证）**：① 宿主初判「holder 关 pi stdin → pi 自退（A2）」用于正典退出；核对 pi 上游 dist 内的 pi 上游的 rpc-mode 实现文件:276`，pi 只在 SIGTERM / SIGHUP handler 里调 `killTrackedDetachedChildren()`（:282），stdin EOF 路径（:639-642 → shutdown :579-596）不调——EOF 退出会留下 pi 派生的后台 bash 任务成孤儿，违反 U20「杀光」；改为 holder 对 pi 发 SIGTERM（pi 自身 handler 仍走 dispose 优雅退出，只跳过 stdout flush），再清扫快照后代。EOF 仍是 holder 自身的生命线信号。② U20 表「main 崩溃 → runtime 杀」现状不成立：main 被 SIGKILL 时 runtime 无 IPC disconnect 处理（见 packages/runtime/src/index.ts:1735:1 只有 SIGTERM），孤儿到下次启动才被 `reclaimOwnStaleRuntime` 收割（事实 A18 / A17）；本设计补 runtime `process.on('disconnect')` → shutdown（仓内先例 packages/runtime/src/services/plugin-service/plugin-bootstrap-process.ts:56:1），事件驱动。③ 宿主初判「main 消失 → 内核关闭 → holder 读 EOF → 自杀带走 pi」在升级路径有一个缺口：升级期间 holder 必须忽略这次 EOF，而「忽略到什么时候」没有事实信号；本簇把写端 fd 交给升级脚本继承（脚本存活 = 渡口窗口），并让脚本在成功路径轮读 ack 标志文件直到新 main 接管——EOF 时点变成「脚本退出」：成功路径必在接管之后，失败路径必无接管，两种结果都由 fd / 标志文件事实决定，无墙钟（探针 A21 四场景 12/12）。

**与 ADR 的相容性**：ADR-0190——holder / main / runtime 三方无任何 setTimeout 参与生死判定，唯一的循环等待是升级脚本轮读 ack 标志文件（存在性轮询无上限——「没等到」不触发任何判死/放弃动作，收终归人，不是时间决策）；ADR-0122——① 本机故障模型 = 进程生死二态，EOF / close / exit 三事件即「没收到 = 对端死了」；③ 推管即时拉管正确：接回后 runtime 对 holder 已持有 session 先拉状态（`get_state` 等 RPC 经 socket 透传）再续读；④ 单一事实源：缓冲与水位只在 holder；⑧ 失败显式：异常渡口杀光并上报；⑨ UI 跟随事实：接管完成前 renderer 显示 restarting 态不显示旧会话内容；⑩ 信任边界内不设防：socket 不设 token，认证靠通道隔离。ADR-0126——holder 不解析 pi 协议（LF 分帧透传），pi 词汇零泄漏；checkpoint 的「事件边界」判定在 runtime 的 pi 词汇合法持有点内。ADR-0097——拉为主：接回先拉后读；推补充：`frames` 批帧允许重传（从 checkpoint），收敛由消费方 ack 保证。

### 开关与状态转移

三张表按对象类别拆分：升级时分支选择、发布门禁、保护范围与契约纪律；执行层再加两张：崩溃语义（表 4）与执行层保护（表 5）。通道取值：命令通道 = renderer → main 的升级 install 请求，或 pi 进程内 agent 活动触发的产出侧写入，或用户 / 系统触发的应用退出；自动路径 = CI / 门禁脚本自动执行，或 OS 递送的进程事件（stdin EOF、 socket close、 pi exit、 IPC disconnect）。会话边界「跨会话」= 重启后仍成立。

表 4 的引言 = 崩溃语义裁决原句（U20，逐字）：「但是有一个点，就是如果是因为一些意外导致的崩溃或者退出，比如renderer崩溃应该不影响runtime和pi，但是main崩溃了，或者退出了，应该也是要杀光吧？否则会出现用户不知道的孤儿进程。也就是说，只有升级这一个场景是特殊的不杀，其他都是和原来一样，这个能做到吗？」——按四场景（renderer 崩溃 / runtime 崩溃 / main 正常退出或崩溃 / 升级）× 三类进程（runtime / pi / holder）逐行枚举，共 12 行；「杀」的机制全部是事件驱动（EOF / disconnect / SIGTERM），无一行依赖墙钟。

表 1 升级时分支选择（对象：重启安装分支）

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| 重启安装分支 | 判定 decision=incompatible（包含判定给出反例，或面移除 / pi 版本变化） | 用户确认重启安装 | 命令通道 | 同会话 | 是 | B-D1（弹非兼容对话框，点「稍后」不退出）、 B-D2（确认后走现状全量退出，兼容支 handler 零调用）、 B-D10（弹框标注「需完全退出」） |
| 重启安装分支 | 判定 decision=compatible（哈希相同，或包含判定 P ⊆ C 成立） | 用户确认重启安装 | 命令通道 | 同会话 | 是 | B-D3（走兼容支 handler，无非兼容警告）、 B-D8（能力表为 true 且执行层已绑定时标注「重启不中断 pi」）、 B-D9（能力表为 false 时标注「暂不支持保活 pi，重启会中断」） |
| 重启安装分支 | 判定 decision=compatible 但兼容支 handler 未绑定执行层 | 用户确认重启安装 | 命令通道 | 同会话 | 是 | B-D6（显式回落现状全量重启并记 COMPAT_EXECUTION_LAYER_UNBOUND，不声称保留任务） |
| 兼容支能力表（按平台的布尔表） | 值被改写为 true 但该平台执行层未落地（兼容支 handler 仍为默认绑定） | 弹框渲染「是否中断 pi」标注 | 自动路径 | 跨会话 | 是 | B-D11（标注仍为「兼容升级，但本平台暂不支持保活 pi，重启会中断」，不显示「不中断」——keepsPiAlive = 能力表 ∧ 执行层已绑定，两条件缺一即按会中断显示） |
| 重启安装分支 | manifest 无 compat 字段（旧 release 产物） | 用户确认重启安装 | 命令通道 | 跨会话（升级后重启） | 是 | B-D4（按不兼容分支处置，弹非兼容对话框）；T15（manifest-validate 报 COMPAT_MANIFEST_MISSING） |
| 重启安装分支 | compat 有字段但无当前运行版本的条目（用户跳版本且超出支持范围，或该 from 版本缺锚被跳过） | 用户确认重启安装 | 命令通道 | 跨会话 | 是 | B-D5（按不兼容分支处置） |
| 重启安装分支 | compat 字段格式损坏（schemaVersion 不识别或类型错） | 用户确认重启安装 | 命令通道 | 跨会话 | 是 | T15（manifest-validate 拒收）、 B-D4（读侧同按不兼容分支处置） |

表 2 发布门禁（对象：manifest compat 写入）

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| manifest compat 写入 | 任一环 undecidable（schema 含越界关键词），或 from 侧索引 / schema 不可加载 | release 阶段生成 manifest | 自动路径 | 跨会话 | 是 | B-C1（exit 3，CI 红，整份 manifest 不含 compat 字段，不留半份） |
| manifest compat 写入 | to 树（release tag）产出侧出现无 schema 的 customType（no-schema，含 PR 阶段放行后到 release 仍未补 schema） | release 阶段生成 manifest | 自动路径 | 跨会话 | 是 | B-C17（exit 1 报 COMPAT_NO_SCHEMA，compat 整份不写，release 步骤红） |
| manifest compat 写入 | 全部 from 全链定档（compatible 或 incompatible） | release 阶段生成 manifest | 自动路径 | 跨会话 | 是 | B-C2（每 from 写 entry：decision、 faces[] 哈希、 chain[] 逐环三态；incompatible 照常写入，发布不阻断——非兼容升级是合法产品结果） |
| manifest compat 写入 | 链上任一环的历史 manifest 缺失 / 损坏 / 缺 `entries`（支持范围内、锚定已过的 from） | release 阶段链式聚合 | 自动路径 | 跨会话 | 是 | B-C11（该 from 非定档，理由 `chain.link-missing` / `chain.link-unreadable` / `chain.link-entry-missing`，manifest 子命令 exit 1 报 COMPAT_UNRESOLVED，compat 整份不写） |
| manifest compat 写入 | 链上全环齐备且各环已定档 | release 阶段链式聚合 | 自动路径 | 跨会话 | 是 | B-C12（聚合 = 任一环不兼容即不兼容否则兼容，`chain[]` 逐环写入）、 B-C13（中间一环 incompatible → 整链 incompatible） |

表 3 保护范围与契约纪律（对象：schema 文件、产出点、判定器）

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| 契约 schema 文件（from 侧输入） | 取自 from-tag 的 git 对象（`git show <from-tag>:<path>`），不读工作区；to 侧取 release tag 的 git 对象 | 判定 | 自动路径 | 跨会话 | 是 | B-C12（manifest 子命令对 git tag 现算末环，两侧均读 git 对象） |
| 契约 schema 文件（to 侧工作区） | release 流程中工作区的 contracts 与 `--to` tag 不一致（未提交或未打 tag 的改写） | `judge` / `manifest` 导出 to 侧 schema | 自动路径 | 跨会话 | 是 | B-C19（exit 3 报 COMPAT_SCHEMA_DRIFT，不读工作区、不产出档位；把 tag 移到 HEAD 使工作区与 tag 一致后放行） |
| 保护范围锚定（from 侧 commit SHA / 资产 sha256） | 被改写或与 Release 资产不一致 | 判定器读取 from 侧输入 | 自动路径 | 跨会话 | 是 | B-C8（锚定不一致 → `COMPAT_ANCHOR_MISMATCH`，拒绝读取 from 侧输入、 manifest 不写 compat、 release 步骤红）、 B-C9（锚定一致 → 放行） |
| 契约面改动但无 schema 文件（no-schema） | to 侧 `customType: '<literal>'` / `appendEntry('<literal>'` 命名的 customType 不是 `CONTRACTS` 的键 | 本地 commit 与非 PR CI 放行（不接入）；PR 门禁（pr-cr-fix 终局 gate 与 ci.yml PR job）`judge --pr`；release `manifest` | 自动路径 | 跨会话 | 是 | B-C14（PR 门禁 exit 1 报 COMPAT_NO_SCHEMA 并逐行列出 customType 与期望路径）、 B-C15（补 schema 与索引键后 exit 0；同 diff 的 incompatible 不拦）、 B-C17（release 仍 no-schema → exit 1 红） |
| 产出点负载 | `assertDetails(schema, details)` 的 `Value.Check` 为 false（产出侧写出 schema 外的值） | pi 进程内写 custom 负载（delivery-port `deliver` 单一入口） | 命令通道 | 同会话 | 是 | B-S2（throw COMPAT_PRODUCER_SCHEMA_VIOLATION，错误含值路径，不写入 session；合法负载原样返回）；B-S4（编译期 `satisfies` 先于运行期拦住字面量越界） |
| 包含判定器 | schema 含越界关键词（pattern / format / 嵌套 if-then-else / not / Record / `$ref` 超过展开深度 / oneOf 成员不可区分 / 非值类型叶子） | 判定 | 自动路径 | 跨会话 | 是 | B-J6（oneOf 不可区分 → undecidable）、 B-J7（逐关键词 → exit 3 + `undecidable-keyword:<关键词>:<路径>`，不输出 compatible）；PR 与 release 同红（B-C1） |
| 判定器源码 | 含 pi 事件名字面（词表应由 packages/runtime/src/infra/pi 目录里的 packages/runtime/src/infra/pi/pi-protocol.ts:834:1 的 `PI_EVENT_NAMES` 派生）或含墙钟分支决策 | 静态扫描 | 自动路径 | 跨会话 | 是 | B-C5（零 pi 事件名词表、零 setTimeout / setInterval / Date.now 分支决策） |

表 4 崩溃语义（U20；对象：runtime / pi / holder 三类进程 × 四场景。现状对照：renderer 崩溃不波及 runtime 与 pi 已成立；main 正常退出杀光已成立；main 崩溃时 runtime 孤儿到下次启动收割（事实 A18 / A17）、 pi 随 runtime 的 stdin EOF 自退但有挂起点（事实 A23）；升级杀光（A6）。本表「保护」列恒为是：每行都是一个不得被破坏的生死语义）

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| runtime 进程 | renderer 崩溃（render-process-gone） | 不受影响：supervisor 不 stop、不重启 runtime（现状），holder 连接不变 | 自动路径 | 同会话 | 是 | B-H10（真机触发 renderer 崩溃后 runtime pid 不变、 WS 不重连） |
| pi 进程 | renderer 崩溃 | 不受影响：stdin 写端仍由 holder 持有，任务继续 | 自动路径 | 同会话 | 是 | B-H11（pi pid 不变、 stdout 续有帧） |
| holder 进程 | renderer 崩溃 | 不受影响：生命线 = main stdin，与 renderer 无关 | 自动路径 | 同会话 | 是 | B-H12（holder pid 不变、状态 normal） |
| runtime 进程 | 崩溃（SIGKILL / 自然退出） | 死：supervisor 广播 runtime-failed，不自动重启（现状）；holder 见 socket close → 实例标 detached，继续缓冲 | 自动路径 | 同会话 | 是 | B-H13（exit 后 runtime-failed 广播、用户重试才起） |
| pi 进程 | runtime 崩溃 | 存活：ppid = holder 不变，stdin 不关，任务继续，输出入缓冲 | 自动路径 | 同会话 | 是 | B-H14（pi pid 不变、 kill -0 真、缓冲增长） |
| holder 进程 | runtime 崩溃 | 存活：生命线不受影响；状态 normal | 自动路径 | 同会话 | 是 | B-H15（holder 自报 state = normal，instances[].attached = false） |
| runtime 进程 | main 正常退出（before-quit）/ main 崩溃（SIGKILL） | 杀：正常退出走 stop() SIGKILL 整树（现状）；崩溃走 IPC disconnect → shutdown（本簇补齐，A18） | 命令通道 / 自动路径 | 跨会话 | 是 | B-H16（正常退出后 ps 零命中；SIGKILL main 后 runtime 在 socket 关事件内退出，不等下次启动） |
| pi 进程 | main 正常退出 / 崩溃 | 杀：main 关写端（正常 end / 崩溃内核关）→ holder EOF → SIGTERM pi → pi 自清 detached 子进程 → 快照后代清扫 | 命令通道 / 自动路径 | 跨会话 | 是 | B-H17（两种退出方式后 ps 零命中，含 pi 派生的后台 bash 任务） |
| holder 进程 | main 正常退出 / 崩溃 | 杀：同上 EOF → 收全部 pi → 自退 → pid 文件删除 | 命令通道 / 自动路径 | 跨会话 | 是 | B-H18（两种方式后 holder 零命中、 pid 文件不存在） |
| runtime 进程 | 升级（兼容支，能力表 true） | 杀：before-quit 只 stop() runtime 树；新 runtime 由新 main 派生 | 命令通道 | 跨会话 | 是 | B-H19（旧 runtime 死、新 runtime pid 不同且 hello 成功） |
| pi 进程 | 升级 | 存活：holder 渡口模式，pi pid 不变，stdin 不关，任务继续；渡口期间输出入缓冲，接管后续读 | 命令通道 | 跨会话 | 是 | B-H20（升级前后 pi pid 相同、接管后收到全部缓冲帧） |
| holder 进程 | 升级 | 存活到新 main 接管：normal → ferry → normal（接管连接 = 新生命线）；脚本退出致 EOF 时已有接管 → 忽略 | 命令通道 | 跨会话 | 是 | B-H21（状态迁移三步可从 pid 文件与 holder 日志复核；ack 后脚本退出不致 pi 死） |

表 5 执行层保护范围（对象：渡口标记、 pid 文件、 bundle 身份、缓冲、 socket、单消费者；「保护」列为是的行必须引用 case）

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| 渡口状态标记 | 非升级流程试图置渡口：runtime 或被委托进程（pi 内 bash 工具）经 socket 发 `enter-ferry`；或直接写 pid 文件伪造 mode = ferry | holder 只认 stdin 管道里的控制行（写端 fd 只在 main 与升级脚本手中）；socket 上无 `enter-ferry` 帧，holder 回 `error { code: HOLDER_UNKNOWN_FRAME }`；伪造的 pid 文件在握手时与 holder 自报状态不一致 → 按 stale 处置 | 命令通道 | 跨会话 | 是 | B-H22（socket 发 enter-ferry 被拒；伪造 pid 文件后启动走 stale 杀光而非接管） |
| pid 文件 | 被改写（内容 / 删除 / 权限放宽） | 新 main 只把 pid 文件当连接提示：connect + hello 自报状态是事实源；文件被删 = 当无 holder → 全新启动（若有活 holder，其 socket 仍可被 runtime 连上 → hello 发现非法第二消费者 → 报错）；权限放宽由 holder 每次 rename 重置 0600 | 自动路径 | 跨会话 | 是 | B-H23（删 pid 文件后启动全新；伪造 mode = ferry 但 update-result 无 done → 杀光） |
| bundle 身份（异常渡口） | 新 main 的 app 版本 ≠ 渡口记录的 toAppVersion，或 pi 二进制 sha256 ≠ 记录值（回滚 / 渡口窗口内启动了旧版 / 不同 pi 版本） | holder 拒绝 attach → 杀光 → 自退；main 记 COMPAT_FERRY_REJECTED:<reason>，通知用户，全新启动；不接管、不猜 | 命令通道 | 跨会话 | 是 | B-H24（两变体各一：版本不等 / sha 不等） |
| holder 缓冲 | 单实例未消费字节超过 HOLDER_BUFFER_MAX_BYTES（64 MiB） | 暂停读该 pi 的 stdout（pi 自带背压阻塞输出），`paused` 随 hello / attach-ok 上报；不丢字节、不杀 pi、不定时；消费方 checkpoint 推进后恢复读 | 自动路径 | 跨会话 | 是 | B-H4（溢出显式：paused = true、 pi 写阻塞、消费后恢复且字节序完整） |
| 同一 pi 实例的消费者 | 第二个 runtime 连接对已在 attached 的实例 resume | holder 回 `error { code: HOLDER_INSTANCE_BUSY }`；不双发 | 命令通道 | 同会话 | 是 | B-H25（第二消费者被拒，首消费者帧流不受影响） |
| runtime 与 holder 的连接 | socket close（holder 死 / 被杀 / socket 文件被删后续新连接失败） | runtime 视为致命：广播 runtime-failed 后退出（不做第二消费者、不重连、不定时）；holder 死 ⇒ pi 收 EOF ⇒ reaper 兜底；socket 文件被删 = 新连接 HOLDER_SOCKET_UNAVAILABLE 显式失败，用户重启 | 自动路径 | 同会话 | 是 | B-H26（kill holder 后 runtime 退出、 pi 被 reap；删 socket 文件后新 resume 显式报错） |
| 残留 holder（上次 main 崩溃后仍在 shutting-down / pi 挂起） | 新 main 启动时 connect 成功但状态非 ferry，或 ferry 但本启动无升级凭 | ps 身份门核对后 SIGKILL holder 与其记录的 pi pid；等 socket 关（事件）；再派生新 holder；不等待、不定时 | 自动路径 | 跨会话 | 是 | B-H27（构造挂起的 holder 后启动：被杀光、新 holder 起来、 socket 关事件驱动） |
| 升级脚本 fd 3 | 脚本内长命子命令未关 fd 3（未来改脚本引入） | 脚本模板约定长命子命令 `3<&-`；静态检查：模板内 `&`后台命令与 `open` 均带 `3<&-` | 自动路径 | 跨会话 | 是 | B-H28（模板静态断言；探针复现未关 fd 3 → 永不 EOF 的反例） |

表 6 跨平台端口与升级脚本保护（第三簇；对象：linux 升级脚本 PID 等待、三端口工厂、能力表派生、散点收进。「保护」列为是的行必须引用 case）：

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| linux 升级脚本 PID 等待 | 父进程 N 秒未退出（旧形态：120 × 0.5s 计数到即 `fail "app still running"`） | 超时放弃升级 | 自动路径 | 跨会话 | 是 | B-H29（模板静态断言：循环体与 mac S0b 同形，无计数 / `-gt` / `timeout` / `app still running`）、 B-H30（行为：父进程存活期间持续等待不写 failed，父进程退出后走到 done） |
| 三端口工厂（ProcessTreeOps / IpcEndpoint / FsSemantics） | 端口实现文件之外出现 `process.platform` 条件分支（holder / update / supervisor / infra 内新增散点） | 门禁红：pre-commit 拒绝提交 | 自动路径 | 跨会话 | 是 | B-P9（允许清单含端口文件与工厂文件、不含整目录放行； orchestrator.ts 注入分支 → exit 1，端口文件同形态 → exit 0） |
| 能力表 `COMPATIBLE_RESTART_CAPABILITIES` | 值被手写改写（对象字面量 / 展开覆盖替换派生调用）绕过派生 | 派生函数仍是唯一产出方：静态断言红 | 自动路径 | 跨会话 | 是 | B-P8（定义必须是派生调用表达式；三平台取值与收进前手写表逐项相等） |
| 三端口的现有散点（process-control / port-discoverer / windows-process / subagent-control paths） | 收进端口实现（纯重构） | 行为不变：既有测试套件仍绿 + 同输入对拍 | 自动路径 | 跨会话 | 是 | B-P2（进程树：后代枚举 / 树杀 / 安全杀与收进前一致）、 B-P4（IPC：路径字串与长度门禁逐字不变）、 B-P8（FsSemantics：能力表取值与手写表相等） |
| 能力表派生规则 | `deriveFsSemantics(platform)` 的平台事实位任一被改写（翻 true / 翻 false 的前置）——第四簇（P17）起公式改锚新事实位 `piOutsideBundle`（pi 运行文件位于数据目录 runtime-cache、升级零接触）：分发解耦落地后三平台设计层 true，已由 CI 探针实证（run 46599981808，A37）；`runningBinarySurvivesRename` / `fileLockBlocksReplace` / 挂载语义不再约束 pi（pi 不在 bundle），降为升级脚本自身换装的回滚设计输入；windows 的 `supportsFdInheritance=false` 等端口差异仍由 `ProcessTreeOps` / `IpcEndpoint` 端口吸收，不进能力表公式 | 改派生规则而非改表 | 自动路径 | 跨会话 | 是 | B-P5（mac 四项 true → keepsPiAlive true——分发解耦前档案）、 B-P6（win32 因 fileLockBlocksReplace → false——分发解耦前档案）、 B-P7（linux 因 runningBinarySurvivesRename=false（挂载随主进程退出卸载的实证，见事实核查文档）→ false——分发解耦前档案）、 B-PD8（分发解耦后 piOutsideBundle 三平台 true → 能力表三平台 true；CI 探针已实证 true，见事实核查文档；执行层未绑定时 keepsPiAlive 仍为 false） |

表 7 pi 分发保护（第五簇；对象：registry 探测结果与下载顺序表。「保护」列为是的行必须引用 case）：

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| registry 探测结果 | 探测落盘翻转进程级下载偏好（探测失败改写既有下载偏好 / 引擎 flag） | pi 平台包下载 | 自动路径 | 跨会话 | 是 | B-PD11（探测失败后既有下载偏好不变——disableFlagPersistence 语义，探测不落盘偏好、无结果缓存） |

## 验收是什么

本次验收的重点：包含判定器每条规则正反各一（含 X12 归位的 status 枚举两向，B-C10 / T3）与越界关键词全部 undecidable（B-J6 / B-J7）；哈希快速通道与规范化稳定性（T1 / B-J8）；产出点断言 fail-fast 与消费侧 schema 驱动等价（B-S2 / B-S3）；判定器自测试与穷举真值一致（B-J9）；非兼容判定下拒绝走兼容支（B-D1 / B-D3）；manifest 缺 `compat` 的向后兼容处置（B-D4 / T15）；保护范围取自锚定校验后的 git 对象、工作区改写被拒（B-C8 / B-C9 / B-C19）；no-schema 的三阶段门禁（PR 拦 B-C14 / 解除 B-C15 / release 红 B-C17）；链式聚合每环 git 现算（B-C11 / B-C12 / B-C13）；裁决回写的三组——PR 门禁进 CI（B-C16）、弹框三态标注与能力表误开保护（B-D8 / B-D9 / B-D10 / B-D11）、崩溃语义 12 行逐进程（B-H10–B-H21）。执行层重点：接管不丢消息（B-H3，旧 runtime 死前 pi 写 N 帧，接管后恰好一次按序收到）与缓冲溢出显式失败不丢不杀（B-H4）；生命线四场景探针（B-H10–B-H21 复用探针 fixture）；bundle 换名下惰性读（B-H6）；能力表 false 平台走全量重启（B-D6 / B-D9 在 win32 / linux 的取值；分发解耦落地前的档案——第四簇起能力表三平台设计层 true，B-PD8）。第三簇重点：linux 升级脚本无上限（B-H29 / B-H30）；三端口实现选择正确（B-P1 / B-P3）与行为同收进前一致（B-P2 / B-P4 / B-P8）；派生规则三平台各一（B-P5 mac true / B-P6 win32 因文件锁 false / B-P7 linux 因挂载 false——分发解耦前档案）；门禁允许清单收窄与端口文件入白名单（B-P9）。第四簇重点：pi 分发解耦——平台包直链可达与 SRI 双源校验（B-PD1）、幂等下载正反（B-PD2 / B-PD3）、损坏显式失败不落 runtime-cache（B-PD4）、预下载失败落首启引导显式上报不自动重试（B-PD5）、 manifest pi 资产锚定正反（B-PD6）、 `find-pi-executable` 查找链切换与 PATH 回退（B-PD7）、能力表派生改锚 piOutsideBundle 三平台 true 且预期列标明设计层 / 运行层分界（B-PD8）、 T13 收窄后的升级处置分流（B-PD9）。第五簇重点：registry 源选择——auto 无代理并行探测可达者排前与回退（B-PD10）、探测不翻转既有下载偏好（B-PD11）。验收判据 = acceptance.md 的实机 case 全绿。

## 树形拆分

任务根：
- scripts/compat/
- scripts/probe-platform/
- .changeset/
- pnpm-lock.yaml
- docs/testing/domain-slices/
- scripts/pi-dist/
- scripts/generate-manifest.sh
- scripts/preflight-check.sh
- scripts/postbuild-validate.sh
- scripts/verify-plugin-e2e.sh
- packages/extension-protocol/src/
- packages/extension-protocol/package.json
- packages/shared/src/
- packages/core/src/
- packages/subagent-core/src/
- packages/zcode-session-source/src/
- extensions/shared/
- extensions/universal/
- extensions/taiji/
- apps/electron/main/update/
- apps/electron/main/holder/
- apps/electron/main/supervisor/
- apps/electron/main/utils/
- .githooks/install-hooks.sh
- docs/ARCHITECTURE.md
- apps/electron/main/main.ts
- apps/electron/main/interfaces.ts
- apps/electron/main/release-checker.ts
- apps/electron/main/gateway/update-handlers.ts
- apps/electron/main/test/
- apps/electron/main/vitest.config.ts
- apps/electron/tsconfig.json
- apps/electron/scripts/dev-instance-lib.mjs
- apps/electron/scripts/dev-instance.mjs
- apps/electron/scripts/__tests__/
- apps/electron/preload/
- apps/electron/package.json
- apps/electron/vite.config.main.ts
- apps/electron/vite.config.holder.ts
- apps/electron/tsconfig.holder.json
- apps/electron/electron-builder.yml
- 装配器 bundle-extensions 入口脚本
- packages/runtime/src/
- packages/renderer/src/components/sidebar/UpdateButton.vue
- packages/renderer/src/components/settings/UpdateCheckCard.vue
- packages/renderer/src/components/shell/
- packages/renderer/src/App.vue
- packages/renderer/src/composables/features/settings/
- packages/renderer/src/composables/shell/
- packages/renderer/src/lib/ipc.ts
- packages/renderer/src/__tests__/
- packages/renderer/src/i18n/locales/
- packages/ui/src/locale/
- .github/workflows/
- docs/independent-update/
- docs/architecture/
- docs/adr/decisions.md
- docs/testing/e2e-map.json
- docs/constraints.json
- docs/TROUBLESHOOTING.md
- AGENTS.md
- apps/electron/main/supervisor/process-tree/（三端口之 ProcessTreeOps；已在 supervisor/ 根内，单列明示）
- packages/runtime/src/infra/subagent-control/endpoint/（三端口之 IpcEndpoint；已在 packages/runtime/src/ 根内，单列明示）
- packages/shared/src/fs-semantics.ts（三端口之 FsSemantics 与派生能力表；已在 packages/shared/src/ 根内，单列明示）
- .githooks/check_platform_divergences.py
- .githooks/check_spawn_env_boundary.py
- scripts/check-session-hidden-surface.mjs

禁改路径（判定机制各枝不得触碰；其中标「holder 枝专属」的路径归执行层，只有 holder 枝可改——第一簇列为禁改的执行层路径已随本簇解禁进任务根）：
- apps/electron/main/update 目录里的 orchestrator.ts（纯逻辑编排器；兼容支接缝只在 gateway handler 层与 platform-updater 注入点，不改 installUpdate 签名）
- packages/pi-rpc/src/（pi 词汇合法持有点：判定器只读不写；`PI_EVENT_NAMES` 来源是 packages/runtime/src/infra/pi 目录里的 pi-protocol.ts，holder 枝只在其中加 checkpoint 边界判定，不改名不扩词表）
- docs/pi-semantics.json（既有 pi 语义登记，本设计不改其内容；pi 版本门禁仍由 scripts/check-pi-semantics.mjs 独立执行）
- node_modules/@earendil-works/pi-coding-agent/（上游 pi 实装，[MANDATORY] 不改不 fork；本簇全部 pi 语义断言以 dist 编译 JS 为准）

| 枝名 | 目标 | 依赖 | case |
|---|---|---|---|
| contracts | 契约 schema 文件（见 packages/extension-protocol/src/contracts 目录下的单面文件:1，一文件一面；文件名安全编码、索引键为原始 customType；首批优先 = 当前后台通知相关 customType：subagent-bg-notify / managed-session-notify / workflow-result，枝末覆盖全部生产 customType；canvas 无 customType，不建 schema）+ `CONTRACTS` 索引（唯一登记处，每面 `producerSchema` = 当前写侧输出集 / `schema` = 消费侧接受集，消费侧派发表与判定器面枚举同源）+ `assertDetails` 产出点断言（delivery-port `deliver` 单一入口包装 + notifier 产出侧 `satisfies`）+ 消费侧 schema 驱动改造（`parseBgNotifyDetails` 先 schema 准入 / legacy 归一，再保留确定性 projector；`COMPLETE_NOTIFY_CUSTOM_TYPES` 从 `CONTRACTS.isCompleteNotify` 派生；batch 部分非法过滤与属性顺序不变）；extension-protocol 声明 typebox 依赖 | trunk | B-S1,B-S2,B-S3,B-S4 |
| judge | 规范化哈希（ scripts/compat/canonical.mjs  单一实现）+ 包含判定器规则表与越界关键词清单 + 自测试（变异矩阵 × 等价类枚举，与 typebox `Value.Check` 真值对拍）+ `faces` 面枚举 + `judge --pr` 面扫描 + pi 版本规则 + 链式聚合 + `manifest` 写入（含 `chain[]` / `faces[]`）+ 锚定校验调用；bg-notify 10 处改动模拟改动集 fixture | trunk, contracts | T1,T2,T3,T4,T5,T6,T13,T15,T16,T17,B-J1,B-J2,B-J3,B-J4,B-J5,B-J6,B-J7,B-J8,B-J9,B-J10,B-C1,B-C2,B-C10,B-C11,B-C12,B-C13,B-C19 |
| pipeline | CI 接入： release.yml 判定步骤（支持范围内多 from-tag、锚定校验、写 compat、 undecidable / no-schema 红灯）；PR 门禁接线（`judge --pr`：pr-cr-fix 终局 gate 一行调用 + ci.yml PR job 同跑 + `fetch-depth: 0`）；compat 到达 main 的三处接入（release-checker 惰性条件 / manifest 解析 / `buildLatestReleaseInfo` 显式字段表）；判定器静态扫描；e2e-map / constraints 登记 | trunk, judge | B-C5,B-C6,B-C7,B-C8,B-C9,B-C14,B-C15,B-C16,B-C17 |
| dialog | 升级时消费：`LatestReleaseInfo.compat` 类型、 main 分支选择与兼容支接缝、 renderer 两处确认对话框（侧栏 `UpdateButton.vue` + 设置页 `UpdateCheckCard.vue`）分支文案（zh-CN / en-US，非兼容变体两处同改）、「是否中断 pi」三态标注（能力表 ∧ 执行层已绑定 ⇒ keepsPiAlive：shared 纯函数 + preload 只读通道，文案 key 两组同改） | trunk, judge | B-D1,B-D2,B-D3,B-D4,B-D5,B-D6,B-D7,B-D8,B-D9,B-D10,B-D11 |
| platform-ports | 三端口（前置枝，纯重构，行为不变；P15）： packages/shared/src/fs-semantics.ts （`FsSemantics` 接口 + `deriveFsSemantics(platform)` + `deriveCompatRestartCapabilities(fs)`；`COMPATIBLE_RESTART_CAPABILITIES` 改为派生产物，导出形状 `Readonly<Record<Platform, boolean>>` 不变，dialog 枝消费点零改动）；见 apps/electron/main/supervisor/process-tree/index.ts:1（`ProcessTreeOps` 接口、 posix / windows 两实现——` windows-process.ts` 的 `terminateWindowsProcessTree` 与  apps/electron/main/supervisor/port-discoverer.ts  的 `isSafeToKill` 并入——工厂 `createProcessTreeOps`）；见 packages/runtime/src/infra/subagent-control/endpoint/index.ts:1（`IpcEndpoint` 接口、 unixSocket / namedPipe 两实现、工厂 `createIpcEndpoint`）；散点收进（见 apps/electron/main/supervisor/process-control.ts:554 / :575 / :613 与 apps/electron/main/supervisor/port-discoverer.ts:81–83 / :157–160 与 packages/runtime/src/infra/subagent-control/paths.ts:50 / :64），调用方只持端口；门禁： .githooks/check_platform_divergences.py  允许清单两条整目录放行收窄为端口实现文件 + `createPlatformUpdater` 工厂，新增端口文件条目； constraints.json 登记端口工厂唯一持有点约束；语义登记 docs/architecture/cross-platform-divergences.md「七、进程 / 环境 / 更新」节续接；接口定义见接口文档「跨平台端口」章 | trunk | B-P1,B-P2,B-P3,B-P4,B-P5,B-P6,B-P7,B-P8,B-P9 |
| pi-dist | pi 分发解耦（第四、五簇，P17–P20）：平台包发布流程（CI 下载上游 tar.gz → SHA256SUMS 验签 → 重打包 `@zhushanwen/pi-binary-<platform>-<arch>` → npm publish，脚本落 `scripts/pi-dist/`）；幂等下载模块（先查 `runtime-cache/pi-<版本>/` 已存在且校验通过 → 跳过；版本不符 → 下载新版本、旧版本目录保留；integrity 不符 → 显式失败不落 runtime-cache）；registry 源顺序解析 `resolveRegistryOrder`（source-resolver 同构决策表，落 apps/electron/main/update 目录:1 下载模块旁，P20）；安装器预下载 + 首启引导（在线安装包预下载为主，失败标记 → 首启引导显式上报、人工重试，无自动重试退避——ADR-0190；离线安装包只有首启引导形态）；manifest `piVersion` + `piAssets` 锚定（anchor-verify 扩 pi 资产校验）；runtime-cache 布局与多版本清理（保留当前 + 上一版本）；`find-pi-executable` packaged 查找链改 runtime-cache 优先 → PATH 回退；能力表派生公式改锚 `piOutsideBundle`（三平台设计层 true，已由 CI 探针实证，A37）；electron-builder 卸下 pi 二进制 extraResources（P19：extensions 留 bundle 不动） | trunk, judge（manifest 锚定格式先行） | B-PD1,B-PD2,B-PD3,B-PD4,B-PD5,B-PD6,B-PD7,B-PD8,B-PD9,B-PD10,B-PD11 |
| holder | 执行层（E1），只消费 `platform-ports` 枝的三端口、不直接写 `process.platform`：apps/electron/main/holder 目录:1（holder 进程入口 ` index.ts` 打包为  packages/create-taiji-plugin/src/index.cjs 、状态机、环形缓冲、 socket 协议、 pid 文件）；main 侧 holder supervisor（spawn / 生命线 / before-quit 收尾 / 渡口写入 / 启动期残留处置）；runtime 侧  packages/runtime/src/infra/pi/rpc-client.ts  spawn 与 stdio 改经 socket、  packages/runtime/src/services/startup-reattach.ts  restore 先查 holder、 ` index.ts` 补 IPC disconnect → shutdown；` subagent-control/paths.ts` 去 pid（改调 `addressFor(dataDir, 'subagent-control')`）； apps/electron/main/update/platform-updater.ts  stdio[3] 注入点； apps/electron/main/update/updater-script.ts  mac 段 S5 `open 3<&-` + S5b 轮读 ack 标志文件、 linux 段 PID 等待删 60s 计数上限（U21，与 mac S0b 同形）； electron-builder.yml 增加 pi-holder 产物；constraints / e2e-map / TROUBLESHOOTING 登记 | trunk, dialog（keepsPiAlive 消费能力表）, platform-ports（只消费端口）, pi-dist（pi spawn 路径指向 runtime-cache） | B-H1,B-H2,B-H3,B-H4,B-H5,B-H6,B-H7,B-H8,B-H9,B-H10,B-H11,B-H12,B-H13,B-H14,B-H15,B-H16,B-H17,B-H18,B-H19,B-H20,B-H21,B-H22,B-H23,B-H24,B-H25,B-H26,B-H27,B-H28,B-H29,B-H30 |
| docs | 文档同步：契约 schema 单一事实源与产出点断言进 docs/architecture 与 AGENTS.md 文档索引、 constraints.json 登记产出点断言约束、 docs/adr/decisions.md 登记契约 schema 决策；`$v` 恢复路径首次启用时另立 ADR（本簇不立） | trunk, contracts | 不可机验：文档同步由收尾盘点核对（dev-flow D4 第 5 步承接），不是交付物行为 |

## 非功能设计

| 项 | 类别 | 不做会怎样 | 预计多久出问题 |
|---|---|---|---|
| 判定是不可变输入（git 对象中的 schema 文件 + pi 版本号）的纯函数，同一输入两次判定字节相同 | 可靠性 | 同一 PR 两次判定不同，manifest 记录的 `faces[]` 哈希不可复核 | 首次复核即出现 |
| 失败显式：判定输入缺失（索引不可加载、 schema 文件缺、 pi 版本不可读）或越界（undecidable 关键词）一律非零退出且不产出档位，不补默认值不猜 | 可靠性 | 静默降级（来源 03 文件 §四 结构事实 3：字段丢、不崩不报错）在 release 门禁重现 | 首个带越界关键词的 schema |
| schema 规范化序列化稳定性（键序）：哈希快速通道依赖规范化算法不变——对象键按 Unicode 码点升序递归排序、数组保序、紧凑 `JSON.stringify`、 sha1；算法写死在  scripts/compat/canonical.mjs  单一实现并带 `canonicalVersion: 1` 写入 manifest 顶层；算法一变，历史哈希全部不可比 | 可靠性 | 同一 schema 两次导出哈希不同 → 快速通道失效退化为全量判定（结论仍正确但 release 耗时上升）；或算法漂移使 manifest 记录的 `faces[].fromHash / toHash` 跨版本不可比，复核「为什么 v1→v4 不兼容」失去锚点 | 首次改动序列化实现或 typebox 升级改变 schema 对象形态时 |
| 产出点断言零静默：`assertDetails` 失败即 throw、不写入 session、不降级为无 details 发送（ADR-0122 ⑧ 失败显式上报） | 可靠性 | 越界值写入 session，被新 runtime 拒收或被旧 runtime 剥离，通知静默丢失 | 首个产出侧类型漂移 |
| 判定器可判定子集显式：越界关键词清单是接口的一部分，清单外关键词出现一律 undecidable，不是 compatible | 业务安全 | pattern 等被当作恒真放行，漏判不兼容 | 首个带 pattern / format 的契约 schema |
| manifest `compat` 字段的格式演进：带版本字段 `schemaVersion`（三态格式自本设计首次发布起即为版本 1，此前无 compat 字段落盘）与 `canonicalVersion`，读侧兼容读旧格式（缺 compat ⇒ 走不兼容分支）；不迁移旧 manifest（旧 release 产物不可变），重建代价 = 带 compat 的首个 release 之前的所有 from 版本在支持范围内只能缺锚跳过、不入 entries，升级时走不兼容分支，用户升级一次后即进入有 compat 的版本链；链式聚合的历史环随每次 release 自动累积，无需回填 | 可靠性 | 升级时读到旧格式 manifest 崩溃或误判兼容 | 首个带 compat 的 release 发布当天 |
| 升级时分支选择与 pi 进程零耦合：分支选择只读 manifest 与当前版本号，不探测进程、不设等待窗 | 可靠性 | 分支选择引入探测 / 等待逻辑，违反 ADR-0190 与 ADR-0122；执行层落地后两处判定分叉 | 执行层落地第一天 |
| holder 生死判定零墙钟：holder / main / runtime 任何一方不得以时间判定对端死亡；判据只有 stdin EOF、 socket close、 pi exit、 IPC disconnect 四类事件；唯一循环等待（升级脚本轮读 ack 标志文件，无上限不判死）与升级脚本 PID 等待同口径——mac S0b 已无上限，linux 60s 计数按 U21 删除（B-H29 / B-H30） | 可靠性 | 引入心跳 / 超时即回潮 ADR-0190 已退役机制（PingProbe / 静默判死），且渡口窗口长短不定时（取决于 dmg 解包速度），任何固定阈值都会误杀 | 首次有人在渡口等待里加「N 秒没接管就杀」 |
| 缓冲有界且零丢失：每实例 64 MiB 环形缓冲，溢出走 pi 自带背压（暂停读 stdout）而非丢字节；消费方 ack / checkpoint 推进才裁剪；接回重放从 checkpoint 恰好一次 | 可靠性 | 静默丢帧 = 对话流与 session 文件不一致（live ≡ reload 被破）；无界缓冲 = runtime 长期不在时内存无限增长 | 首次 runtime 崩溃后用户长时间不点重试 |
| 渡口标记与 pid 文件不可伪造：渡口只经 main 专属 stdin 管道置位（写端 fd 只在 main 与升级脚本手中）；pid 文件只当连接提示，处置以 holder 自报状态 / ps 身份门为准；bundle 身份比对在 holder 内存 | 业务安全 | 被委托进程（pi 内 bash 工具）误写 run 目录即触发误接管或误保活 | 首次 agent 命令清理 `~/.taiji/run/` |
| 正典退出不退化：正常退出路径 main await holder exit（与现状 await runtime exit 同形）；pi 收 SIGTERM 而非 EOF（EOF 路径不清 pi 的 detached 子进程）；pi 挂起不退时 app 退出挂起由用户强制退出收终，下次启动残留处置兼底（表 5） | 可靠性 | 正常退出留下后台 bash 任务孤儿（现状 SIGKILL 整树不会） | 首次有扩展在 dispose 里 await 外部进程 |
| 能力表由 FsSemantics 派生，不手写（P15）：改值前置 = 同一 PR 绑定执行层（B-D11）且改的是派生规则里的平台事实位；win32 / linux 的 false 各附具体无解项（S8 文件锁 A12 / AppImage 挂载随主进程退出 A27）与解封路径（staged pi runtime cache）；派生函数是唯一产出方（B-P8） | 业务安全 | 手写布尔表绕过派生 = 每个 false 失去可追溯的 OS 语义事实，翻 true 时无人能说出改的是哪条事实；平台无解却标 true = 升级时安装器失败（win）或 pi SIGBUS（linux） | 首次在 win / linux 把表改 true |
| 端口工厂唯一 switch 持有点 | 业务安全 | 散点 `if (process.platform)` 回潮：holder 枝再写 6–10 处分叉，与 process-control / paths 的现有分叉形成三处平行实现，改一处漏两处（A 类策略接口 `createPlatformUpdater` 证明仓内知道这个形态，B / C / D 类历史上只是没触发「该抽了」的信号） | holder 枝落地第一天（B-P9 门禁红即信号） |
| linux 升级脚本等待无上限（与 mac 同形） | 可靠性 | 父进程退出慢于 60s（如 pi 挂起致 before-quit 链等待）时升级被脚本放弃并写 failed——ADR-0190「等待 N 时间就放弃」禁令的存量漏项（mac 已删，linux 未同步） | 首次 before-quit 链因 holder 收尾超过 60s（B-H29 / B-H30） |
| runtime-cache 多版本共存与清理：`<dataDir>/runtime-cache/pi-<版本>/` 按版本目录共存（旧版本保留利于回滚与升级零接触）；清理策略 = 保留当前 + 上一版本、删除更旧（与 workspace `.pi-binary-cache` 同策略，69MB/版本）；触发时机 = 下载新版本成功后（P18） | 可靠性 | 磁盘无界增长（每个 pi 版本 ~69MB 累积） | 数个 pi 版本 bump 后（69MB/版本累积）；清理在每次下载新版本成功后触发 |

### 显式不做

| 项 | 理由 | 题目提及 | 重审触发 |
|---|---|---|---|
| N1 不做跨版本长期共存（旧 pi 接回后长期沿用旧 extension）、不做非兼容支新机制 | 题目原句「这样比较简单，不做过于复杂的兼容和风险。」——非兼容支完全走现状全量退出路径，零新机制 | 是（题目明确不做） | 执行层设计时若接回场景需要旧 extension 长期存活 |
| N2 设计阶段已完成，按 U27 / P21 进入实现阶段 | 题目原句「只做到设计完成即可」由 U27「可以，先做探针。探明之后如果有问题我们再讨论，如果没问题，直接进开发」续接；设计边界已解除，实现按树形拆分逐枝交付 | 是（U9 原设计边界；U27 已授权解除） | 用户再次明确暂停或改变实现范围时 |
| N3 不做 subagent 调研 | 题目原句「不需要做 subagent 调研吧，你自己大概看看是不是就齐了？」——tree-plant 内置的 D1 / D2 派发不属调研 | 是（题目明确不做） | 随 N2 一并失效（进入实施时重审） |
| `$v` 恢复路径 | `$v` 版本化解释器已删除为判定前提（U17：判定基于真实逻辑而非版本号）；只在包含判定判 incompatible 且产品决定仍走兼容支时才启用——新读侧内嵌旧 schema 解析分支、记录带 `$v` 路由。它是非兼容发生后的处置手段，不是判定依据；本设计不实现，首次启用时登记 ADR | 否 | 第一次出现「判 incompatible 但产品决定仍走兼容支」的裁决 |
| jsound 交叉验证 | 语义与判定器一致（`P ∧ ¬C` UNSAT）且覆盖关键词更广，但为研究原型（论据 X16）；本仓契约面全在判定器可判定子集内，自测试已与 typebox 穷举真值对拍 | 否 | 判定器自测试（B-J9）出现与穷举真值不一致 |
| 判定器扩展到 pattern / format 的正则包含判定 | ECMA 正则含回溯引用时包含关系不可判定；本仓契约面无 pattern / format，出现即 undecidable 红灯 | 否 | 首个带 pattern / format 的契约 schema 出现（undecidable 红灯即信号） |
| 下行 RPC 命令 payload 的 schema 化 | 本簇盘点完成：runtime 对 pi 的 RPC 命令 type 共 17 种在用（get_state / get_entries / prompt / switch_session / set_model / bash / set_thinking_level / get_session_stats / get_commands / abort_bash / steer / set_session_name / get_available_models / follow_up / get_available_thinking_levels / clear_queue / abort），全部落在 pi 自有联合 `RpcCommand`（pi 上游 dist 的 RPC 类型文件，位于 node_modules 内pi 上游的 RPC 类型声明文件:14`，34 种 type）与 `RpcExtensionUIRequest`（:406）之内，taiji 自有下行类型为零；该面无需单面 schema（T13 已随分发解耦收窄为 pi 独立升级支，原「版本不等 ⇒ incompatible」规则退役）：pi 版本契约的承载点 = C-proc-08 四包版本门禁 + `  docs/pi-semantics.json  verifiedWith 探针 + manifest `piVersion` / `piAssets` 锚定 | 否 | taiji 首次引入自有下行 RPC 命令 type（当前为零），或 pi 侧联合不再由发布组合验证覆盖 |
| 工具产出 `details` 的 schema 化（`AgentToolResult.details`，renderer `ToolRow` 直读，事实 D4） | 按工具名键控的契约面，盘点与键名规则待做；本簇只覆盖 customType 键控的面 | 否 | 首次出现旧 pi 工具结果被新 renderer 误读的 bug |
| 消费侧手写解析器的定理证明（LemmaScript 路线） | schema 驱动后接受集构造性等于 schema，无需证明；若选择保留手写 writer 则用穷举等价测试（契约集 ⊆ 手写接受集） | 否 | 选择保留手写 writer 且等价类规模超出可枚举范围 |
| 兼容支在 Windows 的可用性 | Windows 运行中 exe 被锁定（事实 A12）无法原地替换：保 pi 存活与换 bundle 物理冲突，本簇不解；能力表 win32 = false（P7），兼容升级回落全量重启（B-D6 / B-D9）；解封路径 = 把 pi 二进制 + 资源 + builtin extensions 复制到 `<dataDir>/pi-runtime/<bundle 哈希>/` 运行（staged runtime cache，使 pi 不占安装目录文件锁）+ 锁文件盘点，需 Windows 真机实证。第四簇更新（P17）：解封路径随分发解耦落地——pi 二进制移出 bundle（平台 npm 包分发，落 runtime-cache），升级对 pi 运行文件零接触；CI 探针已实证 Windows 安装窗口内数据目录子进程存活（W1 / W4，A37），执行层绑定与真实升级联调仍属实现阶段验收 | 否 | 实现阶段做 Windows 真实升级联调（含执行层绑定与锁清单复核） |
| 兼容支在 Linux 的可用性（AppImage 形态） | 挂载生命周期绑定主进程而非文件（事实 A27，上游源码实证，本机无法复核）：main 退出 → keepalive 管道断裂 → FUSE 会话 SIGTERM → `umount2(MNT_DETACH)` 惰性卸载，保活 pi 的未驻留代码页 fault SIGBUS 风险与路径惰性读 ENOENT 同时出现；「保留旧文件」类手段（mac 的 .old 保留）全部无效——文件 rename / unlink 对活挂载无害，致死点唯一 = 主进程退出。linux 唯一发布形态 = AppImage x64（A28），无「换形态即有解」的现行出口；deb / rpm 升级语义与 mac S4 同构（A29）但未发布且无 self-update 通道。能力表 linux = false（P7 → P14 维持）；解封路径 = staged runtime cache（holder + pi 二进制 + 资源 spawn 时落 dataDir，脱离挂载点；`PI_PACKAGE_DIR` 只重定向资源读不解代码页 mmap，A30——配套不是替代）。第四簇更新（P17）：分发解耦即解封路径本体——pi 二进制经平台 npm 包落数据目录 runtime-cache（脱离挂载点），theme / export-html 资源随包同构落位；翻 true 前置 = pi-dist 枝落地 + 同 PR 绑定执行层（B-D11）；CI 探针已实证 Linux AppImage 主进程退出后数据目录子进程存活且资源可读、 FUSE 挂载点消失（L1 / L2 / L3，A37）；A27 的 AppImage 内代码页 fault 形态仍保留 C 级收尾，不由本探针直接验证 | 否（U21 只免除 Linux 真机探针「linux 探针先不做，我们没有这个条件。可以先搜索调研下。」，调研已完成；不免除兼容支本身） | 调研「翻 true 条件清单」：① pi-dist 枝落地（pi 二进制 + theme + export-html 经平台 npm 包落 runtime-cache，`getPackageDir` 全部消费面同构覆盖，升级窗口内旧版本目录不动）；② CI 探针已覆盖（L1–L5，A37）：主进程 SIGKILL 后数据目录子进程存活并读取资源、 runtime-cache 布局与 pi RPC / HTML 导出、 AppImage 卸载、 EOF / SIGTERM / 孤儿与进程树；A27 的 AppImage 内代码页 fault 形态仍保留 C 级收尾，不声称由本探针直接验证；③ deb / rpm 若上马另计（S5 同构 mac 有解，需挂接 apt / dnf 调度点） |
| 跨进程 fd 传递（SCM_RIGHTS）接回 | 候选 E3：升级路径 A6 无善终窗、 Windows 无 SCM_RIGHTS、新 runtime 在旧 runtime 死时不存在（方案对比表 2） | 否 | pi 换为可善终的优雅停止协议且仅支持 POSIX |
| holder socket 鉴权 token | 同用户信任边界内不设防（ADR-0122 ⑩）；main 专属操作靠通道物理隔离（stdin 管道写端只在 main 与升级脚本手中）；socket 上的 attach 靠 bundle 身份比对 + 单实例锁 | 否 | 出现跨用户共享 dataDir 的部署形态 |
| GitCode release 双传（分发路线 ②） | GitCode release 附件无成熟实例（15+ 仓库探测无一带附件、换域代理 404，事实 A35）、无 gh CLI 级工具链（上传 = access_token + 华为 OBS 两步流自实现）；「国内直连」卖点已被路线 ①b 的 npmmirror 自动同步覆盖（事实 A31 / A33）；登记为 ①b 不可用时的 failover 备选 | 是（U24 初议提出 github + gitcode 双传，用户原句下半自行演进到 npm 直链：「其实更好的方案是不上传github，而是找到 npm 和 cnpm 等不同镜像平台的不同包的直接地址，可以直接拉取，同时支持国内和国外网络环境，这样更简单。」） | npmmirror 同步不可用或国内直链失效时（信号：sync API 触发后直链仍 404，或 npmjs 直连亦不可达） |
| JS 形态分发（分发路线 ①a，上游纯 JS npm 包） | 依赖树 122 包（AWS SDK 全家桶 12 包为主体），总下载量不低于单个 Bun 二进制（45–59MB）；Bun→Node 全行为面回归（provider / OAuth / wasm / 资源目录形态全变，仅 RPC 循环实测通过，事实 A32）；登记为 ①b 不可用时的降级通道（上游 install-package.json + lock 为权威依赖清单） | 否（宿主调研候选；上游官方安装器 / 更新器走此形态） | 平台包发布链受阻时（信号：CI 发布工作流持续不可用，或上游停止发布平台二进制 / Bun 二进制在目标平台缺位） |
| bundled 兑底（解耦后仍随安装包带一份 pi） | 违背 U24 解耦初衷（「这样就不会进我们的打包文件了」）；体积不省（安装包仍带 ~69MB）；runtime-cache 幂等下载已覆盖「本地已有版本跳过」（P18），bundle 副本与 runtime-cache 并存制造两套真值 | 否 | 首启无网投诉成为常态时（信号：用户反馈渠道在两个连续发布周期内反复出现「安装后首启卡在 pi 下载引导」类独立报告） |

### 编号对照

修剪阶段（prune）的攻击发现与流程内部编号的对照；本表是「登记」处置的落点，未登记的发现已在代码/测试中修复。记号 `card-NN/probe` 指向 tree-plant 缺陷检查清单编号。

| 流程编号 | 来源 | 登记理由（为什么不修） | 选定读法 | 代价 | 反例 |
|---|---|---|---|---|---|
| card-04/P2 | holder 渡口写端隔离 | 升级脚本继承的 fd 3 是 holder stdin 写端，脚本侧可写任意 `enter-ferry`。「物理隔离即认证」只对 pi 子树成立，对脚本侧不成立；同用户信任边界内（ADR-0122 ⑩）不设防线。 | 隔离范围 = pi 子树（pi 拿不到 holder stdin 写端）；脚本侧与 main 同用户，属可信域。设计表 5 行文已改为该口径。 | 同用户恶意进程本就可直接改 pid 文件 / 连 socket，新增防线收益为零。 | 脚本被第三方代码注入并主动伪造渡口——需要先攻破升级脚本本身。 |
| card-05/P7 | 删 pid 文件后的双 holder | 已修单实例守护（监听前探活 socket，活则拒绝启动），但「pid 文件丢失 + 旧 holder socket 已死 + pi 仍在」这一组合无第二消费者防线：holder 没有登记表可交叉验证。 | 以 socket 探活为唯一在场判据；探活失败即视为死进程遗物，清地址后启动。 | 极端组合下旧 pi 由孤儿收割（ppid=1）兜底，不在启动链上杀。 | 手工删 pid 文件、旧 holder 被 SIGKILL 且 socket 文件被删、 pi 仍存活。 |
| card-05/P10 | 路径别名矩阵 | 同一 dataDir 的尾斜杠 / symlink / 大小写变体产出不同 socket 名与缓存路径；不归一也不拒绝。 | 以 `getDataDir()` 返回值逐字拼接；不 realpath、不 case-fold。多实例隔离靠 dataDir 差异，同 dataDir 双开不支持。 | 别名形态会各起一套 holder（互不干扰，但重复下载 pi）。 | 用户用 symlink 路径启动两次同一数据目录。 |
| card-05/P11 | dataDir 环境变量重定向 | `TAIJI_AGENT_DATA_DIR` 可把 holder socket / pid / ack 标志文件 / runtime-cache 整体挪走。 | 环境变量是显式配置通道（dev 实例、测试隔离都依赖它）；prod 只采信 `~/.taiji` 树内值（C-proc-26 已有准入检查）。 | 测试与生产混用会把 pi 缓存写进测试目录（隔离反而成立）。 | 恶意设置 env 指向他人目录——同用户可写即可攻击，不新增面。 |
| card-05/P12 | 只读目录下的失败回执 | holder 监听 EACCES 只打 `listen error` 并 exit 1，缺三段式（现象→原因→下一步）。 | 失败显式（原则⑧）已满足：退出码非 0 + stderr 有路径；三段式回执是体验增强，归 TROUBLESHOOTING §44 承载。 | 用户需查日志定位；不改变失败判定。 | 只读数据目录启动。 |
| card-06/P15 | 零出站阴性目标 | 「除 pi 下载 / 锚定外零出站」只有静态扫描，缺运行时拦截正对照 case。 | 静态扫描（static-scan）+ 判定器探针的进程内零网络实测共同覆盖；B-PD1 的真 registry 探针是阳性对照。 | 新增运行时网络拦截器会侵入 main 进程，收益不抵复杂度。 | 判定器某路径意外发起请求——需新代码引入。 |
| card-09/G3-C9-2 | 会话内容不做内容级脱敏 | pi stdout 原字节落 tee、 stderr 原文进 holder 日志。会话正文本身就是取证与回放的事实源，内容过滤会破坏「live ≡ reload」的字节等价与故障复现。 | 凭据纪律走文件权限而非内容过滤：数据目录 0700、 tee 0600、 pid 文件 0600、 holder stderr 日志 0600（` holder/index.ts` 显式 chmod，不依赖 umask）。 | 用户把密钥粘进对话时，密钥随会话落盘（与 pi 自身 session jsonl 同形态，不新增面）。 | 用户在同一目录下有更宽权限的遗留文件——tee 打开后恒 chmod 0600 已收敛。 |
| card-07/G15（目标攻击 Q2） | pr-cr-fix 本地兼容档 | pr-cr-fix skill 实体的 SKILL.md / 九 step 单源脚本都在 workspace 共享 `.agents` 里（不入 git）。CI 侧  .github/workflows/ci.yml  的 `judge --pr --base` 是强制门禁，绕过 pr-cr-fix 也拦得住；本地 skill 侧只少一道即时反馈。 | 兼容档的强制面 = CI PR job；本地 skill 挂点作为体验补强，随 skill 实体下次修订一起加。 | 开发者要等 CI 才看到面扫描结果（几分钟）。 | 开发者本地改 customType 不加 schema，push 后 CI 才报。 |
| card-08/G16（目标攻击） | 动态模板 customType 的面扫描盲区 | `appendEntry(`${extName}:log`)` 这类动态拼接在静态扫描里看不见（写死同值会红、模板不会）。动态命名无法在编译期展开成确定键，扫描只能覆盖字面量。 | 当成已知盲区：动态 customType 的兜底由 `assertContractPayload` 运行时拒绝（未知 customType 直接 throw）。 | 动态面只能在运行时暴露，不在 PR 期拦截。 | 新增 extension 用模板拼 customType 名。 |
| card-07/G17（目标攻击 finish） | 判定器在嵌套闭包上的自测口径 | `selftest --contracts <真实契约目录>` 实测 125 对 / 20 处不符：`stripUnknown` 的 `Value.Clean` 只剥根层，而判定器的放宽边界与自测真值算在两处不同的层上。B-J9 的验收走 `fixtures/bj09`（2500 对 / 0 不符），真实契约目录不在 case 范围。 | 已知口径缺口：真实契约的面哈希（T1/B-J8）与 trunk 判定不受影响；`stripUnknown` 放宽仅作用于根层，判定器仍在嵌套层按闭包严格判（保守方向 = 不漏放旧产出）。收紧自测真值需重写等价类枚举的清洗语义，登记为后续独立工作。 | 自测无法在真实契约上给出 0 mismatch 的证明。 | release 前若要「真实契约 0 mismatch」的强证明。 |
| card-07/G3-C7-8 | reportHash 语义 | 文档曾称 reportHash 指向落盘报告文件 sha256；实际是 canonicalJson(report) 的 sha256（与 `--out` 文件字节不同）。 | reportHash = 报告内容规范化哈希（对象键排序后 sha256），用于跨环境比对该次判定结论；文件字节哈希不作契约。 | 复核者不能直接 `shasum` 比对，需用 `judge` 复算。 | 有人按文件字节哈希校验 manifest 的 reportHash。 |

### 裁决记录

P1–P20 已全部落定，不再是待裁决；P21 已落定（探针优先、绿后直接进开发）。裁决原句逐字引自来源 01 文件 U10–U21：P1–P3 改变了草稿默认值；P8 / P9 用户明确按推荐；P5 / P6 / P7 原为术语追问（U13）按推荐落定，第一簇按 U15 / U16 / U17 的方向性裁决改写，第二簇落定 P7 取值，第三簇改 P7 的产出形态（派生，P15）；P2 第二簇按方案 A 的 git 对象重算落定；P10–P13 为第二簇执行层新增裁决（P10 原句 U20；P11–P13 为宿主深评裁决，依据附源码与探针），第三簇改写 P11（S5 按平台分述）；P14–P16 为第三簇新增（P14 / P16 原句 U21；P15 原句 U21 第四句 + U22 宿主授权）；P17–P19 为第四簇新增（pi 分发解耦：P17 原句 U24，P18 / P19 原句 U25）；P20 为第五簇新增（registry 源选择复用 source-resolver 决策表，原句 U26）；P21 为第六簇新增（探针优先、绿后直接进开发，原句 U27）。（改写只动「选项与取舍」「裁决」两列，U13 原句保留）。判定机制整体由候选 B 换为方案 A 的依据 = U15「应该有一个非人工的，有一个可以直接采取逻辑的形式化证明的方式来判断，是一种类似于数学lean形式化证明的东西，可以直接通过计算判断出兼容性。」与 U17（P6 行逐字引用）；执行层进设计范围的依据 = U16（P7 行逐字引用）。

| 编号 | 裁决点（通俗解释） | 选项与取舍 | 裁决 |
|---|---|---|---|
| P1 | 兼容升级前要不要保留「单击确认重启」弹框；弹框里要不要告诉用户这次重启会不会打断 pi | 保留确认：重启会中断用户正在进行的 UI 操作，让用户选时机；零点击「直接重启」：更贴近 U4 字面，但误触成本高。弹框标注：不标注 = 用户不知道点下去会不会打断后台任务；标注 = 多一行文案，能力表与执行层状态要能传到 renderer | 用户裁决：保留确认弹框，并在弹框里标注本次重启是否中断 pi（U10「P1：重启会中断UI操作是合理的，让用户选，还是点击左上角按钮弹框进行确认重启。弹框里最好能标注好，重启是否会中断pi底层运行。」）。三态文案见「用户可见结果清单」；标注「不中断」须能力表为 true 且执行层已绑定同时成立（B-D8 / B-D9 / B-D10 / B-D11）。执行层设计定稿后重审文案 |
| P2 | 用户跳版本升级（当前版本不是上一版）时，怎么判「当前版本的 pi 能不能配新版 runtime」 | 只判上一 tag：跳版本全部无条目；窗口内 from→to 一步直判：release 阶段要对每个 from 跑全套检测，耗时随范围线性增长（候选 B 时代的顾虑）。链式：release 阶段只现算最后一环，其余环读历史 manifest，耗时与范围无关；保守性 = 中间某版引入过破坏性改动又改回，也按不兼容（旧 pi 其实与末态兼容），用户接受。方案 A 下每环判定只读两棵树的 git 对象（成本与 git 读取同阶），链式全兼容蕴含 from→to 兼容（见「选定方案的判定管线」）；历史环读中间 manifest 会把「缺环 / 损坏」变成 release 红的无谓依赖（第一簇登记为待裁决），本簇改为 git 重算：每环 `judge --from <tag_i> --to <tag_{i+1}>` 两侧全 git 对象，不读中间 manifest，缺环形态消失，失败只剩「tag 不存在 / git 对象缺失」→ no-schema 口径 exit 1 | 用户裁决：链式聚合——相邻步全兼容才兼容（U11「P2：跳版本难道不能一个个全部判断吗？理论上也可以吧？只有全部兼容才可以吧，有一个不兼容就必须完整重启。」；U14「链式：相邻步全兼容才兼容」）。规则见「选定方案的判定管线」：每相邻版本对各跑一次判定（全部 git 现算，`chain[].source` 单值 computed），支持范围 `--from-range`（初值 = 近 12 个 release）；锚定与链解耦（P9）；B-C11（tag 缺失）/ B-C12 / B-C13 |
| P3 | 契约面改动但没有 schema（no-schema，候选 B 时代称未知档）时，什么时候拦 | 任何阶段都红：本地提交就被卡住；不红：按不兼容支发布，靠事后补 schema，发布时可能带着没人判过的改动。分阶段：开发时放行、合并前拦、发布前必须全定档 | 用户裁决：分三阶段（U12「P3：未知档是否 CI 红，没看懂是什么意思。未知应该是进入人工判断吧，暂时未知是可以的，最终发布是一定要知道的。应该在最终 PR 合并前拦截，其他时候可以放行。同时最终 PR 的 pr-cr-fix 流程里应该要增加一档检查。」）——① 本地 commit / CI 非 PR job：放行（`judge --pr` 不接入）；② PR 阶段（pr-cr-fix 终局 gate + ci.yml PR job，U18「加到CI」）：`judge --pr`，customType 无 schema → 红，须补 schema 与索引键；③ release：全 from 全链定档，任一 undecidable 或 to 侧 no-schema → 红。检查本体 = `scripts/compat/` 内脚本，pr-cr-fix 只加一行调用， ci.yml PR job 同跑（GitHub 侧机器强制，绕过 pr-cr-fix 也拦）；B-C14 / B-C15 / B-C16 / B-C17 |
| P4 | 兼容检查有两个方向：「新消费侧读旧产出侧写的记录」与「旧消费侧读新产出侧写的记录」。候选 B 时代第二个方向用指纹对账（P4 问的是要不要真的把旧读侧代码跑一遍） | 方案 A 下只判一个方向：升级流程里 pi 永远是旧的、 runtime 永远是新的（兼容升级 = 保活旧 pi 接新 runtime；非兼容升级 = 全部重启到新版本），「旧消费侧 × 新产出侧」不发生；反向只在回滚出现，而回滚就是完全重启。故不做反向判定，也不做旧读侧代码真实执行 | 按推荐落定：单向 from 产出侧 → to 消费侧。U13 原句为术语追问（「P4：双向指纹是什么意思，没看懂。」），未含显式裁决；候选 B 的双向指纹随候选 B 一并作废 |
| P5 | 判定器自测试的输入从哪来（原问：回放测试喂给新旧读侧的历史样本从哪来） | 候选 B 时代：手工脱敏采样真实 session 记录作语料——来源被追问，且它是对每次变更的判定层。方案 A：判定器不需要真实样本，自测试输入 = 按契约 schema 的叶子守卫机械划分等价类后的枚举代表值（每个字面量一类 + 「其他」一类；每个 typeof 守卫一类 + 缺失一类），由判定器自己生成变异矩阵，真值由 typebox `Value.Check` 穷举给出 | 按 U15 追问改写：语料降为判定器自测试的等价类枚举输入，不采集真实 session 数据。U13 原句为术语追问（「P5：语料来源是什么？？？」）；U15 追问「这一点可能还要派 mid 进行更深度的搜索和调研。」的结论见调研报告第 2.4 节（穷举 = 证明的充要条件）。case B-J9 |
| P6 | 版本号 `$v` 在判定里的位置（原问：第一个纳入版本化解释器的读侧解析函数选谁） | 候选 B 时代：读侧逻辑一改就 bump `details.$v`、门禁强制——版本号成了判定依据。方案 A：判定基于 schema 的真实包含关系，与任何版本号无关；`$v` 只在判 incompatible 后产品仍决定走兼容支时作为恢复路径启用 | 按 U17 改写（「P6：这里bump版本是要做什么？我们的逻辑是基于版本的？不是基于真实逻辑的吗？」）：删除为判定前提，保留为非兼容后恢复路径（显式不做表）。U13 原句为术语追问（「P6：首个登记的版本化解释器是什么意思？」），随候选 B 作废 |
| P7 | 各平台「兼容升级时 pi 能不能真的不被杀」这张表（能力表）的初始值填什么 | 候选 B 时代：全平台 false（执行层不在范围内，提前开兼容支只能回落）；mac 为 true（执行层未绑定时弹框会显示「不中断」而实际中断）。方案 A：执行层就在本设计范围内，初值 = 执行层在该平台九项子问题是否全部有解，由执行层设计给出。本簇执行层设计落定：E1 holder 在 mac 九项全部有解（S1–S9 落点表）；win32 因 S8（运行中 exe 文件锁致安装器失败，事实 A12）无解；linux 因 S5（AppImage 挂载随 main 退出卸载，事实 A27——第三簇由推断升级，P14）无解——按「全部有解才 true」规则取值 | 按 U16 改写（「P7：执行层当前也要做啊，这是啥意思？执行层不做我们做这个有什么意义？？？」）并在第二簇落定取值：`COMPATIBLE_RESTART_CAPABILITIES = { darwin: true, win32: false, linux: false }`；第三簇（P15）起该表不再手写，由 `deriveCompatRestartCapabilities(deriveFsSemantics(platform))` 派生产出，取值不变（B-P5 / B-P6 / B-P7 / B-P8）。U13 原句为术语追问（「P7：兼容支能力表初值是什么东西？？？」）。P1 裁决后该值直接决定弹框标注：改 true 的前置 = 同一 PR 绑定执行层 + 改派生规则里的平台事实位，否则标注仍显示「会中断」（B-D11 / B-P8）；win32 / linux 解封路径见显式不做表（linux 维持 false 的理由 = P14）。第四簇标注（P17，U24）：分发解耦落地后派生公式改锚 piOutsideBundle，三平台设计层 true，已由 CI 探针实证（run 46599981808，A37），执行层未绑定时 keepsPiAlive 仍为 false，B-P5 / B-P6 / B-P7 / B-P8 钉住分发解耦前的派生形态（platform-ports 枝档案）、 B-PD8 钉住分发解耦后的派生形态 |
| P8 | 判定器代码放哪 | `scripts/compat/`；新 workspace 包；shared 内 | 用户裁决：按推荐（U13「P8和P9按你推荐」）——`scripts/compat/`（理由见层归属表） |
| P9 | 保护范围锚定方式 | 双锚（tag 解析后的 commit SHA + from 版本 Release 的 manifest 资产 sha256）：tag 被改写（commit 不等）与资产内容损坏（sha256 不等）都可检出，代价 = manifest 顶层须写构建 commit、旧 manifest 缺锚的 from 版本跳过、资产被整体替换且与改写后 tag 一致的协同改写不可检出（靠发布纪律）；单锚（只校验 commit SHA）：资产被替换漏检；GitHub 服务端保护（Release immutable + rulesets）：硬保护但需仓库设置权限，与本仓治理靠本地 pre-commit 与 merge skill 的现状不符 | 用户裁决：按推荐（U13「P8和P9按你推荐」）——双锚（理由 = 论据 X3 被 D2 证据否定：lightweight tag 且 GitHub 侧零保护，单靠「tag 不可改写」只是纪律承诺）。本簇与 P2 git 重算解耦：链上数据只取 git 对象；锚定保留用于 manifest 资产完整性——链上每个 tag 若有 Release manifest 且含 `commit`，须等于 tag 解析的 commit，否则 COMPAT_ANCHOR_MISMATCH；manifest 缺席或缺 `commit` = anchor-missing，链照算、 entry 记录（接口文档「锚定记录」） |
| P10 | 崩溃 / 退出语义：哪些场景杀 pi，哪些不杀（执行层新增） | 全杀：实现最简，但 U1 的升级保活不成立。全不杀：pi 独立于 app 生命周期，main 崩溃后留下用户不知道的孤儿（U20 明确反对）。按场景分：只有升级不杀，其余（renderer 崩溃不波及；runtime 崩溃 pi 存活并接回；main 退出或崩溃杀光）与现状同义——机制上靠事件：生命线 EOF / IPC disconnect / SIGTERM，不用心跳与墙钟 | 用户裁决（U20 逐字）：「但是有一个点，就是如果是因为一些意外导致的崩溃或者退出，比如renderer崩溃应该不影响runtime和pi，但是main崩溃了，或者退出了，应该也是要杀光吧？否则会出现用户不知道的孤儿进程。也就是说，只有升级这一个场景是特殊的不杀，其他都是和原来一样，这个能做到吗？」——能。逐进程开关 = 表 4（12 行）；holder 不在 runtime 子树 = U19 第二句「before-quit 不 stop pi 的 holder，且 holder 不在 runtime 子树里，这个在我们的场景下是OK的。」；B-H10–B-H21 |
| P11 | S5：升级换装后旧 pi 二进制所在目录被 mv / rm，惰性读（theme / export-html）怎么办（执行层新增，宿主深评裁决） | (a) holder 设 `PI_PACKAGE_DIR` 指新 bundle：env 在 exec 时固定，holder 无法对已运行的 pi 追加设置，只能指向一个 spawn 时就知道的稳定目录——等于把整份 pi 资源复制到 dataDir（staged runtime cache）；且 `PI_PACKAGE_DIR` 只重定向资源读（theme / export-html / package.json）不解 pi 二进制本体的代码页 mmap（A30），单设 env 不搬二进制在 linux 不构成解——它是 staged cache 的配套不是替代；(b) 旧 bundle 保留到 pi 退出：惰性读走 `dirname(execPath)` 字串（指向 `$APP` 而非 `$APP.old`），保留 .old 对运行中进程无帮助，且 S5 在 `open` 前就 `rm -rf .old`（见 apps/electron/main/update/updater-script.ts:340），改脚本保留只会留下 200MB+ 垃圾；(c) 接受：T13 保证兼容升级 pi 版本相同 ⇒ 换装后同路径资源字节相同，execPath 字串不变，S4 后惰性读解析到新 bundle 同内容；S3→S4 毫秒窗口的 ENOENT 显式失败且不缓存（`getBuiltinThemes` 读失败不赋值）；运行中二进制在 `rm -rf .old` 后继续（inode 保留，探针实证事实 A22） | mac 选 (c)。探针 A22 七项全过：换名 / 删 .old 后进程存活、惰性读解析到新内容、窗口期 ENOENT 不崩不缓存。linux AppImage 无解（第三簇，事实 A27）：挂载随主进程退出卸载，pi 二进制页与惰性读资源同时失效（SIGBUS 风险 + ENOENT），(b) 与 (c) 都不成立——(c) 的前提「换装后同路径解析到新内容」在挂载拆除后不存在；(a) = staged runtime cache 是唯一已证解法路径（显式不做表，解封条件清单见该行），不在 mac 引入。【第四簇标注，U24】随分发解耦（P17）作废：pi 不再随 bundle 分发，bundle 与 pi 运行文件零接触，S5 不再是待解问题——本行 mac「接受 (c)」与 linux「staged cache 解封」的历史裁决保留作档案，被 U24 取代；解封路径由 pi-dist 枝（runtime-cache 平台 npm 包）实现，能力位派生改锚 piOutsideBundle（B-PD8） |
| P12 | S9：holder 收 pi 用 stdin EOF 还是 SIGTERM（执行层新增，宿主深评裁决，与宿主初判偏离①） | EOF（宿主初判，A2）：pi `onInputEnd → shutdown` 优雅退出并 flush stdout，但 `killTrackedDetachedChildren()` 只在 SIGTERM / SIGHUP handler 里调（pi 上游的 rpc-mode 实现文件:276-286），EOF 路径不清 pi 派生的后台 bash 任务；SIGTERM：pi handler 先 `killTrackedDetachedChildren()` 再 shutdown（跳过 stdout flush，退出时无人读 stdout 无影响）；两者在 pi 挂起（dispose 串行 await 无超时）时都可能不退，reaper（ppid=1）与表 5 残留处置兼底 | 选 SIGTERM。U20「杀光」要求子进程一并清；pi 的 SIGTERM handler 本身就是 pi 自己的「完整退出」路径。holder 自身的生命线仍是 EOF |
| P13 | 渡口窗口的收尾：holder 在升级期间忽略 main 的 EOF，忽略到什么时候（执行层新增，宿主深评裁决，与宿主初判偏离③） | 不设收尾：升级失败且不重开 app 时 holder + pi 成孤儿直到下次启动 / 登出（pid 文件在场，已知非未知，但与 U20 精神相悖）。定时收尾：ADR-0190 禁止。fd 收尾：main 把 holder stdin 写端 fd 以 `stdio[3]` 交给升级脚本继承（脚本存活 = 渡口窗口，脚本退出 = EOF）；成功路径脚本在 `open 3<&-` 后轮读 ack 标志文件直到新 main 接管；失败路径 `fail()` 直接退出 → EOF → holder 收 pi。EOF 时点由 fd 事实决定 | 选 fd 收尾 + ack 标志文件轮读。探针 A21 四场景 12/12：正常退出 / main SIGKILL / 脚本持 fd 3 存活到脚本退出 / 接管后 EOF 忽略。代价 = platform-updater 注入点 + 脚本模板两处改动（holder 枝） |
| P14 | linux AppImage 挂载语义下的 S5：linux 能力表维持 false 还是改判（第三簇新增；用户裁决免做真机探针、改调研） | 维持 false 且理由仍写「推断 A27」：无需新工作，但理由是未核实的推定，与事实驱动原则（ADR-0122 ⑨ 未知显式标注）相悖。做 Linux 真机探针定级：本机无 Linux（用户 U21 明示没有条件）。改调研：用上游源码 / 官方文档实证机制，把 A27 升级为事实并注明本机无法复核 | 用户裁决（U21 逐字）：「linux 探针先不做，我们没有这个条件。可以先搜索调研下。」——执行：linux 升级调研（调研报告 `linux 升级调研报告（运行目录产物），派 worker 搜索，U22「linux 探针可以派 worker 进行搜索调研。」）以 AppImageKit runtime.c keepalive 管道 + libfuse mount.c MNT_DETACH + umount2(2) man page 实证「挂载生命周期绑定主进程而非文件」，A27 升级为事实（GRADE B：上游源码单源，本机无法复核，fact-check 说明列注明）；A28（linux 唯一发布形态 AppImage x64）/ A29（deb / rpm 升级语义与 mac S4 同构）/ A30（`PI_PACKAGE_DIR` 只重定向资源读）同批登记。裁决 = linux 能力表维持 false（P7 取值不变），理由从「保守推断」改为「实证的挂载语义」；S5 裁决 P11 按平台分述改写；显式不做表 linux 行重审触发改为翻 true 条件清单（staged runtime cache + 同 PR 绑定执行层 + 60s 墙钟先删（已做）+ 两项收尾探针）；残留两处 C 级收尾登记未核实风险 |
| P15 | 跨平台抽象形态：执行层要新增的进程树 / IPC / 文件系统三类平台分叉，用什么抽象收口（第三簇新增；U21 第四句 + U22 宿主授权） | ① 三端口按变化原因；② 一个大 `Platform` 接口含全部操作；③ 扩 ADR-0200 `ChromeCapabilities` 加字段——三者对比与弃因见方案对比「跨平台抽象形态」表 | 用户裁决方向（U21 逐字）：「然后分析下，现在有跨平台系统相关的逻辑，是否有抽象，做成抽象和实现的模式，否则后续不好统一。」——形态选择由进设计由用户 U23「三端口进设计。linux 60s 要进设计」显式确认；形态 ① 三端口为宿主在 U22 授权下所定，用户未在三候选间另选（`ProcessTreeOps` / `IpcEndpoint` / `FsSemantics`，接口定义见接口文档「跨平台端口」章）：现状分析（`跨平台抽象现状分析（运行目录产物））表明 OS 外壳与 bundle 换装两类已有抽象且形态正确，进程树 / IPC / 文件系统三类是散点无抽象；三类变化原因各异、且是「可用操作集合不同」而非「同一意图不同值」，对应端口 + 实现而非能力位。落地 = `platform-ports` 枝前置于 `holder` 枝（纯重构先收散点，holder 只消费端口）；能力表改由 `FsSemantics` 派生（P7 行同步）；纪律复用 ADR-0200 四件套（门禁允许清单收窄 + 端口文件入白名单 + 分歧登记续接 + constraints 登记） |
| P16 | linux 升级脚本 60s 等待上限：删还是留（第三簇新增；ADR-0190 存量清查漏项） | 留：与 mac S0b（已按 ADR-0190 删上限）不一致，父进程退出慢于 60s 时升级被放弃并写 failed，是「等待 N 时间就放弃」的禁令形态。删：linux 同步 mac 形态，持续等待由父进程退出事件放行 | 用户裁决（U21 逐字）：「linux 升级脚本有既有 60s 等待上限，改了。」——删。apps/electron/main/update 目录里的 apps/electron/main/update/updater-script.ts:398:1 起的 `wait_loops` 计数与 `-gt 120 → fail "app still running"` 分支删除，循环体与 mac S0b（:247）同形 `while kill -0 "$PARENT_PID" 2>/dev/null; do sleep 0.5; done`，头部注释「60s 超时 abort」同步改写；归 holder 枝（碰 linux 脚本时同批处理）。保护行见表 6 第 1 行；B-H29（静态：无计数 / `-gt` / `timeout` / `app still running`）、 B-H30（行为：父进程存活期间持续等待不写 failed，父进程退出后走到 done）。linux 不走渡口（能力表 false），不加 fd 3 / 不做 ack 等待 |
| P17 | pi 的安装怎么与 taiji release 完整包解耦：分发通道选哪条（第四簇新增） | ①a 上游 JS npm 包：零新包但 122 包依赖树（AWS SDK 全家桶）+ Bun→Node 全行为面回归，下载量不低于二进制（事实 A32，GRADE A 实测）。①b taiji 自发平台二进制 npm 包（esbuild 模式）：pi 执行形态零变化、只换分发通道，npmmirror 自动同步提供国内外双直链（事实 A31 / A33），sha512 integrity 随 registry 元数据。② GitHub + GitCode release 双传：GitCode 无附件实例、无工具链（事实 A35），国内直连已被 npmmirror 覆盖。bundled 兑底：违背解耦初衷、体积不省。四候选对比见方案对比「pi 分发」表 | 用户裁决（U24 逐字）：「其实更好的方案是不上传github，而是找到 npm 和 cnpm 等不同镜像平台的不同包的直接地址，可以直接拉取，同时支持国内和国外网络环境，这样更简单。」——选 ①b 平台 npm 包（U25「b 平台 npm 包 是什么意思？」为形态追问，宿主按 esbuild 平台包先例解释后落定，见来源 03 文件第四簇节宿主注）。随之：S5 随分发解耦作废（P11 保留档案）、 T13 收窄为 pi 独立升级支、能力表公式改锚 piOutsideBundle（三平台设计层 true，已由 CI 探针实证，A37）；case B-PD1 |
| P18 | pi 下载的时机与幂等：要不要每次都下载（第四簇新增） | 首启下载 + 引导两段（用户裁决：pi 严格不进安装包，安装包只带 status.json；首启从平台 npm 包下载到 runtime-cache，失败标记 → 引导显式上报、人工重试，禁自动重试退避——ADR-0190）；安装器预下载保留为可选构建开关（`pi-predownload`，默认关闭，仅供特殊离线构建）；下载前先查数据目录 `runtime-cache/pi-<版本>/` 已存在且校验通过 → 跳过；版本不符 → 下载新版本，旧版本目录保留（多版本共存利于回滚，69MB/版本，清理 = 保留当前 + 上一版本，触发时机 = 下载新版本成功后） | 用户裁决（U25 逐字）：「安装器预下载我觉得可以，不过可以先判断下现在系统里有没有对应版本再下载。」——预下载 + 本地已有版本判断先行；两段时机与清理策略为宿主在 U25 授权下的设计补全（见来源 03 文件第四簇节宿主注）；case B-PD2（幂等正向）/ B-PD3（幂等负向）/ B-PD5（失败落首启引导） |
| P19 | 29 个 `@zhushanwen/pi-*` builtin 扩展要不要随 pi 一起解耦分发（第四簇新增） | 随 pi 解耦：分发面翻倍（29 包 × 发布链），且 builtin 门禁（ mandatory-extensions.json）与契约面语义耦合在 taiji 侧；留 bundle：纯 JS 体积小（对安装包体积影响小），契约面（extension-protocol）与 builtin 门禁本就是 taiji 侧单源 | 用户裁决（U25 逐字）：「pi 扩展留在 bundle 。」——extensions 留 bundle 不解耦；登记重审触发 = pi 扩展体积或发布耦合成为瓶颈时；事实 B3（extensions 在 bundle）不变，bundle 身份比对中的 pi 二进制改指 runtime-cache 当前版本（接口文档「pi 分发协议」章） |
| P20 | pi 分发下载的 registry 双源（npmmirror 镜像 / npmjs 主站）怎么选：固定一个、按下载失败切换、还是像 release 双源（github / gitcode）那样按网络环境选（第五簇新增） | 固定 npmmirror：国内快，但境外用户直连镜像慢；固定 npmjs：境外自然，国内直连慢。按下载失败事件切换：失败才有信号，首次下载必踩慢源。复用 update 域 source-resolver 同构决策表（A36）：显式偏好（设置里的下载源偏好映射到 registry 对——github 位 → [npmjs, npmmirror]、 gitcode 位 → [npmmirror, npmjs]；无偏好 = auto）→ 代理短路（有代理 = npmjs 可达概率高，[npmjs, npmmirror]）→ auto 无代理并行探测两 registry 主域（GET + Range: bytes=0-0 对 tarball 直链），可达者排前、均可达 npmjs 优先（tie-break）、均不可达回退 [npmjs, npmmirror]；继承三条既有裁决：可达判定 = 任何完成的 HTTP 响应即链路通（含非 2xx）、探测 disableFlagPersistence 不翻转进程级下载偏好、无结果缓存（时间机制退役对齐）。GitCode release 附件兜底不新增（显式不做表已有该行，重审触发已有） | 用户裁决（U26 逐字）：「需要注意 npm 直连需要判断当前网络是国内网络还是国外网络，连不同的主站或者镜像源。网络判断方案，在系统更新的模块应该有，可以复用这块的逻辑。」——复用 source-resolver 同构决策表（单一事实源纪律：决策表与探测形态一处持有，pi 分发侧只做同构映射，不新建第二套判断）；顺序表由 `resolveRegistryOrder` 产出（落 apps/electron/main/update 目录:1 幂等下载模块旁）；下载衔接 = 顺序表首位源下载或 integrity 校验失败 → 显式失败上报、人工重试走到第二源，单次流程内不自动切源重试（ADR-0190）；接口定义见接口文档「registry 源选择」小节；case B-PD10 / B-PD11 |
| P21 | 三平台设计层能力判定是否先做探针；探针全绿后是否停在设计（第六簇新增） | 停在设计：证据缺口继续悬置，但用户已明确授权绿后进开发。先做探针再看结果：需要额外等待 CI，但把平台事实与开发授权分开，问题暴露在实现前 | 用户裁决（U27 逐字）：「可以，先做探针。探明之后如果有问题我们再讨论，如果没问题，直接进开发」——探针优先；三平台 CI run 46599981808 全绿（macos 19/19、 linux 19/19、 windows 15/15，skipped=0、 failed=0，head ebb18c6f1，A37），无问题，直接进入实现阶段。能力表三平台 true 已实证；`keepsPiAlive = 能力表 ∧ 执行层已绑定` 不变，执行层尚未绑定前仍为 false。设计阶段边界解除，四文档与 root 基线继续作为实现输入 |
