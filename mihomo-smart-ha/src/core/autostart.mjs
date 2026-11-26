import { spawn } from 'node:child_process';
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { writeAtomic } from './snapshot.mjs';

const cliPath = fileURLToPath(new URL('../../bin/cli.mjs', import.meta.url));
const loopback = new Set(['127.0.0.1', 'localhost', '::1']);
const stateFile = dataDir => join(dataDir, 'autostart.json');
export const daemonFile = dataDir => join(dataDir, 'daemon.json');
export const pidFile = dataDir => join(dataDir, 'daemon.pid');
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const urlFor = config => {
  if (!loopback.has(config.host) || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('自启监听地址必须是回环地址，端口必须为 1 至 65535');
  return `http://${config.host === '::1' ? '[::1]' : config.host}:${config.port}`;
};

export function resolveStartupDir(startupDir, platform = process.platform) {
  if (startupDir) return resolve(startupDir);
  if (platform !== 'win32') throw new Error('当前平台不支持 Windows 开机自启；测试时请显式传入 --startup-dir 临时目录');
  if (!process.env.APPDATA) throw new Error('未设置 APPDATA，无法定位 Windows Startup 目录，请传入 --startup-dir');
  return join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

async function health(config) {
  try {
    const response = await fetch(`${urlFor(config)}/api/health`, { signal: AbortSignal.timeout(300), redirect: 'error' });
    if (response.status === 200) return await response.json();
    await response.body?.cancel();
    return null;
  } catch { return null; }
}

export async function openDaemonLog(path) {
  await mkdir(dirname(path), { recursive: true });
  try {
    const info = await stat(path);
    if (info.size > 2 * 1024 * 1024) {
      const file = await open(path, 'r');
      const tail = Buffer.alloc(1024 * 1024);
      try { await file.read(tail, 0, tail.length, info.size - tail.length); }
      finally { await file.close(); }
      await writeAtomic(path, tail);
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const log = createWriteStream(path, { flags: 'a', mode: 0o600 });
  await new Promise((resolveOpen, reject) => { log.once('open', resolveOpen); log.once('error', reject); });
  return log;
}

export async function stopDaemon(dataDir) {
  let daemon, pid;
  try { daemon = await readJson(daemonFile(dataDir)); pid = Number((await readFile(pidFile(dataDir), 'utf8')).trim()); }
  catch { return { stopped: false, reason: '没有可验证的守护进程记录' }; }
  if (daemon.cliPath !== cliPath || !Number.isSafeInteger(pid) || pid < 1 || daemon.pid !== pid || typeof daemon.token !== 'string' || daemon.token.length < 32) {
    return { stopped: false, reason: '进程身份记录不匹配，拒绝停止' };
  }
  const status = await health(daemon);
  if (status?.daemon?.pid !== pid || status.daemon.instanceId !== daemon.instanceId) return { stopped: false, reason: '守护进程未在线或身份不匹配，未停止其他进程' };
  const response = await fetch(`${urlFor(daemon)}/api/daemon/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
    body: '{}', signal: AbortSignal.timeout(2000), redirect: 'error' });
  await response.text();
  if (!response.ok) throw new Error('守护进程拒绝关闭请求');
  const deadline = Date.now() + 5000;
  do {
    try { if ((await readJson(daemonFile(dataDir))).instanceId !== daemon.instanceId) return { stopped: true }; }
    catch (error) { if (error.code === 'ENOENT') return { stopped: true }; throw error; }
    await sleep(100);
  } while (Date.now() < deadline);
  throw new Error('守护进程未在 5 秒内完成优雅关闭');
}

async function launch(runner, startupFile) {
  const executable = process.platform === 'win32' ? 'wscript.exe' : process.execPath;
  const args = process.platform === 'win32' ? ['//B', '//Nologo', startupFile] : [runner];
  const child = spawn(executable, args, { detached: true, windowsHide: true, stdio: 'ignore' });
  await new Promise((resolveSpawn, reject) => { child.once('spawn', resolveSpawn); child.once('error', reject); });
  child.unref();
}

export async function manageAutostart(action, { dataDir, startupDir, values = {}, runtime }) {
  const startupFile = join(resolveStartupDir(startupDir), 'MihomoSmartHA.vbs');
  if (action === 'off') {
    await rm(startupFile, { force: true });
    return { installed: false, startupFile, ...(values.stop ? await stopDaemon(dataDir) : {}) };
  }
  const config = runtime.getConfig();
  const target = { host: config.listenHost, port: config.listenPort, mode: config.mode };
  const address = urlFor(target);
  if (action === 'status') {
    let installed = false;
    try { installed = (await stat(startupFile)).isFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { installed, startupFile, address, mode: target.mode,
      online: values.offline ? null : Boolean((await health(target))?.ok) };
  }
  if (action !== 'on') throw new Error('autostart 操作必须为 on、off 或 status');
  // CLI initialization flags are already merged into this runtime. Persist them
  // once; future logins must load the latest panel changes without overrides.
  await runtime.updateConfig({});
  if (values['auto-discover'] || values['prefer-client']) await runtime.applyDiscoveredController({ client: values['prefer-client'] });
  const args = ['start', '--data-dir', dataDir, '--log-file', join(dataDir, 'daemon.log'), ...(values['no-scheduler'] ? ['--no-scheduler'] : [])];
  const saved = { schemaVersion: 1, cliPath, args };
  const runner = join(dataDir, 'autostart-runner.mjs');
  await writeAtomic(stateFile(dataDir), JSON.stringify(saved, null, 2));
  const source = `import { readFileSync, appendFileSync } from 'node:fs';\nimport { runCli } from ${JSON.stringify(new URL('../../bin/cli.mjs', import.meta.url).href)};\n` +
    `const config = JSON.parse(readFileSync(${JSON.stringify(stateFile(dataDir))}, 'utf8'));\n` +
    `runCli(config.args).catch(error => { appendFileSync(${JSON.stringify(join(dataDir, 'daemon.log'))}, '启动失败：' + error.message + '\\n'); process.exitCode = 1; });\n`;
  await writeAtomic(runner, source);
  const command = [process.execPath, runner].map(path => {
    if (/["\r\n]/.test(path)) throw new Error('自启路径不能包含双引号或换行');
    return `"${path}"`;
  }).join(' ');
  // WScript reads BOM-less .vbs as the legacy system code page. Keep the file
  // ASCII and construct non-ASCII path characters explicitly (including surrogates).
  const literal = '"' + command.replaceAll('"', '""').replace(/[^\x20-\x7e]/g, char => `" & ChrW(${char.charCodeAt(0)}) & "`) + '"';
  await writeAtomic(startupFile, `Set shell = CreateObject("WScript.Shell")\r\ncmd = ${literal}\r\nshell.Run cmd, 0, False\r\n`);
  if (values['no-launch']) return { installed: true, startupFile, address, mode: target.mode, online: null };
  if ((await health(target))?.ok) return { installed: true, startupFile, address, mode: target.mode, online: true, alreadyRunning: true };
  await launch(runner, startupFile);
  const deadline = Date.now() + 5000;
  do {
    if ((await health(target))?.ok) return { installed: true, startupFile, address, mode: target.mode, online: true };
    await sleep(100);
  } while (Date.now() < deadline);
  throw new Error(`开机启动项已安装，但后台守护未在 5 秒内就绪，请检查 ${join(dataDir, 'daemon.log')}`);
}
