---
'@zhushanwen/extension-protocol': minor
---

新增 ./fs-guard 子出口：非常规文件读防线单源（lstat 前置判别 isRegularFileSync + 形态名词词表 specialFileKindOf），自 @zhushanwen/session-delivery 迁入（[DR2-6]——跨层消费方单源收在双方既有依赖的契约包，内核包回到零 fs）。node 内建依赖按包纪律走独立子出口，不进 index 桶出口（background-task / scheduler-store 同款）；additive，无破坏性。
