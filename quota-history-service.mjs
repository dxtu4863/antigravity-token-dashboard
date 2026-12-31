import path from 'node:path';
import { DATA_DIR, readJsonSafe, writeJsonAtomic } from './utils.mjs';

const QUOTA_HISTORY_FILE = path.join(DATA_DIR, 'quota-history.json');
const MAX_POINTS = 2000;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const MIN_RECORD_INTERVAL_MS = 45 * 1000;

let storeCache = null;

function loadStore() {
  if (storeCache) return storeCache;
  const parsed = readJsonSafe(QUOTA_HISTORY_FILE, null);
  if (parsed && Array.isArray(parsed.points)) {
    storeCache = {
      points: parsed.points,
      alertedResets: parsed.alertedResets && typeof parsed.alertedResets === 'object' ? parsed.alertedResets : {},
    };
  } else {
    storeCache = { points: [], alertedResets: {} };
  }
  return storeCache;
}

function saveStore(store) {
  const cutoff = Date.now() - MAX_AGE_MS;
  store.points = store.points.filter((p) => p && Number.isFinite(p.ts) && p.ts >= cutoff).slice(-MAX_POINTS);
  const keys = Object.keys(store.alertedResets || {});
  if (keys.length > 40) {
    for (const k of keys.slice(0, keys.length - 40)) {
      delete store.alertedResets[k];
    }
  }
  try {
    writeJsonAtomic(QUOTA_HISTORY_FILE, store, { pretty: false });
  } catch (err) {
    console.error('[quota-history] Failed to persist:', err?.message || err);
  }
}

export function parseQuotaBuckets(agyQuota) {
  const groups = agyQuota?.data?.command?.data?.groups || [];
  const buckets = groups.flatMap((g) => g.buckets || []);
  const b5h = buckets.find((b) => b.window === '5h') || null;
  const bWeekly = buckets.find((b) => b.window === 'weekly') || null;
  return { b5h, bWeekly };
}

export function recordQuotaSnapshot(agyQuota) {
  const { b5h, bWeekly } = parseQuotaBuckets(agyQuota);
  if (!b5h && !bWeekly) return null;

  const store = loadStore();
  const now = Date.now();
  const point = {
    ts: now,
    f5h: typeof b5h?.remaining_fraction === 'number' ? Number(b5h.remaining_fraction.toFixed(4)) : null,
    r5h: b5h?.reset_time || null,
    fwk: typeof bWeekly?.remaining_fraction === 'number' ? Number(bWeekly.remaining_fraction.toFixed(4)) : null,
    rwk: bWeekly?.reset_time || null,
  };

  const last = store.points[store.points.length - 1];
  if (last) {
    const dt = now - last.ts;
    const same5h = last.f5h === point.f5h || (last.f5h != null && point.f5h != null && Math.abs(last.f5h - point.f5h) < 0.002);
    const sameWk = last.fwk === point.fwk || (last.fwk != null && point.fwk != null && Math.abs(last.fwk - point.fwk) < 0.002);
    const sameResets = last.r5h === point.r5h && last.rwk === point.rwk;
    if (dt < MIN_RECORD_INTERVAL_MS || (same5h && sameWk && sameResets && dt < 10 * 60 * 1000)) {
      return last;
    }
  }

  store.points.push(point);
  saveStore(store);
  return point;
}

function computeHistoryMetrics(sessions, windowStartMs, nowMs, usedPct) {
  if (!Array.isArray(sessions) || !sessions.length) {
    return null;
  }

  let windowTokens = 0;
  let windowCostUsd = 0;
  let windowSessions = 0;
  let windowActiveMinutes = 0;

  for (const s of sessions) {
    const endMs = s.lastActivity ? Date.parse(s.lastActivity) : NaN;
    const startMs = s.firstActivity ? Date.parse(s.firstActivity) : endMs;
    if (Number.isNaN(endMs)) continue;
    if (endMs < windowStartMs || startMs > nowMs) continue;

    // Proportional overlap if a session spanned across windowStartMs
    const durMs = Math.max(60 * 1000, endMs - startMs);
    const ovStart = Math.max(windowStartMs, startMs);
    const ovEnd = Math.min(nowMs, endMs);
    const ratio = Math.max(0.1, Math.min(1, (ovEnd - ovStart) / durMs));

    windowTokens += Number(s.totalTokens || 0) * ratio;
    windowCostUsd += Number(s.totalCost || 0) * ratio;
    windowActiveMinutes += Math.min(180, Math.max(1, (ovEnd - ovStart) / 60000));
    windowSessions += 1;
  }

  const elapsedHours = Math.max(0.25, (nowMs - windowStartMs) / 3600000);
  const activeHours = Math.max(0.25, windowActiveMinutes / 60);
  const historyBurnPctPerHour = usedPct > 0.5 ? Number((usedPct / elapsedHours).toFixed(2)) : null;
  const activeBurnPctPerHour = usedPct > 0.5 && windowSessions > 0 ? Number((usedPct / activeHours).toFixed(2)) : null;
  const impliedCapacityTokens = usedPct >= 2 && windowTokens > 0 ? Math.round(windowTokens / (usedPct / 100)) : null;
  const impliedCapacityUsd = usedPct >= 2 && windowCostUsd > 0 ? Number((windowCostUsd / (usedPct / 100)).toFixed(2)) : null;

  return {
    windowTokens: Math.round(windowTokens),
    windowCostUsd: Number(windowCostUsd.toFixed(2)),
    windowSessions,
    windowActiveMinutes: Math.round(windowActiveMinutes),
    elapsedHours: Number(elapsedHours.toFixed(2)),
    historyBurnPctPerHour,
    activeBurnPctPerHour,
    impliedCapacityTokens,
    impliedCapacityUsd,
  };
}

function computeBucketAnalytics(points, fKey, rKey, currentBucket, windowMs, { sessions = [], cycleDurationMs = 5 * 3600 * 1000 } = {}) {
  const now = Date.now();
  const remainingFraction = typeof currentBucket?.remaining_fraction === 'number' ? currentBucket.remaining_fraction : null;
  const resetTime = currentBucket?.reset_time || null;
  const resetMs = resetTime ? Date.parse(resetTime) : NaN;
  const minutesToReset = Number.isFinite(resetMs) ? Math.max(0, (resetMs - now) / 60000) : null;

  if (remainingFraction === null) {
    return {
      remainingPct: null,
      resetTime,
      minutesToReset,
      burnPctPerHour: null,
      liveBurnPctPerHour: null,
      historyBurnPctPerHour: null,
      activeBurnPctPerHour: null,
      rateSource: 'none',
      etaMinutes: null,
      willExhaustBeforeReset: false,
      status: 'unknown',
      samplesInWindow: 0,
      history: null,
    };
  }

  const remainingPct = Math.max(0, Math.min(100, remainingFraction * 100));
  const usedPct = Math.max(0, 100 - remainingPct);

  // 1) Live snapshot burn rate
  const valid = [];
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i];
    if (p[fKey] === null || p[fKey] === undefined) continue;
    if (resetTime && p[rKey] && p[rKey] !== resetTime) break;
    if (valid.length > 0) {
      const newer = valid[valid.length - 1];
      if (newer[fKey] - p[fKey] >= 0.12) break;
    }
    valid.push(p);
    if (now - p.ts > windowMs * 4) break;
  }
  valid.reverse();

  const series = [...valid];
  const lastSample = series[series.length - 1];
  if (!lastSample || now - lastSample.ts > 5000) {
    series.push({ ts: now, [fKey]: remainingFraction });
  }

  let baseline = null;
  const recentCutoff = now - windowMs;
  for (const p of series) {
    if (p.ts >= recentCutoff && now - p.ts >= 3 * 60 * 1000) {
      baseline = p;
      break;
    }
  }
  if (!baseline && series.length >= 2) {
    const first = series[0];
    if (now - first.ts >= 3 * 60 * 1000) {
      baseline = first;
    }
  }

  let liveBurnPctPerHour = null;
  if (baseline) {
    const elapsedHours = (now - baseline.ts) / 3600000;
    const droppedPct = (baseline[fKey] - remainingFraction) * 100;
    if (elapsedHours > 0 && droppedPct > 0.05) {
      liveBurnPctPerHour = Number((droppedPct / elapsedHours).toFixed(2));
    } else if (elapsedHours >= 0.1) {
      liveBurnPctPerHour = 0;
    }
  }

  // 2) History conversation-based burn rate (works immediately even with 1 snapshot!)
  const cycleStartMs = Number.isFinite(resetMs)
    ? Math.max(now - cycleDurationMs, resetMs - cycleDurationMs)
    : now - cycleDurationMs;
  const hist = computeHistoryMetrics(sessions, cycleStartMs, now, usedPct);
  const historyBurnPctPerHour = hist?.historyBurnPctPerHour ?? null;

  // Choose best available burn rate: prefer live drop when positive, otherwise fall back to history-inferred rate
  let burnPctPerHour = null;
  let rateSource = 'none';
  if (liveBurnPctPerHour !== null && liveBurnPctPerHour > 0) {
    burnPctPerHour = liveBurnPctPerHour;
    rateSource = 'live';
  } else if (historyBurnPctPerHour !== null && historyBurnPctPerHour > 0) {
    burnPctPerHour = historyBurnPctPerHour;
    rateSource = 'history';
  } else if (liveBurnPctPerHour === 0) {
    burnPctPerHour = 0;
    rateSource = 'live';
  }

  let etaMinutes = null;
  let willExhaustBeforeReset = false;
  if (burnPctPerHour !== null && burnPctPerHour > 0) {
    etaMinutes = Math.round((remainingPct / burnPctPerHour) * 60);
    if (minutesToReset !== null && etaMinutes < minutesToReset) {
      willExhaustBeforeReset = true;
    }
  }

  let status = 'ok';
  if (remainingPct < 20 || (willExhaustBeforeReset && etaMinutes !== null && etaMinutes <= 45)) {
    status = 'critical';
  } else if (remainingPct < 45 || willExhaustBeforeReset) {
    status = 'warn';
  } else if (burnPctPerHour === 0 || burnPctPerHour === null) {
    status = 'idle';
  }

  return {
    remainingPct: Number(remainingPct.toFixed(1)),
    usedPct: Number(usedPct.toFixed(1)),
    resetTime,
    minutesToReset: minutesToReset !== null ? Math.round(minutesToReset) : null,
    burnPctPerHour,
    liveBurnPctPerHour,
    historyBurnPctPerHour,
    activeBurnPctPerHour: hist?.activeBurnPctPerHour ?? null,
    rateSource,
    etaMinutes,
    willExhaustBeforeReset,
    status,
    samplesInWindow: series.length,
    history: hist,
  };
}

export function getQuotaAnalytics(agyQuota, { maxHistoryPoints = 180, sessions = [] } = {}) {
  const store = loadStore();
  if (agyQuota) {
    recordQuotaSnapshot(agyQuota);
  }
  const { b5h, bWeekly } = parseQuotaBuckets(agyQuota);
  const points = store.points || [];

  let chartPoints = points;
  if (points.length > maxHistoryPoints) {
    const step = Math.ceil(points.length / maxHistoryPoints);
    chartPoints = points.filter((_, idx) => idx % step === 0 || idx === points.length - 1);
  }

  return {
    history: chartPoints.map((p) => ({
      ts: p.ts,
      pct5h: p.f5h !== null && p.f5h !== undefined ? Number((p.f5h * 100).toFixed(1)) : null,
      pctWeekly: p.fwk !== null && p.fwk !== undefined ? Number((p.fwk * 100).toFixed(1)) : null,
    })),
    totalPoints: points.length,
    b5h: computeBucketAnalytics(points, 'f5h', 'r5h', b5h, 90 * 60 * 1000, {
      sessions,
      cycleDurationMs: 5 * 3600 * 1000,
    }),
    bWeekly: computeBucketAnalytics(points, 'fwk', 'rwk', bWeekly, 24 * 60 * 60 * 1000, {
      sessions,
      cycleDurationMs: 7 * 24 * 3600 * 1000,
    }),
  };
}

export function checkLeftoverQuotaAlert(agyQuota, userSettings = {}) {
  if (userSettings.leftoverAlertEnabled === false) return null;
  const { b5h, bWeekly } = parseQuotaBuckets(agyQuota);
  const store = loadStore();
  const now = Date.now();
  const thresholdMin = Number(userSettings.leftoverAlertMinutes || 30);
  const minRemainPct = Number(userSettings.leftoverAlertMinPct || 40);

  const candidates = [
    { key: '5h', bucket: b5h, maxWindowMin: thresholdMin },
    { key: 'weekly', bucket: bWeekly, maxWindowMin: Math.max(thresholdMin, 120) },
  ];

  for (const c of candidates) {
    const b = c.bucket;
    if (!b || typeof b.remaining_fraction !== 'number' || !b.reset_time) continue;
    const remainPct = b.remaining_fraction * 100;
    const resetMs = Date.parse(b.reset_time);
    if (!Number.isFinite(resetMs)) continue;
    const minsLeft = (resetMs - now) / 60000;
    if (minsLeft > 0 && minsLeft <= c.maxWindowMin && remainPct >= minRemainPct) {
      const alertKey = `${c.key}:${b.reset_time}`;
      if (store.alertedResets[alertKey]) continue;
      store.alertedResets[alertKey] = new Date().toISOString();
      saveStore(store);
      return {
        bucket: c.key,
        remainingPct: Math.round(remainPct),
        minutesToReset: Math.max(1, Math.round(minsLeft)),
        resetTime: b.reset_time,
      };
    }
  }
  return null;
}
