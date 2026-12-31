import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { enrichStatsWithMultiSourcePricing } from './pricing-service.mjs';
import { getQuotaAnalytics, recordQuotaSnapshot } from './quota-history-service.mjs';
import {
  APP_ROOT,
  DATA_DIR,
  getAgyCmd,
  getProxyEnv,
  readJsonSafe,
  resolveTranscriptPath,
  writeJsonAtomic,
} from './utils.mjs';

const CACHE_TTL_MS = 15000;
const PERIOD_CACHE_TTL_MS = 10 * 60 * 1000;
const QUOTA_CACHE_TTL_MS = 45 * 1000;
const RUNNING_CACHE_TTL_MS = 8 * 1000;
const REFLECTIONS_FILE = path.join(DATA_DIR, 'reflections.json');

export function listReflections() {
  const parsed = readJsonSafe(REFLECTIONS_FILE, [], { backupCorrupt: true });
  return Array.isArray(parsed) ? parsed : [];
}

function saveReflectionRecord(record) {
  try {
    const list = listReflections();
    list.unshift(record);
    writeJsonAtomic(REFLECTIONS_FILE, list.slice(0, 50));
  } catch (err) {
    console.error('[stats] Failed to save reflection:', err?.message || err);
  }
}

export function deleteReflection(id) {
  try {
    const next = listReflections().filter((r) => r.id !== id);
    writeJsonAtomic(REFLECTIONS_FILE, next);
    return next;
  } catch (err) {
    console.error('[stats] Failed to delete reflection:', err?.message || err);
    return listReflections();
  }
}

let cache = { timestamp: 0, data: null };
let periodCache = { timestamp: 0, weekly: [], monthly: [] };
let quotaCache = { timestamp: 0, value: null };
let quotaInflight = null;
let runningCache = { timestamp: 0, value: false };
let runningInflight = null;
let pricingUpdatedAt = null;
let inflightPromise = null;

function resolveNativeCcusageBin() {
  const pkgName = `ccusage-${process.platform}-${process.arch}`;
  const exeName = process.platform === 'win32' ? 'ccusage.exe' : 'ccusage';
  const candidate = path.join(APP_ROOT, 'node_modules', '@ccusage', pkgName, 'bin', exeName);
  return fs.existsSync(candidate) ? candidate : null;
}

function runCcusage(subcommand, { offline = true } = {}) {
  return new Promise((resolve, reject) => {
    const nativeBin = resolveNativeCcusageBin();
    const localBin = path.join(
      APP_ROOT,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'ccusage.cmd' : 'ccusage'
    );

    let cmd;
    let baseArgs;
    let useShell = false;
    const env = getProxyEnv();

    if (nativeBin) {
      // Call native binary directly with windowsHide: true — zero console flash!
      cmd = nativeBin;
      baseArgs = ['antigravity', subcommand, '--json'];
    } else if (fs.existsSync(localBin)) {
      cmd = localBin;
      baseArgs = ['antigravity', subcommand, '--json'];
      useShell = process.platform === 'win32';
    } else {
      cmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
      baseArgs = ['--yes', 'ccusage@latest', 'antigravity', subcommand, '--json'];
      useShell = process.platform === 'win32';
    }

    if (offline) {
      baseArgs.push('--offline');
    }

    try {
      execFile(
        cmd,
        baseArgs,
        {
          shell: useShell,
          windowsHide: true,
          maxBuffer: 25 * 1024 * 1024,
          timeout: offline ? 20000 : 45000,
          env,
        },
        (error, stdout, stderr) => {
          if (error) {
            reject(new Error(stderr || error.message));
            return;
          }
          try {
            const jsonStart = stdout.indexOf('{');
            if (jsonStart === -1) {
              reject(new Error(`No JSON found in ccusage output: ${stdout.slice(0, 200)}`));
              return;
            }
            resolve(JSON.parse(stdout.slice(jsonStart)));
          } catch (parseErr) {
            reject(new Error(`Failed to parse ccusage JSON: ${parseErr.message}`));
          }
        }
      );
    } catch (syncErr) {
      reject(syncErr);
    }
  });
}

export function isAntigravityRunning() {
  const now = Date.now();
  if (now - runningCache.timestamp < RUNNING_CACHE_TTL_MS) {
    return Promise.resolve(runningCache.value);
  }
  if (runningInflight) return runningInflight;

  const p = new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve(false);
      return;
    }
    try {
      execFile(
        'tasklist',
        ['/FI', 'IMAGENAME eq Antigravity.exe', '/NH'],
        { timeout: 4000, windowsHide: true },
        (err, stdout) => {
          const val = !err && String(stdout || '').toLowerCase().includes('antigravity.exe');
          runningCache = { timestamp: Date.now(), value: val };
          resolve(val);
        }
      );
    } catch {
      resolve(false);
    }
  }).finally(() => {
    if (runningInflight === p) runningInflight = null;
  });

  runningInflight = p;
  return p;
}

export function getAgyQuota({ force = false } = {}) {
  const now = Date.now();
  if (!force && quotaCache.value && now - quotaCache.timestamp < QUOTA_CACHE_TTL_MS) {
    return Promise.resolve(quotaCache.value);
  }
  if (!force && quotaInflight) {
    return quotaInflight;
  }

  const p = new Promise((resolve) => {
    const localAgy = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
    const cmd = getAgyCmd();
    const useShell = process.platform === 'win32' && cmd.toLowerCase().endsWith('.cmd');

    try {
      execFile(
        cmd,
        ['usage', '--json'],
        { shell: useShell, windowsHide: true, timeout: 6000, env: getProxyEnv() },
        (err, stdout) => {
          if (err || !stdout) {
            resolve({ installed: fs.existsSync(localAgy), data: null });
            return;
          }
          try {
            const start = stdout.indexOf('{');
            if (start === -1) {
              resolve({ installed: true, data: null });
              return;
            }
            const result = { installed: true, data: JSON.parse(stdout.slice(start)) };
            quotaCache = { timestamp: Date.now(), value: result };
            try {
              recordQuotaSnapshot(result);
            } catch {
              // non-fatal
            }
            resolve(result);
          } catch {
            resolve({ installed: true, data: null });
          }
        }
      );
    } catch {
      resolve({ installed: fs.existsSync(localAgy), data: null });
    }
  }).finally(() => {
    if (quotaInflight === p) quotaInflight = null;
  });

  quotaInflight = p;
  return p;
}

export async function getStats({ force = false, refreshPricing = false } = {}) {
  const now = Date.now();
  if (!force && !refreshPricing && cache.data && now - cache.timestamp < CACHE_TTL_MS) {
    return cache.data;
  }
  if (inflightPromise && !refreshPricing) {
    return inflightPromise;
  }

  const myPromise = (async () => {
    try {
      // Default to offline for snappy, zero-network polling; only hit network when refreshPricing=true
      const runSmart = (sub) =>
        refreshPricing
          ? runCcusage(sub, { offline: false }).catch(() => runCcusage(sub, { offline: true }))
          : runCcusage(sub, { offline: true }).catch(() => runCcusage(sub, { offline: false }));

      const needPeriods = refreshPricing || !periodCache.weekly.length || now - periodCache.timestamp >= PERIOD_CACHE_TTL_MS;

      const [dailyRes, weeklyRes, monthlyRes, sessionRes, agyRunning, agyQuota] = await Promise.all([
        runSmart('daily'),
        needPeriods ? runSmart('weekly').catch(() => ({ weekly: periodCache.weekly })) : Promise.resolve({ weekly: periodCache.weekly }),
        needPeriods ? runSmart('monthly').catch(() => ({ monthly: periodCache.monthly })) : Promise.resolve({ monthly: periodCache.monthly }),
        runSmart('session'),
        isAntigravityRunning(),
        getAgyQuota({ force: refreshPricing }),
      ]);

      if (needPeriods) {
        periodCache = {
          timestamp: Date.now(),
          weekly: Array.isArray(weeklyRes.weekly) ? weeklyRes.weekly : [],
          monthly: Array.isArray(monthlyRes.monthly) ? monthlyRes.monthly : [],
        };
      }

      if (refreshPricing || !pricingUpdatedAt) {
        pricingUpdatedAt = new Date().toISOString();
      }

      const daily = Array.isArray(dailyRes.daily) ? dailyRes.daily : [];
      const missingPricingSet = new Set();
      for (const d of daily) {
        for (const m of d.modelBreakdowns || []) {
          if (m.missingPricing) missingPricingSet.add(m.modelName);
        }
      }

      const sessions = Array.isArray(sessionRes.sessions) ? sessionRes.sessions : [];
      const payload = {
        updatedAt: new Date().toISOString(),
        pricingUpdatedAt,
        antigravityRunning: agyRunning,
        agyQuota,
        missingPricingModels: [...missingPricingSet],
        daily,
        weekly: periodCache.weekly,
        monthly: periodCache.monthly,
        sessions,
      };
      await enrichStatsWithMultiSourcePricing(payload, { forcePricing: refreshPricing });
      // Compute quota analytics AFTER pricing enrichment so implied capacity uses exact session costs!
      payload.quotaAnalytics = getQuotaAnalytics(agyQuota, { sessions: payload.sessions });
      cache = { timestamp: Date.now(), data: payload };
      return payload;
    } finally {
      if (inflightPromise === myPromise) {
        inflightPromise = null;
      }
    }
  })();

  inflightPromise = myPromise;
  return myPromise;
}

export async function generateAiReport({ lang = 'zh', range = 'all' } = {}) {
  const data = await getStats({ force: false });
  let daily = data.daily || [];
  let sessions = data.sessions || [];

  if (range !== 'all') {
    const days = Number(range);
    if (days > 0) {
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - days + 1);
      const cutoffStr = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}-${String(cutoff.getDate()).padStart(2, '0')}`;
      daily = daily.filter((d) => d.date >= cutoffStr);
      sessions = sessions.filter((s) => !s.lastActivity || s.lastActivity.slice(0, 10) >= cutoffStr);
    }
  }

  const summary = {
    range,
    activeDays: daily.length,
    sessionCount: sessions.length,
    totals: daily.reduce(
      (a, d) => {
        a.input += d.inputTokens || 0;
        a.output += d.outputTokens || 0;
        a.cacheRead += d.cacheReadTokens || 0;
        a.total += d.totalTokens || 0;
        a.costUsd += d.totalCost || 0;
        a.cacheSavedUsd += d.cacheSavedUsd || 0;
        return a;
      },
      { input: 0, output: 0, cacheRead: 0, total: 0, costUsd: 0, cacheSavedUsd: 0 }
    ),
    recentDays: [...daily].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 10).map((d) => ({
      date: d.date,
      totalTokens: d.totalTokens,
      costUsd: Number((d.totalCost || 0).toFixed(2)),
      models: d.modelsUsed,
    })),
    topSessions: [...sessions].sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0)).slice(0, 5).map((s) => ({
      id: (s.sessionId || '').slice(0, 8),
      totalTokens: s.totalTokens,
      costUsd: Number((s.totalCost || 0).toFixed(2)),
      models: s.modelsUsed,
    })),
    quota: data.agyQuota?.data?.command?.data?.groups || [],
    quotaBurn: {
      b5h: data.quotaAnalytics?.b5h || null,
      bWeekly: data.quotaAnalytics?.bWeekly || null,
    },
  };

  const prompt = lang === 'en'
    ? `You are an AI usage and cost optimization analyst. Based on this Antigravity usage JSON summary, write a concise, actionable analysis report in Markdown with 3 short sections: 1) Usage & Cache Efficiency, 2) Model & Cost Optimization, 3) Quota & Workflow Tips. Keep it under 220 words.\n\nData:\n${JSON.stringify(summary)}`
    : `你是一位 AI 用量与效率分析专家。请根据下面这份 Antigravity 使用统计 JSON，用简洁清晰的中文 Markdown 写一份个性化分析报告，包含 3 个小节：1）用量与缓存效率评价；2）模型选择与成本优化建议；3）配额节奏与工作流建议（如 /compact 使用时机）。控制在 280 字以内。\n\n统计数据：\n${JSON.stringify(summary)}`;

  const cmd = getAgyCmd();
  const useShell = process.platform === 'win32' && cmd.toLowerCase().endsWith('.cmd');
  const markdown = await new Promise((resolve, reject) => {
    try {
      execFile(
        cmd,
        ['-p', prompt],
        {
          shell: useShell,
          windowsHide: true,
          timeout: 90000,
          maxBuffer: 4 * 1024 * 1024,
          env: getProxyEnv(),
        },
        (err, stdout, stderr) => {
          if (err) {
            reject(new Error(stderr || err.message));
            return;
          }
          resolve(stdout.trim());
        }
      );
    } catch (syncErr) {
      reject(syncErr);
    }
  });

  return {
    generatedAt: new Date().toISOString(),
    markdown,
  };
}

function extractSessionDigest(sessionId, maxChars = 7000) {
  const transcriptPath = resolveTranscriptPath(sessionId);
  if (!transcriptPath) return '';
  if (!fs.existsSync(transcriptPath)) return null;

  let raw = '';
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }

  const lines = raw.split('\n').filter(Boolean);
  const parts = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'USER_INPUT' && obj.content) {
        const text = String(obj.content).replace(/\s+/g, ' ').trim().slice(0, 600);
        if (text) parts.push(`[USER]: ${text}`);
      } else if (obj.type === 'PLANNER_RESPONSE') {
        const tools = Array.isArray(obj.tool_calls)
          ? obj.tool_calls.map((t) => t.name || t.tool_name).filter(Boolean).join(', ')
          : '';
        const text = obj.content ? String(obj.content).replace(/\s+/g, ' ').trim().slice(0, 450) : '';
        if (text || tools) {
          parts.push(`[AI${tools ? ` tools:${tools}` : ''}]: ${text}`);
        }
      }
    } catch {
      // skip malformed line
    }
  }

  let joined = parts.join('\n');
  if (joined.length > maxChars) {
    const head = joined.slice(0, Math.floor(maxChars * 0.45));
    const tail = joined.slice(-Math.floor(maxChars * 0.52));
    joined = `${head}\n... [middle omitted] ...\n${tail}`;
  }
  return joined;
}

export async function generateReflection({ mode = 'single', sessionId = '', count = 5, days = 7, lang = 'zh' } = {}) {
  const data = await getStats({ force: false });
  const sessions = [...(data.sessions || [])].sort((a, b) =>
    String(b.lastActivity || '').localeCompare(String(a.lastActivity || ''))
  );

  let contextText = '';
  let analyzedCount = 0;

  if (mode === 'range') {
    const windowDays = Math.max(1, Number(days) || 7);
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - windowDays + 1);
    const cutoffStr = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}-${String(cutoff.getDate()).padStart(2, '0')}`;
    const inRange = sessions.filter((s) => (s.lastActivity || '').slice(0, 10) >= cutoffStr);
    const picked = inRange.slice(0, 20);
    const chunks = [];
    for (const s of picked) {
      const digest = extractSessionDigest(s.sessionId, 900);
      if (!digest) continue;
      analyzedCount += 1;
      chunks.push(
        `--- Session ${s.sessionId.slice(0, 8)} (${(s.lastActivity || '').slice(0, 10)}, ${s.totalTokens} tokens, $${(s.totalCost || 0).toFixed(2)}, models: ${(s.modelsUsed || []).join(',')}) ---\n${digest}`
      );
    }
    contextText = `Time window: Last ${windowDays} days (${inRange.length} total sessions, ${analyzedCount} sampled).\n\n` + chunks.join('\n\n');
  } else if (mode === 'multi') {
    const limit = Math.max(2, Math.min(15, Number(count) || 5));
    const picked = sessions.slice(0, limit);
    const chunks = [];
    for (const s of picked) {
      const digest = extractSessionDigest(s.sessionId, 1600);
      if (!digest) continue;
      analyzedCount += 1;
      chunks.push(
        `--- Session ${s.sessionId.slice(0, 8)} (${(s.lastActivity || '').slice(0, 10)}, ${s.totalTokens} tokens, $${(s.totalCost || 0).toFixed(2)}, models: ${(s.modelsUsed || []).join(',')}) ---\n${digest}`
      );
    }
    contextText = chunks.join('\n\n');
  } else {
    const target = sessions.find((s) => s.sessionId === sessionId) || sessions[0];
    if (!target) {
      throw new Error('No sessions found');
    }
    const digest = extractSessionDigest(target.sessionId, 9000);
    if (!digest) {
      throw new Error(`No transcript found for session ${target.sessionId.slice(0, 8)}`);
    }
    analyzedCount = 1;
    contextText = `Session ${target.sessionId.slice(0, 8)} (${(target.lastActivity || '').slice(0, 16)}, ${target.totalTokens} tokens, $${(target.totalCost || 0).toFixed(2)}, models: ${(target.modelsUsed || []).join(', ')})\n\n${digest}`;
  }

  if (!contextText.trim()) {
    throw new Error('No readable conversation transcripts found');
  }

  const prompt = lang === 'en'
    ? `You are an expert AI engineering coach performing a Claude-style "Reflection" retrospective on the user's Antigravity conversation transcript(s). Output clean Markdown with these 4 sections:
## 1. Goal & Key Decisions Review
## 2. Prompt Quality Diagnosis & Rewrite Suggestions
## 3. Bottlenecks, Rework & Token Waste Analysis
## 4. Reusable Rules / Skills / Workflow Habits

Be specific, reference actual patterns from the transcript, and keep it concise and actionable.

Transcript(s):
${contextText}`
    : `你是一位资深的 AI 工程效率教练，请模仿 Claude 的 Reflection 复盘机制，对下面用户的 Antigravity 对话记录做一次深度复盘。请用清晰的中文 Markdown 输出以下 4 个板块：
## 1. 任务目标与关键决策复盘
## 2. 提示词（Prompt）质量诊断与改写建议
## 3. 常见卡点、重复返工与 Token 浪费原因
## 4. 可沉淀的 Rules / Skills 规则与工作流建议

要求：结合对话中的真实细节给出具体、可落地的建议，避免空泛套话。

对话记录：
${contextText}`;

  const cmd = getAgyCmd();
  const useShell = process.platform === 'win32' && cmd.toLowerCase().endsWith('.cmd');
  const markdown = await new Promise((resolve, reject) => {
    try {
      execFile(
        cmd,
        ['-p', prompt],
        {
          shell: useShell,
          windowsHide: true,
          timeout: 120000,
          maxBuffer: 4 * 1024 * 1024,
          env: getProxyEnv(),
        },
        (err, stdout, stderr) => {
          if (err) {
            reject(new Error(stderr || err.message));
            return;
          }
          resolve(stdout.trim());
        }
      );
    } catch (syncErr) {
      reject(syncErr);
    }
  });

  const result = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    generatedAt: new Date().toISOString(),
    mode,
    sessionId: mode === 'single' ? (sessionId || sessions[0]?.sessionId || '') : '',
    count: mode === 'multi' ? Number(count) || 5 : undefined,
    days: mode === 'range' ? Number(days) || 7 : undefined,
    analyzedCount,
    lang,
    markdown,
  };
  saveReflectionRecord(result);
  return result;
}
