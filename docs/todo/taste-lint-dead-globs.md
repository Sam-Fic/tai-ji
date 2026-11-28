# taste-lint 两条规则挂死 glob（no-magic-spacing / no-hardcoded-colors 零命中，待裁决）

状态：未修复，待裁决——`taste-lint/vue.mjs` 中两条规则的 `files` 为 `['frontend/src/**/*.vue']`，本仓不存在该路径（规则消费方在 `packages/renderer` / `packages/ui`），两条规则自引入起零命中（死配置）；AGENTS.md「禁硬编码颜色 / 魔数间距」条目宣称的机器防线实际不存在。发现于 2026-11-28 对抗式审查（tool-call-detail round 1，D3）。

## 现状

- `taste-lint/vue.mjs:58` 附近：`files: ['frontend/src/**/*.vue']`。
- 直接改 glob 启用 = 全仓现存任意值间距（如 `my-[3px]`）与潜在硬编码颜色会成批报红，超出单次修复面；「当场修」原则在此不适用（启用规则 ≠ 修 bug，是引入一道新防线，需要先盘点存量）。

## 待裁决

1. 改 glob 启用（先跑一次全仓存量盘点，决定一次性修完还是分批 + 豁免登记）。
2. 删除两条死规则（AGENTS.md 同步去掉「魔数间距」机器防线宣称，改为 CR 人工核查）。
3. 维持现状并接受宣称与实际的差距（不推荐——宣称有防线而无防线比没有防线更误导）。
