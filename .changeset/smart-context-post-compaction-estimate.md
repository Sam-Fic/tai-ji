---
"@zhushanwen/pi-smart-context": patch
---

fix(context-usage): composer 上下文环压缩后改为呈现重估用量而非 0%——compact 后 usage 未落盘窗口内返回按压缩前后 token 差估算的即时值，消除压缩后短暂显示空环的误导
