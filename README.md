# FlClash + Mihomo Smart HA + GCP 美西 `$0/月` 专属 AI 落地机

一套面向 Windows（FlClash / Mihomo 内核）的高可用分流与纯净 AI 出口方案：**用现有高速机场做前置中转（`dialer-proxy`），用 Google Cloud Always Free 美西单人虚拟机做纯净落地**，从根源消灭共享机场节点被 Google GeoIP “送中”引发的 `FAILED_PRECONDITION (code 400): User location is not supported for the API use`，同时把日常网页/视频/下载流量严格隔离回原机场，保持月度 `$0` 账单。

> **隐私与安全约定**：本仓库**不包含任何公网 IP、UUID、Reality 密钥、订阅链接、账号或运行时缓存**。所有敏感凭据仅保存在本地 `*.local.json`、`mihomo-smart-ha/data/runtime/` 与本地生成的 `flclash-scripts/*.flclash.js` 中，并已由 `.gitignore` 严格忽略。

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
  PC["本机应用"] --> FC["FlClash / Mihomo (127.0.0.1:7890)"]
  FC -->|"国内域名/IP/微信等"| DIRECT["DIRECT 直连"]
  FC -->|"日常外网 / 视频 / 下载\n(MATCH -> 🚀 场景总入口)"| DAILY["⚡ 日常非港-最低延迟\n(SmartHA 自动选最快非港机场节点)"]
  FC -->|"Gemini / Antigravity / OpenAI\n(🤖 AI专线-高可用)"| GCP["🛡️ [GCP] 🇺🇸美西专属AI落地\n(dialer-proxy -> ⚡ 日常非港-最低延迟)"]
  GCP -.->|"VLESS + XTLS-Vision + Reality\nTCP 443 二层加密"| DAILY
  DAILY -->|"仅中转加密流"| VM["GCP us-west1-b e2-micro\n(独享美国机房 IP · 180 GiB 熔断)"]
  VM -->|"Google 内网 / 纯净美西出口"| AI["Gemini / Antigravity / OpenAI API"]
```

- **机场**只看到发往 GCP `443` 端口的 TLS 1.3 伪装流量（Reality），不直接接触 Gemini，也不会把你的 AI 出口污染成 `CN`。
- **Gemini** 看到的请求来源 100% 是你独享的 **GCP 美国俄勒冈 IP**，且只服务你个人 AI 流量，不会被“送中”。
- **日常外网零损耗**：`🚀 场景总入口` 默认置顶锁定为 `⚡ 日常非港-最低延迟`，且 GCP 落地节点**只**注入 `🤖 AI专线-高可用`，不会出现在日常或订阅更新分组中，确保视频、下载、普通网页 100% 走原机场，不消耗 GCP 免费流量。

### 3. 为什么 GCP 落地机能做到 `$0/月`（5 条防扣费红线）

在 Google Cloud 的 **Always Free（永久免费额度）** 内运行，必须同时锁死以下 5 项配置（`tools/provision-gcp-vm.mjs` 已硬编码校验）：

1. **区域**：仅限美国 3 个免费区之一（默认 **`us-west1-b` 俄勒冈**，切勿选香港/台湾/日本/新加坡）。
2. **机型**：**`e2-micro`**（每个结算账号每月 1 台免费）。
3. **系统盘**：**`pd-standard`（标准永久性磁盘）≤ 30 GB**（本方案用 10 GB；切勿用默认 Balanced/SSD 盘）。
4. **网络层级**：必须显式设为 **`STANDARD`（标准层）**（每月前 **200 GiB** 出站流量免费；GCP 默认的 `Premium Tier` 仅 1 GB 免费且超额极贵）。
5. **自动流量熔断**：VM 内置 `egress-guard.timer`（每 5 分钟按 UTC 自然月统计主网卡 TX 出站字节），达到 **180 GiB** 时自动停止 `sing-box`，次月 1 日 UTC 自动恢复；且代理入站全免费，写代码场景下 80%+ 上传上下文不占出站额度。

> **临时 IP 提醒**：VM 使用默认临时外部 IPv4（运行中免费、停机不产生闲置静态 IP 费用）。**日常无需在 GCP 控制台点击“停止实例”**（系统内重启不会换 IP）。

### 4. SmartHA 高可用与双保险机制

- **强制优先 + 自动回切**（`mihomo-smart-ha/src/core/ha-engine.mjs`）：`ai_agy_codex` 场景匹配 `/(?:GCP|专属AI落地)/i`，只要 GCP 落地机通过 `api.openai.com` + `gemini.google.com` 双目标探针，即**无视延迟差强制优先锁定**；若 VM 重启或触发 180 GiB 熔断，自动无缝切回健康非港机场节点，恢复后自动切回 GCP。
- **断旧长连接**：AI 分组发生切换时，主动通过 Mihomo API 清理旧节点上残留的 Google/AI HTTP/2 长连接，避免 `agy` 继续复用旧连接撞 400。
- **GeoGuard 兜底**（`mihomo-smart-ha/src/core/geo-guard.mjs`）：若临时降级回机场池，后台每 15 秒增量扫描 `~/.gemini/antigravity-cli/log/acp-server-*.log`，仅对真正的 `FAILED_PRECONDITION (code 400)` 触发 72 小时拉黑并保留安全阀（至少留 6 个非港节点）。

### 5. 适用边界提示

- **Gemini / Antigravity / OpenAI API**：非常适合（Google 对自家 GCP 美西 IP 极其友好）。
- **Claude 个人订阅（Pro/Max）**：**不建议**直接用 GCP 机房 IP 注册或长期登录，Anthropic 对公有云 ASN 风控极严，易封号；如需独立 Claude 出口，建议另配独享静态 ISP/住宅代理并单独拆分 `claude.ai` 规则。

---

## 二、目录结构与本地敏感文件边界

| 路径 | 是否入 Git | 用途 |
| :--- | :---: | :--- |
| `mihomo-smart-ha/`（不含 `node_modules/` 与 `data/runtime/`） | ✅ | SmartHA 伴侣服务、多机场合体订阅中继 `/sub/all`、GeoGuard 源码 |
| `flclash-scripts/base-enhancement.js` | ✅ | FlClash 底层增强脚本（DNS / Sniffer / 11 规则集 / GCP `dialer-proxy` 注入逻辑） |
| `ruleset-cache/` | ✅ | 11 个开源规则集离线预置包（约 600 KB），加速新机首次启动 |
| `tools/bootstrap-local.mjs` | ✅ | 新机一键引导脚本（初始化 `runtime.json`、预置规则集、合成并校验覆写脚本） |
| `tools/rebuild-flclash-script.mjs` | ✅ | 根据本地凭据重新合成 `flclash-scripts/*.flclash.js` |
| `tools/provision-gcp-vm.mjs` | ✅ | 可选：在新 GCP 账号上按 Always Free 红线一键建机并生成本地凭据 |
| `gcp-landing.local.example.json` / `subscriptions.local.example.json` | ✅ | 脱敏模板文件 |
| `gcp-landing.local.json` | ❌ ignored | **本机私密**：GCP 公网 IP、UUID、Reality 密钥、shortId |
| `subscriptions.local.json` | ❌ ignored | **本机私密**：你的机场订阅链接列表与 FlClash 控制器地址 |
| `mihomo-smart-ha/data/runtime/` | ❌ ignored | **本机运行时**：`runtime.json`、离线节点缓存、日志、PID |
| `flclash-scripts/*.flclash.js` | ❌ ignored | **本机生成物**：内嵌本地 GCP 凭据/订阅的最终 FlClash 脚本 |

---

## 三、用 AI Agent 在新电脑上一键部署（推荐 Prompt）

在新 Windows 电脑装好 **Node.js (≥ 20)** 与 **FlClash**（已开启外部控制器 `127.0.0.1:9090`，无密码或记录密码），克隆本仓库后，把下面对应 Prompt 和你的私密凭据一起发给 Antigravity / Codex / Claude Code 即可全自动完成配置与验通。

### Prompt A：复用已有 GCP 落地机（换新电脑 / 多设备共用）

```text
请根据当前仓库的 README.md，在这台 Windows 电脑上帮我完成 FlClash + Mihomo Smart HA + GCP 美西专属 AI 落地机的完整部署与核验。

以下是我的本地私密凭据（请只写入已被 .gitignore 忽略的本地文件，严禁提交到 git 或写入任何 README/公开文档）：

1. 已有 GCP 落地机连接信息（写入根目录 gcp-landing.local.json，client 端无需 privateKey）：
- server: <填你的 GCP 公网 IP>
- port: 443
- sni: www.microsoft.com
- uuid: <填你的 UUID>
- publicKey: <填你的 Reality publicKey>
- shortId: <填你的 shortId>

2. 机场订阅链接（写入根目录 subscriptions.local.json，FlClash 控制器默认 http://127.0.0.1:9090）：
- Airport1: <填你的机场订阅链接 1>
- Airport2: <填你的机场订阅链接 2（可选）>

请按顺序执行并逐项验证：
1. 在 mihomo-smart-ha 目录安装依赖（Windows PowerShell 注意使用 npm.cmd install）。
2. 写入 gcp-landing.local.json 与 subscriptions.local.json（核对 git status 确认均为 untracked/ignored）。
3. 运行 `node tools/bootstrap-local.mjs`，生成并沙箱校验 `flclash-scripts/smart-ha-complete-with-play-reject.flclash.js`，并将 `ruleset-cache/` 预置进 `%APPDATA%\com.follow\clash\ruleset\`。
4. 启动 SmartHA 守护进程并配置 Windows 开机自启（注意用 Win32_Process Create 启动 Startup 中的 MihomoSmartHA.vbs 避免随终端退出），验证 `http://127.0.0.1:17890/sub/all` 与 `/api/geo-guard` 正常。
5. 引导我或在 FlClash 停稳状态下确认：FlClash 订阅指向 `http://127.0.0.1:17890/sub/all`，并将生成的 `smart-ha-complete-with-play-reject.flclash.js` 绑定为生效覆写脚本（不要在 FlClash 运行时直接改写其 database.sqlite）。
6. 最终实测并汇报：
   - Mihomo 探测 `🛡️ [GCP] 🇺🇸美西专属AI落地` 访问 `generativelanguage.googleapis.com`、`api.openai.com`、`gemini.google.com` 的延迟与状态；
   - `🤖 AI专线-高可用` 已由 SmartHA 自动锁定至 GCP 落地节点；
   - `🚀 场景总入口` 指向 `⚡ 日常非港-最低延迟`，实测 `api.ipify.org` 出口 IP 不是 GCP IP（确认日常流量隔离成功）。
```

### Prompt B：从零新建一台 GCP `$0/月` 落地机 + 本机全套部署

```text
请根据当前仓库的 README.md，先用我本机已登录的 gcloud CLI（Windows 用 gcloud.cmd）在 GCP 项目 `<填你的 PROJECT_ID>` 下按 Always Free 免费红线（us-west1-b + e2-micro + 10GB pd-standard + STANDARD 网络层 + sing-box VLESS/Reality 443 + 180 GiB 月流量熔断）新建专属 AI 落地机，初始化完成后清除 VM 的 startup-script 元数据；再结合以下机场订阅完成本机 FlClash + SmartHA 部署与全链路验通：
- Airport1: <填你的机场订阅链接 1>
- Airport2: <填你的机场订阅链接 2（可选）>

执行要求：
1. 可直接使用 `node tools/provision-gcp-vm.mjs --project <填你的 PROJECT_ID> --apply` 建机，并核验磁盘类型为 pd-standard、网络层为 STANDARD、串口日志显示 Setup COMPLETE 后立刻执行 remove-metadata 清理 startup-script。
2. 其余本地引导、FlClash 同步、SmartHA 自启与最终分流隔离实测同 README 的 Prompt A；严禁将任何 IP、密钥或订阅链接提交进 git。
```

---

## 四、手动安装步骤（不依赖 AI）

```powershell
# 1. 克隆仓库并安装 SmartHA 依赖（仅含 yaml 一个纯 JS 包）
git clone <你的仓库地址> C:\Users\你的用户名\Tools\flclash-smartha
cd C:\Users\你的用户名\Tools\flclash-smartha\mihomo-smart-ha
npm.cmd install
cd ..

# 2. 复制模板并填入真实凭据（这两个文件均已被 .gitignore 忽略）
Copy-Item gcp-landing.local.example.json gcp-landing.local.json
Copy-Item subscriptions.local.example.json subscriptions.local.json
# 用编辑器填好 gcp-landing.local.json 与 subscriptions.local.json

# 3. 一键初始化 runtime.json、预置规则集、合成并校验 FlClash 覆写脚本
node tools/bootstrap-local.mjs

# 4. 配置 SmartHA 开机自启并启动守护进程
node mihomo-smart-ha/bin/cli.mjs autostart on --data-dir mihomo-smart-ha/data/runtime

# 5. 在 FlClash 中完成两步绑定：
#    - 订阅地址填：http://127.0.0.1:17890/sub/all
#    - 覆写脚本选：flclash-scripts/smart-ha-complete-with-play-reject.flclash.js
#    - 开启外部控制器：127.0.0.1:9090
```

---

## 五、常用日常运维命令

```powershell
# 1. 修改了 base-enhancement.js / gcp-landing.local.json / 订阅后重新合成脚本
node tools/rebuild-flclash-script.mjs

# 2. 查看 SmartHA 实时状态与 GeoGuard 面板
#    浏览器打开 http://127.0.0.1:17890/
Invoke-RestMethod http://127.0.0.1:17890/api/geo-guard | ConvertTo-Json -Depth 4

# 3. 查看 GCP 落地机本月出站流量（180 GiB 熔断统计）
gcloud.cmd compute ssh ai-landing-usw1 --project=<PROJECT_ID> --zone=us-west1-b --command="cat /var/lib/egress-guard/state.json && systemctl is-active sing-box" --quiet

# 4. 运行内置单测
cd mihomo-smart-ha && npm.cmd test
```
