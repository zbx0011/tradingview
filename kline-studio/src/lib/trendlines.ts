import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, Logical, SeriesType } from 'lightweight-charts'
import { computeAutoTrendDetector, computeAutoTrendlines, computePivotPairLines, type AutoTrendline } from './autoTrendlines'
import type { Candle } from './market'

/** All auto trendlines are blue and the thinnest line; dashed means only two points so far (not yet a trendline). */
export const AUTO_TRENDLINE_COLOR = '#2962ff'
const MAX_CONFIRMED_LINES = 8
const MAX_PENDING_LINES = 2

/** near: only lines the latest candle is close to (default); recent: every unbroken line, best 8 + newest 2 two-point lines. */
export type AutoTrendlinesMode = 'near' | 'recent'
/** How close (in ATRs) a line must be to the latest candle for 'near' to show it, and how many are kept above and below price. */
const NEAR_ATR = 2
const NEAR_PER_SIDE = 2
/** A line broken within this many bars is still shown. */
const RECENT_BREAK_BARS = 3
const MIN_ANCHOR_BARS = 8

export function attachAutoTrendlinesOverlay(chart: IChartApi, series: ISeriesApi<SeriesType>, mode: AutoTrendlinesMode = 'near') {
  let lines: AutoTrendline[] = []
  let lastData: readonly Candle[] | null = null
  let requestUpdate = () => {}
  const timeScale = chart.timeScale()

  const draw = (context: CanvasRenderingContext2D, width: number, height: number) => {
    const range = timeScale.getVisibleLogicalRange()
    if (!range || !lastData) return
    // Bar spacing is constant, so any logical index maps linearly to x — including bars beyond the data.
    const x0 = timeScale.logicalToCoordinate(0 as Logical), x1 = timeScale.logicalToCoordinate(1 as Logical)
    const origin = x0 ?? null, spacing = x0 !== null && x1 !== null ? x1 - x0 : timeScale.options().barSpacing
    const anchor = origin ?? (() => {
      const index = Math.max(0, Math.floor(range.from)), coordinate = timeScale.logicalToCoordinate(index as Logical)
      return coordinate === null ? null : coordinate - index * spacing
    })()
    if (anchor === null) return
    const x = (index: number) => anchor + index * spacing
    context.save()
    context.beginPath(); context.rect(0, 0, width, height); context.clip()
    for (const line of lines) {
      const slope = (line.y2 - line.y1) / (line.x2 - line.x1)
      // Only the part on screen is converted to pixels, so far-away anchors cannot distort the line.
      const from = Math.max(line.x1, range.from - 1)
      const to = line.extendRight ? Math.max(line.endX, range.to + 1) : Math.min(line.endX, range.to + 1)
      if (to <= from) continue
      const yFrom = series.priceToCoordinate(line.y1 + slope * (from - line.x1)), yTo = series.priceToCoordinate(line.y1 + slope * (to - line.x1))
      if (yFrom === null || yTo === null) continue
      context.strokeStyle = AUTO_TRENDLINE_COLOR
      context.lineWidth = 1
      context.setLineDash(line.confirmed ? [] : [3, 3])
      context.beginPath(); context.moveTo(x(from), yFrom); context.lineTo(x(to), yTo); context.stroke()
    }
    context.setLineDash([])
    context.restore()
  }
  const renderer: IPrimitivePaneRenderer = {
    draw(target) { target.useMediaCoordinateSpace(({ context, mediaSize }) => draw(context, mediaSize.width, mediaSize.height)) },
  }
  const views: readonly IPrimitivePaneView[] = [{ zOrder: () => 'top', renderer: () => renderer }]
  const primitive: ISeriesPrimitive = {
    attached(param) { requestUpdate = param.requestUpdate },
    detached() { requestUpdate = () => {} },
    paneViews: () => views,
  }
  series.attachPrimitive(primitive)
  return {
    setData(candles: readonly Candle[]) {
      if (candles === lastData) return
      lastData = candles
      lines = selectTrendlines(candles, mode)
      requestUpdate()
    },
    destroy() {
      lines = []; lastData = null
      try { series.detachPrimitive(primitive) } catch { /* The chart may already have removed its series. */ }
    },
  }
}

/** The trendlines worth drawing on these candles: in play, clean between the anchors, solid when touched a third time. */
export function selectTrendlines(candles: readonly Candle[], mode: AutoTrendlinesMode = 'near'): AutoTrendline[] {
  // The two studies are shown as one set of trendlines; a line both find (same two anchors) is drawn once.
  const seen = new Set<string>()
  let lines: AutoTrendline[] = [...computeAutoTrendlines(candles), ...computeAutoTrendDetector(candles).lines, ...computePivotPairLines(candles)].filter((line) => {
    const key = `${line.x1}:${line.x2}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  // Keep the chart readable: only lines still in play (broken ones are history), the best confirmed ones, and the newest two-point lines.
  // The first two touches (the anchors) may not overshoot: between them no wick may cross the line.
  // Only the third and later touches may poke through (see touchCount).
  const clean = (line: AutoTrendline) => {
    const slope = (line.y2 - line.y1) / (line.x2 - line.x1)
    const high = line.kind === 'resistance' || (line.kind === 'flat' && line.y1 >= candles[line.x1].high - 1e-9)
    for (let x = line.x1 + 1; x < line.x2 && x < candles.length; x += 1) {
      const value = line.y1 + slope * (x - line.x1), epsilon = 1e-9 * Math.abs(value)
      if (high ? candles[x].high > value + epsilon : candles[x].low < value - epsilon) return false
    }
    return true
  }
  // A third touch confirms the line: a bar whose wick comes back to it after price has moved away, also when it
  // pokes through (an overshoot, or the bar now testing it).
  const range = new Float64Array(candles.length)
  let avg = 0
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i], prev = i > 0 ? candles[i - 1].close : c.close
    const tr = Math.max(c.high - c.low, Math.abs(c.high - prev), Math.abs(c.low - prev))
    avg = i < 14 ? (avg * i + tr) / (i + 1) : (avg * 13 + tr) / 14
    range[i] = avg
  }
  const touchCount = (line: AutoTrendline) => {
    const slope = (line.y2 - line.y1) / (line.x2 - line.x1)
    const end = Math.min(candles.length - 1, Math.floor(line.endX))
    let count = 0, armed = false, lastTouch = line.x1
    // A touch only counts after price has left the line by at least half an ATR since the first anchor, the second anchor or
    // the previous touch, and at least 5 bars after it: candles hugging the line right after an anchor are the anchor itself.
    for (let x = line.x1 + 1; x <= end; x += 1) {
      if (x === line.x2) { armed = false; lastTouch = x; continue }
      if (x < line.x1 + 3 || (x < line.x2 && line.x2 - x <= 2)) continue
      const value = line.y1 + slope * (x - line.x1), tolerance = 0.2 * range[x], c = candles[x]
      const touched = line.kind === 'resistance' ? c.high >= value - tolerance
        : line.kind === 'support' ? c.low <= value + tolerance
        : c.high >= value - tolerance && c.low <= value + tolerance
      if (armed && touched) { if (x - lastTouch >= 5) { count += 1; lastTouch = x } armed = false; continue }
      const away = line.kind === 'resistance' ? value - c.high : line.kind === 'support' ? c.low - value : Math.min(Math.abs(c.high - value), Math.abs(c.low - value))
      if (away >= 0.5 * range[x]) armed = true
    }
    return count
  }
  // Anchors only a few bars apart say little about where the line really runs: it needs MIN_ANCHOR_BARS between them to be solid.
  // Only lines that can still be shown are checked (touch counting walks every bar, so this keeps timeframe switches fast).
  const confirm = (line: AutoTrendline) => { line.confirmed = line.x2 - line.x1 >= MIN_ANCHOR_BARS && touchCount(line) > 0 }
  {
    // A line broken in the last few bars is still the line price is testing right now: keep it, drawn to the right.
    const lastIndex = candles.length - 1
    const live = lines.filter((line) => (line.extendRight || line.endX >= lastIndex - RECENT_BREAK_BARS) && clean(line))
      .map((line) => line.extendRight ? line : { ...line, extendRight: true })
    if (mode === 'near') {
      // Only lines price is about to reach: a line above or below the latest candle, within NEAR_ATR ATRs of its high-low range
      // (or running through it). On each side only the NEAR_PER_SIDE closest are kept.
      const last = candles.length - 1, bar = candles[last], tolerance = NEAR_ATR * (range[last] || 0)
      const valueAt = (line: AutoTrendline) => line.y1 + (line.y2 - line.y1) / (line.x2 - line.x1) * (last - line.x1)
      const close = last < 0 ? 0 : bar.close
      const near = last < 0 ? [] : live.filter((line) => { const value = valueAt(line); return value >= bar.low - tolerance && value <= bar.high + tolerance })
      const byDistance = (p: AutoTrendline, q: AutoTrendline) => Math.abs(valueAt(p) - close) - Math.abs(valueAt(q) - close)
      lines = [
        ...near.filter((line) => valueAt(line) >= close).sort(byDistance).slice(0, NEAR_PER_SIDE),
        ...near.filter((line) => valueAt(line) < close).sort(byDistance).slice(0, NEAR_PER_SIDE),
      ]
      for (const line of lines) confirm(line)
    } else {
      for (const line of live) confirm(line)
      const confirmed = live.filter((line) => line.confirmed).sort((p, q) => q.touches - p.touches || q.x2 - p.x2).slice(0, MAX_CONFIRMED_LINES)
      const pending = live.filter((line) => !line.confirmed).sort((p, q) => q.x2 - p.x2).slice(0, MAX_PENDING_LINES)
      lines = [...confirmed, ...pending]
    }
  }
  return lines
}

/** Trendline timeframes for the phone: each one is drawn from its own last `bars` candles (built from the 1-minute tape). */
export const TRENDLINE_TIMEFRAMES = [
  { label: '5m', seconds: 300, bars: 300 },
  { label: '15m', seconds: 900, bars: 200 },
  { label: '1h', seconds: 3600, bars: 120 },
] as const
export type TrendlineTimeframe = typeof TRENDLINE_TIMEFRAMES[number]['label']
/** Higher timeframes are drawn thicker so they can be told apart. */
const TIMEFRAME_WIDTH: Record<TrendlineTimeframe, number> = { '5m': 1, '15m': 1.5, '1h': 2.2 }

interface TrendBucket { candle: Candle, highTime: number, lowTime: number }

function aggregateTape(minutes: readonly Candle[], seconds: number, endTime: number): TrendBucket[] {
  const buckets: TrendBucket[] = []
  for (const c of minutes) {
    if (c.time >= endTime) break
    const time = Math.floor(c.time / seconds) * seconds
    const last = buckets[buckets.length - 1]
    if (!last || last.candle.time !== time) {
      buckets.push({ candle: { ...c, time }, highTime: c.time, lowTime: c.time })
      continue
    }
    if (c.high > last.candle.high) { last.candle.high = c.high; last.highTime = c.time }
    if (c.low < last.candle.low) { last.candle.low = c.low; last.lowTime = c.time }
    last.candle.close = c.close
  }
  return buckets
}

interface DrawnTrendline { x1: number, y1: number, x2: number, y2: number, confirmed: boolean, width: number }

/**
 * Trendlines found on 5m / 15m / 1h (each on its own last few hundred candles), mapped onto the chart by time.
 * Like the desktop's 默认: only the lines price is close to, two above and two below per timeframe.
 */
export function attachTimeframeTrendlinesOverlay(chart: IChartApi, series: ISeriesApi<SeriesType>, timeframes: readonly TrendlineTimeframe[]) {
  let drawn: DrawnTrendline[] = []
  let lastKey = ''
  let lastData: readonly Candle[] | null = null
  let requestUpdate = () => {}
  const timeScale = chart.timeScale()

  const draw = (context: CanvasRenderingContext2D, width: number, height: number) => {
    const range = timeScale.getVisibleLogicalRange()
    if (!range || !lastData) return
    const x0 = timeScale.logicalToCoordinate(0 as Logical), x1 = timeScale.logicalToCoordinate(1 as Logical)
    const spacing = x0 !== null && x1 !== null ? x1 - x0 : timeScale.options().barSpacing
    const anchor = x0 ?? (() => {
      const index = Math.max(0, Math.floor(range.from)), coordinate = timeScale.logicalToCoordinate(index as Logical)
      return coordinate === null ? null : coordinate - index * spacing
    })()
    if (anchor === null) return
    const x = (index: number) => anchor + index * spacing
    context.save()
    context.beginPath(); context.rect(0, 0, width, height); context.clip()
    context.strokeStyle = AUTO_TRENDLINE_COLOR
    for (const line of drawn) {
      if (line.x2 <= line.x1) continue
      const slope = (line.y2 - line.y1) / (line.x2 - line.x1)
      const from = Math.max(line.x1, range.from - 1), to = range.to + 1
      if (to <= from) continue
      const yFrom = series.priceToCoordinate(line.y1 + slope * (from - line.x1)), yTo = series.priceToCoordinate(line.y1 + slope * (to - line.x1))
      if (yFrom === null || yTo === null) continue
      context.lineWidth = line.width
      context.setLineDash(line.confirmed ? [] : [4, 4])
      context.beginPath(); context.moveTo(x(from), yFrom); context.lineTo(x(to), yTo); context.stroke()
    }
    context.setLineDash([])
    context.restore()
  }
  const renderer: IPrimitivePaneRenderer = {
    draw(target) { target.useMediaCoordinateSpace(({ context, mediaSize }) => draw(context, mediaSize.width, mediaSize.height)) },
  }
  const views: readonly IPrimitivePaneView[] = [{ zOrder: () => 'top', renderer: () => renderer }]
  const primitive: ISeriesPrimitive = {
    attached(param) { requestUpdate = param.requestUpdate },
    detached() { requestUpdate = () => {} },
    paneViews: () => views,
  }
  series.attachPrimitive(primitive)
  return {
    /** `candles` = the chart's bars; `tape` = 1-minute candles, used up to (not including) `endTime`. */
    setData(candles: readonly Candle[], tape: { candles: readonly Candle[], endTime: number }) {
      const key = `${candles.length}:${candles[0]?.time}:${candles.at(-1)?.time}:${tape.endTime}`
      if (candles === lastData && key === lastKey) return
      lastData = candles; lastKey = key
      drawn = []
      const seconds = candles.length > 1 ? candles[1].time - candles[0].time : 60
      const chartSeconds = Math.max(60, Math.min(...candles.slice(1, 50).map((c, i) => c.time - candles[i].time).filter((d) => d > 0), seconds))
      const indexAt = (time: number) => {
        const bucket = Math.floor(time / chartSeconds) * chartSeconds
        let low = 0, high = candles.length
        while (low < high) { const mid = (low + high) >>> 1; if (candles[mid].time < bucket) low = mid + 1; else high = mid }
        if (low < candles.length && candles[low].time === bucket) return low + (time - bucket) / chartSeconds
        if (low === 0) return (time - (candles[0]?.time ?? time)) / chartSeconds
        return low - 1 + (time - candles[low - 1].time) / chartSeconds
      }
      if (candles.length) {
        // Higher timeframes first: a lower timeframe finding the same line (same two anchor prices) does not draw it again.
        const seen = new Set<string>()
        for (const tf of [...TRENDLINE_TIMEFRAMES].reverse()) {
          if (!timeframes.includes(tf.label)) continue
          const buckets = aggregateTape(tape.candles, tf.seconds, tape.endTime).slice(-tf.bars)
          const bars = buckets.map((b) => b.candle)
          if (bars.length < 20) continue
          for (const line of selectTrendlines(bars, 'near')) {
            const high = line.kind === 'resistance' || (line.kind === 'flat' && line.y1 >= bars[line.x1].high - 1e-9)
            const t1 = high ? buckets[line.x1].highTime : buckets[line.x1].lowTime
            const t2 = high ? buckets[line.x2].highTime : buckets[line.x2].lowTime
            const key = `${line.y1}:${line.y2}`
            if (seen.has(key)) continue
            seen.add(key)
            drawn.push({ x1: indexAt(t1), y1: line.y1, x2: indexAt(t2), y2: line.y2, confirmed: line.confirmed, width: TIMEFRAME_WIDTH[tf.label] })
          }
        }
      }
      requestUpdate()
    },
    destroy() {
      drawn = []; lastData = null
      try { series.detachPrimitive(primitive) } catch { /* The chart may already have removed its series. */ }
    },
  }
}
