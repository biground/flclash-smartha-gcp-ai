#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { createSmartHaRuntime, createAppServer } from '../src/index.mjs';
import { writeAtomic } from '../src/core/snapshot.mjs';
import { daemonFile, pidFile, manageAutostart, openDaemonLog } from '../src/core/autostart.mjs';

const help = `Mihomo Smart HA — 跨客户端高可用伴侣（Node.js 20+）

用法：node ./bin/cli.mjs [命令] [选项]

命令：
  start             启动本机 Web 面板与调度器；省略命令时默认 start
  export-override   导出全局 JavaScript 扩展脚本
  doctor            只读检查配置、解析本机 Clash Verge / FlClash 配置文件
  autostart on|off|status  管理 Windows 无黑框开机自启
  help              显示本说明

通用选项：
  --data-dir <目录>  数据目录，默认 ./data/runtime
  --help, -h        显示本说明并正常退出

start 选项（省略时沿用已保存配置）：
  --port <端口>     Web 端口，首次默认 17890；0 表示系统分配随机端口
  --host <地址>     回环监听地址，首次默认 127.0.0.1
  --controller <url> Mihomo External Controller 的 HTTP(S) 地址
  --secret <密钥>   控制器密钥，也可随后在面板输入
  --auto-discover   自动导入本机客户端控制器地址与密钥
  --prefer-client verge|flclash  自动导入时选择客户端
  --mode dry-run|active
                    首次默认 dry-run；active 允许自动切换专属策略组
  --no-scheduler    仅启动面板，暂停自动测活；手动测活仍可用
  --log-file <文件> 将守护日志写入文件，超过 2 MiB 时保留尾部；记录 daemon.pid

autostart 选项：
  --startup-dir <目录> 自定义 Startup 目录；自动化测试必须使用临时目录
  on 支持 start 的连接、端口、模式和自动发现参数；安装时保存，登录时沿用最新配置
  --no-launch      on 只安装启动项，不立即拉起进程
  --stop           off 同时通过身份验证优雅关闭本伴侣，绝不按 PID 盲杀
  --offline        status 只读启动文件，不探测监听端口

export-override 选项：
  --client verge|flclash|universal  客户端类型，默认 universal
  --out <文件>      写入脚本文件；省略时仅将脚本输出到 stdout
  --standalone      内嵌多机场 URL，适合 Android FlClash；含凭据请勿外传

示例：
  node ./bin/cli.mjs
  node ./bin/cli.mjs start --controller http://127.0.0.1:9097 --mode dry-run
  node ./bin/cli.mjs export-override --client verge --out ./smart-ha.js
  node ./bin/cli.mjs doctor

doctor 和 export-override 不启动调度器、不连接控制器、不改写运行配置。
启动后按 Ctrl+C 可关闭 HTTP 服务并等待进行中的测活结束。
`;

/** Also usable by embedders; close() shares the SIGINT/SIGTERM shutdown path. */
export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout } = {}) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    'data-dir': { type: 'string' }, port: { type: 'string' }, host: { type: 'string' },
    controller: { type: 'string' }, secret: { type: 'string' }, mode: { type: 'string' },
    client: { type: 'string' }, out: { type: 'string' }, 'no-scheduler': { type: 'boolean' },
    'auto-discover': { type: 'boolean' }, 'prefer-client': { type: 'string' },
    standalone: { type: 'boolean' }, 'startup-dir': { type: 'string' },
    'no-launch': { type: 'boolean' }, stop: { type: 'boolean' }, offline: { type: 'boolean' },
    'log-file': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  } });
  const command = positionals[0] ?? 'start';
  if (values.help || command === 'help') { stdout.write(help); return; }
  if ((positionals.length > (command === 'autostart' ? 2 : 1)) || !['start', 'export-override', 'doctor', 'autostart'].includes(command)) throw new Error('命令无效，请使用 --help 查看用法');
  if (command === 'autostart' && !['on', 'off', 'status'].includes(positionals[1])) throw new Error('autostart 操作必须为 on、off 或 status');
  const dataDir = resolve(values['data-dir'] ?? './data/runtime');
  const config = {};
  if (command === 'start' || (command === 'autostart' && positionals[1] === 'on')) {
    if (values['prefer-client'] !== undefined && !['verge', 'flclash'].includes(values['prefer-client'])) throw new Error('--prefer-client 必须为 verge 或 flclash');
    if (values.mode !== undefined) {
      if (!['dry-run', 'active'].includes(values.mode)) throw new Error('--mode 必须为 dry-run 或 active');
      config.mode = values.mode;
    }
    if (values.port !== undefined) {
      if (!/^\d+$/.test(values.port) || Number(values.port) > 65535) throw new Error('--port 必须为 0 至 65535 的整数');
      config.listenPort = Number(values.port);
    }
    if (values.host !== undefined) config.listenHost = values.host;
    if (values.controller !== undefined) config.mihomo = { controllerUrl: values.controller };
    if (values.secret !== undefined) config.mihomo = { ...config.mihomo, secret: values.secret };
  }
  const runtime = createSmartHaRuntime({ dataDir, config });
  if (command === 'autostart') {
    const result = await manageAutostart(positionals[1], { dataDir, startupDir: values['startup-dir'], values, runtime });
    stdout.write(`开机自启：${result.installed ? '已安装' : '未安装'}\n启动文件：${result.startupFile}\n`);
    if (result.address) stdout.write(`监听地址：${result.address}；模式：${result.mode}\n`);
    if ('online' in result) stdout.write(`后台状态：${result.online === null ? '未探测' : result.online ? '在线' : '离线'}\n`);
    if ('stopped' in result) stdout.write(`关闭结果：${result.stopped ? '已优雅停止' : result.reason}\n`);
    return result;
  }
  if (command === 'export-override') {
    const { script } = runtime.buildOverrideArtifact(values.client ?? 'universal', { standalone: values.standalone });
    if (values.out !== undefined) {
      const path = resolve(values.out);
      await writeAtomic(path, script);
      stdout.write(`已导出扩展脚本：${path}\n`);
    } else stdout.write(script);
    return;
  }
  if (command === 'doctor') {
    const saved = runtime.getConfig();
    stdout.write(`只读诊断（仅解析文件，不发送网络请求）\n数据配置：${join(dataDir, 'runtime.json')}\n`);
    stdout.write(`当前模式：${saved.mode}\n已配置控制器：${saved.mihomo.controllerUrl}；密钥：${saved.mihomo.secret ? '已设置' : '未设置'}\n`);
    const { detected } = await runtime.discoverLocalControllers();
    if (!detected.length) stdout.write('未在常见目录发现控制器；可在面板手动输入地址与密钥。\n');
    for (const item of detected) stdout.write(`${item.client}：${item.controllerUrl}；密钥：${item.hasSecret ? '已设置' : '未设置'}\n  配置文件：${item.configPath}\n`);
    return;
  }

  const log = values['log-file'] ? await openDaemonLog(resolve(values['log-file'])) : null;
  if (log) stdout = log;
  const daemon = log ? { pid: process.pid, instanceId: randomUUID(), token: randomUUID(), cliPath: fileURLToPath(import.meta.url), host: runtime.getConfig().listenHost } : null;
  const app = createAppServer(runtime, { daemon, onShutdown: () => close() });
  let closing;
  const onSignal = () => { void close().catch(() => { stdout.write('关闭服务失败，请检查运行目录权限。\n'); process.exitCode = 1; }); };
  const close = () => {
    if (!closing) {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      closing = Promise.all([runtime.stopScheduler(), app.stop()]).then(async () => {
        if (daemon) {
          try {
            if (JSON.parse(await readFile(daemonFile(dataDir), 'utf8')).instanceId === daemon.instanceId) {
              await rm(pidFile(dataDir), { force: true });
              await rm(daemonFile(dataDir), { force: true });
            }
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
          stdout.write('守护进程已优雅关闭。\n');
        }
        if (log) await new Promise(resolveEnd => log.end(resolveEnd));
      });
    }
    return closing;
  };
  try {
    if (values['auto-discover']) {
      const result = await runtime.applyDiscoveredController({ client: values['prefer-client'] });
      if (result.applied) stdout.write(`已自动导入 ${result.applied.client} 控制器：${result.applied.controllerUrl}\n`);
      else stdout.write('未发现匹配的本机客户端控制器配置；继续启动面板，可手动设置。\n');
    }
    const saved = runtime.getConfig();
    const address = await app.start(saved.listenPort, saved.listenHost);
    if (daemon) {
      daemon.port = address.port;
      await writeAtomic(daemonFile(dataDir), JSON.stringify(daemon));
      await writeAtomic(pidFile(dataDir), String(process.pid));
    }
    await runtime.updateConfig({}); // Persist explicit flags without resetting an existing mode.
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    stdout.write(`\n${saved.mode === 'active' ? '⚡ ACTIVE (自动高可用接管)' : '🛡️ DRY-RUN (只读观测，不切节点)'}\n`);
    stdout.write(`Web 面板：http://${address.family === 'IPv6' ? '[::1]' : '127.0.0.1'}:${address.port}/\n数据目录：${dataDir}\n`);
    if (!values['no-scheduler']) runtime.startScheduler();
    return { runtime, app, close };
  } catch (error) {
    if (log) stdout.write(`启动失败：${error.message}\n`);
    await close();
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runCli().catch(error => { process.stderr.write(`启动或命令执行失败：${error.message}\n使用 --help 查看中文说明。\n`); process.exitCode = 1; });
}
