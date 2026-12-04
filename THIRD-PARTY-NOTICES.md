# 第三方组件与许可声明

FnFlClash 分发包中包含下列第三方组件。它们各自的版权归原作者所有，并遵循其原始许可协议。

本项目自身的代码（`mihomo-web/app/flclash-ui/`、`mihomo-web/app/gateway-proxy.js`、`mihomo-web/cmd/`、`mihomo-web/config/`）以 **GPL-3.0** 发布，许可全文见仓库根目录的 [`LICENSE`](LICENSE)。

> 选择 GPL-3.0 而非 MIT，是因为分发包内含 GPL-3.0 的可执行文件与前端资源；整体分发需与这些组件的许可要求一致。

---

## 1. mihomo（Clash.Meta）

| 项 | 内容 |
|---|---|
| 用途 | 代理内核，本项目的全部流量转发与规则分流由它执行 |
| 许可 | GPL-3.0 |
| 版本 | 1.19.34（linux-amd64） |
| 源码 | <https://github.com/MetaCubeX/mihomo> |
| 发布页 | <https://github.com/MetaCubeX/mihomo/releases/tag/v1.19.34> |
| 二进制 sha256 | `5b6644c487e5dffae86b0e0e9bb5cec445579a3a9d03977c09576fee2aeefc01` |
| 许可全文 | <https://github.com/MetaCubeX/mihomo/blob/Meta/LICENSE> |

本项目不修改 mihomo 源码，仅分发官方发布的二进制文件。按 GPL-3.0 第 6 条，随二进制分发的对应源码可通过上表的「发布页」获取（同一发行版的源码包）。分发包内的二进制位于同目录 `mihomo`，其 sha256 即上表所列值；仓库中的 `downloads/SHA256SUMS` 另记录了同一校验值。

## 2. MetaCubeXD

| 项 | 内容 |
|---|---|
| 用途 | 内置的第三方面板（备用入口，`app/dashboard/`） |
| 许可 | GPL-3.0 |
| 源码 | <https://github.com/MetaCubeX/metacubexd> |
| 许可全文 | <https://github.com/MetaCubeX/metacubexd/blob/main/LICENSE> |

本仓库仅分发其官方构建产物，未修改源码。

## 3. FlClash

| 项 | 内容 |
|---|---|
| 用途 | 早期用于比对界面布局的参考实现，**其代码未被包含在本分发包中** |
| 许可 | GPL-3.0 |
| 源码 | <https://github.com/chen08209/FlClash> |
| 许可全文 | <https://github.com/chen08209/FlClash/blob/main/LICENSE> |

本项目的界面代码为独立编写，未复制 FlClash 的源代码。

## 4. Node.js

面板网关由飞牛 fnOS 的运行时依赖 `nodejs_v22` 提供（见 `manifest` 的 `install_dep_apps`），不随本包分发。Node.js 采用 MIT 许可及其多项第三方组件许可，详见 <https://github.com/nodejs/node/blob/main/LICENSE>。

---

## 分发者的义务提醒

如果你二次分发本项目或其修改版：

1. 必须保留本文件与 `LICENSE`，并保留所有版权与许可声明
2. 必须以 GPL-3.0 发布（因为包含 GPL-3.0 组件），源码需公开
3. 修改了内核或前端并重新分发时，需注明修改内容与变更日期
4. **基于本软件修改或分发的版本所产生的任何问题，与原作者无关**
5. 不得附加与 GPL-3.0 冲突的附加限制

---

**声明**：本项目仅提供代理客户端与面板，不提供任何代理服务或节点。请遵守所在地区法律法规。
