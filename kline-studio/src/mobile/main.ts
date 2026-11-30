// Phone app: one random NQ trading day, revealed one candle per tap, with the desktop indicators
// (EMA, Smart Money Concepts incl. refilled gaps and session-open / US-open dashed lines, three pushes, AB=CD, MM, trendlines).
import { CandlestickSeries, LineSeries, LineStyle, createChart, createSeriesMarkers, type CandlestickData, type IPriceLine, type ISeriesApi, type LineData, type SeriesMarker, type SeriesType, type Time, type UTCTimestamp } from 'lightweight-charts'
import { attachAbcdOverlay } from '../lib/abcdOverlay'
import { attachTimeframeTrendlinesOverlay, TRENDLINE_TIMEFRAMES, type TrendlineTimeframe } from '../lib/trendlines'
import { futureTradingBarTimes } from '../lib/futureTradingTimeline'
import { setAllAbcdTimeframes, toggleAbcdTimeframe, visibleAbcdKinds, visibleAbcdTimeframes, type AbcdSettings } from '../lib/abcdSettings'
import { attachMmOverlay } from '../lib/mmOverlay'
import { setAllMmTimeframes, toggleMmTimeframe, visibleMmKinds, visibleMmTimeframes, type MmSettings } from '../lib/mmSettings'
import { formatBeijingChartTime, formatBeijingTickMark } from '../lib/chartTime'
import { DEFAULT_INDICATORS, ema as emaLine } from '../lib/indicators'
import type { Candle } from '../lib/market'
import { computeSmartMoney } from '../lib/smartMoney'
import { attachSmartMoneyOverlay } from '../lib/smartMoneyOverlay'
import { attachEconEventsOverlay, beijingTime, econEventsBetween } from './econEvents'
import { attachThreePushOverlay } from '../lib/threePushOverlay'
import type { ThreePushMinuteSource } from '../lib/threePushProjection'
import { setAllThreePushTimeframes, toggleThreePushTimeframe, visibleThreePushTimeframes, type ThreePushSettings } from '../lib/threePushSettings'

type Row = [time: number, open: number, high: number, low: number, close: number]
interface Segment { id: number; start: number; end: number; n: number; day: boolean; label: string }
interface DayIndex { symbol: string; segments: Segment[] }
/** view: the visible range as distances from the newest bar, so the chart reopens scrolled and zoomed as it was left. */
interface SavedState { segment: number; cursor: number; seconds: number; used: number[]; view?: { from: number; to: number } }
/** Every day looked at, with how far it got: kept on the phone so a day can be picked up again. */
interface ViewedDay { id: number; label: string; cursor: number; end: number; seconds: number; lastSeen: number }

const STORAGE_KEY = 'kline-mobile-practice-v1'
const HISTORY_KEY = 'kline-mobile-history-v1'
const FAVORITES_KEY = 'kline-mobile-favorites-v1'
/** Practice trades, per day: open long / short at the current close, close at a later one (1 NQ contract). */
const TRADES_KEY = 'kline-mobile-trades-v1'
const POINT_VALUE = 20
interface Trade { side: 'long' | 'short'; entryTime: number; entryPrice: number; exitTime?: number; exitPrice?: number; tp?: number; sl?: number; reason?: 'tp' | 'sl' }
interface DayRecord { id: number; label: string; trades: Trade[] }
const CONTEXT_SESSIONS = 3
const DATA_BASE = new URLSearchParams(location.search).get('data') ?? './days/'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const messageEl = $<HTMLDivElement>('message')
const badgeEl = $<HTMLDivElement>('badge')
const nextEl = $<HTMLButtonElement>('next')
const dayEndEl = $<HTMLDivElement>('day-end')
const intervalButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('#intervals button'))

const chartEl = $<HTMLDivElement>('chart')
const chart = createChart(chartEl, {
  autoSize: true,
  // Eye-care green (豆沙绿) background for long sessions.
  layout: { background: { color: '#98c19e' }, textColor: '#30384a', fontSize: 11, attributionLogo: false },
  grid: { vertLines: { color: '#89b48f' }, horzLines: { color: '#89b48f' } },
  rightPriceScale: { borderColor: '#7aa681' },
  timeScale: { borderColor: '#7aa681', timeVisible: true, secondsVisible: false, rightOffset: 30, barSpacing: 7, minBarSpacing: 1.5, tickMarkFormatter: formatBeijingTickMark },
  localization: { locale: 'zh-CN', timeFormatter: formatBeijingChartTime },
  crosshair: { mode: 0 },
})
const candles = chart.addSeries(CandlestickSeries, {
  upColor: '#ffffff', downColor: '#111111', borderUpColor: '#111111', borderDownColor: '#111111', wickUpColor: '#111111', wickDownColor: '#111111',
  priceFormat: { type: 'price', precision: 2, minMove: 0.25 },
  // Current price: grey dashed line.
  priceLineColor: '#9aa0a6', priceLineStyle: LineStyle.Dashed, priceLineWidth: 1,
})
const ema = chart.addSeries(LineSeries, { color: '#2962ff', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false })

// Same indicators and defaults as the desktop chart.
const overlaySeries = candles as unknown as ISeriesApi<SeriesType>
const smc = attachSmartMoneyOverlay(chartEl, chart, candles, true)
// Show the refilled gap bands, like the desktop with 已回补缺口 on.
smc.setShowFilledGaps(true)
// CPI / 非农 / PPI / 利率决议: orange dashed lines, already drawn before the release (the calendar is known ahead).
const econ = attachEconEventsOverlay(chart, overlaySeries)
// Three pushes, AB=CD, MM and trendlines can be switched per timeframe / mode from the side panel (saved on the phone).
interface IndicatorChoice extends ThreePushSettings, AbcdSettings, MmSettings { trendTfs: TrendlineTimeframe[] }
const ALL_TREND_TFS = TRENDLINE_TIMEFRAMES.map((tf) => tf.label) as TrendlineTimeframe[]
const INDICATOR_KEY = 'kline-mobile-indicators-v1'
// The 30m chips, the AB=CD kind chips (两腿 / 急速转通道) and the MM kind chips (突破点 / 连续大K) are gone from the panel:
// they stay switched on (30m follows its indicator's master switch), whatever an older save says.
function forceHiddenOn(c: IndicatorChoice): IndicatorChoice {
  return {
    ...c,
    abcdTimeframes: { ...c.abcdTimeframes, '30m': c.abcd !== false },
    mmTimeframes: { ...c.mmTimeframes, '30m': c.mm !== false },
    abcdKinds: { leg: true, spike: true },
    mmKinds: { swing: true, spike: true },
  }
}
function loadIndicators(): IndicatorChoice {
  const base: IndicatorChoice = { ...DEFAULT_INDICATORS, trendTfs: [...ALL_TREND_TFS] }
  try {
    const saved = JSON.parse(localStorage.getItem(INDICATOR_KEY) ?? 'null') as (Partial<IndicatorChoice> & { trend?: boolean }) | null
    if (!saved) return base
    // Older saves only had trendlines on / off.
    const trendTfs = Array.isArray(saved.trendTfs) ? saved.trendTfs.filter((tf) => ALL_TREND_TFS.includes(tf)) : saved.trend === false ? [] : [...ALL_TREND_TFS]
    return forceHiddenOn({ ...base, ...saved, trendTfs })
  } catch { return base }
}
let choice = loadIndicators()
let threePush = attachThreePushOverlay(chart, overlaySeries, { timeframes: visibleThreePushTimeframes(choice), mergeOverlaps: DEFAULT_INDICATORS.threePushMergeOverlaps, tapToSelect: true })
const attachAbcd = () => attachAbcdOverlay(chart, overlaySeries, { levels: visibleAbcdTimeframes(choice), kinds: visibleAbcdKinds(choice), tapToSelect: true })
const attachMm = () => attachMmOverlay(chart, overlaySeries, { levels: visibleMmTimeframes(choice), kinds: visibleMmKinds(choice), tapToSelect: true })
let abcd = attachAbcd()
let mm = attachMm()
// Trendlines on 5m / 15m / 1h, each from its own candles: only the lines price is close to (2 above, 2 below per timeframe).
const attachTrend = () => choice.trendTfs.length ? attachTimeframeTrendlinesOverlay(chart, overlaySeries, choice.trendTfs) : null
let trendlines = attachTrend()

let dayIndex: DayIndex | null = null
let day: Segment | null = null
/** Context sessions followed by the practice day, 1-minute candles. */
let minutes: Candle[] = []
let cursor = 0
let seconds = 300
let used: number[] = []
let busy = false
/** Close of the newest revealed candle: the price trades are opened and closed at. */
let lastPrice: number | null = null
/**
 * Replay: the chart went back to an earlier candle (`cursor` is where the day really was). While replaying nothing is
 * saved to the day's progress or its trades: trades live in `replayTrades` and are dropped when the replay ends.
 */
let replay: { cursor: number } | null = null
let replayTrades: Trade[] = []
/** Waiting for a tap on the chart to pick the candle the replay starts from. */
let picking = false
/** The replay was opened from a saved candle of another day: leaving it goes back to the day (and place) the phone was on. */
let replayHome = false

const showMessage = (text: string | null) => {
  messageEl.hidden = text === null
  if (text !== null) messageEl.textContent = text
}

function loadState(): SavedState | null {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as SavedState | null
    if (!value || !Number.isFinite(value.segment) || !Number.isFinite(value.cursor)) return null
    const view = value.view && Number.isFinite(value.view.from) && Number.isFinite(value.view.to) && value.view.from > value.view.to ? value.view : undefined
    return { segment: value.segment, cursor: value.cursor, seconds: [60, 300, 900, 3600].includes(value.seconds) ? value.seconds : 300, used: Array.isArray(value.used) ? value.used.filter(Number.isFinite) : [], view }
  } catch { return null }
}
function loadHistory(): Record<string, ViewedDay> {
  try { return (JSON.parse(localStorage.getItem(HISTORY_KEY) ?? 'null') as Record<string, ViewedDay> | null) ?? {} } catch { return {} }
}
/** Favourite days (swipe left on the button and hold). */
function loadFavorites(): number[] {
  try { const value = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? '[]'); return Array.isArray(value) ? value.filter(Number.isFinite) : [] } catch { return [] }
}
function toggleFavorite() {
  if (!day) return false
  const favorites = loadFavorites()
  const on = !favorites.includes(day.id)
  const next = on ? [...favorites, day.id] : favorites.filter((id) => id !== day!.id)
  try { localStorage.setItem(FAVORITES_KEY, JSON.stringify(next)) } catch { /* storage may be unavailable */ }
  return on
}
function loadRecords(): Record<string, DayRecord> {
  try { return (JSON.parse(localStorage.getItem(TRADES_KEY) ?? 'null') as Record<string, DayRecord> | null) ?? {} } catch { return {} }
}
function dayTrades(): Trade[] { if (replay) return replayTrades; return day ? loadRecords()[day.id]?.trades ?? [] : [] }
function saveDayTrades(trades: Trade[]) {
  if (replay) { replayTrades = trades; return }
  if (!day) return
  const records = loadRecords()
  records[day.id] = { id: day.id, label: day.label, trades }
  try { localStorage.setItem(TRADES_KEY, JSON.stringify(records)) } catch { /* storage may be unavailable */ }
}
/** Points won (+) or lost (-) on a trade; an open one is valued at `price`. */
const tradePoints = (trade: Trade, price: number) => (trade.side === 'long' ? 1 : -1) * ((trade.exitPrice ?? price) - trade.entryPrice)
const signed = (value: number, digits = 2) => `${value > 0 ? '+' : ''}${value.toFixed(digits)}`
const money = (points: number) => `${points > 0 ? '+' : points < 0 ? '-' : ''}$${Math.abs(points * POINT_VALUE).toLocaleString('en-US', { maximumFractionDigits: 0 })}`
const tone = (value: number) => value > 0 ? 'pos' : value < 0 ? 'neg' : ''
const eligibleDays = () => dayIndex ? dayIndex.segments.filter((item) => item.day && item.id >= CONTEXT_SESSIONS) : []
/** Charts looked at so far (every day ever opened) and charts there are in total. */
function seenCount() {
  // Only days played to the end count; a day that was skipped part-way is not "seen".
  const finished = Object.values(loadHistory()).filter((item) => item.cursor >= item.end)
  // Days finished since midnight today (by the phone's clock).
  const midnight = new Date().setHours(0, 0, 0, 0)
  const today = finished.filter((item) => item.lastSeen >= midnight).length
  return { seen: new Set(finished.map((item) => item.id)).size, total: eligibleDays().length, today }
}
let shownBars = 0
function currentView() {
  const range = chart.timeScale().getVisibleLogicalRange()
  return range ? { from: shownBars - range.from, to: shownBars - range.to } : undefined
}
function saveState() {
  if (!day || replay) return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ segment: day.id, cursor, seconds, used, view: currentView() } satisfies SavedState))
    const history = loadHistory()
    history[day.id] = { id: day.id, label: day.label, cursor, end: day.end, seconds, lastSeen: Date.now() }
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history))
  } catch { /* storage may be unavailable */ }
}

async function fetchJson<T>(name: string): Promise<T> {
  const response = await fetch(`${DATA_BASE}${name}`)
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`)
  return await response.json() as T
}

/** Aggregated candles for everything revealed so far (context + the day up to the cursor). */
function revealed(): Candle[] {
  const bars: Candle[] = []
  let current: Candle | null = null
  for (const minute of minutes) {
    if (minute.time >= cursor) break
    const start = Math.floor(minute.time / seconds) * seconds
    if (!current || current.time !== start) {
      current = { ...minute, time: start }
      bars.push(current)
    } else {
      if (minute.high > current.high) current.high = minute.high
      if (minute.low < current.low) current.low = minute.low
      current.close = minute.close
    }
  }
  return bars
}

const toBar = (bar: Candle): CandlestickData<UTCTimestamp> => ({ time: bar.time as UTCTimestamp, open: bar.open, high: bar.high, low: bar.low, close: bar.close })
const toPoint = (point: { time: number, value: number }): LineData<UTCTimestamp> => ({ time: point.time as UTCTimestamp, value: point.value })

/**
 * Bar times still to come: the rest of the loaded day, then the next session from the day index (times only,
 * its prices are never loaded), so the next day's grey open line is waiting past the end of this day too.
 */
function futureTimes(after: number): number[] {
  const LIMIT = 432
  const times = futureTradingBarTimes(minutes, after, seconds, LIMIT)
  const next = day && dayIndex ? dayIndex.segments.find((item) => item.id === day!.id + 1) : undefined
  if (next) {
    for (let time = Math.floor(next.start / seconds) * seconds; time < next.end && times.length < LIMIT; time += seconds) {
      if (time > after && time > (times.at(-1) ?? -Infinity)) times.push(time)
    }
  }
  return times
}

/** Like the desktop: 1m patterns are projected onto the 5m chart from the minute tape, never past the cursor. */
function updateOverlays(bars: Candle[]) {
  const source: ThreePushMinuteSource | undefined = seconds === 300 ? { candles: minutes, endTime: cursor } : undefined
  // Times (never prices) of the bars still to come, so the session-open and US-open lines ahead are already drawn.
  const last = bars.at(-1)
  const ahead = last ? futureTimes(last.time) : []
  smc.setFutureTimes(ahead)
  econ.setTimes([...bars.map((bar) => bar.time), ...ahead])
  smc.setData(bars)
  threePush.setData(bars, source)
  abcd.setData(bars, source)
  mm.setData(bars, source)
  trendlines?.setData(bars, { candles: minutes, endTime: cursor })
}

/** Day candles at the current interval: how many are revealed and how many there are in total. */
function progress() {
  if (!day) return { done: 0, total: 0 }
  const buckets = new Set<number>()
  let done = 0
  for (const { time } of minutes) {
    if (time < day.start) continue
    const start = Math.floor(time / seconds) * seconds
    if (!buckets.has(start)) { buckets.add(start); if (time < cursor) done += 1 }
  }
  return { done, total: buckets.size }
}

/** Releases still to come today (the practice day), so they are known before they happen. */
function upcomingNews() {
  if (!day) return ''
  const next = econEventsBetween(Math.max(cursor, day.start), day.end)
  return next.length ? ` · <b style="color:#ff9f1a">${next.map((event) => `${beijingTime(event.time)} ${event.name}`).join('，')}</b>` : ''
}
function refreshPanel() {
  if (!day) return
  const { done, total } = progress()
  const finished = cursor >= day.end
  const { seen, total: days, today } = seenCount()
  const favorite = loadFavorites().includes(day.id)
  badgeEl.innerHTML = `<b>NQ1!</b> · ${day.label}${favorite ? ' ★' : ''} · ${done}/${total} · 已看 ${seen}/${days} · 今日已看 ${today}`
    + upcomingNews()
    + (replay ? ` · <b style="color:#ffd24a">回放中${replayHome ? '（退出回到原来那天）' : ''}</b>` : picking ? ' · <b style="color:#ffd24a">点图上一根K线开始回放</b>' : '')
  refreshTools()
  nextEl.classList.toggle('done', finished)
  dayEndEl.hidden = !finished
  if (finished) renderDayResult(favorite)
  refreshTrade()
  if (!swiping) nextEl.innerHTML = finished ? '本日结束' : `下一根<small>${done}/${total}</small>`
  for (const button of intervalButtons) button.classList.toggle('on', Number(button.dataset.seconds) === seconds)
}

/** Redraw everything and put the newest candle near the right edge. */
function redraw(view?: { from: number; to: number }) {
  const bars = revealed()
  shownBars = bars.length
  candles.setData(bars.map(toBar))
  lastPrice = bars.at(-1)?.close ?? null
  ema.setData(emaLine(bars, DEFAULT_INDICATORS.emaPeriod).map(toPoint))
  updateOverlays(bars)
  // A dragged price axis switches auto-scale off; turn it back on so the candles are always in view.
  chart.priceScale('right').applyOptions({ autoScale: true })
  const visible = Math.max(40, Math.floor(chart.timeScale().width() / 7))
  chart.timeScale().setVisibleLogicalRange(view ? { from: bars.length - view.from, to: bars.length - view.to } : { from: bars.length - visible + 30, to: bars.length + 30 })
  refreshPanel()
}

function step() {
  if (!day || busy) return
  if (cursor >= day.end) return
  // Advance to the end of the candle the cursor is in; skip empty stretches so every tap shows something new.
  const from = cursor
  let next = cursor
  do {
    next = Math.min(day.end, (Math.floor(next / seconds) + 1) * seconds)
  } while (next < day.end && !minutes.some(({ time }) => time >= from && time < next))
  cursor = next
  checkExits(from, next)
  const bars = revealed()
  shownBars = bars.length
  const last = bars.at(-1)
  const lastLine = emaLine(bars, DEFAULT_INDICATORS.emaPeriod).at(-1)
  if (last) candles.update(toBar(last))
  if (lastLine) ema.update(toPoint(lastLine))
  lastPrice = last?.close ?? null
  updateOverlays(bars)
  // The day is over: a position still open is closed at the last price.
  if (cursor >= day.end) closePosition()
  saveState()
  refreshPanel()
}

/** quiet: only look at the day (a saved candle's replay, or coming back from one): nothing is saved and no position is closed. */
async function startDay(saved: SavedState | null, targetId?: number, quiet = false) {
  if (!dayIndex || busy) return
  // A replay ends when another day is opened (the day keeps its real progress).
  picking = false
  replayHome = false
  if (replay) leaveReplay(false)
  // Leaving a day with a position open closes it where it stands.
  if (!quiet) closePosition()
  busy = true
  showMessage('正在载入交易日…')
  try {
    const eligible = eligibleDays()
    let target = saved ? eligible.find((item) => item.id === saved.segment) ?? null
      : targetId !== undefined ? eligible.find((item) => item.id === targetId) ?? null : null
    if (!target) {
      const fresh = eligible.filter((item) => !used.includes(item.id))
      const pool = fresh.length > 0 ? fresh : eligible
      if (fresh.length === 0) used = []
      target = pool[Math.floor(Math.random() * pool.length)] ?? null
    }
    if (!target) throw new Error('没有可用的交易日数据')
    const firstId = target.id - CONTEXT_SESSIONS
    const ids = Array.from({ length: CONTEXT_SESSIONS + 1 }, (_, offset) => firstId + offset)
    const parts = await Promise.all(ids.map((id) => fetchJson<Row[]>(`${id}.json`)))
    minutes = parts.flat().map(([time, open, high, low, close]) => ({ time, open, high, low, close, volume: 0 }))
    day = target
    // Resume where this day was left: the last session's state, else the day's entry in the viewing history.
    const resume = saved && saved.segment === target.id ? saved.cursor : loadHistory()[target.id]?.cursor
    cursor = resume !== undefined ? Math.min(Math.max(resume, target.start), target.end) : target.start
    if (!used.includes(target.id)) used.push(target.id)
    redraw(saved && saved.segment === target.id ? saved.view : undefined)
    if (!quiet) saveState()
    showMessage(null)
  } catch (error) {
    showMessage(`载入失败\n${error instanceof Error ? error.message : String(error)}`)
  } finally {
    busy = false
  }
}

// --- controls ---------------------------------------------------------------------------------
const SHOWN_TFS = ['1m', '5m', '15m', '1h'] as const
function applyChoice(next: IndicatorChoice) {
  next = forceHiddenOn(next)
  // 30m has no chip: once every visible timeframe is off, the indicator is off for real.
  if (!SHOWN_TFS.some((tf) => visibleAbcdTimeframes(next).includes(tf))) next = setAllAbcdTimeframes(next, false)
  if (!SHOWN_TFS.some((tf) => visibleMmTimeframes(next).includes(tf))) next = setAllMmTimeframes(next, false)
  choice = next
  try { localStorage.setItem(INDICATOR_KEY, JSON.stringify(choice)) } catch { /* storage may be unavailable */ }
  threePush.destroy(); abcd.destroy(); mm.destroy(); trendlines?.destroy()
  threePush = attachThreePushOverlay(chart, overlaySeries, { timeframes: visibleThreePushTimeframes(choice), mergeOverlaps: DEFAULT_INDICATORS.threePushMergeOverlaps, tapToSelect: true })
  abcd = attachAbcd()
  mm = attachMm()
  trendlines = attachTrend()
  if (day) updateOverlays(revealed())
  renderToggles()
}
const TF_COLORS: Record<string, string> = { '1m': '#4d8bff', '5m': '#f08c00', '15m': '#c060e0' }
const ABCD_COLOR = '#ff5a5a', MM_COLOR = '#22b8cf', TREND_COLOR = '#4d8bff'
const togglesEl = $<HTMLDivElement>('toggles')
function chip(label: string, color: string, on: boolean, master: boolean, onTap: () => void) {
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = label
  button.className = `${master ? 'master' : ''}${on ? ' on' : ''}`
  button.style.setProperty('--c', color)
  button.addEventListener('click', onTap)
  return button
}
function renderToggles() {
  togglesEl.replaceChildren()
  const pushes = visibleThreePushTimeframes(choice), levels = visibleAbcdTimeframes(choice), mmLevels = visibleMmTimeframes(choice)
  const pushRow = document.createElement('div'); pushRow.className = 'toggle-row'
  pushRow.append(chip('三推', '#4d8bff', pushes.length > 0, true, () => applyChoice(setAllThreePushTimeframes(choice, pushes.length === 0))))
  for (const tf of ['1m', '5m', '15m'] as const) pushRow.append(chip(tf, TF_COLORS[tf], pushes.includes(tf), false, () => applyChoice(toggleThreePushTimeframe(choice, tf))))
  const shown = (list: readonly string[]) => SHOWN_TFS.filter((tf) => list.includes(tf))
  const abcdOn = shown(levels), mmOn = shown(mmLevels)
  const abcdRow = document.createElement('div'); abcdRow.className = 'toggle-row'
  abcdRow.append(chip('AB=CD', ABCD_COLOR, abcdOn.length > 0, true, () => applyChoice(setAllAbcdTimeframes(choice, abcdOn.length === 0))))
  for (const tf of SHOWN_TFS) abcdRow.append(chip(tf, ABCD_COLOR, levels.includes(tf), false, () => applyChoice(toggleAbcdTimeframe(choice, tf))))
  const mmRow = document.createElement('div'); mmRow.className = 'toggle-row'
  mmRow.append(chip('MM', MM_COLOR, mmOn.length > 0, true, () => applyChoice(setAllMmTimeframes(choice, mmOn.length === 0))))
  for (const tf of SHOWN_TFS) mmRow.append(chip(tf, MM_COLOR, mmLevels.includes(tf), false, () => applyChoice(toggleMmTimeframe(choice, tf))))
  const trendRow = document.createElement('div'); trendRow.className = 'toggle-row'
  const trendTfs = choice.trendTfs
  trendRow.append(chip('趋势线', TREND_COLOR, trendTfs.length > 0, true, () => applyChoice({ ...choice, trendTfs: trendTfs.length ? [] : [...ALL_TREND_TFS] })))
  for (const tf of ALL_TREND_TFS) {
    trendRow.append(chip(tf, TREND_COLOR, trendTfs.includes(tf), false, () => applyChoice({
      ...choice, trendTfs: trendTfs.includes(tf) ? trendTfs.filter((item) => item !== tf) : ALL_TREND_TFS.filter((item) => item === tf || trendTfs.includes(item)),
    })))
  }
  togglesEl.append(pushRow, abcdRow, mmRow, trendRow)
}
renderToggles()

// Tap = one candle; holding the button keeps stepping.
// Swipe right on the button and hold 3 s = another random day.
const SWIPE_PX = 40
const SWIPES = { right: { ms: 3000, css: 'swipe' } } as const
type SwipeDirection = keyof typeof SWIPES
let holdDelay = 0
let holdRepeat = 0
let swiping: SwipeDirection | null = null
let swipeTimer = 0
let swipeTick = 0
let startX = 0
let pressed = false
const stopHold = () => { window.clearTimeout(holdDelay); window.clearInterval(holdRepeat); nextEl.classList.remove('down') }
const stopSwipe = () => {
  window.clearTimeout(swipeTimer); window.clearInterval(swipeTick)
  if (!swiping) return
  nextEl.classList.remove(SWIPES[swiping].css)
  swiping = null
  refreshPanel()
}
const startSwipe = (direction: SwipeDirection) => {
  stopHold()
  swiping = direction
  nextEl.classList.add(SWIPES[direction].css)
  const until = Date.now() + SWIPES[direction].ms
  const title = '换一天'
  const show = () => { nextEl.innerHTML = `${title}<small>保持 ${(Math.max(0, until - Date.now()) / 1000).toFixed(1)} 秒</small>` }
  show()
  swipeTick = window.setInterval(show, 100)
  swipeTimer = window.setTimeout(() => {
    stopSwipe(); void startDay(null)
  }, SWIPES[direction].ms)
}
let lastPointerDown = 0
nextEl.addEventListener('pointerdown', (event) => {
  event.preventDefault()
  try { nextEl.setPointerCapture(event.pointerId) } catch { /* not every input supports capture */ }
  lastPointerDown = Date.now()
  startX = event.clientX
  pressed = true
  stopHold(); stopSwipe()
  nextEl.classList.add('down')
  if (!day || cursor >= day.end) return
  step()
  holdDelay = window.setTimeout(() => {
    holdRepeat = window.setInterval(() => { if (day && cursor >= day.end) stopHold(); else step() }, 110)
  }, 450)
})
nextEl.addEventListener('pointermove', (event) => {
  if (!pressed) return
  const dx = event.clientX - startX
  const direction: SwipeDirection | null = dx >= SWIPE_PX ? 'right' : null
  if (direction === swiping) return
  stopSwipe()
  if (direction) startSwipe(direction)
  else nextEl.classList.add('down')
})
for (const name of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) nextEl.addEventListener(name, () => { pressed = false; lastPointerDown = Date.now(); stopHold(); stopSwipe() })
// Fallback for input that produces a click without pointer events.
nextEl.addEventListener('click', () => { if (Date.now() - lastPointerDown > 1000) step() })
nextEl.addEventListener('contextmenu', (event) => event.preventDefault())

// --- practice trades --------------------------------------------------------------------------
const longEl = $<HTMLButtonElement>('long'), shortEl = $<HTMLButtonElement>('short'), flatEl = $<HTMLButtonElement>('flat')
const markers = createSeriesMarkers(candles, [])
let entryLine: IPriceLine | null = null
let tpLine: IPriceLine | null = null
let slLine: IPriceLine | null = null
const targetTitle = (trade: Trade, which: 'tp' | 'sl') => `${which === 'tp' ? '止盈' : '止损'} ${signed(tradePoints(trade, which === 'tp' ? trade.tp! : trade.sl!), 2)}`
const openTrade = () => dayTrades().find((trade) => trade.exitTime === undefined)
/** Start time of the candle (at the current interval) that was the newest one when `time` was the cursor. */
function barTimeBefore(time: number) {
  let lo = 0, hi = minutes.length - 1, found = -1
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (minutes[mid].time < time) { found = mid; lo = mid + 1 } else hi = mid - 1 }
  return found < 0 ? null : Math.floor(minutes[found].time / seconds) * seconds
}
function openPosition(side: Trade['side']) {
  if (!day || cursor <= day.start || cursor >= day.end || lastPrice === null || openTrade()) return
  const { tp, sl } = defaultTargets(side, lastPrice)
  saveDayTrades([...dayTrades(), { side, entryTime: cursor, entryPrice: lastPrice, tp, sl }])
  refreshPanel()
}
const roundTick = (price: number) => Math.round(price * 4) / 4
/**
 * Swing highs / lows of the last SWING_WINDOW revealed bars: a bar whose high (low) is not exceeded by the
 * SWING bars on either side. Older or smaller wiggles would make the levels too dense to step through.
 * Near the newest bar there are fewer than SWING bars to its right: the ones there are enough (at least one),
 * so a fresh pullback low (or high) counts as soon as the next bar holds above (below) it.
 */
const SWING_WINDOW = 150
function swingPoints(bars: Candle[]) {
  const SWING = 3
  const highs: { index: number; price: number }[] = [], lows: { index: number; price: number }[] = []
  for (let i = Math.max(SWING, bars.length - SWING_WINDOW); i < bars.length - 1; i += 1) {
    let isHigh = true, isLow = true
    for (let k = 1; k <= SWING; k += 1) {
      const left = bars[i - k], right = bars[i + k] as Candle | undefined
      if (left.high > bars[i].high || (right && right.high > bars[i].high)) isHigh = false
      if (left.low < bars[i].low || (right && right.low < bars[i].low)) isLow = false
    }
    if (isHigh) highs.push({ index: i, price: bars[i].high })
    if (isLow) lows.push({ index: i, price: bars[i].low })
  }
  return { highs, lows }
}
/**
 * Levels the target / stop can sit on: swing highs and lows, plus the open (unfilled) fair value gaps of the same
 * window — a gap counts at its far edge: its top among the highs, its bottom among the lows.
 */
function levelPoints(bars: Candle[]) {
  const { highs, lows } = swingPoints(bars)
  let gaps: { startIndex: number; remainingTop: number; remainingBottom: number }[] = []
  try { gaps = computeSmartMoney(bars).fairValueGaps } catch { /* swing points only */ }
  const from = bars.length - SWING_WINDOW
  for (const gap of gaps) {
    if (gap.startIndex < from) continue
    const index = gap.startIndex + 1 // the middle candle of the three
    highs.push({ index, price: gap.remainingTop })
    lows.push({ index, price: gap.remainingBottom })
  }
  const byIndex = (p: { index: number }, q: { index: number }) => p.index - q.index
  return { highs: highs.sort(byIndex), lows: lows.sort(byIndex) }
}
/** Average true range of the last 15 bars. */
function averageRange(bars: Candle[]) {
  const recent = bars.slice(-15)
  let sum = 0
  for (let i = 1; i < recent.length; i += 1) sum += Math.max(recent[i].high - recent[i].low, Math.abs(recent[i].high - recent[i - 1].close), Math.abs(recent[i].low - recent[i - 1].close))
  return recent.length > 1 ? sum / (recent.length - 1) : 5
}
/**
 * The steps the upper / lower line can sit on, ascending: swing highs and gap tops above `price` (upper), swing
 * lows and gap bottoms below it (lower). Levels closer than 0.3 ATR to the previous one are the same level.
 */
function ladder(bars: Candle[], which: 'up' | 'down', price: number) {
  const tick = 0.25
  const atr = averageRange(bars)
  const { highs, lows } = levelPoints(bars)
  return [...new Set((which === 'up' ? highs : lows).map((point) => point.price))]
    .filter((level) => which === 'up' ? level >= price + tick : level <= price - tick)
    .sort((p, q) => p - q)
    .filter((level, index, all) => index === 0 || level - all[index - 1] > atr * 0.3)
}
/** The stop sits at least this many points from the entry. */
const MIN_STOP_POINTS = 10
/**
 * Target and stop when a position opens, both on the steps of the ladder: the stop on the first step more than
 * MIN_STOP_POINTS from the entry, the target on the first step on the other side farther than the stop (reward
 * more than 1x the risk). Without such a step: stop at MIN_STOP_POINTS / 3 ATR, target at 1.5x the risk.
 */
function defaultTargets(side: Trade['side'], entry: number) {
  const bars = revealed()
  const atr = averageRange(bars)
  const long = side === 'long'
  // Steps outward from the entry: nearest first.
  const above = ladder(bars, 'up', entry), below = ladder(bars, 'down', entry).reverse()
  const stopSteps = long ? below : above, targetSteps = long ? above : below
  const stopStep = stopSteps.find((level) => Math.abs(level - entry) > MIN_STOP_POINTS)
  const risk = stopStep !== undefined ? Math.abs(stopStep - entry) : Math.max(MIN_STOP_POINTS + 0.25, 3 * atr)
  const targetStep = targetSteps.find((level) => Math.abs(level - entry) > risk)
  const reward = targetStep !== undefined ? Math.abs(targetStep - entry) : risk * 1.5
  const sign = long ? 1 : -1
  return { tp: roundTick(entry + sign * reward), sl: roundTick(entry - sign * risk) }
}
/** A stop or target reached while the cursor moved from `from` to `to`: the trade is closed at that level (stop first if one minute touches both). */
function checkExits(from: number, to: number) {
  const trades = dayTrades()
  const open = trades.find((trade) => trade.exitTime === undefined)
  if (!open || open.tp === undefined || open.sl === undefined) return
  const long = open.side === 'long'
  for (const minute of minutes) {
    if (minute.time < from) continue
    if (minute.time >= to) break
    if (minute.time < open.entryTime) continue
    const stop = long ? minute.low <= open.sl : minute.high >= open.sl
    const target = long ? minute.high >= open.tp : minute.low <= open.tp
    if (!stop && !target) continue
    open.exitTime = minute.time + 60
    open.exitPrice = stop ? open.sl : open.tp
    open.reason = stop ? 'sl' : 'tp'
    saveDayTrades(trades)
    return
  }
}
function closePosition() {
  if (!day || lastPrice === null) return
  const trades = dayTrades()
  const open = trades.find((trade) => trade.exitTime === undefined)
  if (!open) return
  // Closed before a single new candle: the trade never really happened — drop it (no record, no marks).
  if (open.entryTime >= cursor) saveDayTrades(trades.filter((trade) => trade !== open))
  else { open.exitTime = cursor; open.exitPrice = lastPrice; saveDayTrades(trades) }
  refreshPanel()
}
/** Buttons (开多 / 开空, or 平仓 with the running result), the entry price line and the entry / exit marks on the candles. */
function refreshTrade() {
  const trades = dayTrades()
  const open = trades.find((trade) => trade.exitTime === undefined)
  const finished = !day || cursor >= day.end
  longEl.hidden = shortEl.hidden = !!open
  flatEl.hidden = !open
  longEl.disabled = shortEl.disabled = finished || !day || cursor <= day.start
  if (open && lastPrice !== null) {
    const points = tradePoints(open, lastPrice)
    flatEl.textContent = `平仓 ${open.side === 'long' ? '多' : '空'} ${signed(points)}`
  }
  for (const line of [entryLine, tpLine, slLine]) if (line) candles.removePriceLine(line)
  entryLine = tpLine = slLine = null
  if (open) entryLine = candles.createPriceLine({ price: open.entryPrice, color: open.side === 'long' ? '#1f8f5f' : '#c0392b', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: open.side === 'long' ? '多' : '空' })
  if (open?.tp !== undefined && open.sl !== undefined) {
    tpLine = candles.createPriceLine({ price: open.tp, color: '#1f8f5f', lineWidth: 2, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: targetTitle(open, 'tp') })
    slLine = candles.createPriceLine({ price: open.sl, color: '#c0392b', lineWidth: 2, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: targetTitle(open, 'sl') })
  }
  refreshNudge(open)
  const marks: SeriesMarker<Time>[] = []
  for (const trade of trades) {
    const long = trade.side === 'long'
    const entry = barTimeBefore(trade.entryTime)
    if (entry !== null) marks.push({ time: entry as UTCTimestamp, position: long ? 'belowBar' : 'aboveBar', shape: long ? 'arrowUp' : 'arrowDown', color: long ? '#1f8f5f' : '#c0392b', text: long ? '多' : '空' })
    const exit = trade.exitTime !== undefined ? barTimeBefore(trade.exitTime) : null
    if (exit !== null && trade.exitPrice !== undefined) {
      const points = tradePoints(trade, trade.exitPrice)
      marks.push({ time: exit as UTCTimestamp, position: long ? 'aboveBar' : 'belowBar', shape: 'circle', color: points >= 0 ? '#1f8f5f' : '#c0392b', text: `${trade.reason === 'tp' ? '止盈' : trade.reason === 'sl' ? '止损' : '平'} ${signed(points)}` })
    }
  }
  marks.sort((p, q) => (p.time as number) - (q.time as number))
  markers.setMarkers(marks)
}
// Drag the dashed take-profit / stop-loss lines up or down (they keep to their own side of the price).
let dragging: 'tp' | 'sl' | null = null
let dragTrades: Trade[] = []
let dragOpen: Trade | undefined
const chartY = (event: PointerEvent) => event.clientY - chartEl.getBoundingClientRect().top
function grabbedLine(event: PointerEvent): 'tp' | 'sl' | null {
  const open = openTrade()
  if (!open || open.tp === undefined || open.sl === undefined || !tpLine || !slLine) return null
  const y = chartY(event)
  const yTp = candles.priceToCoordinate(open.tp), ySl = candles.priceToCoordinate(open.sl)
  const dTp = yTp === null ? Infinity : Math.abs(yTp - y), dSl = ySl === null ? Infinity : Math.abs(ySl - y)
  if (Math.min(dTp, dSl) > 22) return null
  return dTp <= dSl ? 'tp' : 'sl'
}
chartEl.addEventListener('pointerdown', (event) => {
  const hit = grabbedLine(event)
  if (!hit) return
  dragging = hit
  dragTrades = dayTrades(); dragOpen = dragTrades.find((trade) => trade.exitTime === undefined)
  event.stopPropagation(); event.preventDefault()
  chart.applyOptions({ handleScroll: false, handleScale: false })
}, true)
for (const name of ['mousedown', 'touchstart'] as const) chartEl.addEventListener(name, (event) => { if (dragging) event.stopPropagation() }, true)
window.addEventListener('pointermove', (event) => {
  if (!dragging) return
  const open = dragOpen, line = dragging === 'tp' ? tpLine : slLine
  if (!open || !line || lastPrice === null) return
  const price = candles.coordinateToPrice(chartY(event))
  if (price === null) return
  const long = open.side === 'long', tick = 0.25
  // The target stays on the profit side of the price, the stop on the loss side.
  const profitSide = (dragging === 'tp') === long
  const value = roundTick(profitSide ? Math.max(price, lastPrice + tick) : Math.min(price, lastPrice - tick))
  if (dragging === 'tp') open.tp = value; else open.sl = value
  line.applyOptions({ price: value, title: targetTitle(open, dragging) })
  showRatio(open)
  event.preventDefault()
}, { passive: false })
const endDrag = () => {
  if (!dragging) return
  dragging = null
  chart.applyOptions({ handleScroll: true, handleScale: true })
  if (dragOpen) saveDayTrades(dragTrades)
  dragOpen = undefined
}
window.addEventListener('pointerup', endDrag)
window.addEventListener('pointercancel', endDrag)
// --- four buttons under the chart's corner: move the upper / lower dashed line to the next swing high / low ----
// The top pair always moves the upper line (to the swing highs), the bottom pair the lower line (to the swing lows);
// their colour follows what that line is: long = target above (green) and stop below (red), short the other way.
const nudgeEl = $<HTMLDivElement>('nudge')
function refreshNudge(open: Trade | undefined) {
  const show = !!open && open.tp !== undefined && open.sl !== undefined && lastPrice !== null && !!day && cursor < day.end
  nudgeEl.hidden = !show
  if (!show) return
  const long = open!.side === 'long'
  nudgeEl.classList.toggle('long', long)
  nudgeEl.classList.toggle('short', !long)
  showRatio(open!)
  nudgeEl.style.right = `${chart.priceScale('right').width() + 8}px`
  nudgeEl.style.bottom = `${chart.timeScale().height() + 8}px`
}
const rrEl = $<HTMLDivElement>('rr')
/** Reward : risk of the open position's target and stop, shown left of the buttons. */
function showRatio(open: Trade) {
  if (open.tp === undefined || open.sl === undefined) return
  const risk = Math.abs(open.entryPrice - open.sl), reward = Math.abs(open.tp - open.entryPrice)
  rrEl.innerHTML = `<small>盈亏比</small>${risk > 0 ? String(Number((reward / risk).toFixed(2))) : '—'}`
}
function nudgeLine(which: 'up' | 'down', direction: 1 | -1) {
  const price = lastPrice
  if (price === null) return
  const trades = dayTrades()
  const open = trades.find((trade) => trade.exitTime === undefined)
  if (!open || open.tp === undefined || open.sl === undefined) return
  const long = open.side === 'long', tick = 0.25
  // Upper line: the target of a long, the stop of a short.
  const field: 'tp' | 'sl' = (which === 'up') === long ? 'tp' : 'sl'
  const current = open[field]!
  // The upper line steps between swing highs (and gap tops) above the price, the lower line between swing lows
  // (and gap bottoms) below it.
  const levels = ladder(revealed(), which, price)
  const next = direction > 0 ? levels.find((price) => price > current + tick / 2) : [...levels].reverse().find((price) => price < current - tick / 2)
  if (next === undefined) { showToast(direction > 0 ? '上方没有更高的高低点了' : '下方没有更低的高低点了'); return }
  open[field] = roundTick(next)
  saveDayTrades(trades)
  const line = field === 'tp' ? tpLine : slLine
  line?.applyOptions({ price: open[field]!, title: targetTitle(open, field) })
  showRatio(open)
}
for (const button of nudgeEl.querySelectorAll<HTMLButtonElement>('button')) {
  const which = button.dataset.line as 'up' | 'down', direction = Number(button.dataset.dir) as 1 | -1
  button.addEventListener('pointerdown', (event) => { event.preventDefault(); event.stopPropagation() })
  button.addEventListener('click', () => nudgeLine(which, direction))
}

longEl.addEventListener('click', () => openPosition('long'))
shortEl.addEventListener('click', () => openPosition('short'))
flatEl.addEventListener('click', () => closePosition())

// --- end of the day: result, favourite, all records, another day ------------------------------
const dayResultEl = $<HTMLDivElement>('day-result')
const favDayEl = $<HTMLButtonElement>('fav-day')
function renderDayResult(favorite: boolean) {
  const trades = dayTrades().filter((trade) => trade.exitPrice !== undefined)
  favDayEl.textContent = favorite ? '★ 已收藏' : '收藏当天'
  favDayEl.classList.toggle('on', favorite)
  if (trades.length === 0) { dayResultEl.innerHTML = '今天没有交易'; return }
  const points = trades.reduce((sum, trade) => sum + tradePoints(trade, trade.exitPrice!), 0)
  const wins = trades.filter((trade) => tradePoints(trade, trade.exitPrice!) > 0).length
  const losses = trades.filter((trade) => tradePoints(trade, trade.exitPrice!) < 0).length
  const time = (value: number) => formatBeijingChartTime(value as UTCTimestamp).slice(-5)
  const rows = trades.map((trade, index) => {
    const result = tradePoints(trade, trade.exitPrice!)
    return `${index + 1}. ${trade.side === 'long' ? '多' : '空'} ${time(trade.entryTime)} ${trade.entryPrice.toFixed(2)} → ${time(trade.exitTime!)} ${trade.exitPrice!.toFixed(2)} <span class="${tone(result)}">${signed(result)}</span>`
  })
  dayResultEl.innerHTML = `<div class="big ${tone(points)}">${signed(points)} 点 · ${money(points)}</div>`
    // Break-even trades (0 points) count neither as a win nor as a loss.
    + `<div>${trades.length} 笔 · 赚 ${wins} 笔 · 亏 ${losses} 笔${trades.length - wins - losses ? ` · 平 ${trades.length - wins - losses} 笔` : ''} · 胜率 ${wins + losses ? Math.round(wins / (wins + losses) * 100) : 0}%</div>`
    + `<div class="trades">${rows.join('<br>')}</div>`
}
favDayEl.addEventListener('click', () => { toggleFavorite(); refreshPanel() })
$<HTMLButtonElement>('continue-day').addEventListener('click', () => {
  if (!day) return
  const following = eligibleDays().find((item) => item.id > day!.id)
  void startDay(null, following?.id)
})
$<HTMLButtonElement>('random-day').addEventListener('click', () => { void startDay(null) })

// All records: every day looked at, newest first, with its trades' result; tap one to open that day.
const recordsEl = $<HTMLDivElement>('records'), recordsListEl = $<HTMLDivElement>('records-list'), recordsSumEl = $<HTMLDivElement>('records-sum')
const recordsFavEl = $<HTMLButtonElement>('records-fav')
let recordsFavOnly = false
function renderRecords() {
  const history = loadHistory(), records = loadRecords(), favorites = loadFavorites()
  const ids = new Set<number>([...Object.keys(history), ...Object.keys(records)].map(Number))
  let rows = [...ids].map((id) => {
    const trades = (records[id]?.trades ?? []).filter((trade) => trade.exitPrice !== undefined)
    const points = trades.reduce((sum, trade) => sum + tradePoints(trade, trade.exitPrice!), 0)
    const wins = trades.filter((trade) => tradePoints(trade, trade.exitPrice!) > 0).length
    const losses = trades.filter((trade) => tradePoints(trade, trade.exitPrice!) < 0).length
    return { losses, id, label: history[id]?.label ?? records[id]?.label ?? String(id), lastSeen: history[id]?.lastSeen ?? 0, favorite: favorites.includes(id), finished: history[id] ? history[id].cursor >= history[id].end : false, trades: trades.length, wins, points }
  }).sort((p, q) => q.lastSeen - p.lastSeen)
  if (recordsFavOnly) rows = rows.filter((row) => row.favorite)
  const totalTrades = rows.reduce((sum, row) => sum + row.trades, 0), totalWins = rows.reduce((sum, row) => sum + row.wins, 0)
  const decided = totalWins + rows.reduce((sum, row) => sum + row.losses, 0) // break-even trades left out of the win rate
  const totalPoints = rows.reduce((sum, row) => sum + row.points, 0)
  recordsSumEl.innerHTML = `${rows.length} 天 · ${totalTrades} 笔 · 胜率 ${decided ? Math.round(totalWins / decided * 100) : 0}% · 合计 <b class="${tone(totalPoints)}">${signed(totalPoints)} 点 ${money(totalPoints)}</b>`
  recordsFavEl.classList.toggle('on', recordsFavOnly)
  recordsListEl.replaceChildren(...rows.map((row) => {
    const item = document.createElement('div')
    item.className = 'rec'
    item.innerHTML = `<span class="d">${row.favorite ? '★ ' : ''}${row.label}</span><span class="n">${row.finished ? '' : '未看完 · '}${row.trades} 笔</span><span class="p ${tone(row.points)}">${row.trades ? `${signed(row.points)} 点` : '—'}</span>`
    item.addEventListener('click', () => { recordsEl.hidden = true; if (!day || day.id !== row.id) void startDay(null, row.id) })
    return item
  }))
  if (rows.length === 0) recordsListEl.innerHTML = '<div class="rec">还没有记录</div>'
}
$<HTMLButtonElement>('all-records').addEventListener('click', () => { renderRecords(); recordsEl.hidden = false })
$<HTMLButtonElement>('records-close').addEventListener('click', () => { recordsEl.hidden = true })
recordsFavEl.addEventListener('click', () => { recordsFavOnly = !recordsFavOnly; renderRecords() })

// --- replay: tap a candle, everything after it is hidden; tap the button again to go back -------
const replayEl = $<HTMLButtonElement>('replay'), saveBarEl = $<HTMLButtonElement>('save-bar')
function refreshTools() {
  replayEl.textContent = replay ? '退出回放' : picking ? '取消选择' : '回放K线'
  replayEl.classList.toggle('on', !!replay || picking)
  saveBarEl.disabled = !day
}
/** Go back to `target` (a cursor time) and play on from there. */
function enterReplay(target: number) {
  if (!day) return
  const first = minutes[0]?.time ?? day.start
  if (!replay) { replay = { cursor }; replayTrades = [] }
  picking = false
  cursor = Math.min(Math.max(target, first + 60), day.end)
  redraw()
}
/** Back to where the day really was, with its own trades. */
function leaveReplay(draw = true) {
  if (!replay) return
  cursor = replay.cursor
  replay = null
  replayTrades = []
  lastPrice = revealed().at(-1)?.close ?? null
  if (draw) { redraw(); saveState() }
}
replayEl.addEventListener('click', () => {
  if (!day) return
  if (replay && replayHome) {
    // Back to the day (candle, interval and zoom) the phone was on before the saved candle was opened.
    replay = null; replayTrades = []; replayHome = false
    const home = loadState()
    if (home) seconds = home.seconds
    void startDay(home, undefined, true)
    return
  }
  if (replay) leaveReplay()
  else picking = !picking
  refreshPanel()
})
chart.subscribeClick((param) => {
  if (!picking || !day || param.time === undefined) return
  const time = param.time as number
  // The tapped candle stays, everything after it is hidden.
  const target = time + seconds
  if (target >= cursor) { picking = false; refreshPanel(); return }
  enterReplay(target)
})

// --- save the current candle (day + how far it got), with an optional note; tap a saved one to replay it ---
interface SavedBar { key: number; id: number; label: string; cursor: number; seconds: number; barTime: number; note: string; savedAt: number }
const SAVED_BARS_KEY = 'kline-mobile-saved-bars-v1'
const INTERVAL_LABEL: Record<number, string> = { 60: '1分', 300: '5分', 900: '15分', 3600: '1小时' }
const saveDialogEl = $<HTMLDivElement>('save-dialog'), saveInfoEl = $<HTMLDivElement>('save-info'), saveNoteEl = $<HTMLTextAreaElement>('save-note')
const savedListEl = $<HTMLDivElement>('saved-list')
function loadSavedBars(): SavedBar[] {
  try { const value = JSON.parse(localStorage.getItem(SAVED_BARS_KEY) ?? '[]'); return Array.isArray(value) ? value as SavedBar[] : [] } catch { return [] }
}
function storeSavedBars(items: SavedBar[]) {
  try { localStorage.setItem(SAVED_BARS_KEY, JSON.stringify(items)) } catch { /* storage may be unavailable */ }
}
const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
function renderSaved() {
  const bars = revealed(), last = bars.at(-1)
  saveInfoEl.textContent = day && last ? `${day.label} · ${formatBeijingChartTime(last.time as UTCTimestamp)} · ${INTERVAL_LABEL[seconds] ?? ''}${replay ? ' · 回放中' : ''}` : ''
  const items = loadSavedBars().sort((p, q) => q.savedAt - p.savedAt)
  savedListEl.replaceChildren(...items.map((item) => {
    const row = document.createElement('div')
    row.className = 'rec'
    row.innerHTML = `<span class="d">${escapeHtml(item.label)} ${formatBeijingChartTime(item.barTime as UTCTimestamp).slice(-5)} · ${INTERVAL_LABEL[item.seconds] ?? ''}${item.note ? `<br><span class="n">${escapeHtml(item.note)}</span>` : ''}</span>`
    const remove = document.createElement('button')
    remove.type = 'button'; remove.className = 'del'; remove.textContent = '删除'
    remove.addEventListener('click', (event) => { event.stopPropagation(); storeSavedBars(loadSavedBars().filter((other) => other.key !== item.key)); renderSaved() })
    // Eye: open this candle as a replay.
    const view = document.createElement('button')
    view.type = 'button'; view.className = 'eye'; view.title = '回放'
    view.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>'
    view.addEventListener('click', (event) => { event.stopPropagation(); saveDialogEl.hidden = true; void openSavedBar(item) })
    row.append(view, remove)
    // Tap the row: copy its text.
    const text = `${item.label} ${formatBeijingChartTime(item.barTime as UTCTimestamp).slice(-5)} ${INTERVAL_LABEL[item.seconds] ?? ''}${item.note ? `\n${item.note}` : ''}`
    row.addEventListener('click', () => { void copyText(text).then((ok) => showToast(ok ? '已复制' : '复制失败')) })
    return row
  }))
  if (items.length === 0) savedListEl.innerHTML = '<div class="rec">还没有保存的K线</div>'
}
async function copyText(text: string) {
  try { await navigator.clipboard.writeText(text); return true } catch { /* fall back below */ }
  const area = document.createElement('textarea')
  area.value = text; area.style.position = 'fixed'; area.style.opacity = '0'
  document.body.append(area); area.select()
  let ok = false
  try { ok = document.execCommand('copy') } catch { /* nothing more to try */ }
  area.remove()
  return ok
}
const toastEl = $<HTMLDivElement>('toast')
let toastTimer = 0
function showToast(text: string) {
  toastEl.textContent = text; toastEl.hidden = false
  window.clearTimeout(toastTimer); toastTimer = window.setTimeout(() => { toastEl.hidden = true }, 1200)
}
/** Open a saved candle as a replay: its day keeps its own progress. */
async function openSavedBar(item: SavedBar) {
  // From another day: that day is only looked at, and 退出回放 brings back the day the phone was on.
  const home = replayHome || !day || day.id !== item.id
  if (!day || day.id !== item.id) await startDay(null, item.id, true)
  else if (replay) leaveReplay(false)
  if (!day || day.id !== item.id) return
  replayHome = home
  seconds = item.seconds
  enterReplay(item.cursor)
}
saveBarEl.addEventListener('click', () => {
  if (!day) return
  saveNoteEl.value = ''
  renderSaved()
  saveDialogEl.hidden = false
})
$<HTMLButtonElement>('save-ok').addEventListener('click', () => {
  const last = revealed().at(-1)
  if (!day || !last) return
  storeSavedBars([...loadSavedBars(), { key: Date.now(), id: day.id, label: day.label, cursor, seconds, barTime: last.time, note: saveNoteEl.value.trim(), savedAt: Date.now() }])
  saveNoteEl.value = ''
  saveNoteEl.blur()
  renderSaved()
  saveInfoEl.textContent = '已保存 ✓'
})
$<HTMLButtonElement>('save-close').addEventListener('click', () => { saveNoteEl.blur(); saveDialogEl.hidden = true })

for (const button of intervalButtons) {
  button.addEventListener('click', () => {
    const value = Number(button.dataset.seconds)
    if (value === seconds || !day) return
    seconds = value
    saveState()
    redraw()
  })
}

// Keep the scroll / zoom too, and save whenever the app goes to the background or closes.
let viewSaveTimer = 0
chart.timeScale().subscribeVisibleLogicalRangeChange(() => { window.clearTimeout(viewSaveTimer); viewSaveTimer = window.setTimeout(saveState, 400) })
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveState() })
window.addEventListener('pagehide', saveState)

async function main() {
  try {
    dayIndex = await fetchJson<DayIndex>('index.json')
    const saved = loadState()
    if (saved) { seconds = saved.seconds; used = saved.used }
    await startDay(saved)
  } catch (error) {
    showMessage(`载入失败\n${error instanceof Error ? error.message : String(error)}`)
  }
}
void main()
