# dev-merge 审查残余登记（fix-chat-flow-last-text）

> 来源：dev-merge-gates branch-review r2 收敛后的 minor 残余（不阻塞合并，随分支带走，终局 PR 期复核）。
> run 产物目录：`~/.agents/skill-data/dev-merge/fix-chat-flow-last-text-9a771458/dmg-c914774bd/`。
> r1 的 must/should 组（dmg-r1-1/2/4/5/6）已随 2f747ee82 / 4daf82bf6 修复落库。

## 问题登记 1（dmg-r2-1，minor）

生成档 turn 相位子集 `{dispatching, generating}` 在 useSessionActive.ts（occupancy 分支）与 composer-shell.ts 两处手写内联，绕开 `packages/shared/src/session-occupancy.ts` 的唯一定义点纪律。

- 文件：`packages/renderer/src/composables/panel/useSessionActive.ts`、`packages/renderer/src/composables/panel/composer-shell.ts`、`packages/shared/src/session-occupancy.ts`
- 为什么不修：子集语义两处不同源成立（一处判「压缩窗内回合仍在生成」，一处判发送按钮 stop 目标），共用定义需先把「生成档」的判定键收敛成具名导出并补 occupancy 域单测，属独立小重构。
- 复核触发：session-occupancy 域下次触碰时顺手收敛；或出现第三处生成档内联时立即收敛。

## 问题登记 2（dmg-r2-2，minor）

turn-working.test.ts 三处把姊妹信号 useSessionActive 的取值喂进 turnInFlight prop 槽（同名异义异源喂法）——测试意图是「相位为 true/false 的折叠门形态」，但喂的是会话级信号，语义上应喂 useTurnInFlight 或直接传布尔。

- 文件：`packages/renderer/src/__tests__/panel/turn-working.test.ts`
- 为什么不修：断言结果不受影响（喂的都是显式布尔 true/false，非真实 derivedStatus 链路）；改名涉及三处用例重写，随下次测试触碰顺手改。
- 复核触发：turn-working.test.ts 下次触碰时。

## 问题登记 3（dmg-r2-3，minor）— 已随本分支顺手修复

useSessionActive.ts 头注释 M3 段仍按旧接线断言「working → 对话流不收起（TC8）」。已在随分支的登记 commit 中改写为历史注记（现行折叠门契约指向 useTurnInFlight waiting 相位），本条仅留档。

## 问题登记 4（dmg-r2-4，minor）

Turn.vue isWorkingTurn 内局部变量 `sessionPhase` 与 occupancy 域既定术语撞名（occupancy 的「相位」指 chat.turn dispatching/generating 档，此处指 derivedStatus 相位子集取值）。

- 文件：`packages/ui/src/features/chat/Turn.vue`
- 为什么不修：纯命名疑义、作用域局部（单个 computed 内），不改语义不改行为；改名的收益需与 occupancy 域词条对齐一起做。
- 复核触发：CONTEXT.md occupancy 词条下次修订时统一裁决命名。
