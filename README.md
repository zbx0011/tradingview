# K线工坊 Windows 行情悬浮窗

显示 USTEC、US500、XAUUSD、XAGUSD、BTCUSDT.P、ETHUSDT.P 的最新价、涨跌幅和模拟持仓盈亏。展开「今日记录」可查看当日已平仓交易及当前持仓。窗口只读行情、模拟账本和价格警报，不提交交易。

- 拖动窗口边缘调整大小，文字和右侧迷你 K 线随窗口缩放。短暂的报价请求失败会保留最近的有效报价。
- 价格警报向上触发时标的闪绿，向下触发时闪红。点击标的会切到 Edge 已打开的 K 线工坊网页版主图表，在原标签页切换品种并停止闪动。没有找到 K 线工坊标签页时，会打开该品种的轻量实时图表。前台实时图表已经显示该标的时，新警报也会自动停闪。
- 分屏时，悬浮窗会检查当前 Edge 标签页里可见的实时子图。点击已显示的品种会优先复用对应子图。点击其他品种时，先切换一个实时子图，其他子图是否跟随由网页的「商品代码」同步开关决定。

## 安装

1. 准备 Windows、带 Tkinter 的 Python 3.10 或更新版本、Git 和 OpenSSH Client。无需 pip 安装其他库。
2. 克隆本分支，或下载本分支 ZIP。将 `quote_window.py` 和 `Switch-KlineEdgeTab.ps1` 一起复制到 `%LOCALAPPDATA%\KlineQuoteWindow`。已有安装请先备份原脚本和设置。程序启动后会在脚本旁边保存自己的 `settings.json`。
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

新电脑首次使用时，先点击任一标的，输入自己的 K 线工坊 HTTPS 站点地址，例如 https://example.com 。只填站点根地址，不含路径、PIN 或查询参数。程序会在本机 settings.json 记住 chart_origin，分屏自动停闪和切换都会使用这个地址。程序会查找该站点在 Edge 中已打开的网页版主图表（站点首页 /）。标签页存在但暂时无法切换时，可先检查首页图表是否加载完成，再点悬浮窗。取消输入不影响行情显示。要更换地址，请先退出悬浮窗，再修改或移除该字段。

更新时先退出悬浮窗并备份旧脚本，把 `quote_window.py` 和 `Switch-KlineEdgeTab.ps1` 放进同一个安装目录，再启动悬浮窗。保留 `settings.json` 和 `alert-state.json`，后者记录已看到和待确认的警报。两者均为本机文件，请勿提交到 GitHub。标签页切换使用 Windows 自带的 PowerShell，无需安装 Edge 扩展。首次升级会自动添加 US500，之后可以在右键菜单中隐藏。

## 验证

在 Edge 打开并登录网页版首页，先后点击悬浮窗上的不同品种。确认 Edge 在同一个标签页切换品种，标签页数量不增加。打开三分屏，开启「商品代码」同步，依次点击 USTEC、US500 和 USTEC，检查各格能同步切换。

依次检查本机转发的四个只读接口，确认返回 JSON，再检查窗口能显示六个品种、展开「今日记录」并读取模拟账本。遇到休市，以服务器的实际连接与报价时间为准。

- `http://127.0.0.1:8770/api/mt5-ustec/status?symbol=USTEC`
- `http://127.0.0.1:8770/api/bybit/status?symbol=BTCUSDT`
- `http://127.0.0.1:8770/api/paper-trades/open`
- `http://127.0.0.1:8770/api/price-alerts`

如果本机另有 8768 端口的 MT5 行情桥，悬浮窗会优先尝试它。没有行情桥的电脑可以只使用 SSH 转发。保持转发监听在 `127.0.0.1`。
