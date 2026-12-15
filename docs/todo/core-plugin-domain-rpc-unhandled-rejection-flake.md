# core plugin-domain-rpc 测试调度型闪挂：mocked rejection 从 Vue hook 逸出为 unhandled error（未解决）

状态：未解决。`packages/core/src/transport/api/__tests__/errors.test.ts`（`pluginDomainRpc` 段，原独立文件已并簇）在全仓 CPU 单测（run-unit-tests）中偶发 rc=1：`sendPluginUiEvent` 的 mocked rejection（`code: 'disconnected', notDelivered: true`）从某个未干净卸载的 Vue 组件 hook（`callWithAsyncErrorHandling`）逸出为 unhandled error——测试文件自身断言（rejects.toMatchObject）规范，闪挂与调度时序相关。发现于 mobile-v3 P0 branch 门禁 S2-5（2026-12-05，gate 内 3 次 / standalone 3 次全绿）。

## 为什么现在不修

packages/core/ 属 mobile-v3 P0 禁改路径；闪挂与 mock 生命周期/组件卸载时序相关，修复需重构该文件的 mock 生命周期管理（vi.mock 模块级共享 + 组件清理），超出 P0 范围。S2-5 采用 run-unit-tests 全仓 CPU 判定后此闪挂对负载敏感（安静窗全绿）。

## 重审触发

- core 测试整治波次（mock 生命周期 / unhandled error 清零）时。
- S2-5 闪挂率上升影响 finish 通过率时。
