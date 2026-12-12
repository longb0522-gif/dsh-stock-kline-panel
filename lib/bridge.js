/**
 * bridge.js — 复用 pirs-panel-backend 的「认证 loopback Python 桥」。
 *
 * 为什么不用 HTTP 调 /api/pirs-panel/*：那些路由是 auth:'required'，由浏览器
 * 会话 cookie 鉴权，Host 插件进程没有这个 cookie；面板后端本身也是走这条桥。
 *
 * 端点来源：$DSHM_HOME/host-ready.json → { baseUrl, token }
 *   baseUrl 必须是 loopback（127/8 或 ::1）+ http + 无 userinfo，否则不发 token。
 *
 * 只允许调用一个脚本：panel_market.py（AGENTS §8 的面板行情唯一聚合入口），
 * 命令限定在它自己的白名单内；不拼 shell、不放任意路径、不写库。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const ARGV_SEP = '\u001f'
const TIMEOUT_SEC = 45
const MAX_STDOUT_BYTES = 256 * 1024

/** 唯一允许的脚本（只读行情聚合入口）。 */
export const MARKET_CLI = '/storage/Users/currentUser/DSHM/股市和基金/PIRS_Lite/scripts/panel_market.py'

/** panel_market.py 自己登记的命令；不在此集合里的一律拒绝。 */
export const ALLOWED_COMMANDS = new Set(['indices', 'quotes', 'minute', 'fundnav', 'kline', 'sectors'])

/** baseUrl 严格限制 loopback：仅 HTTP + 明确 IPv4(127/8)/IPv6(::1) 回环地址。 */
export function validateLoopback(baseUrl) {
  let u
  try {
    u = new URL(baseUrl)
  } catch {
    throw new Error('bridge baseUrl invalid')
  }
  if (u.protocol !== 'http:') throw new Error('bridge baseUrl not http')
  if (u.username !== '' || u.password !== '') throw new Error('bridge baseUrl has userinfo')
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const v4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  const v6 = host === '::1'
  if (!v4 && !v6) throw new Error('bridge baseUrl not loopback')
}

export async function bridgeEndpoint() {
  const home = process.env.DSHM_HOME
  if (!home) throw new Error('DSHM_HOME unset')
  const info = JSON.parse(await readFile(join(home, 'host-ready.json'), 'utf8'))
  if (typeof info.baseUrl !== 'string' || typeof info.token !== 'string' || !info.baseUrl || !info.token) {
    throw new Error('bridge missing baseUrl/token')
  }
  validateLoopback(info.baseUrl)
  return info
}

/**
 * 执行 argv（脚本绝对路径 + 命令 + 参数）。返回解析后的 stdout JSON。
 * 无 shell、无用户输入拼接；单次超时 45s，stdout 上限 256KB。
 */
export async function runBridge(argv, { fetchImpl = fetch } = {}) {
  if (!Array.isArray(argv) || argv.length < 2) throw new Error('bridge argv invalid')
  if (argv[0] !== MARKET_CLI) throw new Error('bridge script not allowed')
  if (argv.some((a) => typeof a !== 'string' || a.includes(ARGV_SEP))) throw new Error('bridge arg invalid')

  const { baseUrl, token } = await bridgeEndpoint()
  const url = `${baseUrl}/dshm-python/exec?token=${encodeURIComponent(token)}`
    + `&timeout=${TIMEOUT_SEC}&argv=${encodeURIComponent(argv.join(ARGV_SEP))}`

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), (TIMEOUT_SEC + 6) * 1000)
  try {
    const resp = await fetchImpl(url, { signal: ac.signal })
    const raw = await resp.json()
    if (raw.ok !== true) throw new Error('bridge refused')
    const rc = raw.rc === undefined || raw.rc === null || raw.rc === 'None' ? 0 : Number(raw.rc)
    if (!Number.isFinite(rc) || rc !== 0) throw new Error('script non-zero exit')
    const stdout = typeof raw.stdout === 'string' ? raw.stdout : ''
    if (stdout.length > MAX_STDOUT_BYTES) throw new Error('stdout too large')
    if (stdout.trim() === '') throw new Error('script empty stdout')
    return JSON.parse(stdout)
  } finally {
    clearTimeout(timer)
  }
}

/** 调 panel_market.py 的一个命令；命令白名单在此收口。 */
export async function panelMarket(command, args = [], opts) {
  if (!ALLOWED_COMMANDS.has(command)) throw new Error('command not allowed: ' + command)
  return runBridge([MARKET_CLI, command, ...args.map(String)], opts)
}
