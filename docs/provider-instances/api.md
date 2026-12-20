# API 文档（交付物自身的对外接口）

> **[HISTORICAL 2026-12-13]** 本文件「挂点」节指向 `extensions/universal/provider-live-sync/src/catalog-bridge.ts`
> 的行锚已失效（该模块随目录投喂删除，见 ADR-0154 SUPERSEDED 注记）：现行注册点 = 同包 `instances-bridge.ts`，
> 「工厂期注册 + session_start 对账」的结论不变，但 pi 内置实例的模型源已改为 pi 内置快照（`getBuiltinModels`），
> 不再叠加目录投喂并集；`touched` / `rebuildAfterInstanceWithdrawal` 原位重灌机制随目录投喂一并删除
> （注册面变化改由本桥的注册面指纹差集 unregister + register 承担）。其余各节（RPC 面 / 存储契约 / 删除链）未受该删除影响。

<!-- 与外部接口核实表（fact-check.md）无冲突：这里写「我们提供什么」，那里写「宿主给我们的东西长什么样、依据在哪」。
     不适用的类目保留小节标题并在其下写「不适用：理由」——不要为凑标题编造内容。 -->

交付物 = 三层接口：runtime RPC 读写面（前端消费）、provider-instances.json 存储契约（runtime 写 / pi 扩展读）、
pi 扩展注册挂点（pi 消费）。行号引用已按 D2 三簇核实定稿（判定与证据见 fact-check.md 论据表；三簇报告全文见其核实记录节）。

## 命令

runtime RPC 读写面。**取舍：新增专用 RPC，不复用 config.setProvider / config.removeProviderByKind（UI 实际删除通道，ProviderPage.vue:570；config.deleteProvider 为向后兼容并存入口，两入口共享删除前置件）**——理由：既有写侧按
kind 分流（`config.removeProviderByKind` 的 kind 判别， packages/shared/src/protocol.ts:1329-1330），
catalog/custom 语义（凭据落 auth.json、models.json override）与实例语义（凭据落自有文件、零 pi 文件写入）
在写策略上正交；塞进既有 handler 会让「实例」成为第三种 kind 混入 catalog 写策略链，handler 膨胀且破坏
「实例写路径零 pi 文件」的构造保证（design 开关表 R7/R8）。列表查询**不新增**：实例行走既有
`config.getProviders`（`config.providers` 帧下发，见下）。

| RPC（新增，命名待 D3 对齐协议命名惯例） | 语义 | 失败语义 |
|---|---|---|
| config.providerInstances.create | 创建实例（入参含 instanceOf、凭据、可选 name；无 id 入参——已裁决：不允许自定义后缀，id 由 runtime 生成）；id 判定与生成在 runtime 侧按 D-3 占用规则（三源 = 实例清单 ∪ auth.json keys ∪ models.json keys，簇核实 P-d/C3-5；三源均为 runtime 读取物，前端不重复判定）：base id 未占用 → 沿用 base id，已占用 → 自动生成强制递增序号 `${baseId}-<n>`（n 取下一可用值，已裁决）；判定与落盘同在实例文件写锁内（三源均在锁内取值；删除在途的 id 与恢复记录里尚未续删的 id 视为已占用）；撞保留字返回结构化拒绝原因；RPC 返回实际生成的 id，UI 展示实际结果 | 拒绝不落盘（开关表 R2 / R10 / R12）；入参校验失败同样拒绝不落盘（`instance_field_invalid`，见下方「入参校验与字段上界」）；写入撞锁 = ELOCKED（锁冲突即拒绝，见「存储」节） |
| config.providerInstances.update | 更新实例字段（name/apiKey）；凭据形态校验拒绝 `!` 前缀（开关表 R12）；id / instanceOf 不可变——payload 携带即拒绝；apiKey 传空白串 = 清除（删键，不落空串）；调用方 = 设置页实例行的展开编辑体（实例行与内置 provider 行同样可编辑，保存走本 RPC 而非 config.setProvider） | 校验失败不落盘（含入参校验失败，同下）；目标不存在 `instance_not_found` |
| config.providerInstances.delete | 删除实例（触发删除链编排，见「挂点」前删除链清单） | 单点编排，失败 fail-visible |
| config.providerInstances.setEnabled | 启停（写 enabled 字段，注册层过滤）；停用的是 default 承载实例时显式重选默认模型（候选 = 其余启用 provider，含启用的兄弟实例，有凭据者优先），成功回执随 `config.defaults` 广播新默认 | 不删定义与凭据；目标不存在 `instance_not_found` |

通用写通道防线（开关表 R8/R9）：`config.setProvider` 对已被实例占用的 provider id 拒绝，错误码
`instance_id_occupied`、零文件变更——通用通道按 id 往 auth.json / models.json 写同 id 条目，pi 侧 stored
凭据优先于实例注册参数，实例文件里的原 key 会静默失效而列表仍显示该实例已连接（显示 ≠ 生效）。实例字段
改经 `config.providerInstances.update`。设置页同 id 走通用添加流（OAuth 分支）时前置拦截并提示该 id 已被实例占用。

入口快检之外，凭据写通道在落盘前还有一道锁内裁决（`ProviderInstancesStore.runIfIdNotInstance`）：`setProvider`、
远程目录同步、provider 导入经 ConfigService 拿到的凭据写通道，都先在实例文件写锁内重读实例清单，id 已被
实例占用即以同一错误码拒绝、auth.json 零写入。为什么要两道：入口快检与凭据落盘之间有 await 窗口，实例创建
可以插入（首实例 id = base id），快检通过后 auth.json 条目照样写入并遮蔽实例凭据。创建的占用判定
（`store.addWithId`）与这道裁决同在一把锁内——两边的「读对方 + 写自己」互斥后，通用写入先落则创建顺延到
下一序号，创建先落则通用写入被拒，两个文件不会各留一条同 id 记录。

入参校验与字段上界（runtime 编排层单点，`describeInstancePayloadProblem`；上界常量 = `INSTANCE_FIELD_LIMITS`，均在
packages/runtime/src/services/provider-instances-service.ts）：create / update 的 payload 在运行时逐字段校验，协议 payload 类型
只是编译期约束，renderer 之外的客户端（远程互连 / 脚本）直达 RPC 时同样受检。

- 字段白名单：create 只收 instanceOf + 载荷字段（name / apiKey），update 只收载荷字段（name / apiKey）；
  其余键（id / instanceOf / models / enabled / baseUrl / headers / authHeader / 任意自定义键）一律拒绝，不静默丢弃。
  baseUrl / headers / authHeader 曾是实例载荷字段，2026-12-04 设计修订移除（端点与请求头属 provider 定义层，
  实例差异 = 凭据 key / 实例 id / 模型启停；存量实例文件里的这些键读侧忽略、下次重写剥除，不判损坏）。
- 类型：字符串字段必须是字符串（`null` 不算未传）。
- 控制字符（U+0000–U+001F、U+007F）的字符串一律拒绝——落盘后会进入日志、HTTP 头与路径。
- 字段上界（超限拒绝、不截断；截断会让凭据静默变成另一个值）：name ≤ 200、apiKey ≤ 4096 字符。
- 校验失败的回执 = error envelope，code `instance_field_invalid`，message 为具体字段与判定。

明文查看：**复用** `config.revealProviderApiKey` 既有通道（ packages/runtime/src/transport/settings-message-handler.ts:188
路由 → packages/runtime/src/transport/provider-message-handler.ts:241-252 消费 `resolveProviderApiKeyRaw`），
不新增第二明文通道——前提 = 凭据 resolver 第三源（provider-instances store，只读消费）接入
`resolveProviderApiKeyRaw`（源优先级单点 = sources 数组， packages/runtime/src/services/auth/provider-credential-resolver.ts:255-268）。
**第三源位次定稿：auth.json → instances → models.json（插位次 2）**——pi 实际生效序 = stored（auth.json）
> 扩展注册 apiKey > models.json apiKey（ node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js:208-210），resolver 四消费形态（reveal /
hasProviderCredential / listIds / zcode 凭据）须与 pi 生效序同序才能守住「显示 = 生效」；错序在撞名异常态
（首实例 id=base id 且 base 为 custom 条目、或手工编辑 R-e）会产生「显示 A、实际用 B」。D2 撤销初稿
「auth.json → models.json → instances」建议（簇核实 F-1）。实现义务：resolver 头注释 sources 声明段
同批补第三源登记行（约定落代码单源）。远程可达性裁决沿 ADR-0144 的连接管理器判据（connection-manager.ts 的 301 行），实例明文不放宽。

端点解析与凭据同源：`resolveProviderBaseUrl`（消费方 = tts-service 的 MiMo baseUrl 预填，按 Key 带入命中的
id 取端点）读 provider 定义层——① models.json provider 级网关值 → ② 内置 catalog；实例不参与端点解析
（2026-12-04 设计修订：实例不携带端点覆盖，同 provider 的多实例共享同一端点——Key 若从实例源命中，
端点 = base 定义端点，凭据与端点同属该 provider 的生效定义，不存在错配）。

导入链挂点（簇核实 C1-6）：provider-importer 冲突跳过集 existingIds = models.json keys（getProviderNames）
∪ 实例清单的 id（ConfigService 在 preview 与 apply 两个时点各取一次同一集合）。裁决 = 跳过：撞实例 id 的
provider 在 preview 标 `duplicate-id`，apply 记 `skipped`（reason `duplicate`，duplicate 语义先例
 packages/runtime/src/services/migration/provider-importer.ts:382-383），凭据不写 auth.json、定义不写 models.json。为什么不接受撞名：首实例的 id 就是
base id，导入凭据落 auth.json 后 pi 侧 stored 凭据独占解析，实例文件里的原 key 静默失效而列表仍显示该实例
已连接（R8「auth.json 无 api_key 实例条目」经导入路径被击穿）。快检之后、凭据落盘之前实例才占用的，由凭据
写通道的锁内裁决拒绝（`instance_id_occupied`）；导入链按同一语义收口——该条记 `skipped`（reason
`duplicate`），不记 `failed`，与冲突跳过集的结果一致。

provider 列表下发协议扩展（ packages/shared/src/protocol.ts:2692 `config.providers` 帧消费侧扩展点）：

- `ProviderKind` 增第四值 `'instance'`（现值 'catalog' | 'custom' | 'aggregation'， packages/shared/src/provider.ts:133）；
  聚合层（listProviders）标注，renderer 据此收窄操作——与 wave1 DM1 同机制。
- `ProviderInfo` 增 `instanceOf?: ProviderId`（指向编译期快照内置 id）；前端实例行标识与按 base 分组都吃这个字段
  （无独立「新建实例」入口——创建时 base 占用判定由 runtime 侧三源完成，见 create RPC 行）。
- 帧级 `corrupted?: boolean` 字段已有先例（models.json 损坏信号， packages/shared/src/protocol.ts:2688-2702，
  注释锚定「已隔离为 .corrupt-* 副本、提示可找回」）；实例存储损坏**定稿为同帧独立 optional 字段
  `instancesCorrupted?: boolean`，不并入既有标记**——两者用户动作指引不同（corrupted = 隔离可找回；
  instancesCorrupted = 原位保留、提示原位修复，合并会迫使一处语义说谎）；命名与同帧多源损坏限定先例
  （config.providerCatalogsRefreshed 的源限定 corrupt 数组）同 style。置位条件 = 内容损坏（非法 JSON / schema
  不符）或不可读（路径上是非常规文件、权限不足等读错误），两者对用户是同一件事——实例行缺席、内置
  provider 行照常下发、原位修复后恢复。实现义务：字段注释写明与 corrupted
  的语义分界。设置页提示态消费（design 非功能表第 4 行存储层出口）。
- 帧级 `instancesCorruption?: ProviderInstancesCorruption` = 降级态的定位信息，只在 `instancesCorrupted`
  置位时随同一帧下发（`config.getProviders` reply 与 `config.providers` 广播同标）：`path`（实例文件完整
  路径）、`kind`（`corrupt` = 读到了内容但不是合法实例文件；`unreadable` = 路读不了）、`reason`（定位到的
  判定：非法 JSON 的解析错误 / `instances[i]` 的字段名与判定 / 文件形态或 OS 错误码）、`recovery`（恢复
  指引）。原因只含定位信息、不含条目值——文件含明文 key，这段文本进设置页 DOM。数据源 = store 同步查询
  `corruptionSync`，与同一时刻的降级告警出自同一次判定；旧 runtime 与只读替身不携带时设置页回落不带定位的
  通用文案。恢复不要求重启：读侧每次读盘重新判定，修复后重开设置页即恢复，新会话按修复后的内容加载。

## 工具

不适用：本功能无模型可调用工具（纯设置域写侧 + pi 扩展注册，不经 LLM 工具面）。

## 配置

不新增 settings.json 键。实例默认模型沿用既有 `defaultModel`（settings.json）——前提 = 实例 id 进入
findValidDefaultModel 有效性判定源（ packages/runtime/src/infra/pi/pi-provider-store.ts:567 主函数 findValidDefaultModel；
:629-641 getDefaultModel auto-fix 写回面（updateSettingsFields :632 + console.warn :638）；:391 adjudicateOverrideDefault（簇核实 F-1 建议 3 修正锚点）），
接入形态定稿：主函数取 models.providers 判定处（:603）叠加实例模型集查询（实例在册 → 按实例模型集裁定 :595-598，
同 catalogOnly 副路径形态；实例清单读取 :535、兜底候选循环 :553-559），不另起第二 auto-fix 链；否则用户选实例模型为默认会被静默改写进 settings.json
（T5 防回归面）。停用 / 删除承载默认的实例 → 显式重选（setEnabled 与删除链步骤 6 共用
pickEnabledDefaultModel，实例清单作为候选源注入：启用的兄弟实例进候选、有凭据者优先、被停用的实例不进
候选），结果写回 settings.json 并随 `config.defaults` 广播；无候选时不改写 settings.json。
惰性兜底（findValidDefaultModel 末端的凭据优先重选）同规则：被停用实例的 id 不作候选，启用且带凭据的
兄弟实例作候选。enabledModels 沿用既有 pattern 机制（`<id>/*`， packages/runtime/src/infra/pi/ packages/runtime/src/infra/pi/pi-enabled-models.ts:42-49、
pattern 在 :46，上游 F1）。

实例模型集的 runtime 读侧取数单点 = `resolveInstanceExecutableModels(instance)`（packages/runtime/src/services/
provider-catalog.ts；展示侧数组投影 = `getInstanceVisibleModels`），按 pi 侧实例桥的**注册形态分型**：

| 形态 | pi 侧注册 | 可执行集（判「pi 能不能跑」的唯一取数源） |
|---|---|---|
| 同 id 实例（id === instanceOf，首实例常态） | 省略 `models` = 真继承 | 内置目录 ⊕ pi.dev 目录 ⊕ models.json（provider-composer applyExtension 的 `!config.models` 分支）→ runtime 取快照 ⊕ **pi 自己落盘的 `<piAgentDir>/models-store.json` overlay**（`getPiVisibleOverlayState`） |
| 后缀实例（id !== instanceOf） | 显式携带内置快照（`getBuiltinModels`） | 编译期快照（`builtin-providers.json`，与 pi-ai 内置目录同源）→ runtime 取 `getBaseDefinitionModels` |
| 附加段 provider（taijiExtra） | 同 id / 后缀同形，一律显式携带 | 模板 ⊕ 远程元数据（同 id 与后缀一致；实例行取 `getBaseDefinitionModels` 附加段分支） |

所以「不并入 pi.dev 目录 overlay」只对**后缀实例**成立（后缀实例在 pi 里没有同 id base 定义可继承，把 overlay 模型算进实例集
等于让用户把 pi 侧未注册的模型选成实例默认，切模型当场 `Model not found`）；同 id 实例相反，少报 overlay 模型会让它在选择器
消失，并把用户设的合法默认模型判失效改写 settings.json。

但同 id 实例的 overlay 取数**只认 pi 自己落盘的那份**（`<piAgentDir>/models-store.json`）：taiji 自刷缓存
（`<dataDir>/provider-catalog-overlay.json`）pi 进程从不读，两份源各自刷新、自刷缓存可以领先（进 Provider 页触发
`config.refreshProviderCatalogs` 而 pi 尚未刷新）；按领先条目放行默认模型，pi `set_model` 会报 `Model not found`，且
`__taiji_refresh_models__` 走 `allowNetwork:false` 救不回来。领先窗口内的判定 = pi 暂不可执行（base 行的展示合并视图
仍含该模型；同 id 实例行按可执行集展示，与 pi 一致——选择器上不会出现切不过去的模型）；恢复路径 = pi 下一次目录刷新
（RPC 启动后台刷新 / 重开会话）把条目写进 store，taiji 侧无需动作。

pi store **不可用**（文件缺失 / 损坏 / 无该 base 条目）时判定材料为空，runtime 按 pass-through 处置：不判默认模型失效、
不改写 settings.json，原值直传 pi 由执行侧报错（与 base provider 的 never-seen 态同语义）——「pi 还没刷新过目录」不等于
「用户选的模型不存在」。另一处口径差异：缺 `lastModified` 的 store 条目 pi 自己的 `isNewer` 恒不并入（dist/core/
remote-catalog-provider.js:50-52 / :53-55），runtime 同判（不并入可执行集）——展示侧合并视图「缺时刻视为 fresh」的 legacy
口径不沿用到执行侧。

同 id 形态的登记差额（有意不补，显式 debt）：runtime 可执行集不含 models.json（该文件读侧在
infra 层，services 不 value import infra），pi 侧同 id 继承会并进 models.json 模型。两处可见后果：① **默认模型**——默认
指向 models.json 独有条目时判失效并 auto-fix 改写 settings.json（用户需重选）；② **列表可见性**——同 id 实例行取代 base 行
（provider-config-helper 用实例行顶掉同 id 的 catalog / custom 行），实例行模型集不含 models.json → 该 provider 一旦有同 id
实例，其 models.json 自定义模型在设置页与模型选择器**整体消失**（后缀实例不影响 base 行；本分支「models.json custom
models stay switchable」在该场景的残留）。差额在目录投喂删除前同样存在（旧口径 = 合并视图，从未含 models.json），不是本分支
引入的回归；并列修复方向 = 把 models.json 模型源注入 services 层（两处一并消除）。

设置页实例行与模型选择器（`listProviders` 实例行）、默认模型有效性裁定（`adjudicateInstanceDefault`）两处取同一取数单点（G8：
视图不分叉；实例行经 `getInstanceVisibleModels` 展示投影，裁定侧读 `resolveInstanceExecutableModels` 的状态）；zcode 镜像的附加段模型源另有取数（`getTaijiExtraModels`，模板 ⊕ 远程元数据）——zcode 是另一引擎，
不受 pi 注册集约束。与 pi 侧实例桥的注册清单同一集合（同指**对话模型集**——runtime 不建模 pi 的图像 / 分类器操作模型；
跨端一致性断言 = extensions/universal/provider-live-sync/src/__tests__/instances-bridge-pi-runtime.test.ts）。
实例自带 `models` override 时整表覆盖该集合（存在即覆盖）；override 条目按 id 在 base **定义集**里折叠（内置快照 / 模板 ⊕ 远程元数据）
——条目是模型选择，端点与协议只能从定义折叠，查不到 id 就丢弃并 warn（taiji 两侧自建策略：runtime `resolveInstanceModels`
与 pi 侧实例桥 `foldOverrideEntries`）。pi 自身对 `config.models` 逐条写入、**不按定义集过滤、不告警**（provider-composer.js:189-196
applyExtension → :132-152 extensionModelFromDefinition 只从 defaults 借 api / baseUrl，组不出时整个 provider 组合抛错；语义登记 PS-116）。
overlay 独有 id 因此在两侧同样选不到；全部丢弃视同缺省（回到上表的继承集）。

## 存储

位置：`<dataDir>/provider-instances.json`（路径推导走既有 dataDir 动态推导函数，禁硬编码——仓库路径红线；
具体推导函数落点待 D3 对齐 `packages/shared/src/paths.ts` 惯例）。权限 0600（明文 api key；先例
 packages/runtime/src/services/auth/auth-storage.ts:27 OWNER_READ_WRITE_MODE，写入 mode + chmod 同施 ：76-77,:88,:96）。读路径发现既存文件对
同组 / 其他用户开放了权限位（手工创建、备份还原的 0644 等）时收紧到 0600 并出一行告警；收紧失败
（属主不是当前用户等）只告警不阻断读，告警带路径 + 原因 + 恢复指引。chmod 不报错但权限位不变 = 文件
系统不认权限位（Windows 上常规文件恒报 0666，访问控制归 ACL，store 自己写出的文件同样收不到 0600）：
无可收敛，不告警；判定只看回读事实，不判断平台。

Schema（字段注释写「为什么是这条」）：

```jsonc
{
  "version": 1,                    // 恒写 1、读侧不解读：对齐 extras-store 文件形态先例（ packages/runtime/src/services/provider-extras-store.ts:254-258
                                   // 恒写 version:1）；版本化迁移框架已在显式不做表，演进由宽容读策略承载
  "instances": [                   // 数组：实例与 base 平级（G7），顺序即设置页呈现序（不引入排序字段）
    {
      "id": "anthropic-2",         // 全链身份键（上游 F1）；首实例可 = base id（D-3：占用判定未占才沿用）；
                                   // 后缀形态 = 强制递增序号 baseId-<n>（已裁决：强制递增序号，不允许自定义后缀——开放点 1 关闭）；保留字 aggregation 拒绝；
                                   // 持久化契约只增不改名（design 非功能表末行）
      "instanceOf": "anthropic",   // 必填，= 编译期快照内置 id（pi catalog ∪ taijiExtra，快照成员判定 F4）；
                                   // 只允许指向快照 id、不允许指向另一实例 id——为什么：杜绝链式实例化，删除语义与
                                   // 模型源路由才可单跳判定（模型源 = instanceOf 的 base 定义，G8）
      "name": "Anthropic 工作",    // 展示名；缺省 = base 模板名 + 实例后缀；仅展示，不参与身份判定
      "apiKey": "...",             // 实例凭据唯一落点（G3/D-2）；明文字面量；$ENV 模板原样透传（pi 侧展开，
                                   // 与 pi catalog 凭据同语义，上游 F3）——模板引用的环境变量由 runtime spawn pi
                                   // 时按引用名放行进 pi 子进程 env（出站白名单之外按名放行，不在白名单内的变量
                                   // 到不了 pi 就展开失败）；`!` 前缀（command 形态）写侧创建 / 更新即拒，读侧
                                   // （pi 侧实例桥、runtime 凭据判定）同样拒绝（design 开关表 R12）；
                                   // 空串 / 纯空白串不是凭据：create 即拒（不配置凭据 = 省略本字段），
                                   // update 传空白串 = 清除（删键）
      "models": [ ],               // 可选 override 预留位：一期添加流不产生、读侧宽容支持（存在即整表覆盖该实例
                                   // 模型集——pi 侧实例桥、runtime provider 列表实例行、默认模型有效性裁定
                                   // 三处同一判定）；override 条目为模型选择（id / enabled），不携带端点改写
                                   //（2026-12-04 设计修订：端点属 provider 定义层）；裁剪 UI 不做（design 显式
                                   // 不做表）；字段保留只为前向兼容
      "enabled": true              // 缺省 true；false = 注册层过滤不注册进 pi，定义与凭据保留（design 开关表 R1）
    }
  ]
}
```

存储字段修订说明（2026-12-04，用户裁决）：实例的 baseUrl / headers / authHeader 三字段自本修订起移除——
同一 provider 的多实例差异 = 凭据 key / 实例 id / 模型启停，端点与请求头永远随 provider 定义（pi 内置端点
或 taijiExtra 模板值）。存量实例文件里已落的这三个键：读侧忽略（不论取值形态，先于类型校验剥离，不进损坏判定、不参与解析输出），下次实例
重写时随白名单序列化剥除；需要不同端点的用户走自建 provider 入口（该入口的 baseUrl 语义不变）。

原子性与损坏行为：写走原子写（唯一名 tmp `<文件名>.tmp-<pid>-<随机段>` → 写入 + fsync → rename，
auth-storage writeFileAtomic 同模式）+ 统一 mkdir 锁 withFileLockAsync 单次取锁——锁冲突即拒绝：
未取到锁的写请求收到 ELOCKED 错误、零文件变更，不排队不重试（并发写语义声明见 design 非功能表
「写侧原子写 + 跨进程 mkdir 锁」行）。ELOCKED 文案只陈述取锁失败方能判定的事实：锁被占用（另一写方
可能仍在临界区，本次写入未执行），恢复指引 = 稍后重试本次写入，仅当确认没有进程在写该文件时（如上次
写进程异常退出后的残留）才删除 `<文件>.lock` 锁目录。写方在 tmp 写成后 rename 前被杀留下的 tmp 含未提交的明文凭据，
runtime 构造 store 时回收本文件 tmp 家族（写方进程已死或 pid 段非法即删——进程存活是事实查询，不按文件
年龄推测；写方仍活视为写入在途不动并出一行告警）；任一步写失败先删本次 tmp 再上抛。损坏（非法 JSON / schema 不符）
→ fail-visible 原位保留，不清空不 rename 不自动重建（T7；与 extras-store quarantine 先例的取舍差异 =
本文件含明文凭据，rename 会让用户失去原位修复入口，见 design 开关表 R6）；损坏告警只记定位信息
（条目下标 + 字段名 + 判定），文件内容不进日志。不可读（路径上是非常规文件：FIFO / 目录 / socket / 设备 /
symlink；或读报错如权限不足）与损坏同一出口：读侧降级为空实例集并置位 `instancesCorrupted`，不抛错、
文件原样保留，降级告警带路径 + 原因 + 恢复指引（形态词或 OS 错误码 + 可执行动作）；为什么读侧不抛：同步
读面被列表装配 / 凭据解析 / 默认模型三条主路径消费，异常上抛会让 config.providers 帧整体装配失败、会话建不起来。
读前先以 lstat 判常规文件（不跟随符号链接）：FIFO 的同步读不报错而是挂起调用线程，runtime 主进程与 pi
主线程都会因此冻结，非常规文件在读之前即按不可读降级。写侧遇损坏或不可读一律拒绝写入（不基于空列表
写回、不替换该路径），错误带同一份恢复指引。写路径的第一次 open（锁前落盘空结构）之前同样以 lstat 判
「路径上没有任何条目」：悬空符号链接不算空位（existsSync 跟随链接会把它判成不存在），不沿链接在目标位置
建文件；路径上是符号链接时首写不会把链接替换成常规文件。schema 不符 = 顶层非对象 / instances 非数组 /
条目非对象 / 缺 id 或 instanceOf / id 含控制字符 / id 撞保留字 aggregation / 可选字段
（name / apiKey / enabled）类型错（含 null）/ 实例 id 重复；已废键（baseUrl / headers / authHeader）
不论取值形态一律先剥再校验（2026-12-04 修订：读侧忽略，不进损坏判定）；
runtime 读侧与 pi 侧实例桥同一判据（桥为字面量镜像）。宽容读：缺字段 = 默认值、未知字段忽略、
models 非数组视同缺省；类型错不在宽容范围。开头的 UTF-8 BOM 同样不算损坏（编辑器保存 UTF-8 的常见
默认；用户打开文件看到的是一份好 JSON，按损坏报会让人无从修起）——两侧读侧解析前剥除，文件字节不动，
下一次经 store 写入的文件不带 BOM。

旁挂的恢复记录：`<实例文件路径>.delete-pending.json`（与实例文件同目录，store 的唯一读写物，不含凭据）。
记的是「哪些实例的删除链还欠着清理步」：被删实例 id、首实例标记、首删在步骤 1 之前预读的默认模型。删除链
步骤 1（删记录）落盘之后、清理步开始之前写就，链尾成功即清除该条，全部清除即删除文件。读侧宽容：文件缺失 =
无登记；损坏或不可读按无登记处理并告警（恢复动作在告警里）。它不是墓碑——登记只在清理步欠着期间存在，
续删完成后同 id 照常可被复用。原子写 tmp 家族的崩溃残留在 store 构造期回收（与实例文件同一时点）。

## 挂点

pi 扩展挂点（provider-live-sync 包内单点，C-ext-32 包粒度白名单；失败路径全部对齐 R1-R7 fail-safe 形态，
 extensions/universal/provider-live-sync/src/instances-bridge.ts:101-114（头注释「fail-safe（全部降级不抛错）」段）。装配 = 工厂体调 `injectProviderInstances`，
session_start 里对账与零网络刷新串联（ extensions/universal/provider-live-sync/src/index.ts:138-152）：

| 挂点 | 职责边界（含降级行为） |
|---|---|
| 工厂期（扩展工厂函数体内，pi pending 队列 flush 于 --model 解析前，上游 F3） | 同步读 provider-instances.json → 逐实例 registerProvider(id, 注册配置 + apiKey 注入)：pi 内置实例两路力学（C1-1 D5 补核，commit 3a28c074f）——同 id 首实例省略 models 与 refreshModels（结构继承 base 动态定义），后缀实例显式携带 pi 内置快照的 base 对话模型集（`getBuiltinModels(baseId)`，零 IO 零网络）⊕ 内置目录的图像 / 分类器模型 + base 的 classify / generateImages 委托（按模型 api，凭据仍按实例 id 解析）+ refreshModels 钩子跟随；附加段实例显式模型清单（模板快照⊕远程元数据）+ refreshModels 钩子；`!` 前缀（command 形态）凭据读侧拒绝——该实例不注册 + error 日志含恢复动作（开关表 R12，不执行 shell）；单条失败捕获跳过（R4 形态，开关表 R5；失败两态分断言——结构错注册期同步抛、不入注册集；凭据缺失组合错不抛、实例以 base 形态在册，C1-3）。工厂期注册是**暂定的**：pi 加载期的 registerProvider 只入 pending 队列不校验，桥此时只记「已排队」，成败到 session_start 对账才可见；文件损坏 → 全部实例跳过 + warn（R2 形态变体：不静默清空、不抛错阻断扩展加载，fail 信号走 logger error 落 appendEntry） |
| session_start 注册对账（reconcile，本桥自有机制：已注册 id → 注册面指纹的差集） | 先对工厂期排队的实例做 bind 后的确认注册（registerProvider 此时同步校验；flush 期结构错的实例在此重试，确认失败即从已注册集剔除并撤销、error 日志含 pi 原文与恢复动作），再对「未注册的 enabled 实例」补注册——覆盖工厂期读失败的恢复路径（文件修复后无需重装扩展）；注册面指纹变化（字段删改 / 同 id 首实例定义变化）→ 先 unregister 再 register 重灌——registerProvider 的 merge 是 defined-over-undefined，撤不掉旧字段，重建是唯一能表达「字段删除」的注册动作（ extensions/universal/provider-live-sync/src/instances-bridge.ts:880-892（`reconcileTo` 的指纹变化 → unregister + register 重灌段））；对账后同点触发零网络刷新（`syncModelSnapshot`， extensions/universal/provider-live-sync/src/index.ts:143-146）；文件损坏 / 不可读时期望集为空——差集语义撤销全部已注册实例并记 error（工厂期对损坏文件跳过注册，对账不保留上一份注册集）：与 runtime 读侧同一裁决（R6：损坏 = 实例整体不可见），修复后下次会话加载重灌 |
| refreshModels 钩子（pi 注册表 refresh 时由 pi 调用，非轮询） | 附加段实例与 pi 内置后缀实例携带（后缀实例的钩子重发注册期清单——进程内常量，零 IO 零网络，无 falsy 分支、永不返回 undefined；base 定义变化等下一次 session_start 对账才重算，锚点 extensions/universal/provider-live-sync/src/instances-bridge.ts:437-448 `makeBaseModelsHook`；清单含图像 / 分类器模型）；pi 内置同 id 首实例结构继承 base 定义随 base 刷新，无需自身钩子（K2 采纳 C1-1，D5 补核两路力学，commit 3a28c074f）；附加段钩子重算模板快照⊕远程元数据合并集（mtime 短路），域缓存降级时返回 undefined 保留当前注入（R7 形态）；不构成新增实例的检测通道（新实例仍走下次会话加载，K1/R11） |

路径推导与 fail-safe：读侧入口判 `TAIJI_AGENT_DATA_DIR`（R1 形态：无该变量 = 原生 pi 用户 → 零文件访问、
零注册， extensions/universal/provider-live-sync/src/instances-bridge.ts:943-944（`injectProviderInstances` 入口的 R1 门）同型）；同步读 API（工厂期同步工厂体内约束，instances-bridge 同款，头注释
「文件读取用同步 API」段）；读前以 lstat 判常规文件——非常规文件（FIFO / 目录 / socket / 设备 / symlink）
按不可读跳过并记 warn（带路径与形态原因），不进入同步读：FIFO 的同步读会挂起 pi 主线程，会话起不来。

### 删除链清单（R9 单点编排，runtime 唯一写方）

按序（① → ⑧ 同一编排入口，非散点；「复用」项走既有按 id 机制，不自建第二份删除逻辑）：

1. instances store 删记录（原子写 + 锁）
2. auth.json 防御性残留清理：该实例 id 条目不变量上不存在（R8，由创建期 P-d 三源占用判定保证）、
   存在即删（R-a 防遮蔽；此处纵深防御非主防线——簇核实修订 3）。**id = base id 的首实例例外**：
   走 removeProviderByKind catalog 分支既有清理——UI 实际删除通道（ProviderPage.vue:570），
   cleanAuthCredential 在链上；该分支语义 = 清该 id 全部用户侧状态（凭据条目 + models.json override
   条目 + extras 条目 + enabledModels 与 scopedModels 残留 + defaultModel 重选），pi 内置/快照定义保留
   （簇核实 C3-3/C3-4）；config.deleteProvider 为向后兼容并存入口，与其共享 removeProviderCore +
   cleanAuthCredential + cleanDeleteTail 前置件
3. extras 清理： packages/runtime/src/services/provider-extras-store.ts:302 `delete(providerId)`（TaijiProviderStore 唯一写口，
   RMW 锁内——簇核实 F-1 建议 4 定稿）
4. enabledModels 白名单 pattern `<id>/*` 清理（ packages/runtime/src/infra/pi/pi-enabled-models.ts:42-49 形态）
5. scopedModels 残留清理：extrasStore.cleanScopedModelsResidue（ packages/runtime/src/services/provider-extras-store.ts:341，
   removeProviderCore 删除链 shared 前置既有件——簇核实 C1-6② 补条）
6. defaultModel **显式重选**：删除实例记录后显式跑一次同型重选（先例 = toggleProviderEnabled 的
   pickEnabledDefaultModel → setDefaultModel（ packages/runtime/src/services/provider-config-helper.ts:1824-1827））并随
   `config.providerUpdated` / `config.defaults` 广播——惰性 auto-fix 只在下次读默认模型时发生，
   期间广播仍携带已删实例的默认，违反 T4「删除后即时更新」（簇核实 F-1 建议 5 定稿）
7. zcode 镜像重同步（按 id 1:1 移除，开放点 5 已裁决：包含实例；豁免先例形态 packages/runtime/src/services/zcode-provider-sync.ts:134）
8. 广播 `config.providerUpdated`（帧族登记 packages/shared/src/protocol.ts:1950、载荷 3782）→ 前端列表即时更新

删除在途：步骤 1 到链尾之间有多个 await 窗口，其间被删 id 登记为「删除在途」——这段时间到达的同 base
创建把它视为已占用、顺延到下一序号；清理步（2–5）按被删的 id 寻址，不会清掉新实例的白名单 pattern 与
extras。链尾（成功）登记清除，该 id 恢复可被后续创建复用（无墓碑语义不变）；步骤 1 之前失败（记录未删）
同样清除，重试是一次全新删除。

删除中断：步骤 1 已落盘、其后的清理步没有跑完（抛错，如 providers.json 写锁冲突 ELOCKED；或链尾之前进程
被杀）。此时实例行已从列表消失，残留（视失败步次：auth.json 条目 / extras / 白名单 pattern / scopedModels /
未重选的 default）只能靠再跑一次清理步收回。中断登记在步骤 1 落盘之后、清理步开始之前写就——runtime
进程内一份，同时落盘到恢复记录（「存储」节的旁挂文件）；它陈述的是「清理步欠着」这个事实，不区分欠因。
中断态保留期间该 id 继续对创建视为已占用，再收到同 id 的删除请求时从步骤 2 起续删剩余清理步并返回
`removed: true`（各清理步按 id 寻址且幂等，重跑即补齐；步骤 6 沿用首删在步骤 1 之前预读的 default 作判定
基准），不返回 `removed: false`——那是「无此实例」的幂等空回，会把残留永久化。重试仍失败则中断态保留，
可再次重试；同 id 的并发删除 / 并发重试合并为同一次链。

启动期续删：runtime 启动后的后台初始化序列（provider 迁移之后、其余步骤之前；不定时轮询，只在启动这一个
事件点扫描）读恢复记录，逐条串行续删。链尾成功即清除该条登记；有续删完成则重跑 zcode 镜像同步并广播一次
provider 列表（步骤 7、8 在 RPC handler 层，启动期由组合根补做）。单条失败不上抛——登记保留、下次启动
再试，runtime 日志告警带实例 id 与原因。登记指向的 id 现为现存实例（中断后有人手工写回同 id）时不自动
续删，留待该实例被显式删除时整链一并了结。

模型注册侧撤销：unregisterProvider 同步生效（上游 F3 的撤销同步 node_modules/@earendil-works/pi-coding-agent/dist/core/model-runtime.js:675-681）——pi 侧无文件残留可清，
实例删除的 pi 面收敛 = 下次会话加载不再注册（运行中 session 至下次加载，R11 快照语义）。

## 编号对照

| 编号 | 含义 |
|---|---|
| R1-R12 | design.md「开关与状态转移」表行号 |
| R-a～R-f、R-e1-R-e3 | 上游风险编号与 D1b 新增风险（fact-check.md 论据表与未核实风险节承载） |
| K1-K5、开放点 1-5 | design.md 关键设计决策与裁决登记项（全部已裁决落定） |
| G2/G3/G7/G8/G10 | design.md 目标清单编号 |
| P-d、C1-x、C3-x | D2 核实判定与新发现编号（fact-check.md 论据表行内定义） |
| T2-T7、B2、B4、L1-L3 | acceptance.md 实机 case 编号 |
