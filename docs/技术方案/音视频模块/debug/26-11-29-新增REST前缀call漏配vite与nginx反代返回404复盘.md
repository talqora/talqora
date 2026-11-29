# 26-11-29 新增 REST 前缀 /call 漏配 vite 与 nginx 反代返回 404 — 复盘

> 结论先行:**新增 REST 路由后,dev 环境的 vite proxy 与生产 nginx 都是「按前缀白名单」反代,新前缀 /call 不在白名单里 → 请求 404 且业务链路静默降级(e2e 断言恰好不依赖该接口也 PASS)。** 修复:两处补 /call 反代。教训:同源 cookie 鉴权架构下,「新增 API 前缀」是一个跨三处的清单项(biz 路由 / vite proxy / nginx location),漏一处的 404 可能被业务容错掩盖。

---

## 1. 背景

《后台挂起恢复方案》新增两个 REST 端点:`GET /call/active`(活跃通话探测)、`GET /call/missed`(未接来电)。biz 侧挂载于 `router.go`:

```go
mountCallRoutes(r) // /call: active(活跃通话探测)/missed(未接来电)
```

## 2. 现象

- e2e 首轮 9/9 全 PASS——但浏览器 console 里 `GET /call/active?_t=...` **404**;
- 「未接来电」通知仍出现:因为未接来电还有一条**实时帧路径**(`call:missed` 经设备邮箱重放),REST 路径 404 被实时路径掩盖;
- 前端 `getActiveCall()` 抛 AxiosError 被 `useAppResync` 的 try/catch 吞掉,仅打 warn——**「活跃通话恢复」实际是失效的**,但 e2e 场景恰好没覆盖到需要该接口的分支。

## 3. 根因

our-chat 是**同源 cookie 鉴权**架构(生产 nginx 单一 ingress,dev 用 vite proxy 保持同源),两处都是**按前缀显式反代**:

- `web/vite.config.ts` 只代理了 `/api`、`/oauth`、`/user`、`/group`、`/ws`;
- `docker/nginx/conf.d/default.conf` 只反代了 `/api/`、`/oauth/`、`/user/` 等;
- 新前缀 `/call` 两处都不在列 → dev 404,生产同样会 404。

## 4. 修复

`web/vite.config.ts:59-63`:

```ts
// 呼叫可达性(同源 cookie 鉴权):活跃通话探测 / 未接来电
'/call': {
  target: 'http://127.0.0.1:3007',
  changeOrigin: true,
},
```

`docker/nginx/conf.d/default.conf:53-58`:

```nginx
# 呼叫可达性(活跃通话探测 / 未接来电,同源 cookie 鉴权)
location /call/ {
    proxy_pass http://biz:3007;
    ...
}
```

vite config 修改需重启 dev server 才生效。

## 5. 为什么 404 没有被 e2e 抓住(测试盲区)

1. 业务容错:`useAppResync` 的 resync 整体 try/catch,单接口失败只 warn,不打断其他恢复动作;
2. 双路径兜底:未接来电有「实时帧 + REST」两条路,实时路通就掩盖 REST 404;
3. 断言口径:脚本只断言「通知出现」,未断言「通知来自哪条路径」。

## 6. 教训(检查清单)

1. **新增 API 前缀 = 三处清单**:biz 路由挂载、`vite.config.ts` proxy、nginx `default.conf` location,一次改齐(必要时还有 CORS 白名单)。
2. **容错要可观测**:resync 这类「多路兜底」逻辑,至少对接口失败打 warn/埋点,否则 404 静默降级无人知晓。
3. **e2e 断言不要只断结果,不断路径**:关键接口应单独断言 200(如脚本里挂 `page.on('response')` 记录 `/call/active` 状态码),否则双路径掩盖单路径故障。
