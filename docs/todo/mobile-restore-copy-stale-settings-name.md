# 移动壳恢复文案指向已不存在的「设置 → 远程访问」页名（待裁决）

状态：未修复，待裁决——用户可见死引用；mobile-renderer 在 M2 任务禁改清单内，修复需先解除禁改授权；发现于 2026-12-10 对抗式审查第二轮（frontend-registries A-07）。

## 现象

移动壳（手机经 `?token=` 链接访问）三条连接失败 / 需要重扫的恢复文案指向「设置 → 远程访问」，但 M2 单页合并后桌面设置导航项与页标题都是「远程连接」，「远程访问」作为独立设置页已不存在——用户按指引找不到目标页。

文案位置（双语双侧）：

- `packages/mobile-renderer/src/locales/zh-CN.ts:15`、`:366`：「回主机「设置 → 远程访问」重新扫码」等三条。
- `packages/mobile-renderer/src/locales/en-US.ts:364`：「Settings → Remote Access」对应文案。

桌面侧现实：`packages/renderer/src/lib/content-slots.ts:112` 唯一远程导航项 labelKey `settings.menu.remoteConnection`（「远程连接」）。

## 证据

- 审查报告：`run/attack-review2-frontend-registries.md` A-07（中）条目（三条文案 + 导航名对照逐点核实；移动壳渲染路径未实测，依据 locale 静态读码，标 [UNVERIFIED]）。
- 仓内代码：`packages/mobile-renderer/src/locales/zh-CN.ts:15,366`、`en-US.ts:364`（死引用文案本体）；`packages/renderer/src/lib/content-slots.ts:112`（现行导航名）。
- 设计正本：`docs/remote-connect/m2-remote-server-settings.md` §2.1 导航名「远程连接」；M2 设计与登记文档均未登记这处文案遗留（本次登记补位）。

## 影响面

- 手机端连接失败 / 需要重扫时，恢复指引指向不存在的设置页名——用户可见死引用，指引不可完成。
- 范围边界：`packages/mobile-renderer/` 在 M2 任务禁改清单内，属设计已知的不改面；缺陷不在 M2 改动本身，在改后未登记遗留。

## 处置选项（需裁决，勿直接改）

1. **改文案指向「远程连接」**：mobile-renderer locale 双侧三条改页名（zh「设置 → 远程连接」/ en「Settings → Remote Connection」）。代价小、消除死引用；需用户解除 mobile-renderer 禁改授权（可作独立小任务）。
2. **中性化指引**：文案改为不指向具体页名（如「回主机设置里复制连接串重新扫码」），页名漂移不再破坏指引。代价：指引精确度略降。
3. **保持现状，登记豁免**：手机端下次改版时顺带收口。代价：死引用继续在用户路径上。

倾向：①（改动最小、指回真实存在的页）；执行前需用户解除 mobile-renderer 禁改授权。
