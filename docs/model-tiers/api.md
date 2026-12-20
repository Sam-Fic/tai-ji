# Model Tiers API 契约（源码「api.md」锚的唯一落点）

派发模型档位域的契约文案单源锚：源码注释中所有「api.md …」引用指向本文件。段落与锚点对账：

| 源码锚 | 本文件落点 |
|---|---|
| `packages/extension-protocol/src/model-tiers.ts` `MODEL_TIER_USAGE_HINT`（「api.md 契约句逐字单源」） | §2 |
| `packages/extension-protocol/src/model-tiers.ts` `modelTierTrailLine`（「api.md 错误回执表第 4 行」） | §4 行 4 |
| `packages/extension-protocol/src/model-tiers.ts` `tierMissHintLine`（「api.md 错误回执表第 5 行」） | §4 行 5 |
| `packages/subagent-core/src/execution/assembly/model-config-service.ts`（「api.md 错误回执表第 4 行」） | §4 行 4 |
| `packages/runtime/src/transport/model-tiers-message-handler.ts`（「api.md RPC 节」「api.md 消息面：错误信封 code 词表」） | §5 |
| `extensions/universal/subagent-workflow/src/injectors/model-tiers-injector.ts`（「api.md 注入段样例的 guide 节」） | §3 |

漂移裁决：§2 契约句与 §4 行格式在源码常量/函数中是单源（本节是文档镜像）；源码与本文不一致时以源码单源为准并修本文。

## 1. 锚点对账

见上方锚点表；新增源码「api.md」锚时同批在本表登记落点。

## 2. MODEL_TIER_USAGE_HINT 契约句（六处工具 description 共享单源）

追加在 subagent_start / subagent_set_model / workflow_run / workflow_control(resume) / create_managed_session / set_session_model 六处 `model` 字段 description 末尾。逐字原文（SSOT = `MODEL_TIER_USAGE_HINT` 常量）：

> The model value may also be a tier id listed in &lt;available_model_tiers&gt; for this session; taiji expands it to the concrete model and thinking level shown. A bare id (no "/") that is not a tier of this session is not rejected by the tier lookup — it falls through to the concrete-ref exact-match checks, and the resulting error lists the session's available tier ids (when any) plus the concrete-ref candidates; a corrupted tier table fails with the tier_table_invalid code.

## 3. 注入段样例（guide 节）

每 run 由 model-tiers-injector 追加到系统提示（空表/损坏不注入；见 §4 行 6 的解析侧对应语义）。guide 节逐字原文（SSOT = 注入器 `MODEL_TIERS_GUIDE` 常量）：

> The following model tiers are defined for this session. When delegating through subagent / workflow / managed-session tools, pass the tier id as the `model` value; it expands to the concrete model and thinking level shown. Tier ids are user-defined and may change between turns, so always pass the tier id instead of hardcoding the concrete model. Tier ids take precedence over concrete model ids from `<available_provider_models>` when a matching tier exists for this session.

段形样例（`formatModelTierList` 渲染，id 码点序）：

```xml
<available_model_tiers>
  <guide>…§3 guide 节原文…</guide>
  <tier><id>deep</id><model>zai-coding-cn/glm-5.4</model><thinkingLevel>high</thinkingLevel></tier>
  <tier><id>lite</id><model>zai-coding-cn/glm-5.3-flash</model><thinkingLevel>medium</thinkingLevel></tier>
</available_model_tiers>
```

## 4. 派发错误回执表（`model` 参数档位链，五入口共用）

适用入口：chat 派发（subagent_start / subagent_set_model 下游）、workflow 成员级 agent()、workflow run 级（workflow_run / resume）、managed session（create_managed_session / set_session_model）、pi 壳解析（resolveModel 的 override / userOverride 词形）。

| 行 | 输入形态与场景 | 回执形态 |
|---|---|---|
| 1 | 含 `/` 的具体模型串 | 透传既有四道门（scoped / catalog / auth / thinking 钳制），错误 = 既有 catalog/引擎分类化错误，无档位行 |
| 2 | 裸 id 命中本会话档位 | 展开为 `provider/modelId` + 档位自带 thinkingLevel（显式值优先），零错误 |
| 3 | 展开成功后下游失败 | 见行 4 |
| 4 | 展开成功、下游门（validate / 目录断言 / 引擎启动）以展开值报错 | 错误首部前置一行 `tier "<id>" → "<configured model>"`（单源 `modelTierTrailLine`，每命中一条一行），分类化原文与恢复动作完整保留在后续行 |
| 5 | 裸 id 未命中本会话档位（no_tiers / tier_not_found，表 valid） | 档位门不终审：原串透传该域既有 concrete-ref 裁决链终审（pi 目录断言 → `assertCanonicalModelRef` → `notFoundError` → `withCrossEngineHint`；非 pi 引擎 `validateModel`；session-manager available 清单）。被否决时错误前置一行档位语境行（单源 `tierMissHintLine`）：`model-tiers: "<raw>" is not a tier of this session; the value was checked against concrete "provider/modelId" refs instead. Available tiers: <id, …> — pass a listed tier id, or a concrete "provider/modelId[:thinkingLevel]".`（无档位可用时首句为 `is not a tier (this session has no model tiers configured)`，恢复动作指向具体串/先配档位）。pi registry 未命中错误保留 Did-you-mean 候选与 D2-4 跨引擎候选段 |
| 6 | 生效表损坏（tier_table_invalid） | 终审拒绝（两路由均不透传）：`tier_table_invalid: The model tier table is invalid (<path>: <reason>). Repair the file, …`；注入侧同一份损坏事实（invalid 快照不注入段，日志出 `summarizeReasonForLog` 摘要） |
| 7 | 进程级槽未注册（扩展未装配进程） | 工具入口终审拒绝：`no_tiers: model "<raw>" looks like a tier id, but no model tier resolver is available in this process (subagent-workflow extension not loaded). Pass a concrete "provider/modelId[:thinkingLevel]".` |

错误码词表（档位域三类，前缀形态 `<code>: <message>`，B5/B9 取证字样）：`tier_not_found`（有表未命中，行 5 透传态的产生码）/ `no_tiers`（无表或空表，行 5 透传态的产生码；行 7 槽未注册复用同码）/ `tier_table_invalid`（表坏，行 6 终审）。

## 5. RPC 消息面（runtime 写路径）

写方唯一 = runtime（扩展侧与 subagent-core 只读不写）。会话覆盖三 RPC 挂 SessionMessageHandler 路由表，全局默认两 RPC 挂 Settings 路由表（retry-rules 样板）：

| 消息 | 语义 |
|---|---|
| `session.getModelTiers { sessionId }` | reply 读回终态 view |
| `session.setModelTiers { sessionId, tiers }` | 校验失败 `set_model_tiers_failed`（不落盘不广播）；成功 reply + 广播 |
| `session.clearModelTiers { sessionId }` | 删会话覆盖文件恢复继承，幂等回读 view |
| `config.getModelTiers` / `config.setModelTiers` | 全局默认表读/写，同校验与错误通道 |

广播键（reply 与广播同形 payload，消费侧以服务端终态校准）：`session.modelTiers`（带 sessionId 的 session 级帧，走 `IMessageBus.publish`）、`config.modelTiers`（无 sid 全局帧，走 `ctx.broadcast`）。bus 未注入（最小 mock 装配）时广播缺席显形 warn-once（按 sessionId 去重），reply 不受影响。

错误信封 code 词表（消息面）：`set_model_tiers_failed`——set/clear 校验失败（errors 逐条）与锁冲突/IO 失败（含定位与恢复指引）统一走此 code 的 sendError 通道。
