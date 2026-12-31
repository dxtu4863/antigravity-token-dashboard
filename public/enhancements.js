/* Antigravity Token Monitor - Modular Insights, Search, Diagnostics & Controls */
(function () {
  let lastOverview = null;
  let lastSim = null;
  let simDays = 30;
  let searchTimer = null;

  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const isEn = () =>
    typeof window.getAgyLang === 'function'
      ? window.getAgyLang() === 'en'
      : (localStorage.getItem('agy_lang') || 'zh') === 'en';

  const getCurrencyConfig = () => {
    const s = window.agyGetSettings ? window.agyGetSettings() : {};
    const rawCur = (s.currency || localStorage.getItem('agy_currency') || 'USD').toUpperCase();
    const currency = rawCur === 'CNY' ? 'CNY' : 'USD';
    const rawRate = Number(s.exchangeRate || localStorage.getItem('agy_exchange_rate') || 7.2);
    const exchangeRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 7.2;
    const effectiveRate = currency === 'CNY' ? exchangeRate : 1;
    return { currency, exchangeRate, effectiveRate, symbol: currency === 'CNY' ? '¥' : '$' };
  };

  window.agyGetCurrency = () => getCurrencyConfig().currency;

  window.agyFormatCost = (usd) => {
    const { effectiveRate, symbol } = getCurrencyConfig();
    const val = Number(usd || 0) * effectiveRate;
    return symbol + val.toFixed(2);
  };

  const fmtCompact = (n) => {
    n = Number(n || 0);
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
    return String(Math.round(n));
  };

  const fmtMin = (m) => {
    if (m === null || m === undefined || !Number.isFinite(m)) return '--';
    if (m <= 0) return isEn() ? 'Now' : '即将';
    if (m < 60) return isEn() ? `${Math.round(m)}m` : `${Math.round(m)}分`;
    const h = Math.floor(m / 60);
    const rm = Math.round(m % 60);
    return isEn() ? `${h}h ${rm}m` : `${h}小时${rm}分`;
  };

  const fmtCost = (usd) => window.agyFormatCost(usd);

  const pickFlagLabel = (f, en) => (en ? (f.labelEn || f.label) : (f.labelZh || f.label));

  function ensureInsightsModal() {
    if (document.getElementById('insDetailModal')) return;
    const div = document.createElement('div');
    div.id = 'insDetailModal';
    div.className = 'ins-modal-backdrop';
    div.innerHTML = `
      <div class="ins-modal-card">
        <div class="section-head" style="margin-bottom:12px;">
          <h2 class="section-title" id="insModalTitle">-</h2>
          <div style="display:flex;gap:8px;">
            <button id="insModalCopy" style="display:none;">Copy</button>
            <button id="insModalClose" style="padding:4px 10px;">✕</button>
          </div>
        </div>
        <div id="insModalBody"></div>
      </div>
    `;
    document.body.appendChild(div);
    div.addEventListener('click', (e) => {
      if (e.target === div) div.style.display = 'none';
    });
    div.querySelector('#insModalClose').addEventListener('click', () => {
      div.style.display = 'none';
    });
  }

  function showModal({ title, html, copyText = '' }) {
    ensureInsightsModal();
    const modal = document.getElementById('insDetailModal');
    document.getElementById('insModalTitle').textContent = title;
    document.getElementById('insModalBody').innerHTML = html;
    const copyBtn = document.getElementById('insModalCopy');
    if (copyText) {
      copyBtn.style.display = 'inline-block';
      copyBtn.textContent = isEn() ? 'Copy' : '一键复制';
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(copyText);
          copyBtn.textContent = isEn() ? 'Copied!' : '已复制 ✓';
          setTimeout(() => { copyBtn.textContent = isEn() ? 'Copy' : '一键复制'; }, 1600);
        } catch {
          // ignore
        }
      };
    } else {
      copyBtn.style.display = 'none';
    }
    modal.style.display = 'flex';
  }

  window.agyOpenHandoff = async (sessionId) => {
    const lang = isEn() ? 'en' : 'zh';
    try {
      const res = await fetch(`/api/insights/handoff?sessionId=${encodeURIComponent(sessionId)}&lang=${lang}`);
      const data = await res.json();
      const md = data.markdown || '';
      showModal({
        title: isEn() ? `Handoff Prompt · ${sessionId.slice(0, 8)}` : `一键交接摘要 · ${sessionId.slice(0, 8)}`,
        html: `<p style="font-size:12.5px;color:var(--muted);margin:0 0 10px;">${
          isEn()
            ? 'Copy and paste into a new chat to seamlessly resume without wasting bloated context.'
            : '复制到新会话首条消息即可无缝续上进度，避免重复灌入旧上下文。'
        }</p><pre class="ins-pre">${esc(md)}</pre>`,
        copyText: md,
      });
    } catch (err) {
      showModal({ title: 'Error', html: `<p style="color:#dc2626;">${esc(err.message)}</p>` });
    }
  };

  window.agyOpenDiagnostics = async (sessionId) => {
    const en = isEn();
    try {
      const res = await fetch(`/api/insights/session-diagnostics?sessionId=${encodeURIComponent(sessionId)}`);
      const d = await res.json();
      const flagsHtml = (d.flags || []).length
        ? d.flags.map((f) => `<span class="ins-pill warn">${esc(pickFlagLabel(f, en))}</span>`).join(' ')
        : `<span class="ins-pill good">${en ? 'Healthy session' : '健康度良好'}</span>`;
      const sugs = en && d.suggestionsEn?.length ? d.suggestionsEn : (d.suggestions || []);
      const sugHtml = sugs.length
        ? `<ul style="margin:8px 0 0 18px;font-size:12.5px;">${sugs.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>`
        : '';
      const readsHtml = d.metrics?.repeatedReads?.length
        ? `<div style="margin-top:12px;"><strong style="font-size:12.5px;">${en ? 'Repeated File Reads' : '重复读取的文件'}</strong><ul style="margin:6px 0 0 18px;font-size:12px;">${
            d.metrics.repeatedReads.map((r) => `<li><code>${esc(r.path)}</code> × ${r.count}</li>`).join('')
          }</ul></div>`
        : '';
      const errsHtml = (d.errorSnippets || []).length
        ? `<div style="margin-top:12px;"><strong style="font-size:12.5px;">${en ? 'Recent Error Samples' : '近期报错片段'}</strong><pre class="ins-pre" style="margin-top:6px;max-height:180px;">${esc(d.errorSnippets.slice(-5).join('\n---\n'))}</pre></div>`
        : '';
      const filesHtml = (d.editedFiles || []).length
        ? `<div style="margin-top:12px;"><strong style="font-size:12.5px;">${en ? 'Edited Files' : '修改过的文件'} (${d.editedFiles.length})</strong><pre class="ins-pre" style="margin-top:6px;max-height:140px;">${esc(d.editedFiles.join('\n'))}</pre></div>`
        : '';

      showModal({
        title: en ? `Token Blackhole Diagnostics · ${d.shortId}` : `会话健康与黑洞诊断 · ${d.shortId}`,
        html: `
          <div class="ins-grid-3">
            <div class="ins-stat"><div class="ins-stat-k">Tokens / Cost</div><div class="ins-stat-v">${fmtCompact(d.totalTokens)}</div><div class="ins-stat-s">${fmtCost(d.totalCost)} · Cache ${d.cacheHitPct}%</div></div>
            <div class="ins-stat"><div class="ins-stat-k">${en ? 'Risk Score' : '黑洞风险分'}</div><div class="ins-stat-v" style="color:${d.blackholeScore >= 50 ? '#dc2626' : d.blackholeScore >= 25 ? '#d97706' : '#0d9488'};">${d.blackholeScore}/100</div><div class="ins-stat-s">${d.workspaceDir ? esc(d.workspaceDir) : '-'}</div></div>
            <div class="ins-stat"><div class="ins-stat-k">${en ? 'Turns / Tools' : '轮次 / 工具报错'}</div><div class="ins-stat-v">${d.metrics ? `${d.metrics.userTurns} / ${d.metrics.toolCalls}` : '--'}</div><div class="ins-stat-s">${d.metrics ? `${en ? 'Errors' : '报错'}: ${d.metrics.toolErrors} · streak ${d.metrics.maxErrorStreak}` : (en ? 'Transcript unavailable' : '暂无本地记录')}</div></div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">${flagsHtml}</div>
          ${sugHtml}${readsHtml}${errsHtml}${filesHtml}
          <div style="margin-top:14px;display:flex;gap:8px;justify-content:flex-end;">
            <button onclick="window.agyOpenHandoff('${esc(sessionId)}')">${en ? 'Generate Handoff Prompt' : '生成一键交接摘要'}</button>
            <button class="primary" onclick="document.getElementById('insDetailModal').style.display='none';window.reflectSession && window.reflectSession('${esc(sessionId)}')">${en ? 'Run Reflection' : '深度复盘'}</button>
          </div>
        `,
      });
    } catch (err) {
      showModal({ title: 'Error', html: `<p style="color:#dc2626;">${esc(err.message)}</p>` });
    }
  };

  window.agyToggleStar = async (sessionId, nextVal) => {
    try {
      await fetch('/api/insights/session-meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, starred: nextVal }),
      });
      runInsightsSearch();
    } catch {
      // ignore
    }
  };

  window.agyEditSessionTags = async (sessionId, currentTagsStr, currentNote) => {
    const en = isEn();
    showModal({
      title: en ? `Tags & Note · ${sessionId.slice(0, 8)}` : `标签与备注 · ${sessionId.slice(0, 8)}`,
      html: `
        <div class="field-row">
          <label>${en ? 'Tags (comma separated)' : '标签（用逗号分隔）'}</label>
          <input type="text" id="insTagInput" value="${esc(currentTagsStr)}" placeholder="${en ? 'bugfix, arch, review' : 'Bug修复, 架构, 复盘'}" />
        </div>
        <div class="field-row">
          <label>${en ? 'Note' : '备注'}</label>
          <textarea id="insNoteInput" rows="3" placeholder="...">${esc(currentNote)}</textarea>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
          <button class="primary" id="insSaveTagBtn">${en ? 'Save' : '保存'}</button>
        </div>
      `,
    });
    document.getElementById('insSaveTagBtn').onclick = async () => {
      const tags = document.getElementById('insTagInput').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      const note = document.getElementById('insNoteInput').value.trim();
      await fetch('/api/insights/session-meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, tags, note }),
      });
      document.getElementById('insDetailModal').style.display = 'none';
      runInsightsSearch();
    };
  };

  window.agySaveProjectBudget = async (wsKey, label) => {
    const val = prompt(
      isEn()
        ? `Set budget alert threshold (USD) for "${label}" (0 to disable):`
        : `为项目「${label}」设置累计费用提醒线 (USD，0 表示关闭)：`,
      String((window.agyGetSettings?.().projectBudgets || {})[wsKey] ?? '')
    );
    if (val === null) return;
    const num = Number(val);
    const cur = { ...(window.agyGetSettings?.().projectBudgets || {}) };
    if (Number.isFinite(num) && num > 0) cur[wsKey] = num;
    else delete cur[wsKey];
    await window.agyUpdateSettings({ projectBudgets: cur });
    loadInsightsOverview();
  };

  function applyEnhancementsI18n() {
    const en = isEn();
    const setTxt = (id, zh, enStr) => {
      const el = document.getElementById(id);
      if (el) el.textContent = en ? enStr : zh;
    };
    setTxt('insQuotaTitle', '配额消耗速率与历史曲线', 'Quota Burn Rate & History');
    setTxt('insBtnRefreshQuota', '刷新配额', 'Refresh Quota');
    setTxt('insCostSimTitle', 'Prompt Cache 省钱看板 & API 成本对比模拟器', 'Prompt Cache Savings & API Cost Simulator');
    setTxt('insSubLbl', '订阅月费 (USD)', 'Sub. Monthly (USD)');
    setTxt('insBtnExportCard', '导出报告卡片', 'Export Report Card');
    setTxt('insProjTitle', '项目 / 工作区用量汇总', 'Workspace / Project Usage');
    setTxt('insToolTitle', '工具调用热力图与失败率', 'Tool Call Heatmap & Error Rate');
    setTxt('insModelHintTitle', '智能模型切换建议', 'Smart Model Switch Hints');
    setTxt('insGrowthTitle', '复盘成长追踪（近 6 周）', 'Reflection Growth Trend (6W)');
    setTxt('insBlackholeTitle', '「烧 Token 黑洞」会话诊断', 'Token Blackhole Diagnostics');
    setTxt('insSearchTitle', '会话全文搜索、书签与标签', 'Transcript Search, Stars & Tags');
    setTxt('insStarOnlyLbl', '仅星标', 'Starred');
    setTxt('insBtnSearch', '搜索', 'Search');
    setTxt('btnArPickFolder', '选择目录…', 'Browse…');

    const simSel = document.getElementById('insSimDays');
    if (simSel) {
      const opts = [
        ['7', '近 7 天', 'Last 7D'],
        ['30', '近 30 天', 'Last 30D'],
        ['90', '近 90 天', 'Last 90D'],
        ['0', '全部时间', 'All Time'],
      ];
      [...simSel.options].forEach((o, i) => {
        if (opts[i]) o.textContent = en ? opts[i][2] : opts[i][1];
      });
    }

    const qInp = document.getElementById('insSearchInput');
    if (qInp) qInp.placeholder = en ? 'Search prompts, files, errors, tags...' : '搜索提问、文件名、报错、标签...';
    const tagInp = document.getElementById('insTagFilter');
    if (tagInp) tagInp.placeholder = en ? 'Filter by tag' : '按标签筛选';

    // Extra modal settings labels
    setTxt('lblCurrencySet', '显示币种 / 汇率 (USD → CNY)', 'Display Currency / Rate (USD → CNY)');
    const opEl = document.getElementById('inpWidgetOpacity');
    const lblOp = document.getElementById('lblOpacitySet');
    if (lblOp && opEl) {
      lblOp.innerHTML = `${en ? 'Widget Opacity: ' : '悬浮窗透明度：'}<strong id="lblOpacityVal">${opEl.value}%</strong>`;
    }
    setTxt('lblSubSet', '订阅月费 (USD，用于计算回本倍率)', 'Monthly Subscription (USD, for ROI)');
    setTxt('lblProxySet', '代理地址（可选，留空沿用环境变量或直连，填 direct 强制直连）', 'Proxy URL (optional; blank = env/direct, "direct" = force none)');
    setTxt('lblLeftoverSet', '重置前 30 分钟内且剩余 ≥ 40% 时提醒（防止余量作废）', 'Alert when ≤30m before reset and ≥40% quota left');
    const prxEl = document.getElementById('inpProxyUrl');
    if (prxEl) prxEl.placeholder = en ? 'http://proxy.local:port or direct' : 'http://proxy.local:port 或 direct';
  }

  function buildInsightsShell() {
    const sec = document.getElementById('view-insights');
    if (!sec) return;
    if (sec.dataset.built === '1') {
      applyEnhancementsI18n();
      return;
    }
    sec.dataset.built = '1';
    sec.innerHTML = `
      <div class="ins-grid">
        <div class="card ins-span-2">
          <div class="section-head">
            <h2 class="section-title" id="insQuotaTitle">配额消耗速率与历史曲线</h2>
            <div class="ins-input-row">
              <span class="ins-pill muted" id="insQuotaSamples">--</span>
              <button id="insBtnRefreshQuota">刷新配额</button>
            </div>
          </div>
          <div class="ins-grid-3" id="insQuotaCards"></div>
          <div class="ins-chart-wrap" id="insQuotaChartWrap"></div>
        </div>

        <div class="card ins-span-2">
          <div class="section-head">
            <h2 class="section-title" id="insCostSimTitle">Prompt Cache 省钱看板 & API 成本对比模拟器</h2>
            <div class="ins-input-row">
              <select id="insSimDays">
                <option value="7">近 7 天</option>
                <option value="30" selected>近 30 天</option>
                <option value="90">近 90 天</option>
                <option value="0">全部时间</option>
              </select>
              <label style="font-size:12px;color:var(--muted);display:inline-flex;align-items:center;gap:6px;">
                <span id="insSubLbl">订阅月费 (USD)</span>
                <input type="number" id="insSubUsd" min="0" step="1" value="20" style="width:72px;padding:5px 7px;" />
              </label>
              <button id="insBtnExportCard" class="primary">导出报告卡片</button>
            </div>
          </div>
          <div class="ins-grid-3" id="insCacheSaveCards"></div>
          <div id="insSimBars"></div>
        </div>

        <div class="card">
          <div class="section-head">
            <h2 class="section-title" id="insProjTitle">项目 / 工作区用量汇总</h2>
            <span class="subtitle" id="insProjMeta"></span>
          </div>
          <div id="insProjectList" style="display:flex;flex-direction:column;gap:8px;max-height:310px;overflow:auto;"></div>
        </div>

        <div class="card">
          <div class="section-head">
            <h2 class="section-title" id="insToolTitle">工具调用热力图与失败率</h2>
            <span class="subtitle" id="insToolMeta"></span>
          </div>
          <div class="ins-heat-grid" id="insToolGrid"></div>
        </div>

        <div class="card">
          <div class="section-head">
            <h2 class="section-title" id="insModelHintTitle">智能模型切换建议</h2>
            <span class="ins-pill good" id="insModelSavePill">--</span>
          </div>
          <div id="insModelHintBody" style="font-size:12.5px;color:var(--text-secondary);"></div>
        </div>

        <div class="card">
          <div class="section-head">
            <h2 class="section-title" id="insGrowthTitle">复盘成长追踪（近 6 周）</h2>
            <span class="subtitle" id="insGrowthMeta"></span>
          </div>
          <div id="insGrowthBody" style="font-size:12.5px;"></div>
        </div>

        <div class="card ins-span-2">
          <div class="section-head">
            <h2 class="section-title" id="insBlackholeTitle">「烧 Token 黑洞」会话诊断</h2>
            <span class="subtitle" id="insBlackholeMeta"></span>
          </div>
          <div id="insBlackholeList" style="display:flex;flex-direction:column;gap:8px;"></div>
        </div>

        <div class="card ins-span-2">
          <div class="section-head">
            <h2 class="section-title" id="insSearchTitle">会话全文搜索、书签与标签</h2>
            <div class="ins-input-row">
              <input type="text" id="insSearchInput" placeholder="搜索提问、文件名、报错、标签..." style="width:240px;padding:6px 10px;" />
              <input type="text" id="insTagFilter" placeholder="按标签筛选" style="width:120px;padding:6px 10px;" />
              <label style="font-size:12px;color:var(--text-secondary);display:inline-flex;align-items:center;gap:5px;cursor:pointer;">
                <input type="checkbox" id="insStarOnly" style="width:auto;margin:0;" />
                <span id="insStarOnlyLbl">仅星标</span>
              </label>
              <button id="insBtnSearch">搜索</button>
            </div>
          </div>
          <div id="insSearchResults" style="display:flex;flex-direction:column;gap:8px;max-height:420px;overflow:auto;"></div>
        </div>
      </div>
    `;

    document.getElementById('insBtnRefreshQuota').addEventListener('click', () => loadInsightsOverview(true));
    document.getElementById('insSimDays').addEventListener('change', (e) => {
      simDays = Number(e.target.value);
      loadPricingSim();
    });
    document.getElementById('insSubUsd').addEventListener('change', async (e) => {
      const sub = Math.max(0, Number(e.target.value) || 0);
      await window.agyUpdateSettings({ subscriptionMonthlyUsd: sub });
      loadPricingSim();
    });
    document.getElementById('insBtnExportCard').addEventListener('click', openReportCardModal);

    const triggerSearch = () => {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(runInsightsSearch, 220);
    };
    document.getElementById('insSearchInput').addEventListener('input', triggerSearch);
    document.getElementById('insTagFilter').addEventListener('input', triggerSearch);
    document.getElementById('insStarOnly').addEventListener('change', runInsightsSearch);
    document.getElementById('insBtnSearch').addEventListener('click', runInsightsSearch);
    applyEnhancementsI18n();
  }

  function renderQuotaSection(qa) {
    const en = isEn();
    const cardsEl = document.getElementById('insQuotaCards');
    const wrapEl = document.getElementById('insQuotaChartWrap');
    const samplesEl = document.getElementById('insQuotaSamples');
    if (!cardsEl || !wrapEl) return;

    const b5 = qa?.b5h || {};
    const bw = qa?.bWeekly || {};
    if (samplesEl) {
      samplesEl.textContent = en ? `${qa?.totalPoints || 0} samples` : `已记录 ${qa?.totalPoints || 0} 个采样点`;
    }

    const renderCard = (title, b) => {
      const pct = b.remainingPct !== null && b.remainingPct !== undefined ? `${b.remainingPct}%` : '--';
      const srcTag = b.rateSource === 'live'
        ? `<span class="ins-pill good" style="font-size:10px;padding:1px 6px;">${en ? 'Live' : '实测'}</span>`
        : b.rateSource === 'history'
          ? `<span class="ins-pill muted" style="font-size:10px;padding:1px 6px;">${en ? 'History est.' : '历史推算'}</span>`
          : '';
      const rate = b.burnPctPerHour !== null && b.burnPctPerHour !== undefined
        ? `${b.burnPctPerHour}%/h`
        : (en ? 'Collecting...' : '采样积累中...');
      let etaText = en ? 'ETA: --' : '预计见底：--';
      let cls = 'good';
      if (b.etaMinutes !== null && b.etaMinutes !== undefined) {
        etaText = (en ? 'ETA to 0%: ' : '按当前速度见底：') + fmtMin(b.etaMinutes);
        if (b.willExhaustBeforeReset) {
          cls = 'bad';
          etaText += en ? ' (before reset!)' : '（早于重置！）';
        }
      } else if (b.remainingPct !== null && b.burnPctPerHour === 0) {
        etaText = en ? 'Idle / stable' : '当前平稳无明显消耗';
      }
      if (b.status === 'warn' && cls !== 'bad') cls = 'warn';
      if (b.status === 'critical') cls = 'bad';
      const rst = b.minutesToReset !== null && b.minutesToReset !== undefined
        ? (en ? `Reset in ${fmtMin(b.minutesToReset)}` : `距重置 ${fmtMin(b.minutesToReset)}`)
        : '';
      const cap = b.history?.impliedCapacityTokens
        ? (en
          ? `Est. cap: ~${fmtCompact(b.history.impliedCapacityTokens)}${b.history.impliedCapacityUsd ? ` / ${fmtCost(b.history.impliedCapacityUsd)}` : ''}`
          : `折合总额度：~${fmtCompact(b.history.impliedCapacityTokens)}${b.history.impliedCapacityUsd ? ` / ${fmtCost(b.history.impliedCapacityUsd)}` : ''}`)
        : '';
      const winLine = b.history?.windowTokens
        ? (en
          ? `Cycle used: ${fmtCompact(b.history.windowTokens)} (${fmtCost(b.history.windowCostUsd)})`
          : `本周期已用：${fmtCompact(b.history.windowTokens)}（${fmtCost(b.history.windowCostUsd)}）`)
        : '';

      return `
        <div class="ins-stat">
          <div class="ins-stat-k" style="display:flex;justify-content:space-between;align-items:center;">
            <span>${title}</span>${srcTag}
          </div>
          <div class="ins-stat-v">${pct}</div>
          <div class="ins-stat-s ${cls}">${etaText}</div>
          <div class="ins-stat-s">${en ? 'Burn' : '速率'}: ${rate}${rst ? ` · ${rst}` : ''}</div>
          ${cap ? `<div class="ins-stat-s" style="color:var(--muted);">${cap}</div>` : ''}
          ${winLine ? `<div class="ins-stat-s" style="color:var(--muted);">${winLine}</div>` : ''}
        </div>`;
    };

    const warnBox = (() => {
      const anyRisk = b5.willExhaustBeforeReset || bw.willExhaustBeforeReset;
      const pct5 = b5.remainingPct ?? 0;
      const min5 = b5.minutesToReset ?? 999;
      if (anyRisk) {
        return `<div class="ins-stat"><div class="ins-stat-k">${en ? 'Action Advice' : '节奏建议'}</div><div class="ins-stat-v" style="font-size:15px;color:#dc2626;margin-top:4px;">${en ? 'Pace down / compact' : '建议降速或切轻量模型'}</div><div class="ins-stat-s warn">${en ? 'Current burn rate exceeds reset window.' : '当前消耗速度可能早于重置时间耗尽。'}</div></div>`;
      }
      if (pct5 >= 40 && min5 <= 45) {
        return `<div class="ins-stat"><div class="ins-stat-k">${en ? 'Leftover Opportunity' : '余量提醒'}</div><div class="ins-stat-v" style="font-size:15px;color:#d97706;margin-top:4px;">${en ? 'Use remaining quota!' : '重置前还有较多余量'}</div><div class="ins-stat-s">${en ? `${pct5}% resets in ${fmtMin(min5)}.` : `剩余 ${pct5}% 将在 ${fmtMin(min5)} 后重置。`}</div></div>`;
      }
      return `<div class="ins-stat"><div class="ins-stat-k">${en ? 'Quota Health' : '配额状态'}</div><div class="ins-stat-v" style="font-size:15px;color:#0d9488;margin-top:4px;">${en ? 'Healthy Pace' : '节奏健康'}</div><div class="ins-stat-s">${en ? 'Combines live snapshots with historical session logs.' : '结合实时采样与历史对话消耗自动推算。'}</div></div>`;
    })();

    cardsEl.innerHTML =
      renderCard(en ? '5-Hour Quota' : '5 小时额度剩余', b5) +
      renderCard(en ? 'Weekly Quota' : '本周额度剩余', bw) +
      warnBox;

    const history = qa?.history || [];
    if (history.length < 2) {
      wrapEl.innerHTML = `<div style="height:100%;display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:12.5px;">${
        en ? 'Collecting quota snapshots… History curve will appear automatically after a few minutes.' : '正在积累配额历史快照… 保持运行数分钟后自动绘制 5h / 本周剩余曲线。'
      }</div>`;
      return;
    }

    const w = wrapEl.clientWidth || 720;
    const h = 172;
    const pad = { top: 18, right: 16, bottom: 26, left: 38 };
    const cw = w - pad.left - pad.right;
    const ch = h - pad.top - pad.bottom;
    const minTs = history[0].ts;
    const maxTs = history[history.length - 1].ts;
    const span = Math.max(1, maxTs - minTs);
    const sx = (ts) => pad.left + ((ts - minTs) / span) * cw;
    const sy = (pct) => pad.top + ch - (Math.max(0, Math.min(100, pct)) / 100) * ch;

    const makePath = (key) => {
      const pts = history.filter((p) => p[key] !== null && p[key] !== undefined);
      if (pts.length < 2) return '';
      return pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${sx(p.ts).toFixed(1)} ${sy(p[key]).toFixed(1)}`).join(' ');
    };
    const p5 = makePath('pct5h');
    const pw = makePath('pctWeekly');

    const gridLines = [0, 25, 50, 75, 100].map((v) => {
      const y = sy(v).toFixed(1);
      return `<line x1="${pad.left}" y1="${y}" x2="${w - pad.right}" y2="${y}" stroke="#e5e9f0" stroke-dasharray="3 3" /><text x="${pad.left - 6}" y="${Number(y) + 4}" text-anchor="end" font-size="10" fill="#6b7280">${v}%</text>`;
    }).join('');

    const fmtTick = (ts) => new Date(ts).toLocaleString(en ? 'en-US' : 'zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    wrapEl.innerHTML = `
      <svg viewBox="0 0 ${w} ${h}">
        ${gridLines}
        ${pw ? `<path d="${pw}" fill="none" stroke="#6d28d9" stroke-width="2" stroke-linejoin="round" />` : ''}
        ${p5 ? `<path d="${p5}" fill="none" stroke="#0d9488" stroke-width="2.4" stroke-linejoin="round" />` : ''}
        <text x="${pad.left}" y="${h - 6}" font-size="10" fill="#6b7280">${fmtTick(minTs)}</text>
        <text x="${w - pad.right}" y="${h - 6}" text-anchor="end" font-size="10" fill="#6b7280">${fmtTick(maxTs)}</text>
        <rect x="${w - 150}" y="4" width="10" height="3" fill="#0d9488" rx="1.5"/><text x="${w - 135}" y="9" font-size="10" fill="#334155">5h</text>
        <rect x="${w - 98}" y="4" width="10" height="3" fill="#6d28d9" rx="1.5"/><text x="${w - 83}" y="9" font-size="10" fill="#334155">${en ? 'Weekly' : '本周'}</text>
      </svg>`;
  }

  function renderCacheAndSim(sim) {
    const en = isEn();
    const cardsEl = document.getElementById('insCacheSaveCards');
    const barsEl = document.getElementById('insSimBars');
    if (!cardsEl || !barsEl || !sim) return;

    const t = sim.totals || {};
    const noCache = Number(t.actualCostUsd || 0) + Number(t.cacheSavedUsd || 0);
    const savePct = noCache > 0 ? ((t.cacheSavedUsd / noCache) * 100).toFixed(1) : '0.0';
    const roiText = t.actualRoiMultiple !== null && t.actualRoiMultiple !== undefined
      ? `${t.actualRoiMultiple}x`
      : '--';

    cardsEl.innerHTML = `
      <div class="ins-stat">
        <div class="ins-stat-k">${en ? 'Saved by Prompt Cache' : 'Prompt Cache 实际省下'}</div>
        <div class="ins-stat-v" style="color:#0d9488;">${fmtCost(t.cacheSavedUsd)}</div>
        <div class="ins-stat-s good">${en ? `${savePct}% off uncached (${fmtCost(noCache)})` : `相比无缓存 ${fmtCost(noCache)} 省了 ${savePct}%`}</div>
      </div>
      <div class="ins-stat">
        <div class="ins-stat-k">${en ? `Actual Est. Value (${sim.days || 'All'}D)` : '窗口内折合 API 价值'}</div>
        <div class="ins-stat-v">${fmtCost(t.actualCostUsd)}</div>
        <div class="ins-stat-s">${fmtCompact(t.totalTokens)} tokens · ${sim.activeDays} ${en ? 'days' : '活跃天'}</div>
      </div>
      <div class="ins-stat">
        <div class="ins-stat-k">${en ? 'Subscription ROI Multiple' : '订阅回本倍率'}</div>
        <div class="ins-stat-v" style="color:${(t.actualRoiMultiple || 0) >= 1 ? '#1a73e8' : '#64748b'};">${roiText}</div>
        <div class="ins-stat-s">${en ? `Based on $${sim.subscriptionUsd}/mo` : `按月费 $${sim.subscriptionUsd} USD 计算`}</div>
      </div>
    `;

    const comps = sim.comparisons || [];
    const maxCost = Math.max(t.actualCostUsd || 0, ...comps.map((c) => c.simulatedCostUsd || 0), 1);
    const barColors = ['green', '', 'purple', 'amber', 'red', ''];
    barsEl.innerHTML = `
      <div class="ins-bar-row" style="font-weight:600;background:var(--panel-subtle);border-radius:8px;padding:7px 8px;margin-bottom:4px;">
        <div>${en ? 'Actual Mix' : '当前实际组合'}</div>
        <div class="ins-bar-track"><div class="ins-bar-fill green" style="width:${((t.actualCostUsd || 0) / maxCost * 100).toFixed(1)}%;"></div></div>
        <div style="text-align:right;">${fmtCost(t.actualCostUsd)} ${roiText !== '--' ? `<span class="ins-pill good">${roiText}</span>` : ''}</div>
      </div>
      ${comps.map((c, idx) => `
        <div class="ins-bar-row" title="In $${c.inputPer1M}/M · Out $${c.outputPer1M}/M · Cache $${c.cacheReadPer1M}/M (${c.source})">
          <div>
            <div style="font-weight:600;color:var(--text);">${esc(c.label)}</div>
            <div style="font-size:10.5px;color:var(--muted);">${esc(c.modelKey)}</div>
          </div>
          <div class="ins-bar-track"><div class="ins-bar-fill ${barColors[idx % barColors.length]}" style="width:${Math.max(1.5, (c.simulatedCostUsd / maxCost * 100)).toFixed(1)}%;"></div></div>
          <div style="text-align:right;font-weight:600;">${fmtCost(c.simulatedCostUsd)} ${c.roiMultiple ? `<span class="ins-pill muted">${c.roiMultiple}x</span>` : ''}</div>
        </div>
      `).join('')}
    `;
  }

  function renderOverviewCards(ov) {
    if (!ov) return;
    const en = isEn();

    const projMeta = document.getElementById('insProjMeta');
    const projList = document.getElementById('insProjectList');
    if (projMeta) projMeta.textContent = en ? `${ov.projects.length} workspaces` : `共 ${ov.projects.length} 个工作区`;
    if (projList) {
      projList.innerHTML = (ov.projects || []).length
        ? ov.projects.map((p) => {
            const pct = p.budgetUsd > 0 ? Math.min(100, (p.totalCost / p.budgetUsd) * 100) : 0;
            const wsKey = p.workspaceDir || p.label;
            const displayLabel = p.workspaceDir ? p.label : (en ? 'Unassigned' : '未识别工作区');
            return `<div class="ins-stat" style="padding:9px 11px;${p.overBudget ? 'border-color:#dc2626;background:#fef2f2;' : ''}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <strong style="font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(p.workspaceDir || displayLabel)}">${esc(displayLabel)}</strong>
                <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                  <span style="font-size:12.5px;font-weight:700;">${fmtCost(p.totalCost)}</span>
                  ${p.workspaceDir ? `<button style="padding:2px 6px;font-size:11px;" onclick="window.agySaveProjectBudget('${esc(wsKey).replace(/\\/g, '\\\\')}','${esc(displayLabel)}')">${en ? 'Budget' : '预算'}</button>` : ''}
                </div>
              </div>
              <div style="font-size:11px;color:var(--muted);margin-top:3px;">
                ${p.sessions} ${en ? 'sessions' : '次会话'} · ${fmtCompact(p.totalTokens)} tokens · ${en ? 'Cache saved' : '省'} ${fmtCost(p.cacheSavedUsd)}
                ${p.budgetUsd > 0 ? ` · <span style="color:${p.overBudget ? '#dc2626' : '#0d9488'};font-weight:600;">${en ? 'Budget' : '预算'} ${fmtCost(p.budgetUsd)} (${pct.toFixed(0)}%)</span>` : ''}
              </div>
              ${p.budgetUsd > 0 ? `<div class="ins-bar-track" style="height:6px;margin-top:6px;"><div class="ins-bar-fill ${p.overBudget ? 'red' : 'green'}" style="width:${pct.toFixed(1)}%;"></div></div>` : ''}
            </div>`;
          }).join('')
        : `<div style="font-size:12px;color:var(--muted);">${en ? 'No readable workspace paths detected yet.' : '暂未识别到可读取的工作区路径。'}</div>`;
    }

    const toolMeta = document.getElementById('insToolMeta');
    const toolGrid = document.getElementById('insToolGrid');
    if (toolMeta) toolMeta.textContent = en ? `From ${ov.readableTranscripts}/${ov.scannedSessions} readable transcripts` : `统计自 ${ov.readableTranscripts}/${ov.scannedSessions} 份可读记录`;
    if (toolGrid) {
      const tools = ov.toolHeatmap || [];
      const maxCnt = Math.max(1, ...tools.map((t) => t.count));
      toolGrid.innerHTML = tools.length
        ? tools.map((t) => {
            const ratio = t.count / maxCnt;
            const errCls = t.errorRate >= 20 ? '#dc2626' : t.errorRate >= 10 ? '#d97706' : '#0d9488';
            return `<div class="ins-heat-cell" style="border-left:3px solid ${ratio > 0.65 ? '#1a73e8' : ratio > 0.3 ? '#0d9488' : '#94a3b8'};">
              <div class="ins-heat-name" title="${esc(t.name)}">${esc(t.name)}</div>
              <div class="ins-heat-meta">
                <span>${t.count} ${en ? 'calls' : '次'}</span>
                <span style="color:${errCls};font-weight:600;">${t.errors > 0 ? `${t.errors} err (${t.errorRate}%)` : '0 err'}</span>
              </div>
              <div class="ins-bar-track" style="height:5px;margin-top:5px;"><div class="ins-bar-fill" style="width:${Math.max(4, ratio * 100).toFixed(1)}%;"></div></div>
            </div>`;
          }).join('')
        : `<div style="font-size:12px;color:var(--muted);">${en ? 'No tool call data available.' : '暂无工具调用记录。'}</div>`;
    }

    const ms = ov.modelSwitchSuggestions || {};
    const msPill = document.getElementById('insModelSavePill');
    const msBody = document.getElementById('insModelHintBody');
    if (msPill) msPill.textContent = en ? `Est. save ${fmtCost(ms.estSavingsUsd || 0)}` : `预计可省 ${fmtCost(ms.estSavingsUsd || 0)}`;
    if (msBody) {
      msBody.innerHTML = (ms.candidateCount || 0) > 0
        ? `<p style="margin:0 0 8px;">${
            en
              ? `Found <b>${ms.candidateCount}</b> routine-like heavy-model sessions (${fmtCost(ms.totalHeavyCostUsd)}). Shifting similar tasks to Flash/Lite could save ~60%.`
              : `识别到 <b>${ms.candidateCount}</b> 次使用旗舰模型的轻量/常规会话（共 ${fmtCost(ms.totalHeavyCostUsd)}），若改用 Flash / Lite 轻量模型预计可省约 60%。`
          }</p>
          <div style="display:flex;flex-direction:column;gap:5px;">${
            (ms.topCandidates || []).map((c) => `
              <div style="display:flex;justify-content:space-between;align-items:center;padding:5px 8px;border-radius:8px;background:var(--panel-subtle);border:1px solid var(--border);font-size:12px;">
                <span><code>${esc(c.shortId)}</code> · ${esc((c.models || []).slice(0, 2).join(', '))}</span>
                <span style="color:#0d9488;font-weight:600;">${en ? 'save' : '可省'} ${fmtCost(c.estSavingsUsd)}</span>
              </div>`).join('')
          }</div>`
        : `<div style="color:var(--muted);">${en ? 'Great model selection! No obvious overkill heavy sessions found.' : '模型搭配很合理，暂未发现明显的「大炮打蚊子」会话。'}</div>`;
    }

    const gt = ov.growthTrend || [];
    const gBody = document.getElementById('insGrowthBody');
    const gMeta = document.getElementById('insGrowthMeta');
    if (gMeta) gMeta.textContent = en ? `${(ov.reflectionHighlights || []).length} reflections indexed` : `已提取 ${(ov.reflectionHighlights || []).length} 份复盘要点`;
    if (gBody) {
      const tableHtml = gt.length
        ? `<table style="width:100%;font-size:12px;border-collapse:collapse;margin-bottom:10px;">
            <thead><tr style="color:var(--muted);text-align:left;border-bottom:1px solid var(--border);">
              <th style="padding:4px 0;">${en ? 'Week' : '周'}</th>
              <th>${en ? 'Sess' : '会话'}</th>
              <th>${en ? 'Avg Tok' : '均值'}</th>
              <th>Cache</th>
              <th>${en ? 'Err%' : '报错率'}</th>
            </tr></thead>
            <tbody>${gt.map((w) => `<tr style="border-bottom:1px dashed var(--border);">
              <td style="padding:5px 0;">${esc(w.week.slice(5))}</td>
              <td>${w.sessions}</td>
              <td>${fmtCompact(w.avgTokensPerSession)}</td>
              <td style="color:var(--green);font-weight:600;">${w.cacheHitPct}%</td>
              <td style="color:${w.toolErrorRate >= 15 ? '#dc2626' : '#475569'};">${w.toolErrorRate}%</td>
            </tr>`).join('')}</tbody>
          </table>`
        : `<div style="color:var(--muted);margin-bottom:8px;">${en ? 'Not enough weekly data yet.' : '暂无足够周度对比数据。'}</div>`;
      const hl = (ov.reflectionHighlights || [])[0];
      const hlHtml = hl
        ? `<div style="background:var(--panel-subtle);border:1px solid var(--border);border-radius:10px;padding:8px 10px;">
            <div style="font-size:11.5px;font-weight:600;margin-bottom:4px;">${en ? 'Latest Reflection Action Items' : '最新复盘行动项'}</div>
            <ul style="margin:0 0 0 16px;padding:0;font-size:11.5px;color:var(--text-secondary);">${hl.items.map((it) => `<li>${esc(it)}</li>`).join('')}</ul>
          </div>`
        : '';
      gBody.innerHTML = tableHtml + hlHtml;
    }

    const bhList = document.getElementById('insBlackholeList');
    const bhMeta = document.getElementById('insBlackholeMeta');
    const bhs = ov.blackholeSessions || [];
    if (bhMeta) bhMeta.textContent = en ? `${bhs.length} flagged sessions` : `发现 ${bhs.length} 个高消耗/异常会话`;
    if (bhList) {
      bhList.innerHTML = bhs.length
        ? bhs.map((b) => `
          <div class="ins-search-item">
            <div class="ins-search-head">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <span class="ins-pill ${b.blackholeScore >= 50 ? 'bad' : 'warn'}">${en ? 'Risk' : '风险'} ${b.blackholeScore}</span>
                <strong style="font-size:13px;">${esc(b.title.slice(0, 60))}</strong>
                <span style="font-size:11.5px;color:var(--muted);">[${esc(b.shortId)}] · ${fmtCompact(b.totalTokens)} · ${fmtCost(b.totalCost)} · Cache ${b.cacheHitPct}%</span>
              </div>
              <div style="display:flex;gap:6px;">
                <button style="padding:3px 8px;font-size:11.5px;" onclick="window.agyOpenDiagnostics('${esc(b.sessionId)}')">${en ? 'Diagnose' : '诊断详情'}</button>
                <button style="padding:3px 8px;font-size:11.5px;" onclick="window.agyOpenHandoff('${esc(b.sessionId)}')">${en ? 'Handoff' : '交接摘要'}</button>
              </div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">${b.flags.map((f) => `<span class="ins-pill muted">${esc(pickFlagLabel(f, en))}</span>`).join('')}</div>
          </div>`).join('')
        : `<div style="font-size:12.5px;color:var(--muted);">${en ? 'No token blackhole sessions detected!' : '暂未检测到明显的烧 Token 黑洞会话，保持得不错！'}</div>`;
    }

    window.agyCompactCandidates = ov.compactCandidates || {};
    if (typeof window.agyRenderTablesIfVisible === 'function') {
      window.agyRenderTablesIfVisible();
    }
  }

  function rerenderInsightsFromCache() {
    applyEnhancementsI18n();
    if (lastOverview) {
      renderQuotaSection(lastOverview.quotaAnalytics);
      renderOverviewCards(lastOverview);
    }
    if (lastSim) {
      renderCacheAndSim(lastSim);
    }
  }

  async function loadInsightsOverview(forceQuota = false) {
    buildInsightsShell();
    try {
      if (forceQuota) {
        await fetch('/api/quota-analytics?force=1');
      }
      const res = await fetch('/api/insights/overview');
      const ov = await res.json();
      lastOverview = ov;
      renderQuotaSection(ov.quotaAnalytics);
      renderOverviewCards(ov);
    } catch (err) {
      console.error('[insights] overview failed:', err);
    }
  }

  async function loadPricingSim() {
    buildInsightsShell();
    const s = window.agyGetSettings ? window.agyGetSettings() : {};
    const subInput = document.getElementById('insSubUsd');
    if (subInput && document.activeElement !== subInput) {
      subInput.value = s.subscriptionMonthlyUsd ?? 20;
    }
    const subUsd = Number(subInput?.value ?? s.subscriptionMonthlyUsd ?? 20);
    try {
      const res = await fetch(`/api/insights/pricing-sim?days=${simDays}&subUsd=${subUsd}`);
      lastSim = await res.json();
      renderCacheAndSim(lastSim);
    } catch (err) {
      console.error('[insights] pricing-sim failed:', err);
    }
  }

  async function runInsightsSearch() {
    const resEl = document.getElementById('insSearchResults');
    if (!resEl) return;
    const q = document.getElementById('insSearchInput')?.value.trim() || '';
    const tag = document.getElementById('insTagFilter')?.value.trim() || '';
    const starred = document.getElementById('insStarOnly')?.checked ? '1' : '0';
    const en = isEn();
    try {
      const res = await fetch(`/api/insights/search?q=${encodeURIComponent(q)}&tag=${encodeURIComponent(tag)}&starred=${starred}&limit=30`);
      const data = await res.json();
      const items = data.items || [];
      if (!items.length) {
        resEl.innerHTML = `<div style="font-size:12.5px;color:var(--muted);padding:10px 0;">${en ? 'No matching sessions found.' : '未找到匹配的会话记录。'}</div>`;
        return;
      }
      resEl.innerHTML = items.map((it) => {
        const dt = it.lastActivity ? it.lastActivity.slice(0, 16).replace('T', ' ') : '-';
        const tagsStr = (it.tags || []).join(', ');
        return `
          <div class="ins-search-item">
            <div class="ins-search-head">
              <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0;">
                <button class="ins-star-btn ${it.starred ? 'active' : ''}" onclick="window.agyToggleStar('${esc(it.sessionId)}', ${!it.starred})" title="Star">${it.starred ? '★' : '☆'}</button>
                <strong style="font-size:13px;">${esc(it.title.slice(0, 64))}</strong>
                <span style="font-size:11.5px;color:var(--muted);">[${esc(it.shortId)}] · ${esc(dt)} · ${fmtCompact(it.totalTokens)} · ${fmtCost(it.totalCost)}</span>
              </div>
              <div style="display:flex;gap:5px;flex-shrink:0;">
                <button style="padding:3px 7px;font-size:11.5px;" onclick="window.agyEditSessionTags('${esc(it.sessionId)}','${esc(tagsStr)}','${esc(it.note || '')}')">${en ? 'Tag' : '标签'}</button>
                <button style="padding:3px 7px;font-size:11.5px;" onclick="window.agyOpenDiagnostics('${esc(it.sessionId)}')">${en ? 'Diagnose' : '诊断'}</button>
                <button style="padding:3px 7px;font-size:11.5px;" onclick="window.agyOpenHandoff('${esc(it.sessionId)}')">${en ? 'Handoff' : '交接'}</button>
              </div>
            </div>
            ${it.matchedSnippet ? `<div style="font-size:12px;color:#334155;">${esc(it.matchedSnippet)}</div>` : ''}
            <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;">
              ${(it.tags || []).map((t) => `<span class="ins-tag">#${esc(t)}</span>`).join('')}
              ${it.workspaceDir ? `<span class="ins-pill muted">📁 ${esc(it.workspaceDir.split(/[\\/]/).pop())}</span>` : ''}
              ${it.note ? `<span style="font-size:11.5px;color:var(--muted);">📝 ${esc(it.note)}</span>` : ''}
            </div>
          </div>`;
      }).join('');
    } catch (err) {
      resEl.innerHTML = `<div style="color:#dc2626;font-size:12.5px;">${esc(err.message)}</div>`;
    }
  }

  function buildReportCardMarkdown(days) {
    const en = isEn();
    const sim = lastSim || {};
    const t = sim.totals || {};
    const projs = (lastOverview?.projects || []).slice(0, 3);
    const title = days === 30 ? (en ? 'Monthly' : '月度') : (en ? 'Weekly' : '周度');
    return [
      `# Antigravity ${title} Usage Report`,
      `> Generated: ${new Date().toLocaleString(en ? 'en-US' : 'zh-CN', { hour12: false })}`,
      '',
      `- **Total Tokens**: ${fmtCompact(t.totalTokens)}`,
      `- **API Value**: ${fmtCost(t.actualCostUsd)}`,
      `- **Cache Saved**: ${fmtCost(t.cacheSavedUsd)}`,
      `- **Subscription ROI**: ${t.actualRoiMultiple ? `${t.actualRoiMultiple}x` : '--'}`,
      `- **Active Days**: ${sim.activeDays || 0}`,
      '',
      `## Top Projects`,
      ...(projs.length ? projs.map((p, i) => `${i + 1}. **${p.workspaceDir ? p.label : (en ? 'Unassigned' : '未识别工作区')}** — ${fmtCompact(p.totalTokens)} tokens (${fmtCost(p.totalCost)})`) : ['- (None)']),
    ].join('\n');
  }

  function downloadReportCardPng(days) {
    const en = isEn();
    const sim = lastSim || {};
    const t = sim.totals || {};
    const projs = (lastOverview?.projects || []).slice(0, 3);

    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 540;
    const ctx = canvas.getContext('2d');

    const grad = ctx.createLinearGradient(0, 0, 960, 540);
    grad.addColorStop(0, '#f8fafc');
    grad.addColorStop(1, '#e8f0fe');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 960, 540);

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.roundRect(36, 36, 888, 468, 22);
    ctx.fill();
    ctx.strokeStyle = '#dbe4f0';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = '#111827';
    ctx.font = 'bold 30px "Google Sans", "Noto Sans SC", "Segoe UI", sans-serif';
    ctx.fillText(`Antigravity ${days === 30 ? (en ? 'Monthly Report' : '月度报告') : (en ? 'Weekly Report' : '周度报告')}`, 72, 98);
    ctx.fillStyle = '#6b7280';
    ctx.font = '16px "Google Sans", "Noto Sans SC", "Segoe UI", sans-serif';
    ctx.fillText(new Date().toLocaleDateString(en ? 'en-US' : 'zh-CN'), 72, 128);

    const kpis = [
      { k: 'Total Tokens', v: fmtCompact(t.totalTokens), c: '#111827' },
      { k: en ? 'API Value' : '折合 API 价值', v: fmtCost(t.actualCostUsd), c: '#1a73e8' },
      { k: en ? 'Cache Saved' : '缓存省钱', v: fmtCost(t.cacheSavedUsd), c: '#0d9488' },
      { k: en ? 'Sub ROI' : '订阅回本倍率', v: t.actualRoiMultiple ? `${t.actualRoiMultiple}x` : '--', c: '#6d28d9' },
    ];
    kpis.forEach((item, i) => {
      const x = 72 + i * 208;
      ctx.fillStyle = '#f8fafc';
      ctx.beginPath();
      ctx.roundRect(x, 162, 192, 114, 14);
      ctx.fill();
      ctx.strokeStyle = '#e5e9f0';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = '#6b7280';
      ctx.font = '14px "Google Sans", "Noto Sans SC", "Segoe UI", sans-serif';
      ctx.fillText(item.k, x + 18, 196);
      ctx.fillStyle = item.c;
      ctx.font = 'bold 30px "Google Sans", "Noto Sans SC", "Segoe UI", sans-serif';
      ctx.fillText(item.v, x + 18, 244);
    });

    ctx.fillStyle = '#111827';
    ctx.font = 'bold 18px "Google Sans", "Noto Sans SC", "Segoe UI", sans-serif';
    ctx.fillText(en ? 'Top Projects' : '消耗 Top 3 项目', 72, 326);
    projs.forEach((p, i) => {
      const y = 362 + i * 38;
      ctx.fillStyle = '#334155';
      ctx.font = '16px "Google Sans", "Noto Sans SC", "Segoe UI", sans-serif';
      const label = p.workspaceDir ? p.label : (en ? 'Unassigned' : '未识别工作区');
      ctx.fillText(`${i + 1}. ${label}`, 72, y);
      ctx.fillStyle = '#0d9488';
      ctx.font = 'bold 16px "Google Sans", "Noto Sans SC", "Segoe UI", sans-serif';
      ctx.fillText(`${fmtCompact(p.totalTokens)} tokens  ·  ${fmtCost(p.totalCost)}`, 520, y);
    });

    ctx.fillStyle = '#94a3b8';
    ctx.font = '13px "Google Sans", "Noto Sans SC", "Segoe UI", sans-serif';
    ctx.fillText('Generated locally by Antigravity Token Monitor', 72, 478);

    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = `antigravity-report-${days}d-${new Date().toISOString().slice(0, 10)}.png`;
    a.click();
  }

  function openReportCardModal() {
    const days = simDays === 7 ? 7 : 30;
    const md = buildReportCardMarkdown(days);
    showModal({
      title: isEn() ? `Export Report Card (${days}D)` : `导出${days === 30 ? '月度' : '周度'}报告卡片`,
      html: `
        <pre class="ins-pre" style="margin-bottom:12px;">${esc(md)}</pre>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button id="insBtnDlMd">${isEn() ? 'Download Markdown' : '下载 Markdown'}</button>
          <button class="primary" id="insBtnDlPng">${isEn() ? 'Download PNG Card' : '下载 PNG 卡片'}</button>
        </div>
      `,
      copyText: md,
    });
    document.getElementById('insBtnDlMd').onclick = () => {
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `antigravity-report-${days}d.md`;
      a.click();
    };
    document.getElementById('insBtnDlPng').onclick = () => downloadReportCardPng(days);
  }

  function injectFolderPicker() {
    const inp = document.getElementById('arWorkspaceInput');
    if (!inp || inp.parentElement?.classList.contains('ins-folder-row')) return;
    if (!window.desktopApi?.pickFolder) return;
    const wrap = document.createElement('div');
    wrap.className = 'ins-folder-row';
    inp.parentNode.insertBefore(wrap, inp);
    wrap.appendChild(inp);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'btnArPickFolder';
    btn.textContent = isEn() ? 'Browse…' : '选择目录…';
    btn.style.flexShrink = '0';
    btn.addEventListener('click', async () => {
      const picked = await window.desktopApi.pickFolder(inp.value.trim());
      if (picked) inp.value = picked;
    });
    wrap.appendChild(btn);
  }

  function injectSettingsControls() {
    const customFields = document.getElementById('customPricingFields');
    if (!customFields || document.getElementById('insExtraSettings')) return;
    const block = document.createElement('div');
    block.id = 'insExtraSettings';
    block.innerHTML = `
      <hr class="ins-sep" />
      <div class="field-row">
        <label id="lblCurrencySet">Display Currency / Rate (USD → CNY)</label>
        <div class="ins-input-row">
          <select id="inpCurrency" style="width:120px;">
            <option value="USD">USD ($)</option>
            <option value="CNY">CNY (¥)</option>
          </select>
          <input type="number" step="0.05" min="1" id="inpExchangeRate" placeholder="7.20" style="width:100px;" />
        </div>
      </div>
      <div class="field-row">
        <label id="lblOpacitySet">Widget Opacity: <strong id="lblOpacityVal">96%</strong></label>
        <div class="ins-slider-row">
          <input type="range" id="inpWidgetOpacity" min="35" max="100" step="1" value="96" />
        </div>
      </div>
      <div class="field-row">
        <label id="lblSubSet">Monthly Subscription (USD, for ROI)</label>
        <input type="number" step="1" min="0" id="inpSubMonthly" placeholder="20" />
      </div>
      <div class="field-row">
        <label id="lblProxySet">Proxy URL (optional)</label>
        <input type="text" id="inpProxyUrl" placeholder="http://proxy.local:port or direct" />
      </div>
      <div class="field-row">
        <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;">
          <input type="checkbox" id="chkLeftoverAlert" style="width:auto;margin:0;" />
          <span id="lblLeftoverSet">Alert when ≤30m before reset and ≥40% quota left</span>
        </label>
      </div>
    `;
    customFields.parentNode.insertBefore(block, customFields);

    const slider = document.getElementById('inpWidgetOpacity');
    slider.addEventListener('input', () => {
      const valLbl = document.getElementById('lblOpacityVal');
      if (valLbl) valLbl.textContent = `${slider.value}%`;
      if (window.desktopApi?.updateSettings) {
        window.desktopApi.updateSettings({ widgetOpacity: Number(slider.value) / 100 });
      }
    });
    applyEnhancementsI18n();
  }

  window.agySyncExtraSettingsToModal = (s = {}) => {
    injectSettingsControls();
    const cur = (s.currency || localStorage.getItem('agy_currency') || 'USD').toUpperCase();
    const rate = s.exchangeRate || localStorage.getItem('agy_exchange_rate') || 7.2;
    const opacityPct = Math.round((Number(s.widgetOpacity ?? 0.96)) * 100);
    const curEl = document.getElementById('inpCurrency');
    const rateEl = document.getElementById('inpExchangeRate');
    const opEl = document.getElementById('inpWidgetOpacity');
    const subEl = document.getElementById('inpSubMonthly');
    const prxEl = document.getElementById('inpProxyUrl');
    const loEl = document.getElementById('chkLeftoverAlert');
    if (curEl) curEl.value = cur === 'CNY' ? 'CNY' : 'USD';
    if (rateEl) rateEl.value = rate;
    if (opEl) opEl.value = opacityPct;
    if (subEl) subEl.value = s.subscriptionMonthlyUsd ?? 20;
    if (prxEl) prxEl.value = s.proxyUrl || '';
    if (loEl) loEl.checked = s.leftoverAlertEnabled !== false;
    applyEnhancementsI18n();
  };

  window.agyReadExtraSettingsFromModal = () => {
    const currency = document.getElementById('inpCurrency')?.value || 'USD';
    const exchangeRate = Number(document.getElementById('inpExchangeRate')?.value) || 7.2;
    const widgetOpacity = Math.max(0.35, Math.min(1, (Number(document.getElementById('inpWidgetOpacity')?.value) || 96) / 100));
    const subscriptionMonthlyUsd = Math.max(0, Number(document.getElementById('inpSubMonthly')?.value) || 0);
    const proxyUrl = (document.getElementById('inpProxyUrl')?.value || '').trim();
    const leftoverAlertEnabled = Boolean(document.getElementById('chkLeftoverAlert')?.checked);
    localStorage.setItem('agy_currency', currency);
    localStorage.setItem('agy_exchange_rate', String(exchangeRate));
    return { currency, exchangeRate, widgetOpacity, subscriptionMonthlyUsd, proxyUrl, leftoverAlertEnabled };
  };

  window.agyEnhancements = {
    onLangChange: () => {
      rerenderInsightsFromCache();
      if (document.getElementById('view-insights')?.classList.contains('active')) {
        runInsightsSearch();
      }
    },
    onCurrencyChange: () => {
      rerenderInsightsFromCache();
      if (document.getElementById('view-insights')?.classList.contains('active')) {
        runInsightsSearch();
      }
    },
    onViewSwitch: (view) => {
      if (view === 'insights') {
        loadInsightsOverview(false);
        loadPricingSim();
        runInsightsSearch();
      } else if (view === 'resume') {
        injectFolderPicker();
        applyEnhancementsI18n();
      }
    },
    onDataUpdated: () => {
      injectFolderPicker();
      if (document.getElementById('view-insights')?.classList.contains('active')) {
        const qa = window.agyGetCurrentData?.()?.quotaAnalytics;
        if (qa) {
          if (lastOverview) lastOverview.quotaAnalytics = qa;
          renderQuotaSection(qa);
        }
      }
      if (!lastOverview) {
        fetch('/api/insights/overview')
          .then((r) => r.json())
          .then((ov) => {
            lastOverview = ov;
            window.agyCompactCandidates = ov.compactCandidates || {};
            window.agyRenderTablesIfVisible?.();
          })
          .catch(() => {});
      }
    },
    init: () => {
      injectFolderPicker();
      injectSettingsControls();
      if (window.desktopApi?.onSettingsUpdated) {
        window.desktopApi.onSettingsUpdated((s) => {
          if (typeof window.agyOnExternalSettings === 'function') {
            window.agyOnExternalSettings(s);
          }
          rerenderInsightsFromCache();
        });
      }
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => window.agyEnhancements.init());
  } else {
    window.agyEnhancements.init();
  }
})();
