# dsh-stock-kline-panel — B 方案数据层（不含 UI）

把 [Mopemop/dsh-stock-kline](https://github.com/Mopemop/dsh-stock-kline)（MIT）的**取数层**换成
本机已登记的行情通道：**一个外部域名都不连**，只调 `PIRS_Lite/scripts/panel_market.py`
（AGENTS §8 的面板行情唯一聚合入口），经 pirs-panel 那条认证 loopback Python 桥。

原插件的 UI（对话背景 K 线、右下角挂件、主面板）**原样保留**，只替换 `lib/market.js`。

## 为什么不能直接用原版

原版 Host 进程直连 6 个未登记域名（`d.10jqka.com.cn`、`push2his.eastmoney.com`、
`searchadapter.eastmoney.com`、`smartbox.gtimg.cn`、`stockapp.finance.qq.com`、
`stockpage.10jqka.com.cn`），并绕过 §8 的两个唯一入口（`quote_tencent` / `panel_market`）；
它还注册一个 `stock_kline` 模型工具，装上等于给我开一个白名单外的取数口。

## 覆盖与降级（必须照实说）

| 周期 | 来源 | 状态 |
|---|---|---|
| 日 K | `panel_market.py kline`（PIRS 本地库优先 → 腾讯前复权） | ✅ 完整 |
| 周 K / 月 K | 同上，本地聚合（ISO 周 / 自然月） | ✅ 完整 |
| 分时 | `panel_market.py minute`（腾讯分时；收盘后读缓存） | ✅ 仅当日 |
| 5/15/30/60 分钟 | 当日分时聚合 | ⚠️ **只覆盖当日**，不是历史分钟线，返回值带 `warnings` |
| 港股 / 美股指数 | — | ❌ 本机通道未登记，`resolveSymbol` 直接拒绝 |
| 名称/拼音搜索 | — | ❌ 无合规搜索通道；只认 6 位代码与内置指数名 |
| 实时报价 | `panel_market.py quotes` | ✅ 取名字/最新价/昨收/涨跌幅 |

## 刷新下限：15 秒

用户 2026-12-12 指定。实现放在**服务端**（`MIN_INTERVAL_MS = 15000`），所以客户端哪怕
5 秒轮询也打不穿：

- 同一 `symbol|period|limit` 15 秒内只取一次，第二次直接返回 `cached: true`；
- 并发请求合并为一次（单飞）；
- `force: true` 可绕过（手动刷新用）；
- 一次取数最多 2 次桥调用（`kline`/`minute` + `quotes`），**15 秒内最多 2 次**。

## 契约（与原版一致）

```js
getQuote(symbol, period, { limit, force }) →
{
  symbol, code, market, name, period,
  source, sourceLabel, preClose,
  quote: { date, time, open, high, low, price, volume, amount, change, changePct },
  candles: [{ date, open, high, low, close, volume, amount }],   // 升序
  warnings: [ ... ]
}
```

`normalizePeriod` / `searchSymbolList` 同名同签名；`index.js` 只 import 这三个，**直接替换即可**。
`lib/market.js` 里没有任何 `https://` 常量（有测试守着）。

## 跑测试

```bash
node test/market.test.mjs        # 14 项，离线，不联网、不读 DSHM_HOME
```

真实数据冒烟（不经桥，直接调 python，验证契约）：

```bash
node --input-type=module -e '
import { execFileSync } from "node:child_process"
import { getQuote, __setPanel, resetCache } from "./lib/market.js"
const CLI = "/storage/Users/currentUser/DSHM/股市和基金/PIRS_Lite/scripts/panel_market.py"
__setPanel(async (c, a) => JSON.parse(execFileSync("/usr/local/bin/python3", [CLI, c, ...a], { maxBuffer: 16 << 20 }).toString()))
resetCache()
for (const p of ["day","week","minute","5"]) {
  const q = await getQuote("600519", p, { limit: 60 })
  console.log(p, q.candles.length, q.candles.at(-1).date, q.source)
}'
```

2026-12-12 实测（周六，分时走收盘后缓存）：日 60 根 / 周 60 根 / 分时 267 点 / 5 分钟 56 根。

## 已发布（2026-12-12）

公开仓库：**https://github.com/longb0522-gif/dsh-stock-kline-panel**
（commit `cdf24ca`，10 个文件；建仓用的是 `github_sync.py` 新增的 `create` 子命令，只走 api.github.com）

安装：设置 → 插件 → 安装插件 → 填 `github.com/longb0522-gif/dsh-stock-kline-panel` → 重启 DSHM。

## 安装状态（2026-12-12）

包已补成**可直接安装**的完整形态（`package.json` / `cordis.patch.yml` / `lib/index.js` /
`lib/client.js` / `lib/market.js` / `lib/bridge.js` / `assets/icon.webp` / `LICENSE`），
四个 JS 全部 `node --check` 通过，14 项测试通过。

**但最后一公里卡在沙箱边界**：本会话 bash 只能看到 `DSHM/` 与 `Download/` 两个挂载，
看不到 `$DSH_HOME/profiles/ondevice`；`127.0.0.1:3120` 不可达；宿主安装队列
（`$DSH_HOME/install-queue/`）也不可写。而安装通道只接受 **npm 包名 / GitHub 仓库**
规格，不接受本地目录。

所以装法只有一条：把这个目录推到 GitHub（公开仓库），再在 **设置 → 插件 → 安装插件**
里填 `github.com/<owner>/<repo>`，装完**重启 DSHM** 才挂载。

## 其他未做

1. 客户端轮询间隔没改（5s/10s…）：服务端 15 秒下限已兜住，**但面板徽标现在显示
   `本地库 / 腾讯 / 分时`**（已 patch `lib/client.js` 的 source 映射）。
2. 没有登记到 REGISTRY：等真正装上、助手会调用它之后再登记。
3. 桥端点 `$DSHM_HOME/host-ready.json` 由宿主注入；本沙箱没有该变量，桥的端到端
   只能在插件宿主里验证。

## 许可

数据层新代码 MIT；上游 UI 沿用其 MIT。
