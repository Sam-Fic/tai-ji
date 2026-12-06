# @zhushanwen/pi-host-internals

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
