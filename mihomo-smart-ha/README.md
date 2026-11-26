# Mihomo Smart HA (跨梯子高可用自动选点伴侣)

面向 **Clash Verge (Rev)**、**FlClash** 及其他基于 **Mihomo (Clash.Meta)** 内核开源代理客户端的跨梯子场景化高可用（HA）选点伴侣与全局覆写脚本生成器。

## 核心特性

1. **三大场景高可用自动选点（纯域名 / Rule-Set 分流，零 `PROCESS-NAME` 依赖）**
   - **`🔄 订阅更新-高可用` (`sub_update`)**：针对机场订阅域名独立选点，并内置本地**防炸订阅代拉网关（Last-Known-Good 快照保护）**，防止节点爆炸时拉取失败或错误页覆盖清空现有节点。
   - **`🤖 AI专线-高可用` (`ai_agy_codex`)**：仅按目标域名 / Rule-Set（内置 Antigravity / Google Gemini 与 Codex / OpenAI 域名，支持自定义 CPA / 反代域名与外部规则集）精准路由至专属高可用组，独立靶向测活。
   - **`⚡ 日常非港-最低延迟` (`daily_non_hk`)**：默认流量自动剔除香港节点（`香港|HK|HKG|Hong Kong|🇭🇰`）及流量/到期提示伪节点，按真实延迟 + 稳定性评分自动择优，具备熔断隔离与粘性防抖（Hysteresis）。
2. **无损单节点探测 & 安全演练锁（`dry-run` 默认开启）**
   - 通过 Mihomo 单节点测速接口 `GET /proxies/{name}/delay?url=...&expected=...` 并发测活，再读取节点详情的 `extra[原始探针URL]`，要求 `alive:true`、`delay > 0`，且存在历史时最近一条延迟为正；探测期间**绝不切换当前生效节点、不断活动连接**。
   - 首次启动默认处于 `dry-run`（只读观测模式），仅在用户显式开启 `active` 后才更新上述三个专属策略组。
3. **跨梯子无侵入接入**
   - 一键导出/订阅 Clash Verge 全局扩展脚本（JS）与 FlClash Override 脚本，不修改客户端源码，不影响后续梯子升级。

## 快速启动

需要 Node.js 20 或更新版本。在仓库根目录先安装依赖，再启动：

```sh
npm install
npm start
# 等价于：node ./bin/cli.mjs start
```

最低支持内核为 **Mihomo v1.19.34**，依赖节点详情的每 URL `extra.alive/history`、`empty-fallback` 与 `expected-status`。服务端唯一外部依赖为锁定版本的 `yaml`；导出的 universal / Verge / FlClash 覆写脚本仍为零外部依赖的独立 JS。三种脚本宿主的自动化验证使用 Node VM；没有连接真实 Clash Verge / FlClash 做内核实跑。

首次启动会打印 `🛡️ DRY-RUN (只读观测，不切节点)`，打开控制台显示的地址（默认 `http://127.0.0.1:17890/`）即可配置。控制器尚未启动或地址未配置正确时，面板仍可使用，测活失败会记录在运行状态中。

默认控制器地址为 `http://127.0.0.1:9097`，请根据客户端实际配置修改。已有数据目录会沿用保存的控制器、密钥、场景和模式；如之前启用了 `active`，下次也会沿用。需要重新以只读模式启动时显式传入 `--mode dry-run`：

```sh
node ./bin/cli.mjs start --data-dir ./data/runtime --port 17890 --mode dry-run
# 也可在启动时指定地址；密钥可随后在 Web 面板输入
node ./bin/cli.mjs start --controller http://127.0.0.1:9097 --mode dry-run
# 启动时直接从本机客户端配置导入地址与密钥
node ./bin/cli.mjs start --auto-discover --prefer-client flclash
```

也可以在面板点击「🔍 自动识别并导入（免输密钥）」。发现一个配置时立即导入；发现多个配置时选择要使用的客户端和文件。服务端直接读取并保存密钥，不会把明文密钥发送给浏览器；导入没有密钥的配置会清除之前保存的密钥。自动导入不会改变运行模式，也不会在导入过程中连接控制器。启动时与 `--controller` / `--secret` 同时使用时，以自动导入的结果为准；找不到匹配项则保留已有或命令行指定的设置并继续启动。

首次默认每 60 秒测活一次，启动时立即运行一轮。按 `Ctrl+C` 或发送 `SIGTERM` 会停止调度、等待进行中的周期并关闭 HTTP 服务。只需面板时使用 `--no-scheduler`，手动测活仍可用。

## CLI 命令

| 命令 / 选项 | 用途 |
| --- | --- |
| `start`（可省略） | 启动面板和调度器 |
| `--data-dir <dir>` | 数据目录，默认 `./data/runtime`，所有命令共用 |
| `start --port <port> --host <host>` | 覆盖监听配置；仅允许回环地址，`--port 0` 使用随机端口 |
| `start --controller <url> --secret <secret>` | 覆盖控制器地址和密钥 |
| `start --auto-discover` | 自动导入首个本机客户端配置的地址和密钥 |
| `start --auto-discover --prefer-client verge\|flclash` | 优先导入指定客户端；未找到时继续启动 |
| `start --mode dry-run` | 保存只读观测模式 |
| `start --mode active` | 保存并启用三场景自动接管 |
| `start --no-scheduler` | 本次不启动自动调度 |
| `export-override --client verge\|flclash\|universal` | 按最新保存配置生成 JS，默认 `universal` |
| `export-override --out <filepath>` | 保存脚本文件；省略时只输出脚本到 stdout |
| `export-override --client flclash --standalone` | 内嵌多个机场 URL，导出供手机独立运行的脚本，勿公开分享 |
| `autostart on` | 安装 Windows 当前用户无黑框开机自启，并在未在线时立即后台启动 |
| `autostart on --no-launch` | 只安装启动项，下次登录时启动 |
| `autostart off [--stop]` | 删除启动项；加 `--stop` 才鉴权关闭本伴侣守护进程 |
| `autostart status [--offline]` | 读取安装路径、监听地址、模式和在线状态；`--offline` 跳过网络探测 |
| `start --log-file <file>` | 后台日志落盘，并写入数据目录中的 `daemon.pid` 与身份凭据 |
| `doctor` | 只读加载本地配置、解析常见客户端配置文件，显示地址及是否设置密钥 |
| `help` / `--help` / `-h` | 中文使用说明，退出码为 0 |

```sh
node ./bin/cli.mjs export-override --client verge --out ./smart-ha.verge.js
node ./bin/cli.mjs export-override --client flclash --data-dir ./data/runtime
node ./bin/cli.mjs doctor --data-dir ./data/runtime
```

`doctor` 不发送任何网络请求，不启动调度器，也不修改运行配置。发现过程仅解析本地文件；当前默认搜索 Windows `APPDATA` 下的 Clash Verge Rev、Clash Verge、FlClash 常见目录，包括 `%APPDATA%\com.follow\clash`。其他平台或便携版可在面板手动填写地址和密钥。`export-override` 同样不会连接控制器或改写运行配置。

## Web 面板使用

1. 在控制器设置中点击自动识别并导入，必要时选择客户端配置；地址与密钥会直接保存。自定义远程或便携版可手动填写地址和密钥。
2. 添加订阅源并保存；多机场一起使用时，复制醒目的 **多机场合体订阅地址 `http://127.0.0.1:17890/sub/all`**，可先点「测试合体」。单机场也可继续用 `/sub/<id>`。新增或修改订阅 URL 会立即应用，无需重启服务。
3. 在 AI 场景中填写 CPA / 反代域名，每行一条，例如 `cpa.company.com`、`DOMAIN,relay.company.com`、`DOMAIN-SUFFIX,relay.company.com` 或 `DOMAIN-KEYWORD,codex`。也支持 `RULE-SET,ai-custom`；对应的规则提供者需存在于原配置或 AI 的 `ruleSets` 配置中。
4. 保持 dry-run，点击场景或全局测活，核对候选节点、推荐节点与熔断信息。AI 默认要求 OpenAI 和 Google 两个探针都成功；将副探针地址留空可仅使用主探针。手动测活即使在 active 模式下也只更新推荐。
5. 在底部选择客户端，复制或下载脚本，按下文装入客户端。确认三场景组已出现后，再在面板切换到 active，后续调度周期才会应用选择。

规则校验按逗号分隔的首段类型 token（忽略大小写）清理 `UID` 和所有 `PROCESS-` 开头的规则。Mihomo v1.19.34 的相关类型包括 `PROCESS-NAME`、`PROCESS-PATH`、`PROCESS-NAME-REGEX`、`PROCESS-PATH-REGEX`、`PROCESS-NAME-WILDCARD`、`PROCESS-PATH-WILDCARD` 和 `UID`；未来 `PROCESS-` 变体也会被清理。`AND` / `OR` / `NOT` 递归检查子条件，包含进程条件时删除整条逻辑规则；`SUB-RULE` 的条件也会检查。括号解析失败且含 `PROCESS-` 字样或 `UID` 条件 token 时保守删除并记 warning。直接编译与三种导出脚本均清理顶层本地规则、所有 `sub-rules` 数组，以及 `type: inline` 且 `behavior: classical` 的规则提供者中的进程规则；`domain` / `ipcidr` 负载保持原值，`DOMAIN,uid.example.com`、逻辑子条件 `DOMAIN,process-name.com` 这类合法域名不会被误删。清空的规则容器和对它们的悬空引用也会移除，并在编译摘要中记录 warning。外部 `ruleSets` 支持 `domain`、`ipcidr`、`classical`，格式支持 `yaml`、`text`、`mrs`；远程 HTTP classical Rule-Set 由客户端内核拉取，本服务无法检查其内容，**请勿配置含进程规则的远程 classical 源**。

场景的 HTTP 状态判据可通过配置 API / 编程调用调整；缺省值会合并进旧配置：

| 场景 | `expectedStatus` | `secondaryExpectedStatus` |
| --- | --- | --- |
| 订阅更新 | `200-399` | 不使用 |
| AI 专线 | `200-204,401` | `200-204` |
| 日常非港 | `200-204` | 不使用 |

OpenAI models 探针未带 API Key，正常连通地区可能返回 401；403 地区封禁或 5xx 错误页即使秒回也判失败。Google discovery 探针要求 200–204。自定义探针应按目标服务设置允许状态码，可使用 `200-204,401` 或 `200-204/401` 这样的范围列表，两种分隔符可混用，最多 28 段（超限时配置 API 返回明确的 400）。显式空字符串表示不限制目标状态。同一原始探针 URL 的状态判据必须一致，冲突时 Core、REST 和脚本导出统一拒绝；不同分隔符会先归一化再比较。导出的 `url-test` / `fallback` 组同步带有主探针的 `expected-status`；AI 双探针的共同判定由守护程序完成。

Mihomo v1.19.34 在目标状态不匹配时，`/delay` 仍可能返回 HTTP 200 和正延迟，只有节点详情的 `extra[完全相同的URL].alive` 为 false，最近历史延迟为 0。因此每次正延迟后立即读取该节点详情；同一客户端中的 `(节点名, URL)` 从 `/delay` 到详情读取串行，其他节点与 URL 可并发。缺少 `extra` 或对应 URL 时，`mihomo.requireTargetVerification` 默认 `true`，判定探测失败。兼容旧内核需通过配置 API / 编程调用显式设置 `false`；此时接受正延迟，但候选节点状态标记 `targetVerified:false`，无法保证排除快速 403/502。即使关闭此开关，明确的 `alive:false` 或非正数最新历史仍会失败。串行锁只协调本服务的请求；其他程序或内核健康检查仍可能更新同一 URL 状态，应保持其状态判据一致。

日常组与 AI 组的初始自动测速池优先使用非港节点。开启 `allowHkFallbackWhenAllNonHkDead` 时，主选择组保留香港成员供守护程序应急选用；日常组只在所有非港节点不可用时降级，非港恢复后自动回切。`HK02` 等紧凑名称与流量、到期提示使用覆写引擎和运行时一致的过滤逻辑。

主选择组与自动测速池分别设置过滤：允许香港应急降级时，主选择组仅排除伪节点；关闭降级时也排除香港。内部自动组名使用“优选”等不含香港标记的名称，空池统一回退 `REJECT`。默认香港正则不匹配裸字“港”，所以 `港澳台专线-台湾`、`连云港-日本专线` 不会被误排；保留香港、旗帜、带字母边界的 HK/HKG（包括 `HK01`）。Hong 与 Kong 之间只允许普通空格、点、下划线、连字符、NBSP，不使用 `\s` 或环视。

正则的**语法兼容**与**实测范围**分开看待：默认模式使用 JS、Go regexp 和内核 `dlclark/regexp2` 都支持的基础语法；v1.19.34 的实际 `exclude-filter` 引擎是 regexp2。自动化在 JS 和导出脚本 VM 中验证上述名称与 NBSP，并用 Go 标准库检查语法及代表样本；这不等于已经执行 regexp2 或真实内核，也不保证自定义模式在所有 Unicode 输入上语义一致。

控制器密钥仅接受合法 HTTP Header 的 ASCII 空格/可见字符，拒绝控制字符。HTTP、核心与覆写入口统一将探测超时限定为 1–30000 ms，控制器地址不得包含 query / fragment，场景名不得占用内部自动组名。运行错误会掩码当前密钥及 Bearer 凭据。停止调度时会取消等待配置更新的旧代际周期、禁止未发送的切换，并等待已在途任务排空；并发手动测活若请求了尚未覆盖的场景，会在当前周期结束后补跑。

修改域名、场景组名或其他脚本配置后，需要重新导出或下载脚本并在客户端重新加载。服务动态生成的是最新脚本，之前复制到客户端的脚本仍是当时的配置快照。

## Clash Verge Rev 接入

Clash Verge Rev 的全局扩展脚本接收配置对象并通过 `main(config)` 返回修改后的配置，参见[官方脚本说明](https://www.clashverge.dev/guide/script.html)。

1. 从面板下载 Verge 脚本，或执行 `node ./bin/cli.mjs export-override --client verge --out ./smart-ha.verge.js`。
2. 在客户端订阅页找到全局扩展脚本，打开编辑器，粘贴脚本并保存、启用。已有自定义脚本时先自行合并逻辑，保持一个 `main` 入口；菜单名称可能随版本变化。
3. 重新加载当前订阅，确认存在 `🚀 场景总入口` 和三个场景组。保持客户端的规则模式，让生成的域名规则与最终 `MATCH` 生效。
4. 将客户端实际 External Controller 地址填入本服务面板，先观测推荐，再启用 active。守护程序只写三个专属选择组，不修改全局选择或关闭连接。

扩展按顺序执行，后续订阅扩展可能覆盖全局脚本结果；若组或规则未出现，检查其他扩展的处理顺序，参见[官方扩展说明](https://www.clashverge.dev/guide/extend.html)。

## FlClash 接入

FlClash 的脚本覆写也使用接收并返回配置对象的 JavaScript `main`，参见[维护者对脚本覆写的说明](https://github.com/chen08209/FlClash/issues/2741)。

1. 从面板选择 FlClash 下载，或执行 `node ./bin/cli.mjs export-override --client flclash --out ./smart-ha.flclash.js`。
2. 在客户端的覆写 / 脚本入口新增 JavaScript 脚本，粘贴文件内容，启用并应用到当前配置；不要粘贴到 YAML 扩展配置输入框。
3. 重新加载当前配置，确认三场景组已生成，并使用规则模式。
4. 在本服务面板填写 FlClash 的 External Controller 地址和密钥，以 dry-run 测活验证后再切换 active。

上述接入步骤依据客户端公开说明整理；本仓库自动化测试验证脚本在 Node VM 中执行与 Mock 控制器交互，未替代真实客户端及内核兼容性验证。

## 两个机场合在一起：`/sub/all`

在面板的「订阅源」中添加两个机场的原始订阅 URL、分别命名并启用，保存后将客户端的远程订阅地址设置为：

```text
http://127.0.0.1:17890/sub/all
```

端口跟随伴侣的实际监听端口。这里的 `127.0.0.1` 指运行客户端的这台电脑，因此伴侣也应运行在同一台电脑。无需在客户端再分别导入两个机场；保留一个合体订阅，再启用本服务的全局 JS 脚本，三场景策略组就能从混合节点池中选路。

每家机场独立拉取、独立维护 LKG：例如 A 正常更新而 B 返回 502，输出 A 的新节点和 B 的历史可用节点。B 没有历史缓存时仍返回 A 的节点，用 `X-SmartHA-Degraded-Sources` 标明缺失源；全部已启用源不可用才返回 502，无已启用源返回 400。禁用、删除或修改 URL 后，不会继续交付旧来源的缓存。`all`（包括 `ALL` 等大小写变体）为保留 ID。

合体支持 Clash/Mihomo YAML，以及 Base64 或原文分享链接。节点加 `[机场名] ` 前缀；仍重名时追加 ` #2`、` #3`，同订阅内的 `dialer-proxy` 引用同步更新。HTTP/file/inline provider 的键名按订阅 ID 隔离，HTTP provider 中的实际节点由内核拉取；`X-SmartHA-Node-Count` 只统计已展开节点，不预估远程 provider 数量。默认请求带 `User-Agent: clash.meta/v1.19.34`，编程调用可用 headers 覆盖。

输出包含可直接加载的 `PROXY` 选择组，以及 `GEOIP,LAN,DIRECT`、`GEOIP,CN,DIRECT`、`MATCH,PROXY` 基础规则。开启全局 JS 后生成三场景组；机场已有规则继续参与分流，最终 `MATCH` 前若缺少 `GEOIP,CN,DIRECT` 则自动补齐，已有大小写变体或带 `no-resolve` 的同类规则不会重复添加。

脚本会自动接管不会产生循环依赖的原订阅顶层 `select` 组（如 `节点选择`、`PROXY`）：原规则与 DoH `nameserver` / `fallback` 中的 `#节点选择` 引用会自动重绑至 `⚡ 日常非港-最低延迟`（`overseas-ai` 等 AI 规则集自动重绑至 `🤖 AI专线-高可用`），同时将该原选择组候选收敛为高可用场景组并标记 `hidden: true`，避免 `store-selected` 记忆锁死在失效单节点或在规则模式面板造成干扰；被生成组通过节点拨号链或 provider 依赖的原组保持不变。

玩瓦罗兰特等国服游戏时保持客户端的**规则模式**，并确保客户端可用的 GeoIP 数据包含 CN。国内 IP 在没有更早显式代理规则命中时走 `DIRECT`；兜底规则不能覆盖前面已有的强制代理规则，也不能改变客户端全局代理模式。需要检查特定游戏时，在客户端连接列表确认其目标 IP 命中国内直连规则。

## Windows 无黑框开机自启

在仓库目录运行一次（不需要管理员权限）：

```powershell
node ./bin/cli.mjs autostart on --data-dir ./data/runtime --auto-discover --prefer-client verge
node ./bin/cli.mjs autostart status --data-dir ./data/runtime
# 仅安装，下次登录再启动
node ./bin/cli.mjs autostart on --data-dir ./data/runtime --no-launch
# 移除自启，当前后台进程继续运行
node ./bin/cli.mjs autostart off --data-dir ./data/runtime
# 移除自启并优雅停止该数据目录对应的守护进程
node ./bin/cli.mjs autostart off --data-dir ./data/runtime --stop
```

`on` 可带 `--port`、`--host`、`--controller`、`--secret`、`--mode dry-run|active`、`--auto-discover`、`--prefer-client verge|flclash`。这些初始化参数在安装时就保存到 `<dataDir>/runtime.json`，`--no-launch` 也会保存；传入自动发现或客户端偏好时，安装期间执行一次发现导入，有匹配项时优先于命令行控制器设置。默认沿用已有配置，首次为 dry-run；首次设为 active 时表示允许自动接管。自启需要固定的 1–65535 端口，监听地址限本机回环。控制器密钥只保存在运行配置中，不会重复写入 `autostart.json` 或状态输出。

启动项位于 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\MihomoSmartHA.vbs`，通过 `WScript.Shell.Run cmd, 0, False` 隐藏运行 `<dataDir>/autostart-runner.mjs`，支持含空格及中文的路径。安装后先探测配置的本机 `/api/health`；未在线则通过 `wscript.exe //B` 拉起，并最多等待约 5 秒就绪。`autostart.json` 只保存启动所需的数据目录、日志路径及可选的 `--no-scheduler`，不锁定模式、地址、端口或控制器，也不在每次登录时重新自动发现。网页保存的最新 active/dry-run 模式及连接配置会在重启后继续使用；`autostart status` 也读取这份最新运行配置。更新自启参数时，已在线进程不会立即重启，新参数在下次启动时应用。

日志在 `<dataDir>/daemon.log`；每次启动时超过 2 MiB 就截断保留最后 1 MiB。PID 在 `<dataDir>/daemon.pid`，身份与随机关闭凭据在 `<dataDir>/daemon.json`。`off --stop` 核对 CLI 路径、PID、运行实例身份并向本伴侣发送鉴权关闭请求，等待调度与服务排空；不会根据陈旧 PID 直接终止其他 Node 进程。普通前台启动没有守护身份记录时，使用原控制台的 Ctrl+C 关闭。

非 Windows 平台若不传 `--startup-dir` 会提示不支持。自动化验证必须显式指定临时 `--startup-dir`、临时数据目录和随机测试端口；只读检查可加 `--offline`。请保留仓库和 Node 安装位置，移动后重新执行 `autostart on`。

## 迁移到其他设备

**① 另一台 Windows + FlClash：推荐同构部署伴侣。**

1. 在新电脑安装 Node.js 20+、复制仓库并执行 `npm install`。
2. 启动 FlClash，再执行 `node ./bin/cli.mjs autostart on --auto-discover --prefer-client flclash`。打开本机面板，配置两个机场与 AI / CPA 域名。
3. 在 FlClash 导入该电脑的 `http://127.0.0.1:17890/sub/all`，从面板导出普通 FlClash JS 脚本并启用，重新加载配置、保持规则模式。
4. 先用 dry-run 检查推荐与目标服务连通性，再在面板开启 active。每台 Windows 独立保留自己的缓存、状态和开机启动项。

**② 手机 Android + FlClash：使用独立多机场脚本，无需 Node 或后台伴侣。**

1. 在电脑面板保存两个已启用订阅、AI / CPA 域名及非港策略。
2. 在底部选择 FlClash，勾选「📱 移动端独立多机场模式」，下载或复制 JS，并通过私密方式传到手机。
3. 手机 FlClash 导入任意能加载的基础配置，在 JavaScript 覆写中添加该脚本并启用、应用到当前配置。
4. 重新加载配置，保持规则模式；内核直接拉取两个机场的 HTTP `proxy-providers`，加入三场景混池，自动测速优选非港节点，并按配置保留全部非港不可用时的香港应急回退。

也可在电脑命令行导出：

```sh
node ./bin/cli.mjs export-override --client flclash --standalone --out ./smart-ha.android.js
```

REST 对应 `GET /api/override?client=flclash&standalone=1`（JSON）及 `GET /override.js?client=flclash&standalone=1`（JS 文件）。只有显式开启 standalone 才内嵌已启用订阅的完整 URL；默认普通导出继续省略订阅 token、路径和用户凭据。独立脚本头部有醒目的 `WARNING`，**含机场访问凭据，请勿公开分享**。修改电脑上的订阅或域名后需重新导出并传到手机。

独立模式不连接电脑的 `/sub/all`，也不运行伴侣的评分、防抖、熔断或 AI 双探针逻辑；这些设备上的自动恢复由 Mihomo 内核原生的 `url-test` / `fallback` 和 provider 缓存负责，不拥有电脑端的独立 LKG 网关。建议 Android FlClash 使用 Mihomo v1.19.34 或更新兼容内核；订阅 URL 需在手机网络环境下可直接访问。

Provider 字段对照固定版本的 [parser.go](https://raw.githubusercontent.com/MetaCubeX/mihomo/v1.19.34/adapter/provider/parser.go) 与 [override.go](https://raw.githubusercontent.com/MetaCubeX/mihomo/v1.19.34/adapter/provider/override.go)：`type: http`、URL、`./proxy_providers/smartha_<id>.yaml`、3600 秒更新、300 秒健康检查及 `expected-status`、`override.additional-prefix`。脚本将这些 provider 加入三场景与自动组的 `use`，不会将其自身的 `proxy` 绑回混池组。

## 订阅代拉与数据存储

运行配置、模式、健康状态和熔断信息保存在 `<dataDir>/runtime.json`；订阅的有效正文与元数据保存在 `<dataDir>/sub-cache/<id>-<URL的SHA256>.txt` 和对应的 `.meta.json`。缓存及在途请求均按 ID 与完整目标 URL 隔离；同 ID 修改 URL 后不会返回旧 URL 的 LKG，禁用或删除订阅后 `/sub/:id` 拒绝服务，正在拉取的旧响应也不再交付。磁盘上的旧 URL 缓存保留但隔离；旧版只有 ID 的缓存无法证明来源，因此不会继续使用，需成功在线拉取以建立新快照。本地快照使用原子替换，配置文件仍有意保存控制器密钥和原始订阅 URL；HTTP 配置接口会隐藏控制器密钥，运行错误和健康记录则经脱敏后保存。

首次成功拉取合法节点后才建立 Last-Known-Good 快照。上游超时、返回 Cloudflare 502 HTML 或无效节点内容时，已有有效缓存会以 HTTP 200 返回，并携带 `X-SmartHA-From-Cache: true`；无有效缓存则返回 HTTP 502，不输出空订阅覆盖节点。HTTP 头 `X-SmartHA-Source` 表示在线通道或缓存来源。

`relayOptions.maxPayloadBytes` 默认 8 MiB：先拒绝超限 Content-Length，再累计响应解压后的流式字节，超限即取消流并回退同 URL 的 LKG；本地缓存读取同样检查文件大小并限制实际读取量。正文校验也有 8 MiB 上限。`relayOptions.maxConcurrentFetches` 默认 3，限制不同订阅 ID 的总并发。服务端用 `yaml` 解析整个单文档 mapping，启用重复键拒绝和最多 100 的别名展开复杂度限制，不注册可执行或自定义 tag；支持锚点、合并键、多行引号、null 字段及 YAML 双引号转义（包括 `\e`）。解析失败、重复 `proxies` / `proxy-providers`、非 mapping 顶层或非法节点池会拒绝。节点要求非空 name/type/server 和 1–65535 的整数端口，排除 direct/reject/策略组；端口也接受内核弱类型解码支持的整数字符串（如 `"443"`、'443'、`"+443"`、`"0x1bb"`），按 Go base 0 处理八进制和数字分隔符，不修剪字符串内的前后空白，拒绝小数及越界值。inline provider 复用同一节点校验；http provider 校验 URL，file provider 校验 path。`udp: true`、`tls: true`、`alterId: 0` 保留 YAML 原生类型，不对可选字段叠加类型限制。未闭合的 `rules: [` 不会覆盖 LKG；合法锚点正文会在线交付并更新快照。

分享链接校验对齐 Mihomo v1.19.34 converter.go，未知协议行按内核行为忽略。覆盖全部 18 个 scheme：`hysteria`、`hysteria2`、`hy2`、`hysteria2+realm`、`hy2+realm`、`tuic`、`trojan`、`vless`、`vmess`、`ss`、`ssr`、`socks`、`socks5`、`socks5h`、`http`、`https`、`anytls`、`mierus`。外层支持标准 Base64（有无 padding）和原文链接列表；SSR 接受标准及 URL-safe Base64（有无 padding），百分号十六进制大小写等价。与 Go 解码器一致接受非零的 Base64 尾部未用位；旧式整体 SS authority 使用无 padding 的标准 Base64，SIP002 用户信息按转换器的回退次序解码，并保留 plugin 查询。SSR 要有六字段和 `/?`，查询语法错误会跳过整行；其他 URI 的可选错误查询项按内核 `URL.Query()` 行为忽略。

VMess JSON 需字符串 `ps`、非空 `add` / `id` 和有效 `port`，也支持 VMess AEAD URI；VLESS/VMess URI 检查用户信息、主机端口与 WebSocket `ed` 整数。支持查询参数、方括号 IPv6 和 VLESS Base64 主机端口。Hysteria2/hy2 及 `+realm` 分支支持多端口，可省略端口并默认 443；realm token/auth 不额外设为必填。AnyTLS 按转换器要求主机端口；Mieru 的 `mierus` 按配对的重复 `port` / `protocol` 参数逐节点计数，端口范围放行，坏整数项跳过。校验优先保证兼容性，只拒绝确定不可用的内容；计数为 0 时拒绝并保留 LKG。这项结构校验不证明远端连通性、凭据有效性或所有可选传输参数可用。转换条件参见固定版本的 [converter.go](https://raw.githubusercontent.com/MetaCubeX/mihomo/v1.19.34/common/convert/converter.go)、[base64.go](https://raw.githubusercontent.com/MetaCubeX/mihomo/v1.19.34/common/convert/base64.go) 与 [v.go](https://raw.githubusercontent.com/MetaCubeX/mihomo/v1.19.34/common/convert/v.go)。

默认代拉按顺序尝试 Mihomo 本地代理、Node 原生直连和同 URL 的 LKG 缓存。每次拉取通过当前控制器的 `GET /configs` 读取 `mixed-port`，未开启时使用 HTTP `port`；代理连接固定走本机回环，HTTPS 使用证书校验的 CONNECT 隧道，最多跟随 5 次重定向。代理请求要求上游返回未压缩内容，并在流式读取时限制字节数；若上游忽略要求返回压缩内容，该通道失败后继续尝试直连。编程接入显式传入 `relayOptions.channels` 或 `relayOptions.fetcher` 时继续使用调用方提供的传输方式。客户端侧代理提供者的安全绑定由生成脚本处理。纯 provider 配置的节点名单在脚本生成时不可见，自动兜底依赖客户端内核；测试按固定版本的 `use` + `exclude-filter` 语义展开成员后接入 Mock，验证 JP+HK / 纯 HK 的可达链及降级恢复。

## 编程调用

```js
import { createSmartHaRuntime, createAppServer } from './src/index.mjs';

const runtime = createSmartHaRuntime({ dataDir: './data/runtime', config: { mode: 'dry-run' } });
const app = createAppServer(runtime);
await app.start(17890, '127.0.0.1');
runtime.startScheduler();
// 关闭：await runtime.stopScheduler(); await app.stop();
```

工厂构造时仅加载本地快照，不发请求，也不自动调度。`updateConfig(patch)` 校验并保存配置，立即更新订阅代拉列表；`buildOverrideArtifact(client)` 使用最新配置生成脚本。`runHealthCheckCycle({ scenarioId, applySwitch: false })` 可显式只观测；根入口同时导出契约、覆写、核心、服务器和 Mock API。根入口与运行时的 `discoverLocalControllers(options)` 会移除明文密钥；运行时 `applyDiscoveredController({ configPath, client })` 在服务端保存匹配项，仅返回脱敏结果，`configPath` 优先于 `client`。

## 测试

```sh
npm test
# 按模块：npm run test:override / test:core / test:server / test:e2e
```

默认命令运行 `override`、`core`、`server`、`e2e` 与 R005/R007/R009 回归。`test/fixtures/subscription-corpus.json` 汇总历轮报告及编码边界；统一测试对每份合法语料检查校验、在线交付、LKG 正文/元数据更新、离线重启和冷启动，对每份反例检查拒绝、LKG 字节不变及冷启动失败。R005 专项逐条覆盖 B01–B09 / N01–N03，使用临时目录与网络白名单；HK 正则回归额外调用本地 Go 标准库（测试机需安装 Go，禁止自动下载工具链和模块），实际验证 RE2 编译与名称分类。前端回归解析 HTML 并将原始 app.js 的表单处理器接入真实 REST；`node test/helpers/browser-fixture.mjs` 可启动完全无控制器网络的随机端口页面，用于 Chrome 原生表单复核。E2E 覆盖 dry-run 零切换、双探针筛选、active 选点、502 与超时熔断、非港降级与恢复、订阅热更新与持久缓存、CLI 子进程及服务关闭。CLI 只读命令的子进程禁用网络，发现测试仅使用临时客户端配置文件。

## 安全测试红线

开发与自动化测试**严禁**连接或操作宿主机正在运行的真实代理客户端，所有单测与集成测试均针对内置 `MockMihomoServer`（绑定 `127.0.0.1:0` 随机端口）执行。
