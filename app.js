(() => {
  'use strict';

  const REPO_OWNER = 'mtarvecha660-lgtm';
  const REPO_NAME = 'kirana-rates';
  const REPO_BRANCH = 'main';
  const RAW_BASE = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}/${REPO_BRANCH}`;
  const API_BASE = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}`;
  const WORKFLOW_FILE = 'daily-prices.yml';

  const LS_DRAFT_KEY = 'kirana_rates_editor_draft_v1';
  const LS_TOKEN_KEY = 'kirana_rates_gh_pat_v1';
  const LS_DISMISSED_STARTER = 'kirana_rates_dismissed_starter_v1';

  const SITES = [
    { key: 'jiomart', label: 'JioMart', domain: 'jiomart.com' },
    { key: 'bigbasket', label: 'BigBasket', domain: 'bigbasket.com' },
    { key: 'blinkit', label: 'Blinkit', domain: 'blinkit.com' },
    { key: 'indiamart', label: 'IndiaMART', domain: 'indiamart.com' },
  ];

  const state = {
    mode: 'viewer', // 'viewer' | 'editor'
    section: 'all', // 'all' | 'jiomart' | 'bigbasket' | 'blinkit' | 'indiamart'
    search: '',
    productFilter: 'all',
    sort: 'default',
    expandedSubs: new Set(),
    liveCatalog: null,
    catalog: null,
    marketPrices: null,
    dataSource: 'loading', // 'github' | 'local' | 'draft'
    hasUnsavedDraft: false,
    token: localStorage.getItem(LS_TOKEN_KEY) || '',
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function slugify(str) {
    const base = String(str || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    return base || `item-${Date.now().toString(36)}`;
  }

  function fmtMoney(n) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
    const num = Number(n);
    const hasDec = Math.abs(num - Math.round(num)) > 0.004;
    return '₹' + num.toLocaleString('en-IN', {
      minimumFractionDigits: hasDec ? 2 : 0,
      maximumFractionDigits: 2,
    });
  }

  function fmtDateIST(iso) {
    if (!iso) return 'Not fetched yet';
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return iso;
      return d.toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: 'numeric',
        month: 'short',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      }) + ' IST';
    } catch {
      return iso;
    }
  }

  let toastTimer = null;
  function showToast(msg, duration = 3000) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
  }

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  // Compute effective site pricing for a sub-product (combines live market_prices.json + Editor manual overrides)
  function getEffectiveMarket(sub) {
    const liveItem = state.marketPrices?.items?.[sub.id] || null;
    const manualMap = sub.manual_market_prices || {};
    const urlsMap = sub.urls || {};
    const sites = {};
    const validPrices = [];

    for (const s of SITES) {
      const liveSite = liveItem?.sites?.[s.key] || null;
      const manVal = manualMap[s.key];
      const hasManual = manVal !== undefined && manVal !== null && manVal !== '' && !Number.isNaN(Number(manVal)) && Number(manVal) > 0;

      if (hasManual) {
        const p = Math.round(Number(manVal) * 100) / 100;
        validPrices.push(p);
        sites[s.key] = {
          price: p,
          status: 'manual',
          method: 'manual',
          source_url: urlsMap[s.key] || liveSite?.source_url || '',
          matched_title: 'Manual rate entered in Editor',
          fetched_at: state.catalog?.meta?.updated_at || null,
          note: 'Manual override active',
        };
      } else if (liveSite) {
        const isOk = liveSite.status === 'ok' && liveSite.price !== null && liveSite.price !== undefined && !Number.isNaN(Number(liveSite.price));
        if (isOk) validPrices.push(Number(liveSite.price));
        sites[s.key] = {
          price: isOk ? Number(liveSite.price) : null,
          status: liveSite.status || 'not_found',
          method: liveSite.method || 'direct',
          source_url: liveSite.source_url || urlsMap[s.key] || '',
          matched_title: liveSite.matched_title || '',
          fetched_at: liveSite.fetched_at || state.marketPrices?.updated_at || null,
          note: liveSite.note || '',
        };
      } else {
        sites[s.key] = {
          price: null,
          status: 'not_found',
          method: 'direct',
          source_url: urlsMap[s.key] || '',
          matched_title: '',
          fetched_at: null,
          note: 'Not fetched yet — click Refresh Market Prices or enter manually',
        };
      }
    }

    const avg = validPrices.length > 0
      ? Math.round((validPrices.reduce((a, b) => a + b, 0) / validPrices.length) * 100) / 100
      : null;

    return {
      average_price: avg,
      sites_ok: validPrices.length,
      sites,
    };
  }

  function getMarginInfo(sub) {
    const buy = Number(sub.buying_price) || 0;
    const sell = Number(sub.selling_price) || 0;
    const diff = sell - buy;
    const pct = buy > 0 ? (diff / buy) * 100 : 0;
    return { buy, sell, diff, pct };
  }

  // Data loading: try live GitHub raw first (unless running on localhost where local ./data is preferred if GitHub 404s)
  async function fetchJsonWithFallback(relPath) {
    const isLocalHost = ['localhost', '127.0.0.1'].includes(window.location.hostname);
    const bust = `t=${Date.now()}`;
    const candidates = isLocalHost
      ? [
          { url: `./${relPath}?${bust}`, source: 'local' },
          { url: `${RAW_BASE}/${relPath}?${bust}`, source: 'github' },
        ]
      : [
          { url: `${RAW_BASE}/${relPath}?${bust}`, source: 'github' },
          { url: `./${relPath}?${bust}`, source: 'local' },
        ];

    for (const c of candidates) {
      try {
        const res = await fetch(c.url, { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          return { data, source: c.source };
        }
      } catch {
        // try next fallback
      }
    }
    return { data: null, source: 'none' };
  }

  async function loadAllData(showFeedback = false) {
    const [prodRes, mktRes] = await Promise.all([
      fetchJsonWithFallback('data/products.json'),
      fetchJsonWithFallback('data/market_prices.json'),
    ]);

    if (prodRes.data) {
      state.liveCatalog = prodRes.data;
      state.dataSource = prodRes.source;
    } else {
      state.liveCatalog = {
        meta: { store_name: 'Riddhi Siddhi Store', location: 'Mandsaur, MP', is_starter_data: false },
        products: [],
      };
      state.dataSource = 'local';
    }

    state.marketPrices = mktRes.data || { updated_at: null, items: {}, site_stats: {} };

    // Load local editor draft if present
    const savedDraft = localStorage.getItem(LS_DRAFT_KEY);
    if (savedDraft) {
      try {
        state.catalog = JSON.parse(savedDraft);
        state.hasUnsavedDraft = true;
      } catch {
        state.catalog = deepClone(state.liveCatalog);
        state.hasUnsavedDraft = false;
      }
    } else {
      state.catalog = deepClone(state.liveCatalog);
      state.hasUnsavedDraft = false;
    }

    if (showFeedback) {
      showToast(prodRes.source === 'github' ? 'Reloaded latest live rates from GitHub' : 'Reloaded latest data');
    }
    renderAll();
  }

  function activeCatalog() {
    // In Viewer mode without local edits, always display liveCatalog; if Editor made local edits on this device,
    // Viewer shows liveCatalog if they want to verify live vs Editor shows draft — wait: let Editor's local edits show immediately in both modes on the SAME browser for instant testing, while clearly flagging "Local draft" until synced!
    return state.catalog || state.liveCatalog || { meta: {}, products: [] };
  }

  function saveDraftLocally() {
    state.catalog.meta = state.catalog.meta || {};
    state.catalog.meta.updated_at = new Date().toISOString();
    localStorage.setItem(LS_DRAFT_KEY, JSON.stringify(state.catalog));
    state.hasUnsavedDraft = true;
    renderAll();
  }

  // Rendering
  function renderAll() {
    renderHeaderAndStatus();
    renderProductFilterOptions();
    renderKpisAndCounts();
    renderSiteBanner();
    renderCatalog();
  }

  function renderHeaderAndStatus() {
    const cat = activeCatalog();
    const storeName = cat.meta?.store_name || 'Riddhi Siddhi Store';
    const loc = cat.meta?.location || 'Mandsaur, MP';
    $('storeSubtitle').textContent = `${storeName} · ${loc}`;

    // Role buttons
    const isEd = state.mode === 'editor';
    $('btnModeViewer').classList.toggle('active', !isEd);
    $('btnModeViewer').setAttribute('aria-selected', String(!isEd));
    $('btnModeEditor').classList.toggle('active', isEd);
    $('btnModeEditor').setAttribute('aria-selected', String(isEd));
    $('editorBar').classList.toggle('hidden', !isEd);

    // Connect sync button text
    $('btnConnectSync').textContent = state.token ? 'Sync Connected ✓' : 'Connect Sync';

    // Sync pill
    const pill = $('syncStatusPill');
    pill.className = 'status-pill';
    if (state.hasUnsavedDraft) {
      pill.classList.add('status-draft');
      pill.textContent = state.token ? 'Unsaved local edits · Tap Save & Sync' : 'Local draft (not synced yet)';
    } else if (state.dataSource === 'github') {
      pill.classList.add('status-live');
      pill.textContent = 'Live synced · GitHub';
    } else {
      pill.classList.add('status-live');
      pill.textContent = 'Loaded · Local data';
    }

    // Last fetched
    $('lastFetchedLabel').textContent = state.marketPrices?.updated_at
      ? `Market prices: ${fmtDateIST(state.marketPrices.updated_at)}`
      : 'Market prices: awaiting fetch';

    // Starter banner
    const dismissed = localStorage.getItem(LS_DISMISSED_STARTER) === '1';
    const showStarter = Boolean(cat.meta?.is_starter_data) && !dismissed;
    $('starterBanner').classList.toggle('hidden', !showStarter);

    // Footer repo link
    $('footerRepoLink').innerHTML = `<a href="https://github.com/${REPO_OWNER}/${REPO_NAME}" target="_blank" rel="noopener">GitHub Repo ↗</a>`;
  }

  function renderProductFilterOptions() {
    const sel = $('productFilter');
    const prev = state.productFilter;
    const cat = activeCatalog();
    let html = '<option value="all">All Products</option>';
    for (const p of cat.products || []) {
      html += `<option value="${esc(p.id)}">${esc(p.name)} (${(p.subproducts || []).length})</option>`;
    }
    sel.innerHTML = html;
    sel.value = (cat.products || []).some((p) => p.id === prev) ? prev : 'all';
    state.productFilter = sel.value;
  }

  function renderKpisAndCounts() {
    const cat = activeCatalog();
    const prods = cat.products || [];
    let totalSubs = 0;
    let marginSum = 0;
    let marginCount = 0;
    let itemsWithAvg = 0;
    let diffSum = 0;
    let diffCount = 0;
    const siteOkCounts = { jiomart: 0, bigbasket: 0, blinkit: 0, indiamart: 0 };

    for (const p of prods) {
      for (const sub of p.subproducts || []) {
        totalSubs += 1;
        const m = getMarginInfo(sub);
        if (m.buy > 0) {
          marginSum += m.pct;
          marginCount += 1;
        }
        const mkt = getEffectiveMarket(sub);
        if (mkt.average_price !== null) {
          itemsWithAvg += 1;
          diffSum += (mkt.average_price - m.sell);
          diffCount += 1;
        }
        for (const s of SITES) {
          if (mkt.sites[s.key].price !== null) siteOkCounts[s.key] += 1;
        }
      }
    }

    $('kpiCatalog').textContent = `${prods.length} / ${totalSubs}`;
    $('kpiCatalogSub').textContent = `${prods.length} products · ${totalSubs} brands`;

    const avgMargin = marginCount > 0 ? (marginSum / marginCount) : null;
    $('kpiMargin').textContent = avgMargin !== null ? `${avgMargin.toFixed(1)}%` : '—';

    $('kpiCoverage').textContent = `${itemsWithAvg}/${totalSubs}`;
    $('kpiCoverageSub').textContent = itemsWithAvg > 0 ? 'brands with market rate' : 'no live rates yet';

    if (diffCount > 0) {
      const avgDiff = diffSum / diffCount;
      if (Math.abs(avgDiff) < 0.5) {
        $('kpiVsMarket').textContent = '₹0';
        $('kpiVsMarketSub').textContent = 'matches avg market';
      } else {
        const absDiff = fmtMoney(Math.abs(avgDiff));
        $('kpiVsMarket').textContent = avgDiff > 0 ? `-${absDiff}` : `+${absDiff}`;
        $('kpiVsMarketSub').textContent = avgDiff > 0 ? 'cheaper than avg market' : 'above avg market';
      }
    } else {
      $('kpiVsMarket').textContent = '—';
      $('kpiVsMarketSub').textContent = 'needs market rate';
    }

    $('countAll').textContent = totalSubs;
    $('countJiomart').textContent = siteOkCounts.jiomart;
    $('countBigbasket').textContent = siteOkCounts.bigbasket;
    $('countBlinkit').textContent = siteOkCounts.blinkit;
    $('countIndiamart').textContent = siteOkCounts.indiamart;
  }

  function renderSiteBanner() {
    const banner = $('siteSectionBanner');
    if (state.section === 'all') {
      banner.classList.add('hidden');
      return;
    }
    const siteMeta = SITES.find((s) => s.key === state.section);
    const cat = activeCatalog();
    let ok = 0, manual = 0, blocked = 0, missing = 0;
    for (const p of cat.products || []) {
      for (const sub of p.subproducts || []) {
        const st = getEffectiveMarket(sub).sites[state.section].status;
        if (st === 'ok') ok++;
        else if (st === 'manual') manual++;
        else if (st === 'blocked') blocked++;
        else missing++;
      }
    }

    banner.classList.remove('hidden');
    const blockedHint = (blocked > 0 || (ok === 0 && manual === 0))
      ? `Some items are currently blocked or unavailable from automated datacenter fetches on ${siteMeta.domain} — tap any link to check live, or enter a manual rate in Editor mode.`
      : `Showing ${siteMeta.label} prices beside your Buying and Selling rates for every company sub-product.`;

    banner.innerHTML = `
      <div>
        <h2 class="site-banner-title">${esc(siteMeta.label)} Market Section</h2>
        <p class="site-banner-sub">${esc(blockedHint)}</p>
      </div>
      <div class="site-banner-pills">
        <span class="badge badge-ok">Live: ${ok}</span>
        ${manual > 0 ? `<span class="badge badge-manual">Manual: ${manual}</span>` : ''}
        ${blocked > 0 ? `<span class="badge badge-blocked">Blocked: ${blocked}</span>` : ''}
        ${missing > 0 ? `<span class="badge badge-missing">N/A: ${missing}</span>` : ''}
      </div>
    `;
  }

  function sortSubproducts(list) {
    const copy = [...list];
    switch (state.sort) {
      case 'margin_desc':
        copy.sort((a, b) => getMarginInfo(b).pct - getMarginInfo(a).pct);
        break;
      case 'market_diff_desc':
        copy.sort((a, b) => {
          const da = getMarketPriceForActiveSection(a);
          const db = getMarketPriceForActiveSection(b);
          const va = da !== null ? da - (Number(a.selling_price) || 0) : -999999;
          const vb = db !== null ? db - (Number(b.selling_price) || 0) : -999999;
          return vb - va;
        });
        break;
      case 'selling_asc':
        copy.sort((a, b) => (Number(a.selling_price) || 0) - (Number(b.selling_price) || 0));
        break;
      case 'selling_desc':
        copy.sort((a, b) => (Number(b.selling_price) || 0) - (Number(a.selling_price) || 0));
        break;
      case 'name_asc':
        copy.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        break;
      default:
        break;
    }
    return copy;
  }

  function getMarketPriceForActiveSection(sub) {
    const mkt = getEffectiveMarket(sub);
    if (state.section === 'all') return mkt.average_price;
    return mkt.sites[state.section]?.price ?? null;
  }

  function statusBadgeHtml(st, method) {
    if (st === 'manual') return '<span class="badge badge-manual">Manual</span>';
    if (st === 'ok') {
      const lbl = method === 'search_index' ? 'Live · Index' : 'Live';
      return `<span class="badge badge-ok">${lbl}</span>`;
    }
    if (st === 'blocked') return '<span class="badge badge-blocked">Blocked</span>';
    return '<span class="badge badge-missing">N/A</span>';
  }

  function renderSubCard(prod, sub) {
    const isEd = state.mode === 'editor';
    const m = getMarginInfo(sub);
    const mkt = getEffectiveMarket(sub);
    const marginTone = m.diff > 0 ? 'tone-good' : (m.diff < 0 ? 'tone-bad' : 'tone-muted');
    const marginStr = `${m.diff >= 0 ? '+' : ''}${fmtMoney(m.diff)} (${m.pct.toFixed(1)}%)`;

    const isAll = state.section === 'all';
    const targetMarketPrice = isAll ? mkt.average_price : mkt.sites[state.section].price;
    const marketLabel = isAll
      ? `Avg Mkt${mkt.sites_ok > 0 ? ` (${mkt.sites_ok}/4)` : ''}`
      : `${SITES.find((s) => s.key === state.section).label} Price`;

    let mktDiffText = 'Not available';
    let mktDiffTone = 'tone-muted';
    if (targetMarketPrice !== null) {
      const diffVsSell = targetMarketPrice - m.sell;
      if (Math.abs(diffVsSell) < 0.5) {
        mktDiffText = 'Matches mkt';
        mktDiffTone = 'tone-muted';
      } else if (diffVsSell > 0) {
        mktDiffText = `${fmtMoney(diffVsSell)} below mkt`;
        mktDiffTone = 'tone-good';
      } else {
        mktDiffText = `${fmtMoney(Math.abs(diffVsSell))} above mkt`;
        mktDiffTone = 'tone-warn';
      }
    } else if (!isAll) {
      const st = mkt.sites[state.section].status;
      mktDiffText = st === 'blocked' ? 'Site blocked' : 'No price found';
    }

    const expanded = state.expandedSubs.has(sub.id);

    let lowerHtml = '';
    if (isAll) {
      const chips = SITES.map((s) => {
        const info = mkt.sites[s.key];
        const cls = info.status === 'ok'
          ? 'site-chip site-chip-ok'
          : info.status === 'manual'
            ? 'site-chip site-chip-manual'
            : 'site-chip site-chip-blocked';
        const val = info.price !== null ? fmtMoney(info.price) : (info.status === 'blocked' ? 'Blocked' : 'N/A');
        return `<span class="${cls}">${esc(s.label)}: ${esc(val)}</span>`;
      }).join('');

      let breakdownHtml = '';
      if (expanded) {
        const rows = SITES.map((s) => {
          const info = mkt.sites[s.key];
          const url = info.source_url;
          const desc = info.price !== null
            ? (info.matched_title || 'Matched live listing')
            : (info.note || (info.status === 'blocked' ? 'Blocked / N/A — paste URL or enter manually' : 'Not found — paste URL or enter manually'));
          const timeStr = info.fetched_at ? fmtDateIST(info.fetched_at) : '—';
          return `
            <div class="site-detail-row">
              <div class="site-detail-head">
                <span class="site-detail-name">${esc(s.label)} ${statusBadgeHtml(info.status, info.method)}</span>
                <span class="site-detail-price">${fmtMoney(info.price)}</span>
              </div>
              <div class="site-detail-title">${esc(desc)}</div>
              <div class="site-detail-foot">
                <span>${esc(timeStr)}</span>
                <span>
                  ${url ? `<a class="site-link" href="${esc(url)}" target="_blank" rel="noopener">Open ${esc(s.label)} ↗</a>` : 'No link'}
                </span>
              </div>
            </div>
          `;
        }).join('');
        breakdownHtml = `<div class="breakdown-panel">${rows}</div>`;
      }

      lowerHtml = `
        <div class="site-chips-row">
          <div class="site-chips">${chips}</div>
          <button type="button" class="expand-btn" data-toggle-expand="${esc(sub.id)}">
            ${expanded ? 'Hide 4-site details ▲' : '4-site details ▼'}
          </button>
        </div>
        ${breakdownHtml}
      `;
    } else {
      const info = mkt.sites[state.section];
      const siteLabel = SITES.find((s) => s.key === state.section).label;
      const desc = info.price !== null
        ? (info.matched_title || `${siteLabel} live listing`)
        : (info.note || 'Blocked / N/A — paste URL or enter manually in Editor mode');
      const timeStr = info.fetched_at ? `Updated ${fmtDateIST(info.fetched_at)}` : '';
      lowerHtml = `
        <div class="single-site-meta">
          <div class="single-site-left">
            <div>${statusBadgeHtml(info.status, info.method)} <span class="site-detail-title">${esc(desc)}</span></div>
            ${timeStr ? `<span class="muted-meta">${esc(timeStr)}</span>` : ''}
          </div>
          <div>
            ${info.source_url ? `<a class="site-link" href="${esc(info.source_url)}" target="_blank" rel="noopener">Open on ${esc(siteLabel)} ↗</a>` : '<span class="muted-meta">No URL</span>'}
          </div>
        </div>
      `;
    }

    return `
      <article class="sub-card" data-sub-id="${esc(sub.id)}">
        <div class="sub-top">
          <div>
            <div class="sub-meta-row">
              <span class="brand-pill">${esc(sub.brand)}</span>
              <span class="pack-pill">${esc(sub.pack)}</span>
            </div>
            <h3 class="sub-name">${esc(sub.name)}</h3>
          </div>
          ${isEd ? `
            <div class="sub-actions">
              <button type="button" class="btn btn-ghost btn-sm" data-edit-sub="${esc(sub.id)}" data-prod-id="${esc(prod.id)}">Edit</button>
              <button type="button" class="btn btn-danger-ghost btn-sm" data-del-sub="${esc(sub.id)}" data-prod-id="${esc(prod.id)}">Delete</button>
            </div>
          ` : ''}
        </div>

        <div class="price-grid">
          <div class="price-box">
            <span class="price-label">Buying</span>
            <strong class="price-val">${fmtMoney(m.buy)}</strong>
            <span class="price-sub tone-muted">Cost / ${esc(sub.pack)}</span>
          </div>
          <div class="price-box">
            <span class="price-label">Selling</span>
            <strong class="price-val">${fmtMoney(m.sell)}</strong>
            <span class="price-sub ${marginTone}">${esc(marginStr)}</span>
          </div>
          <div class="price-box price-box-market">
            <span class="price-label">${esc(marketLabel)}</span>
            <strong class="price-val">${fmtMoney(targetMarketPrice)}</strong>
            <span class="price-sub ${mktDiffTone}">${esc(mktDiffText)}</span>
          </div>
        </div>

        ${lowerHtml}
      </article>
    `;
  }

  function renderCatalog() {
    const container = $('catalogContainer');
    const cat = activeCatalog();
    const q = state.search.trim().toLowerCase();
    const isEd = state.mode === 'editor';

    const groupsHtml = [];
    for (const prod of cat.products || []) {
      if (state.productFilter !== 'all' && prod.id !== state.productFilter) continue;

      const prodMatchesSearch = !q ||
        (prod.name || '').toLowerCase().includes(q) ||
        (prod.category || '').toLowerCase().includes(q);

      const matchedSubs = (prod.subproducts || []).filter((sub) => {
        if (prodMatchesSearch) return true;
        return (
          (sub.name || '').toLowerCase().includes(q) ||
          (sub.brand || '').toLowerCase().includes(q) ||
          (sub.pack || '').toLowerCase().includes(q)
        );
      });

      if (matchedSubs.length === 0 && (!isEd || q)) continue;

      const sortedSubs = sortSubproducts(matchedSubs);
      const subCardsHtml = sortedSubs.length > 0
        ? sortedSubs.map((sub) => renderSubCard(prod, sub)).join('')
        : '<div class="sub-card"><span class="muted-meta">No company brands yet — tap "+ Brand" to add one.</span></div>';

      groupsHtml.push(`
        <section class="product-group" data-prod-id="${esc(prod.id)}">
          <div class="product-group-header">
            <div class="product-group-title-wrap">
              <h2 class="product-group-title">${esc(prod.name)}</h2>
              ${prod.category ? `<span class="product-group-cat">· ${esc(prod.category)}</span>` : ''}
              <span class="pack-pill">${sortedSubs.length} ${sortedSubs.length === 1 ? 'brand' : 'brands'}</span>
            </div>
            ${isEd ? `
              <div class="product-group-actions">
                <button type="button" class="btn btn-secondary btn-sm" data-add-sub-for="${esc(prod.id)}">+ Brand</button>
                <button type="button" class="btn btn-ghost btn-sm" data-edit-prod="${esc(prod.id)}">Edit</button>
                <button type="button" class="btn btn-danger-ghost btn-sm" data-del-prod="${esc(prod.id)}">Delete</button>
              </div>
            ` : ''}
          </div>
          <div class="subproduct-list">${subCardsHtml}</div>
        </section>
      `);
    }

    if (groupsHtml.length === 0) {
      container.innerHTML = `<div class="empty-state">No products match your search. ${isEd ? 'Tap "+ Add Product" above to create one.' : 'Try clearing the search or filter.'}</div>`;
    } else {
      container.innerHTML = groupsHtml.join('');
    }
  }

  // Modals management
  function openModal(modalId) {
    $('modalBackdrop').classList.remove('hidden');
    $('modalBackdrop').setAttribute('aria-hidden', 'false');
    for (const m of document.querySelectorAll('.modal')) {
      m.classList.toggle('hidden', m.id !== modalId);
    }
  }

  function closeModals() {
    $('modalBackdrop').classList.add('hidden');
    $('modalBackdrop').setAttribute('aria-hidden', 'true');
    for (const m of document.querySelectorAll('.modal')) {
      m.classList.add('hidden');
    }
  }

  // Editor CRUD: Main Product
  function openProductModal(editProdId = null) {
    const form = $('productForm');
    form.reset();
    $('pmEditId').value = editProdId || '';
    if (editProdId) {
      const prod = state.catalog.products.find((p) => p.id === editProdId);
      if (!prod) return;
      $('productModalTitle').textContent = 'Edit Main Product';
      $('pmName').value = prod.name || '';
      $('pmCategory').value = prod.category || '';
      $('pmFirstSubSection').classList.add('hidden');
    } else {
      $('productModalTitle').textContent = 'Add Main Product';
      $('pmFirstSubSection').classList.remove('hidden');
    }
    openModal('productModal');
  }

  function handleProductSubmit(e) {
    e.preventDefault();
    const editId = $('pmEditId').value.trim();
    const name = $('pmName').value.trim();
    const category = $('pmCategory').value.trim();
    if (!name) return;

    if (editId) {
      const prod = state.catalog.products.find((p) => p.id === editId);
      if (prod) {
        prod.name = name;
        prod.category = category;
      }
      showToast(`Updated "${name}"`);
    } else {
      let id = slugify(name);
      while (state.catalog.products.some((p) => p.id === id)) {
        id = `${id}-${Math.floor(Math.random() * 90 + 10)}`;
      }
      const newProd = { id, name, category, subproducts: [] };
      const fBrand = $('pmFirstBrand').value.trim();
      const fSubName = $('pmFirstSubName').value.trim();
      const fPack = $('pmFirstPack').value.trim() || '1 kg';
      const fBuy = Number($('pmFirstBuying').value);
      const fSell = Number($('pmFirstSelling').value);
      if (fBrand || fSubName) {
        const subName = fSubName || `${fBrand} ${name}`.trim();
        newProd.subproducts.push({
          id: slugify(`${fBrand || name}-${subName}-${fPack}`),
          brand: fBrand || 'Generic',
          name: subName,
          pack: fPack,
          buying_price: Number.isFinite(fBuy) ? fBuy : 0,
          selling_price: Number.isFinite(fSell) ? fSell : 0,
          search_query: `${fBrand} ${subName} ${fPack}`.trim(),
          urls: { jiomart: '', bigbasket: '', blinkit: '', indiamart: '' },
          manual_market_prices: {},
        });
      }
      state.catalog.products.unshift(newProd);
      showToast(`Added product "${name}"`);
    }

    saveDraftLocally();
    closeModals();
  }

  // Editor CRUD: Sub-product
  function openSubproductModal(prodId = null, editSubId = null) {
    const prods = state.catalog.products || [];
    if (prods.length === 0) {
      showToast('Add a Main Product first');
      openProductModal();
      return;
    }

    const sel = $('smProductSelect');
    sel.innerHTML = prods.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');

    $('subproductForm').reset();
    $('smEditSubId').value = editSubId || '';
    $('smOrigProdId').value = prodId || prods[0].id;
    sel.value = prodId && prods.some((p) => p.id === prodId) ? prodId : prods[0].id;

    if (editSubId && prodId) {
      const prod = prods.find((p) => p.id === prodId);
      const sub = prod?.subproducts?.find((s) => s.id === editSubId);
      if (!sub) return;
      $('subModalTitle').textContent = 'Edit Company Sub-product';
      $('smBrand').value = sub.brand || '';
      $('smPack').value = sub.pack || '';
      $('smName').value = sub.name || '';
      $('smBuying').value = sub.buying_price ?? '';
      $('smSelling').value = sub.selling_price ?? '';
      $('smQuery').value = sub.search_query || '';
      $('smUrlJiomart').value = sub.urls?.jiomart || '';
      $('smUrlBigbasket').value = sub.urls?.bigbasket || '';
      $('smUrlBlinkit').value = sub.urls?.blinkit || '';
      $('smUrlIndiamart').value = sub.urls?.indiamart || '';
      $('smManJiomart').value = sub.manual_market_prices?.jiomart ?? '';
      $('smManBigbasket').value = sub.manual_market_prices?.bigbasket ?? '';
      $('smManBlinkit').value = sub.manual_market_prices?.blinkit ?? '';
      $('smManIndiamart').value = sub.manual_market_prices?.indiamart ?? '';
      $('btnDeleteSubInModal').classList.remove('hidden');
    } else {
      $('subModalTitle').textContent = 'Add Company Sub-product';
      $('btnDeleteSubInModal').classList.add('hidden');
    }
    openModal('subproductModal');
  }

  function handleSubproductSubmit(e) {
    e.preventDefault();
    const editSubId = $('smEditSubId').value.trim();
    const origProdId = $('smOrigProdId').value.trim();
    const targetProdId = $('smProductSelect').value;

    const brand = $('smBrand').value.trim();
    const pack = $('smPack').value.trim();
    const name = $('smName').value.trim();
    const buying = Number($('smBuying').value);
    const selling = Number($('smSelling').value);
    const query = $('smQuery').value.trim() || `${brand} ${name} ${pack}`.trim();

    if (!brand || !name || !pack || Number.isNaN(buying) || Number.isNaN(selling)) return;

    const urls = {
      jiomart: $('smUrlJiomart').value.trim(),
      bigbasket: $('smUrlBigbasket').value.trim(),
      blinkit: $('smUrlBlinkit').value.trim(),
      indiamart: $('smUrlIndiamart').value.trim(),
    };

    const manual = {};
    const manPairs = [
      ['jiomart', $('smManJiomart').value],
      ['bigbasket', $('smManBigbasket').value],
      ['blinkit', $('smManBlinkit').value],
      ['indiamart', $('smManIndiamart').value],
    ];
    for (const [k, raw] of manPairs) {
      if (raw !== '' && !Number.isNaN(Number(raw)) && Number(raw) > 0) {
        manual[k] = Number(raw);
      }
    }

    const targetProd = state.catalog.products.find((p) => p.id === targetProdId);
    if (!targetProd) return;

    if (editSubId) {
      const origProd = state.catalog.products.find((p) => p.id === origProdId);
      let existing = null;
      if (origProd) {
        const idx = origProd.subproducts.findIndex((s) => s.id === editSubId);
        if (idx >= 0) {
          existing = origProd.subproducts[idx];
          if (origProdId !== targetProdId) {
            origProd.subproducts.splice(idx, 1);
            targetProd.subproducts.push(existing);
          }
        }
      }
      if (existing) {
        existing.brand = brand;
        existing.pack = pack;
        existing.name = name;
        existing.buying_price = buying;
        existing.selling_price = selling;
        existing.search_query = query;
        existing.urls = urls;
        existing.manual_market_prices = manual;
      }
      showToast(`Saved "${name}"`);
    } else {
      let id = slugify(`${brand}-${name}-${pack}`);
      const allIds = new Set(state.catalog.products.flatMap((p) => p.subproducts.map((s) => s.id)));
      while (allIds.has(id)) {
        id = `${id}-${Math.floor(Math.random() * 90 + 10)}`;
      }
      targetProd.subproducts.push({
        id,
        brand,
        name,
        pack,
        buying_price: buying,
        selling_price: selling,
        search_query: query,
        urls,
        manual_market_prices: manual,
      });
      showToast(`Added "${name}" under ${targetProd.name}`);
    }

    saveDraftLocally();
    closeModals();
  }

  function deleteSubproduct(prodId, subId) {
    const prod = state.catalog.products.find((p) => p.id === prodId);
    if (!prod) return;
    const sub = prod.subproducts.find((s) => s.id === subId);
    if (!sub) return;
    if (!window.confirm(`Delete "${sub.name}" (${sub.pack}) from ${prod.name}?`)) return;
    prod.subproducts = prod.subproducts.filter((s) => s.id !== subId);
    saveDraftLocally();
    showToast(`Deleted "${sub.name}"`);
  }

  function deleteProduct(prodId) {
    const prod = state.catalog.products.find((p) => p.id === prodId);
    if (!prod) return;
    if (!window.confirm(`Delete "${prod.name}" and all ${prod.subproducts.length} company sub-products inside it?`)) return;
    state.catalog.products = state.catalog.products.filter((p) => p.id !== prodId);
    saveDraftLocally();
    showToast(`Deleted "${prod.name}"`);
  }

  // GitHub Live Sync (Person 1 PAT)
  function openSyncModal() {
    $('ghTokenInput').value = state.token || '';
    $('btnDisconnectSync').classList.toggle('hidden', !state.token);
    $('syncModalStatus').textContent = state.token
      ? 'Connected in this browser. Tap "Save & Sync Live" anytime to push changes.'
      : '';
    $('syncModalStatus').className = 'sync-modal-status ' + (state.token ? 'tone-good' : '');
    openModal('syncModal');
  }

  async function verifyAndSaveToken() {
    const tok = $('ghTokenInput').value.trim();
    const statusEl = $('syncModalStatus');
    if (!tok) {
      statusEl.textContent = 'Please paste your GitHub Fine-Grained Token.';
      statusEl.className = 'sync-modal-status tone-bad';
      return;
    }
    statusEl.textContent = 'Checking token access to kirana-rates…';
    statusEl.className = 'sync-modal-status tone-muted';

    try {
      const res = await fetch(`${API_BASE}`, {
        headers: {
          Authorization: `Bearer ${tok}`,
          Accept: 'application/vnd.github+json',
        },
      });
      if (!res.ok) {
        statusEl.textContent = `GitHub rejected token (HTTP ${res.status}). Check repo access & permissions.`;
        statusEl.className = 'sync-modal-status tone-bad';
        return;
      }
      const repo = await res.json();
      if (!repo.permissions?.push) {
        statusEl.textContent = 'Token has read-only access. Enable Contents: Read and write.';
        statusEl.className = 'sync-modal-status tone-bad';
        return;
      }
      state.token = tok;
      localStorage.setItem(LS_TOKEN_KEY, tok);
      statusEl.textContent = 'Connected! You can now Save & Sync changes directly to Person 2.';
      statusEl.className = 'sync-modal-status tone-good';
      $('btnDisconnectSync').classList.remove('hidden');
      renderHeaderAndStatus();
      showToast('GitHub Sync connected');
    } catch (err) {
      statusEl.textContent = `Network error: ${err.message}`;
      statusEl.className = 'sync-modal-status tone-bad';
    }
  }

  function disconnectToken() {
    state.token = '';
    localStorage.removeItem(LS_TOKEN_KEY);
    $('ghTokenInput').value = '';
    $('btnDisconnectSync').classList.add('hidden');
    $('syncModalStatus').textContent = 'Disconnected token from this browser.';
    $('syncModalStatus').className = 'sync-modal-status tone-muted';
    renderHeaderAndStatus();
  }

  function toBase64Utf8(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  async function syncCatalogToGitHub() {
    if (!state.token) {
      openSyncModal();
      return;
    }
    const btn = $('btnSaveSync');
    const origLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Syncing…';

    try {
      // 1) Fetch current SHA of data/products.json
      const getRes = await fetch(`${API_BASE}/contents/data/products.json?ref=${REPO_BRANCH}`, {
        headers: {
          Authorization: `Bearer ${state.token}`,
          Accept: 'application/vnd.github+json',
        },
      });
      let sha = undefined;
      if (getRes.ok) {
        const meta = await getRes.json();
        sha = meta.sha;
      }

      // Mark starter flag false once Person 1 actively syncs
      state.catalog.meta = state.catalog.meta || {};
      state.catalog.meta.is_starter_data = false;
      state.catalog.meta.updated_at = new Date().toISOString();

      const contentStr = JSON.stringify(state.catalog, null, 2) + '\n';
      const putRes = await fetch(`${API_BASE}/contents/data/products.json`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${state.token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: `chore: update kirana rates (${new Date().toISOString().slice(0, 16)}Z)`,
          content: toBase64Utf8(contentStr),
          branch: REPO_BRANCH,
          ...(sha ? { sha } : {}),
        }),
      });

      if (!putRes.ok) {
        const errBody = await putRes.text();
        showToast(`Sync failed (HTTP ${putRes.status}) — check token permissions`, 4500);
        console.error('GitHub sync error:', errBody);
        return;
      }

      state.liveCatalog = deepClone(state.catalog);
      localStorage.removeItem(LS_DRAFT_KEY);
      state.hasUnsavedDraft = false;
      state.dataSource = 'github';
      renderAll();
      showToast('Synced live! Person 2 will see updates immediately.');
    } catch (err) {
      showToast(`Sync error: ${err.message}`, 4000);
    } finally {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  }

  async function triggerMarketPriceWorkflow() {
    if (!state.token) {
      showToast('Connect Sync first to trigger live market price refresh');
      openSyncModal();
      return;
    }
    const btn = $('btnRefreshMarket');
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Starting…';

    try {
      const res = await fetch(`${API_BASE}/actions/workflows/${WORKFLOW_FILE}/dispatches`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${state.token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ref: REPO_BRANCH }),
      });
      if (res.status === 204 || res.ok) {
        showToast('Market price refresh started! Reload in ~1–2 minutes.', 4500);
      } else {
        showToast(`Could not trigger refresh (HTTP ${res.status}). Enable Actions: Read and write on token.`, 4500);
      }
    } catch (err) {
      showToast(`Refresh error: ${err.message}`, 4000);
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }

  // Export / Import Backup
  function downloadBlob(filename, text, mime) {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function exportJson() {
    const json = JSON.stringify(activeCatalog(), null, 2);
    downloadBlob('kirana-products.json', json, 'application/json');
    showToast('Downloaded kirana-products.json');
  }

  function exportCsv() {
    const headers = [
      'Product', 'Category', 'Brand', 'Sub-product', 'Pack',
      'Buying (INR)', 'Selling (INR)', 'Margin (INR)', 'Margin (%)',
      'Avg Market (INR)', 'JioMart (INR)', 'BigBasket (INR)', 'Blinkit (INR)', 'IndiaMART (INR)',
    ];
    const rows = [headers.join(',')];
    const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

    for (const prod of activeCatalog().products || []) {
      for (const sub of prod.subproducts || []) {
        const m = getMarginInfo(sub);
        const mkt = getEffectiveMarket(sub);
        rows.push([
          prod.name, prod.category || '', sub.brand, sub.name, sub.pack,
          m.buy, m.sell, m.diff.toFixed(2), m.pct.toFixed(1),
          mkt.average_price ?? '',
          mkt.sites.jiomart.price ?? '',
          mkt.sites.bigbasket.price ?? '',
          mkt.sites.blinkit.price ?? '',
          mkt.sites.indiamart.price ?? '',
        ].map(csvCell).join(','));
      }
    }
    downloadBlob('kirana-rates.csv', rows.join('\n'), 'text/csv;charset=utf-8');
    showToast('Downloaded kirana-rates.csv');
  }

  function importJsonFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || '{}'));
        if (!Array.isArray(parsed.products)) {
          showToast('Invalid file: missing products array', 3500);
          return;
        }
        state.catalog = parsed;
        saveDraftLocally();
        closeModals();
        showToast(`Imported ${parsed.products.length} products into Editor draft`);
      } catch {
        showToast('Could not parse JSON file', 3500);
      }
    };
    reader.readAsText(file);
  }

  function discardLocalDraft() {
    if (!window.confirm('Discard unsaved local browser edits and reload the live catalog?')) return;
    localStorage.removeItem(LS_DRAFT_KEY);
    state.hasUnsavedDraft = false;
    state.catalog = deepClone(state.liveCatalog);
    closeModals();
    renderAll();
    showToast('Reset to live catalog');
  }

  // Wire Event Listeners
  function initEvents() {
    $('btnModeViewer').addEventListener('click', () => {
      state.mode = 'viewer';
      renderAll();
    });
    $('btnModeEditor').addEventListener('click', () => {
      state.mode = 'editor';
      renderAll();
    });
    $('btnReloadLive').addEventListener('click', () => loadAllData(true));
    $('btnDismissStarter').addEventListener('click', () => {
      localStorage.setItem(LS_DISMISSED_STARTER, '1');
      $('starterBanner').classList.add('hidden');
    });

    // Section tabs
    $('sectionTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.section-tab');
      if (!btn) return;
      state.section = btn.dataset.section;
      for (const tab of document.querySelectorAll('.section-tab')) {
        const active = tab === btn;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', String(active));
      }
      renderSiteBanner();
      renderCatalog();
    });

    // Toolbar
    $('searchInput').addEventListener('input', (e) => {
      state.search = e.target.value;
      renderCatalog();
    });
    $('productFilter').addEventListener('change', (e) => {
      state.productFilter = e.target.value;
      renderCatalog();
    });
    $('sortSelect').addEventListener('change', (e) => {
      state.sort = e.target.value;
      renderCatalog();
    });

    // Editor bar buttons
    $('btnAddProduct').addEventListener('click', () => openProductModal(null));
    $('btnAddSubproductGlobal').addEventListener('click', () => openSubproductModal(null, null));
    $('btnSaveSync').addEventListener('click', syncCatalogToGitHub);
    $('btnConnectSync').addEventListener('click', openSyncModal);
    $('btnRefreshMarket').addEventListener('click', triggerMarketPriceWorkflow);
    $('btnOpenTools').addEventListener('click', () => openModal('toolsModal'));

    // Dynamic catalog clicks (expand, edit, delete)
    $('catalogContainer').addEventListener('click', (e) => {
      const expBtn = e.target.closest('[data-toggle-expand]');
      if (expBtn) {
        const sid = expBtn.dataset.toggleExpand;
        if (state.expandedSubs.has(sid)) state.expandedSubs.delete(sid);
        else state.expandedSubs.add(sid);
        renderCatalog();
        return;
      }

      const addSubBtn = e.target.closest('[data-add-sub-for]');
      if (addSubBtn) {
        openSubproductModal(addSubBtn.dataset.addSubFor, null);
        return;
      }

      const editProdBtn = e.target.closest('[data-edit-prod]');
      if (editProdBtn) {
        openProductModal(editProdBtn.dataset.editProd);
        return;
      }

      const delProdBtn = e.target.closest('[data-del-prod]');
      if (delProdBtn) {
        deleteProduct(delProdBtn.dataset.delProd);
        return;
      }

      const editSubBtn = e.target.closest('[data-edit-sub]');
      if (editSubBtn) {
        openSubproductModal(editSubBtn.dataset.prodId, editSubBtn.dataset.editSub);
        return;
      }

      const delSubBtn = e.target.closest('[data-del-sub]');
      if (delSubBtn) {
        deleteSubproduct(delSubBtn.dataset.prodId, delSubBtn.dataset.delSub);
        return;
      }
    });

    // Modal forms & close
    $('productForm').addEventListener('submit', handleProductSubmit);
    $('subproductForm').addEventListener('submit', handleSubproductSubmit);
    $('btnDeleteSubInModal').addEventListener('click', () => {
      const pid = $('smOrigProdId').value;
      const sid = $('smEditSubId').value;
      if (pid && sid) {
        closeModals();
        deleteSubproduct(pid, sid);
      }
    });

    $('btnSaveToken').addEventListener('click', verifyAndSaveToken);
    $('btnDisconnectSync').addEventListener('click', disconnectToken);

    $('btnExportCsv').addEventListener('click', exportCsv);
    $('btnExportJson').addEventListener('click', exportJson);
    $('importJsonInput').addEventListener('change', (e) => {
      importJsonFile(e.target.files?.[0]);
      e.target.value = '';
    });
    $('btnResetLocal').addEventListener('click', discardLocalDraft);

    $('modalBackdrop').addEventListener('click', (e) => {
      if (e.target === $('modalBackdrop') || e.target.closest('[data-close-modal]')) {
        closeModals();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeModals();
    });
  }

  initEvents();
  loadAllData(false);
})();
