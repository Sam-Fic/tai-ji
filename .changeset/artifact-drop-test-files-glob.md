---
"@zhushanwen/pi-artifact": patch
---

发布产物收敛：`files` 去掉 `src/**/*.ts` 幽灵条目（该目录只剩已并入 `@zhushanwen/extension-protocol` 的契约测试），同步删除 `src/__tests__/marker-contract.test.ts`；运行时代码与工具契约无变化。
