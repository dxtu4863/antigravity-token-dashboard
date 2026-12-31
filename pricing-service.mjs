import path from 'node:path';
import { DATA_DIR, readJsonSafe, writeJsonAtomic } from './utils.mjs';

const CACHE_FILE = path.join(DATA_DIR, 'pricing-cache.json');
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models';
const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

let memoryCache = null;

function readDiskCache() {
  const parsed = readJsonSafe(CACHE_FILE, null);
  if (parsed && typeof parsed === 'object' && parsed.models) {
    return parsed;
  }
  return null;
}

function writeDiskCache(cacheObj) {
  try {
    writeJsonAtomic(CACHE_FILE, cacheObj, { pretty: false });
  } catch {
    // ignore write error
  }
}

function normalizeModelKey(name) {
  return String(name || '')
    .toLowerCase()
    .trim()
    .replace(/^(google|anthropic|openai|x-ai|deepseek)\//, '')
    .replace(/:batch$/, '');
}

function getCandidateKeys(modelName) {
  const base = normalizeModelKey(modelName);
  const candidates = new Set([base]);

  const addVariants = (k) => {
    if (!k) return;
    candidates.add(k);
    // e.g. gemini-4-helium -> gemini-helium (OpenRouter/LiteLLM omit major version on some aliases)
    const noVer = k.replace(/^gemini-\d+(?:\.\d+)?-/, 'gemini-');
    if (noVer !== k) candidates.add(noVer);
    const stripped = k
      .replace(/-tiered-(low|medium|high|xhigh|max)$/i, '')
      .replace(/-(low|medium|high|xhigh|max|preview|latest|n)$/i, '');
    if (stripped !== k) {
      candidates.add(stripped);
      const strippedNoVer = stripped.replace(/^gemini-\d+(?:\.\d+)?-/, 'gemini-');
      if (strippedNoVer !== stripped) candidates.add(strippedNoVer);
    }
  };

  addVariants(base);
  for (const k of [...candidates]) {
    addVariants(k);
  }
  return [...candidates];
}

async function fetchJsonWithTimeout(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOpenRouterPricing() {
  const json = await fetchJsonWithTimeout(OPENROUTER_URL, 8000);
  const models = {};
  for (const item of json?.data || []) {
    const id = String(item.id || '');
    if (!id || id.includes(':batch') || !item.pricing) continue;
    const input = Number(item.pricing.prompt);
    const output = Number(item.pricing.completion);
    const cacheRead = Number(item.pricing.input_cache_read || 0);
    if (!Number.isFinite(input) || !Number.isFinite(output) || (input === 0 && output === 0)) continue;
    const key = normalizeModelKey(id);
    models[key] = {
      id,
      source: 'openrouter',
      inputPerToken: input,
      outputPerToken: output,
      cacheReadPerToken: Number.isFinite(cacheRead) && cacheRead > 0 ? cacheRead : input * 0.1,
    };
  }
  return models;
}

async function fetchLiteLlmPricing() {
  const json = await fetchJsonWithTimeout(LITELLM_URL, 10000);
  const models = {};
  for (const [id, info] of Object.entries(json || {})) {
    if (!info || typeof info !== 'object') continue;
    const input = Number(info.input_cost_per_token);
    const output = Number(info.output_cost_per_token);
    if (!Number.isFinite(input) || !Number.isFinite(output) || (input === 0 && output === 0)) continue;
    const cacheRead = Number(info.cache_read_input_token_cost || 0);
    const key = normalizeModelKey(id);
    if (!models[key]) {
      models[key] = {
        id,
        source: 'litellm-direct',
        inputPerToken: input,
        outputPerToken: output,
        cacheReadPerToken: Number.isFinite(cacheRead) && cacheRead > 0 ? cacheRead : input * 0.1,
      };
    }
  }
  return models;
}

export async function getMultiSourcePricing({ force = false } = {}) {
  const now = Date.now();
  if (!memoryCache) {
    memoryCache = readDiskCache();
  }
  if (!force && memoryCache && now - (memoryCache.fetchedAtMs || 0) < CACHE_TTL_MS) {
    return memoryCache;
  }

  const [orRes, llmRes] = await Promise.allSettled([
    fetchOpenRouterPricing(),
    fetchLiteLlmPricing(),
  ]);

  const openrouterModels = orRes.status === 'fulfilled' ? orRes.value : {};
  const litellmModels = llmRes.status === 'fulfilled' ? llmRes.value : {};
  const merged = { ...openrouterModels, ...litellmModels };

  if (Object.keys(merged).length === 0 && memoryCache) {
    return memoryCache;
  }

  const next = {
    fetchedAt: new Date().toISOString(),
    fetchedAtMs: now,
    sources: {
      openrouter: orRes.status === 'fulfilled' ? Object.keys(openrouterModels).length : 0,
      litellmDirect: llmRes.status === 'fulfilled' ? Object.keys(litellmModels).length : 0,
    },
    models: merged,
  };
  memoryCache = next;
  writeDiskCache(next);
  return next;
}

function lookupPrice(modelName, priceTable) {
  const keys = getCandidateKeys(modelName);
  for (const k of keys) {
    if (priceTable[k]) return priceTable[k];
  }
  return null;
}

function computeModelCost(breakdown, price) {
  const input = Number(breakdown.inputTokens || 0);
  const output = Number(breakdown.outputTokens || 0);
  const cacheRead = Number(breakdown.cacheReadTokens || 0);
  const cacheCreate = Number(breakdown.cacheCreationTokens || 0);
  return (
    input * price.inputPerToken +
    output * price.outputPerToken +
    cacheRead * price.cacheReadPerToken +
    cacheCreate * price.inputPerToken
  );
}

function computeCacheSavings(breakdown, price) {
  const cacheRead = Number(breakdown.cacheReadTokens || 0);
  if (cacheRead <= 0) return 0;
  if (price && price.inputPerToken > 0) {
    const diff = Math.max(0, price.inputPerToken - price.cacheReadPerToken);
    return cacheRead * diff;
  }
  // Fallback: estimate implied input price from total known cost assuming cacheRead is ~10% of input price
  const cost = Number(breakdown.cost || 0);
  const input = Number(breakdown.inputTokens || 0);
  const output = Number(breakdown.outputTokens || 0);
  const weightedUnits = input + output * 4 + cacheRead * 0.1;
  if (cost > 0 && weightedUnits > 0) {
    const impliedInput = cost / weightedUnits;
    return cacheRead * impliedInput * 0.9;
  }
  return 0;
}

function enrichRows(rows, priceTable, filledMap) {
  for (const row of rows || []) {
    if (!Array.isArray(row.modelBreakdowns) || !row.modelBreakdowns.length) continue;
    let changed = false;
    let newTotal = 0;
    let rowSaved = 0;
    for (const m of row.modelBreakdowns) {
      const hit = lookupPrice(m.modelName, priceTable);
      if (m.missingPricing && hit) {
        const est = computeModelCost(m, hit);
        m.cost = est;
        m.missingPricing = false;
        m.pricingSource = hit.source;
        m.matchedPricingId = hit.id;
        changed = true;
        filledMap.set(m.modelName, {
          modelName: m.modelName,
          source: hit.source,
          matchedId: hit.id,
          inputPer1M: Number((hit.inputPerToken * 1e6).toFixed(3)),
          outputPer1M: Number((hit.outputPerToken * 1e6).toFixed(3)),
          cacheReadPer1M: Number((hit.cacheReadPerToken * 1e6).toFixed(3)),
        });
      }
      const saved = computeCacheSavings(m, hit);
      m.cacheSavedUsd = Number(saved.toFixed(4));
      rowSaved += saved;
      newTotal += Number(m.cost || 0);
    }
    if (changed) {
      row.totalCost = newTotal;
    }
    row.cacheSavedUsd = Number(rowSaved.toFixed(4));
  }
}

export async function enrichStatsWithMultiSourcePricing(payload, { forcePricing = false } = {}) {
  try {
    const pricing = await getMultiSourcePricing({ force: forcePricing });
    const filledMap = new Map();
    enrichRows(payload.daily, pricing.models, filledMap);
    enrichRows(payload.weekly, pricing.models, filledMap);
    enrichRows(payload.monthly, pricing.models, filledMap);
    enrichRows(payload.sessions, pricing.models, filledMap);

    // Aggregate global cache savings summary
    let actualCostUsd = 0;
    let savedUsd = 0;
    let cacheReadTokens = 0;
    for (const d of payload.daily || []) {
      actualCostUsd += Number(d.totalCost || 0);
      savedUsd += Number(d.cacheSavedUsd || 0);
      cacheReadTokens += Number(d.cacheReadTokens || 0);
    }
    const costWithoutCacheUsd = actualCostUsd + savedUsd;
    payload.cacheSavings = {
      actualCostUsd: Number(actualCostUsd.toFixed(2)),
      savedUsd: Number(savedUsd.toFixed(2)),
      costWithoutCacheUsd: Number(costWithoutCacheUsd.toFixed(2)),
      cacheReadTokens,
      discountPct: costWithoutCacheUsd > 0 ? Number(((savedUsd / costWithoutCacheUsd) * 100).toFixed(1)) : 0,
    };

    // Recompute remaining truly unpriced models
    const stillMissing = new Set();
    for (const d of payload.daily || []) {
      for (const m of d.modelBreakdowns || []) {
        if (m.missingPricing) stillMissing.add(m.modelName);
      }
    }
    payload.missingPricingModels = [...stillMissing];
    payload.pricingSources = {
      primary: 'ccusage (LiteLLM)',
      fetchedAt: pricing.fetchedAt,
      openrouterCount: pricing.sources.openrouter,
      litellmDirectCount: pricing.sources.litellmDirect,
      filledModels: [...filledMap.values()],
    };
  } catch (err) {
    console.error('[pricing-service] Multi-source enrichment failed:', err?.message || err);
  }
  return payload;
}

function pickFirstAvailable(priceTable, candidates, fallbackLabel) {
  for (const key of candidates) {
    if (priceTable[key]) {
      return { key, label: fallbackLabel || key, price: priceTable[key] };
    }
  }
  return null;
}

export async function simulateProviderCosts(dailyRows = [], { days = 30, subscriptionUsd = 20 } = {}) {
  const pricing = await getMultiSourcePricing({ force: false });
  const table = pricing.models || {};

  const windowDays = Number(days) || 30;
  let rows = dailyRows || [];
  if (windowDays > 0) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - windowDays + 1);
    const cutoffStr = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}-${String(cutoff.getDate()).padStart(2, '0')}`;
    rows = rows.filter((d) => d.date >= cutoffStr);
  }

  const totals = rows.reduce(
    (acc, d) => {
      acc.input += Number(d.inputTokens || 0);
      acc.output += Number(d.outputTokens || 0);
      acc.cacheRead += Number(d.cacheReadTokens || 0);
      acc.cacheCreate += Number(d.cacheCreationTokens || 0);
      acc.totalTokens += Number(d.totalTokens || 0);
      acc.actualCostUsd += Number(d.totalCost || 0);
      acc.cacheSavedUsd += Number(d.cacheSavedUsd || 0);
      return acc;
    },
    { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, totalTokens: 0, actualCostUsd: 0, cacheSavedUsd: 0 }
  );

  const benchmarks = [
    pickFirstAvailable(table, ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-2.5-flash'], 'Gemini Flash'),
    pickFirstAvailable(table, ['gemini-helium', 'gemini-4-neon', 'gemini-3.1-pro-preview', 'gemini-2.5-pro'], 'Gemini Flagship'),
    pickFirstAvailable(table, ['claude-haiku-5.5', 'claude-haiku-4.5', 'claude-3-5-haiku-20241022'], 'Claude Haiku'),
    pickFirstAvailable(table, ['claude-sonnet-5.6', 'claude-sonnet-5.5', 'claude-sonnet-4.6', 'claude-sonnet-4.5'], 'Claude Sonnet'),
    pickFirstAvailable(table, ['claude-opus-5.6', 'claude-opus-5.5', 'claude-opus-4.6', 'claude-opus-4.5'], 'Claude Opus'),
    pickFirstAvailable(table, ['gpt-6.2-sol', 'gpt-5.6-sol', 'gpt-5', 'gpt-4o'], 'OpenAI GPT'),
  ].filter(Boolean);

  const subUsd = Math.max(0, Number(subscriptionUsd) || 0);
  const comparisons = benchmarks.map(({ key, label, price }) => {
    const cost =
      totals.input * price.inputPerToken +
      totals.output * price.outputPerToken +
      totals.cacheRead * price.cacheReadPerToken +
      totals.cacheCreate * price.inputPerToken;
    const costWithoutCache =
      (totals.input + totals.cacheRead + totals.cacheCreate) * price.inputPerToken +
      totals.output * price.outputPerToken;
    return {
      modelKey: key,
      label,
      source: price.source,
      inputPer1M: Number((price.inputPerToken * 1e6).toFixed(3)),
      outputPer1M: Number((price.outputPerToken * 1e6).toFixed(3)),
      cacheReadPer1M: Number((price.cacheReadPerToken * 1e6).toFixed(3)),
      simulatedCostUsd: Number(cost.toFixed(2)),
      costWithoutCacheUsd: Number(costWithoutCache.toFixed(2)),
      roiMultiple: subUsd > 0 ? Number((cost / subUsd).toFixed(2)) : null,
    };
  });

  return {
    days: windowDays,
    activeDays: rows.length,
    subscriptionUsd: subUsd,
    totals: {
      ...totals,
      actualCostUsd: Number(totals.actualCostUsd.toFixed(2)),
      cacheSavedUsd: Number(totals.cacheSavedUsd.toFixed(2)),
      actualRoiMultiple: subUsd > 0 ? Number((totals.actualCostUsd / subUsd).toFixed(2)) : null,
    },
    comparisons,
    pricingFetchedAt: pricing.fetchedAt,
  };
}
