import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAgyQuota, getStats } from './stats-service.mjs';
import { getSessionPreviewCached } from './transcript-insights-service.mjs';
import {
  BRAIN_ROOT,
  DATA_DIR,
  SAFE_ID_RE,
  getAgyCmd,
  getProxyEnv,
  readJsonSafe,
  resolveTranscriptPath,
  writeJsonAtomic,
} from './utils.mjs';

const QUEUE_FILE = path.join(DATA_DIR, 'auto-resume-queue.json');
const LOGS_DIR = path.join(DATA_DIR, 'logs');
const CLI_BRAIN_ROOT = path.resolve(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
const RESET_BUFFER_MS = 90 * 1000; // Wait 90s after reset_time before firing
const MIN_READY_FRACTION = 0.15;   // Require at least 15% remaining quota to resume
const DEFAULT_POLL_MS = 60 * 1000;

let schedulerTimer = null;
let isChecking = false;
let lastCheckedAt = null;
let lastQuotaSnapshot = null;
let notifyCallback = null;
const runningTaskIds = new Set();

function emitNotify(title, body, meta = null) {
  try {
    if (typeof notifyCallback === 'function') {
      notifyCallback(title, body, meta);
    }
  } catch {
    // ignore notification errors
  }
}

function getTaskLogPath(taskId) {
  if (!SAFE_ID_RE.test(String(taskId || ''))) return null;
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  return path.join(LOGS_DIR, `${taskId}.log`);
}

function appendTaskLog(taskId, chunk) {
  try {
    const logPath = getTaskLogPath(taskId);
    if (!logPath) return;
    fs.appendFileSync(logPath, String(chunk), 'utf8');
  } catch {
    // ignore log write error
  }
}

function listBrainArtifacts(sessionId) {
  const id = String(sessionId || '').trim();
  if (!SAFE_ID_RE.test(id)) return { brainDir: null, files: [] };
  const brainDir = path.resolve(BRAIN_ROOT, id);
  if (!brainDir.startsWith(BRAIN_ROOT + path.sep) || !fs.existsSync(brainDir)) {
    return { brainDir: null, files: [] };
  }
  const files = [];
  const walk = (dir, depth = 0) => {
    if (depth > 2 || files.length >= 40) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.name === 'node_modules' || entry.name === 'browser_sandbox') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  };
  walk(brainDir, 0);
  return { brainDir, files };
}

function findRecentCliSteps(startedAtIso, maxSteps = 10) {
  if (!fs.existsSync(CLI_BRAIN_ROOT)) return { cliConversationId: null, steps: [] };
  const startMs = startedAtIso ? Date.parse(startedAtIso) - 10000 : 0;
  let dirs = [];
  try {
    dirs = fs.readdirSync(CLI_BRAIN_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const tp = path.join(CLI_BRAIN_ROOT, d.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(tp)) return null;
        try {
          const st = fs.statSync(tp);
          return { id: d.name, tp, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x) => x && x.mtimeMs >= startMs)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return { cliConversationId: null, steps: [] };
  }
  const pick = dirs[0];
  if (!pick) return { cliConversationId: null, steps: [] };

  const steps = [];
  try {
    const lines = fs.readFileSync(pick.tp, 'utf8').split('\n').filter(Boolean).slice(-60);
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj.type === 'PLANNER_RESPONSE') {
          const ts = obj.created_at ? new Date(obj.created_at).toLocaleTimeString('en-US', { hour12: false }) : '';
          if (Array.isArray(obj.tool_calls) && obj.tool_calls.length) {
            const summary = obj.tool_calls.map((tc) => {
              const name = tc.name || tc.tool_name || 'tool';
              const args = tc.arguments || tc.args || {};
              const hint = args.toolSummary || args.Path || args.path || '';
              return hint ? `${name}: ${String(hint).replace(/^"|"$/g, '').slice(0, 80)}` : name;
            }).join(' | ');
            steps.push(`[${ts}] ⚙ ${summary}`);
          } else if (obj.content) {
            const text = String(obj.content).replace(/\s+/g, ' ').trim().slice(0, 140);
            if (text) steps.push(`[${ts}] AI: ${text}`);
          }
        }
      } catch {
        // skip
      }
    }
  } catch {
    // ignore
  }
  return { cliConversationId: pick.id, steps: steps.slice(-maxSteps) };
}

export function getTaskLiveLog(taskId) {
  const tasks = loadTasks();
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return null;

  let liveLog = '';
  const logPath = getTaskLogPath(taskId);
  if (logPath && fs.existsSync(logPath)) {
    try {
      const content = fs.readFileSync(logPath, 'utf8');
      liveLog = content.length > 16000 ? content.slice(-16000) : content;
    } catch {
      // ignore
    }
  }
  const { cliConversationId, steps } = findRecentCliSteps(task.startedAt, 12);
  return {
    taskId,
    status: task.status,
    resumeMode: task.resumeMode || null,
    cliConversationId,
    liveLog: liveLog || task.lastOutput || task.error || '',
    cliSteps: steps,
  };
}

function writeWorkspaceHandoffFile(task, { resumeMode, output, error }) {
  if (!task.workspaceDir || !fs.existsSync(task.workspaceDir)) return;
  try {
    const outPath = path.join(task.workspaceDir, 'AUTO_RESUME_LOG.md');
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
    const statusLabel = error ? 'FAILED' : 'COMPLETED';
    const section = [
      `## [${stamp}] ${statusLabel} — ${task.title}`,
      `- Task ID: \`${task.id}\``,
      `- Original Session: \`${task.conversationId || 'new'}\``,
      `- Resume Mode: \`${resumeMode || 'direct'}\``,
      '',
      error ? `### Error\n\`\`\`\n${String(error).slice(-2000)}\n\`\`\`` : `### Summary Output\n${String(output).slice(-3500)}`,
      '',
      '---',
      '',
    ].join('\n');
    const header = fs.existsSync(outPath)
      ? ''
      : '# Antigravity Auto-Resume Handoff Log\n\n> Generated automatically by Antigravity Token Monitor. Ask the desktop client to read this file to pick up where CLI left off.\n\n';
    fs.appendFileSync(outPath, header + section, 'utf8');
  } catch {
    // ignore write error
  }
}

const runningProcs = new Map();

export function loadTasks() {
  const parsed = readJsonSafe(QUEUE_FILE, [], { backupCorrupt: true });
  return Array.isArray(parsed) ? parsed : [];
}

function saveTasks(tasks) {
  writeJsonAtomic(QUEUE_FILE, tasks.slice(0, 100));
}

function parseQuotaBuckets(agyQuota) {
  const groups = agyQuota?.data?.command?.data?.groups || [];
  const buckets = groups.flatMap((g) => g.buckets || []);
  const b5h = buckets.find((b) => b.window === '5h') || null;
  const bWeekly = buckets.find((b) => b.window === 'weekly') || null;
  return { b5h, bWeekly };
}

function computeScheduledFor(bucket, agyQuota) {
  const { b5h, bWeekly } = parseQuotaBuckets(agyQuota);
  const target = bucket === 'weekly' ? bWeekly : b5h;
  const resetIso = target?.reset_time || null;
  if (resetIso) {
    const ms = Date.parse(resetIso);
    if (!Number.isNaN(ms) && ms > Date.now() - 60000) {
      return {
        scheduledFor: new Date(ms + RESET_BUFFER_MS).toISOString(),
        resetTime: resetIso,
        queuedRemainingFraction: typeof target.remaining_fraction === 'number' ? target.remaining_fraction : null,
      };
    }
  }
  // Fallback: 5h or 24h from now if reset_time unavailable
  const fallbackMs = bucket === 'weekly' ? 24 * 3600 * 1000 : 5 * 3600 * 1000;
  return {
    scheduledFor: new Date(Date.now() + fallbackMs).toISOString(),
    resetTime: null,
    queuedRemainingFraction: typeof target?.remaining_fraction === 'number' ? target.remaining_fraction : null,
  };
}

function getConversationPreview(sessionId) {
  return getSessionPreviewCached(sessionId);
}

export async function listRecentConversations(limit = 20) {
  const stats = await getStats({ force: false });
  const sessions = [...(stats.sessions || [])]
    .sort((a, b) => String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')))
    .slice(0, limit);

  return sessions.map((s) => {
    const preview = getConversationPreview(s.sessionId || '');
    return {
      sessionId: s.sessionId,
      shortId: (s.sessionId || '').slice(0, 8),
      lastActivity: s.lastActivity || '',
      totalTokens: s.totalTokens || 0,
      totalCost: Number((s.totalCost || 0).toFixed(2)),
      modelsUsed: s.modelsUsed || [],
      title: preview.title,
      lastPrompt: preview.lastPrompt,
    };
  });
}

export async function getAutoResumeState() {
  const [agyQuota, recentConversations] = await Promise.all([
    getAgyQuota(),
    listRecentConversations(20).catch(() => []),
  ]);
  lastQuotaSnapshot = agyQuota;
  return {
    tasks: loadTasks(),
    quota: agyQuota,
    recentConversations,
    scheduler: {
      active: Boolean(schedulerTimer),
      lastCheckedAt,
      runningCount: runningTaskIds.size,
      pollSeconds: Math.round(DEFAULT_POLL_MS / 1000),
    },
  };
}

export async function createTask(payload = {}) {
  const rawConversationId = String(payload.conversationId || '').trim();
  if (rawConversationId && !SAFE_ID_RE.test(rawConversationId)) {
    const err = new Error('Invalid conversationId format');
    err.statusCode = 400;
    throw err;
  }
  const conversationId = rawConversationId;
  const bucket = payload.bucket === 'weekly' ? 'weekly' : '5h';
  const prompt = String(payload.prompt || '').trim() ||
    '额度已重置。请先回顾当前进度与未完成部分，然后继续完成之前未完成的任务。';
  const workspaceDir = String(payload.workspaceDir || '').trim();
  const mode = ['auto', 'accept-edits', 'plan'].includes(payload.mode) ? payload.mode : 'auto';
  const skipPermissions = Boolean(payload.skipPermissions);
  const title = String(payload.title || '').trim() ||
    (conversationId ? getConversationPreview(conversationId).title : '新建续跑任务');

  const agyQuota = await getAgyQuota();
  lastQuotaSnapshot = agyQuota;
  const timing = computeScheduledFor(bucket, agyQuota);

  const task = {
    id: `ar-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    conversationId,
    title,
    prompt,
    workspaceDir,
    bucket,
    mode,
    skipPermissions,
    status: 'waiting',
    createdAt: new Date().toISOString(),
    scheduledFor: timing.scheduledFor,
    resetTime: timing.resetTime,
    queuedRemainingFraction: timing.queuedRemainingFraction,
    startedAt: null,
    finishedAt: null,
    lastOutput: '',
    error: '',
  };

  const tasks = loadTasks();
  tasks.unshift(task);
  saveTasks(tasks);
  return task;
}

export function cancelTask(id) {
  const tasks = loadTasks();
  const target = tasks.find((t) => t.id === id);
  if (target && (target.status === 'waiting' || target.status === 'running')) {
    const child = runningProcs.get(id);
    if (child && !child.killed) {
      try { child.kill(); } catch { /* ignore */ }
    }
    target.status = 'cancelled';
    target.finishedAt = new Date().toISOString();
    saveTasks(tasks);
  }
  return tasks;
}

export function deleteTask(id) {
  if (runningTaskIds.has(id)) {
    const err = new Error('Cannot delete a task while it is running; cancel it first');
    err.statusCode = 409;
    throw err;
  }
  const next = loadTasks().filter((t) => t.id !== id);
  saveTasks(next);
  // Clean up orphaned log file
  const logPath = getTaskLogPath(id);
  if (logPath && fs.existsSync(logPath)) {
    try { fs.unlinkSync(logPath); } catch { /* ignore */ }
  }
  return next;
}

export function updateTask(id, patch) {
  const tasks = loadTasks();
  const idx = tasks.findIndex((t) => t.id === id);
  if (idx === -1) return null;
  tasks[idx] = { ...tasks[idx], ...patch };
  saveTasks(tasks);
  return tasks[idx];
}

function isTaskReadyByQuota(task, agyQuota) {
  const { b5h, bWeekly } = parseQuotaBuckets(agyQuota);
  const target = task.bucket === 'weekly' ? bWeekly : b5h;
  const remaining = typeof target?.remaining_fraction === 'number' ? target.remaining_fraction : null;

  // Need both buckets above minimum if weekly is also reported, so we don't instantly hit the other cap
  const otherRemaining = task.bucket === 'weekly'
    ? (typeof b5h?.remaining_fraction === 'number' ? b5h.remaining_fraction : 1)
    : (typeof bWeekly?.remaining_fraction === 'number' ? bWeekly.remaining_fraction : 1);

  const hasEnoughQuota =
    (remaining === null || remaining >= MIN_READY_FRACTION) &&
    otherRemaining >= MIN_READY_FRACTION;

  if (!hasEnoughQuota) return false;

  const now = Date.now();
  const schedMs = task.scheduledFor ? Date.parse(task.scheduledFor) : NaN;
  const timeReached = !Number.isNaN(schedMs) && now >= schedMs;

  // Early reset detection: remaining jumped significantly compared to when queued
  const jumpedUp =
    remaining !== null &&
    typeof task.queuedRemainingFraction === 'number' &&
    (remaining - task.queuedRemainingFraction >= 0.30 || (task.queuedRemainingFraction < 0.25 && remaining >= 0.75));

  return timeReached || jumpedUp;
}

function buildHandoffPrompt(sessionId, userPrompt, maxChars = 14000) {
  const transcriptPath = resolveTranscriptPath(sessionId);
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return null;
  }

  const lines = fs.readFileSync(transcriptPath, 'utf8').split('\n').filter(Boolean);
  const parts = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'USER_INPUT' && obj.content) {
        const text = String(obj.content)
          .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
          .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
          .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
          .replace(/<USER_REQUEST>/gi, '')
          .replace(/<\/USER_REQUEST>/gi, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 1200);
        if (text) parts.push(`[USER]: ${text}`);
      } else if (obj.type === 'PLANNER_RESPONSE') {
        const tools = Array.isArray(obj.tool_calls)
          ? obj.tool_calls.map((t) => {
              const name = t.name || t.tool_name || '';
              const args = t.arguments || t.args || {};
              const p = args.Path || args.path || args.CommandLine || '';
              return p ? `${name}(${String(p).slice(0, 90)})` : name;
            }).filter(Boolean).join(', ')
          : '';
        const text = obj.content ? String(obj.content).replace(/\s+/g, ' ').trim().slice(0, 700) : '';
        if (text || tools) {
          parts.push(`[AI${tools ? ` tools: ${tools}` : ''}]: ${text}`);
        }
      }
    } catch {
      // skip malformed line
    }
  }

  if (!parts.length) return null;

  let digest = parts.join('\n');
  if (digest.length > maxChars) {
    const head = digest.slice(0, Math.floor(maxChars * 0.35));
    const tail = digest.slice(-Math.floor(maxChars * 0.62));
    digest = `${head}\n... [middle omitted] ...\n${tail}`;
  }

  const { brainDir, files: artifactFiles } = listBrainArtifacts(sessionId);
  const artifactSection = artifactFiles.length
    ? [
        '',
        '--- Original Session Brain Artifacts (accessible on disk) ---',
        `Brain directory: ${brainDir}`,
        ...artifactFiles.map((f) => `- ${f}`),
        '--- End of Artifacts ---',
      ].join('\n')
    : '';

  return {
    brainDir,
    prompt: [
      'You are resuming an interrupted Antigravity Desktop conversation after quota reset.',
      `Original conversation ID: ${sessionId}`,
      'Below is a digest of the previous conversation (initial goal + recent progress before interruption).',
      'Inspect the workspace files and any listed brain artifacts as needed to confirm what is already done, and continue directly from where it stopped.',
      '',
      '--- Previous Conversation Digest ---',
      digest,
      '--- End of Digest ---',
      artifactSection,
      '',
      'User Continuation Instruction:',
      userPrompt,
    ].join('\n'),
  };
}

function execAgy(cmd, args, cwd, taskId = null) {
  return new Promise((resolve, reject) => {
    const useShell = process.platform === 'win32' && String(cmd).toLowerCase().endsWith('.cmd');
    let child;
    try {
      child = spawn(cmd, args, {
        shell: useShell,
        cwd,
        env: getProxyEnv(),
        windowsHide: true,
      });
    } catch (syncErr) {
      reject(syncErr);
      return;
    }
    if (taskId) runningProcs.set(taskId, child);

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      if (taskId) runningProcs.delete(taskId);
      reject(new Error('Auto-resume timed out after 20 minutes'));
    }, 20 * 60 * 1000);

    const pushChunk = (isErr, buf) => {
      const text = buf.toString('utf8');
      if (isErr) {
        stderr += text;
        if (stderr.length > 512 * 1024) stderr = stderr.slice(-512 * 1024);
      } else {
        stdout += text;
        if (stdout.length > 2 * 1024 * 1024) stdout = stdout.slice(-2 * 1024 * 1024);
      }
      if (taskId) appendTaskLog(taskId, text);
    };

    child.stdout?.on('data', (buf) => pushChunk(false, buf));
    child.stderr?.on('data', (buf) => pushChunk(true, buf));

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (taskId) runningProcs.delete(taskId);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (taskId) runningProcs.delete(taskId);
      const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
      if (code !== 0) {
        const msg = combined ? `Command exited with code ${code}\n${combined.slice(-1500)}` : `Command exited with code ${code}`;
        reject(new Error(msg));
        return;
      }
      resolve(combined || '(Completed with no text output)');
    });
  });
}

export async function runTaskNow(id) {
  const tasks = loadTasks();
  const task = tasks.find((t) => t.id === id);
  if (!task) {
    throw new Error('Task not found');
  }
  if (runningTaskIds.has(id)) {
    throw new Error('Task is already running');
  }

  runningTaskIds.add(id);
  updateTask(id, {
    status: 'running',
    startedAt: new Date().toISOString(),
    error: '',
    lastOutput: '',
  });
  const logPath = getTaskLogPath(id);
  if (logPath) {
    try { fs.writeFileSync(logPath, `[${new Date().toISOString()}] Starting auto-resume task: ${task.title}\n`, 'utf8'); } catch { /* ignore */ }
  }

  emitNotify(
    'Antigravity 自动续跑已启动',
    `正在继续任务：${task.title}`,
    { type: 'started', taskTitle: task.title }
  );

  const cmd = getAgyCmd();
  const cwd = task.workspaceDir && fs.existsSync(task.workspaceDir) ? task.workspaceDir : os.homedir();
  const commonArgs = [];
  if (task.workspaceDir && fs.existsSync(task.workspaceDir)) {
    commonArgs.push('--add-dir', task.workspaceDir);
  }
  commonArgs.push('--mode', task.mode || 'auto');
  if (task.skipPermissions) {
    commonArgs.push('--dangerously-skip-permissions');
  }

  try {
    let output;
    let resumeMode = 'direct';

    if (task.conversationId) {
      try {
        output = await execAgy(cmd, ['--conversation', task.conversationId, ...commonArgs, '-p', task.prompt], cwd, id);
      } catch (directErr) {
        const errText = String(directErr.message || directErr);
        const isNotFound = /trajectory not found|not_found/i.test(errText);
        if (!isNotFound) throw directErr;

        // Desktop app conversations live in a separate store from agy CLI:
        // fall back cleanly to transcript + brain artifacts handoff mode.
        const handoff = buildHandoffPrompt(task.conversationId, task.prompt);
        if (!handoff || !handoff.prompt) {
          throw new Error(`${errText}\n（未找到本地 transcript.jsonl 供接力续跑）`);
        }
        resumeMode = 'handoff';
        const handoffArgs = [...commonArgs];
        if (handoff.brainDir) {
          handoffArgs.push('--add-dir', handoff.brainDir);
        }
        appendTaskLog(id, `[${new Date().toISOString()}] Switched to handoff mode (brainDir=${handoff.brainDir || 'none'})\n`);
        emitNotify(
          '自动切换为接力续跑模式',
          `桌面端会话不在 CLI 库中，已基于本地对话记录续跑：${task.title}`,
          { type: 'handoff', taskTitle: task.title }
        );
        output = await execAgy(cmd, [...handoffArgs, '-p', handoff.prompt], cwd, id);
      }
    } else {
      resumeMode = 'new';
      output = await execAgy(cmd, [...commonArgs, '-p', task.prompt], cwd, id);
    }

    const prefix = resumeMode === 'handoff' ? '[Handoff Mode / 接力模式：已基于桌面端对话记录与 brain artifacts 续跑]\n\n' : '';
    const finalOutput = (prefix + output).slice(-3500);
    const updated = updateTask(id, {
      status: 'completed',
      resumeMode,
      finishedAt: new Date().toISOString(),
      lastOutput: finalOutput,
      error: '',
    });
    writeWorkspaceHandoffFile(task, { resumeMode, output: finalOutput });
    emitNotify(
      'Antigravity 自动续跑完成',
      `已完成：${task.title}`,
      { type: 'completed', taskTitle: task.title }
    );
    return updated;
  } catch (err) {
    const errMsg = String(err.message || err).slice(-2000);
    const updated = updateTask(id, {
      status: 'failed',
      finishedAt: new Date().toISOString(),
      error: errMsg,
    });
    writeWorkspaceHandoffFile(task, { resumeMode: 'failed', error: errMsg });
    emitNotify(
      'Antigravity 自动续跑失败',
      `${task.title}：${errMsg.slice(0, 80)}`,
      { type: 'failed', taskTitle: task.title, error: errMsg.slice(0, 100) }
    );
    return updated;
  } finally {
    runningTaskIds.delete(id);
  }
}

export async function checkAndRunDueTasks() {
  if (isChecking) return { checked: false, triggered: [] };
  isChecking = true;
  lastCheckedAt = new Date().toISOString();
  const triggered = [];

  try {
    const tasks = loadTasks();
    const waiting = tasks.filter((t) => t.status === 'waiting' && !runningTaskIds.has(t.id));
    if (waiting.length === 0) {
      return { checked: true, triggered, lastCheckedAt };
    }

    const agyQuota = await getAgyQuota();
    lastQuotaSnapshot = agyQuota;

    for (const task of waiting) {
      if (isTaskReadyByQuota(task, agyQuota)) {
        triggered.push(task.id);
        // Fire without blocking the entire check loop if multiple tasks wait
        runTaskNow(task.id).catch(() => {});
        // Trigger at most 1 task per cycle to avoid flooding quota at once
        break;
      }
    }

    return { checked: true, triggered, lastCheckedAt, quota: agyQuota };
  } finally {
    isChecking = false;
  }
}

export function startAutoResumeScheduler({ onNotify, intervalMs = DEFAULT_POLL_MS } = {}) {
  if (onNotify) notifyCallback = onNotify;
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    checkAndRunDueTasks().catch(() => {});
  }, intervalMs);
}

export function stopAutoResumeScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

export function getLastQuotaSnapshot() {
  return lastQuotaSnapshot;
}
