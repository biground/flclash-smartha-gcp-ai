import net from 'node:net';

// Test processes may only connect to loopback listeners they created themselves.
// CLI subprocesses may inherit only ephemeral ports leased by the helper below.
// No fixed host/client port is whitelisted.
const ports = new Set((process.env.SMART_HA_FIXTURE_PORTS || '').split(',').filter(Boolean).map(Number));
const forbiddenPorts = new Set([17890, 9097, 12334]);
const listen = net.Server.prototype.listen;
const connect = net.Socket.prototype.connect;
net.Server.prototype.listen = function (...args) {
  this.once('listening', () => {
    const address = this.address();
    if (address && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address.address)) {
      ports.add(address.port);
      this.once('close', () => ports.delete(address.port));
    }
  });
  return listen.apply(this, args);
};
net.Socket.prototype.connect = function (...args) {
  const options = net._normalizeArgs(Array.isArray(args[0]) ? args[0] : args)[0];
  if (forbiddenPorts.has(Number(options.port)) || !ports.has(Number(options.port)) || !['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1'].includes(options.host ?? 'localhost')) {
    throw new Error('Test socket blocked: non-fixture destination');
  }
  return connect.apply(this, args);
};
const preload = `--import=${import.meta.url}`;
if (!process.env.NODE_OPTIONS?.includes(preload)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} ${preload}`.trim();
Object.assign(process.env, { NODE_USE_ENV_PROXY: '0', HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '*',
  GOTOOLCHAIN: 'local', GOPROXY: 'off', GOSUMDB: 'off', GOWORK: 'off' });

export async function leaseChildFixturePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  ports.add(port);
  const previous = process.env.SMART_HA_FIXTURE_PORTS;
  process.env.SMART_HA_FIXTURE_PORTS = [previous, port].filter(Boolean).join(',');
  return { port, release() {
    ports.delete(port);
    if (previous === undefined) delete process.env.SMART_HA_FIXTURE_PORTS;
    else process.env.SMART_HA_FIXTURE_PORTS = previous;
  } };
}
