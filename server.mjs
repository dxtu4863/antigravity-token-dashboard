import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getStats, getAgyQuota, generateAiReport, generateReflection, listReflections, deleteReflection } from './stats-service.mjs';
import { getQuotaAnalytics } from './quota-history-service.mjs';
import { simulateProviderCosts } from './pricing-service.mjs';
import {
  buildContinuePrompt,
  buildInsightsOverview,
  getSessionDiagnostics,
  searchTranscripts,
  updateSessionMeta,
} from './transcript-insights-service.mjs';
import {
  getAutoResumeState,
  createTask,
  cancelTask,
  deleteTask,
  runTaskNow,
  checkAndRunDueTasks,
  getTaskLiveLog,
} from './auto-resume-service.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function isAllowedHost(reqHost) {
  if (!reqHost) return false;
  const hostOnly = String(reqHost).toLowerCase().replace(/:\d+$/, '');
  return hostOnly === '127.0.0.1' || hostOnly === 'localhost' || hostOnly === '[::1]';
}

function isCrossSiteRequest(req) {
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site') return true;
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const u = new URL(origin);
    return !isAllowedHost(u.hostname);
  } catch {
    return true;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (ct && !ct.includes('application/json')) {
      const err = new Error('Content-Type must be application/json');
      err.statusCode = 415;
      reject(err);
      return;
    }
    const chunks = [];
    let totalBytes = 0;
    const maxBytes = 1024 * 1024;
    req.on('data', (chunk) => {
      totalBytes += Buffer.byteLength(chunk);
      if (totalBytes > maxBytes) {
        const err = new Error('Request body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

export function createDashboardServer({ port = Number(process.env.PORT || 3456), host = '127.0.0.1', getSettings = () => ({}) } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host)) {
        sendJson(res, 403, { error: 'Forbidden host' });
        return;
      }

      let url;
      try {
        url = new URL(req.url || '/', `http://${host}:${port}`);
      } catch {
        sendJson(res, 400, { error: 'Invalid URL' });
        return;
      }

      if (url.pathname.startsWith('/api/') && isCrossSiteRequest(req)) {
        sendJson(res, 403, { error: 'Cross-origin request blocked' });
        return;
      }

      if (url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (url.pathname === '/api/stats') {
        const force = url.searchParams.get('force') === '1';
        const refreshPricing = url.searchParams.get('refreshPricing') === '1';
        const data = await getStats({ force, refreshPricing });
        sendJson(res, 200, data);
        return;
      }

      if (url.pathname === '/api/refresh-pricing') {
        const data = await getStats({ force: true, refreshPricing: true });
        sendJson(res, 200, data);
        return;
      }

      if (url.pathname === '/api/ai-report') {
        let lang = url.searchParams.get('lang') || 'zh';
        let range = url.searchParams.get('range') || 'all';
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          if (body.lang) lang = String(body.lang);
          if (body.range) range = String(body.range);
        }
        const report = await generateAiReport({ lang, range });
        sendJson(res, 200, report);
        return;
      }

      if (url.pathname === '/api/reflection') {
        let mode = url.searchParams.get('mode') || 'single';
        let sessionId = url.searchParams.get('sessionId') || '';
        let count = Number(url.searchParams.get('count') || 5);
        let days = Number(url.searchParams.get('days') || 7);
        let lang = url.searchParams.get('lang') || 'zh';
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          if (body.mode) mode = String(body.mode);
          if (body.sessionId !== undefined) sessionId = String(body.sessionId);
          if (body.count !== undefined) count = Number(body.count);
          if (body.days !== undefined) days = Number(body.days);
          if (body.lang) lang = String(body.lang);
        }
        const reflection = await generateReflection({ mode, sessionId, count, days, lang });
        sendJson(res, 200, reflection);
        return;
      }

      if (url.pathname === '/api/quota-analytics') {
        const force = url.searchParams.get('force') === '1';
        const [agyQuota, stats] = await Promise.all([
          getAgyQuota({ force }),
          getStats({ force: false }).catch(() => ({ sessions: [] })),
        ]);
        sendJson(res, 200, getQuotaAnalytics(agyQuota, { sessions: stats.sessions || [] }));
        return;
      }

      if (url.pathname === '/api/insights/overview') {
        const stats = await getStats({ force: false });
        const reflections = listReflections();
        const settings = typeof getSettings === 'function' ? getSettings() : {};
        const overview = buildInsightsOverview(stats.sessions || [], reflections, settings);
        sendJson(res, 200, {
          ...overview,
          cacheSavings: stats.cacheSavings || null,
          quotaAnalytics: stats.quotaAnalytics || null,
        });
        return;
      }

      if (url.pathname === '/api/insights/search') {
        const stats = await getStats({ force: false });
        const query = url.searchParams.get('q') || '';
        const starredOnly = url.searchParams.get('starred') === '1';
        const tag = url.searchParams.get('tag') || '';
        const limit = Number(url.searchParams.get('limit') || 30);
        const items = searchTranscripts({
          query,
          starredOnly,
          tag,
          limit,
          sessions: stats.sessions || [],
        });
        sendJson(res, 200, { items });
        return;
      }

      if (url.pathname === '/api/insights/session-diagnostics') {
        const sessionId = url.searchParams.get('sessionId') || '';
        const stats = await getStats({ force: false });
        const sess = (stats.sessions || []).find((s) => s.sessionId === sessionId) || null;
        const diag = getSessionDiagnostics(sessionId, sess);
        sendJson(res, 200, diag);
        return;
      }

      if (url.pathname === '/api/insights/handoff') {
        const sessionId = url.searchParams.get('sessionId') || '';
        const lang = url.searchParams.get('lang') || 'zh';
        const stats = await getStats({ force: false });
        const sess = (stats.sessions || []).find((s) => s.sessionId === sessionId) || null;
        const markdown = buildContinuePrompt(sessionId, sess, lang);
        sendJson(res, 200, { sessionId, markdown });
        return;
      }

      if (url.pathname === '/api/insights/session-meta') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
          return;
        }
        const body = await readJsonBody(req);
        const meta = updateSessionMeta(body.sessionId, body);
        sendJson(res, 200, { ok: true, sessionId: body.sessionId, meta });
        return;
      }

      if (url.pathname === '/api/insights/pricing-sim') {
        const settings = typeof getSettings === 'function' ? getSettings() : {};
        const days = Number(url.searchParams.get('days') || 30);
        const subUsd = url.searchParams.has('subUsd')
          ? Number(url.searchParams.get('subUsd'))
          : Number(settings.subscriptionMonthlyUsd ?? 20);
        const stats = await getStats({ force: false });
        const sim = await simulateProviderCosts(stats.daily || [], { days, subscriptionUsd: subUsd });
        sendJson(res, 200, sim);
        return;
      }

      if (url.pathname === '/api/reflections') {
        if (req.method === 'DELETE') {
          const id = url.searchParams.get('id') || '';
          const items = deleteReflection(id);
          sendJson(res, 200, { items });
          return;
        }
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET, DELETE' });
          return;
        }
        const items = listReflections();
        sendJson(res, 200, { items });
        return;
      }

      if (url.pathname === '/api/auto-resume') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
          return;
        }
        const state = await getAutoResumeState();
        sendJson(res, 200, state);
        return;
      }

      if (url.pathname === '/api/auto-resume/tasks') {
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          const task = await createTask(body);
          sendJson(res, 201, { task });
          return;
        }
        if (req.method === 'DELETE') {
          const id = url.searchParams.get('id') || '';
          const tasks = deleteTask(id);
          sendJson(res, 200, { tasks });
          return;
        }
        sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST, DELETE' });
        return;
      }

      if (url.pathname === '/api/auto-resume/tasks/cancel') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
          return;
        }
        const id = url.searchParams.get('id') || '';
        const tasks = cancelTask(id);
        sendJson(res, 200, { tasks });
        return;
      }

      if (url.pathname === '/api/auto-resume/tasks/run') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
          return;
        }
        const id = url.searchParams.get('id') || '';
        const state = await getAutoResumeState();
        const task = state.tasks.find((t) => t.id === id);
        if (!task) {
          sendJson(res, 404, { error: 'Task not found' });
          return;
        }
        if (task.status === 'running') {
          sendJson(res, 409, { error: 'Task is already running' });
          return;
        }
        runTaskNow(id).catch((err) => {
          console.error('[auto-resume] runTaskNow failed:', err?.message || err);
        });
        sendJson(res, 202, { ok: true, id });
        return;
      }

      if (url.pathname === '/api/auto-resume/check') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
          return;
        }
        const result = await checkAndRunDueTasks();
        sendJson(res, 200, result);
        return;
      }

      if (url.pathname === '/api/auto-resume/logs') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
          return;
        }
        const id = url.searchParams.get('id') || '';
        const info = getTaskLiveLog(id);
        if (!info) {
          sendJson(res, 404, { error: 'Task not found' });
          return;
        }
        sendJson(res, 200, info);
        return;
      }

      if (url.pathname === '/' || url.pathname === '/index.html') {
        const html = await fs.readFile(path.join(__dirname, 'public', 'index.html'), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(html);
        return;
      }

      if (url.pathname === '/widget.html') {
        const html = await fs.readFile(path.join(__dirname, 'public', 'widget.html'), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(html);
        return;
      }

      if (url.pathname === '/enhancements.css' || url.pathname === '/enhancements.js') {
        const fileName = url.pathname.slice(1);
        const content = await fs.readFile(path.join(__dirname, 'public', fileName), 'utf8');
        const mime = fileName.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8';
        res.writeHead(200, {
          'Content-Type': mime,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(content);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (err) {
      const status = err?.statusCode || 500;
      if (!res.headersSent) {
        sendJson(res, status, { error: err?.message || 'Internal server error' });
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      console.log(`Antigravity Token Dashboard running at http://${host}:${port}`);
      resolve(server);
    });
  });
}

// Allow standalone CLI execution: `node server.mjs`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createDashboardServer();
}
