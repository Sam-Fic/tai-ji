# 交付完成证明

- 终态：delivered
- root 基线 commit：33f298717181514748da711811a24f18a7109841

## 实机 case 终态重跑（12 条，12 绿）

- ✓ T1（trunk）exit=0
- ✓ T2（trunk）exit=0
- ✓ T3（leaf-mirror）exit=0
- ✓ T4（leaf-mirror）exit=0
- ✓ T5（leaf-config）exit=0
- ✓ T6（leaf-config）exit=0
- ✓ T7（trunk）exit=0
- ✓ B1（leaf-probes）exit=0
- ✓ B2（leaf-mirror）exit=0
- ✓ B3（leaf-monitor）exit=0
- ✓ B4（leaf-probes）exit=0
- ✓ B5（leaf-config）exit=0

## 任务根与禁改清单核对

- leaf-config：✓ 改动在任务根内
- leaf-mirror：✓ 改动在任务根内
- undefined：✗ 越界或未核：范围核对记录缺失
- leaf-monitor：✓ 改动在任务根内
- leaf-probes：✓ 改动在任务根内

## 验收修订

- 修订 14 次（每次因改验收表或设计文档重跑 root 时留痕）
- af86dec4 未注明
- af86dec4 未注明
- af86dec4 未注明
- c226d551 acceptance 关联列与设计书树形拆分对齐：leaf-protocol 折进 trunk（主路径挂点）与 leaf-mirror（additive model 字段）
- c226d551 阈值配置读写通路（helper/RPC/store，无 UI）并入 trunk——T1/T2/T7 需探针直写配置文件设小阈值，leaf-config 收缩为设置页 UI + 过渡场景
- 33f29871 任务根补 packages/ui/src/locale/（leaf-config 设置页 i18n 键的落点，项目 i18n 约定）
- 33f29871 任务根补 packages/ui/src/locale/；开关表按技能新版七列规格补「保护」列（引擎帧 model 容错行 = 否 + 登记，其余 = 是 + case）
- 48984056 任务根 ui locale 行加空格分隔（parseDesignList 取 \S+ token，CJK 括号无空格会吞掉路径）
- 6ea3060a 修剪登记：显式不做表补 5 行 card-XX 探针记号（registered 探针的取舍登记）
- 1fc6d7e7 修剪覆盖规范化：51 canonical 探针对账 + card-05/4a、5 取舍登记
- 67377077 波次2修复后重跑 root（D4 发现全修复 + 文档口径回写）
- 16ed716d finish 文档门禁修复：引用路径全改入库相对路径 + fact-check 编号对照
- 31c6f2ab 证据列改指入库路径（探针头注 / design.md 方案对比行）
- 31c6f2ab 证据列改指入库路径（探针头注 / design.md 方案对比行）

## 修剪发现摘要

- fixed 23 / refuted 0 / registered 7
- 不修 F02-1：ADR-0190 明禁一切时间阈值判死/等待机制，request.ts 的 quota RPC 链刻意无超时；加预算 = 给任务执行路径加墙钟，属本任务无权裁决的仓级策略
- 不修 F02-2：孤儿 tmp 是 terminal.json / system-prompt.json / providers.json 等全部 atomicWrite 族的共有形态，非本任务引入；按龄清理属仓级议题
- 不修 F04-1：归属权威 = 引擎自报生效模型（get_state 应答 / setModel 回读），这是设计意图（热切后归属必须跟随生效值，record 的派发期 model 反而是 stale 源）；可用交叉校验源（record.model）同为引擎派生，不增加保证
- 不修 F05-3：同 F02-2：atomicWrite 族共有形态，仓级按龄清理议题
- 不修 F05-5：symlink 形态本任务无使用场景（taiji 自写自读的配置文件）；terminal/systemPrompt 两族同样未登记 symlink 取舍
- 不修 F06-3：workflow 成员与 subagent 工具派发同走 executeWorkflowAgent → 同一引擎进程 → 同一条 raw mirror→tee→帧 model→recordEngineCall 通路（origin 'tool' | 'workflow' 同 record 同镜像）；subagent 三 scenario 覆盖的正是这条通路本身
- 不修 QCR-C07-02：纯文档卫生：攻击者已逐行打开全部 90 个依据位置核对，登记的接口形态（函数名/签名/帧形状/常量）全部真实存在、无虚构行；root 门禁的 writtenRefProblems 只核文件存在 + 行号范围，不核内容匹配

## 终局核验波次（finish 后，独立 reviewer 只读审查）

finish 通过后派独立 reviewer 做「声明 ↔ 实现」一致性核验（不重跑已绿门禁），抓 2 must-fix + 4 suggestion + 1 存疑，全部当场处置：

- **must-fix 1（已修）**：data-source-registry ⑧ 豁免登记漂移——仍写 `seenCallKeys` / 容量 256 / 未提分区；实际为 `seenCallKeysBySession` / 每会话 1024 / 按 sid 分区（D4-2 + F06-1 修复后漏回写）。登记三样对齐，并补「分区 Map 无会话级清理」的取舍登记（design.md 非功能表同补一行）。
- **must-fix 2（已修）**：design.md「配套义务」后半——`docs/architecture/v3-specs/coding-plan-quota/design.md` 补调用计数刷新设计节未执行；补 §6（触发方式 / 计数范围与归因 / 执行体复用 / 阈值配置 / runtime 零新增）。
- **suggestion（已修）**：续期 force 重查 **reject 支**的 `store.setError` 不过迟到写门禁（D4-1 只覆盖了成功支）——窗口内关额度/删 provider + 重查失败会产生僵尸 error 条目；补门禁 + 注释收窄为「三条写路径共用本谓词」。
- **存疑（已修）**：续期窗口内 `configureQuota` 以窗口前捕获的 `enabled` 回落 providers.json，可把设置侧标志复活（main 存量形态，与本分支门禁保护同一窗口）——改为写盘前现读事实源（provider 已删除则整体跳过保存链），`runCookieRefresh` 去掉 stale `enabled` 参数。
- **suggestion（已修）**：`.tree-plant/quota-call-refresh.json`（subagentRoles 含本机绝对路径的机器本地态）被入库——`git rm --cached` + `.gitignore` 补 `/.tree-plant/`（盘上文件保留，技能运行不受影响）。
- **suggestion（已修）**：D4-4 三项硬补（`m` 长度上界 256 / `isFile` 非常规文件拒读 / `readThreshold` 非法值兜底）与 spawn 期 `params.model` 播种第三源未入 api.md——存储节补记。
- 新增保护行为的判别测试 2 条（provider 删除跳过保存链 / reject 支迟到写门禁），变异验证双双杀死（摘除对应保护即转红）。
- 回归：renderer 全量 142 文件 3426 用例绿；vue-tsc 类型检查绿；静态扫描 6 项绿。

## 编号对照

- F01-1 = card-01 的修剪发现：计数触发查询在途期间关闭 provider 额度，落定后仍把缓存写回 store（clearCache 被迟到写复活）
- F03-1 = card-03 的修剪发现：去重集合 256 FIFO 淘汰后 ring 回放的同 messageId 重复双计 → 伪触发（多发一次真实 HTTP）
- F03-2 = card-03 的修剪发现：pending 挡下过阈事件时该事件增量被整体丢弃，违反声明的「计数保留」语义
- F03-3 = card-03 的修剪发现：「单帧批量超出阈值的余量丢弃」契约零判别测试（变异体下存量 17 条全绿）
- F04-2 = card-04 的修剪发现：raw-mirror 帧 m / tee payload.model 无长度上界（不可信输入的无界字符串随帧透传）
- F04-3 = card-04 的修剪发现：setQuotaCallRefresh 成功 reply/broadcast 回显客户端传入 config 对象而非落盘规范化值
- F05-1 = card-05 的修剪发现：读路径无非常规文件检查：FIFO 置位该路径时 readFileSync 无限阻塞（无超时读）
- F05-2 = card-05 的修剪发现：只读目录下 setQuotaCallRefresh 让 atomicWrite 裸抛（未经 ok:false 回执）
- F05-4 = card-05 的修剪发现：越界拒写文案无恢复指引（用户只知道被拒，不知去哪改）
- F06-1 = card-06 的修剪发现：去重集合容量 256 < stream ring 容量 1000，淘汰边重复投递漏去重（与 F03-1 同一病灶）
- F06-2 = card-06 的修剪发现：阈值读取点无合法性兜底：store 被写入 NaN/0/负时 count<threshold 恒 false → 每个计数事件都触发
- QCR-C07-01 = card-07 的修剪发现：pending-held 分支丢弃引擎帧批量增量，与三处声明的「计数保留」不符（与 F03-2 同一病灶）
- QCR-C08-01 = card-08 的修剪发现：探针 LEAKED_IDENTITY_ENV_KEYS 缺 5 个身份键 + 2 个上下文键（今日行为中性，潜伏脆弱）
- F02-1 = card-02 的修剪发现：计数触发路径无预算：quota RPC 无超时，runtime 收 RPC 不回时 pending 槽永久占死，后续计数触发与 hover 全被挡
- F02-2 = card-02 的修剪发现：atomicWrite 在 SIGKILL 路径留下孤儿 .tmp_* 文件，无回收家族
- F04-1 = card-04 的修剪发现：孙进程自报生效模型被当作归属权威，无交叉校验：含 / 的任意字符串可把调用归属到 settings 中任意已启用 quota 的 provider
- F05-3 = card-05 的修剪发现：写中途进程被杀时 quota-call-refresh.json.tmp_* 永久残留，无回收通道（与 F02-2 同一现象）
- F05-5 = card-05 的修剪发现：quota-call-refresh.json 的 symlink 形态无登记取舍（读跟随链接 / 写替换链接）
- F06-3 = card-06 的修剪发现：G2 来源原句「workflow 和 subagent 里面的调用也算」只有 subagent 侧被 case 覆盖，workflow 侧无 scenario
- QCR-C07-02 = card-07 的修剪发现：fact-check.md 依据列行号指向本分支改写前的旧行位（形态全部真实，行位漂移）
- D4-1 = card-01 的修剪发现：迟到写门禁只加主链，姊妹路径 runCookieRefresh（续期 force 重查）无门禁——续期窗口内关额度会复活已清缓存
- D4-2 = card-03 的修剪发现：去重集合为全局单集合，跨会话噪声挤键——「1024 ≥ ring 1000」不变式不成立，回放可双计
- D4-3 = card-05 的修剪发现：mkdirSync 在 try/catch 之外：父目录只读 + configDir 不存在 → EACCES 裸抛
- D4-4 = card-07 的修剪发现：三处修复改了行为没改文档（256→1024、m 上界、isFile、readThreshold 兜底均未入文档）
- D4-5 = card-05 的修剪发现：lstat isFile 把「symlink → 常规文件」判 corrupted，静默推翻 F05-5 登记的读侧语义
- D4-6 = card-07 的修剪发现：主入口 pending 保留的「判别式」用例不判别（删保留行后全绿），引擎入口那条才判别
- D4-7 = card-07 的修剪发现：F05-1 与 F03-1/F06-1 的永久判别覆盖为零（唯一覆盖在 .run/，gitignore）
- D4-8 = card-04 的修剪发现：mock transport 的 set 仍回显客户端原对象，与 runtime 修复后行为不一致（注释却称一致）
- D4-9 = card-01 的修剪发现：迟到写门禁判据漏「provider 被删除」形态（删除链同样 clearCache）→ 僵尸条目
- D4-10 = card-08 的修剪发现：探针身份 env 清单是 SSOT 手抄副本、无机器对账，SDK 新增身份键时静默漏剥

## git status 快照（clean=true）

- 工作区清洁，无未提交/未忽略文件（本文件由终裁生成，入库提交见提交记录）
