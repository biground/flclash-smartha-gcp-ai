#!/usr/bin/env node
// Generates fresh VLESS + Reality keys, writes gitignored gcp-landing.local.json,
// and optionally provisions an Always-Free GCP us-west1-b e2-micro STANDARD-tier VM
// with sing-box + 180 GiB/month NIC egress circuit-breaker.
//
// Usage:
//   node tools/provision-gcp-vm.mjs --project <GCP_PROJECT_ID> [--zone us-west1-b] [--name ai-landing-usw1] [--sni www.microsoft.com] [--limit-gib 180] [--apply]
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argVal = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const project = argVal('--project', '');
const zone = argVal('--zone', 'us-west1-b');
const instanceName = argVal('--name', 'ai-landing-usw1');
const sni = argVal('--sni', 'www.microsoft.com');
const egressLimitGiB = Number(argVal('--limit-gib', '180'));
const apply = args.includes('--apply');

if (!project) {
  console.error('Usage: node tools/provision-gcp-vm.mjs --project <GCP_PROJECT_ID> [--zone us-west1-b] [--name ai-landing-usw1] [--apply]');
  process.exit(1);
}

const allowedZones = ['us-west1-', 'us-central1-', 'us-east1-'];
if (!allowedZones.some((p) => zone.startsWith(p))) {
  console.error(`[ERROR] Zone ${zone} is NOT in GCP Always-Free US regions (us-west1 / us-central1 / us-east1). Refusing to avoid surprise charges.`);
  process.exit(1);
}

const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
const privRaw = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32);
const pubRaw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
const b64u = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

const cfg = {
  name: '🛡️ [GCP] 🇺🇸美西专属AI落地',
  project,
  zone,
  instanceName,
  server: '',
  port: 443,
  sni,
  uuid: crypto.randomUUID(),
  privateKey: b64u(privRaw),
  publicKey: b64u(pubRaw),
  shortId: crypto.randomBytes(8).toString('hex'),
  healthProbePort: 18080,
  healthProbePath: '/generate_204',
  egressLimitGiB,
};

const startupScript = `#!/usr/bin/env bash
set -euo pipefail
exec > >(tee -a /var/log/ai-landing-setup.log) 2>&1
echo "=== [$(date -u +%FT%TZ)] Starting AI Landing Proxy Setup ==="

cat >/etc/sysctl.d/99-bbr.conf <<'EOF'
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
EOF
sysctl --system || true

if [ ! -f /swapfile ]; then
  fallocate -l 512M /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=512
  chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

apt-get update -y && apt-get install -y curl jq ca-certificates
SB_TAG=$(curl -fsSL https://api.github.com/repos/SagerNet/sing-box/releases/latest | jq -r .tag_name)
SB_VER="\${SB_TAG#v}"
curl -fsSL "https://github.com/SagerNet/sing-box/releases/download/\${SB_TAG}/sing-box_\${SB_VER}_linux_amd64.deb" -o /tmp/sing-box.deb
dpkg -i /tmp/sing-box.deb && rm -f /tmp/sing-box.deb

mkdir -p /etc/sing-box
cat >/etc/sing-box/config.json <<'EOF'
{
  "log": { "level": "warn", "timestamp": true },
  "inbounds": [
    {
      "type": "vless",
      "tag": "vless-in",
      "listen": "::",
      "listen_port": 443,
      "users": [{ "uuid": "${cfg.uuid}", "flow": "xtls-rprx-vision" }],
      "tls": {
        "enabled": true,
        "server_name": "${cfg.sni}",
        "reality": {
          "enabled": true,
          "handshake": { "server": "${cfg.sni}", "server_port": 443 },
          "private_key": "${cfg.privateKey}",
          "short_id": ["${cfg.shortId}"]
        }
      }
    }
  ],
  "outbounds": [{ "type": "direct", "tag": "direct" }]
}
EOF
chmod 600 /etc/sing-box/config.json
sing-box check -c /etc/sing-box/config.json
systemctl enable --now sing-box

cat >/usr/local/sbin/ai-health-probe.py <<'PY'
#!/usr/bin/env python3
import asyncio

RESP_204 = b"HTTP/1.1 204 No Content\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n"
RESP_404 = b"HTTP/1.1 404 Not Found\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n"

async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        line = await asyncio.wait_for(reader.readline(), timeout=3.0)
        parts = line.split(b" ", 2)
        if len(parts) >= 2 and parts[0] in (b"GET", b"HEAD") and parts[1].split(b"?", 1)[0] == b"/generate_204":
            writer.write(RESP_204)
        else:
            writer.write(RESP_404)
        await writer.drain()
    except Exception:
        pass
    finally:
        try:
            writer.close()
            await writer.wait_closed()
        except Exception:
            pass

async def main() -> None:
    server = await asyncio.start_server(handle, host="0.0.0.0", port=${cfg.healthProbePort}, reuse_address=True)
    async with server:
        await server.serve_forever()

if __name__ == "__main__":
    asyncio.run(main())
PY
chmod 755 /usr/local/sbin/ai-health-probe.py

cat >/etc/systemd/system/ai-health-probe.service <<'EOF'
[Unit]
Description=Minimal HTTP 204 Health Probe for SmartHA AI Relay
After=network.target sing-box.service
BindsTo=sing-box.service

[Service]
Type=simple
ExecStart=/usr/bin/python3 /usr/local/sbin/ai-health-probe.py
Restart=on-failure
RestartSec=2
User=nobody
NoNewPrivileges=true
ProtectSystem=strict
PrivateTmp=true

[Install]
WantedBy=multi-user.target sing-box.service
EOF
systemctl daemon-reload
systemctl enable --now ai-health-probe.service

mkdir -p /var/lib/egress-guard
cat >/usr/local/sbin/egress-guard.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
LIMIT_GIB=${cfg.egressLimitGiB}
LIMIT_BYTES=$((LIMIT_GIB * 1024 * 1024 * 1024))
STATE_FILE="/var/lib/egress-guard/state.json"
IFACE=$(ip route show default | awk '{print $5; exit}')
[ -n "\${IFACE}" ] || exit 0
CUR_TX=$(cat "/sys/class/net/\${IFACE}/statistics/tx_bytes")
MONTH=$(date -u +%Y-%m)
if [ -f "\${STATE_FILE}" ]; then
  SAVED_MONTH=$(jq -r '.month // ""' "\${STATE_FILE}")
  LAST_RAW=$(jq -r '.last_raw_tx // 0' "\${STATE_FILE}")
  TOTAL=$(jq -r '.monthly_tx_bytes // 0' "\${STATE_FILE}")
  TRIPPED=$(jq -r '.tripped // false' "\${STATE_FILE}")
else
  SAVED_MONTH=""; LAST_RAW=\${CUR_TX}; TOTAL=0; TRIPPED=false
fi
if [ "\${SAVED_MONTH}" != "\${MONTH}" ]; then
  TOTAL=0; LAST_RAW=\${CUR_TX}
  if [ "\${TRIPPED}" = "true" ]; then TRIPPED=false; systemctl start sing-box || true; fi
fi
if [ "\${CUR_TX}" -ge "\${LAST_RAW}" ]; then DELTA=$((CUR_TX - LAST_RAW)); else DELTA=\${CUR_TX}; fi
TOTAL=$((TOTAL + DELTA))
if [ "\${TOTAL}" -ge "\${LIMIT_BYTES}" ] && [ "\${TRIPPED}" != "true" ]; then
  TRIPPED=true; systemctl stop sing-box || true
  logger -t egress-guard "TRIPPED: monthly_tx_bytes=\${TOTAL} reached \${LIMIT_GIB} GiB; stopped sing-box"
fi
GIB=$(awk "BEGIN {printf \\"%.3f\\", \${TOTAL}/1073741824}")
cat >"\${STATE_FILE}.tmp" <<JSON
{"month":"\${MONTH}","iface":"\${IFACE}","last_raw_tx":\${CUR_TX},"monthly_tx_bytes":\${TOTAL},"monthly_tx_gib":\${GIB},"limit_gib":\${LIMIT_GIB},"tripped":\${TRIPPED},"updated_at":"$(date -u +%FT%TZ)"}
JSON
mv "\${STATE_FILE}.tmp" "\${STATE_FILE}"
EOF
chmod +x /usr/local/sbin/egress-guard.sh

cat >/etc/systemd/system/egress-guard.service <<'EOF'
[Unit]
Description=GCP Monthly Egress Circuit Breaker
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/egress-guard.sh
EOF

cat >/etc/systemd/system/egress-guard.timer <<'EOF'
[Unit]
Description=Run GCP Monthly Egress Guard every 5 minutes
[Timer]
OnBootSec=1min
OnUnitActiveSec=5min
Persistent=true
[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now egress-guard.timer
/usr/local/sbin/egress-guard.sh
echo "=== [$(date -u +%FT%TZ)] AI Landing Proxy Setup COMPLETE ==="
`;

if (!apply) {
  console.log('[DRY-RUN] Verified Always-Free parameters:');
  console.log({ project, zone, instanceName, machineType: 'e2-micro', bootDisk: '10GB pd-standard', networkTier: 'STANDARD', sni, egressLimitGiB });
  console.log('Re-run with --apply to create the firewall rule, VM, and write gcp-landing.local.json.');
  process.exit(0);
}

const gcloudBin = process.platform === 'win32' ? 'gcloud.cmd' : 'gcloud';
const tmpScript = path.join(os.tmpdir(), `gcp-ai-landing-${Date.now()}.sh`);
fs.writeFileSync(tmpScript, startupScript.replace(/\r\n/g, '\n'), 'utf8');

try {
  try {
    execFileSync(gcloudBin, [
      'compute', 'firewall-rules', 'create', 'allow-ai-landing-443',
      `--project=${project}`, '--network=default', '--direction=INGRESS', '--priority=1000',
      '--action=ALLOW', '--rules=tcp:443', '--source-ranges=0.0.0.0/0', '--target-tags=ai-landing-proxy', '--quiet',
    ], { stdio: 'inherit' });
  } catch {
    console.log('[INFO] Firewall rule allow-ai-landing-443 may already exist; continuing.');
  }

  try {
    execFileSync(gcloudBin, [
      'compute', 'firewall-rules', 'create', `allow-ai-landing-health-${cfg.healthProbePort}`,
      `--project=${project}`, '--network=default', '--direction=INGRESS', '--priority=1000',
      '--action=ALLOW', `--rules=tcp:${cfg.healthProbePort}`, '--source-ranges=0.0.0.0/0', '--target-tags=ai-landing-proxy', '--quiet',
    ], { stdio: 'inherit' });
  } catch {
    console.log(`[INFO] Firewall rule allow-ai-landing-health-${cfg.healthProbePort} may already exist; continuing.`);
  }

  const out = execFileSync(gcloudBin, [
    'compute', 'instances', 'create', instanceName,
    `--project=${project}`, `--zone=${zone}`, '--machine-type=e2-micro',
    '--network-interface=network-tier=STANDARD,subnet=default',
    '--boot-disk-type=pd-standard', '--boot-disk-size=10GB',
    '--image-family=debian-12', '--image-project=debian-cloud',
    '--tags=ai-landing-proxy', `--metadata-from-file=startup-script=${tmpScript}`,
    '--format=json', '--quiet',
  ], { encoding: 'utf8' });

  const info = JSON.parse(out)[0];
  cfg.server = info?.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP || '';
  const outPath = path.join(ROOT, 'gcp-landing.local.json');
  fs.writeFileSync(outPath, JSON.stringify(cfg, null, 2), 'utf8');
  console.log('[OK] Created VM', instanceName, 'IP:', cfg.server);
  console.log('[OK] Saved local credentials to', outPath, '(gitignored)');
  console.log('[IMPORTANT] Wait ~45s for startup-script completion, then clear VM metadata:');
  console.log(`  ${gcloudBin} compute instances remove-metadata ${instanceName} --project=${project} --zone=${zone} --keys=startup-script --quiet`);
} finally {
  fs.rmSync(tmpScript, { force: true });
}
