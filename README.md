# FnFlClash

把 FlClash / Clash Meta 的体验带到飞牛 fnOS 上的原生应用包 —— **不带 Docker，装完点开即用**。

> 应用中心与桌面上的名字是 **FnFlClash**；内核就是 FlClash 用的同一个 mihomo（Clash.Meta），面板是照 FlClash 官方界面重写的 Web 版。

仓库地址：<https://github.com/yinpengjv/FnFlClash>

**下载安装包**：[最新 Release](https://github.com/yinpengjv/FnFlClash/releases/latest) → `fnflclash.fpk`

---

## 这是什么

飞牛 NAS 上没有图形环境，FlClash 原版 GUI 是 Flutter 桌面程序，浏览器跑不起来。这个项目换了思路：

- **mihomo 内核**以 fnOS 原生应用（FPK）方式安装，由 fnOS 托管进程，开机自启
- **面板**是仿 FlClash 的 Web 实现，走飞牛统一网关 `/app/fnflclash`，复用 NAS 登录态，不额外暴露端口
- **不需要 Docker**，包体 25 MB

## 功能

### 面板
- 仪表盘：状态卡、上下行双卡与实时曲线、出站模式切换、局域网代理 / 虚拟网卡开关、内网 IP、订阅用量、服务状态、内核内存
- 代理页：按策略组分标签，节点卡显示协议类型与实测延迟（绿 / 橙 / 红，失败显示「超时」），8 路并发测速
- 配置页：订阅卡片显示用量、更新时间、剩余天数；添加 / 更新 / 删除订阅
- 连接页、实时日志、工具页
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

1. 飞牛应用中心 → 设置 → 手动安装应用 → 选择 `mihomo-web/fnflclash.fpk`
2. 首次安装会自动拉起依赖 `nodejs_v22`
3. 打开应用 → 配置页 → 「添加订阅」填入机场链接
4. 仪表盘点蓝色按钮开启代理，面板会提示是否已接管 DNS

> 未签名包（`fnpack build --nosign`）只能本地手动安装，不能上架应用市场。

## 端口

| 用途 | 端口 |
|---|---|
| HTTP 代理（局域网可用） | 7890 |
| SOCKS5 代理 | 7891 |
| 面板 | 走网关 `/app/fnflclash`，无独立端口 |

## 项目结构

```
FnFlClash/
├── README.md              本文件
├── mihomo-web/            原生 mihomo + Web 面板工程，产物 fnflclash.fpk
│   ├── app/               网关代理、面板静态资源、配置模板
│   ├── cmd/               安装 / 升级脚本
│   ├── config/            fnOS 权限与资源声明
│   ├── manifest           应用元信息（名称、版本、开发者）
│   └── wizard/            安装向导
├── docs/
│   ├── FnFlClash使用说明.md      安装与使用详解
│   └── FnFlClash配置模板.yaml    订阅配置模板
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

产物为 `mihomo-web/fnflclash.fpk`（文件名取自 manifest 的 `appname`）。

## 已知限制

- 未签名包不能上架应用市场，只能手动安装
- 面板是仿 FlClash 的 Web 实现，不是 Flutter 界面本身，交互细节会有差异
- 一键测速的延迟来自 NAS → 节点，不等于你客户端直连的延迟

## 致谢

- [mihomo](https://github.com/MetaCubeX/mihomo) —— Clash Meta 内核
- [FlClash](https://github.com/chen08209/FlClash) —— 界面与交互参考
- [metacubexd](https://github.com/MetaCubeX/metacubexd) —— 内置管理面板

## 许可

MIT

---

**声明**：本项目仅提供代理软件客户端与面板，不提供任何代理服务或节点。请遵守所在地区法律法规。
