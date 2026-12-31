import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = __dirname;
export const DATA_DIR = path.join(__dirname, 'data');
export const BRAIN_ROOT = path.resolve(os.homedir(), '.gemini', 'antigravity', 'brain');
export const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

let configuredProxyUrl = '';

export function setConfiguredProxy(url) {
  configuredProxyUrl = typeof url === 'string' ? url.trim() : '';
}

export function getProxyEnv(proxyOverride) {
  const raw = proxyOverride !== undefined ? String(proxyOverride || '').trim() : configuredProxyUrl;
  const env = {
    ...process.env,
    CCUSAGE_TELEMETRY_DISABLED: '1',
  };

  if (raw.toLowerCase() === 'direct' || raw.toLowerCase() === 'none') {
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
    delete env.NODE_USE_ENV_PROXY;
    return env;
  }

  const proxy = raw || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy || '';
  if (proxy) {
    env.NODE_USE_ENV_PROXY = '1';
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
  }
  return env;
}

export function getAgyCmd() {
  const localAgy = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
  if (process.platform === 'win32' && fs.existsSync(localAgy)) return localAgy;
  return process.platform === 'win32' ? 'agy.cmd' : 'agy';
}

export function writeJsonAtomic(filePath, data, { pretty = true } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
  );
  const serialized = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function readJsonSafe(filePath, fallback = null, { backupCorrupt = false } = {}) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    if (backupCorrupt) {
      console.error(`[utils] Failed to parse ${path.basename(filePath)}, backing up:`, err?.message || err);
      try {
        fs.renameSync(filePath, `${filePath}.corrupt.${Date.now()}`);
      } catch {
        // ignore backup error
      }
    }
    return fallback;
  }
}

export function resolveTranscriptPath(sessionId) {
  const id = String(sessionId || '').trim();
  if (!SAFE_ID_RE.test(id)) return null;
  const full = path.resolve(BRAIN_ROOT, id, '.system_generated', 'logs', 'transcript.jsonl');
  if (!full.startsWith(BRAIN_ROOT + path.sep)) return null;
  return full;
}

export function cleanUserRequestText(raw) {
  return String(raw || '')
    .replace(/<USER_REQUEST>/gi, '')
    .replace(/<\/USER_REQUEST>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatLocalDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
