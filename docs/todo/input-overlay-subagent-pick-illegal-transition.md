# InputOverlay subagent 候选点击 pick：commit 在 chip onChanged 回声后对空串序列化段表外转移 throw

状态：已修复并落定案（2026-12-15 「D 输入面板停靠式重做」任务顺带修复；验证锚 = composer.test.ts 恢复的「@ 通道子代理候选点击 pick」用例全绿——面板收起 + chip dataset.chipSubagentId 在编辑器 DOM）。

修复记录（2026-12-15，按登记根因逐条对账）：
- 根因链修订：登记时（2026-12-11 14:10）pick 的唯一 commit 在 chip 回声之后；同日 14:11 的 423bee1a9 已把首个 commit 提前到动 DOM 之前——回声落在 committed 态（onInputChanged 的 closed 分支只对 open 生效），closed→committed 表外转移路径实际已被该排序切断，本文件当时未同步复核。
- 本次收口（构造性修复，登记选项 B+C 合流）：① 删除 pickCandidate 尾部的冗余二次 commit——单 commit 点让「选中收口」与回声时序解耦（二次 commit 在现排序下只是 committed→committed 空转，但依赖回声时序巧合，重排即 throw——危险冗余已删）；② 删除后暴露出登记根因的另一半：chip 插入后的 onChanged → reportInput 回声是程序化写而非用户输入，剥符 setText 与插 chip 的序列化文本仍以触发符开头（slash chip → '/name'），照常消费会 committed→open 幻象重开面板——按登记选项 C 语义在消费边界接住：pickingGuard 同步重入哨，选中链 DOM 写回声不进候选状态机（无时间窗、无定时器，事件顺序契约，ADR-0190 合规；草稿写入与 hasInput 报告照常消费——回声只对候选状态机不可见）。
- 状态机 TRANSITIONS 表保持不变（closed→committed 不入表）：单 commit 点 + 回声不消费下，closed 态的 commit 从用户交互路径不可达（pick 只能由 open 面板触发），fail-fast 严格性不放松。

复现（修复前旧排序下成立，存档）：移动壳 InputOverlay 候选面板 `@` 通道（子代理候选）**点击**任一候选行（happy-dom 与真实浏览器行为一致，纯逻辑序列化问题，非环境敏感）。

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

验证锚：已恢复——「@ 通道子代理候选点击 pick」用例已回填 packages/mobile-renderer/src/features/__tests__/composer.test.ts（并簇段）候选选中域（断言面板收起 + chip dataset.chipSubagentId 在编辑器 DOM）。
