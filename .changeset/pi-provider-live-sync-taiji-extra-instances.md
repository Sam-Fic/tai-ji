---
"@zhushanwen/pi-provider-live-sync": minor
---

附加段（taijiExtra）provider 的实例支持：`instanceOf` 指向 taiji 模板（如 opendesign，pi 内置 catalog 无此 provider）的实例，模型清单 = 模板快照 ⊕ 远程配置域 provider-model-metadata 补丁，由实例桥在 pi 进程工厂期显式注册并挂 refreshModels 钩子（域缓存读失败时不发布新清单，保留注册期清单）。模板镜像 `src/taiji-extra-templates.ts` 由 `scripts/gen-taiji-extra-templates.mjs` 从编译期快照生成，`--check` 漂移即红。实例 `baseUrl` 作为网关逐模型生效。
