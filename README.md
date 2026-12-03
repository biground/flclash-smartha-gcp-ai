# Mihomo Smart HA + GCP 美西 `$0/月` 专属 AI 落地机

一套面向 **Mihomo（Clash Meta）生态通用**的高可用分流与纯净 AI 出口方案（原生支持 **Clash Verge Rev / FlClash / Mihomo Party / Clash Nyanpasu / 裸 Mihomo 内核**，不绑定特定客户端）：**用现有高速机场做前置中转（`dialer-proxy`），用 Google Cloud Always Free 美西单人虚拟机做纯净落地**，从根源消灭共享机场节点被 Google GeoIP “送中”引发的 `FAILED_PRECONDITION (code 400): User location is not supported for the API use`，同时把日常网页/视频/下载流量严格隔离回原机场，保持月度 `$0` 账单。

> **隐私与安全约定**：本仓库**不包含任何公网 IP、UUID、Reality 密钥、订阅链接、账号或运行时缓存**。所有敏感凭据仅保存在本地 `*.local.json`、`mihomo-smart-ha/data/runtime/` 与本地生成的 `flclash-scripts/*.override.js` / `*.flclash.js` 中，并已由 `.gitignore` 严格忽略。

---

## 一、核心原理与架构

### 1. 为什么共享机场会反复出现 400？

Google 对 Gemini / Antigravity / AI Studio 的地区限制主要依据**出口 IP 的实时 GeoIP 归属**。共享机场（即便标称日本、新加坡、马来西亚、美国）由于被大量国内用户的手机定位和账号流量高频使用，IP 极易被 Google 标记为 `CN`（俗称“送中”），从而返回：

```text
FAILED_PRECONDITION (code 400): User location is not supported for the API use.
```

单纯在机场节点间自动测速切换只能“撞一次 400 后拉黑一个”，治标不治本。

### 2. 链式代理（`dialer-proxy`）+ 流量隔离架构

```mermaid
flowchart LR
  PC["本机应用"] --> MC["Mihomo / Clash Meta 客户端\n(Clash Verge Rev / FlClash / Mihomo Party / 裸核)"]
  MC -->|"国内域名/IP/微信等"| DIRECT["DIRECT 直连"]
  MC -->|"日常外网 / OpenAI / 视频 / 下载\n(MATCH / overseas-ai -> ⚡ 日常非港)"| DAILY["⚡ 日常非港-最低延迟\n(SmartHA 自动选最快非港机场节点)"]
  MC -->|"仅 Gemini / Antigravity / Google AI\n(59条内置规则 -> 🤖 AI专线-高可用)"| GCP["🛡️ [GCP] 🇺🇸美西专属AI落地\n(dialer-proxy -> 🌉 AI前置中转-高可用)"]
  GCP -.->|"VLESS + XTLS-Vision + Reality\nTCP 443 二层加密"| RELAY["🌉 AI前置中转-高可用\n(全区机场直测 GCP 18080/generate_204 纯回环RTT)"]
  RELAY -->|"仅中转加密流"| VM["GCP us-west1-b e2-micro\n(独享美国机房 IP · 195 GiB 软熔断)"]
  VM -->|"Google 内网直达 ($0)\n纯净美西出口"| AI["Gemini / Antigravity / AI Studio / NotebookLM"]
```

- **机场**只看到发往 GCP `443` 端口的 TLS 1.3 伪装流量（Reality），不直接接触 Gemini，也不会把你的 AI 出口污染成 `CN`。
- **Gemini** 看到的请求来源 100% 是你独享的 **GCP 美国俄勒冈 IP**，且只服务你个人 AI 流量，不会被“送中”。
- **日常外网零损耗**：`🚀 场景总入口` 默认置顶锁定为 `⚡ 日常非港-最低延迟`，且 GCP 落地节点**只**注入 `🤖 AI专线-高可用`，不会出现在日常或订阅更新分组中，确保视频、下载、普通网页 100% 走原机场，不消耗 GCP 免费流量。
- **不限代理客户端**：
  - 所有支持标准 `function main(config, profileName)` JS 覆写与外部控制器（REST API）的 **Mihomo 系客户端**（Clash Verge Rev、FlClash、Mihomo Party、Clash Nyanpasu 等）都可直接接入全套 SmartHA + 自动选点 + 自动故障切换；
  - 若某台设备使用的是非 Mihomo 客户端（如 `sing-box` 客户端、v2rayN、Shadowrocket、Surge、Stash 等），GCP 落地机本身是标准 **VLESS + XTLS-Vision + Reality（TCP 443）** 节点，同样可直接按对应客户端的链式出站/前置代理语法导入复用。

### 3. 为什么 GCP 落地机能做到 `$0/月`（5 条防扣费红线）

在 Google Cloud 的 **Always Free（永久免费额度）** 内运行，必须同时锁死以下 5 项配置（`tools/provision-gcp-vm.mjs` 已硬编码校验）：

1. **区域**：仅限美国 3 个免费区之一（默认 **`us-west1-b` 俄勒冈**，切勿选香港/台湾/日本/新加坡）。
2. **机型**：**`e2-micro`**（每个结算账号每月 1 台免费）。
3. **系统盘**：**`pd-standard`（标准永久性磁盘）≤ 30 GB**（本方案用 10 GB；切勿用默认 Balanced/SSD 盘）。
4. **网络层级**：必须显式设为 **`STANDARD`（标准层）**（每月前 **200 GiB** 出站流量免费；GCP 默认的 `Premium Tier` 仅 1 GB 免费且超额极贵）。
5. **自动流量软熔断与分账前提**：VM 内置 `egress-guard.timer`（**每 5 分钟采样一次**，按 UTC 自然月统计，属留有 5 GiB 缓冲的**软熔断**而非内核实时硬截断），在真实公网出站达到 **195 GiB**（或网卡总出站达到 `1000 GiB` 安全兜底）时自动停止 `sing-box`，次月 1 日 UTC 自动恢复。`iptables` 分账默认把发往 `TCP 443` 的上行归入“Google 自家服务免费上行”，**该口径成立的前提是仅让 Google / Gemini 域名走 GCP（本仓库 `bootstrap-local.mjs` 已默认关闭 OpenAI 走 GCP）**；切勿把 OpenAI、Cloudflare 或日常网页送进 GCP，否则不仅会漏计非 Google 上行，还容易触发 Google **Carrier Peering（SKU `984A-1F27-2D1F`，`$0.08/GiB`）** 绕过 200 GiB 免费池。

> **公网 IPv4 计费说明（实测与官网口径对照）**：VM 使用默认临时外部 IPv4（停机后立即释放，不产生闲置静态 IP 费用；日常无需在 GCP 控制台点击“停止实例”，系统内重启不会换 IP）。在单台 Always Free `e2-micro` 上，作者跨月实测账单中 **`External IP Charge on a Standard VM`（SKU `C054-7F72-A02E`）** 实际原始计费为 **`$0.00`**（未消耗赠金）；但需注意 GCP VPC 官网价目表目前文本标注有“每月仅 1 小时免费，超出 `$0.005/小时`（约 `$3.60/月`）”字样，建议建机后同步开启 GCP 预算提醒并在 `Billing → Reports`（按 SKU 分组）自行核验实账。

### 4. SmartHA 高可用与双保险机制

- **独立 AI 前置纯回环测速 + GCP 快路径降级**（`mihomo-smart-ha/src/core/ha-engine.mjs`）：当配置了 GCP 探活端口（`healthProbePort: 18080`，VM 侧 `ai-health-probe.service` 与 `sing-box.service` 通过 `BindsTo=` 联动熔断）时，SmartHA 每轮先对 `🌉 AI前置中转-高可用`（含香港/日本/新加坡/美西全量机场）直测到 GCP 的纯回环 RTT 选出最快前置，再单探 `🛡️ [GCP] 🇺🇸美西专属AI落地`（`daily-cloudcode-pa.googleapis.com` + `generativelanguage.googleapis.com`，超时 `8000ms`）：只要 GCP 健康即直接锁定并**跳过几十个共享机场节点的 AI 探活**；若 VM 停机或连续失败达 `failureThreshold=3`，自动无缝降级回原非港机场池高可用逻辑，恢复后自动秒切回 GCP。
- **断旧长连接**：AI 分组发生切换时，主动通过 Mihomo API 清理旧节点上残留的 Google/AI HTTP/2 长连接，避免 `agy` 继续复用旧连接撞 400。
- **GeoGuard 兜底**（`mihomo-smart-ha/src/core/geo-guard.mjs`）：若临时降级回机场池，后台每 15 秒增量扫描 `~/.gemini/antigravity-cli/log/acp-server-*.log`，仅对真正的 `FAILED_PRECONDITION (code 400)` 触发 72 小时拉黑并保留安全阀（至少留 6 个非港节点）。

### 5. 适用边界提示

- **Gemini / Antigravity / AI Studio / NotebookLM（Google AI 全家桶）**：最适配（Google 对自家 GCP 美西 IP 友好，且发往 Google 服务上行免费，纯 Google AI 流量实测可稳定 `$0.00/月`）。
- **OpenAI / ChatGPT / Cloudflare 等非 Google 服务**：**默认走原机场直飞（`enableBuiltInCodexDomains: false`）**，不建议送进 GCP——一方面发往非 Google 的 443 上行不免流量费（会导致按端口分账漏计），另一方面目标命中 Google **Carrier Peering（`984A-1F27-2D1F`）** 时会绕过 200 GiB 免费池直接按 `$0.08/GiB` 计费。
- **Claude 个人订阅（Pro/Max）**：**不建议**直接用 GCP 机房 IP 注册或长期登录，Anthropic 对公有云 ASN 风控极严，易封号；如需独立 Claude 出口，建议另配独享静态 ISP/住宅代理并单独拆分 `claude.ai` 规则。

---

## 二、目录结构与本地敏感文件边界

| 路径 | 是否入 Git | 用途 |
| :--- | :---: | :--- |
| `mihomo-smart-ha/`（不含 `node_modules/` 与 `data/runtime/`） | ✅ | SmartHA 伴侣服务、多客户端自动探测、多机场合体订阅中继 `/sub/all`、GeoGuard |
| `flclash-scripts/base-enhancement.js` | ✅ | 通用 Mihomo 底层增强脚本（DNS / Sniffer / 11 规则集 / GCP `dialer-proxy` 注入逻辑） |
| `ruleset-cache/` | ✅ | 11 个开源规则集离线预置包（约 600 KB），加速新机首次启动 |
| `tools/bootstrap-local.mjs` | ✅ | 新机一键引导脚本（自动探测本地客户端与控制器、初始化 `runtime.json`、预置规则集、合成并校验通用覆写脚本） |
| `tools/rebuild-flclash-script.mjs` | ✅ | 根据本地凭据合成 `*.override.js`（及 `*.flclash.js` 兼容副本），支持 `--client universal\|verge\|flclash` |
| `tools/provision-gcp-vm.mjs` | ✅ | 可选：在新 GCP 账号上按 Always Free 红线一键建机并生成本地凭据 |
| `gcp-landing.local.example.json` / `subscriptions.local.example.json` | ✅ | 脱敏模板文件 |
| `gcp-landing.local.json` | ❌ ignored | **本机私密**：GCP 公网 IP、UUID、Reality 密钥、shortId |
| `subscriptions.local.json` | ❌ ignored | **本机私密**：机场订阅链接列表与控制器配置（默认 `auto` 自动探测） |
| `mihomo-smart-ha/data/runtime/` | ❌ ignored | **本机运行时**：`runtime.json`、离线节点缓存、日志、PID |
| `flclash-scripts/*.override.js` / `*.flclash.js` | ❌ ignored | **本机生成物**：内嵌本地 GCP 凭据/订阅的最终覆写脚本 |

---

## 三、用 AI Agent 在新电脑上一键部署（推荐 Prompt）

在新电脑装好 **Node.js (≥ 20)** 以及你习惯的 **Mihomo 系代理客户端**（Clash Verge Rev / FlClash / Mihomo Party / Clash Nyanpasu / 裸 Mihomo 内核均可；如使用非 Mihomo 客户端也可在 Prompt 中说明），克隆本仓库后，把下面对应 Prompt 和你的私密凭据一起发给 Antigravity / Codex / Claude Code 即可全自动适配并验通。

### Prompt A：复用已有 GCP 落地机（换新电脑 / 多设备共用，自动适配本机客户端）

```text
请根据当前仓库的 README.md，在这台机器上帮我完成 Mihomo Smart HA + GCP 美西专属 AI 落地机的完整部署与核验。不要写死特定代理客户端，请先探测我这台机器实际安装并运行的代理客户端类型（如 Clash Verge Rev / FlClash / Mihomo Party / Clash Nyanpasu / 裸 Mihomo 内核，或其他代理客户端）再按其原生方式接入。

以下是我的本地私密凭据（请只写入已被 .gitignore 忽略的本地文件，严禁提交到 git 或写入任何 README/公开文档）：

1. 已有 GCP 落地机连接信息（写入根目录 gcp-landing.local.json，client 端无需 privateKey）：
- server: <填你的 GCP 公网 IP>
- port: 443
- sni: www.microsoft.com
- uuid: <填你的 UUID>
- publicKey: <填你的 Reality publicKey>
- shortId: <填你的 shortId>

2. 机场订阅链接（写入根目录 subscriptions.local.json，controllerUrl 可填 "auto" 由脚本自动探测）：
- Airport1: <填你的机场订阅链接 1>
- Airport2: <填你的机场订阅链接 2（可选）>

请按顺序执行并逐项验证：
1. 探测本机安装的代理客户端、其数据目录、外部控制器地址（external-controller）和 secret（如未开启外部控制器则引导我开启）。
2. 在 mihomo-smart-ha 目录安装依赖（Windows PowerShell 注意使用 npm.cmd install）。
3. 写入 gcp-landing.local.json 与 subscriptions.local.json（核对 git status 确认均为 ignored）。
4. 运行 `node tools/bootstrap-local.mjs`（自动匹配客户端类型、初始化 runtime.json、预置 ruleset-cache、合成并沙箱校验 `flclash-scripts/smart-ha-complete-with-play-reject.override.js`）。
5. 启动 SmartHA 守护进程并配置开机自启（Windows 环境下注意用 Win32_Process Create 启动 Startup 中的 MihomoSmartHA.vbs 避免随终端退出），验证 `http://127.0.0.1:17890/sub/all` 与 `/api/geo-guard` 正常。
6. 按探测到的客户端原生方式完成两项绑定（不要在 GUI 客户端运行时直接写坏其 SQLite 数据库）：
   - 订阅地址指向 `http://127.0.0.1:17890/sub/all`；
   - 将生成的 `smart-ha-complete-with-play-reject.override.js` 挂载为全局/订阅 JS 覆写脚本（若本机是非 Mihomo 内核客户端，则直接将 GCP VLESS+Reality 节点按该客户端链式出站语法配置，仅让 AI 域名走 GCP 落地）。
7. 最终实测并汇报：
   - 探测 `🛡️ [GCP] 🇺🇸美西专属AI落地` 访问 `daily-cloudcode-pa.googleapis.com`、`generativelanguage.googleapis.com` 的延迟与状态；
   - `🤖 AI专线-高可用` 已由 SmartHA 自动锁定至 GCP 落地节点；
   - `🚀 场景总入口` 指向 `⚡ 日常非港-最低延迟`，实测 `api.ipify.org` 出口 IP 不是 GCP IP（确认日常流量隔离成功）。
```

### Prompt B：从零新建一台 GCP `$0/月` 落地机 + 本机全套部署

```text
请根据当前仓库的 README.md，先用我本机已登录的 gcloud CLI（Windows 用 gcloud.cmd）在 GCP 项目 `<填你的 PROJECT_ID>` 下按 Always Free 免费红线（us-west1-b + e2-micro + 10GB pd-standard + STANDARD 网络层 + sing-box VLESS/Reality 443 + 195 GiB 月流量熔断）新建专属 AI 落地机，初始化完成后清除 VM 的 startup-script 元数据；再自动探测我本机实际使用的代理客户端（Clash Verge Rev / FlClash / Mihomo Party 等，不写死 FlClash），结合以下机场订阅完成 SmartHA 部署与全链路验通：
- Airport1: <填你的机场订阅链接 1>
- Airport2: <填你的机场订阅链接 2（可选）>

执行要求：
1. 可直接使用 `node tools/provision-gcp-vm.mjs --project <填你的 PROJECT_ID> --apply` 建机，并核验磁盘类型为 pd-standard、网络层为 STANDARD、串口日志显示 Setup COMPLETE 后立刻执行 remove-metadata 清理 startup-script。
2. 其余本地引导、客户端适配、SmartHA 自启与最终分流隔离实测同 README 的 Prompt A；严禁将任何 IP、密钥或订阅链接提交进 git。
```

---

## 四、手动安装步骤（不依赖 AI）

```powershell
# 1. 克隆仓库并安装 SmartHA 依赖（仅含 yaml 一个纯 JS 包）
git clone <你的仓库地址>
cd flclash-smartha-gcp-ai/mihomo-smart-ha
npm.cmd install   # macOS/Linux 用 npm install
cd ..

# 2. 复制模板并填入真实凭据（均已被 .gitignore 忽略；controllerUrl 保持 "auto" 可自动探测本地客户端）
Copy-Item gcp-landing.local.example.json gcp-landing.local.json
Copy-Item subscriptions.local.example.json subscriptions.local.json

# 3. 一键自动探测本地客户端、初始化 runtime.json、预置规则集、合成并校验通用覆写脚本
node tools/bootstrap-local.mjs

# 4. 配置 SmartHA 开机自启并启动守护进程
node mihomo-smart-ha/bin/cli.mjs autostart on --data-dir mihomo-smart-ha/data/runtime

# 5. 在你的 Mihomo 系客户端中完成两步绑定（任选其一）：
#    - Clash Verge Rev：导入订阅 http://127.0.0.1:17890/sub/all；全局扩展脚本粘贴/引入 flclash-scripts/smart-ha-complete-with-play-reject.override.js
#    - FlClash：导入订阅 http://127.0.0.1:17890/sub/all；覆写脚本选用 flclash-scripts/smart-ha-complete-with-play-reject.override.js
#    - Mihomo Party / Clash Nyanpasu：导入订阅 http://127.0.0.1:17890/sub/all；在 JS 覆写槽位挂载同一份 .override.js
#    - 确认客户端已开启外部控制器（如 127.0.0.1:9097 或 127.0.0.1:9090）并在 http://127.0.0.1:17890/ 面板核对连接成功
```

---

## 五、常用日常运维命令

```powershell
# 1. 修改了 base-enhancement.js / gcp-landing.local.json / 订阅后重新合成通用覆写脚本
node tools/rebuild-flclash-script.mjs --client universal

# 2. 查看 SmartHA 实时状态与 GeoGuard 面板
#    浏览器打开 http://127.0.0.1:17890/
Invoke-RestMethod http://127.0.0.1:17890/api/geo-guard | ConvertTo-Json -Depth 4

# 3. 查看 GCP 落地机本月出站流量（195 GiB 熔断统计）
gcloud.cmd compute ssh ai-landing-usw1 --project=<PROJECT_ID> --zone=us-west1-b --command="cat /var/lib/egress-guard/state.json && systemctl is-active sing-box" --quiet

# 4. 运行内置单测
cd mihomo-smart-ha && npm.cmd test
```
