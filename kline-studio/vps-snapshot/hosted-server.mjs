import { createServer } from 'node:http'
import { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'

const site = realpathSync(process.env.KLINE_SITE_DIR ?? 'dist')
const state = resolve(process.env.KLINE_STATE_FILE ?? 'state/workspace.json')
const token = readFileSync(process.env.KLINE_INGEST_TOKEN_FILE, 'utf8').trim()
if (token.length < 32) throw new Error('Invalid ingress token')
mkdirSync(dirname(state), { recursive: true, mode: 0o700 })

const intervals = new Set(['1m', '5m', '15m', '30m', '1h', '2h', '4h', '1d', '1w'])
const markets = new Map(['USTEC', 'XAUUSD', 'XAGUSD'].map(symbol => [
  symbol, { symbol, candles: new Map(), status: { connected: false }, lastContact: 0 },
]))
const maxWorkspaceBytes = 12 * 1024 * 1024
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
}
const common = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' }

function json(res, code, value) {
  res.writeHead(code, { ...common, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status })
}

async function body(req, limit) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw httpError(415, 'Expected JSON')
  if (Number(req.headers['content-length']) > limit) throw httpError(413, 'Request is too large')
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > limit) throw httpError(413, 'Request is too large')
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw httpError(400, 'Invalid JSON') }
}

function workspaceDoc() {
  if (!existsSync(state)) return { revision: 0, workspace: null }
  return JSON.parse(readFileSync(state, 'utf8'))
}

function plainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function validWorkspace(ws) {
  return plainObject(ws) && ws.app === 'kline-studio' && ws.version === 1 && typeof ws.exportedAt === 'string'
    && plainObject(ws.entries) && Object.keys(ws.entries).length <= 6000
    && Object.entries(ws.entries).every(([key, value]) => key.startsWith('kline-studio-') && typeof value === 'string')
}

function saveWorkspace(revision, workspace) {
  const now = workspaceDoc()
  if (now.revision !== revision) return { code: 409, value: now }
  const next = { revision: revision + 1, workspace }
  const temp = state + '.tmp'
  writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flush: true })
  renameSync(temp, state)
  return { code: 200, value: next }
}

function authorized(req) {
  const received = Buffer.from(req.headers.authorization ?? '')
  const expected = Buffer.from('Bearer ' + token)
  return received.length === expected.length && timingSafeEqual(received, expected)
}

function validBar(bar) {
  return plainObject(bar) && Number.isSafeInteger(bar.time) && bar.time > 0 && bar.time <= Date.now() / 1000 + 60
    && [bar.open, bar.high, bar.low, bar.close, bar.volume].every(Number.isFinite)
    && bar.low > 0 && bar.volume >= 0 && bar.low <= Math.min(bar.open, bar.close) && bar.high >= Math.max(bar.open, bar.close)
}

function marketForSymbol(symbol = 'USTEC') {
  const market = markets.get(symbol)
  if (!market) throw httpError(400, 'Invalid market symbol')
  return market
}

function updateMarket(payload) {
  if (!plainObject(payload)) throw httpError(400, 'Invalid market payload')
  const { symbol, status, interval, candles: incoming } = payload
  const market = marketForSymbol(symbol)
  if (incoming !== undefined && (!intervals.has(interval) || !Array.isArray(incoming)
    || incoming.length > 2000 || incoming.some(bar => !validBar(bar)))) throw httpError(400, 'Invalid candles')
  if (status !== undefined) {
    if (!plainObject(status) || typeof status.connected !== 'boolean') throw httpError(400, 'Invalid market status')
    if (status.connected) {
      const { bid, ask, timeMs } = status.tick ?? {}
      if (!Number.isFinite(bid) || bid <= 0 || !Number.isFinite(ask) || ask < bid || !Number.isSafeInteger(timeMs)
        || timeMs <= 0 || timeMs > Date.now() + 30_000) throw httpError(400, 'Invalid tick')
      if (!market.status.tick || timeMs >= market.status.tick.timeMs) {
        market.status = { connected: true, tick: { bid, ask, timeMs },
          dayOpen: Number.isFinite(status.dayOpen) && status.dayOpen > 0 ? status.dayOpen : undefined }
      }
    } else {
      market.status = { ...market.status, connected: false }
    }
    market.lastContact = Date.now()
  }
  if (incoming?.length) {
    const byTime = new Map((market.candles.get(interval) ?? []).map(bar => [bar.time, bar]))
    for (const bar of incoming) byTime.set(bar.time, bar)
    market.candles.set(interval, [...byTime.values()].sort((first, second) => first.time - second.time).slice(-1600))
  }
}

function sendFile(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html'
  const name = resolve(site, '.' + pathname)
  const rel = relative(site, name)
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || !existsSync(name)) {
    json(res, 404, { error: 'Not found' })
    return
  }
  const real = realpathSync(name)
  if (relative(site, real).startsWith('..') || !statSync(real).isFile()) {
    json(res, 404, { error: 'Not found' })
    return
  }
  const gzip = /(?:^|,|\s)gzip(?:\s*[,;]|$)/i.test(req.headers['accept-encoding'] ?? '') && existsSync(real + '.gz')
  const file = gzip ? real + '.gz' : real
  res.writeHead(200, {
    ...common,
    'Content-Type': types[extname(real)] ?? 'application/octet-stream',
    'Content-Length': statSync(file).size,
    'Cache-Control': pathname.startsWith('/assets/') ? 'private, max-age=31536000, immutable' : 'private, no-cache',
    'Vary': 'Accept-Encoding',
    ...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
  })
  if (req.method === 'HEAD') res.end()
  else createReadStream(file).on('error', () => res.destroy()).pipe(res)
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1')
    const pathname = decodeURIComponent(url.pathname)
    if (req.headers['sec-fetch-site'] === 'cross-site' && pathname.startsWith('/api/')) throw httpError(403, 'Cross-site API request')
    if (pathname === '/api/hosted-info' && req.method === 'GET') {
      json(res, 200, { hosted: true })
    } else if (pathname === '/api/hosted-workspace' && req.method === 'GET') {
      const document = workspaceDoc()
      const etag = '"' + document.revision + '"'
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ...common, ETag: etag, 'Cache-Control': 'no-cache' }).end()
      } else {
        res.setHeader('ETag', etag)
        json(res, 200, document)
      }
    } else if (pathname === '/api/hosted-workspace' && req.method === 'PUT') {
      if (req.headers['x-kline-studio-hosted'] !== '1') throw httpError(403, 'Missing workspace request header')
      const update = await body(req, maxWorkspaceBytes)
      if (!Number.isSafeInteger(update?.revision) || update.revision < 0 || !validWorkspace(update.workspace)) {
        throw httpError(400, 'Invalid workspace')
      }
      const result = saveWorkspace(update.revision, update.workspace)
      json(res, result.code, result.value)
    } else if (pathname === '/api/mt5-ustec/status' && req.method === 'GET') {
      const market = marketForSymbol(url.searchParams.get('symbol') ?? undefined)
      json(res, 200, { ...market.status, symbol: market.symbol,
        connected: market.status.connected && Date.now() - market.lastContact < 20_000 })
    } else if (pathname === '/api/mt5-ustec/candles' && req.method === 'GET') {
      const market = marketForSymbol(url.searchParams.get('symbol') ?? undefined)
      const interval = url.searchParams.get('interval') ?? '5m'
      if (!intervals.has(interval)) throw httpError(400, 'Invalid interval')
      json(res, 200, { symbol: market.symbol, candles: market.candles.get(interval) ?? [] })
    } else if (pathname === '/api/mt5-ustec/ingest' && req.method === 'POST') {
      if (!authorized(req)) throw httpError(401, 'Unauthorized')
      updateMarket(await body(req, 512 * 1024))
      json(res, 200, { ok: true })
    } else if (pathname.startsWith('/api/') || pathname.startsWith('/__') || !['GET', 'HEAD'].includes(req.method)) {
      json(res, 404, { error: 'Not found' })
    } else {
      sendFile(req, res, pathname)
    }
  } catch (error) {
    if (res.headersSent) return res.destroy()
    if (!error.status) console.error('Kline Studio request failed:', error.code ?? error.name)
    json(res, error.status ?? 500, { error: error.status ? error.message : 'Server error' })
  }
})
server.requestTimeout = 20_000
server.headersTimeout = 10_000
server.listen(Number(process.env.KLINE_HOSTED_PORT ?? 4174), '127.0.0.1', () => {
  console.log('Kline Studio hosted service ready')
})
