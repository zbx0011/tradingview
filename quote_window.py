"""Windows quote window for the existing Kline Studio loopback feeds."""

import ctypes
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from ctypes import wintypes
from datetime import datetime, timedelta, timezone
from http.client import HTTPException
import json
import math
import os
import subprocess
from pathlib import Path
from queue import Empty, Queue
import re
from threading import BoundedSemaphore, Event, Thread
from typing import NamedTuple
import time
import tkinter as tk
from tkinter import messagebox, simpledialog
from tkinter.font import Font
from urllib.parse import urlsplit
import urllib.error
import urllib.request


TITLE = "K线工坊 · 实时报价"
SYMBOLS = {
    "USTEC": ("mt5", "USTEC", 1),
    "US500": ("mt5", "US500", 1),
    "XAUUSD": ("mt5", "XAUUSD", 2),
    "XAGUSD": ("mt5", "XAGUSD", 3),
    "BTCUSDT.P": ("bybit", "BTCUSDT", 1),
    "ETHUSDT.P": ("bybit", "ETHUSDT", 2),
}
# The same per-lot point values and fees as Kline Studio's src/live/fees.ts.
POINT_VALUE = {"USTEC": 1, "US500": 1, "XAUUSD": 100, "XAGUSD": 5000, "BTCUSDT": 1, "ETHUSDT": 1}
BASE = "#101317"
BORDER = "#303842"
TEXT = "#e7edf3"
PRICE = "#f4f7fa"
MUTED = "#7f8b99"
STALE = "#68727d"
# Keep showing the last good ledger for this long when a sync fails (instead of blanking the records).
BOOK_KEEP = 300
WIN_BG = "#12281f"
LOSS_BG = "#2c171b"
GREEN = "#35c986"
RED = "#f05b69"
# Mini chart of the last bars to the right of each row.
KLINE_BARS = 30
KLINE_INTERVALS = {"1m": 60, "5m": 300, "15m": 900, "1h": 3600}
KLINE_BAR_PX = 5
BYBIT_SNAPSHOT_SLOT = BoundedSemaphore(1)
POLL_PERIOD = 1.5
BACKUP_AFTER = 1.2
# A failed polling round does not immediately invalidate a recent source tick.
QUOTE_FAILURE_GRACE_MS = 8_000
PATH = Path(__file__).with_name("settings.json")
ALERT_PATH = Path(__file__).with_name("alert-state.json")

ALERT_BACKGROUNDS = {"up": "#176046", "down": "#8b2e3e"}
EDGE_CHART_TITLE = re.compile(r"^K线工坊 · ([A-Z0-9]+) · 实时行情(?: 和另外 [0-9]+ 个页面| and [0-9]+ more pages)?(?: - .+)? - Microsoft Edge$")
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def edge_helper_command(origin):
    helper = Path(__file__).with_name("Switch-KlineEdgeTab.ps1")
    return ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
            "-File", str(helper), "-Origin", origin]


def visible_edge_symbols(hwnd, origin):
    """Query visible same-site pane titles without activating Edge or changing its selection."""
    try:
        result = subprocess.run(
            [*edge_helper_command(origin), "-InspectWindow", str(hwnd)], timeout=6,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
    except (OSError, subprocess.TimeoutExpired):
        return set()
    if result.returncode:
        return set()
    return {DISPLAY[s] for s in result.stdout.decode("ascii", "ignore").splitlines() if s in DISPLAY}


def select_edge_chart(symbol, origin):
    """Use Edge's selected chart tab if available. Exit 3 means no chart tab was found."""
    child = subprocess.Popen(
        [*edge_helper_command(origin), "-Symbol", symbol],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    ctypes.windll.user32.AllowSetForegroundWindow(child.pid)
    try:
        return child.wait(timeout=14)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()
        return 2


def quote_urls(feed, symbol):
    tunnels = (8770, 8769)
    if feed == "bybit":
        return [f"http://127.0.0.1:{port}/api/bybit/status?symbol={symbol}" for port in tunnels]
    return [f"http://127.0.0.1:8768/status?symbol={symbol}"] + [
        f"http://127.0.0.1:{port}/api/mt5-ustec/status?symbol={symbol}" for port in tunnels
    ]


class Quote(NamedTuple):
    price: float
    time_ms: float
    change: float | None
    connected: bool
    bid: float | None
    ask: float | None


def positive(value):
    try:
        value = float(value)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) and value > 0 else None


def quote_from_payload(feed, payload):
    tick = payload.get("tick") if isinstance(payload, dict) else None
    if not isinstance(tick, dict):
        return None
    try:
        price = float(payload["last"] if feed == "bybit" else tick["bid"])
        stamp = float(tick["timeMs"])
        reference = float(payload.get("dayOpen") or 0)
    except (KeyError, TypeError, ValueError):
        return None
    if not math.isfinite(price) or price <= 0 or not math.isfinite(stamp) or stamp <= 0:
        return None
    change = (price / reference - 1) * 100 if math.isfinite(reference) and reference > 0 else None
    return Quote(price, stamp, change, payload.get("connected") is True, positive(tick.get("bid")), positive(tick.get("ask")))


def is_live(quote, now_ms):
    return quote is not None and quote.connected and -5000 <= now_ms - quote.time_ms <= 20000


def display_quote_is_live(quote, available, now_ms):
    if not is_live(quote, now_ms):
        return False
    return bool(available or now_ms - quote.time_ms <= QUOTE_FAILURE_GRACE_MS)


def fetch_quote(url, feed):
    try:
        with OPENER.open(url, timeout=4) as response:
            return quote_from_payload(feed, json.load(response))
    except (OSError, ValueError, HTTPException):
        return None


def route_results(pool, in_flight, routes, read):
    """Give the preferred route a head start and try a backup if it stalls."""
    candidates = [route for route in routes if route not in in_flight or in_flight[route].done()]
    if not candidates:
        return

    def submit(route):
        future = pool.submit(read, route)
        in_flight[route] = future
        return future

    primary, *backups = candidates
    first = submit(primary)
    done, _ = wait((first,), timeout=BACKUP_AFTER)
    if done:
        yield primary, first.result()
        pending = {}
    else:
        pending = {first: primary}
    pending.update((submit(route), route) for route in backups)
    while pending:
        done, _ = wait(pending, return_when=FIRST_COMPLETED)
        for future in done:
            yield pending.pop(future), future.result()


def poll_quotes(name, feed, symbol, events, stop):
    urls = quote_urls(feed, symbol)
    preferred = urls[0]
    in_flight = {}
    with ThreadPoolExecutor(max_workers=len(urls)) as pool:
        while not stop.is_set():
            started = time.monotonic()
            newest = None
            live = False
            routes = [preferred, *(url for url in urls if url != preferred)]
            for url, quote in route_results(pool, in_flight, routes, lambda url: fetch_quote(url, feed)):
                if stop.is_set():
                    return
                if quote is None:
                    continue
                if is_live(quote, time.time() * 1000):
                    preferred, newest, live = url, quote, True
                    break
                if newest is None or quote.time_ms > newest.time_ms:
                    newest = quote
            events.put((name, stop, newest))
            period = POLL_PERIOD if live else 2
            stop.wait(max(.25, period - (time.monotonic() - started)))


def candles_from(payload):
    raw = payload.get("candles") if isinstance(payload, dict) else None
    if not isinstance(raw, list):
        return None
    bars = []
    for item in raw:
        try:
            stamp = float(item["time"])
            bar = [stamp / 1000 if stamp > 1e11 else stamp] + [float(item[key]) for key in ("open", "high", "low", "close")]
        except (KeyError, TypeError, ValueError):
            continue
        if all(math.isfinite(v) for v in bar) and (not bars or bar[0] > bars[-1][0]):
            bars.append(bar)
    return bars[-KLINE_BARS - 5:] or None


def fetch_candles(port, feed, symbol, interval):
    # The tunnel is slow (~50 KB/s): only ask for the few bars shown, never the full history.
    if feed == "mt5":
        extra = "" if symbol == "USTEC" else f"&symbol={symbol}"
        prefix = "" if port == 8768 else "/api/mt5-ustec"
        url = f"http://127.0.0.1:{port}{prefix}/candles?interval={interval}&count={KLINE_BARS + 2}{extra}"
        with OPENER.open(url, timeout=2 if port == 8768 else 10) as response:
            return candles_from(json.load(response))
    # Bybit bars only come from the event stream (no count option): read its snapshot once, then hang up.
    url = f"http://127.0.0.1:{port}/api/bybit/stream?symbol={symbol}&interval={interval}"
    deadline = time.monotonic() + 40
    with OPENER.open(url, timeout=15) as response:
        while time.monotonic() < deadline:
            line = response.readline()
            if not line:
                break
            if line.startswith(b'data: {"type":"candles"') or line.startswith(b'data:{"type":"candles"'):
                try:
                    return candles_from(json.loads(line[5:].decode("utf-8")))
                except ValueError:
                    return None
    return None


def merge_candle_tail(previous, incoming):
    if not previous:
        return incoming
    if incoming[-1][0] >= previous[-1][0]:
        if len(incoming) >= KLINE_BARS:
            return incoming
        older, newer = previous, incoming
    else:
        older, newer = incoming, previous
    by_time = {bar[0]: bar for bar in (*older, *newer)}
    return [by_time[stamp] for stamp in sorted(by_time)[-KLINE_BARS - 5:]]


def poll_candles(name, feed, symbol, interval, events, stop):
    # Between refreshes the window keeps the newest bar moving from its own quote polls.
    mt5 = feed == "mt5"
    ports = (8768, 8770, 8769) if mt5 else (8770, 8769)
    cached = None
    while not stop.is_set():
        bars = None
        for port in ports:
            try:
                if mt5:
                    latest = fetch_candles(port, feed, symbol, interval)
                else:
                    # Keep two large snapshots from competing with each other on the tunnel.
                    with BYBIT_SNAPSHOT_SLOT:
                        if stop.is_set():
                            return
                        latest = fetch_candles(port, feed, symbol, interval)
            except (OSError, ValueError, HTTPException):
                latest = None
            if stop.is_set():
                return
            if latest:
                bars = merge_candle_tail(bars, latest) if mt5 else latest
                if not mt5 or len(bars) >= KLINE_BARS:
                    break
        if bars:
            if mt5:
                # A restarted VPS may initially return only its newest few bars.
                cached = merge_candle_tail(cached, bars)
                events.put((name, stop, cached))
            else:
                events.put((name, stop, bars))
        if mt5 and bars and len(bars) < KLINE_BARS:
            stop.wait(10)
        else:
            stop.wait(900 if bars and not mt5 else 30)


def apply_tick(bars, price, now, step):
    last = bars[-1]
    if now >= last[0] + step:
        bars.append([now - now % step, price, price, price, price])
        del bars[:-KLINE_BARS - 5]
    elif now >= last[0]:
        last[2], last[3], last[4] = max(last[2], price), min(last[3], price), price


def open_positions(payload):
    active = payload.get("active") if isinstance(payload, dict) else None
    if not isinstance(active, list):
        raise ValueError("Invalid paper ledger")
    positions = {}
    for trade in active:
        if not isinstance(trade, dict) or "fill" not in trade:
            raise ValueError("Invalid active trade")
        if trade["fill"] is None or trade.get("exit") is not None:
            continue
        if trade.get("symbol") in POINT_VALUE:
            positions[trade["symbol"]] = trade
    return positions


BEIJING = timezone(timedelta(hours=8))
DISPLAY = {symbol: name for name, (_, symbol, _) in SYMBOLS.items()}
ALERT_SYMBOLS = {**DISPLAY, "US500.MT5": "US500", "XAUUSD.MT5": "XAUUSD", "XAGUSD.MT5": "XAGUSD"}


def alert_direction(row):
    direction = row.get("triggeredDirection")
    if direction in ("up", "down"):
        return direction
    # During a mixed rollout the older VPS includes only the condition and prices.
    condition = row.get("condition")
    if condition in ("greater", "less"):
        return "up" if condition == "greater" else "down"
    bid, threshold = row.get("triggeredPrice"), row.get("price")
    if type(bid) in (int, float) and type(threshold) in (int, float) and bid != threshold:
        return "up" if bid > threshold else "down"
    return None


class FlashAlerts:
    def __init__(self, path):
        self.path = path
        try:
            saved = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            saved = {}
        if not isinstance(saved, dict):
            saved = {}
        seen, pending = saved.get("seen"), saved.get("pending")
        self.seen = ({key: ts for key, ts in seen.items() if type(ts) is int}
                     if isinstance(seen, dict) else None)
        self.pending = {}
        if isinstance(pending, dict):
            for name, entry in pending.items():
                if name in SYMBOLS and isinstance(entry, list) and len(entry) == 2:
                    direction, timestamp = entry
                    if direction in ("up", "down") and type(timestamp) is int:
                        self.pending[name] = (direction, timestamp)

    def ingest(self, rows):
        initial = self.seen is None
        if initial:
            self.seen = {}
        changed = initial
        for row in rows:
            if not isinstance(row, dict):
                continue
            alert_id, timestamp, symbol = row.get("id"), row.get("triggeredAt"), row.get("symbol")
            if not isinstance(alert_id, str) or type(timestamp) is not int or timestamp <= 0 or not isinstance(symbol, str):
                continue
            name = ALERT_SYMBOLS.get(symbol)
            if name is None or timestamp <= self.seen.get(alert_id, 0):
                continue
            self.seen[alert_id] = timestamp
            changed = True
            direction = alert_direction(row)
            if not initial and direction and timestamp >= self.pending.get(name, ("", 0))[1]:
                self.pending[name] = (direction, timestamp)
        if changed:
            # Retain a bounded history of old IDs so a stale response cannot flash them again.
            if len(self.seen) > 1000:
                self.seen = dict(sorted(self.seen.items(), key=lambda pair: pair[1])[-1000:])
            self.save()

    def acknowledge(self, name):
        if self.pending.pop(name, None) is not None:
            self.save()

    def save(self):
        temp = self.path.with_suffix(".tmp")
        try:
            temp.write_text(json.dumps({"seen": self.seen, "pending": self.pending}), encoding="utf-8")
            os.replace(temp, self.path)
        except OSError:
            pass


def chart_origin(value):
    """Keep the account's HTTPS origin in local settings, never in the public source."""
    if not isinstance(value, str):
        return None
    value = value.strip()
    if not value or any(c.isspace() or c in '\\\\?#' for c in value):
        return None
    try:
        url = urlsplit(value)
        if url.scheme != "https" or not url.hostname or url.username is not None or url.path not in ("", "/"):
            return None
        if url.port == 0:
            return None
    except ValueError:
        return None
    return "https://" + url.netloc


def chart_title_symbol(title):
    match = EDGE_CHART_TITLE.fullmatch(title.replace("\u200b", ""))
    return DISPLAY.get(match[1]) if match else None


def foreground_window(user32):
    hwnd = user32.GetForegroundWindow()
    title = ctypes.create_unicode_buffer(512)
    if hwnd and user32.GetWindowTextW(hwnd, title, len(title)):
        return hwnd, title.value.replace("\u200b", "")
    return None, ""


def fetch_price_alerts(port):
    try:
        url = f"http://127.0.0.1:{port}/api/price-alerts"
        with OPENER.open(url, timeout=3) as response:
            payload = json.load(response)
        alerts = payload.get("alerts") if isinstance(payload, dict) else None
        return alerts if isinstance(alerts, list) else None
    except (OSError, ValueError, HTTPException):
        return None


def poll_price_alerts(events, stop):
    routes = [8770, 8769]
    in_flight = {}
    with ThreadPoolExecutor(max_workers=len(routes)) as pool:
        while not stop.is_set():
            started = time.monotonic()
            for port, alerts in route_results(pool, in_flight, routes, fetch_price_alerts):
                if stop.is_set():
                    return
                if alerts is not None:
                    events.put(alerts)
                    routes = [port, *[other for other in routes if other != port]]
                    break
            stop.wait(max(.25, 2.5 - (time.monotonic() - started)))


def midnight_ms():
    return int(datetime.now(BEIJING).replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)


def exit_time(trade):
    return (trade.get("exit") or {}).get("timeMs") or trade.get("orderTime") or 0


def read_book(port, suffix):
    url = f"http://127.0.0.1:{port}/api/paper-trades{suffix}"
    with OPENER.open(url, timeout=4) as response:
        return json.load(response)


def closed_today(port, payload, start):
    recent = payload.get("closed")
    if not isinstance(recent, list):
        raise ValueError("Missing trade history")
    history = recent
    capped = False
    if len(recent) >= 20 and all(exit_time(t) >= start for t in recent):
        # The notification endpoint returns only twenty closed trades across all symbols.
        history = []
        for symbol in POINT_VALUE:
            book = read_book(port, f"?symbol={symbol}")
            if book.get("revision") != payload["revision"]:
                raise ValueError("Ledger changed while reading history")
            batch = book["history"]
            if not isinstance(batch, list):
                raise ValueError("Invalid trade history")
            capped |= len(batch) >= 500 and all(exit_time(t) >= start for t in batch)
            history.extend(batch)
    return [t for t in history if t.get("fill") and t.get("exit") and exit_time(t) >= start], capped


def fetch_positions(port, history_key, history):
    try:
        data = read_book(port, "/open")
        positions = open_positions(data)
        start = midnight_ms()
        key = (start, data["revision"])
        if key != history_key:
            history = closed_today(port, data, start)
        return key, positions, history
    except (OSError, ValueError, HTTPException, KeyError, TypeError):
        return None


def poll_positions(events, stop):
    routes = [8770, 8769]
    history_key = None
    history = ([], False)
    in_flight = {}
    with ThreadPoolExecutor(max_workers=len(routes)) as pool:
        while not stop.is_set():
            started = time.monotonic()
            result = None
            # Each request gets the history state at the beginning of its round.
            def read(port, key=history_key, cached=history):
                return fetch_positions(port, key, cached)

            for port, payload in route_results(pool, in_flight, routes, read):
                if stop.is_set():
                    return
                if payload is not None:
                    history_key, positions, history = payload
                    result = (positions, *history)
                    routes = [port, *[other for other in routes if other != port]]
                    break
            events.put((time.monotonic(), result))
            stop.wait(max(.25, POLL_PERIOD - (time.monotonic() - started)))


def trade_value(trade, quote, live):
    fill = trade["fill"]
    entry = positive(fill.get("price"))
    quantity = positive(trade.get("quantity"))
    side = trade.get("side")
    if entry is None or quantity is None or side not in ("long", "short"):
        return None, None, None
    if trade.get("exit"):
        mark = positive(trade["exit"].get("price"))
    elif live and quote and quote.time_ms >= (fill.get("timeMs") or 0):
        mark = quote.bid if side == "long" else quote.ask
    else:
        mark = None
    if mark is None:
        return None, None, None
    symbol = trade["symbol"]
    delta = mark - entry if side == "long" else entry - mark
    fee = (entry + mark) * quantity * 0.00055 if symbol in ("BTCUSDT", "ETHUSDT") else 0
    return delta * quantity * POINT_VALUE[symbol] - fee, mark, fee


def amount_text(value, currency):
    if value is None:
        return "待报价", STALE
    rounded = round(value, 2) or 0.0
    color = GREEN if rounded > 0 else RED if rounded < 0 else MUTED
    return f"{rounded:+,.2f} {currency}", color


def currency_of(symbol):
    return "USDT" if symbol in ("BTCUSDT", "ETHUSDT") else "USD"


def stamp_text(ms):
    return datetime.fromtimestamp(ms / 1000, BEIJING).strftime("%m/%d %H:%M:%S") if ms else "—"


def detail_text(trade, value, mark, fee):
    symbol = trade["symbol"]
    currency = currency_of(symbol)
    exit_fill = trade.get("exit")
    status = {"stop": "止损", "target": "止盈", "manual": "手动平仓"}.get(
        exit_fill.get("reason"), "已平仓") if exit_fill else "持仓中"
    side = "多" if trade["side"] == "long" else "空"
    fill = trade["fill"]
    digits = SYMBOLS[DISPLAY[symbol]][2]
    def price(value):
        return f"{value:,.{digits}f}" if value is not None else "—"
    lines = [f"{DISPLAY[symbol]}  {side} {trade['quantity']:g} 手  ·  {status}  ·  {amount_text(value, currency)[0]}",
             f"开仓  {stamp_text(fill.get('timeMs'))}   {price(fill['price'])}"]
    lines.append(f"平仓  {stamp_text(exit_time(trade))}   {price(mark)}" if exit_fill else f"可平仓价  {price(mark)}")
    entry = positive(fill.get("price"))
    if entry is not None and mark is not None:
        points = (mark - entry) if trade["side"] == "long" else (entry - mark)
        shown = round(points, digits) or 0.0
        if exit_fill:
            label = "盈利" if shown > 0 else "亏损" if shown < 0 else "持平"
        else:
            label = "浮盈" if shown > 0 else "浮亏" if shown < 0 else "持平"
        lines.append(f"{label}  {abs(shown):,.{digits}f} 点")
    if currency == "USDT" and fee is not None:
        lines.append(f"双边手续费  {fee:,.2f} USDT")
    for field, title in (("background", "背景"), ("reasons", "理由"), ("unsupportedReasons", "反对理由")):
        item = trade.get(field)
        if item:
            lines.append(f"{title}  " + ("、".join(map(str, item)) if isinstance(item, list) else str(item)))
    return "\n".join(lines)


def load_settings():
    try:
        settings = json.loads(PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return settings if isinstance(settings, dict) else {}


def enable_native_pixels():
    # Match TVFloat's per-monitor DPI context before Tk creates any windows.
    user32 = ctypes.windll.user32
    user32.SetProcessDpiAwarenessContext.argtypes = (ctypes.c_void_p,)
    user32.SetProcessDpiAwarenessContext(-3)


def read_original_layout():
    path = Path(os.environ["LOCALAPPDATA"]) / "TVFloat" / "config.json"
    try:
        config = json.loads(path.read_text(encoding="utf-8-sig"))
        return config if isinstance(config, dict) else {}
    except (OSError, ValueError):
        return {}


class QuoteWindow:
    def __init__(self, root):
        self.root = root
        self.settings = load_settings()
        self.events = Queue()
        self.edge_results = Queue()
        self.pane_results = Queue()
        self.pane_check_running = False
        self.next_pane_check = 0.0
        self.edge_busy = False
        self.edge_pending = None
        self.last_edge_open = -float("inf")
        self.book_events = Queue()
        self.book_stop = Event()
        self.alert_stop = Event()
        self.alert_events = Queue()
        self.flash = FlashAlerts(ALERT_PATH)
        self.alert_backgrounds = {}
        self.book = None
        self.expanded = False
        self.detail_content = None
        self.record_render_key = None
        self.row_rendered = {}
        self.restore_y = None
        self.book_time = 0.0
        self.workers = {}
        self.kline_events = Queue()
        self.kline_workers = {}
        self.klines = {}
        self.kline_drawn = {}
        self.quotes = {}
        self.available = {}
        self.rows = {}
        self.drag = None
        self.resize_start = None
        self.resize_job = None
        self.resize_point = None
        original = read_original_layout()
        default_size = original.get("size", {})
        self.width = int(self.settings.get("width", default_size.get("width", 390)))
        self.height = int(self.settings.get("height", default_size.get("height", 160)))
        size = max(8, min(24, int(original.get("font_size", 11))))
        self.ui_scale = 1.0
        self.font_sizes = []
        def scalable_font(family, points):
            pixels = points * float(root.tk.call("tk", "scaling"))
            font = Font(root=root, family=family, size=-round(pixels))
            self.font_sizes.append((font, pixels))
            return font

        small = scalable_font("Segoe UI", max(8, size - 1))
        record_heading = scalable_font("Segoe UI Semibold", max(8, size - 1))
        grip_font = scalable_font("Segoe UI Symbol", 10)
        self.menu_font = scalable_font("Microsoft YaHei UI", 10)
        self.user32 = ctypes.windll.user32
        self.user32.GetForegroundWindow.restype = wintypes.HWND
        self.user32.GetWindowTextW.argtypes = (wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
        self.user32.GetParent.argtypes = (ctypes.c_void_p,)
        self.user32.GetParent.restype = ctypes.c_void_p
        self.user32.SetWindowPos.argtypes = (
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
            ctypes.c_int, ctypes.c_int, ctypes.c_uint,
        )

        root.withdraw()
        root.title(TITLE)
        root.overrideredirect(True)
        root.attributes("-alpha", 1.0)
        self.topmost = tk.BooleanVar(value=self.settings.get("topmost", True) is not False)
        root.attributes("-topmost", self.topmost.get())
        root.configure(bg=BASE)
        root.protocol("WM_DELETE_WINDOW", self.close)
        root.bind("<Escape>", lambda _: self.close())

        self.container = tk.Frame(root, bg=BASE, highlightbackground=BORDER,
                                  highlightthickness=1, padx=12, pady=9)
        self.container.pack(fill="both", expand=True)
        self.body = tk.Frame(self.container, bg=BASE)
        self.body.pack(fill="both", expand=True)
        for target in (self.container, self.body):
            self.bind_drag(target)
        self.history_button = tk.Button(
            self.container, text="▸ 今日记录    待同步", command=self.toggle_history,
            anchor="w", bg=BASE, fg=TEXT, activebackground="#252c34", activeforeground=TEXT,
            relief="flat", bd=0, highlightthickness=0, padx=1, pady=2, cursor="hand2",
            font=small,
        )
        self.history_button.pack(fill="x", pady=(4, 0))
        self.history_button.bind("<Button-3>", lambda event: self.show_menu(event.x_root, event.y_root))
        self.details = tk.Frame(self.container, bg=BASE)
        self.detail_text = tk.Text(self.details, width=1, height=7, wrap="word", relief="flat",
                                   bg=BASE, fg=TEXT, highlightthickness=0, bd=0, cursor="arrow",
                                   state="disabled", font=small)
        for kind, (fg, bg) in {"win": (GREEN, WIN_BG), "loss": (RED, LOSS_BG),
                               "flat": (MUTED, BASE), "note": (MUTED, BASE)}.items():
            self.detail_text.tag_configure("bg_" + kind, background=bg, lmargin1=6, lmargin2=6,
                                           foreground=MUTED if kind == "note" else TEXT)
            self.detail_text.tag_configure("head_" + kind, foreground=fg,
                                           font=record_heading)
        self.record_kinds = ("win", "loss", "flat", "note")
        scrollbar = self.scrollbar = tk.Scrollbar(self.details, command=self.detail_text.yview)
        self.detail_text.configure(yscrollcommand=scrollbar.set)
        scrollbar.pack(side="right", fill="y")
        self.detail_text.pack(side="left", fill="both", expand=True)
        self.grip = tk.Label(root, text="◢", bg=BASE, fg="#596471", cursor="size_nw_se",
                             font=grip_font, padx=1, pady=0)
        self.grip.place(relx=1.0, rely=1.0, anchor="se")
        self.grip.bind("<ButtonPress-1>", self.begin_resize)
        self.grip.bind("<B1-Motion>", self.resize)
        self.grip.bind("<ButtonRelease-1>", self.end_resize)
        symbol_gap = max(0, min(120, int(original.get("symbol_price_gap", 20))))
        change_gap = max(0, min(80, int(original.get("price_change_gap", 12))))
        mono = scalable_font("Cascadia Mono", max(8, size - 1))
        fonts = (scalable_font("Segoe UI Semibold", size), scalable_font("Cascadia Mono", size), mono, mono)
        # Measure representative values using Tk's current monitor scale.
        measure = lambda value: int(root.tk.call("font", "measure", mono, value))
        self.kline_interval = self.settings.get("kline_interval")
        if self.kline_interval not in KLINE_INTERVALS:
            self.kline_interval = "5m"
        self.show_kline = tk.BooleanVar(value=self.settings.get("show_kline", True) is not False)
        line = int(root.tk.call("font", "metrics", fonts[1], "-linespace"))
        self.kline_size = self.base_kline_size = (KLINE_BARS * KLINE_BAR_PX + 2, max(18, line + 4))
        self.column_widths = (105, symbol_gap, 110, change_gap, 72, change_gap, measure("+999.99 USDT") + 4, change_gap)
        for column, minimum in enumerate(self.column_widths):
            self.body.columnconfigure(column, minsize=minimum)
        self.body.columnconfigure(0, weight=1)
        saved = self.settings.get("symbols")
        selected = {name for name in SYMBOLS if isinstance(saved, list) and name in saved}
        if not selected:
            selected = set(SYMBOLS)
        elif not self.settings.get("us500_added"):
            # Upgrade existing watchlists once. Later manual deselections persist.
            selected.add("US500")
        self.enabled = {name: tk.BooleanVar(value=name in selected) for name in SYMBOLS}
        for name in SYMBOLS:
            labels = tuple(
                tk.Label(self.body, text=value, bg=BASE, fg=TEXT, font=label_font, anchor="e")
                for value, label_font in zip((name, "—", "—", "待同步"), fonts)
            )
            chart = tk.Canvas(self.body, width=self.kline_size[0], height=self.kline_size[1],
                              bg=BASE, highlightthickness=0, bd=0)
            labels = labels + (chart,)
            for label in labels:
                label.configure(cursor="hand2")
                self.bind_drag(label, name)
            self.rows[name] = labels
        self.set_ui_scale(max(0.5, min(3.0, float(self.settings.get("ui_scale", 1.0)))))
        self.refresh_rows()
        root.update_idletasks()
        root.deiconify()
        root.update_idletasks()
        self.hwnd = self.user32.GetParent(root.winfo_id()) or root.winfo_id()
        x, y = self.restore_position()
        self.move(x, y)
        Thread(target=poll_positions, args=(self.book_events, self.book_stop), daemon=True).start()
        Thread(target=poll_price_alerts, args=(self.alert_events, self.alert_stop), daemon=True).start()
        root.after(100, self.update_quotes)

    def bind_drag(self, widget, name=None):
        widget.bind("<ButtonPress-1>", self.begin_drag)
        widget.bind("<B1-Motion>", self.move_drag)
        widget.bind("<ButtonRelease-1>", lambda event: self.end_drag(event, name))
        widget.bind("<Button-3>", lambda event: self.show_menu(event.x_root, event.y_root))

    def refresh_rows(self):
        for index, (name, labels) in enumerate(self.rows.items()):
            if self.enabled[name].get():
                for column, label in zip((0, 2, 4, 6), labels):
                    label.grid(row=index, column=column, sticky="e", pady=self.pixels(2))
                if self.show_kline.get():
                    labels[4].grid(row=index, column=8, sticky="e", pady=self.pixels(1))
                else:
                    labels[4].grid_remove()
            else:
                for label in labels:
                    label.grid_remove()
            # Hidden rows can still have an open position in the daily total.
            if name not in self.workers:
                feed, symbol, _ = SYMBOLS[name]
                stop = Event()
                self.workers[name] = stop
                Thread(target=poll_quotes, args=(name, feed, symbol, self.events, stop), daemon=True).start()
            wanted = self.enabled[name].get() and self.show_kline.get()
            if wanted and name not in self.kline_workers:
                feed, symbol, _ = SYMBOLS[name]
                stop = Event()
                self.kline_workers[name] = stop
                Thread(target=poll_candles, args=(name, feed, symbol, self.kline_interval, self.kline_events, stop),
                       daemon=True).start()
            elif not wanted and name in self.kline_workers:
                self.kline_workers.pop(name).set()

        self.root.update_idletasks()
        self.min_height = max(self.pixels(120), self.container.winfo_reqheight() + self.pixels(12))
        self.apply_size(self.width, self.height)
        self.grip.lift()

    def apply_size(self, width, height):
        self.width = max(self.pixels(340), self.container.winfo_reqwidth(), width)
        self.height = max(self.min_height, height)
        self.root.geometry(f"{self.width}x{self.height}")

    def toggle_history(self):
        self.expanded = not self.expanded
        self.body.pack_configure(expand=not self.expanded)
        if self.expanded:
            self.compact_height = self.height
            self.details.pack(fill="both", expand=True, pady=(self.pixels(4), 0))
            self.refresh_rows()
            class MonitorInfo(ctypes.Structure):
                _fields_ = [("size", ctypes.c_uint32), ("monitor", wintypes.RECT),
                            ("work", wintypes.RECT), ("flags", ctypes.c_uint32)]
            info = MonitorInfo()
            info.size = ctypes.sizeof(info)
            self.user32.MonitorFromWindow.restype = ctypes.c_void_p
            monitor = self.user32.MonitorFromWindow(ctypes.c_void_p(self.hwnd), 2)
            if self.user32.GetMonitorInfoW(ctypes.c_void_p(monitor), ctypes.byref(info)):
                y = self.root.winfo_rooty()
                new_y = max(info.work.top, min(y, info.work.bottom - self.height))
                if new_y != y:
                    self.restore_y = (new_y, y)
                    self.move(self.root.winfo_rootx(), new_y)
        else:
            self.details.pack_forget()
            self.height = self.compact_height
            self.refresh_rows()
            if self.restore_y and self.root.winfo_rooty() == self.restore_y[0]:
                self.move(self.root.winfo_rootx(), self.restore_y[1])
            self.restore_y = None
        self.render_records()

    def render_records(self):
        now = time.time() * 1000
        prefix = "▾" if self.expanded else "▸"
        lag = time.monotonic() - self.book_time
        fresh = self.book is not None and lag <= BOOK_KEEP
        start = midnight_ms()
        active = self.book[0] if fresh else {}
        marks = tuple((symbol, self.quotes.get(DISPLAY[symbol]),
                       display_quote_is_live(self.quotes.get(DISPLAY[symbol]), self.available.get(DISPLAY[symbol]), now))
                      for symbol in active)
        key = (self.expanded, start, self.book if fresh else None, int(lag) if fresh and lag > 20 else 0, marks)
        if key == self.record_render_key:
            return
        self.record_render_key = key
        blocks = []
        if fresh:
            positions, closed, capped = self.book
            trades = list(positions.values()) + [t for t in closed if exit_time(t) >= start]
            trades.sort(key=lambda t: (not bool(t.get("exit")), exit_time(t) if t.get("exit") else t["fill"]["timeMs"]), reverse=True)
            values = []
            for trade in trades:
                name = DISPLAY[trade["symbol"]]
                quote = self.quotes.get(name)
                value, mark, fee = trade_value(trade, quote, display_quote_is_live(quote, self.available.get(name), now))
                values.append(value)
                if self.expanded:
                    rounded = round(value, 2) if value is not None else None
                    kind = "win" if rounded and rounded > 0 else "loss" if rounded and rounded < 0 else "flat"
                    blocks.append((detail_text(trade, value, mark, fee), kind))
            wins = sum(v > 0 for v in values if v is not None)
            if capped:
                summary = "记录超出接口上限，合计待核对"
            elif None in values:
                summary = f"{len(trades)} 单  ·  盈利待定  ·  总盈亏待报价"
            else:
                summary = f"{len(trades)} 单  ·  盈利 {wins} 单  ·  合计 ${sum(values):+,.2f}"
            if lag > 20:
                summary += f"  ·  {int(lag)} 秒前"
            if self.expanded and trades:
                blocks.append(("按北京时间统计今日平仓及全部当前持仓。合计按 1 USDT = 1 USD 估算。", "note"))
        else:
            summary = "待同步"
        self.history_button.configure(text=f"{prefix} 今日记录   {summary}")
        if self.expanded:
            content = blocks or [("今日暂无交易" if fresh else "正在同步 VPS 账本…", "note")]
            if content != self.detail_content:
                scroll = self.detail_text.yview()[0]
                self.detail_text.configure(state="normal")
                self.detail_text.delete("1.0", "end")
                for index, (block, kind) in enumerate(content):
                    for number, line in enumerate(block.split("\n")):
                        tags = ("bg_" + kind, "head_" + kind) if number == 0 else ("bg_" + kind,)
                        self.detail_text.insert("end", line + "\n", tags)
                    if index < len(content) - 1:
                        self.detail_text.insert("end", "\n")
                self.detail_text.configure(state="disabled")
                self.detail_text.yview_moveto(scroll)
                self.detail_content = content

    def pixels(self, pixels):
        return max(1, round(pixels * self.ui_scale)) if pixels else 0

    def set_ui_scale(self, scale):
        self.ui_scale = scale
        px = self.pixels
        for font, size in self.font_sizes:
            font.configure(size=-max(1, round(size * scale)))
        self.container.configure(padx=px(12), pady=px(9), highlightthickness=px(1))
        self.history_button.configure(padx=px(1), pady=px(2))
        self.history_button.pack_configure(pady=(px(4), 0))
        if self.expanded:
            self.details.pack_configure(pady=(px(4), 0))
        self.grip.configure(padx=px(1))
        self.scrollbar.configure(width=px(14))
        for kind in self.record_kinds:
            self.detail_text.tag_configure("bg_" + kind, lmargin1=px(6), lmargin2=px(6))
        for column, minimum in enumerate(self.column_widths):
            self.body.columnconfigure(column, minsize=px(minimum))
        self.kline_size = tuple(px(value) for value in self.base_kline_size)
        self.kline_drawn.clear()
        for name, labels in self.rows.items():
            for label in labels[:4]:
                label.configure(padx=px(1))
                if label.winfo_manager():
                    label.grid_configure(pady=px(2))
            chart = labels[4]
            chart.configure(width=self.kline_size[0], height=self.kline_size[1])
            if chart.winfo_manager():
                chart.grid_configure(pady=px(1))
                live = display_quote_is_live(self.quotes.get(name), self.available.get(name), time.time() * 1000)
                self.draw_kline(name, chart, None, live)
        self.root.update_idletasks()
        self.min_height = max(px(120), self.container.winfo_reqheight() + px(12))

    def begin_resize(self, event):
        compact = self.compact_height if self.expanded else self.height
        self.resize_start = (event.x_root, event.y_root, self.width, self.height, self.ui_scale, compact)

    def resize(self, event):
        if self.resize_start is None:
            return
        self.resize_point = (event.x_root, event.y_root)
        if self.resize_job is None:
            self.resize_job = self.root.after(25, self.apply_resize)

    def apply_resize(self):
        self.resize_job = None
        if self.resize_start is None or self.resize_point is None:
            return
        turn_x, turn_y = self.resize_point
        self.resize_point = None
        x, y, width, height, start_scale, compact = self.resize_start
        delta = max(((turn_x - x) / width, (turn_y - y) / height), key=abs)
        scale = max(0.5, min(3.0, start_scale * (1 + delta)))
        ratio = scale / start_scale
        if scale != self.ui_scale:
            self.set_ui_scale(scale)
        if self.expanded:
            self.compact_height = round(compact * ratio)
        self.apply_size(round(width * ratio), round(height * ratio))

    def end_resize(self, _):
        if self.resize_job is not None:
            self.root.after_cancel(self.resize_job)
            self.apply_resize()
        self.resize_start = None
        self.save()

    def show_menu(self, x, y):
        menu = tk.Menu(self.root, tearoff=False, bg="#171c22", fg=TEXT, font=self.menu_font)
        for name, variable in self.enabled.items():
            menu.add_checkbutton(label=name, variable=variable, command=lambda name=name: self.toggle_symbol(name))
        menu.add_separator()
        menu.add_checkbutton(label="显示K线", variable=self.show_kline, command=self.toggle_kline)
        interval = tk.StringVar(value=self.kline_interval)
        for key in KLINE_INTERVALS:
            menu.add_radiobutton(label=f"K线周期 {key}", value=key, variable=interval,
                                 command=lambda key=key: self.set_interval(key))
        menu.add_separator()
        menu.add_checkbutton(label="始终置顶", variable=self.topmost, command=self.toggle_topmost)
        menu.add_command(label="关闭悬浮窗", command=self.close)
        try:
            menu.tk_popup(x, y)
        finally:
            menu.grab_release()

    def toggle_symbol(self, name):
        if not any(variable.get() for variable in self.enabled.values()):
            self.enabled[name].set(True)
        self.refresh_rows()
        self.save()

    def toggle_kline(self):
        self.refresh_rows()
        self.save()

    def set_interval(self, key):
        if key == self.kline_interval:
            return
        self.kline_interval = key
        for stop in self.kline_workers.values():
            stop.set()
        self.kline_workers.clear()
        self.klines.clear()
        self.kline_drawn.clear()
        for name, labels in self.rows.items():
            labels[4].delete("all")
        self.refresh_rows()
        self.save()

    def draw_kline(self, name, chart, quote, live):
        bars = self.klines.get(name)
        if not bars:
            return
        if quote is not None:
            apply_tick(bars, quote.price, quote.time_ms / 1000, KLINE_INTERVALS[self.kline_interval])
        bars = bars[-KLINE_BARS:]
        key = (tuple(tuple(bar) for bar in bars), live)
        if self.kline_drawn.get(name) == key:
            return
        self.kline_drawn[name] = key
        chart.delete("all")
        width, height = self.kline_size
        high = max(bar[2] for bar in bars)
        low = min(bar[3] for bar in bars)
        span = high - low or abs(high) * 1e-6 or 1
        scale = self.ui_scale
        pad = 1.5 * scale
        y = lambda price: pad + (high - price) / span * (height - 2 * pad)
        bar_width = KLINE_BAR_PX * scale
        x0 = width - len(bars) * bar_width
        for index, (_, o, h, l, c) in enumerate(bars):
            color = (GREEN if c >= o else RED) if live else STALE
            left = x0 + index * bar_width
            mid = left + 2 * scale
            chart.create_line(mid, y(h), mid, y(l) + scale, fill=color, width=scale)
            top, bottom = sorted((y(o), y(c)))
            chart.create_rectangle(left + 0.5 * scale, top, left + 3.5 * scale,
                                   max(bottom, top + scale), fill=color, outline="")

    def toggle_topmost(self):
        self.root.attributes("-topmost", self.topmost.get())
        self.save()

    def acknowledge_visible_charts(self):
        hwnd, title = foreground_window(self.user32)
        active = chart_title_symbol(title)
        if active:
            self.flash.acknowledge(active)
        # A split layout has a generic outer title. Only query Edge when alerts need it.
        split = title.startswith("K线工坊 · 专业行情图表") and title.endswith("Microsoft Edge")
        try:
            checked, pending, visible = self.pane_results.get_nowait()
        except Empty:
            pass
        else:
            self.pane_check_running = False
            if split and hwnd == checked:
                for name in visible:
                    if name in pending and self.flash.pending.get(name) == pending[name]:
                        self.flash.acknowledge(name)
        if not self.flash.pending or not split:
            self.next_pane_check = 0.0
            return
        if self.pane_check_running or self.edge_busy or time.monotonic() < self.next_pane_check:
            return
        origin = chart_origin(self.settings.get("chart_origin"))
        if not origin:
            return
        self.pane_check_running = True
        self.next_pane_check = time.monotonic() + 3
        snapshot = self.flash.pending.copy()

        def inspect():
            self.pane_results.put((hwnd, snapshot, visible_edge_symbols(hwnd, origin)))

        Thread(target=inspect, daemon=True).start()

    def update_alerts(self):
        try:
            while True:
                self.flash.ingest(self.alert_events.get_nowait())
        except Empty:
            pass
        # A chart already in the foreground also counts when a new alert arrives.
        if self.flash.pending or self.pane_check_running:
            self.acknowledge_visible_charts()
        lit = int(time.monotonic() / .6) % 2 == 0
        for name, labels in self.rows.items():
            entry = self.flash.pending.get(name)
            background = ALERT_BACKGROUNDS[entry[0]] if entry and lit else BASE
            if background != self.alert_backgrounds.get(name, BASE):
                for label in labels:
                    label.configure(bg=background)
                self.alert_backgrounds[name] = background

    def update_quotes(self):
        self.poll_edge_switch()
        self.update_alerts()
        try:
            while True:
                name, stop, quote = self.events.get_nowait()
                if self.workers.get(name) is not stop:
                    continue
                if quote is None:
                    self.available[name] = False
                    continue
                previous = self.quotes.get(name)
                if previous is None or quote.time_ms >= previous.time_ms:
                    self.quotes[name] = quote
                    self.available[name] = True
        except Empty:
            pass

        try:
            while True:
                stamp, data = self.book_events.get_nowait()
                # A failed poll must not wipe what is shown: keep the last good ledger.
                if data is not None:
                    self.book_time, self.book = stamp, data
        except Empty:
            pass
        try:
            while True:
                name, stop, bars = self.kline_events.get_nowait()
                if self.kline_workers.get(name) is stop:
                    self.klines[name] = [list(bar) for bar in bars]
        except Empty:
            pass
        positions = self.book[0] if self.book and time.monotonic() - self.book_time <= BOOK_KEEP else None
        now = time.time() * 1000
        for name, labels in self.rows.items():
            if name not in self.workers:
                continue
            quote = self.quotes.get(name)
            live = display_quote_is_live(quote, self.available.get(name), now)
            price_text, change_text, change_color = "—", "—", MUTED
            if quote is not None:
                price, change = quote.price, quote.change
                price_text = f"{price:,.{SYMBOLS[name][2]}f}"
                if change is not None:
                    rounded = round(change, 2) or 0.0
                    change_text = f"{rounded:+.2f}%" if rounded else "0.00%"
                    change_color = GREEN if rounded > 0 else RED if rounded < 0 else MUTED
            symbol = SYMBOLS[name][1]
            if positions is None:
                amount, color = "待同步", STALE
            elif symbol in positions:
                value, _, _ = trade_value(positions[symbol], quote, live)
                amount, color = amount_text(value, currency_of(symbol))
            else:
                amount, color = "—", MUTED
            cells = ((name, TEXT if live else STALE), (price_text, PRICE if live else STALE),
                     (change_text, change_color if live else STALE), (amount, color))
            previous_cells = self.row_rendered.get(name, (None,) * 4)
            for label, cell, previous in zip(labels[:4], cells, previous_cells):
                if cell != previous:
                    label.configure(text=cell[0], fg=cell[1])
            self.row_rendered[name] = cells
            if self.show_kline.get() and self.enabled[name].get():
                self.draw_kline(name, labels[4], quote, bool(live))
        if self.container.winfo_reqwidth() > self.width:
            self.apply_size(self.width, self.height)
        self.render_records()
        self.root.after(200, self.update_quotes)

    def move(self, x, y):
        self.user32.SetWindowPos(self.hwnd, None, x, y, 0, 0, 0x15)

    def restore_position(self):
        screen = self.root.winfo_screenwidth()
        default = (max(0, screen - self.width - 40), 120)
        saved = self.settings.get("position")
        if not isinstance(saved, list) or len(saved) != 2 or not all(type(p) is int for p in saved):
            return default
        x, y = saved
        margin = 28
        screen_x = self.user32.GetSystemMetrics(76)
        screen_y = self.user32.GetSystemMetrics(77)
        screen_width = self.user32.GetSystemMetrics(78)
        screen_height = self.user32.GetSystemMetrics(79)
        if screen_x <= x <= screen_x + screen_width - margin and screen_y <= y <= screen_y + screen_height - margin:
            return x, y
        return default

    def begin_drag(self, event):
        self.drag_start = (event.x_root, event.y_root)
        self.drag = (event.x_root - self.root.winfo_rootx(), event.y_root - self.root.winfo_rooty())
        self.drag_moved = False

    def move_drag(self, event):
        if self.drag is None:
            return
        distance = max(abs(event.x_root - self.drag_start[0]), abs(event.y_root - self.drag_start[1]))
        if self.drag_moved or distance >= 5:
            self.drag_moved = True
            self.move(event.x_root - self.drag[0], event.y_root - self.drag[1])

    def end_drag(self, event, name):
        if self.drag is None:
            return
        self.move_drag(event)
        self.drag = None
        if self.drag_moved:
            self.save()
        elif name is not None:
            origin = chart_origin(self.settings.get("chart_origin"))
            if not origin:
                value = simpledialog.askstring(
                    "设置图表地址", "请输入 K 线工坊的 HTTPS 站点地址，例如 https://example.com",
                    parent=self.root,
                )
                if value is None:
                    return
                origin = chart_origin(value)
                if not origin:
                    messagebox.showerror("地址无效", "请仅输入 HTTPS 站点地址，不含路径、登录信息或参数。", parent=self.root)
                    return
                self.settings["chart_origin"] = origin
                self.save()
            self.edge_pending = (name, origin)
            self.start_edge_switch()

    def start_edge_switch(self):
        if self.edge_busy or self.edge_pending is None:
            return
        name, origin = self.edge_pending
        self.edge_pending = None
        self.edge_busy = True

        def switch():
            try:
                code = select_edge_chart(SYMBOLS[name][1], origin)
            except OSError:
                code = 2
            self.edge_results.put((name, origin, code))

        Thread(target=switch, daemon=True).start()

    def poll_edge_switch(self):
        try:
            name, origin, code = self.edge_results.get_nowait()
        except Empty:
            return
        self.edge_busy = False
        if code == 3 and time.monotonic() - self.last_edge_open >= 8:
            try:
                os.startfile("microsoft-edge:" + origin + "/live.html?symbol=" + SYMBOLS[name][1])
            except OSError:
                pass
            else:
                self.last_edge_open = time.monotonic()
                code = 0
        if code == 0:
            self.flash.acknowledge(name)
        self.start_edge_switch()

    def save(self):
        settings = {
            "position": [self.root.winfo_rootx(), self.root.winfo_rooty()],
            "topmost": self.topmost.get(),
            "chart_origin": chart_origin(self.settings.get("chart_origin")),
            "us500_added": True,
            "symbols": [name for name in SYMBOLS if self.enabled[name].get()],
            "width": self.width,
            "ui_scale": self.ui_scale,
            "height": self.compact_height if self.expanded else self.height,
            "native_pixels": True,
            "show_kline": self.show_kline.get(),
            "kline_interval": self.kline_interval,
        }
        try:
            temp = PATH.with_suffix(".tmp")
            temp.write_text(json.dumps(settings), encoding="utf-8")
            os.replace(temp, PATH)
        except OSError:
            pass

    def close(self):
        self.save()
        self.book_stop.set()
        self.alert_stop.set()
        for stop in (*self.workers.values(), *self.kline_workers.values()):
            stop.set()
        self.root.destroy()


def main():
    kernel32 = ctypes.windll.kernel32
    kernel32.CreateMutexW.argtypes = (ctypes.c_void_p, ctypes.c_int, ctypes.c_wchar_p)
    kernel32.CreateMutexW.restype = ctypes.c_void_p
    handle = kernel32.CreateMutexW(None, False, r"Local\KlineQuoteWindow")
    if handle and kernel32.GetLastError() == 183:
        return
    enable_native_pixels()
    root = tk.Tk()
    QuoteWindow(root)
    root.mainloop()


if __name__ == "__main__":
    main()
