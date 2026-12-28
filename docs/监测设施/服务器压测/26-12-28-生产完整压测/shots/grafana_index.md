# Grafana 截图索引（26-12-28 生产完整压测）

> 时间窗为绝对毫秒；截图来自真实 Grafana 页面（Playwright + Chrome 登录后截图，非 /render 占位图或自绘 SVG）。

| 场景 | 截图 | Grafana from..to | 对应数据 |
|---|---|---|---|
| `s1_on_r1` | `s1_on_r1_tracing.png` | 1798425547210 .. 1798425583053 (tracing) | `data/s1_on_r1.json` |
| `s1_on_r1` | `s1_on_r1_overview.png` | 1798425547210 .. 1798425583053 (overview) | `data/s1_on_r1.json` |
| `s5_on` | `s5_on_tracing.png` | 1798425616853 .. 1798425690089 (tracing) | `data/s5_on.json` |
| `s4_on` | `s4_on_tracing.png` | 1798425710323 .. 1798425754503 (tracing) | `data/s4_on.json` |
| `rate_rate_12` | `rate_rate_12_overview.png` | 1798424424252 .. 1798424467314 (overview) | `data/rate_rate_12.json` |
