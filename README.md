# K线工坊 Windows 行情悬浮窗

显示 USTEC、XAUUSD、XAGUSD、BTCUSDT.P、ETHUSDT.P 的最新价、涨跌幅和模拟持仓盈亏。展开「今日记录」可查看当日已平仓交易及当前持仓。窗口只读行情、模拟账本和价格警报，不提交交易。

- 拖动窗口边缘调整大小，文字和右侧迷你 K 线随窗口缩放。短暂的报价请求失败会保留最近的有效报价。
- 价格警报向上触发时标的闪绿，向下触发时闪红。点击标的可用 Edge 打开对应的实时图表并停止闪动。切到能识别标的的 Edge 图表窗口也会停止闪动。

## 安装

1. 准备 Windows、带 Tkinter 的 Python 3.10 或更新版本、Git 和 OpenSSH Client。无需 pip 安装其他库。
2. 克隆本分支，或下载本分支 ZIP。把 `quote_window.py` 复制到 `%LOCALAPPDATA%\KlineQuoteWindow`。已有安装请先备份原脚本和设置。程序启动后会在脚本旁边保存自己的 `settings.json`。
3. 在本机建立 SSH 本地端口转发，使用管理员给此电脑配置的 SSH 账户、主机或 SSH 别名。下面的 `YOUR_SSH_HOST` 请替换成它。已有可用的 8770 或 8769 行情转发可直接复用。

```powershell
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:8770:127.0.0.1:4174 YOUR_SSH_HOST
```

4. 新开 PowerShell 启动悬浮窗。SSH 转发需保持运行。

```powershell
$quoteApp = Join-Path $env:LOCALAPPDATA 'KlineQuoteWindow\quote_window.py'
py -3 $quoteApp
```

日常启动可用同一套 Python 安装里的 `pythonw.exe` 创建桌面快捷方式以隐藏控制台。

## 图表地址与升级

首次点击标的时，输入自己的 K 线工坊 HTTPS 站点地址，例如 https://example.com 。只填站点根地址，不含路径、PIN 或查询参数。程序会在本机 settings.json 记住 chart_origin，之后通过 Edge 打开该站点的 /live.html 实时图表。取消输入不影响行情显示。要更换地址，请先退出悬浮窗，再修改或移除该字段。

更新时先退出悬浮窗并备份旧脚本，只替换 quote_window.py。保留 settings.json 和 alert-state.json，后者记录已看到和待确认的警报。两者均为本机文件，请勿提交到 GitHub。

## 验证

依次检查本机转发的四个只读接口，确认返回 JSON，再检查窗口能显示五个品种、展开「今日记录」并读取模拟账本。遇到休市，以服务器的实际连接与报价时间为准。

- `http://127.0.0.1:8770/api/mt5-ustec/status?symbol=USTEC`
- `http://127.0.0.1:8770/api/bybit/status?symbol=BTCUSDT`
- `http://127.0.0.1:8770/api/paper-trades/open`
- `http://127.0.0.1:8770/api/price-alerts`

如果本机另有 8768 端口的 MT5 行情桥，悬浮窗会优先尝试它。没有行情桥的电脑可以只使用 SSH 转发。保持转发监听在 `127.0.0.1`。
