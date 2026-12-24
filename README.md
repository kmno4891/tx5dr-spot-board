# tx5dr-spot-board

TX-5DR 的 DX 报点插件。把 DX Cluster、RBN 和 PSK Reporter 的报点收进一个面板，再对照本地日志标出还没通联过的 DXCC 实体和新波段，点一行就能让电台切到那个频率。

## 功能

- 未通 DXCC 页：只列日志里没出现过的实体，按最近报点时间排序，每个实体展开最多 6 条报点。
- 全部报点页：显示所有报点，带「新 DXCC」「新波段」「已通」标记；可按波段、模式筛选，也可只显示新目标。模式筛选固定提供 CW / SSB / FT8 / FT4 / RTTY，再补上当前报点里出现的其他模式。
- 面板标题栏有「隐藏」按钮，点击后主区面板收起，把右侧空间让出来；工具栏的 DX 报点图标（`radio-control-toolbar`）弹窗会按当前状态显示「开启 DX 报点面板」或「关闭 DX 报点面板」，点击即可切换。插件重载或重启后恢复显示（隐藏状态不持久）。
- 工具栏有呼号搜索框，按子串匹配（不区分大小写），与波段、模式、「只看新目标」叠加生效。
- 顶部有刷新倒计时，可选 5 / 15 / 30 / 60 秒（默认 15 秒）；鼠标停在报点列表上时自动暂停刷新，移开后重新计时，避免点选时行位置跳动。
- 每条报点右侧有一个「查」下拉，选择 QRZ、HamQTH、Club Log、eQSL 后通过 `window.tx5dr.openExternal` 交给系统浏览器打开，不影响当前电台频率。iframe 内普通 `target=_blank` 在 TX-5DR 里会被拦，所以不能靠默认跳转；四个站收进下拉是为了不让面板横向溢出。
- 点击报点行通过 `radioCommands.submit({ type: 'set-frequency' })` 切频，不改变工作模式。
- 面板顶部和底部分别显示日志统计（QSO 数、已通 DXCC 数）和各报点源的连接状态。

## 数据源

| 来源 | 连接 | 说明 |
| --- | --- | --- |
| DX / SSB 集群 | 内置 8 个公开节点（ng3k 目录，2026-07-31 版），保持 2 个在线 | 断线后 30 秒重试；在线但 5 分钟无数据会跳过该节点 12 小时。可在设置里换成自己的节点，登录后发 `SET/SKIMMER` |
| RBN | `telnet.reversebeacon.net:7000`（CW）、`:7001`（数字） | 两条连接同时保持，登录名用本台呼号 |
| PSK Reporter | `mqtt.pskreporter.info:1883` | 匿名 MQTT 3.1.1。订阅两类主题：`pskr/filter/v2/+/+/+/<本台呼号>/#`（本台收到的信号），以及附近网格作为接收方的报点。默认 300 km 内约 154 条主题 |

PSK Reporter 的报点频率取自 MQTT 负载里的 `f` 字段；没有该字段时退回波段中心频率。模式优先取负载里的模式名，其次是主题里的模式段。`PHONE`、`USB`、`LSB` 统一归到 `SSB`。

## 未通判定

读取当前呼号在 TX-5DR 里的日志（`queryQSOs`），统计已通 DXCC 集合和各波段已通 DXCC 集合，然后对每条报点计算：

- `newDxcc`：实体不在已通集合里。
- `newBand`：实体通过，但当前波段没通联记录。
- 日志还没读完或读取失败时，不把报点标成未通，面板顶部会显示日志状态。

呼号归属优先用宿主 `@tx5dr/core` 的 `getCallsignInfo` 解析，PSK Reporter 主题里的实体编号作为补充。

## 安装

把整个目录放到 TX-5DR 插件目录下的 `tx5dr-spot-board`：

```
%LOCALAPPDATA%\TX-5DR\plugins\tx5dr-spot-board\
  plugin.js
  ui\
```

然后在 TX-5DR 插件页扫描并启用，或重启程序。面板出现在右侧主区（`main-right`），标题是「DX 报点」。目录结构：

```
tx5dr-spot-board/
  plugin.js
  ui/board.html
  ui/board.css
  ui/board.js
```

## 设置

| 键 | 默认值 | 范围 | 说明 |
| --- | --- | --- | --- |
| `myCall` | 空 | | 本台呼号，用于集群 / RBN 登录、日志读取和 PSK Reporter 订阅 |
| `myGrid` | 空 | | Maidenhead 网格，用于 PSK Reporter 周边订阅；格式错误会忽略 |
| `clusterEnabled` | `true` | | 启用 DX / SSB 集群 |
| `clusterCustom` | 空 | | 自定义节点，格式 `host:port`，空格或逗号分隔；留空用内置 8 个 |
| `rbnEnabled` | `true` | | 启用 RBN |
| `pskrEnabled` | `true` | | 启用 PSK Reporter MQTT |
| `pskrRadiusKm` | `300` | 50–800 | 周边网格订阅半径 |
| `spotTtlMinutes` | `30` | 5–180 | 报点保留时长 |
| `maxSpots` | `300` | 50–1000 | 报点池上限；面板按此值截断，小于 100 时按 100 条给 |

未填呼号时插件仍会加载，但集群、RBN 和日志判定不会启动，日志里会有一条提示。

## 权限

- `network`：连接集群、RBN 和 PSK Reporter。
- `logbook:read`：读取本地日志统计已通 DXCC。
- `radio:control`：点击报点后切频。

## 已知限制

- 报点按 `呼号|波段` 去重，同一呼号同一波段只保留最新一条，模式以最新一条为准；短时间内同台在不同模式出现会被合并。
- 集群节点列表会过时，连不上时优先检查网络，或在设置里换节点。
- PSK Reporter 订阅量大时消息处理跟不上会丢帧，`seen` 表按序列号去重，保留 1 分钟。
- 未在 Linux / macOS 上测试，只在 Windows + TX-5DR `1.1.1-nightly.202612201506`（插件 API 2.6+）验证过。
- 点击 QSY 只改频率，模式与功率需要手动设置。

## 许可

MIT。
