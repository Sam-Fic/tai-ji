# InputOverlay subagent 候选点击 pick：commit 在 chip onChanged 回声后对空串序列化段表外转移 throw

状态：未修复（2026-12-11 coverage 存量债补测试会话发现并登记；单测层已按判据移除该路径用例，见 `packages/mobile-renderer/src/features/__tests__/composer.test.ts` 尾部「并簇自 input-overlay.test.ts」段头注披露——input-overlay.test.ts 已并簇入该文件）。

复现：移动壳 InputOverlay 候选面板 `@` 通道（子代理候选）**点击**任一候选行（happy-dom 与真实浏览器行为一致，纯逻辑序列化问题，非环境敏感）。

链路（`packages/mobile-renderer/src/features/InputOverlay.vue` `pickCandidate`）：
1. `comp.setText(next)` 删触发 token → `insertSubagentChip(...)`；
2. chip 插入尾部的 `onChanged()` 回声 → contenteditable `onInput` → `emitInput(getText())` → `reportInput` → `candidate.onInputChanged`；
3. subagent 段序列化 = 空串（`packages/shared/src/segments.ts` SEGMENT_SERIALIZERS.subagent：路由标记不进 prompt 文本）→ `getText()` 为空 → `detectTrigger` null → candidate **open→closed**（触发符消失，合法转移）；
4. 随后 `candidate.commit(item)` → **closed→committed = TRANSITIONS 表外转移 throw**（candidate.ts 的 fail-fast 设计承诺）。

对照（同链不 throw 的两个通道）：slash chip 序列化 `/name`、session chip `#<sessionId>`——emit 文本仍带触发符 → open 保持 → `commit` open→committed 合法。

实际后果：`@` 候选点击后 candidate 停在 closed（面板消失，用户可见行为碰巧接近预期），但每次点击产生一个 Vue errorHandler 捕获的 unhandled error；候选 `committed` 收口语义（query/trigger 清理）未达成。

修复方向选项（需状态机语义裁决，不单测侧绕过）：
- A：`closed→committed` 入 TRANSITIONS 表（closed=触发符消失时，本回合已选定的收口仍成立；需论证 closed 语义边界）；
- B：`pickCandidate` 调整 commit 时序（先收口再插 chip），并配套处理 committed 态 onInputChanged 同符号重开（现表允许 committed→open，先收口会让面板弹回——需同时收窄该转移或引入抑制窗，触及「时间平抑类逻辑红线」需事件顺序契约论证）；
- C：dom-core `insertSubagentChip` 的 onChanged 回声改为可区分「程序化写」的通道（候选状态机不消费程序化回声），改动面在 dom-core 契约层。

验证锚：修复后可恢复 `packages/mobile-renderer/src/features/__tests__/composer.test.ts`（并簇段）中被移除的「子代理候选 pick」用例（断言面板收起 + chip dataset.chipSubagentId 在编辑器 DOM）。
