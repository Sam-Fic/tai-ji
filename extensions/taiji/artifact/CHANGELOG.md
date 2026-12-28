# @zhushanwen/pi-artifact

## 0.2.2

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1)

## 0.2.1

### Patch Changes

- e606d75e52: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.0.0 → @zhushanwen/extension-protocol@3.1.0)

## 0.2.0

### Minor Changes

- a4ddf23092: 发布产物收敛：`files` 去掉 `src/**/*.ts` 幽灵条目（该目录只剩已并入 `@zhushanwen/extension-protocol` 的契约测试），同步删除 `src/__tests__/marker-contract.test.ts`；运行时代码与工具契约无变化。

- a4ddf23092: 四个 `artifact_*` 工具补 `promptSnippet` 提示句（工具检索面可见）；随包新增 `artifact-ext-config` 技能并登记为 `pi.skills`（`skills/` 随包发布，覆盖通道语义、评论线程出口与排障入口）。

## 0.1.2

### Patch Changes

- a5be546086: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@1.0.2 → @zhushanwen/extension-protocol@2.0.0)

## 0.1.1

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)
