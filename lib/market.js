/**
 * market.js — dsh-stock-kline 的数据层替换版（B 方案）。
 *
 * 与原版的唯一区别：**一个外部域名都不连**。
 * 取数只走 panel_market.py（AGENTS §8 的面板行情唯一聚合入口，经认证 loopback 桥），
 * 覆盖：
 *   day    → panel_market.py kline（PIRS 本地库优先，缺失回退腾讯前复权日K）
 *   week   → 日K 聚合
 *   month  → 日K 聚合
 *   minute → panel_market.py minute（腾讯分时；收盘后读本地缓存）
 *   5/15/30/60 → 当日分时聚合（**只覆盖当日**，不是历史分钟 K）
 *
 * 刷新下限：同一 symbol+period+limit 在 15 秒内只取一次（MIN_INTERVAL_MS），
 * 客户端哪怕 5 秒轮询也打不穿；并发请求合并为一次（单飞）。
 *
 * 对齐原版契约：getQuote 返回
 *   { symbol, code, market, name, period, source, preClose, quote, candles }
 *   candles 元素 { date, open, high, low, close, volume, amount }，按时间升序。
 * normalizePeriod / searchSymbolList 保持同名导出。
 *
 * 已知降级（必须在 UI 上说清，不许假装有数据）：
 *   - 港股/美股指数：本机登记通道没有 → resolveSymbol 直接拒绝。
 *   - 5/15/30/60 分钟 K：只有当日，历史分钟线没有合规源。
 *   - 名称搜索：没有合规搜索通道 → 只认 6 位代码与内置指数名。
 */
import { panelMarket } from './bridge.js'

export const PERIODS = ['minute', '5', '15', '30', '60', 'day', 'week', 'month']

/** 同一标的同一周期的最小取数间隔（用户 2026-12-12 指定：下限 15 秒）。 */
export const MIN_INTERVAL_MS = 15000

export const MINUTE_PERIODS = new Set(['5', '15', '30', '60'])

/** 内置指数（代码 → 我们登记通道里的 symbol）。只收沪深，港美没有合规源。 */
export const INDEXES = {
  '000300': { symbol: 'sh000300', name: '沪深300' },
  '000905': { symbol: 'sh000905', name: '中证500' },
  '000016': { symbol: 'sh000016', name: '上证50' },
  '399001': { symbol: 'sz399001', name: '深证成指' },
  '399006': { symbol: 'sz399006', name: '创业板指' },
  '399005': { symbol: 'sz399005', name: '中小100' },
}

const NAME_TO_INDEX = new Map(
  Object.entries(INDEXES).map(([code, v]) => [v.name, { code, ...v }]),
)

/** 测试注入点：默认走 panel_market，测试里换成 fixture。 */
let panel = panelMarket
export function __setPanel(fn) {
  panel = fn
}

const cache = new Map() // key -> { at, value }
const inflight = new Map() // key -> Promise

/** 清缓存（测试/手动刷新用）。 */
export function resetCache() {
  cache.clear()
  inflight.clear()
}

export function normalizePeriod(p) {
  if (p === undefined || p === null || p === '') return 'day'
  const s = String(p).trim().toLowerCase()
  if (PERIODS.includes(s)) return s
  const alias = {
    '1m': 'minute', m1: 'minute', min: 'minute', minute: 'minute',
    '5m': '5', m5: '5', '5min': '5',
    '15m': '15', m15: '15', '30m': '30', m30: '30', '60m': '60', m60: '60',
    d: 'day', day: 'day', daily: 'day',
    w: 'week', week: 'week', weekly: 'week',
    m: 'month', month: 'month', monthly: 'month',
  }
  return alias[s] ?? 'day'
}

/** 6 位代码 → 交易所前缀（6 沪、0/3 深、4/8 北）。 */
export function prefixOf(code) {
  const c = String(code)
  if (/^6\d{5}$/.test(c)) return 'sh'
  if (/^[03]\d{5}$/.test(c)) return 'sz'
  if (/^[48]\d{5}$/.test(c)) return 'bj'
  return undefined
}

/**
 * 把各种输入收敛成 { symbol, code, market }。
 * 支持：sh600519 / 600519 / 000300（内置指数）/ 中文指数名。
 */
export function resolveSymbol(input) {
  const raw = String(input ?? '').trim()
  if (raw === '') throw new Error('标的为空')

  const prefixed = /^(sh|sz|bj)(\d{6})$/i.exec(raw)
  if (prefixed) {
    return { symbol: prefixed[1].toLowerCase() + prefixed[2], code: prefixed[2], market: 'A' }
  }

  if (/^\d{6}$/.test(raw)) {
    const idx = INDEXES[raw]
    if (idx) return { symbol: idx.symbol, code: raw, market: 'A' }
    const p = prefixOf(raw)
    if (!p) throw new Error(`无法识别的代码：${raw}`)
    return { symbol: p + raw, code: raw, market: 'A' }
  }

  const byName = NAME_TO_INDEX.get(raw)
  if (byName) return { symbol: byName.symbol, code: byName.code, market: 'A' }

  throw new Error(`无法识别的标的：${raw}（本机通道只支持沪深 A 股与内置指数；港美指数不在白名单）`)
}

/** 本地搜索：只认 6 位代码与内置指数名。名称搜索没有合规通道，不做。 */
export async function searchSymbolList(q) {
  const raw = String(q ?? '').trim()
  if (raw === '') return []
  if (/^\d{6}$/.test(raw)) {
    const idx = INDEXES[raw]
    if (idx) return [{ code: raw, name: idx.name, prefix: idx.symbol.slice(0, 2) }]
    const p = prefixOf(raw)
    if (!p) return []
    return [{ code: raw, name: raw, prefix: p }]
  }
  const hit = [...NAME_TO_INDEX.entries()].filter(([name]) => name.includes(raw))
  return hit.map(([name, v]) => ({ code: v.code, name, prefix: v.symbol.slice(0, 2) }))
}

function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

function clamp(n, lo, hi) {
  const x = Math.round(Number(n))
  if (!Number.isFinite(x)) return lo
  return Math.max(lo, Math.min(hi, x))
}

function toCandles(rows) {
  const out = []
  for (const r of rows ?? []) {
    const c = {
      date: String(r.date ?? r.trade_date ?? ''),
      open: num(r.open),
      high: num(r.high),
      low: num(r.low),
      close: num(r.close),
      volume: num(r.volume) ?? 0,
      amount: num(r.amount) ?? 0,
    }
    if (!c.date || c.close === undefined) continue
    out.push(c)
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  return out
}

/** 周/月聚合：按 ISO 周或自然月分桶，OHLC 取桶内极值。 */
export function aggregate(candles, keyOf) {
  const out = []
  for (const c of candles) {
    const k = keyOf(c.date)
    const last = out[out.length - 1]
    if (last && last.k === k) {
      if (c.high !== undefined) last.high = last.high === undefined ? c.high : Math.max(last.high, c.high)
      if (c.low !== undefined) last.low = last.low === undefined ? c.low : Math.min(last.low, c.low)
      last.close = c.close
      last.volume += c.volume ?? 0
      last.amount += c.amount ?? 0
      continue
    }
    out.push({
      k,
      date: c.date,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume ?? 0,
      amount: c.amount ?? 0,
    })
  }
  return out.map(({ k, ...rest }) => rest)
}

/** ISO 周键：YYYY-Www（用 UTC 计算，避免跨年边界抖动）。 */
export function weekKey(date) {
  const d = new Date(`${date}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return date
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  const dayNum = (t.getUTCDay() + 6) % 7
  t.setUTCDate(t.getUTCDate() - dayNum + 3)
  const firstThursday = new Date(Date.UTC(t.getUTCFullYear(), 0, 4))
  const week = 1 + Math.round((t - firstThursday) / (7 * 86400000))
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

export function monthKey(date) {
  return String(date).slice(0, 7)
}

/** 分时点 → 蜡烛。兼容 {time,price,volume} 与 {t,c,v} 两种字段。 */
export function pointsToCandles(points) {
  const out = []
  for (const p of points ?? []) {
    // panel_market.py 的分时点是 { t: '0930', p: '1518.00' }（简写），也兼容对象/数组写法
    const raw = Array.isArray(p) ? p[0] : p?.time ?? p?.t
    const price = Array.isArray(p)
      ? num(p[1])
      : num(p?.price ?? p?.close ?? p?.p ?? p?.c)
    if (raw === undefined || price === undefined) continue
    let date
    if (typeof raw === 'number') date = String(raw)
    else if (/^\d{4}-\d{2}-\d{2}/.test(String(raw))) date = String(raw)
    else date = String(raw).replace(/^(\d{2})(\d{2})$/, '$1:$2')
    out.push({
      date,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: (Array.isArray(p) ? num(p[2]) : num(p?.volume ?? p?.v)) ?? 0,
      amount: (Array.isArray(p) ? num(p[3]) : num(p?.amount ?? p?.a)) ?? 0,
    })
  }
  return out
}

/** 分时蜡烛按 N 分钟合并（当日盘中用；不是历史分钟 K）。 */
export function resampleMinutes(candles, size) {
  const out = []
  const step = clamp(size, 1, 60)
  for (const c of candles) {
    const [hh, mm] = String(c.date).split(':').map(Number)
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) {
      out.push({ ...c })
      continue
    }
    const bucket = Math.floor((hh * 60 + mm) / step)
    const last = out[out.length - 1]
    if (last && last._b === bucket) {
      last.high = Math.max(last.high, c.high)
      last.low = Math.min(last.low, c.low)
      last.close = c.close
      last.volume += c.volume ?? 0
      continue
    }
    out.push({ _b: bucket, date: c.date, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume ?? 0, amount: c.amount ?? 0 })
  }
  return out.map(({ _b, ...rest }) => rest)
}

function pickQuote(rows, sym) {
  const row = (rows ?? []).find((r) => r?.symbol === sym) ?? (rows ?? [])[0]
  if (!row) return undefined
  return {
    name: row.name,
    price: num(row.price),
    prevClose: num(row.prev_close),
    open: num(row.open),
    high: num(row.high),
    low: num(row.low),
    volume: num(row.volume),
    amount: num(row.amount_yi),
    time: row.quote_time,
  }
}

/**
 * 指数兜底：kline 通道拿不到时，用 panel_market.py indices 的「近 N 日收盘」。
 *
 * 为什么需要：`sh000300`（沪深300）在 PIRS 与腾讯日K 都取不到（实测 RuntimeError），
 * 但 indices 命令能给出它的近 30 个收盘价（PIRS 指数历史）。只有收盘价，没有
 * OHLC/成交量 —— 必须标出来源与缺口，不许补造。
 */
async function indexHistoryFallback(sym) {
  const idx = await panel('indices', [])
  if (!idx || idx.ok !== true) return null
  const row = (idx.rows || []).find((r) => r && r.code === sym)
  const hist = row && row.history
  const pts = hist && Array.isArray(hist.points) ? hist.points : []
  if (pts.length < 2) return null
  return {
    candles: pts.map((p) => {
      const c = num(p.close)
      return { date: String(p.date), open: c, high: c, low: c, close: c, volume: 0, amount: 0 }
    }),
    source: 'pirs_index_history',
    label: 'PIRS 指数历史收盘（近 ' + pts.length + ' 日，仅收盘价）',
    asof: hist.asof,
  }
}

/**
 * 取一份行情。返回与原版兼容的结构。
 * @param {string} symbol
 * @param {string} period
 * @param {{limit?: number, force?: boolean}} [options]
 */
export async function getQuote(symbol, period, options = {}) {
  const p = normalizePeriod(period)
  const ref = resolveSymbol(symbol)
  const count = clamp(options.limit ?? 240, 20, 640)
  const key = `${ref.symbol}|${p}|${count}`

  const hit = cache.get(key)
  if (!options.force && hit && Date.now() - hit.at < MIN_INTERVAL_MS) {
    return { ...hit.value, cached: true }
  }
  const running = inflight.get(key)
  if (running) return running

  const run = (async () => {
    const warnings = []
    let candles = []
    let source = 'panel_market'
    let sourceLabel = '本机已登记通道'

    if (p === 'day' || p === 'week' || p === 'month') {
      const need = p === 'week' ? count * 6 : p === 'month' ? count * 22 : count
      try {
        const k = await panel('kline', [ref.symbol, String(Math.min(640, Math.max(60, need)))])
        if (!k || k.ok !== true) throw new Error((k && k.error) || 'kline failed')
        candles = toCandles(k.rows)
        source = k.source ?? 'panel_market'
        sourceLabel = k.source_label ?? sourceLabel
        if (k.note) warnings.push(k.note)
      } catch (error) {
        const fb = INDEXES[ref.code] ? await indexHistoryFallback(ref.symbol) : null
        if (!fb) throw error
        candles = toCandles(fb.candles)
        source = fb.source
        sourceLabel = fb.label
        warnings.push('该指数日K通道失败（' + (error && error.message ? error.message : String(error))
          + '），已回退到 PIRS 近 ' + candles.length + ' 日收盘；无 OHLC 与成交量，周期聚合仅供参考')
      }
      if (p === 'week') candles = aggregate(candles, weekKey)
      if (p === 'month') candles = aggregate(candles, monthKey)
      candles = candles.slice(-count)
    } else {
      const m = await panel('minute', [ref.symbol])
      if (!m || m.ok !== true) throw new Error((m && m.error) || 'minute failed')
      const raw = pointsToCandles(m.points)
      if (raw.length < 2) throw new Error(`分时数据不足（只有 ${raw.length} 个点）`)
      source = m.source ?? 'panel_market'
      sourceLabel = m.source_label ?? '腾讯分时（LIMITED）'
      if (p === 'minute') {
        candles = raw
      } else {
        candles = resampleMinutes(raw, Number(p))
        warnings.push(`分钟 K 由当日分时聚合（${p} 分钟），只覆盖当日，不是历史分钟线`)
      }
      if (m.cached) warnings.push('分时来自本地缓存（收盘后或抓取失败兜底）')
    }

    if (candles.length === 0) throw new Error('没有可画的 K 线')

    let quote
    try {
      const q = await panel('quotes', [ref.symbol])
      if (q && q.ok === true) quote = pickQuote(q.rows, ref.symbol)
    } catch {
      warnings.push('实时报价不可用，最新价取自最后一根 K 线')
    }

    const last = candles[candles.length - 1]
    const name = quote?.name ?? INDEXES[ref.code]?.name ?? ref.code
    const price = quote?.price ?? last.close
    const preClose = quote?.prevClose ?? candles[candles.length - 2]?.close
    const change = price !== undefined && preClose !== undefined ? price - preClose : undefined
    const changePct = change !== undefined && preClose ? (change / preClose) * 100 : undefined

    const value = {
      symbol: ref.symbol,
      code: ref.code,
      market: ref.market,
      name,
      period: p,
      source,
      sourceLabel,
      admin: 'panel_market',
      preClose,
      quote: {
        date: last.date,
        time: quote?.time,
        open: quote?.open ?? last.open,
        high: quote?.high ?? last.high,
        low: quote?.low ?? last.low,
        price,
        volume: quote?.volume ?? last.volume,
        amount: quote?.amount ?? last.amount,
        change: change === undefined ? undefined : Math.round(change * 1000) / 1000,
        changePct: changePct === undefined ? undefined : Math.round(changePct * 100) / 100,
      },
      candles,
      warnings,
    }
    cache.set(key, { at: Date.now(), value })
    return value
  })()

  inflight.set(key, run)
  try {
    return await run
  } finally {
    inflight.delete(key)
  }
}
