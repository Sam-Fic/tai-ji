---
"@zhushanwen/pi-provider-live-sync": patch
---

Cap the output token budget of deepseek-family model templates at 32k (down from 128k). Oversized 128k budgets let slow providers stream a single response for over an hour until the connection drops; the templates now match the 32k tier already used by glm/hy4/kimi/mimo.
