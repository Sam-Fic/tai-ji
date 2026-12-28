# @zhushanwen/pi-host-internals

## 2.0.3

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1)

## 2.0.2

### Patch Changes

- e606d75e52: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.0.0 → @zhushanwen/extension-protocol@3.1.0)

## 2.0.1

### Patch Changes

- a4ddf23092: marker 上下文过滤器对不含 `content` 字段的消息直接原样返回（`!("content" in message)` 早退），不再把消息断言成带 `content` 的形状后读取。

## 2.0.0

### Major Changes

- a5be546086: 宿主内部协议设施收敛（breaking，旧契约与旧模块移除，不保留别名）：

  - 退役 client 消息 id 映射模块与 `taiji.client-msg-id` 宿主命令契约：`registerMsgIdMapper` 及 `taiji.client-msg-id` 契约整体移除（该映射不再由 pi 侧提供，消费方改用 outbox / 消息身份通道）。
  - 新增 LLM 上下文投递标记过滤 `registerMarkerContextFilter`（挂 pi `context` 事件）：`<!--taiji:msg:...-->` 标记继续随文本落盘与透传，仅从 LLM 视野剥除（message 的 content 文本块与 summary 皆剥，只剥紧邻的单个前导分隔符；标记体宽松匹配，兼容新裸 uuid 与 legacy `u-` 前缀形态）。

## 1.7.3

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 1.7.2

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 1.7.1

### Patch Changes

- 31bf5fee3: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.36.0 → @zhushanwen/extension-protocol@1.0.0)

## 1.7.0

### Minor Changes

- ff2ac33ae: Prevent forged prompt markers from controlling durable user message identities.

  **BREAKING（0.x 版本线按 pre-1.0 惯例以 minor 记录）**：`@zhushanwen/extension-protocol` 删除公共导出 `MODEL_SELECT_CUSTOM_TYPE` 及其 `src/extensions/model-select.ts` 模块；`@zhushanwen/pi-host-internals` 的 `model_select` 转发通道（`taiji:model-select` custom message）一并退役。迁移：模型切换改由 pi 落盘的 `model_change` entry 承载，runtime 经尾读确认（`buildSnapshotMessages`）与历史窗口（`liftHistoryToEntries`）两路喂 core `dispatchModelChangeEntry`，不再有 `taiji:model-select` custom message。

- ff2ac33ae: 跨会话 agent 文本改走 pi custom_message：新增 session-manager-cross-send 契约（customType + details 来源 schema + assertCrossSessionSendDetails），extension-protocol 导出 SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE；pi-rpc 新增内部命令帧构造 buildInternalCustomMessageParams（对接 host-internals 的 `__taiji_cross_session_send__` 命令，桥接 pi RPC 命令面缺失的 custom message 能力）。

## 1.6.3

### Patch Changes

- 32780386e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.34.0 → @zhushanwen/extension-protocol@0.35.0)

## 1.6.2

### Patch Changes

- 68771ad47: `__taiji_nav__` 参数化与 label 闭集校验：命令形态 `<entryId> [label]`（第二 token 可选，缺省 = `taiji:revoked`，既有撤回调用点不变）；label 仅接受闭集 `taiji:revoked` / `taiji:edited`（编辑重发编排传后者，LabelEntry 落盘审计锚区分撤回与编辑重发），闭集外值 handler 抛错且不调 navigateTree（不落 LabelEntry；pi 只发 extension error 事件，调用方经 get_entries 复核兜 nav-failed）。

## 1.6.1

### Patch Changes

- df5ae796f: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.32.0 → @zhushanwen/extension-protocol@0.33.0)

## 1.6.0

### Minor Changes

- eed443751: 新增模型切换转发：pi 的 `model_select` 事件不经 RPC 转发，扩展现将「切换成功」写入一条隐藏 custom message（`taiji:model-select`，display:false，不触发新回合），供 runtime 分诊后广播 modelSwitch 帧；模型未实际变化时不写入。

## 1.5.1

### Patch Changes

- ada38ebfc: chore: refresh dependency range (triggered by @zhushanwen/pi-extension-logger@0.6.2 → @zhushanwen/pi-extension-logger@0.7.0)

## 1.5.0

### Minor Changes

- 701143b67: pi-agent-ext 与 pi-msg-id-mapper 合并为单包 pi-host-internals：taiji 内部宿主协议设施（`__taiji_get_system_prompt__` / `__taiji_nav__` host commands 与 client UUID ↔ user entry ID 映射 hooks）统一到单一扩展装载入口，行为不变；旧两包名停止更新。

## 1.4.1

### Minor Changes

- Initial release: single package hosting the taiji internal protocol facilities — host commands (`__taiji_get_system_prompt__`, `__taiji_nav__`) plus the client UUID ↔ user entry ID mapping hooks; infrastructure tier, no behavior change.
