# FnClash

把 Clash Meta（mihomo）的代理体验带到飞牛 fnOS 上的原生应用包 —— **不带 Docker，装完点开即用**。

> **FnClash 的内核是 mihomo（Clash Meta）**，与 FlClash 使用的是同一个内核。应用中心与桌面上的名字都是 **FnClash**。

仓库地址：<https://github.com/yinpengjv/FnClash>

**下载安装包**：[最新 Release](https://github.com/yinpengjv/FnClash/releases/latest) → `fnclash.fpk`

---

## 这是什么

飞牛 NAS 上没有图形环境，常见的 GUI 客户端都是 Flutter / 桌面程序，浏览器跑不起来。这个项目换了思路：

- **mihomo 内核**以 fnOS 原生应用（FPK）方式安装，由 fnOS 托管进程，开机自启
- **面板**运行在浏览器里，走飞牛统一网关 `/app/fnclash`，复用 NAS 登录态，不额外暴露端口
- **不需要 Docker**，包体 25 MB

## 功能

### 面板
- 仪表盘：状态卡、上下行双卡与实时曲线、出站模式切换、局域网代理 / 虚拟网卡开关、内网 IP、订阅用量、服务状态、内核内存
- 代理页：搜索 / ⚡ 测速当前组 / ⋮ 显示设置（排序、布局、隐藏超时节点、诊断日志）；标签只列真实策略组；卡片显示名称 + 类型(当前节点) + 实测延迟（绿 / 橙，失败灰显上次成功值或「—」，与原版 FlClash 一致），没测过的显示 ⚡ 可单点测速；结果保留 10 分钟，刷新不重测
- 服务状态：点仪表盘卡片打开抽屉，检测 Google、GitHub、YouTube、ChatGPT、Claude、Gemini、Netflix 等 12 个国外网站，显示出口 IP 与延迟；支持拖动排序与勾选服务；卡片上的条数随窗口宽度变化（最少 2 条）
- 视觉：毛玻璃层级、iOS 风格开关与弹性过渡、启动动画、页面转场与按压反馈
- **移动端适配**：飞牛手机 APP 里左侧导航变底部标签栏，仪表盘单列、节点卡两列，控件按触控尺寸重排
- 启动设置：内核开机自启开关、代理自动开启开关（服务端持久化）
- 测速方式：默认**明文 HTTP**（`http://www.gstatic.com/generate_204`，无 TLS 握手，在 NAS / 中转节点上成功率最高）；可选「跟随订阅/策略组」（读取订阅里每个组的 test-url 与期望状态码，策略组会解开到当前真实节点测，全超时时自动降级 HTTP 重测）、HTTPS、Cloudflare、TCP 连接测试（当前出口）；失败原因可在 ⋮ 「诊断日志」或控制台 `__fnclashDebug()` 查看
- 测速范围：以策略组 `all` 列出的节点名为准，不依赖内核详情是否已加载完整（核心 reload 后节点详情是陆续返回的，早期版本会因此只测到 3 个节点）；代理页每 5 秒同步一次节点池，数量变化时自动重测
- 配置页：订阅卡片显示用量、更新时间、剩余天数；添加 / 更新 / 删除订阅
- 连接页、实时日志、设置页
- 订阅详情抽屉：策略组 / 代理 / 规则 / 外部资源统计，与原版一致

### 分流
**添加订阅后自动接线**，不用手改 `config.yaml`：

```
内网直连 → 国内域名直连 → MATCH,PROXY
```

自动生成 `PROXY`（手动选择）与 `自动选择`（url-test 测速）两个策略组，订阅节点自动进组；删除最后一个订阅时干净回退为直连，不会留下指向空组的规则。

### DNS
开启代理时自动检测 NAS 系统 DNS：若指向内网路由器，就把私网段从**本次运行**的 TUN 排除列表移除，让域名解析落进内核并接管，避免「代理开了、谷歌还是打不开」；内网访问与组播（mDNS / SSDP）仍走直连。只改运行时配置，不动 `/etc/resolv.conf`，关闭即恢复。

## 安装

1. 飞牛应用中心 → 设置 → 手动安装应用 → 选择 `mihomo-web/fnclash.fpk`
2. 首次安装会自动拉起依赖 `nodejs_v22`
3. 打开应用 → 配置页 → 「添加订阅」填入机场链接
4. 仪表盘点蓝色按钮开启代理，面板会提示是否已接管 DNS

> 未签名包（`fnpack build --nosign`）只能本地手动安装，不能上架应用市场。

## 端口

| 用途 | 端口 |
|---|---|
| HTTP 代理（局域网可用） | 7890 |
| SOCKS5 代理 | 7891 |
| 面板 | 走网关 `/app/fnclash`，无独立端口 |

## 项目结构

```
FnClash/
├── README.md              本文件
├── mihomo-web/            原生 mihomo + Web 面板工程，产物 fnclash.fpk
│   ├── app/               网关代理、面板静态资源、配置模板
│   ├── cmd/               安装 / 升级脚本
│   ├── config/            fnOS 权限与资源声明
│   ├── manifest           应用元信息（名称、版本、开发者）
│   └── wizard/            安装向导
├── docs/
│   ├── FnClash使用说明.md      安装与使用详解
│   └── FnClash配置模板.yaml    订阅配置模板
└── downloads/             fnpack 打包工具
```

## 构建

仓库里不含大文件，构建前先补齐两项：

1. **内核二进制**：从 [mihomo releases](https://github.com/MetaCubeX/mihomo/releases) 下载 `mihomo-linux-amd64`，放到 `mihomo-web/app/mihomo` 并 `chmod +x`
2. **打包工具**：fnpack（[fnOS 官方开发工具](https://developer.fnnas.com/)），放到 `downloads/fnpack.exe`

然后：

```bash
cd mihomo-web
../downloads/fnpack.exe build --nosign
```

产物为 `mihomo-web/fnclash.fpk`（文件名取自 manifest 的 `appname`）。

## 已知限制

- 未签名包不能上架应用市场，只能手动安装
- 面板是浏览器里的 Web 界面，不是 Flutter 桌面程序，交互细节与原版会有差异
- 一键测速的延迟来自 NAS → 节点，不等于你客户端直连的延迟

## 免责声明

本软件是基于 Clash.Meta（mihomo）内核的开源网络代理客户端，**不提供任何代理服务、节点或订阅**。
首次打开面板会要求阅读并同意完整声明，声明全文见 [`docs/免责声明.md`](docs/免责声明.md)，也可在面板的「设置 → 关于 → 免责声明」随时重读。

要点：

- 使用本软件须自行遵守所在国家或地区的法律法规；导入的订阅与配置由你自行判断其合法性与安全性
- 本软件按「现状」提供，不附带任何明示或默认担保
- **基于本软件修改或分发的版本所产生的任何问题，与原作者无关**
- 本项目以 GPL-3.0 开源（随包分发 mihomo、MetaCubeXD 等 GPL-3.0 组件），许可全文见 [`LICENSE`](LICENSE)，第三方组件与对应源码见 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)

## 致谢

- [mihomo](https://github.com/MetaCubeX/mihomo) —— 代理内核（Clash Meta）
- [MetaCubeXD](https://github.com/MetaCubeX/metacubexd) —— 内置备用面板

## 许可

本项目以 **GPL-3.0** 发布，许可全文见 [LICENSE](LICENSE)。

分发包内含 GPL-3.0 的代理内核 mihomo 与内置面板 MetaCubeXD，因此整体按 GPL-3.0 分发。
各第三方组件的版本、源码地址与校验值见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

二次分发时须保留本声明、LICENSE 与第三方组件声明，并以 GPL-3.0 发布、公开对应源码。

---

**声明**：本项目仅提供代理软件客户端与面板，不提供任何代理服务或节点。请遵守所在地区法律法规。
