# providers.json routes 配置示例

> 本文是 provider-aggregation-ext-config skill 的配置示例附页（正文按需 read）。
> `<agentDir>/config/providers.json`（与既有顶层键并存，这里只展示 routes 键；window 表是
> 严格 7 行 × 48 列布尔矩阵，手编易错，建议经设置页路由编辑器生成）。

advanced 模式完整示例（组合条件 + 特殊日期覆盖）：

```json
{
  "routes": {
    "version": 1,
    "routes": [
      {
        "id": "daily-driver",
        "name": "日常主力",
        "modelId": "daily-driver",
        "enabled": true,
        "mode": "advanced",
        "members": [
          {
            "id": "ep-primary",
            "providerId": "provider-a",
            "modelId": "model-a-main",
            "type": "quota",
            "quota": { "thresholdPercent": 20 }
          },
          {
            "id": "ep-standby",
            "providerId": "provider-b",
            "modelId": "model-b-large",
            "type": "combo",
            "window": "<7x48 布尔矩阵，此处省略——建议经设置页编辑器生成>",
            "quota": { "thresholdPercent": 10 },
            "levels": { "high": "high", "max": null }
          }
        ],
        "specials": [
          { "id": "sp-holiday", "date": "2026-05-01", "mode": "exclude" },
          {
            "id": "sp-night",
            "date": "2026-05-02",
            "mode": "include",
            "from": "22:00",
            "to": "23:30"
          }
        ]
      }
    ]
  }
}
```

simple 模式最小形态：`members` 只留一个 `"type": "none"` 端点、`specials` 留空数组。
`providerId`/`modelId` 须引用当前模型目录中真实存在的渠道（与设置页供应商/模型列表一致）。
