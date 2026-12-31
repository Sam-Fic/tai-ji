# pi-provider npm 分发自包含缺口：standalone 安装态不可用（裁决①待实施）

状态：待实施（2026-12-08 dev-merge review dmg-r1-1 登记；同日用户裁决选①「恢复 npm 自包含」，公共修复已落地，自包含改造本体未实施）。

## 裁决与现状

`@zhushanwen/pi-provider`（W6 合包后为 provider-aggregation 等四包合一，仍 role=universal）登记 role=universal（standalone 可安装），但 npm 安装态模块加载即挂：

- src 顶层 import 两个 private 包 `@taiji/shared` / `@taiji/quota-fetchers`（quota-watch 域 8+ 处；0.2.6 起即破损，本轮从 1 处扩到 8+）——devDependencies 不进 tarball 依赖树；
- quota-watch CLI 产物（quota-watch-cli.js）不在 files 白名单，npm 态 `resolveQuotaWatchCliPath` 两定位形态均 null；
- arm.ts 回执与 SKILL.md 的恢复指引「在仓库根执行 node scripts/bundle-extensions.mjs」对 standalone 用户不可执行。

用户裁决（2026-12-08）：**① 恢复 npm 自包含**（非②降级 taiji 集成包）。理由：保住 standalone 可用性主张；代价是长期双轨维护。

## 已落地（本轮公共修复）

- `scripts/check-publish-surface.mjs`：新增 TS 源直发包扫描通道——src/ 运行时 import `@taiji/*` private 包产出显式告警（含生产码示例定位；type-only 引用不告警），配套单测（37 用例）；
- `arm.ts` quota-watch CLI 缺席回执按环境分流：repo 形态保留仓库根构建指引，standalone 形态直陈「需 taiji 打包版 / 宿主内建环境」；
- `extensions/universal/provider/skills/provider-aggregation-ext-config/SKILL.md` 恢复指引同步分流文案。

## 待实施（裁决①本体）

1. quota-watch CLI 产物进 npm 构建链：release-npm.yml 为该扩展加 bundle 步骤（esbuild 产 quota-watch-cli.js），package.json files 白名单补 `quota-watch-cli.js`（与 bundle-extensions.mjs 的 QUOTA_WATCH_CLI_OUTFILE 同名单源）；
2. `@taiji/*` 运行时 import 处置，二选一或组合：
   - 下沉到已发布契约包（quota-presets / quota-types / quota-refresh-targets / PI_THINKING_LEVELS 等 shared 子模块迁入或镜像进 `@zhushanwen/*` 已发布面）；
   - arm 执行路径的 registry/凭据能力改惰性加载降级（import 移出模块顶层，缺席时功能降级回执）；
3. `subagent-workflow` 的 `delivery-records-count.ts`（isPiSessionId）与 `network-proxy` / `retry-rules`（现同在 extensions/universal/provider/）测试文件的同族命中随批处置（check-publish-surface 告警通道现成可对账清零）；
4. 清零判据：`node scripts/check-publish-surface.mjs` 对 extensions 的 private 包 import 告警降为 0；npm pack 后 tarball 内 `node -e "import('<pkg>/src/index.ts')"` 形态探针（或等价 jiti 加载探针）不再报 Cannot find module。

## 关联

- 台账：dev-merge round1 dmg-r1-1（`~/.agents/skill-data/dev-merge/feat-remote-server-settings-a30707d3/dmg-792f94f92/ledger.json`）；
- 检查项 4 的姊妹面说明见 `scripts/check-publish-surface.mjs` EXTENSION_GROUP_DIRS 段注释。
