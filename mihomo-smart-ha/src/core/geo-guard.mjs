import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

// ONLY match genuine model/executor 400 location rejections.
// Do NOT match background aicode_fallback.go ("Detected location: CN; falling back to CCPA"),
// which fires every 60s as a shadow warning even on healthy US/JP/TW nodes and would ban the whole pool.
const LOCATION_PATTERNS = [
  /FAILED_PRECONDITION\s*\(code 400\)\s*:\s*User location is not supported for the API use/i,
];

const GLOG_TS_RE = /^[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?/;

function parseGlogTimestampMs(line, nowMs) {
  const m = GLOG_TS_RE.exec(line);
  if (!m) return null;
  const ref = new Date(nowMs);
  const year = ref.getFullYear();
  const month = Number(m[1]) - 1;
  const day = Number(m[2]);
  const hour = Number(m[3]);
  const minute = Number(m[4]);
  const second = Number(m[5]);
  const ms = m[6] ? Number(m[6].slice(0, 3).padEnd(3, '0')) : 0;
  let candidate = new Date(year, month, day, hour, minute, second, ms).getTime();
  // Handle Dec 31 -> Jan 1 year rollover cleanly.
  if (candidate - nowMs > 180 * 86400 * 1000) {
    candidate = new Date(year - 1, month, day, hour, minute, second, ms).getTime();
  }
  return Number.isFinite(candidate) ? candidate : null;
}

export function isDaytimeWindow(nowMs = Date.now(), { dayStartMin = 9 * 60 + 30, dayEndMin = 21 * 60 + 30 } = {}) {
  const d = new Date(nowMs);
  const mins = d.getHours() * 60 + d.getMinutes();
  return mins >= dayStartMin && mins < dayEndMin;
}

/**
 * Watches Antigravity CLI acp-server-*.log incrementally for Google geo-block / CN-poisoning
 * errors and asks SmartHaEngine to immediately quarantine + fail over the active AI node.
 */
export class AgyGeoGuard {
  constructor({
    engine,
    logDir = join(homedir(), '.gemini', 'antigravity-cli', 'log'),
    dayIntervalMs = 15_000,
    nightIntervalMs = 15_000,
    dayStartMin = 9 * 60 + 30,
    dayEndMin = 21 * 60 + 30,
    freshnessWindowMs = 90_000,
    blockDurationMs = 72 * 3600 * 1000,
    graceMs = 25_000,
    now = Date.now,
    logger = null,
  } = {}) {
    this.engine = engine;
    this.logDir = logDir;
    this.dayIntervalMs = dayIntervalMs;
    this.nightIntervalMs = nightIntervalMs;
    this.dayStartMin = dayStartMin;
    this.dayEndMin = dayEndMin;
    this.freshnessWindowMs = freshnessWindowMs;
    this.blockDurationMs = blockDurationMs;
    this.graceMs = graceMs;
    this.now = now;
    this.logger = logger;

    this.running = false;
    this.startedAt = null;
    this.timer = null;
    this.scanning = null;
    this.offsets = new Map();
    this.lastScanAt = null;
    this.totalScans = 0;
    this.totalTriggers = 0;
    this.lastTrigger = null;
    this.lastError = null;
  }

  currentIntervalMs() {
    const day = isDaytimeWindow(this.now(), { dayStartMin: this.dayStartMin, dayEndMin: this.dayEndMin });
    return { day, intervalMs: day ? this.dayIntervalMs : this.nightIntervalMs };
  }

  getStatus() {
    const { day, intervalMs } = this.currentIntervalMs();
    return {
      enabled: true,
      running: this.running,
      logDir: this.logDir,
      window: day ? 'daytime (09:30-21:30)' : 'nighttime (21:30-09:30)',
      currentIntervalSec: Math.round(intervalMs / 1000),
      dayIntervalSec: Math.round(this.dayIntervalMs / 1000),
      nightIntervalSec: Math.round(this.nightIntervalMs / 1000),
      blockDurationHours: Math.round(this.blockDurationMs / 3600000),
      trackedFiles: this.offsets.size,
      startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : null,
      lastScanAt: this.lastScanAt ? new Date(this.lastScanAt).toISOString() : null,
      totalScans: this.totalScans,
      totalTriggers: this.totalTriggers,
      lastTrigger: this.lastTrigger,
      lastError: this.lastError,
    };
  }

  async primeOffsets() {
    try {
      const entries = await readdir(this.logDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !/^acp-server-.*\.log$/i.test(entry.name)) continue;
        const full = join(this.logDir, entry.name);
        try {
          const info = await stat(full);
          this.offsets.set(full, info.size);
        } catch { /* ignore vanished file */ }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') this.lastError = error.message;
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.startedAt = this.now();
    this.lastError = null;
    void this.primeOffsets().finally(() => {
      if (this.running) this.scheduleNext();
    });
  }

  scheduleNext() {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    const { intervalMs } = this.currentIntervalMs();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.scanNow().finally(() => {
        if (this.running) this.scheduleNext();
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  async stop() {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.scanning) {
      await Promise.allSettled([this.scanning]);
    }
  }

  async scanNow() {
    if (this.scanning) return this.scanning;
    this.scanning = this._scan().finally(() => { this.scanning = null; });
    return this.scanning;
  }

  async _scan() {
    const scanTime = this.now();
    this.lastScanAt = scanTime;
    this.totalScans += 1;
    this.lastError = null;

    let entries;
    try {
      entries = await readdir(this.logDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return { scannedFiles: 0, matched: false };
      this.lastError = error.message;
      return { scannedFiles: 0, matched: false, error: error.message };
    }

    let scannedFiles = 0;
    let latestHit = null;
    const recentCutoffMs = scanTime - 15 * 60 * 1000;

    for (const entry of entries) {
      if (!entry.isFile() || !/^acp-server-.*\.log$/i.test(entry.name)) continue;
      const full = join(this.logDir, entry.name);
      let info;
      try { info = await stat(full); } catch { continue; }
      if (info.mtimeMs < recentCutoffMs && !this.offsets.has(full)) continue;

      let prev = this.offsets.get(full);
      if (prev === undefined) {
        // Brand-new log file created after guard start: read from 0; pre-existing old file: start at EOF.
        prev = this.startedAt && info.mtimeMs >= this.startedAt - 2000 ? 0 : info.size;
        this.offsets.set(full, prev);
      }
      if (info.size < prev) prev = 0; // Truncated/rotated file.
      if (info.size === prev) continue;

      scannedFiles += 1;
      const maxRead = 512 * 1024;
      const startPos = info.size - prev > maxRead ? info.size - maxRead : prev;
      const length = info.size - startPos;
      let text = '';
      try {
        const fh = await open(full, 'r');
        try {
          const buf = Buffer.alloc(length);
          const { bytesRead } = await fh.read(buf, 0, length, startPos);
          text = buf.subarray(0, bytesRead).toString('utf8');
        } finally {
          await fh.close();
        }
      } catch { continue; }
      this.offsets.set(full, info.size);

      let lastLineTs = info.mtimeMs;
      for (const line of text.split(/\r?\n/)) {
        const parsedTs = parseGlogTimestampMs(line, scanTime);
        if (parsedTs !== null) lastLineTs = parsedTs;
        for (const pattern of LOCATION_PATTERNS) {
          const match = pattern.exec(line);
          if (!match) continue;
          if (scanTime - lastLineTs > this.freshnessWindowMs) continue;
          const detectedLocation = match[1] ? match[1].toUpperCase() : 'UNSUPPORTED';
          const reason = match[1]
            ? `Google AI detected location: ${detectedLocation}`
            : 'FAILED_PRECONDITION (400): User location is not supported for the API use';
          if (!latestHit || lastLineTs >= latestHit.timestampMs) {
            latestHit = { file: entry.name, detectedLocation, reason, timestampMs: lastLineTs };
          }
          break;
        }
      }
    }

    // Prune stale offsets map entries periodically if many old log files exist.
    if (this.offsets.size > 200) {
      const existing = new Set(entries.map(e => join(this.logDir, e.name)));
      for (const key of this.offsets.keys()) {
        if (!existing.has(key)) this.offsets.delete(key);
      }
    }

    if (!latestHit) return { scannedFiles, matched: false };

    const action = await this.engine.handleAiGeoBlock({
      reason: latestHit.reason,
      detectedLocation: latestHit.detectedLocation,
      sourceFile: latestHit.file,
      durationMs: this.blockDurationMs,
      graceMs: this.graceMs,
    });
    if (action?.acted) {
      this.totalTriggers += 1;
      this.lastTrigger = {
        at: new Date(scanTime).toISOString(),
        sourceFile: latestHit.file,
        detectedLocation: latestHit.detectedLocation,
        reason: latestHit.reason,
        ...action,
      };
      this.logger?.(`[GeoGuard] 拦截送中节点 ${action.blockedNode} (${latestHit.reason}) -> 切换至 ${action.switchedTo ?? '无可用替代'}，关闭旧连接 ${action.closedConnections ?? 0} 条\n`);
    }
    return { scannedFiles, matched: true, hit: latestHit, action };
  }
}
