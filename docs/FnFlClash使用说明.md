# FnFlClash · 飞牛 fnOS 原生代理客户端

> 应用中心与桌面上显示的名字是 **FnFlClash**，内核仍是 mihomo（Clash Meta）。

## 为什么是这个形态

FlClash 是 Flutter 原生 GUI，依赖 Rust FFI（`rust_api`）和 Go FFI（`core/Clash.Meta`），浏览器跑不了这些原生插件，**所以 FlClash 的 GUI 无法直接编译成网页**。

能做的是：用 FlClash 的同一个内核（mihomo / Clash.Meta，源码 `.gitmodules` 里的 `core/Clash.Meta` 子模块）+ Web 面板，并参照飞牛「代码编辑器」的方式，做成一个点开图标就用的网页应用。

## 产物

- `mihomo-web/fnflclash.fpk` — 25 MB，fnpack 1.3.4 `--nosign` 本地调试包
- `mihomo-web/` — 完整可重建工程

## 架构（本版改为飞牛统一网关，不暴露端口）

```
飞牛桌面图标
  → /app/fnflclash/ui/            (统一网关，走飞牛登录态)
  → ${TRIM_APPDEST}/app.sock   (Node.js 反向代理监听 Unix socket)
  → 127.0.0.1:9090             (mihomo external-controller + 面板)
```

- 内核：mihomo v1.19.34 linux-amd64-compatible（静态二进制，61,948,030 字节，SHA-256 前缀 `5b6644c487e5dffae86b0e0e9bb5cec4`）
- 面板：**运行在浏览器里的 Web 界面**（`app/flclash-ui/`，原生 HTML/CSS/JS 零依赖），FnFlClash 内核是 mihomo（Clash Meta），与 FlClash 同一个内核；界面按官方 `snapshots/preview.png` 和 `lib/views/dashboard/` 的组件结构实现：
  - 左侧栏：Dashboard / Proxies / Profiles / Live connections / 日志 / Tools
  - 概览页：状态大卡（IP + 质量标签 + 运行时间 + 圆形按钮）、上传/下载双卡（带蓝色迷你曲线 + 峰值）、出站模式胶囊（Rule/Global/Direct）、开关条、Intranet IP/Profile/Service status/Memory 四小卡、Live connections 表格 + Proxy group 列表
  - 代理页：**按 FlClash 原版结构重做**（对齐 `lib/views/proxies/`）
    - 顶栏三个按钮：搜索、⚡ 测速当前组、⋮ 显示设置（排序 / 布局 / 隐藏超时节点）
    - 标签只列真实策略组，`GLOBAL` 不出现（它是内核的全局选择器，原版也不列）
    - 卡片两行：名称（最多两行）+ 左侧「类型(当前节点)」、右侧延迟
    - 没测过的节点延迟位置显示 ⚡，点它只测这一个；点卡片其它位置则切换节点
    - 延迟配色与原版一致：<600ms 绿，≥600ms 橙，失败/超时 红
  - 配置页：订阅 providers 列表、更新订阅
  - 连接页 / 日志页 / 工具页
    - 工具页顶部「版本信息」：应用版本（蓝色链接 → 本项目仓库）与内核版本（蓝色链接 → mihomo 仓库）、网关入口、更新说明。应用版本读包内 `manifest`，内核版本读内核 `/version`，都读不到时显示「—」，不编造
  - 调用 mihomo 同一套 API（`/proxies`、`/group`、`/connections`、`/traffic` WS、`/logs` WS、`/configs`、`/providers/proxies` 等），全部走 `/app/fnflclash` 网关前缀
- 网关代理：`gateway-proxy.js`（Node.js 内置模块，无第三方依赖），剥掉 `/app/fnflclash` 前缀转发 HTTP 和 WebSocket
- Node.js 来自飞牛运行时依赖 `nodejs_v22`（manifest 里 `install_dep_apps=nodejs_v22`）

## 安装与使用

1. 卸载之前的 flclash / 旧版 mihomo
2. 应用中心 → 设置 → 手动安装应用 → 选 `fnflclash.fpk`
3. 首次安装会自动拉起 `nodejs_v22` 运行时依赖
4. 桌面出现 **FnFlClash** 图标，点开即走飞牛登录态打开面板，无需手动填后端地址、无需暴露 9090 端口
5. 面板里导入你的订阅/配置即可

代理端口（局域网直连用）：

- `7890` — HTTP 代理
- `7891` — SOCKS 代理

外控 API 已绑定 `127.0.0.1`，只通过统一网关访问，不再暴露到局域网。

配置持久化在 `${TRIM_PKGVAR}/config.yaml`，升级不丢；面板文件复制到 `${TRIM_PKGVAR}/dashboard`（mihomo 要求 external-ui 在 home 目录内）。

## 仪表盘各字段的数据来源

原版 FlClash 装在本机，能直接读到系统代理状态、公网 IP、进程内存。NAS 版没有这些，所以要么由 NAS 侧的网关代理补，要么如实标注不可用——不拿假数据充数。

| 卡片 | 显示什么 | 数据来源 |
| --- | --- | --- |
| 出口 IP（大号） | 真实的公网出口 IP | 由 **NAS 进程**请求 IP 查询服务（`/_panel/ip`），不是浏览器请求 |
| 国家码（CN） | 出口 IP 的国家 | 同上 |
| 住宅 / 机房 | IP 类型 | 同上（ip-api 的 `hosting` 字段） |
| 质量 优/良/差 | 连通质量 | 当前节点测 GitHub / Google 的往返延迟，<300ms 优、<800ms 良 |
| 组织 | 运营商 | 同上 IP 来源的 `org` 字段 |
| 运行时长 | 本次开启代理持续了多久 | 点启动后开始计时（记在浏览器 localStorage，刷新不丢）；**未启动时一律显示「—」**，不会拿内核 uptime 冒充 |
| GitHub / Google（服务状态） | 成功显示 `xxx ms`，失败显示「超时」 | **由网关进程直接发 HTTPS 请求**测往返（走代理端口，复用 IP 探测那条通道）。仅在代理启动后探测，未启动显示「未启动」，20 秒节流一次 |
| 内存信息 | 内核真实内存占用 | 网关代理读 `/proc/<mihomo pid>/status` 的 VmRSS |
| 配置 | 订阅名、更新时间、剩余天数、「36% 已用」+「已用 / 总量」+ 波浪进度条 | `/_panel/providers` 取 config.yaml 里的订阅名，`/providers/proxies/{name}` 取 `subscriptionInfo`（`Upload`/`Download`/`Total`/`Expire`）与 `updatedAt` |
| 配置（无流量信息时） | 代理组 / 节点 / 规则 三项统计 | 组与节点数来自 `/proxies`（有 `all` 的是组），规则数来自 `/rules` |
| 策略组 | 组数量徽标 + 每个组的「图标 / 组名 / 当前节点」 | `/group`；当前节点沿 `now` 递归钻到底（PROXY → 自动选择 → 香港01） |

**配置卡为什么有两种形态**：跟原版一致——订阅如果回传了流量信息（`Subscription-Userinfo`），就显示「已用 / 总量」加一条波浪进度条；没回传就换成「代理组 / 节点 / 规则」三个数字。这样卡片在任何订阅上都有信息，不会空一块。

**为什么服务状态要等启动后才测**：代理没起来时 NAS 本来就走直连，这时候测 Google/GitHub 大概率超时，但那是"还没开始"而不是"节点坏了"。所以在启动前两行固定显示「未启动」+ 灰点，点下启动按钮并确认生效后才开始探测；探测失败才显示「超时」+ 红点，成功显示 `xxx ms` + 绿点。

**启动按钮**：蓝色圆形主按钮，未运行时是白色圆角**三角播放键**，点击后变白色**方块停止键**，两态都保持蓝色（原版就是这样，靠图标区分而不是靠变灰）。点击过程会转圈、状态标签变「启动中…／关闭中…」、状态点变橙，等内核真正把 TUN 设备建好（或删掉）后再落定，不会出现"点了没反应"或"按钮跳来跳去"。失败会明确提示并回到原状态。

**关键点：出口 IP 由 NAS 发出请求，而且走的是 mihomo 的代理端口。** 如果由浏览器请求，拿到的是你电脑的出口 IP，没有意义。走 NAS 才能反映真实情况——**开着代理时显示的就是代理出口 IP**，关掉代理则显示 NAS 自己的宽带 IP。

为什么不直接让 NAS 直连查询：TUN 开启后 NAS 的出站会被内核接管，Node 进程的域名解析可能被 fake-ip 干扰，直连查询经常超时（这正是"开了代理反而不显示 IP"的原因）。改成把请求发到 `127.0.0.1:7890`（端口从 `config.yaml` 的 `mixed-port` / `port` 读出），由 mihomo 自己解析和转发，稳定且拿到的就是代理出口。代理不通时自动回落直连。

IP 探测是**两步式**，因为 NAS 在国内、国外接口不一定通：

1. 先用 `http://ip.3322.net`（国内可达，返回裸 IP）把 **IP 本身**拿到
2. 再尽力用 `ip-api.com` 补充国家/城市/运营商/住宅或机房。**补不到也只影响这些附加信息，IP 照常显示**

如果第一步也不通，会依次降级到 `ip-api.com` 和 `api.ip.sb`（需要 NAS 能访问国外网络）。

### 服务状态的延迟是真 ping

不是调内核的 `/proxies/{name}/delay`，而是由网关进程（Node）对 `www.google.com` / `github.com` 发起真实的 HTTPS 请求，量从建立连接到收到第一个响应字节的时间。

改用这种方式的原因：

- 内核那条 delay 接口要传"节点名"，而策略组常常是嵌套的（`PROXY → GLOBAL → 节点`），`group.now` 拿到的是组名，对组调 delay 必然失败，表现就是"代理明明通着却全部显示超时"
- 内核测的是"节点能不能连上目标"，跟"这台 NAS 现在能不能访问目标"不完全等价；由 NAS 进程自己发请求更贴近真实使用

实现上走代理端口（`127.0.0.1:7890`）建 CONNECT 隧道再做 TLS，代理不可用时回落直连。超时 6 秒，失败显示「超时」+ 红点，成功显示 `xxx ms` + 绿点。

### 运行时长 = 本次开启代理的时长

它回答的是「代理开了多久」，不是「内核进程跑了多久」，也不是「网页开了多久」。

- **未启动时一律显示「—」**。内核进程由飞牛应用中心托管，只要应用没停它就在跑，所以不能拿内核 uptime 当运行时长——那样会出现"还没启动就已经跑了两小时"的怪现象（这个坑踩过，已修）。
- 点启动成功后开始计时，开启时刻记在浏览器 localStorage，刷新页面不会归零。
- 关闭代理立即清零，下次开启重新计。
- 如果中途内核重启过，会用内核启动时间兜底纠正，不会出现比内核还早的起始点。

## 代理页与配置页

**代理页**：顶部是策略组的胶囊标签（对应原版的「青瓷 / 自动选择 / 故障转移」），点击切换；下方是该组的节点网格卡片，每张显示节点名、协议类型（AnyTLS / Vless / Hysteria2）和实测延迟，当前选中的卡片右上角有蓝色勾。

**配置页**：订阅以卡片列出，显示名称、已用/总流量（来自订阅响应头 `Subscription-Userinfo`）、上次更新时间（"2 小时前"）。正在给策略组供节点的那条订阅会带绿色「使用中」徽标，右侧有「更新」「删除」。列表只包含 `config.yaml` 里真实存在的订阅——内核自己生成的 `default`、策略组实体不再混进来。右上角「添加订阅」可新建。

**为什么有的项删不掉**：`/providers/proxies` 会把内核自己造出来的项也列进来，它们在 `config.yaml` 的 `proxy-providers` 段里没有对应条目，改文件删不掉。所以面板另外问后端「文件里到底有哪些订阅」（`/_panel/providers`），只给这些显示删除按钮——避免"点了删除却报未找到订阅"。如果订阅确实在文件里但写成一行 `PROXY: {type: http, url: ...}`，匹配规则也兼容这种写法。

流量信息需要你的机场支持 `Subscription-Userinfo` 响应头；不支持时该位置显示节点数量。

### 服务状态：多个国外网站一起看

点仪表盘的「服务状态」卡片，右侧弹出抽屉，列出 12 个国外知名网站：
Google、GitHub、YouTube、ChatGPT、Claude、Gemini、Netflix、Disney+、Prime Video、Spotify、TikTok、Discord。

- 每一行：图标、名称、当前出口 IP、延迟（`612 ms`）；没测过的显示「待检测」，失败显示「超时」
- 顶栏 ⚡ = 一次把勾选的服务全测一遍（4 路并发，结果逐条刷新）
- 顶栏调色图标 = 勾选要检测哪些服务
- **行可以直接拖动排序**，顺序保存在本机（localStorage），刷新后保持
- 仪表盘卡片上显示几条**随窗口宽度变化**：<1000px 显示 2 条，<1500px 显示 4 条，更宽显示 6 条（最少 2 条）

### 节点延迟是怎么测的

点右上角「测试全部延迟」，或**第一次进入代理页时自动测一轮**，对每个节点发一次真实请求：

```
GET /proxies/{节点名}/delay?url=https://www.gstatic.com/generate_204&timeout=5000
```

8 路并发，每测完一个就就地刷新那张卡片，按钮上显示 `测速中 12/46` 的进度。

几个容易搞错的地方，这里都避开了：

- **必须用 `/proxies/{节点}/delay`**，不能用 `/group/{节点}/delay`——后者是给策略组用的，对节点调用会全部失败。这一条有专门的回归测试（真实浏览器 + mock 内核，断言 46 个节点都发对了路径、且没有误调 `/group/`）。
- **不能只读内核返回的 `history`**。`history` 只有 `url-test` / `fallback` 组做周期性健康检查时才会写，普通节点永远是空数组。所以测试结果由前端缓存，渲染时先看缓存、再回落 `history`。
- **测速范围取「当前标签页正在显示的节点」，不是全局快照**。早先用的是全局 `proxies` 快照：核心刚 reload 完、节点还没加载齐时快照里只有零星几个，于是出现「测速完成 1/3 个节点有响应」而屏幕上几十张卡片全是「—」（那些节点根本没被测）。现在以当前组为准；`GLOBAL` / `PROXY` 这种容器组的 `all` 里只有子组名，会自动退回全部真实节点。
- 切换标签时若节点集合变了（核心 reload 后节点陆续加载齐），会自动补测一轮，新出现的节点不会是「—」。
- 组卡片（如「自动选择」）没有自己的记录时，显示它当前选中节点的延迟，跟原版 `URLTest(节点名)` 的观感一致。

颜色与文案：< 300ms 绿、< 800ms 橙、≥ 800ms 红；请求失败统一显示红色「**超时**」，不会用「—」含糊过去。

### 未开启代理时不显示流量

仪表盘的上传/下载曲线来自内核的 `/traffic` 推送。代理没开时，这个数字其实是面板自身 API 轮询产生的流量，画成 5 KB/s、293 KB/s 的曲线会让人误以为 NAS 正在走代理。

所以按钮处于「未运行」时：曲线收起、数值归零、卡片位置显示「代理未开启，无流量」；关闭代理时会清空历史，重新开启从零点开始画。页头右上角的「运行中」徽标也只在开启后出现。

### 添加 / 删除订阅怎么实现的

mihomo 的 REST API **不能创建或删除 provider**——订阅定义在 `config.yaml` 的 `proxy-providers` 段里。所以面板走的是这条链路：

```
面板填名称 + 链接
  → 网关代理读 config.yaml
  → 文本级插入 / 删除 proxy-providers 条目
  → 调内核 PUT /configs?force=true 重载
  → 内核接受 → 生效；内核拒绝 → 回滚备份并恢复重载
```

**安全措施**：

- 改文件前先复制 `config.yaml` 到 `config.yaml.bak`
- 内核拒绝新配置时**自动还原**并重新载入，运行中的实例不会停留在坏配置上
- 名称允许**中文**以及字母、数字、下划线、短横线（1–40 字符），不含空格与标点 —— 空格、冒号、`#` 会破坏 `path:` 与 `use: [...]` 的写法，也会带来路径穿越与 YAML 注入风险。汉字写进 YAML 的 plain scalar 是合法的（内核用 yaml.v3 按 UTF-8 解析），无需加引号
- 用户填的名字会拼进正则（重名检测、删除定位），已做转义，`-`、`+` 之类不会把匹配弄坏
- 删掉最后一个订阅后，`proxy-providers:` 会被归一成 `[]`，不留空值（空值在 YAML 里是 null，内核未必认）
- 链接必须是 `http://` 或 `https://`
- 插入的 provider 固定为 `type: http`，带 `health-check`，`path` 为 `./proxy_providers/<名称>.yaml`

**删除的限制**：如果该订阅仍被 `proxy-groups` 的 `use:` 引用，内核会拒绝重载，此时面板会提示「请先把它从策略组里去掉」并自动还原。这是故意的——否则策略组引用一个不存在的订阅，整个配置都起不来。

已用 8 组用例验证文本编辑的正确性，包括「添加后再删除能完全还原原文件」、删除时不会误伤相邻的 provider、以及 `proxy-providers: []` 这种空数组写法。

## 蓝色圆形按钮：TUN 全局代理开关

点它 = **让 NAS 本机自动走代理**。做法是开关内核的 TUN 虚拟网卡（`tun.enable`）：

| 状态 | 按钮 | statusText | 效果 |
| --- | --- | --- | --- |
| 已开启 | 蓝色 | 全局代理 | NAS 本机所有出站流量经 `fnflclash-tun` 进内核，按规则分流 |
| 已关闭 | 灰色 | 直连 | 流量不经过内核，恢复原样 |

这就是「点一下 NAS 就自动走代理」的实现方式——不用给每个程序单独配代理。

### 前提条件

TUN 需要两个条件，缺一不可：

1. **应用以 root 运行** —— `config/privilege` 里 `run-as` 已设为 `root`（这一点很关键，早期版本是 `package`，那样开不了 TUN）
2. **系统有 `/dev/net/tun`** —— 大部分 x86 NAS 默认有；若内核没编 tun 模块就没有

面板点按钮后会先请求 `/_panel/env` 自检（网关代理由本地处理，不转发给内核），返回：

```json
{"uid":0,"isRoot":true,"tunDevice":true,"tunCapable":true}
```

不满足时按钮不会假动作，直接 toast 告诉你缺哪一项。

### 开了 TUN 会不会把 NAS 弄失联

不会，配置里已经把局域网段排除在 TUN 之外：

```yaml
tun:
  route-exclude-address:
    - 192.168.0.0/16
    - 10.0.0.0/8
    - 172.16.0.0/12
    - 169.254.0.0/16
    - 224.0.0.0/4          # 组播：mDNS / SSDP 局域网发现
    - 255.255.255.255/32
```

所以开启后仍然能访问 NAS 面板、SSH、SMB。即使代理节点全挂了，局域网访问不受影响，可以进来把 TUN 关掉。

### DNS 必须一起配

TUN 接管流量后，DNS 请求也会被 `dns-hijack: any:53` 劫到内核。如果配置里没有 `dns:` 段，表现就是**开了 TUN 后完全不能上网**（能 ping 通 IP 但域名解析失败）。

配置模板已内置 `dns:`（fake-ip 模式，阿里 / 腾讯 / 114 三组国内上游）。升级时 `cmd/main` 会检测你现有 `config.yaml` 里有没有 `dns:` / `tun:` 段，**缺了才追加，不会覆盖你已有的设置**。

## 为什么开了代理还是打不开谷歌（本版修复）

这是两个独立的原因叠在一起，缺一个都不通。

### 原因一：订阅只把节点拉进节点池，不会自己接上分流

`proxy-providers` 只负责「把订阅里的节点下载下来」。它**不会**创建策略组，也**不会**改 `rules`。如果 `proxy-groups` 仍是 `[]`、`rules` 仍是 `MATCH,DIRECT`，那么内核手里只有直连一条路——TUN 起来了、dns 也接管了，谷歌照旧连不上。

现在添加 / 删除订阅后会按顶层块整体替换这两段（幂等，重复执行结果不变）：

```yaml
proxy-groups:
  - name: PROXY
    type: select
    proxies: [自动选择, DIRECT]
    use: [你的订阅名]
  - name: 自动选择
    type: url-test
    use: [你的订阅名]
    url: "https://www.gstatic.com/generate_204"
    interval: 300

rules:
  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve   # 内网直连
  - DOMAIN-SUFFIX,cn,DIRECT                    # 国内站点直连
  - MATCH,PROXY                                # 其余交给策略组
```

刻意**不用** `GEOIP,CN` / `GEOSITE,cn`：那两类规则依赖 `country.mmdb` / `geosite.dat`，包内没带，内核会去联网下载，拉不动就让整份配置校验失败（就是之前那个 `can't download MMDB` 报错）。这里用 CIDR + 域名关键字表达同样的意图，零外部数据依赖。

删除最后一个订阅后会自动回退成 `proxy-groups: []` + `MATCH,DIRECT`，不会留下一个指向空组的 `MATCH,PROXY`（那会让所有网站都打不开）。

### 原因二：NAS 的系统 DNS 绕过了 TUN

很多 NAS 的 `/etc/resolv.conf` 指向内网路由器（`192.168.x.1`）。而 `route-exclude-address` 又把整个 `192.168.0.0/16` 排除在 TUN 之外——于是本机的域名查询**根本没进内核**，拿到的还是被污染的结果，浏览器表现为「无法解析」或连到一个假 IP。

现在的做法：开启代理时先读系统 DNS，发现是内网地址，就把私网段从**本次运行**的排除列表里去掉，让 DNS 落进 TUN 被 `dns-hijack` 接管；内网单播流量仍由 rules 里的 `IP-CIDR,...,DIRECT,no-resolve` 直连放行。组播与链路本地始终留在外面，局域网发现不受影响。

整个过程只改运行时配置，**不动 `/etc/resolv.conf`**，关掉代理即消失，完全可逆。

### 怎么确认现在是通的

面板「配置 → 当前配置 → 分流规则」会直接给结论：

- `已接管（N 节点）` —— 组和规则都在位，节点也拉到了
- `未接管，开代理时自动修复` —— 有订阅但规则还是直连，点一下启动就会修好
- `无订阅节点` —— 先去添加订阅

点蓝色按钮时，toast 里如果出现「已接管 DNS」，说明系统 DNS 也被拉进来了。

### 顺序自检

1. 配置页看「分流规则」是否已接管
2. 代理页确认 PROXY 组选了节点、能测出延迟
3. 点蓝色按钮，看是否提示「已接管 DNS」
4. 仍不通就看 `工具` 页的连接/日志，或按文末「万一要手工兜底」核对路由与 DNS

#### 不要配 `dns.fallback`

这是一个实际踩到的坑。早期版本我在 dns 里加过：

```yaml
dns:
  fallback:            # ← 别加这个
    - 1.1.1.1
    - 8.8.4.4
```

结果启动直接失败：

```
can't initial GeoIP: can't download MMDB: context deadline exceeded
load GeoIP dns fallback filter error, can't download MMDB: context deadline exceeded
configuration file /vol1/@appdata/mihomo/config.yaml test failed
```

原因：**只要声明了 `fallback`，mihomo 就会启用 `dns.fallback-filter.geoip`**，而它需要 `country.mmdb` 这个 GeoIP 库。NAS 上没有这个文件时内核会尝试联网下载，拉不动就超时，然后连带整个配置校验一起失败。

`nameserver` 一组就足够 fake-ip + TUN 用了，不需要 fallback。

如果你的 `config.yaml` 是被早期版本注入过的（里面有 `fallback:`），本版启动时会自动把这一段剥掉，不影响你其它配置。也可以自己手工删掉那几行。

### 关掉应用时的清理

`cmd/main stop` 会先 SIGTERM 让内核优雅退出（它会自己删 tun 设备和路由规则），等最多 5 秒；如果还没退就 SIGKILL，然后调 `cleanup_tun` 兜底。

## 安装 / 卸载对系统做了什么（可完整还原）

### 安装时：不创建任何虚拟网卡

安装只是把文件解包到 `/vol1/@appcenter/mihomo`，**不碰任何网络配置**。TUN 设备是运行期产物，不是安装产物。

`install_init` 会先做一次清理，把上一次可能残留的东西抹掉，保证从干净状态开始。

### 运行时：只有开启 TUN 才写系统

点蓝色按钮（或配置里 `enable: true`）时，内核会写三样东西：

| 写入项 | 值 | 说明 |
| --- | --- | --- |
| 虚拟网卡 | `fnflclash-tun` | 名字在配置里写死，不随机 |
| ip rule | `priority 9000` | v4 和 v6 各一条 |
| 路由表 | `2022` | 存放 TUN 的默认路由 |

内核正常退出时自己会删掉。硬杀（`kill -9`）时不会，所以才需要下面的清理。

### 卸载时：两级还原

| 脚本 | 时机 | 做什么 |
| --- | --- | --- |
| `uninstall_init` | 删除文件**前** | 优雅停内核（SIGTERM，等 5 秒，必要时 SIGKILL）→ 调 `cleanup-tun` → 失败则内联清理 |
| `uninstall_callback` | 删除文件**后** | 纯内联兜底（此时包文件已没了，不依赖任何包内文件），并把残留数量写进 `main.log` |

`cleanup-tun` 会循环删除 priority 9000 的规则（v4/v6 都删，直到删干净）、flush 路由表 2022、删除 `fnflclash-tun` 设备。**完全幂等**，没东西可删时也不会报错。

### 反复安装卸载会不会越来越多

**网卡不会。** 设备名固定为 `fnflclash-tun`，Linux 不允许两个同名网络设备共存。最坏情况是「残留一个导致下次创建失败」，绝不可能堆成两个——而且这种情况已经被 `install_init` 处理掉了。

**路由规则会，这是真正的风险点。** `ip rule` 在同一优先级下允许叠加任意多条，一旦内核被硬杀、规则没清，反复几轮就会累积成一堆 `9000:` 规则，让路由判断变得混乱且难以排查。所以清理用的是**循环删除**，而不是「删一条就完事」。

### 已经验证过

用假的 `ip` 命令模拟内核状态（设备用文件标记、规则按行计数），跑了 5 组场景，每组结束都检查设备数 / 规则数 / 路由数是否归零：

| 场景 | 结果 |
| --- | --- |
| 干净机器上安装 → 卸载 | PASS，无残留 |
| 安装 → 开 TUN → 卸载，连做 3 轮 | PASS，每轮都归零 |
| 崩溃后堆积 6 条规则 + 4 条路由再卸载 | PASS，清干净 |
| 升级路径（3 条残留规则） | PASS |
| 包文件已被删，只剩 `uninstall_callback` | PASS |

### 万一要手工兜底

SSH 上去执行（需要 root）：

```bash
ip rule show | grep '^9000:'          # 看有没有残留
ip rule del priority 9000             # 重复执行直到删完
ip route flush table 2022
ip link del fnflclash-tun                # 删设备
```

整理完之后 `ip rule show` 里不该再有 `9000:`，`ip link show fnflclash-tun` 应该报「does not exist」。

## 不开 TUN 时的三种替代方式

如果 NAS 内核没有 tun 模块，或者你只想让部分程序走代理：

1. **在具体程序里填代理**：`http://127.0.0.1:7890`
2. **环境变量**（只对之后启动的进程生效）：
   ```bash
   export http_proxy=http://127.0.0.1:7890
   export https_proxy=http://127.0.0.1:7890
   ```
3. **Docker 容器**：`-e http_proxy=http://<NAS地址>:7890`，或 `--network host` 后用 `127.0.0.1:7890`

## 这个 NAS 版的定位

- **局域网共享代理**：手机、平板、其它电脑把代理指向 `192.168.1.35:7890` 就能用
- **NAS 本机全局代理**：开 TUN 后，下载器、容器、系统服务都自动走代理
- **7×24 常开**：NAS 不关机，代理一直在线

如果你只是想在自己电脑上「点一下就能上谷歌」，装个 FlClash 客户端仍然更直接——客户端改的是 Windows 系统代理，和 NAS 上这套是两回事。

## 注意

- **本版以 root 运行**（`config/privilege` 的 `run-as: root`），这是 TUN 的必要条件。代价是进程权限变大：一旦内核或面板出现漏洞，影响范围是整台 NAS。飞牛官方文档也提示「普通应用不建议用 root」。如果你只需要局域网共享代理、不需要 NAS 本机自动走代理，可以把 `run-as` 改回 `package`，然后重新打包安装——功能除 TUN 外都正常
- `--nosign` 包只能本地安装，不能上架应用市场
- 面板无密码（`secret: ''`），但入口走飞牛登录态，只有登录用户能访问
- 开 TUN 后如果订阅没配好、或节点全部不通，NAS 本机会上不了外网（局域网仍可访问）。此时进面板点灰掉的按钮关掉 TUN 即可恢复
- 这是 Clash.Meta 内核 + Web 面板，不是 FlClash 的 Flutter GUI。要那个 GUI 只能走 Docker + VNC

## 重建

```bash
cd mihomo-web
/path/to/fnpack.exe build --nosign
```

## 视觉与动效

整面板按 iOS 的质感做了一遍：

- **毛玻璃**：侧栏、顶栏、卡片、弹窗、抽屉、吐司都用半透明 + `backdrop-filter` 模糊；背景是三团极光色斑，给毛玻璃提供可模糊的内容
- **启动动画**：打开面板先显示遮罩（logo 呼吸 + 名称 + 进度条），内核应答后淡出，但**至少停留 700ms**，不会一闪而过
- **页面过渡**：切页用 `cubic-bezier(.32,.72,0,1)` 的位移 + 缩放 + 模糊淡入；卡片错峰入场
- **按压反馈**：所有按钮按下缩到 0.94，图标按钮 0.9；卡片按压 0.985
- **弹性**：开关、抽屉、弹窗用 `cubic-bezier(.34,1.56,.64,1)` 的回弹曲线
- **文本选择**：`::selection` 用淡蓝高亮
- **iOS 风格开关**：轨道 46×27，拇指白色圆形带阴影，开启时弹性滑过去
- 尊重系统的「减弱动态效果」（`prefers-reduced-motion`），开启后动画自动关闭
