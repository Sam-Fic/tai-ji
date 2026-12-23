---
"@zhushanwen/pi-smart-context": patch
---

后台压缩落盘前按当前活跃路径校验触发快照末端：生成期间会话回退或切换分支、快照末端已离开活跃路径时放弃落盘（dropped reason `branch-diverged`），并在通知文案中如实说明当前分支上下文未受影响。
