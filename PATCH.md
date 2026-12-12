# PATCH — 把上游 dsh-stock-kline 的取数层换成本机面板通道

上游：`Mopemop/dsh-stock-kline` v1.0.0（MIT）。以下改动**只动 Host 半侧的数据层**，UI 不动。

## 1. 替换 `lib/market.js`（核心）

用本目录 `lib/market.js` **整文件替换**上游 `lib/market.js`。

- 上游 `lib/index.js` 只 import 三个符号：`getQuote` / `normalizePeriod` / `searchSymbolList`，
  新文件同名同签名，直接替换即可编译。
- 上游 `lib/market.js` 里其余导出（`unwrapJsonp`、`parseThsKline`、`parseEastmoneyKline`、
  `parseTencentKline`、`aggregateMinutes` 等）**随之消失**。当前 `lib/index.js` 没有引用它们；
  如果后续版本引用了，需要同步删掉那些 import，否则启动报错。
- 替换后插件**不再有任何外部行情域名**：取数只剩 `panel_market.py` 一个出口。

## 2. 新增 `lib/bridge.js`

拷本目录 `lib/bridge.js` 到上游 `lib/bridge.js`。

- 机制抄自 `pirs-panel-backend/src/index.js`（同一套认证 loopback 桥）：
  `$DSHM_HOME/host-ready.json` → `{baseUrl, token}`，只允许 loopback + http。
- 脚本白名单只有 `panel_market.py`，命令白名单 `indices/quotes/minute/fundnav/kline/sectors`；
  非白名单直接抛错（有测试）。
- 单次超时 45s、stdout 上限 256KB、argv 用 `\u001f` 分隔、不经 shell。

## 3. `lib/index.js`（改两处文案，不改逻辑）

1. 文件头注释第 1 条：把「把同花顺/东财行情代理给浏览器」改成「把本机面板通道
   （panel_market.py）的行情代理给浏览器」。
2. 模型工具 `stock_kline` 的 `description`：`数据源：同花顺，失败自动回落东方财富`
   → `数据源：本机已登记通道（PIRS 本地库 / 腾讯前复权日K / 腾讯分时）`。
   工具保留——它现在读的是登记通道，不再绕过白名单。

## 4. 客户端（可选，不改也能跑）

`src/client/*.js` 里的自动刷新间隔（分时 5s、5 分 10s…）**不需要改**：
`lib/market.js` 在服务端做了 15 秒下限 + 单飞，客户端多打的请求会直接命中缓存。

想改的话只改文案，别把间隔调到 15 秒以下再宣称"实时"：
面板标题栏建议显示 `15s 下限`。

## 5. 打包与安装（**本次未执行**）

上游有 `scripts/build.mjs`（自带打包器，无第三方依赖）：

```bash
node scripts/build.mjs            # 重建 lib/client.js
node test/market.test.mjs         # 本仓测试（替换数据层后上游 test/market.test.mjs 会失效，删掉或改掉）
```

安装属于 §2 禁止项（改插件/profile），需要单独一句授权；本仓只交付可替换的数据层。

## 6. 已知差异清单（装之前请照抄进交付说明）

- 港美指数不可用（原版支持）。
- 5/15/30/60 分钟 K 只有当日（原版有历史，来自未登记源）。
- 名称/拼音搜索不可用（原版走腾讯 smartbox，未登记）。
- 每次刷新最多 2 次桥调用，15 秒内最多一次实际取数。
- 服务端未做涨跌幅平滑，`changePct` 由「报价 prev_close」计算；报价不可用时退化为
  「倒数第二根 K 线收盘」，并在 `warnings` 里说明。
