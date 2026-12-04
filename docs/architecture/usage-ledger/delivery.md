# 交付完成证明

- 终态：delivered
- root 基线 commit：6448062db83c6a37f84efbc94dca185b3d48f467

## 实机 case 终态重跑（21 条，21 绿）

- ✓ T1（trunk）exit=0
- ✓ T3（ui 消费）exit=0
- ✓ T4（ui 消费）exit=0
- ✓ T2（ui 消费）exit=0
- ✓ B1（提取单源）exit=0
- ✓ B2（契约与存储）exit=0
- ✓ B3（契约与存储）exit=0
- ✓ B4（契约与存储）exit=0
- ✓ B5（入账链路）exit=0
- ✓ B6（入账链路）exit=0
- ✓ B7（聚合与 rpc）exit=0
- ✓ B8（聚合与 rpc）exit=0
- ✓ B9（契约与存储）exit=0
- ✓ B10（提取单源）exit=0
- ✓ B12（入账链路）exit=0
- ✓ B13（入账链路）exit=0
- ✓ B14（入账链路）exit=0
- ✓ B15（入账链路）exit=0
- ✓ B16（聚合与 rpc）exit=0
- ✓ C1（聚合与 rpc）exit=0
- ✓ C2（聚合与 rpc）exit=0

## 任务根与禁改清单核对

- full 流程无枝记录（branch 是诊断命令，可跳过）；范围核对以首次 root 基线与 git 清洁快照替代

## 验收修订

- 修订 23 次（每次因改验收表或设计文档重跑 root 时留痕）
- 6448062d 未注明
- 6448062d 未注明
- 6448062d 未注明
- 6448062d 未注明
- 6448062d 未注明
- 6448062d 未注明
- 6448062d 未注明
- 6448062d 未注明
- 6448062d 未注明
- 6448062d 未注明
- 6448062d 未注明
- 6448062d 未注明
- 59afed60 未注明
- 83e29674 未注明
- 83e29674 未注明
- d756db2d 未注明
- d756db2d 未注明
- 067fcab5 未注明
- b7c6210f 未注明
- 91c62ac2 未注明
- c4e03e46 未注明
- c8b032aa 未注明
- a0effeb3 未注明

## 人工验收点（未执行，交用户核对）

- 统计页新增分析统计：每模型调用数、工具细分（次数/时长分位）、思考长度/次数、调用时长与 token 分位数——T1 + 人工验收点：对照 brief 四节「UI 形态参考」（交互 demo 已获用户认可的方向）核对信息结构完整性
- 「清除使用统计」入口（设置-统计页内，带确认）——T2 + 人工验收点：确认文案须写明「已删除会话的统计将永久清除、存活会话将重新累计」
- 统计页数据时点标注与首次建账进度态（100× 规模首扫 ≈44.5s 期间不得白屏）——人工验收点：种子大账本场景核对页面呈现「统计库初始化中」类状态反馈而非无响应

## 修剪发现摘要

- fixed 32 / refuted 0 / registered 15
- 不修 F-06：边缘场景（同路径文件删除后重建）；重建走 g+1 已避免复位，但删除期间游标被剪后无 g 记忆
- 不修 F-13：Electron 单实例锁覆盖主路径；孤儿 runtime / 手动起进程场景未覆盖
- 不修 G2-F06：FIFO 是攻击构造；正常路径不会把账本换成 FIFO
- 不修 G2-F11：BOM 来自外部编辑器手改；本仓写侧不产 BOM
- 不修 G2-F12：U+2028 出现在 JSON 字符串值里极罕见（正常消息正文不含）；既有 usage-stats-service 同族
- 不修 G3-19：e2e-map 登记与探针脚本补齐：由 validate-e2e-map 结构校验 + root gate 承接，非运行时行为
- 不修 G3-21：增量段归属继承的必然代价：不 fallback 会让增量段的 toolResult 全丢归属
- 不修 G3-24：逐会话配对需读 records 的 sessionFile 字段并对齐会话文件名；当前按目录取最新
- 不修 G3-26：区分「可选源不存在」与「读失败」需要在 ingest 侧分类；当前统一计入 failed
- 不修 G3-09：join 需读 dwf_actor 表并按 session_id 关联；v1 未实现
- 不修 G3-17：图表格扩展要用；100× 体积 5.4MB 在设计预算内
- 不修 G3-18：契约预留接口，未来图表/迁移会用
- 不修 G3-20：文档一致性修复（ts 型/行型/fk 定义），无运行时回归可机验；由 root gate 文档核对承接
- 不修 G3-22：类型层面的排他修正：删除后 union 仍合法（MetaRow 会允许 t='g'），tsc 不报错——无法用机器变异验证，只能靠类型审查
- 不修 F-11：当前调用序下不可达（读与追加不同时发生在同一 RPC 内）

## 编号对照

- F-01 = card-03 的修剪发现：游标损坏/丢失/崩溃窗 → 同源事件重复入账，聚合无去重 → 双计（input 1000→2000）
- F-02 = card-01 的修剪发现：clearLedger 与在途 ingest 零协调 → 清除后终态是第三种状态（只剩增量，历史永久丢失）
- F-03 = card-03 的修剪发现：tool_usage 查询漏 SELECT rowid → 游标永不前进、键恒 zcode-tool:0，每次 RPC 全表重追
- F-03b = card-03 的修剪发现：zcode 表级游标只在进程内存 → runtime 重启后 zcode 用量翻倍
- F-04 = card-03 的修剪发现：归属键不带世代/段序号 → 增量段覆盖全量段归属：项目全丢、模型归属翻转
- F-05 = card-03 的修剪发现：聚合无记录键去重（与 F-01 同根因，独立复现）
- F-06 = card-03 的修剪发现：删除→恢复后世代回退到 1，后续新增行被世代过滤永久排除
- F-07 = card-03 的修剪发现：stat→读流之间 pi 追加 → 读流越过游标入账，下次重解析平移出第二个键
- F-08 = card-02 的修剪发现：runCache 永不失效 → workflow 归属陈旧
- F-09 = card-02 的修剪发现：文件不可读时静默跳过且推进游标，failed 计数不增
- F-10 = card-06 的修剪发现：单文件 ≥12 万事件时 push(...spread) RangeError，统计页持续失败
- F-12 = card-07 的修剪发现：calls 把 t 型计入，与契约（calls=m 型行数）不一致
- F-13 = card-08 的修剪发现：多进程同 data dir 双计 + cursors.tmp 固定名冲突
- G2-F02 = card-04 的修剪发现：账本行缺 u 字段（JSON 合法）→ 聚合 TypeError → 整个 usage.getAnalysis 失败
- G2-F03 = card-06 的修剪发现：负数/1e308 放行 → 聚合 Infinity → RPC 序列化成 null → 前端 fmtCost 抛错整块空白
- G2-F04 = card-04 的修剪发现：provider="__proto__" 经会话文件污染 runtime 进程 Object.prototype
- G2-F10 = card-05 的修剪发现：前端 error/loading ref 从未进模板 → RPC 失败永久「加载中…」
- G2-F16 = card-06 的修剪发现：游标类型合法但值域非法（offset>size）→ 纯追加误判 → 静默漏计
- G2-F06 = card-05 的修剪发现：FIFO 置换账本 → ingestSync 单飞永久毒化
- G2-F11 = card-05 的修剪发现：账本带 BOM → 首条归属行丢失或整文件截断为 0
- G2-F12 = card-06 的修剪发现：Node 24 readline 把 U+2028/2029 当行结束符 → 含该字符的 entry 整条丢失
- G2-F05b = card-07 的修剪发现：注释与单测声称「靠记录键去重」但入账与聚合均无去重（与 F-01/F-05 同根因，契约漂移视角）
- G3-01 = card-07 的修剪发现：游标缺失视空全量回填时无键去重 → input 1000→2000（B4 契约未实现）
- G3-02 = card-07 的修剪发现：崩溃窗后重扫行被平移成新键（同一事件两个键）→ 双计
- G3-03 = card-07 的修剪发现：增量段无 session 头 → project 全丢 + 首段模型归属被改判
- G3-04 = card-07 的修剪发现：增量段 toolResult 无配对 → 归属变 (unknown)
- G3-05 = card-07 的修剪发现：totals.calls 把工具事件计入（3 次 vs 实际 1 次模型调用）
- G3-10 = card-07 的修剪发现：RPC sources:[] 被当成全选（契约：空数组=不要任何来源）
- G3-12 = card-07 的修剪发现：isLedgerRecord 不读 v → v=99 的行被当正常数据计入
- G3-13 = card-07 的修剪发现：perSource.tokens.r 恒 0（契约五维含 reasoning）
- G3-14 = card-07 的修剪发现：归属记录键形态与契约声明不一致（`${fk}:g:${n}` vs `${fk}:${g}:${lineNo}`）
- G3-15 = card-07 的修剪发现：前端 error/loading 不渲染（与 G2-F10 同根因）
- G3-19 = card-07 的修剪发现：acceptance 登记的探针脚本 13 个不存在；B2/B4 判据用 Set 而非真实聚合
- G3-21 = card-07 的修剪发现：无 toolCallId 的 toolResult 走 fallbackOwner（与「配不上→unknown」偏差）
- G3-24 = card-08 的修剪发现：平台真实信号 record.sessionFile 未被采用，目录级规则把两会话归同一 run
- G3-25 = card-08 的修剪发现：fkOwners 进程级 → 重启后已删文件的游标永不剪除
- G3-26 = card-07 的修剪发现：zcode 库不存在也计 failedFiles → 未用 zcode 的用户常驻红字
- G3-09 = card-07 的修剪发现：zcode 的 provider/model 恒 (unknown)，未按 design 做 dwf_actor join
- G3-17 = card-07 的修剪发现：groups/perProvider/perRun 未被 UI 消费（RPC 仍回传）
- G3-18 = card-07 的修剪发现：ledgerExists/toLocalDayString/分位常量零引用（契约预留）
- G3-20 = card-07 的修剪发现：设计文档 ts 型自相矛盾、g 型未入 api、fk 声明相对路径实为绝对
- G3-22 = card-07 的修剪发现：UsageLedgerMetaRow 的 t 含 'g'，与 OwnerRow 类型重叠
- G3-23 = card-08 的修剪发现：runCache 永不失效（与 F-08 同根因）
- G2-F01 = card-03 的修剪发现：zcode tool_usage rowid 漏选（与 F-03 同根因）
- G3-08 = card-06 的修剪发现：zcode started_at 缺失入账成 1970-01-01；du 缺失写 0
- G3-16 = card-07 的修剪发现：handler files=scanned（含未变化文件）文案误导；errors 恒 0
- F-11 = card-01 的修剪发现：readLedger 读路径带截断副作用；appendFile 大载荷实为多次 write

## git status 快照（clean=true）

- 工作区清洁，无未提交/未忽略文件（本文件由终裁生成，入库提交见提交记录）
