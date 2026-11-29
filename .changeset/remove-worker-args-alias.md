---
"@zhushanwen/subagent-core": patch
---

worker 脚本宿主预声明段删除 `args` 别名（`$ARGS` 是唯一参数契约）。该别名无文档、全仓零消费者，且与本地构建产物的参数清洗段惯用名 `const args = {}` 在同作用域拼接下解析期冲突（SyntaxError）。删除后：脚本内 `const args` 声明合法（本地清洗副本形态），引擎参数 API 面收敛为 `$ARGS` 单一名。
