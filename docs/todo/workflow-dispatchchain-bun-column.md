# dispatchChain 在 Bun/JSC 宿主如实缺席（帧列非线性，仅 Node/V8 精确）

状态：已知局限（2026-12-31 登记）——workflow-next 静态蓝图挂接的 `dispatchChain` 帧捕获仅在 V8 宿主（Node/Electron 主进程侧 worker）精确可用；pi 宿主（Bun/JSC）下启动探针判定不匹配即如实禁用，步骤不带 `dispatchChain`，渲染层走 legacy 名称匹配（phase 等值 + 模板正则，真机 E2E 已验证可出完整挂接 DAG）。真机行为两态皆合法，不虚报。

事实（真机实证，2026-12-31）：
- 行公式两宿主一致：AsyncFunction 体帧行 = 脚本行 + 3（Function wrapper 2 行 + "use strict" 1 行）；
- 列公式分宿主：V8 = callee 起始 col0 + 1（可归一到与 acorn 对拍的不变量）；**JSC 帧列非线性**——本机 bun 1.3.8 实测同为 AsyncFunction 体帧，列偏移随调用上下文漂移（await 直呼 +1、嵌套函数内 +4、语句级调用 +3），且 `CallSite.getFunctionName()` 返回帧函数自身名（Function 构造器体 = "anonymous"）而非调用点 callee 名，名长换算不可行；
- 体帧 fileName 谓词：Node = null/undefined；Bun worker eval = `file:///blob:<uuid>`（裸 `blob:` 是 eval 源自身帧）；文件形态 worker = `file://<宿主文件绝对路径>`；
- pi 1.8.0 真机（真机 E2E）：探针判定失败 → capture 禁用 → chain 缺席（即上述两态中的缺席态）。

现行处理：探针只认 V8 公式（`帧列 === 起始 col0 + 1` 校准点自证），不匹配即禁用；单源 `dag/dispatch-frames.ts` 的 `WORKER_FRAME_HELPERS_SOURCE` + 宿主 `compileFrameHelpers()` 消费同一份判定源码。

候选修法（需立项裁决）：① Bun 侧改用 `Error().stack` 默认格式化字符串解析（JSC 的 stack 文本列语义待实测，可能与 CallSite 不同）；② JSC CallSite 非标 API 探查（`getScriptNameOrSourceURL` / sourceURL 注入形态）；③ 接受两宿主分层（Node 精确挂接 / Bun legacy 匹配）为终态，仅保留本登记。
