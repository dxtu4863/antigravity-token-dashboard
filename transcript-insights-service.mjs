import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR,
  SAFE_ID_RE,
  cleanUserRequestText,
  readJsonSafe,
  resolveTranscriptPath,
  writeJsonAtomic,
} from './utils.mjs';

const SESSION_META_FILE = path.join(DATA_DIR, 'session-meta.json');
const parsedTranscriptCache = new Map(); // sessionId -> { mtimeMs, size, parsed }

export function getSessionMetaMap() {
  const data = readJsonSafe(SESSION_META_FILE, {});
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

export function updateSessionMeta(sessionId, patch = {}) {
  const id = String(sessionId || '').trim();
  if (!SAFE_ID_RE.test(id)) {
    const err = new Error('Invalid sessionId');
    err.statusCode = 400;
    throw err;
  }
  const map = getSessionMetaMap();
  const prev = map[id] && typeof map[id] === 'object' ? map[id] : {};
  const next = { ...prev };
  if (typeof patch.starred === 'boolean') next.starred = patch.starred;
  if (Array.isArray(patch.tags)) {
    next.tags = [...new Set(patch.tags.map((t) => String(t || '').trim()).filter(Boolean))].slice(0, 10);
  }
  if (typeof patch.note === 'string') {
    next.note = patch.note.trim().slice(0, 500);
  }
  if (typeof patch.workspaceDir === 'string') {
    next.workspaceDir = patch.workspaceDir.trim().slice(0, 260);
  }
  next.updatedAt = new Date().toISOString();
  map[id] = next;
  writeJsonAtomic(SESSION_META_FILE, map, { pretty: true });
  return next;
}

function unquoteArg(val) {
  if (val === undefined || val === null) return '';
  let s = String(val).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      s = JSON.parse(s);
    } catch {
      s = s.slice(1, -1);
    }
  }
  return String(s).trim();
}

function normalizeWorkspacePath(rawPath) {
  const p = unquoteArg(rawPath).replace(/\//g, '\\');
  if (!p) return '';
  // Skip internal brain / scratch / temp paths
  if (/\\.gemini\\antigravity\\brain\\/i.test(p) || /\\appdata\\local\\temp/i.test(p)) return '';
  // Windows path like D:\Projects\proj\sub\file.js -> D:\Projects\proj
  const mMyApps = p.match(/^([a-zA-Z]:\\(?:Projects|Repos|Workspace|MyApps|dev|code)\\[^\\]+)/i);
  if (mMyApps) return mMyApps[1];
  const mWin = p.match(/^([a-zA-Z]:\\[^\\]+\\[^\\]+)/);
  if (mWin && !/^(c:\\windows|c:\\program files|c:\\users\\[^\\]+$)/i.test(mWin[1])) {
    return mWin[1];
  }
  // POSIX path fallback
  const posix = unquoteArg(rawPath).replace(/\\/g, '/');
  const mPosix = posix.match(/^(\/(?:Users|home)\/[^/]+\/[^/]+\/[^/]+)/);
  if (mPosix) return mPosix[1];
  return '';
}

function extractPathsFromCommand(cmd) {
  const text = unquoteArg(cmd);
  const found = [];
  const winMatches = text.match(/[a-zA-Z]:\\[^\s"'|;&]+/g) || [];
  for (const w of winMatches) {
    const norm = normalizeWorkspacePath(w);
    if (norm) found.push(norm);
  }
  return found;
}

function isErrorOutputText(text) {
  if (!text) return false;
  const s = String(text);
  return (
    /Command exited with code [1-9]\d*/i.test(s) ||
    /\b(ENOENT|EACCES|EPERM|SyntaxError|TypeError|ReferenceError|Traceback \(most recent call last\)|FATAL:|FAIL\b)/i.test(s) ||
    /^\s*Error[:\s]/m.test(s)
  );
}

function parseTranscriptCached(sessionId) {
  const tp = resolveTranscriptPath(sessionId);
  if (!tp || !fs.existsSync(tp)) return null;

  let stat;
  try {
    stat = fs.statSync(tp);
  } catch {
    return null;
  }

  const hit = parsedTranscriptCache.get(sessionId);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return hit.parsed;
  }

  let raw = '';
  try {
    raw = fs.readFileSync(tp, 'utf8');
  } catch {
    // Gracefully skip unreadable/sandboxed transcript files
    return null;
  }

  const lines = raw.split('\n').filter(Boolean);
  const userMessages = [];
  const assistantSnippets = [];
  const fileSet = new Set();
  const editedFiles = new Set();
  const readCounts = new Map();
  const workspaceVotes = new Map();
  const toolCounts = new Map();
  const toolErrors = new Map();
  const errorSnippets = [];
  let totalToolCalls = 0;
  let totalToolErrors = 0;
  let currentErrorStreak = 0;
  let maxErrorStreak = 0;
  let lastToolName = '';

  const voteWorkspace = (rawP) => {
    const ws = normalizeWorkspacePath(rawP);
    if (!ws) return;
    workspaceVotes.set(ws, (workspaceVotes.get(ws) || 0) + 1);
  };

  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (obj.type === 'USER_INPUT' && obj.content) {
      const text = cleanUserRequestText(obj.content);
      if (text) {
        userMessages.push(text.slice(0, 500));
      }
    } else if (obj.type === 'PLANNER_RESPONSE') {
      if (obj.content) {
        const snippet = String(obj.content).replace(/\s+/g, ' ').trim();
        if (snippet) assistantSnippets.push(snippet.slice(0, 320));
      }
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          const name = String(tc.name || tc.tool_name || 'unknown').trim();
          const args = tc.args || tc.arguments || {};
          totalToolCalls += 1;
          toolCounts.set(name, (toolCounts.get(name) || 0) + 1);
          lastToolName = name;

          const p = unquoteArg(args.Path || args.path || args.TargetFile || args.AbsolutePath || args.SearchPath || '');
          if (p) {
            voteWorkspace(p);
            if (fileSet.size < 60) fileSet.add(p);
            if (name === 'read_file' || name === 'view_file') {
              const key = p.toLowerCase();
              readCounts.set(key, { path: p, count: (readCounts.get(key)?.count || 0) + 1 });
            }
            if (name === 'edit_file' || name === 'write_file' || name === 'replace_file_content' || name === 'multi_replace_file_content') {
              if (editedFiles.size < 40) editedFiles.add(p);
            }
          }
          if (args.CommandLine) {
            for (const ws of extractPathsFromCommand(args.CommandLine)) {
              workspaceVotes.set(ws, (workspaceVotes.get(ws) || 0) + 1);
            }
          }
          if (args.Cwd) {
            voteWorkspace(args.Cwd);
          }
        }
      }
    } else if (obj.type === 'GENERIC' || obj.type === 'TOOL_RESPONSE') {
      const contentStr = typeof obj.content === 'string' ? obj.content : JSON.stringify(obj.content || '');
      if (isErrorOutputText(contentStr)) {
        totalToolErrors += 1;
        currentErrorStreak += 1;
        if (currentErrorStreak > maxErrorStreak) maxErrorStreak = currentErrorStreak;
        if (lastToolName) {
          toolErrors.set(lastToolName, (toolErrors.get(lastToolName) || 0) + 1);
        }
        if (errorSnippets.length < 10) {
          errorSnippets.push(contentStr.replace(/\s+/g, ' ').trim().slice(0, 180));
        }
      } else if (contentStr.length > 0) {
        currentErrorStreak = 0;
      }
    }
  }

  let topWorkspace = '';
  let topVotes = 0;
  for (const [ws, cnt] of workspaceVotes.entries()) {
    if (cnt > topVotes) {
      topVotes = cnt;
      topWorkspace = ws;
    }
  }

  const repeatedReads = [...readCounts.values()]
    .filter((r) => r.count >= 3)
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);

  const searchBlob = [
    ...userMessages,
    ...assistantSnippets.slice(-10),
    ...[...fileSet].map((f) => path.basename(f)),
    ...errorSnippets,
  ].join('\n').toLowerCase();

  const parsed = {
    sessionId,
    title: (userMessages[0] || '').slice(0, 72) || `Session ${sessionId.slice(0, 8)}`,
    firstPrompt: userMessages[0] || '',
    lastPrompt: userMessages[userMessages.length - 1] || '',
    recentUserMessages: userMessages.slice(-4),
    recentAssistantSnippets: assistantSnippets.slice(-3),
    lineCount: lines.length,
    userTurns: userMessages.length,
    totalToolCalls,
    totalToolErrors,
    maxErrorStreak,
    repeatedReads,
    toolCounts: Object.fromEntries(toolCounts),
    toolErrors: Object.fromEntries(toolErrors),
    errorSnippets,
    files: [...fileSet],
    editedFiles: [...editedFiles],
    workspaceDir: topWorkspace,
    searchBlob,
    mtimeMs: stat.mtimeMs,
  };

  parsedTranscriptCache.set(sessionId, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
  return parsed;
}

export function getSessionPreviewCached(sessionId) {
  const parsed = parseTranscriptCached(sessionId);
  if (!parsed) {
    return { title: `会话 ${String(sessionId || '').slice(0, 8)}`, lastPrompt: '', workspaceDir: '' };
  }
  return {
    title: parsed.title,
    lastPrompt: parsed.lastPrompt.slice(0, 80),
    workspaceDir: parsed.workspaceDir,
  };
}

function diagnoseSession(session, parsed) {
  const totalTokens = Number(session?.totalTokens || 0);
  const cacheRead = Number(session?.cacheReadTokens || 0);
  const cacheHitPct = totalTokens > 0 ? (cacheRead / totalTokens) * 100 : 0;
  const inputTokens = Number(session?.inputTokens || 0);
  const outputTokens = Number(session?.outputTokens || 0);
  const cost = Number(session?.totalCost || 0);

  const flags = [];
  const suggestions = [];
  const suggestionsEn = [];
  let score = 0;

  const isLong = totalTokens >= 3_000_000 || (parsed && parsed.userTurns >= 12) || (parsed && parsed.lineCount >= 120);
  const isCompactCandidate = (isLong && cacheHitPct < 80) || totalTokens >= 15_000_000;

  if (isLong && cacheHitPct < 75) {
    score += 40;
    flags.push({
      type: 'low_cache',
      label: `长对话低缓存 (${cacheHitPct.toFixed(0)}%)`,
      labelZh: `长对话低缓存 (${cacheHitPct.toFixed(0)}%)`,
      labelEn: `Long chat low cache (${cacheHitPct.toFixed(0)}%)`,
    });
    suggestions.push('建议在任务阶段切换时运行 `/compact` 或开启新会话，避免重复灌入失效上下文。');
    suggestionsEn.push('Run `/compact` or start a new chat between milestones to avoid re-sending stale context.');
  } else if (totalTokens >= 15_000_000) {
    score += 25;
    flags.push({
      type: 'huge_context',
      label: `超大上下文 (${(totalTokens / 1e6).toFixed(1)}M)`,
      labelZh: `超大上下文 (${(totalTokens / 1e6).toFixed(1)}M)`,
      labelEn: `Huge context (${(totalTokens / 1e6).toFixed(1)}M)`,
    });
    suggestions.push('单会话已超过 15M tokens，建议拆分为独立子任务或生成交接摘要后开新对话。');
    suggestionsEn.push('Session exceeded 15M tokens. Split into subtasks or generate a handoff prompt for a fresh chat.');
  }

  if (parsed?.repeatedReads?.length) {
    const worst = parsed.repeatedReads[0];
    const baseName = path.basename(worst.path);
    score += Math.min(30, worst.count * 6);
    flags.push({
      type: 'repeated_read',
      label: `重复读取 ${baseName} ×${worst.count}`,
      labelZh: `重复读取 ${baseName} ×${worst.count}`,
      labelEn: `Repeated read ${baseName} ×${worst.count}`,
    });
    suggestions.push(`同一文件被读取多次（如 ${baseName}），建议让 Agent 在单次读取内定位或把关键约束写入项目 Rules。`);
    suggestionsEn.push(`Same file read multiple times (${baseName}). Narrow reads or record key invariants in project Rules.`);
  }

  if (parsed && parsed.maxErrorStreak >= 2) {
    score += Math.min(30, parsed.maxErrorStreak * 10);
    flags.push({
      type: 'error_loop',
      label: `连续报错重试 ×${parsed.maxErrorStreak}`,
      labelZh: `连续报错重试 ×${parsed.maxErrorStreak}`,
      labelEn: `Consecutive errors ×${parsed.maxErrorStreak}`,
    });
    suggestions.push('出现连续工具失败重试，建议补充环境/命令约束（例如 Windows PowerShell 语法、路径）减少盲试。');
    suggestionsEn.push('Consecutive tool failures detected. Add explicit env/shell rules (e.g. PowerShell syntax, paths) to reduce retries.');
  }

  if (parsed && parsed.totalToolCalls >= 20 && parsed.totalToolErrors / parsed.totalToolCalls >= 0.25) {
    score += 15;
    const errRate = Math.round((parsed.totalToolErrors / parsed.totalToolCalls) * 100);
    flags.push({
      type: 'high_err_rate',
      label: `工具失败率 ${errRate}%`,
      labelZh: `工具失败率 ${errRate}%`,
      labelEn: `Tool error rate ${errRate}%`,
    });
  }

  if (totalTokens >= 2_000_000 && outputTokens > 0 && inputTokens / outputTokens > 30 && cacheHitPct < 60) {
    score += 15;
    flags.push({
      type: 'input_heavy',
      label: '输入/输出失衡',
      labelZh: '输入/输出失衡',
      labelEn: 'Heavy input/output ratio',
    });
  }

  return {
    sessionId: session?.sessionId || parsed?.sessionId || '',
    shortId: String(session?.sessionId || parsed?.sessionId || '').slice(0, 8),
    title: parsed?.title || `Session ${String(session?.sessionId || '').slice(0, 8)}`,
    workspaceDir: parsed?.workspaceDir || '',
    lastActivity: session?.lastActivity || '',
    totalTokens,
    totalCost: cost,
    cacheHitPct: Number(cacheHitPct.toFixed(1)),
    isCompactCandidate,
    compactReason: isCompactCandidate
      ? (cacheHitPct < 75 ? `低缓存 (${cacheHitPct.toFixed(0)}%)` : `超大 (${(totalTokens / 1e6).toFixed(1)}M)`)
      : '',
    compactReasonZh: isCompactCandidate
      ? (cacheHitPct < 75 ? `低缓存 (${cacheHitPct.toFixed(0)}%)` : `超大 (${(totalTokens / 1e6).toFixed(1)}M)`)
      : '',
    compactReasonEn: isCompactCandidate
      ? (cacheHitPct < 75 ? `Low cache (${cacheHitPct.toFixed(0)}%)` : `Huge (${(totalTokens / 1e6).toFixed(1)}M)`)
      : '',
    blackholeScore: Math.min(100, score),
    flags,
    suggestions: [...new Set(suggestions)],
    suggestionsEn: [...new Set(suggestionsEn)],
    metrics: parsed
      ? {
          lineCount: parsed.lineCount,
          userTurns: parsed.userTurns,
          toolCalls: parsed.totalToolCalls,
          toolErrors: parsed.totalToolErrors,
          maxErrorStreak: parsed.maxErrorStreak,
          repeatedReads: parsed.repeatedReads,
          editedFilesCount: parsed.editedFiles.length,
        }
      : null,
  };
}

export function getSessionDiagnostics(sessionId, sessionStats = null) {
  const parsed = parseTranscriptCached(sessionId);
  const diag = diagnoseSession(sessionStats || { sessionId }, parsed);
  return {
    ...diag,
    errorSnippets: parsed?.errorSnippets || [],
    editedFiles: parsed?.editedFiles || [],
    files: (parsed?.files || []).slice(0, 25),
    toolCounts: parsed?.toolCounts || {},
  };
}

function getIsoWeekKey(dateStr) {
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return '';
  const day = (d.getDay() + 6) % 7;
  const monday = new Date(d);
  monday.setDate(d.getDate() - day);
  return `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, '0')}-${String(monday.getDate()).padStart(2, '0')}`;
}

function extractReflectionHighlights(reflections = []) {
  const highlights = [];
  for (const r of (reflections || []).slice(0, 8)) {
    const md = String(r.markdown || '');
    const lines = md.split('\n');
    const items = [];
    let inActionSection = false;
    for (const line of lines) {
      if (/^#{1,3}\s+/.test(line)) {
        inActionSection = /(rule|skill|habit|workflow|建议|规则|改进|沉淀|action|rewrite)/i.test(line);
        continue;
      }
      if (inActionSection && /^\s*[-*•]\s+/.test(line)) {
        const clean = line.replace(/^\s*[-*•]\s+/, '').replace(/\*\*/g, '').replace(/`/g, '').trim();
        if (clean.length >= 12 && items.length < 3) {
          items.push(clean.slice(0, 140));
        }
      }
    }
    if (items.length) {
      highlights.push({
        id: r.id,
        generatedAt: r.generatedAt,
        mode: r.mode,
        sessionId: r.sessionId || '',
        items,
      });
    }
  }
  return highlights;
}

function computeModelSwitchSuggestions(sessions = []) {
  const HEAVY_RE = /(opus|pro|carbon|neon|astra|ultra|fable|mythos|xhigh|high)/i;
  const LIGHT_RE = /(flash|lite|haiku|mini|nano|hydrogen)/i;

  const heavyStats = { sessions: 0, tokens: 0, cost: 0, estSavingsUsd: 0 };
  const candidates = [];

  for (const s of sessions) {
    const models = s.modelsUsed || [];
    const usesHeavy = models.some((m) => HEAVY_RE.test(m));
    const usesOnlyHeavy = usesHeavy && !models.some((m) => LIGHT_RE.test(m));
    const total = Number(s.totalTokens || 0);
    const out = Number(s.outputTokens || 0);
    const cost = Number(s.totalCost || 0);
    if (!usesHeavy || cost <= 0) continue;

    // Heuristic: routine sessions (< 3M tokens or low output share) could often run on Flash/Lite (~65% cheaper)
    const routineLike = usesOnlyHeavy && (total < 3_500_000 || (total > 0 && out / total < 0.015));
    if (routineLike) {
      const estSaving = cost * 0.6;
      heavyStats.sessions += 1;
      heavyStats.tokens += total;
      heavyStats.cost += cost;
      heavyStats.estSavingsUsd += estSaving;
      candidates.push({
        sessionId: s.sessionId,
        shortId: String(s.sessionId || '').slice(0, 8),
        models,
        totalTokens: total,
        costUsd: Number(cost.toFixed(2)),
        estSavingsUsd: Number(estSaving.toFixed(2)),
      });
    }
  }

  candidates.sort((a, b) => b.estSavingsUsd - a.estSavingsUsd);
  return {
    candidateCount: heavyStats.sessions,
    totalHeavyCostUsd: Number(heavyStats.cost.toFixed(2)),
    estSavingsUsd: Number(heavyStats.estSavingsUsd.toFixed(2)),
    topCandidates: candidates.slice(0, 6),
  };
}

export function buildInsightsOverview(sessions = [], reflections = [], settings = {}) {
  const metaMap = getSessionMetaMap();
  const projectBudgets = settings.projectBudgets && typeof settings.projectBudgets === 'object' ? settings.projectBudgets : {};

  const projectMap = new Map();
  const toolCountsGlobal = new Map();
  const toolErrorsGlobal = new Map();
  const compactCandidates = {};
  const blackholeSessions = [];
  const weeklyMap = new Map();

  // Sort by most recent, cap transcript scan to latest 100 sessions for snappy performance
  const sorted = [...sessions].sort((a, b) =>
    String(b.lastActivity || '').localeCompare(String(a.lastActivity || ''))
  );

  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    const sid = s.sessionId || '';
    const parsed = i < 120 ? parseTranscriptCached(sid) : null;
    const meta = metaMap[sid] || {};
    const diag = diagnoseSession(s, parsed);

    if (diag.isCompactCandidate) {
      compactCandidates[sid] = {
        reason: diag.compactReason,
        reasonZh: diag.compactReasonZh,
        reasonEn: diag.compactReasonEn,
        cacheHitPct: diag.cacheHitPct,
        totalTokens: diag.totalTokens,
      };
    }

    if (diag.blackholeScore >= 25) {
      blackholeSessions.push(diag);
    }

    // Project / Workspace rollup
    const ws = meta.workspaceDir || parsed?.workspaceDir || '';
    const projKey = ws || '(未识别工作区 / Unassigned)';
    const proj = projectMap.get(projKey) || {
      workspaceDir: ws,
      label: ws ? path.basename(ws) : projKey,
      sessions: 0,
      totalTokens: 0,
      totalCost: 0,
      cacheReadTokens: 0,
      cacheSavedUsd: 0,
      lastActivity: '',
    };
    proj.sessions += 1;
    proj.totalTokens += Number(s.totalTokens || 0);
    proj.totalCost += Number(s.totalCost || 0);
    proj.cacheReadTokens += Number(s.cacheReadTokens || 0);
    proj.cacheSavedUsd += Number(s.cacheSavedUsd || 0);
    if (!proj.lastActivity || String(s.lastActivity || '') > proj.lastActivity) {
      proj.lastActivity = s.lastActivity || '';
    }
    projectMap.set(projKey, proj);

    // Tool heatmap
    if (parsed) {
      for (const [name, cnt] of Object.entries(parsed.toolCounts || {})) {
        toolCountsGlobal.set(name, (toolCountsGlobal.get(name) || 0) + cnt);
      }
      for (const [name, cnt] of Object.entries(parsed.toolErrors || {})) {
        toolErrorsGlobal.set(name, (toolErrorsGlobal.get(name) || 0) + cnt);
      }
    }

    // Growth trend (weekly)
    const wk = getIsoWeekKey(s.lastActivity);
    if (wk) {
      const wRow = weeklyMap.get(wk) || {
        week: wk,
        sessions: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        totalCost: 0,
        toolCalls: 0,
        toolErrors: 0,
      };
      wRow.sessions += 1;
      wRow.totalTokens += Number(s.totalTokens || 0);
      wRow.cacheReadTokens += Number(s.cacheReadTokens || 0);
      wRow.totalCost += Number(s.totalCost || 0);
      if (parsed) {
        wRow.toolCalls += parsed.totalToolCalls;
        wRow.toolErrors += parsed.totalToolErrors;
      }
      weeklyMap.set(wk, wRow);
    }
  }

  const projects = [...projectMap.values()]
    .map((p) => {
      const budgetUsd = Number(projectBudgets[p.workspaceDir] || projectBudgets[p.label] || 0);
      return {
        ...p,
        totalCost: Number(p.totalCost.toFixed(2)),
        cacheSavedUsd: Number(p.cacheSavedUsd.toFixed(2)),
        budgetUsd,
        overBudget: budgetUsd > 0 && p.totalCost >= budgetUsd,
      };
    })
    .sort((a, b) => b.totalCost - a.totalCost || b.totalTokens - a.totalTokens)
    .slice(0, 15);

  const toolHeatmap = [...toolCountsGlobal.entries()]
    .map(([name, count]) => {
      const errors = toolErrorsGlobal.get(name) || 0;
      return {
        name,
        count,
        errors,
        errorRate: count > 0 ? Number(((errors / count) * 100).toFixed(1)) : 0,
      };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, 16);

  blackholeSessions.sort((a, b) => b.blackholeScore - a.blackholeScore || b.totalCost - a.totalCost);

  const growthTrend = [...weeklyMap.values()]
    .sort((a, b) => a.week.localeCompare(b.week))
    .slice(-6)
    .map((w) => ({
      week: w.week,
      sessions: w.sessions,
      avgTokensPerSession: w.sessions > 0 ? Math.round(w.totalTokens / w.sessions) : 0,
      cacheHitPct: w.totalTokens > 0 ? Number(((w.cacheReadTokens / w.totalTokens) * 100).toFixed(1)) : 0,
      toolErrorRate: w.toolCalls > 0 ? Number(((w.toolErrors / w.toolCalls) * 100).toFixed(1)) : 0,
      totalCost: Number(w.totalCost.toFixed(2)),
    }));

  const readableTranscripts = sorted.slice(0, 120).filter((s) => parsedTranscriptCache.has(s.sessionId)).length;

  return {
    generatedAt: new Date().toISOString(),
    scannedSessions: Math.min(sorted.length, 120),
    readableTranscripts,
    projects,
    toolHeatmap,
    blackholeSessions: blackholeSessions.slice(0, 12),
    compactCandidates,
    modelSwitchSuggestions: computeModelSwitchSuggestions(sessions),
    growthTrend,
    reflectionHighlights: extractReflectionHighlights(reflections),
    sessionMeta: metaMap,
  };
}

export function searchTranscripts({ query = '', starredOnly = false, tag = '', limit = 30, sessions = [] } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const tagFilter = String(tag || '').trim().toLowerCase();
  const metaMap = getSessionMetaMap();

  const sorted = [...sessions].sort((a, b) =>
    String(b.lastActivity || '').localeCompare(String(a.lastActivity || ''))
  );

  const results = [];
  for (const s of sorted) {
    const sid = s.sessionId || '';
    const meta = metaMap[sid] || {};
    if (starredOnly && !meta.starred) continue;
    const tags = Array.isArray(meta.tags) ? meta.tags : [];
    if (tagFilter && !tags.some((t) => t.toLowerCase().includes(tagFilter))) continue;

    const parsed = parseTranscriptCached(sid);
    let matchedSnippet = '';
    if (q) {
      const hayParts = [
        sid.toLowerCase(),
        (s.modelsUsed || []).join(' ').toLowerCase(),
        tags.join(' ').toLowerCase(),
        String(meta.note || '').toLowerCase(),
        parsed?.searchBlob || '',
        parsed?.workspaceDir?.toLowerCase() || '',
      ];
      const hit = hayParts.some((h) => h.includes(q));
      if (!hit) continue;

      if (parsed) {
        const hitUser = parsed.recentUserMessages.find((m) => m.toLowerCase().includes(q));
        const hitErr = parsed.errorSnippets.find((e) => e.toLowerCase().includes(q));
        const hitFile = parsed.files.find((f) => f.toLowerCase().includes(q));
        if (hitUser) matchedSnippet = hitUser.slice(0, 160);
        else if (hitErr) matchedSnippet = `⚠ ${hitErr.slice(0, 150)}`;
        else if (hitFile) matchedSnippet = `📄 ${hitFile}`;
      }
      if (!matchedSnippet && meta.note && meta.note.toLowerCase().includes(q)) {
        matchedSnippet = `📝 ${meta.note}`;
      }
    } else {
      matchedSnippet = parsed?.lastPrompt?.slice(0, 140) || parsed?.title || '';
    }

    results.push({
      sessionId: sid,
      shortId: sid.slice(0, 8),
      title: parsed?.title || `Session ${sid.slice(0, 8)}`,
      lastActivity: s.lastActivity || '',
      totalTokens: Number(s.totalTokens || 0),
      totalCost: Number((s.totalCost || 0).toFixed(2)),
      modelsUsed: s.modelsUsed || [],
      workspaceDir: meta.workspaceDir || parsed?.workspaceDir || '',
      hasTranscript: Boolean(parsed),
      starred: Boolean(meta.starred),
      tags,
      note: meta.note || '',
      matchedSnippet,
    });

    if (results.length >= Math.max(1, Math.min(100, Number(limit) || 30))) break;
  }

  return results;
}

export function buildContinuePrompt(sessionId, sessionStats = null, lang = 'zh') {
  const parsed = parseTranscriptCached(sessionId);
  const shortId = String(sessionId || '').slice(0, 8);
  const tokensM = ((sessionStats?.totalTokens || 0) / 1e6).toFixed(2);
  const costUsd = Number(sessionStats?.totalCost || 0).toFixed(2);

  if (!parsed) {
    return lang === 'en'
      ? `Continuing previous Antigravity session \`${shortId}\` (${tokensM}M tokens, $${costUsd}). Please review the current workspace state and resume the unfinished work.`
      : `继续上一个 Antigravity 会话 \`${shortId}\`（已消耗 ${tokensM}M tokens / $${costUsd}）。请先检查当前工作区进度与未完成项，然后直接继续完成。`;
  }

  const keyFiles = (parsed.editedFiles.length ? parsed.editedFiles : parsed.files).slice(0, 12);
  const recentUsers = parsed.recentUserMessages.slice(-3);
  const lastAi = parsed.recentAssistantSnippets[parsed.recentAssistantSnippets.length - 1] || '';

  if (lang === 'en') {
    return [
      `## Handoff from Session \`${shortId}\``,
      parsed.workspaceDir ? `- **Workspace**: \`${parsed.workspaceDir}\`` : '',
      `- **Previous Usage**: ${tokensM}M tokens ($${costUsd}) · ${parsed.userTurns} turns · ${parsed.totalToolCalls} tool calls`,
      '',
      '### Initial Goal',
      parsed.firstPrompt || '(Not captured)',
      '',
      '### Recent User Instructions',
      ...(recentUsers.length ? recentUsers.map((m) => `- ${m.slice(0, 220)}`) : ['- (None)']),
      '',
      '### Key Files Touched',
      ...(keyFiles.length ? keyFiles.map((f) => `- \`${f}\``) : ['- (None recorded)']),
      '',
      lastAi ? `### Last Assistant State\n${lastAi}\n` : '',
      parsed.errorSnippets.length ? `### Recent Errors to Watch\n- ${parsed.errorSnippets.slice(-2).join('\n- ')}\n` : '',
      '### Next Step',
      'Inspect the listed files to confirm current state, then continue directly from where the previous session stopped without redoing completed work.',
    ].filter((l) => l !== '').join('\n');
  }

  return [
    `## 会话交接摘要（原会话 \`${shortId}\`）`,
    parsed.workspaceDir ? `- **工作区**：\`${parsed.workspaceDir}\`` : '',
    `- **历史消耗**：${tokensM}M tokens（$${costUsd}）· ${parsed.userTurns} 轮对话 · ${parsed.totalToolCalls} 次工具调用`,
    '',
    '### 初始目标',
    parsed.firstPrompt || '（未捕获）',
    '',
    '### 近期指令',
    ...(recentUsers.length ? recentUsers.map((m) => `- ${m.slice(0, 220)}`) : ['- （无）']),
    '',
    '### 涉及的关键文件',
    ...(keyFiles.length ? keyFiles.map((f) => `- \`${f}\``) : ['- （无记录）']),
    '',
    lastAi ? `### 上次进展停留在\n${lastAi}\n` : '',
    parsed.errorSnippets.length ? `### 需注意的近期报错\n- ${parsed.errorSnippets.slice(-2).join('\n- ')}\n` : '',
    '### 下一步要求',
    '请先快速核对上述文件当前状态，避免重复已完成的工作，直接从中断处继续推进。',
  ].filter((l) => l !== '').join('\n');
}
