import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth';

const router = Router();
router.use(authenticate, requireRole('ADMIN', 'OWNER'));
const PLAYLIST_URL = 'https://raw.githubusercontent.com/Free-TV/IPTV/master/playlist.m3u8';
type Result = { url: string; name: string; country: string; category: string; status: 'active' | 'inactive' | 'unknown'; checkedAt: string; httpStatus?: number; reason: string };
type Event = { at: string; level: 'info' | 'success' | 'warning' | 'error'; message: string };
const results = new Map<string, Result>();
const events: Event[] = [];
const CONCURRENCY = 16;
let scan: { running: boolean; startedAt: string | null; finishedAt: string | null; total: number; completed: number; active: number; inactive: number; unknown: number } = { running: false, startedAt: null, finishedAt: null, total: 0, completed: 0, active: 0, inactive: 0, unknown: 0 };

function log(level: Event['level'], message: string) {
  events.unshift({ at: new Date().toISOString(), level, message });
  if (events.length > 250) events.length = 250;
}
function attr(line: string, key: string) {
  return line.match(new RegExp(key + '="([^"]*)"', 'i'))?.[1]?.trim() || '';
}
function parsePlaylist(body: string) {
  const rows: { url: string; name: string; country: string; category: string }[] = [];
  let pending: { name: string; country: string; category: string } | null = null;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXTINF:')) {
      const comma = line.indexOf(',');
      pending = { name: (comma >= 0 ? line.slice(comma + 1).trim() : attr(line, 'tvg-name')) || 'Unknown channel', country: attr(line, 'tvg-country'), category: attr(line, 'group-title') };
    } else if (line && !line.startsWith('#') && /^https?:\/\//i.test(line) && pending) {
      rows.push({ ...pending, url: line });
      pending = null;
    }
  }
  return rows;
}
async function probe(channel: ReturnType<typeof parsePlaylist>[number]): Promise<Result> {
  let lastReason = 'No response';
  let lastStatus: number | undefined;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(channel.url, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0 VideoPlex IPTV Health Agent/1.0', Accept: 'application/vnd.apple.mpegurl, application/x-mpegURL, */*', Range: 'bytes=0-65535' },
        signal: AbortSignal.timeout(9000),
      });
      lastStatus = response.status;
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      const finalUrl = response.url || channel.url;
      if (response.status === 404 || response.status === 410) {
        return { ...channel, status: 'inactive', checkedAt: new Date().toISOString(), httpStatus: response.status, reason: 'Stream not found' };
      }
      if (response.status === 401 || response.status === 403 || response.status === 416 || response.status === 429 || response.status >= 500) {
        lastReason = `Provider returned HTTP ${response.status}; access may be restricted or temporary`;
      } else if (response.ok) {
        const sample = Buffer.from(await response.arrayBuffer()).subarray(0, 65536).toString('utf8');
        const looksHls = /#EXTM3U/i.test(sample) && /#EXTINF|#EXT-X-/i.test(sample);
        const isManifest = /\.m3u8(?:$|\?)/i.test(finalUrl) || contentType.includes('mpegurl');
        if (isManifest && !looksHls) {
          return { ...channel, status: 'inactive', checkedAt: new Date().toISOString(), httpStatus: response.status, reason: 'Invalid HLS playlist' };
        }
        return { ...channel, status: 'active', checkedAt: new Date().toISOString(), httpStatus: response.status, reason: 'Stream responded successfully' };
      } else {
        lastReason = `Provider returned HTTP ${response.status}`;
        if (response.status >= 400 && response.status < 500 && response.status !== 416) {
          return { ...channel, status: 'inactive', checkedAt: new Date().toISOString(), httpStatus: response.status, reason: lastReason };
        }
      }
    } catch (error: any) {
      lastReason = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'Connection timed out' : 'Network or TLS connection failed';
    }
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve, attempt * 500));
  }
  return { ...channel, status: 'unknown', checkedAt: new Date().toISOString(), httpStatus: lastStatus, reason: lastReason };
}
async function runScan() {
  if (scan.running) return;
  scan = { running: true, startedAt: new Date().toISOString(), finishedAt: null, total: 0, completed: 0, active: 0, inactive: 0, unknown: 0 };
  events.length = 0;
  results.clear();
  log('info', 'Fetching the IPTV source playlist');
  try {
    const response = await fetch(PLAYLIST_URL, { headers: { 'User-Agent': 'VideoPlex/1.0' }, signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`Playlist source returned HTTP ${response.status}`);
    const channels = parsePlaylist(await response.text());
    scan.total = channels.length;
    log('info', `Loaded ${channels.length} stream links. Starting ${CONCURRENCY} simultaneous checks.`);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, channels.length) }, async () => {
      while (true) {
        const index = cursor++;
        if (index >= channels.length) return;
        const channel = channels[index];
        const result = await probe(channel);
        results.set(channel.url, result);
        scan.completed++;
        scan[result.status]++;
        if (result.status === 'inactive') log('warning', `OFFLINE · ${result.name} — ${result.reason}`);
        else if (result.status === 'unknown') log('warning', `UNVERIFIED · ${result.name} — ${result.reason}`);
        else if (scan.completed % 25 === 0) log('success', `Verified ${scan.completed}/${scan.total} links`);
      }
    });
    await Promise.all(workers);
    scan.finishedAt = new Date().toISOString();
    log('success', `Scan complete: ${scan.active} active, ${scan.inactive} inactive, ${scan.unknown} unverified.`);
  } catch (error: any) {
    log('error', error?.message || 'IPTV scan failed');
  } finally {
    scan.running = false;
    scan.finishedAt ||= new Date().toISOString();
  }
}
export function isIptvChannelDisabled(url: string) {
  return results.get(url)?.status === 'inactive';
}
router.post('/scan', (_req, res) => {
  if (scan.running) return res.status(409).json({ error: 'A scan is already running', status: scan });
  void runScan();
  res.status(202).json({ message: 'IPTV health scan started', status: scan });
});
router.get('/status', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ...scan, events: [...events].reverse(), updatedAt: new Date().toISOString() });
});
router.get('/active.m3u', (_req, res) => {
  const active = [...results.values()].filter(item => item.status === 'active');
  if (!active.length) return res.status(409).type('text').send('No verified active streams are available yet. Run a scan first.');
  const lines = ['#EXTM3U'];
  for (const item of active) {
    const attrs = [item.country ? `tvg-country="${item.country.replace(/"/g, '')}"` : '', item.category ? `group-title="${item.category.replace(/"/g, '')}"` : ''].filter(Boolean).join(' ');
    lines.push(`#EXTINF:-1 ${attrs},${item.name.replace(/[\r\n]/g, ' ')}`, item.url);
  }
  res.setHeader('Content-Type', 'audio/x-mpegurl; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="videoplex-active.m3u"');
  res.send(lines.join('\n') + '\n');
});
export default router;
