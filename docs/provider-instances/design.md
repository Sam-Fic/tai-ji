# 设计文档（四件事，一件不多）

> **[HISTORICAL 2026-12-13]** 本设计里「注册点并入 catalog-bridge / 目录投喂」的表述已过时：目录投喂通道已删除（见 ADR-0154 SUPER­SEDED 注记），实例注册仍是 provider-live-sync 包内单点，但模型源改为 pi 内置快照（后缀实例显式携带 `getBuiltinModels` 清单，不再叠加目录投喂并集）；`touched` / `rebuildAfterInstanceWithdrawal` 原位重灌机制随目录投喂一并删除。


## 背景与目标

问题：taiji 设置页对同一内置 provider（pi 内置 catalog 或 taiji 清单内置，含 opendesign 附加段）重复添加时，
providerId 恒等 → 凭据后写静默覆盖先写，不同 api key 无法共存（上游分析 F2，用户 M1 实际撞上）。
给谁用：同一 provider 服务持有多凭据/多额度池的用户（多账号切换）。
方案骨架（用户已裁决，见上游会话分析（运行目录存档）裁决记录 D-1～D-4）：pi 扩展（并入 provider-live-sync 的 catalog-bridge 单点）
在进程启动时动态注册实例 provider；实例定义与凭据存 taiji 自有文件 `<dataDir>/provider-instances.json`；
不写 pi 的 models.json，api_key 实例凭据不落 auth.json；实例与 base 平级、生命周期全独立。
为什么现在做：QuickSetup/模板流是 provider 添加主路径，覆盖行为已实际困扰用户且无任何提示。

目标清单（来源原句逐字引用，含口语与笔误；M1/M2/M3/M4 为上游会话分析（运行目录存档）的用户消息锚）：

| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |
|---|---|---|---|---|---|
| G1 | 同一内置 provider（pi 内置 + taiji 内置）可添加多个实例，不同 api key 共存，不再静默覆盖 | 「如果添加两次同一个 provider，但是 apikey 不同，会怎样？覆盖？还是创建一个新的？期望要能够支持创建多个 provider。」（M1） | 机制：「内置 provider」限定为编译期快照内置集合（pi catalog ∪ taijiExtra）；「apikey 不同」→ 每实例独立凭据字段 | T2、T3 | M1 原句；上游分析 F2（现状覆盖事实，D2 已核实）；verify-taiji 技能 settings 域 capability 契约（运行目录挂载）；真实推理连通性 = 人工验收点（见用户可见结果清单第 5 行） |
| G2 | 实例定义与凭据存 taiji 自有文件 provider-instances.json；pi 的 models.json 保持只有官方一组 | 「存入我们自己的配置里面，不存在pi的配置里面。」（M2）＋「models.json 应该只有一组，永远是官方的一组。」（M3 规则 1） | 机制：存储单源（runtime 唯一写方）+ 阴性静态断言 | L1、L3、T2 | M2/M3 原句；裁决 D-1；运行时磁盘零污染面由 T2 的 C 通道断言覆盖；上游 F8 Route A'（已排除的相反形态） |
| G3 | api_key 实例凭据不落 pi auth.json，经扩展注册参数内存注入 | 「只在pi运行时替换 auth.json 读到内存里的内容，这样是否可行？」（M2；该提案的「拦截文件读」手段已被用户裁决修正，其「凭据内存注入、不落 auth.json」意图由 D-2 保留） | 机制（注册参数注入）+ 显式取舍：不做任何 auth.json 文件拦截（见显式不做第 1 行） | L2、T2 | 裁决 D-2；运行时磁盘零污染面由 T2 的 C 通道断言覆盖；M4「整体方案看起来合理」批准整体方案 |
| G4 | 实例 id 判定：首个实例沿用 base id；后续实例新建 `${provider}-{n}` 形态 id | 「auth.json 只有添加的 provider 在之前的provider中已经存在内置版了，那么就新建一组 ${provider}-{n} 这样的。」（M3 规则 2） | 机制（裁决 D-3）；后缀形态已裁决：强制递增序号 `${baseId}-<n>`（n 递增：anthropic-2、anthropic-3），不允许自定义后缀——开放点 1 关闭（用户裁决，回归 M3 规则 2 原话形态） | T3 | 裁决 D-3；M3 规则 2 原句；开放点 1 用户裁决（强制递增序号） |
| G5 | OpenDesign 类 taiji 自建内置 provider（taijiExtra 附加段）纳入统一实例化逻辑 | 「还有就是像 OpenDesign 这样taiji自建的内置 provider，看看配置文件是什么，能否支持类似的逻辑，或者可能有更好的逻辑。」（M3 规则 3） | 机制（裁决 D-4）：taijiExtra 快照成员同规则；模型清单 = taiji 模板快照 ⊕ 远程元数据（非 getBuiltinModels） | B1 | 裁决 D-4；上游分析 F5（opendesign 现状，D2 已核实事实 C3-6） |
| G6 | pi 扩展在进程启动时动态注册实例（不修改 pi 源码；注册点并入 provider-live-sync 单点） | 「做成pi扩展的动态自定义 provider 呢」（M2） | 机制：并入 catalog-bridge 同一注册点（C-ext-32 模型可见性投喂单点约束）；工厂期注册覆盖 spawn 近似回退 | T2、T6 | M2 原句；裁决 D-1；docs/constraints.json C-ext-32 |
| G7 | 实例与 base 平级、互不污染：删除/启停/默认模型/凭据各自独立 | 「整体方案看起来合理，走 tree-plant 进入设计」（M4；批准对象 = 上游方案骨架「实例与 base 平级、凭据/额度/启停/路由全独立」） | 机制：复用现有按 id 机制；上游风险 R-a 处置 = 删除链须清 auth.json 残留条目（防 stored credential 遮蔽注入凭据） | T4、T5 | M4 原句；上游分析第 0 节骨架 + R-a |
| G8 | 实例模型清单跟随上游动态（pi 内置走 base 动态跟随，附加段走 taiji 模板），不冻结创建时快照 | 「整体方案看起来合理，走 tree-plant 进入设计」（M4；批准对象 = 上游骨架第 5 条「实例模型来源」） | 机制（动态跟随，两路力学，D5 补核修正 commit 3a28c074f）：G8 跟随上游语义不变；力学两路——同 id 首实例结构继承（省略 models），后缀实例显式携带 base 定义集 + refreshModels 钩子跟随；附加段 = 模板快照⊕远程元数据 + refreshModels 钩子；runtime 读侧取同一集合——取数单点 `resolveInstanceExecutableModels`（默认模型有效性裁定读其 resolution 状态；设置页实例行经 `getInstanceVisibleModels` 数组投影展示，unknown 时回落 base 定义集），按 pi 侧注册形态分型：同 id 实例 = 继承 base 组合定义含 overlay，后缀实例 = 内置快照，附加段实例 = 模板 ⊕ 远程元数据），zcode 镜像的附加段模型源走 getBaseDefinitionModels；已裁决：按推荐确认（跟随上游动态取，避免模型清单陈旧；不接受冻结快照的存储与刷新成本）——开放点 2 关闭 | T2、B1 | 上游分析第 2 节骨架第 5 条；F6（快照完备性，推断采信）；C1-1（D5 补核：同 id 覆写继承、新 id 省略 models = 零模型）；T2 断言实例模型集 = base 模型集（两路力学下构造性成立）、B1 附加段模板源 |
| G9 | OAuth-only provider（openai-codex / github-copilot 等）第二账号一期不支持，入口明确提示 | 「整体方案看起来合理，走 tree-plant 进入设计」（M4；批准对象 = 上游骨架第 3 条「OAuth 实例一期不做（待用户确认）」） | 显式取舍（已裁决一期不做：OAuth 凭据刷新必须写回 auth.json，与实例零落盘不变量冲突，二期以显式例外立项） | B4 | 上游分析第 2 节骨架第 3 条；上游会话分析（运行目录存档）不做/边界第 4 条（已终裁：一期不做） |
| G10 | zcode 引擎镜像包含实例（按现有按 id 1:1 同步规则），zcode 会话可选实例模型 | 「整体方案看起来合理，走 tree-plant 进入设计」（M4；批准对象 = 上游骨架第 6 条「路由复用现有按 id 机制」，zcode 镜像为 F7 消费方一致性的延伸） | 机制（沿用 zcode-provider-sync 按 id 1:1 映射，豁免先例形态可循）；已裁决：按推荐确认（包含实例）——开放点 5 关闭 | B3 | 上游会话分析（运行目录存档）开放点 5；上游分析 F7（zcode-provider-sync 消费方，D2 已核实事实） |

### 适用性表

| 问 | 答 | 证据 |
|---|---|---|
| ① 交付物有没有破坏性操作（删除、覆盖、提交调用方既有的对象）？ | 有 | 删除实例 = 不可逆删用户配置与凭据（case T4）；本功能要消灭的现状覆盖行为即破坏性操作（上游 F2：setProvider 按 id upsert ` packages/runtime/src/services/provider-config-helper.ts:1683,1747`、auth.json 单槽覆盖 ` packages/runtime/src/services/auth/auth-storage.ts:139-145`，均已经 D2 核实为事实，fact-check 论据表 F2 行）；M1「覆盖？还是创建一个新的？」 |
| ② 有没有并发或共享状态？ | 有 | provider-instances.json 跨进程共享（runtime 唯一写方、pi 扩展进程读，上游骨架第 1 条）；多 session 共享模型目录（上游 F3 工厂期 flush + F7 listProviders 聚合）；运行中新增实例与 pi 进程生命周期的交互（上游 R-c） |
| ③ 有没有不可信输入或外部进程输出？ | 有 | 用户输入的 api key（实例 id 无用户输入通道：创建时由 runtime 自动判定生成——开放点 1 已裁决强制递增序号、开放点 4 已裁决无独立入口）；手工编辑 models.json 与实例 id 撞名（上游 R-e）；pi 升级改 ProviderConfigInput 契约直接打在注册层（上游 R-f） |

三问全有 → full 流程。

### 用户可见结果清单

| 可见结果 | 形态 | case/人工验收点 |
|---|---|---|
| 设置页 provider 列表出现实例行（含实例标识，与 base 行并存，计数徽标同步） | 界面 | T2、T3 |
| 重复添加内置 provider 自动创建实例，无独立「新建实例」入口（设置页不感知「实例」概念，只有既有「新建 provider → 选内置 provider」流程；点击创建时自动判定：base id 已占用（实例清单 ∪ auth.json keys ∪ models.json keys 三源）→ 自动生成递增序号实例 id，未占用 → 沿用 base id；用户全程无感，UI 展示 runtime 返回的实际 id）。实例行与内置 provider 行平级：同样可展开编辑名称 / API Key（2026-12-04 设计修订：端点 baseUrl 与请求头移除出实例面——同一 provider 的多实例共享同一端点，实例差异 = 凭据 key / 实例 id / 模型启停；需要不同端点走自建 provider 入口），保存走实例更新 RPC（config.providerInstances.update）；实例凭据只支持 API 密钥，OAuth 登录不支持多实例 | 界面 | T3 |
| 模型选择弹层出现实例模型行（分组于实例名下，`model-picker-item-<modelId>` 语义） | 界面 | T2 |
| 删除实例后列表即时更新，base 与兄弟实例保留、无塌陷 | 界面 | T4 |
| 新会话可切换到实例模型并完成对话（真实凭据打真实上游） | 界面 | 人工验收点：真实 api key live 通道发一轮对话（零 token 通道无法证明真实上游鉴权，与既有 provider 连通性人工验收同位；不进自动验收 case） |
| provider-instances.json 落盘（用户可在磁盘核对自己的实例清单） | 生成文件 | T1、L3 |
| 运行中新增实例后，新建会话可见新实例模型 | 界面 | T6 |
| OAuth-only provider 的「不支持多实例」提示 | 界面 | B4 |
| 扩展/存储失败时失败可见呈现（非静默丢失） | 界面 | T7 |
| zcode 会话侧可见实例模型（已裁决：按推荐确认，包含实例） | 界面 | B3 |

### 方案对比

对比维度 = 骨架三层的落点选择：注册点（实例定义如何进 pi）、存储点（定义与凭据落哪个文件）、凭据通道
（key 如何到达 pi）。F8 已排除方案（Route B/C/A'）不复活；Route A' 入表仅为登记排除理由（用户 M3 规则 1
原话否决 + 上游已裁），不是候选。

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| 方案 1（已批准，本设计）：扩展注册 + taiji 自有文件。注册点 = provider-live-sync catalog-bridge 单点（C-ext-32 白名单内，工厂期注册 + session_start 对账）；存储点 = runtime 自有 `<dataDir>/provider-instances.json`（runtime 唯一写方、扩展只读）；凭据通道 = 注册参数内存注入（不落 pi 文件） | 工厂期 `registerProvider(id, config)`：pi 内置实例同 id 首实例省略 models 结构继承 base 动态定义、后缀实例显式携带 base 定义集 + refreshModels 钩子跟随（后缀实例为显式携带跟随，非结构继承——D5 补核，commit 3a28c074f）、附加段显式清单，携带 apiKey（字面量、`$ENV` 原样透传由 pi 展开、`!` 前缀拒绝）；模型源分型见决策 K2（采纳 C1-1）；runtime listProviders 合并实例（kind='instance' + instanceOf） | 存储单源的构造保证（pi 进程对该文件零写路径，扩展读侧 R1 形态：无 `TAIJI_AGENT_DATA_DIR` 即零文件访问）+ 阴性静态断言 L1-L3 作回归防线（真答见下方「保护范围来源真答」段） | 实例可见性整体绑 provider-live-sync 进程生命周期（R-b，fail-visible 双出口兜，开关表 R4/R5 行）；新增实例下次会话加载生效（R-c，UI 明示，决策 K1）；真实推理连通性留人工验收点（零 token 通道无法证明真实上游鉴权） |
| Route A'（已排除，登记理由）：实例写入进 pi models.json（setProvider 把实例当 custom 条目落盘） | 实例 = models.json 常驻条目，凭据（custom 形态）落 models.json apiKey 字段 | 无——该形态的保护面恰是本设计要消灭的：「models.json」被实例污染、「auth.json」单槽覆盖照旧 | 排除理由：M3 规则 1 用户原话「models.json 应该只有一组，永远是官方的一组」直接否决；模型清单静态复制引入陈旧化维护成本（G8 动态跟随被破坏）；上游 F8 已裁「方案 1 获批后废弃」。不复活 |
| 变体 V1（排除）：扩展注册 + 凭据落 auth.json 实例 id | 定义走扩展注册、api key 写 auth.json（复用 AuthStorage 既有读写与 reveal 通道） | 无——违反 G3/D-2（api_key 实例凭据不落 auth.json） | 排除理由：与 M2「不存在pi的配置里面」冲突；pi「stored credential 优先于注册 apiKey」规则使注入凭据与 auth.json 条目永久双源（R-a 遮蔽从边缘态变成常态），删除链还须额外清 auth.json——比方案 1 凭空多一条污染面与一条清理义务 |
| 变体 V2（排除）：扩展注册 + models.json 网关覆盖混合 | 实例定义注册进 pi、仅 baseUrl 覆盖落盘进 models.json（借 catalog override 通道） | 无——「models.json」仍被实例条目污染（违反 G2） | 排除理由：双写源（实例文件 + models.json）比方案 1 多一条一致性面且收益为零（baseUrl 本就可经注册参数携带）；继承 Route A' 的全部否决理由 |

保护范围来源真答（按模板注释逐问）：本设计的保护对象 = ①「凭据与定义不落 pi 文件」（models.json / auth.json 零污染）
与 ②「models.json 单组（永远是官方一组）」。保护来源两层：**构造层** = 存储单源——写路径物理上只有 runtime
provider-instances store 一处，pi 进程侧（含本功能扩展代码）对该文件零写路径，磁盘零污染由架构保证而非运行时检查；
**防线层** = 阴性静态断言 case L1-L3（models.json 写路径域、auth.json 写入口键域、单写方 + extensions 只读），
性质是回归防线不是运行时强制。断言能否被被测代码改写：不能被「运行时数据」绕过（断言对象是源码写路径形态，
与运行时输入无关），但**能被后续源码变更绕过**——开发者在非单点文件新增一条写路径即穿透防线，故 L3 同步断言
extensions/ 侧只读且 pi-files-hygiene 枝随交付长期在库（修剪阶段对账项：防线漂移 = 红灯而非静默）。

#### 关键设计决策登记（K = D1b 取态；开放点 = 裁决登记——1/2/3/4/5 全部已裁决落定）

| 编号 | 决策 | 取态（全部已裁决） | 状态 | 理由一句话 |
|---|---|---|---|---|
| K1 | R-c 生效语义 | 一期「下次会话加载生效 + 设置页明示」：新实例在下次会话加载时注册（含同 pi 进程内新会话，经 provider-live-sync 既有 session_start 对账补注册——C1-2）；已运行 session 保持工厂期快照；不做任何运行中检测通道（无轮询无 watcher）。设置页明示的形态：设置页 provider 页存在实例行时常驻一行提示——实例的添加、修改与启停在下次新会话加载时生效，已打开的会话需新建会话后才能用上新实例的模型 | 设计定（D2 坐实：实装无运行中检测通道，src 零定时器；周期轮询 2026-11-05 commit 6ede17cc1 删除，ADR-0188 时间窗；重审触发见显式不做表） | 实装形态簇核实证实（ extensions/universal/provider-live-sync/src/index.ts:2,19；核实存档簇 1 A-10、簇 2 E-7）；ADR-0190 禁周期机制、ADR-0122 禁监视存储模拟实时；AGENTS.md 等 5 处「2s 轮询」stale 文案为文档债（清单登记 fact-check 文档债节，本运行外处理） |
| K2 | G8 模型源时点 | 分型模型源（D2 采纳 C1-1 简化；D5 补核修正力学边界，commit 3a28c074f）：G8 跟随上游语义不变；力学两路——pi 内置同 id 首实例结构继承（注册省略 models，真跟随 base 动态定义），pi 内置后缀实例显式携带 base 定义集（内置快照，`getBaseDefinitionModels`）+ 内置目录的图像 / 分类器模型 + base 的 classify / generateImages 委托（按模型 api 委托内置 provider——后缀 id 在 pi 组合时查不到 base，操作能力不随模型集继承）+ refreshModels 钩子动态跟随（零 IO 零网络）；实例不携带端点与请求头覆盖（2026-12-04 设计修订，用户裁决：同一 provider 的多实例差异 = 凭据 key / 实例 id / 模型启停，端点永远随 provider 定义——pi 内置端点或 taijiExtra 模板值；原「实例网关 baseUrl 落到模型级」力学随修订撤除，模型级条目不携带实例侧端点改写；需要不同端点走自建 provider 入口）；附加段实例显式注册模板快照⊕远程元数据合并清单 + refreshModels 钩子在 pi 注册表刷新时重算合并集；T2 断言仍写在「注册面模型集 = base 模型集」语义上（两路力学下均构造性成立）；runtime 聚合层与默认模型裁定统一走取数单点 `resolveInstanceExecutableModels`（无监听无缓存——ADR-0190；设置页实例行经 `getInstanceVisibleModels` 数组投影展示，unknown 时回落 base 定义集、不能当「无模型」证据），按 pi 注册形态分型：同 id 实例 = base 组合定义含 pi.dev overlay（runtime 取 pi 可见源合并视图 = 内置快照 ⊕ pi models-store overlay，不认 taiji 自刷缓存——后者 pi 不读、可领先，算进可执行集会让默认模型裁定放行而 `set_model` 报 `Model not found`），后缀实例 = 内置快照，附加段实例 = 模板 ⊕ 远程元数据；`getBaseDefinitionModels` 角色收窄为 override 折叠集与后缀 · 附加段供数，与 pi 侧注册清单取同一集合 | 设计定 | 模型清单无陈旧化面、G8 对 pi 内置构造性成立；初稿「省略 models = 继承」对同 id 覆写成立、对新 id 外推被实装探针证伪（pi applyExtension 只对同 id 覆写继承 models，新 id 省略 = 0 模型—— node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js applyExtension 段； instances-bridge-pi-runtime.test.ts 真实 runtime 钉死，C1-1 D5 补核）；钩子由 pi 自身 refresh 事件调用，是既有事件通道非轮询；不选冻结快照（开放点 2 已按推荐确认：无存储与刷新成本） |
| K3 | B3 跳过语义 | 验收环境无 zcode CLI → scenario 收敛 verdict=degraded（uncovered 登记 + 证据留存，exit 0、`--strict` 才非零）；CLI 可用但镜像缺实例条目 → fail | 设计定 | 复用 verify-taiji runner 既有 degraded 判据（verify-taiji runner 脚本 481、562 行），与 acceptance 惯例「fail=真失败、degraded=环境缺口」对齐，不发明第二套跳过标记 |
| K4 | case 资产入库落点 | scenario 落 `scripts/provider-instances/scenarios/pinst-*.mjs`、静态探针落 `scripts/provider-instances/`，case 命令经 verify-taiji runner 以显式路径驱动（runner 接受任意 scenario 路径，verify-taiji runner 脚本 62 行）；登记 `docs/testing/e2e-map.json`（scripts/provider-instances 聚合 ≥2 资产即成资产族之家，防漏登记门禁生效） | 设计定；acceptance.md 命令列已同步修正 | runner 只要求路径存在并直接 import（verify-taiji runner 脚本 62-72 行）、仓库根 cwd 直跑即合法（@verify/ runner instance.mjs 的 94 行）；`.agents` 整体 gitignore 不入库（ADR-0086），skill 目录落点会让 case 资产脱离 git 与 finish 的入库检查 |
| K5 | R-d 消费点全集 | 登记进 fact-check.md「未核实风险」+ 指派 D2 簇 1 全量枚举（已知清单 = 上游 F7 + known gap 两项）；枚举新增消费点 → case 表生长 | 流程安排 | F7 自标 known gap，设计期不猜全 |
| 开放点 1 | 实例 id 后缀形态 | 强制递增序号 `${baseId}-<n>`（n 递增：anthropic-2、anthropic-3），不允许自定义后缀 | 已裁决：强制递增序号（不允许自定义后缀） | 用户裁决推翻「自定义后缀」默认建议，回归 M3 规则 2 原话「${provider}-{n}」形态 |
| 开放点 2 | 实例模型清单 | 跟随上游动态取（工厂期 + refreshModels 钩子，见 K2） | 已裁决：按推荐确认 | 避免模型清单陈旧；不接受冻结快照的存储与刷新成本 |
| 开放点 3 | OAuth-only 二账号 | 一期不支持 + 设置页入口明确提示（B4 守卫） | 已裁决：一期不做 | OAuth 凭据刷新必须写回 auth.json，与实例凭据零落盘不变量冲突；二期以显式例外立项 |
| 开放点 4 | 设置页入口形态 | 无独立「新建实例」入口——重复添加内置 provider 自动创建实例（创建时自动判定：占用 → 递增序号 id，未占用 → 沿用 base id，用户全程无感） | 已裁决：无独立入口，创建时自动判定 | 用户裁决推翻「独立入口」默认建议；设置页不感知实例概念，判定与 id 生成落 runtime 侧 |
| 开放点 5 | zcode 镜像包含实例 | 包含（按现有按 id 1:1 规则，zai-coding-cn 类豁免先例可循） | 已裁决：按推荐确认 | 消费方一致性（F7），G10 已按包含登记 |

### 开关与状态转移

七列格式（对象、状态、动作、通道、会话边界、保护、处置）；处置列引用 acceptance.md case 编号，无专案处如实标
「生长项」并注明归口（R-d 枚举 / D2）。全称失败句逐调用点 = R4（扩展加载失败）、R5（单条注册失败）、R6（存储损坏）
三行；无条件保护句 = R7/R8/R9 三行。R1-R6 与 R9-R12 的保护列均取「是」，保护点描述并入处置列，处置引用真机 case 或阴性断言 case。行号 R1-R12 供 fact-check 与
api.md 回引。

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| R1 实例 enabled（正向） | enabled=true（注册进 pi）或 false（注册层过滤、不注册） | 设置页实例行启停开关写 provider-instances.json | runtime RPC（instances store 单写方）→ 注册层按 enabled 过滤 | 停用对新会话即刻生效（新 pi 进程不再注册）；运行中 session 保持工厂期快照至该 session 结束 | 是 | 保护点：停用不删定义与凭据、base 与兄弟实例不受影响。停用的是 default 承载实例 → 显式重选默认模型（候选 = 其余启用 provider，含启用的兄弟实例，有凭据者优先；无候选不改写 settings.json），结果随 RPC 返回并进 config.defaults 广播。落点：T2（启用态注册可见性同通道）；启停双向专案 = 生长项（论据枚举后 case 表生长，正向断言可并入 T2 预置面） |
| R1b 实例 enabled（解除动作） | false → true 重新启用 | 同上开关反向写 | 同上 | 下次会话加载恢复注册 | 是 | 同正向启停行处置（T2 同案双向，解除断言随其生长项扩展）；保护点：解除通道不受停用拦截（开关自身恒可操作，无谓词锁定） |
| R2 实例 id 唯一性与保留字（一次性语义） | id 全局唯一（实例间互异）且非保留字（`aggregation`，AGGREGATION_PROVIDER_ID 先例）；形态 = 强制递增序号 `${baseId}-<n>`（已裁决，无自定义后缀通道） | id 由 runtime 创建时自动判定生成（裁决：三源占用判定——未占用沿用 base id、已占用生成下一可用递增序号；判定与落盘同在实例文件写锁内——实例清单、auth.json keys、models.json keys 三源均在锁内取值；删除在途与恢复记录里尚未续删的 id 同样视为已占用）；写侧校验保留为防线：生成 id 意外撞已占用 id 或保留字 → 拒绝创建；update 不接受 id 键（id / instanceOf 不可变，携带即拒绝）；读侧同判——文件里的 id 撞保留字或含控制字符按 schema 不符走 R6（聚合行的身份键不因手改文件被实例占用） | runtime 写侧校验（创建前拦截；前端不重复判定，UI 只展示 RPC 返回的实际 id） | 无半成品产生 | 是 | T3（id 判定与占用判定）、B2（与 models.json 撞名的运行时合成面）；保留字拒绝无专案 = 生长项（论据枚举后并入 T3 校验面）；保护点：拒绝时零文件变更——自动判定生成使撞名结构性不可达，写侧校验为纵深防御；重试 = 重新触发创建（自动通道本身不受拦截） |
| R3 实例与 models.json 同 id 撞名合成优先级（R-e，手工编辑态） | 同 id 双定义并存（models.json 手工条目 + 实例注册） | 启动注册时按 pi 既有优先级合成：extension 注册 config 覆盖 models.json config、stored credential（auth.json）覆盖两者 | pi 注册层既有机制（不新增判定层） | 目录来源单一确定、无双条目呈现 | 是 | B2（撞名合成优先级与无双条目呈现）；保护点：不静默删改任一侧文件内容 |
| R4 扩展加载失败（全称失败句·调用点 1，R-b） | provider-live-sync 加载成功或失败 | 失败时全部实例从 pi 模型视图消失（可见性整体绑该扩展进程） | pi 扩展加载机制 | 失败 pi 进程内全部实例不可见 | 是 | T7（同「实例不可见但 base 可用」呈现面承载，失败可见经 T7 出口复用）。取舍：不为「扩展加载失败」单列专案——该扩展是目录投喂单点（C-ext-32），加载失败使全部 catalog 投喂同亡，属 provider-live-sync 既有故障面与既有呈现，超出本功能边界，本设计只保证实例随其消失时「不静默」。保护点：base 与 faux/直连通道不受影响、失败可见（呈现面同 T7 降级出口）；该扩展 tier=infrastructure（ packages/shared/src/mandatory-extensions.json:90），产品禁用通道被 infrastructure_cannot_disable 拦截（ packages/runtime/src/services/extension-service.ts:547-554），「用户禁用致实例不可见」结构性不可达——失败面收窄为加载失败/故障态（簇核实 E-6） |
| R5 单条实例注册失败（全称失败句·调用点 2） | 逐条成功或失败 | 注册循环逐条 try-catch，失败实例跳过、不阻断其余实例；失败两态分断言（C1-3）：结构错注册期同步抛（flush 逐条 catch，不入注册集）、凭据缺失组合错不抛（compositionErrors，实例以 base 形态在册、getError 汇聚）。工厂期注册是暂定的：pi 加载期的 registerProvider 只入 pending 队列不校验，桥在工厂期只记「已排队」，session_start 对账做 bind 后的确认注册——flush 期结构错的实例在此重试，确认失败即撤销并剔出已注册集 | catalog-bridge R4 先例形态（error 日志含 pi 原文与恢复动作；失败实例不入已注册集，文件修复后注册对账自动重试） | 失败实例本会话不可见；其余实例与 base 正常 | 是 | 依扩展加载失败行形态无专案（B2 邻接 base 隔离面）；逐条隔离专案 = 生长项（枚举完成后维持，两态断言面归 T7 与生长项）；保护点：逐条隔离（失败实例不阻断其余实例与 base） |
| R6 provider-instances.json 损坏或不可读（全称失败句·调用点 3） | 合法 JSON、损坏（非法 JSON、schema 不符；开头的 UTF-8 BOM 不算损坏——读侧剥除）或不可读（路径上是非常规文件：FIFO / 目录 / socket / 设备 / symlink；读报错如权限不足） | 启动与写前读取；读前先判常规文件（FIFO 的同步读不报错而是挂起整个 runtime 主进程）；损坏或不可读 → fail-visible：原文件保留原位（不清空、不 rename、不自动重建），降级告警带路径 + 原因 + 恢复指引，错误上报双出口（存储层出口见非功能表第 4 行） | runtime 读侧 fail-visible + config.providers 帧 instancesCorrupted 标记与 instancesCorruption 定位信息（路径 / 原因 / 恢复指引）→ 设置页提示态；pi 侧实例桥对同一损坏判定在对账时撤销实例注册，两侧同一裁决 | 实例整体不可见直至用户修复文件（读侧每次读盘重新判定，修复后重开设置页即恢复，无需重启）；base 正常 | 是 | T7（损坏 fail-visible：原文件原位保留、错误上报双出口）；保护点：用户文件字节不动（含明文凭据的文件不做 quarantine rename——用户失去原位修复入口，与 extras-store quarantine 先例的取舍差异在此）；写侧遇损坏或不可读拒绝写入（不基于空列表写回、不替换该路径），错误带同一份恢复指引 |
| R7 无条件保护：pi models.json | 恒官方一组（M3 规则 1） | 任何实例写路径不得触达 models.json | 阴性静态断言 L1（models.json 写路径无实例 id、实例 apiKey 分支）+ 存储单源构造保证 | 全生命周期 | 是 | L1（真机面 = T2 C 通道断言） |
| R8 无条件保护：pi auth.json | 无 api_key 实例条目（G3/D-2） | 实例凭据只经注册参数注入，任何写路径不得触达 auth.json 实例 id 键；占用是双向的——auth.json 的其它写入口避开实例清单：通用写通道 setProvider 对已被实例占用的 id 拒绝（错误码 `instance_id_occupied`，零文件变更），导入链把实例 id 并入冲突跳过集；入口快检之外，凭据写通道（setProvider / 远程目录同步 / 导入）落盘前在实例文件写锁内再裁一次（runIfIdNotInstance），与创建的占用判定同锁互斥——两条写通道对同一 base id 的并发占用只有一个结局（通用写入先落则创建顺延到下一序号，创建先落则通用写入被拒），auth.json 不会留下遮蔽实例凭据的同 id 条目 | 阴性静态断言 L2（auth.json 写入口键域不含实例 id）+ 写入口运行期判定 | 全生命周期 | 是 | L2（真机面 = T2/T4 C 通道断言） |
| R9 实例删除链（R-a） | 实例记录存在 → 删除 | 单点删除编排：删实例记录 + 防御性清理 auth.json 中该实例 id 的残留条目（不变量由创建期 P-d 三源占用判定保证、此处纵深防御非主防线——簇核实修订 3）+ extras 清理 + enabledModels 与 scopedModels 残留清理 + defaultModel 显式重选（清单见 api.md 删除链节） | runtime 删除编排（instances store 单写方事务式） | 目录即时对新会话面生效；运行中 session 至下次加载 | 是 | T4（删除链与隔离）；保护点：base 与兄弟实例保留、目录无塌陷；删除在途（删记录之后到清理完成之前）被删 id 对新创建视为已占用——其间到达的同 base 创建顺延到下一序号，清理步按被删 id 寻址不误伤新实例，链尾后该 id 恢复可复用；删记录落盘后清理步没有跑完 = 删除中断：中断态（进程内 + 恢复记录）保留，重试同 id 删除即续删剩余清理步，进程退出后由下次启动的后台初始化序列按恢复记录续删（各步按 id 幂等，细则见 api.md「删除中断」段）；id=base id 的首实例删除 = 清除该 id 全部用户侧状态（凭据条目、models.json override 条目、extras 条目、enabledModels 与 scopedModels 残留、defaultModel 重选），与 removeProviderByKind catalog 分支完全同构（簇核实 C3-3，UI 实际通道 ProviderPage.vue:570）；pi 内置/快照定义保留不可删也不需要删（快照恒在，双源聚合无凭据无 override 后该 id 自然不显示，重新添加即重建） |
| R10 OAuth-only provider 新建实例（开放点 3） | 该 provider 无实例 → 触发新建 | 入口拒绝并呈现不支持提示 | 设置页添加流前置校验（创建前拦截） | 无半成品 | 是 | B4；保护点：provider-instances.json 无半成品条目 |
| R11 运行中新增或修改实例（R-c） | 运行中 session 的 pi 进程已按工厂期快照装配 | 设置页新增实例 → runtime store 落盘；不设运行中检测通道 | runtime store（无轮询无 watcher，ADR-0190/ADR-0122；provider-live-sync 周期轮询已退役 extensions/universal/provider-live-sync/src/index.ts:19） | 下次会话加载生效（含同 pi 进程内新会话，经既有 session_start 对账补注册——C1-2）；已运行 session 保持工厂期快照，设置页明示同语义 | 是 | T6（旧 session 断言 = 快照保持语义）；保护点：运行中 session 不中断、不注入半态 |
| R12 实例凭据形态 | 明文字面量或 `$ENV` 模板合法；`!` 前缀（command 形态）非法；空串 / 纯空白串不是凭据 | 含 `!` 前缀的凭据创建 / 更新 → 拒绝并提示不支持；含空串 / 纯空白串的凭据创建 → 拒绝（不配置凭据 = 省略 apiKey 字段；更新传空白串是清除手势，删键不落空串）；文件里的 `!` 前缀凭据读侧同样拒绝（pi 侧实例桥不注册 + error 日志，runtime 凭据判定不按已配置计）——文件是第二入口（手改 / 同步 / 还原），R12 是注册面不变量而不只是入参校验 | 添加流校验 fail-visible（创建前拦截）；读侧拒绝（单条跳过，不阻断其余实例） | 无半成品 | 是 | 生长项（T3 邻接：添加流校验同面，论据枚举后并入其断言）；保护点：不向 pi 注入 shell 执行通道（taiji 侧「不执行 shell」既有红线，provider-credential-resolver RT-7#4 同源） |

## 验收是什么

真机隔离实例三通道验收（A 设置页 UI / B runtime 协议 / C 磁盘三文件 provider-instances.json·models.json·auth.json）
+ 阴性边界轻量静态扫描。重点 = 实例注册可见性、models.json / auth.json 零污染边界、实例生命周期与 base 的隔离性。
所有真机 case 跑隔离数据目录（`~/.taiji-dev/verify-pinst-*`，自建自清理），零真实凭据零真实上游调用
（真实推理连通性为唯一人工验收点，见用户可见结果清单）。验收判据 = acceptance.md 的实机 case 全绿。

## 树形拆分

任务根（case 资产落点按决策 K4；运行配置与运行目录、`.gitignore` 与登记清单文件 `docs/testing/e2e-map.json`、`docs/testing/domain-slices/`（测试-域登记 SSOT，pi-files-hygiene 枝单测登记所需，r2 修订扩入）自动在根内，不列出）：

- `extensions/universal/provider-live-sync/` 注册点：实例注册并入 catalog-bridge 单点，C-ext-32 白名单内
- `packages/runtime/src/` provider-instances store、凭据 resolver 第三源、listProviders 合并、删除链编排、协议应答
- `packages/runtime/test/` 运行时既有测试束随修复适配（r2 修订扩入：跨进程锁回执文案跟进与 process-bundle 桩同步）
- `packages/pi-rpc/src/` pi 子进程出站 env 装配与配置值模板（r2 修订扩入：08-1 `$ENV` 跨进程凭据通道修复落点，实例凭据引用的 env 名在此按名单放行）
- `apps/electron/scripts/` dev 实例装配链（r2 修订扩入：派生端口撞车 fail-fast 预检加固落点——多 worktree 共机下静默加载他人页面会让真机验收拿错页面）
- `packages/shared/src/` 实例类型、ProviderKind 扩展、协议帧字段
- `packages/core/src/` 添加流表单域提交链路，provider-edit-form 同域——id 判定与生成在 runtime 侧，前端展示 RPC 返回的实际 id
- `packages/ui/src/` 设置页 provider 功能件：入口、启停开关、不支持提示
- `packages/renderer/src/` 设置页组件与降级提示态呈现
- `scripts/provider-instances/` 验收 scenario 与静态探针，随交付入库——K4
- `docs/provider-instances/` 本设计族文档
- `.changeset/` 本任务 npm 发布 changesets（三份，dev-merge 门禁要求；b949945fd 起）
- `packages/extension-protocol/src/` 跨进程路径公式 SSOT 所在包（provider-store-paths.ts，第一批 872067b64 交付）
- `extension-dependencies.json` 扩展依赖登记（第一批变更）
- `pnpm-lock.yaml` 第一批扩展依赖声明的 lock 跟随
- `eslint.config.mjs` 根级 lint 规则提额登记：wave-7 config-helper 超行拆分后的 max-lines 上限登记落点（cbced2111 起），交付伴生的工具面登记，不承载产品语义

禁改路径：

- `packages/runtime/src/generated/` 构建产物只许 packages/runtime/scripts/gen-builtin-providers.mjs 重生（C-build-07 锚点族，手工编辑会被 check-pi-sync 拦）
- `docs/DESIGN.md` 视觉设计权威，本任务无视觉范式变更，不改

| 枝名 | 目标 | 依赖 | case |
|---|---|---|---|
| trunk（主干先行） | 实例存储 store（原子写+锁+0600+宽容读）、注册点并入、添加流改造（id 判定 D-3 + 凭据落点迁移）、消费方合并（listProviders / resolver 第三源 / defaultModel 有效性源）、协议帧扩展、删除链编排、fail-visible 双出口 | — | T1、T2、T3、T4、T5、T6、T7 |
| opendesign-support | taijiExtra 附加段实例化：模型源 = 模板快照⊕远程元数据（非 getBuiltinModels 路）、附加段凭据注入与删除链同规则 | trunk（存储与注册点落地后） | B1 |
| failure-guards | 同 id 撞名合成优先级（R3）、保留字与占用校验拒绝语义（R2）、损坏 fail-visible 细则（R6） | trunk（id 判定与添加流） | B2（T7 为损坏主面） |
| zcode-mirror | zcode provider 同步纳入实例（按 id 1:1 原样映射，zai-coding-cn 类豁免先例形态） | trunk（listProviders 合并实例后） | B3（开放点 5 已裁决：包含） |
| oauth-boundary | OAuth-only provider 新建实例拒绝 + 明示提示 + 无半成品保证 | trunk（添加流改造） | B4（已裁决一期不支持） |
| pi-files-hygiene | 阴性静态断言三件随交付入库：L1 models.json 写路径域、L2 auth.json 写入口键域、L3 单写方 + extensions 只读 | trunk（存储单源落定后；断言式按定稿代码对齐，D1a 疑虑 5） | L1、L2、L3 |

## 非功能设计

| 项 | 类别 | 不做会怎样 | 预计多久出问题 |
|---|---|---|---|
| provider-instances.json 文件权限 0600（含明文 api key；先例 packages/runtime/src/services/auth/auth-storage.ts:27 OWNER_READ_WRITE_MODE=0o600，写入与 chmod 同施 ：76-77,:88,:96；读路径对既存宽权限文件——同组 / 其他用户任一权限位——收紧到 0600，收紧失败只告警不阻断读；文件系统不认权限位时（如 Windows）无可收敛，不告警） | 安全（凭据明文落盘面） | 明文凭据对同机其他用户与备份/同步工具可读；手工创建 / 备份还原的宽权限文件在首次经 store 写入前持续可读 | 首个多用户机器或纳入云备份的场景即暴露——不做则上线即带病 |
| 写侧原子写 + 跨进程 mkdir 锁（唯一名 tmp `<文件名>.tmp-<pid>-<随机段>` → 写入 + fsync → rename，auth-storage writeFileAtomic 同模式；withFileLockAsync 单次取锁）。并发写语义 = 锁冲突即拒绝：交叠的写请求里未取到锁的一方收到 ELOCKED 错误、零文件变更，不排队、不重试、不后写覆盖（重试归调用方）；ELOCKED 文案只陈述取锁失败方能判定的事实——另一写方可能仍在临界区、本次写入未执行，恢复指引 = 先稍后重试本次写入，仅当确认没有进程在写该文件时（如上次写进程异常退出后的残留）才删除锁目录；每次写是锁内整文件读-改-写，同 id 并发改写不存在交错终态。删除不留墓碑：删实例即删条目，同 id 可被后续创建复用；唯一例外是清理步还欠着的时候——步骤 1 落盘后、链尾前在实例文件旁挂一份恢复记录（`<实例文件>.delete-pending.json`，只记被删 id / 首实例标记 / 首删预读的默认模型，不含凭据），链尾成功即清除，进程退出后由下次启动续删——它是未完成清理的登记，不是 id 墓碑，续删完成后同 id 照常复用。崩溃残留：写方在 tmp 写成后 rename 前被杀，残留 tmp 含未提交的明文凭据——runtime 构造 store 时回收本文件 tmp 家族（写方进程已死或 pid 段非法即删——进程存活是事实查询，不按文件年龄推测；写方仍活视为写入在途不动并出一行告警；pid 被复用时该进程退出后的下次构造再回收；任一步写失败先删本次 tmp 再上抛） | 可靠性 / 安全 | 半截 JSON 使 T7 损坏态常态化；runtime 写与 pi 扩展读撕裂（扩展读侧同步读，无锁可见半态）；交叠的写请求静默丢失或互踩同名 tmp；含明文凭据的孤儿 tmp 永久滞留 | 首次并发写交叠（保存与删除链同时触发）、首次写中途崩溃或断电即出 |
| 存储格式演进处置：schema 带版本号字段（version 恒写 1、读侧不解读，对齐 extras-store 文件形态先例），格式演进只增不改——新增可选字段按缺省值兼容读旧格式、未知字段忽略，读侧对缺失/未知形态降级为默认值继续服务不丢用户数据；破坏性变更（改既有字段语义）不入一期，重审触发见显式不做表 | 演进 | 第一次新增可选字段时旧读侧崩或丢用户数据 | 第一次 schema 增量（加可选字段）时 |
| 扩展注册失败 fail-visible 双出口（R-b 降级统一出口）：扩展层 = provider-live-sync 具名 logger error（落 pi.appendEntry 持久化 + TAIJI_AGENT_DEBUG 文件日志，catalog-bridge 既有通道）；存储层 = config.providers 帧 instancesCorrupted 独立标记 + instancesCorruption 定位信息 → 设置页提示态（带实例文件路径、原因与恢复指引；corrupted? 字段先例 packages/shared/src/protocol.ts:2688-2702；独立命名理由 = 语义分界「隔离可找回 vs 原位修复」，簇核实 F-2）；pi 侧实例桥对同一损坏判定在对账时撤销实例注册，不保留上一份注册集。每层一个出口，不新增第三呈现面；设置域故障不进对话流 system-notices（受众错位，system-notices 登记表 registry 判据表 1-10 行通道） | 可观测 | R-b 实例静默消失，用户误判 key 失效去重复配置 | 第一次扩展加载失败或文件损坏即出 |
| pi 契约漂移探测扩项（R-f）：C-proc-08 门禁（check-pi-semantics.mjs）增 ProviderConfigInput 字段域与 registerProvider 语义探测项 | 上游依赖门禁 | pi 升级改注册契约打穿实例注册层，实例静默失灵且无门禁拦截 | 下一次 pi 版本 bump 时 |
| 实例 id 持久化契约：只增不改名（quota fetcher id「只增不改名」同型先例；provider id 全链身份键 F1） | 兼容 | 改名即断链：defaultModel、enabledModels pattern、extras、zcode 镜像、quota 匹配全部失配且无护栏 | 第一次「想给实例改名」的产品需求即出 |

### 显式不做

| 项 | 理由 | 题目提及 | 重审触发 |
|---|---|---|---|
| 拦截/替换 auth.json 文件读取（注入 CredentialStore 形态） | 上游 F8 Route C 已排除：CredentialStore 经宿主装配层构造（ModelRuntime.create options.credentials 缺省构造 DefaultAuthStorage；注入口 options.credentials 与 options.modelRuntime 仅装配层可达），扩展 API 面无注入通道（簇核实 C3-1）；fs 猴补脆弱且与 pi OAuth refresh 写回互踩；M2 提案已被用户裁决修正为方案 1（M4 批准） | 否（M2 提案手段已被用户自行修正，上游会话分析（运行目录存档）归入不做/边界） | pi 上游提供 CredentialStore 注入点或 stored-credential 优先级可配置时 |
| 修改 pi 源码 / fork | 仓库 AGENTS.md [MANDATORY] 红线：不修改 pi 源码、不提 PR、不 fork；pi 没有的能力由 taiji 扩展机制自实现 | 否 | pi 上游原生提供等价多凭据实例能力时（届时本功能整体重审，含退役可能） |
| 实例写入进 pi models.json（Route A' 形态） | M3 规则 1 原话「models.json 应该只有一组，永远是官方的一组」；上游 F8 Route A' 已排除（污染官方组 + 模型清单静态复制维护成本） | 否（用户原话即要求不做） | pi 扩展注册契约破坏（上游 R-f）且无替代挂点时 |
| provider-instances.json 版本化迁移框架（版本分叉迁移器） | 文件由 runtime 唯一写方、字段个位数量级；schema 已带 version 字段（恒写 1、读侧不解读），演进由「只增不改 + 缺省值兼容读」承载，无需按版本分叉的迁移器 | 否 | schema 出现破坏性变更（改既有字段语义而非新增字段）时 |
| 实例批量导入/导出、多 profile 隔离 | 题目未提及；单用户桌面场景无此需求信号，加了即投机通用性 | 否 | 用户提出多账号批量迁移需求时 |
| 运行中实例变更检测（轮询、文件 watcher、周期对账） | ADR-0190 禁周期性机制、ADR-0122 禁监视存储模拟实时；provider-live-sync 周期轮询已退役（ extensions/universal/provider-live-sync/src/index.ts:19）；实例变更走「新会话生效 + 设置页明示」（决策 K1） | 是（上游 R-c 与 M2「运行时替换」的热更意图，用户以方案 1 裁决隐含接受加载时同步现状） | pi 上游提供 refresh RPC 或注册变更事件通道时 |
| 实例凭据 `!command` 形态 | 向 pi 注入 shell 执行通道扩大攻击面；taiji 侧既有红线「不执行 shell」（provider-credential-resolver RT-7#4 同源） | 否 | 用户提出 command 凭据需求并经安全评审时 |
| 实例级模型清单裁剪 UI（schema 预留 models? 字段前向兼容，一期添加流不产生该字段） | G8 锚定「实例模型集 = base 模型集」（T2 断言面）；裁剪是未被提出的新自由度，加了即投机 | 否 | 用户提出实例级模型裁剪需求时 |
| 实例级端点 baseUrl / 请求头 / authHeader（2026-12-04 用户裁决移除出实例面，原契约字段退役） | 同一 provider 的多实例差异 = 凭据 key / 实例 id / 模型启停；端点与请求头属 provider 定义层，实例覆盖端点曾造成凭据与端点错配（07-1 缺陷面随修订消失）；存量键读侧忽略、重写剥除（api.md 修订说明） | 否（多账号配不同网关的表述出自 trunk 契约注释，非用户原话；用户 2026-12-04 明确「同一个 provider baseUrl 就应该是一样的」） | 用户提出同一 provider 多账号需指向不同端点的需求时（届时评估走自建 provider 入口还是恢复实例覆盖） |
| 实例级模型启停入口（override 预留位的启停操作面；实例差异维度中的「模型启停」一期仅指整实例 enabled 开关） | override 预留位一期添加流不产生、裁剪 UI 不做（上一行）；「启停」用户可感知入口 = 整实例 enabled 开关（T3），模型级启停无操作面 | 否 | 用户提出实例级模型裁剪/启停需求时（与上一行同触发） |

### 编号对照

本阶段引用的编号均为外部输入文件的登记编号，语义以来源文件为准：
`M1～M4` = 上游会话分析（运行目录存档）的用户原话锚；`D-1～D-4` = 同上游会话分析的裁决记录
（用户已批准事项）；`F1～F8` / `R-a～R-f` = 同上游会话分析登记的事实候选/已排除方案/风险清单
（D2 三簇核实判定与证据见 fact-check.md 论据表与核实记录节）；`C-ext-32` = docs/constraints.json 约束登记
（模型可见性投喂单点）。`R1～R12` = 本文「开关与状态转移」表行号；`K1～K5` 与开放点 = 本文关键设计决策与裁决登记项（开放点 1-5 全部已裁决落定）；
`G1～G10` = 本文目标清单编号。修剪清单编号（card-xx/x 格式）本阶段未产生，修剪阶段出现时由本节登记对照。

| 编号 | 含义 |
|---|---|
| R1-R12 | 本文「开关与状态转移」表行号 |
| K1-K5、开放点 1-5 | 本文关键设计决策与裁决登记项（全部已裁决落定） |
| G1-G10 | 本文目标清单编号 |
| <!-- 修剪清单编号对照由修剪阶段登记；外部编号语义见上方文字说明 --> |  |
