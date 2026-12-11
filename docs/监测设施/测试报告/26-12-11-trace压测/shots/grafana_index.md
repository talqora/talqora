# Grafana 截图索引（26-12-11 trace 压测）

> 时间窗为绝对毫秒；截图来自真实 Grafana 页面，不是 `/render` 占位图或自绘 SVG。
> `talqora-tracing` 表里的 `<root span not yet received>` 是 Tempo 搜索的 root 聚合延迟，不代表业务 trace 缺 span；完整性以 `data/*_trace_sample.json` 的 300 条抽样为准。

| 场景 | 截图 | Grafana from..to (ms) | 对应数据 |
|---|---|---|---|
| `s1_on_r1` | `s1_on_r1_tracing.png` | 1796970438435 .. 1796970586365 | `data/s1_on_r1.json` |
| `s3_on_r1` | `s3_on_r1_tracing.png` | 1796970521497 .. 1796970667434 | `data/s3_on_r1.json` |
| `s3_on_r1` | `s3_on_r1_overview.png` | 1796970521497 .. 1796970667434 | `data/s3_on_r1.json` |
| `s5_on_r1` | `s5_on_r1_tracing.png` | 1796970550574 .. 1796970798605 | `data/s5_on_r1.json` |
