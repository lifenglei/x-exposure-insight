(() => {
  'use strict';

  const CFG = {
    sampleIntervalMs: 10 * 60 * 1000,
    hoverSampleMinMs: 60 * 1000,
    passiveScanMs: 20 * 1000,
    rateWindowMs: 60 * 60 * 1000,
    minRateSpanMs: 10 * 60 * 1000,
    alignedToleranceMs: 15 * 60 * 1000,
    maxSnapshotsPerTweet: 400,
    maxTweets: 3000,
    maxAgeDays: 14,
    netCacheMax: 4000,
    netCacheTtlMs: 30 * 60 * 1000,
    refreshIntervalMs: 60 * 1000
  };
  const TAG = '__xhProbe';

  let settings = { debug: true, approx: true };
  let store = {};
  let ready = false;
  let persistTimer = null;
  const netCache = new Map();
  const detailCache = new Map();
  const detailPending = new Map();
  const detailWaiters = new Map();
  const lastFetchTime = new Map();
  const latestViews = new Map();
  const failedIds = new Set();

  const bridge = document.createElement('script');
  bridge.src = chrome.runtime.getURL('injected.js');
  bridge.onload = function () { bridge.remove(); };
  (document.head || document.documentElement).appendChild(bridge);

  window.addEventListener('message', function (event) {
    if (event.source !== window || !event.data || event.data[TAG] !== true) return;
    if (event.data.type === 'tweet') {
      const id = String(event.data.id || '');
      const views = Number(event.data.views);
      if (!id || !Number.isFinite(views) || views < 0) return;
      netCache.set(id, {
        views: views,
        field: event.data.field || 'unknown',
        t: Date.now()
      });
      if (netCache.size > CFG.netCacheMax) {
        const cutoff = Date.now() - CFG.netCacheTtlMs * 4;
        netCache.forEach(function (v, k) {
          if (v.t < cutoff) netCache.delete(k);
        });
        if (netCache.size > CFG.netCacheMax) {
          const first = netCache.keys().next().value;
          if (first) netCache.delete(first);
        }
      }
      upsertSnapshot(id, views, 'network:' + (event.data.field || '?'), CFG.hoverSampleMinMs);
      return;
    }
    if (event.data.type === 'detailResult') {
      const id = String(event.data.id || '');
      const value = event.data.value || null;
      const waiter = detailWaiters.get(id);
      if (waiter) waiter(value);
      if (value) {
        latestViews.set(id, value.views);
        upsertSnapshot(id, value.views, value.field, CFG.hoverSampleMinMs);
        updateCurrentBadge(id);
      }
    }
  });

  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area === 'local' && changes.xh_imp_settings) {
      settings = Object.assign({}, settings, changes.xh_imp_settings.newValue || {});
    }
  });

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type) return;
    if (msg.type === 'xh_diag') {
      Promise.all([getPageDiag()]).then(function (results) {
        const pageDiag = results[0] || {};
        const entries = Object.keys(store).map(function (id) {
          const arr = store[id] || [];
          const last = arr[arr.length - 1];
          return { id: id, n: arr.length, views: last && last.v, at: last && last.t };
        }).sort(function (a, b) { return (b.at || 0) - (a.at || 0); }).slice(0, 20);
        const domLabels = [];
        document.querySelectorAll('[aria-label]').forEach(function (node) {
          const label = node.getAttribute('aria-label') || '';
          if (/view|浏览|观看|曝光/i.test(label) && domLabels.length < 25) {
            domLabels.push(label.slice(0, 120));
          }
        });
        sendResponse({
          ok: true,
          url: location.href,
          isTimeline: /^https:\/\/(x|twitter)\.com\/?(\?|$)/.test(location.href),
          tweetElements: document.querySelectorAll('[data-testid="tweet"]').length,
          badgeCount: document.querySelectorAll('.xh-badge').length,
          articleCount: document.querySelectorAll('article').length,
          domLabels: domLabels,
          snapshots: entries,
          totalTweets: Object.keys(store).length,
          netCacheSize: netCache.size,
          settings: settings,
          page: pageDiag
        });
      }).catch(function () { sendResponse({ ok: false, error: 'diag failed' }); });
      return true;
    }
    if (msg.type === 'xh_clear') {
      store = {};
      netCache.clear();
      detailCache.clear();
      latestViews.clear();
      failedIds.clear();
      lastFetchTime.clear();
      chrome.storage.local.remove('xh_imp_store');
      document.querySelectorAll('.xh-badge').forEach(function (b) { b.remove(); });
      sendResponse({ ok: true });
      return true;
    }
  });

  function getPageDiag() {
    return new Promise(function (resolve) {
      let done = false;
      const handler = function (event) {
        if (event.source !== window || !event.data || event.data[TAG] !== true) return;
        if (event.data.type !== 'diag') return;
        done = true;
        window.removeEventListener('message', handler);
        resolve(event.data.data || {});
      };
      window.addEventListener('message', handler);
      window.postMessage({ [TAG]: true, type: 'getDiag' }, '*');
      setTimeout(function () {
        if (!done) {
          window.removeEventListener('message', handler);
          resolve({ timeout: true });
        }
      }, 1800);
    });
  }

  function schedulePersist() {
    if (!ready) return;
    clearTimeout(persistTimer);
    persistTimer = setTimeout(function () {
      chrome.storage.local.set({ xh_imp_store: store });
    }, 500);
  }

  function pruneStore() {
    const cutoff = Date.now() - CFG.maxAgeDays * 24 * 3600 * 1000;
    Object.keys(store).forEach(function (id) {
      const arr = (store[id] || []).filter(function (s) { return s.t >= cutoff; });
      if (arr.length) store[id] = arr;
      else delete store[id];
    });
    const ids = Object.keys(store);
    if (ids.length > CFG.maxTweets) {
      ids.sort(function (a, b) {
        const la = store[a][store[a].length - 1].t;
        const lb = store[b][store[b].length - 1].t;
        return la - lb;
      });
      ids.slice(0, ids.length - CFG.maxTweets).forEach(function (id) {
        delete store[id];
      });
    }
  }

  function upsertSnapshot(id, views, source, minGapMs) {
    if (!ready || !id || !Number.isFinite(views)) return false;
    const now = Date.now();
    const arr = store[id] || (store[id] = []);
    const last = arr[arr.length - 1];
    if (last && now - last.t < minGapMs) return false;
    arr.push({ t: now, v: Math.round(views), s: source });
    if (arr.length > CFG.maxSnapshotsPerTweet) {
      arr.splice(0, arr.length - CFG.maxSnapshotsPerTweet);
    }
    pruneStore();
    schedulePersist();
    return true;
  }

  function toNumber(digits, unit) {
    let n = parseFloat(digits);
    if (!Number.isFinite(n)) return null;
    if (unit === 'k' || unit === 'K') n *= 1e3;
    else if (unit === 'm' || unit === 'M') n *= 1e6;
    else if (unit === '万') n *= 1e4;
    else if (unit === '亿') n *= 1e8;
    return Math.round(n);
  }

  function parseCount(text) {
    if (!text) return null;
    const raw = String(text).replace(/,/g, '').replace(/\s+/g, ' ').trim();
    const match = raw.match(/(\d+(?:\.\d+)?)\s*([kKmM万亿]?)/);
    if (!match) return null;
    return toNumber(match[1], match[2]);
  }

  function parseViewsLabel(text) {
    if (!text) return null;
    const raw = String(text).replace(/,/g, '').replace(/\s+/g, ' ').trim();
    const patterns = [
      /(\d+(?:\.\d+)?)\s*([kKmM万亿]?)\s*(?:次)?(?:浏览|观看|曝光)/,
      /(\d+(?:\.\d+)?)\s*([kKmM万亿]?)\s*views?/i
    ];
    for (let i = 0; i < patterns.length; i++) {
      const match = raw.match(patterns[i]);
      if (match) {
        const value = toNumber(match[1], match[2]);
        if (value !== null) return value;
      }
    }
    return null;
  }

  function getTweetEl(target) {
    if (!target || !target.closest) return null;
    const exact = target.closest('[data-testid="tweet"]');
    if (exact) return exact;
    const article = target.closest('article');
    if (article && article.querySelector('a[href*="/status/"]')) return article;
    return null;
  }

  function extractTweetId(el) {
    const time = el.querySelector('time');
    const timeLink = time && time.closest('a[href*="/status/"]');
    const link = timeLink || el.querySelector('a[href*="/status/"]');
    const href = link && link.getAttribute('href');
    const match = href && href.match(/\/status\/(\d{10,25})/);
    return match ? match[1] : null;
  }

  function readViews(el, id) {
    const result = { id: id, views: null, source: null, raw: null, domRaw: null };
    const viewNode = el.querySelector('[data-testid="views"]');
    if (viewNode) {
      const text = viewNode.getAttribute('aria-label') || viewNode.textContent;
      const n = parseViewsLabel(text);
      if (n !== null) {
        result.views = n;
        result.source = 'dom:views';
        result.raw = text;
      }
    }
    if (result.views === null) {
      const labels = el.querySelectorAll('[aria-label]');
      for (let i = 0; i < labels.length; i++) {
        const label = labels[i].getAttribute('aria-label') || '';
        if (!/view|浏览|观看|曝光/i.test(label)) continue;
        result.domRaw = (result.domRaw ? result.domRaw + ' | ' : '') + label.slice(0, 100);
        const n = parseViewsLabel(label);
        if (n !== null) {
          result.views = n;
          result.source = 'dom:aria-label';
          result.raw = label;
          break;
        }
      }
    }
    if (result.views === null && el.innerText) {
      const match = el.innerText.match(/([\d,.]+\s*[kKmM万亿]?)\s*(?:次)?(?:views?|浏览|观看|曝光)/i);
      if (match) {
        const n = parseViewsLabel(match[0]);
        if (n !== null) {
          result.views = n;
          result.source = 'dom:text';
          result.raw = match[0];
        }
      }
    }
    const cached = id && netCache.get(id);
    if (cached && Date.now() - cached.t < CFG.netCacheTtlMs) {
      if (result.views === null || Math.abs(cached.views - result.views) > 0) {
        result.networkViews = cached.views;
        result.networkField = cached.field;
      }
      if (result.views === null) {
        result.views = cached.views;
        result.source = 'network:' + cached.field;
        result.raw = 'cached';
      }
    }
    return result.views === null ? null : result;
  }

  function extractHandle(el) {
    const link = el.querySelector('a[href*="/status/"]');
    const href = link && link.getAttribute('href');
    const match = href && href.match(/^\/([A-Za-z0-9_]{1,15})\/status\//);
    return match ? match[1] : null;
  }

  function parseDetailHtml(html) {
    if (!html) return null;
    const patterns = [
      /aria-label="([\d,]+(?:\.\d+)?[kKmM万亿]?)\s*(?:次)?(?:浏览|观看|曝光)/i,
      /aria-label="([\d,]+(?:\.\d+)?[kKmM]?)\s+views?/i,
      /([\d,]+(?:\.\d+)?[kKmM万亿]?)\s*(?:次)?(?:浏览|观看|曝光)/,
      /([\d,]+(?:\.\d+)?[kKmM]?)\s+views?\b/i,
      /"views"\s*:\s*\{\s*"count"\s*:\s*"(\d+)"\s*\}/,
      /"view_count"\s*:\s*(\d+)/
    ];
    for (let i = 0; i < patterns.length; i++) {
      const match = html.match(patterns[i]);
      if (!match) continue;
      const raw = String(match[1]).replace(/,/g, '');
      let value = parseFloat(raw);
      if (!Number.isFinite(value)) continue;
      if (/[kK]$/.test(raw)) value *= 1e3;
      else if (/[mM]$/.test(raw)) value *= 1e6;
      else if (/万$/.test(raw)) value *= 1e4;
      else if (/亿$/.test(raw)) value *= 1e8;
      return { views: Math.round(value), field: 'html:' + i };
    }
    return null;
  }

  function fetchDetailViews(id, handle, force) {
    if (!force) {
      const cached = detailCache.get(id);
      if (cached && Date.now() - cached.t < CFG.netCacheTtlMs) {
        return Promise.resolve(cached.value);
      }
    }
    if (detailPending.has(id)) return detailPending.get(id);
    lastFetchTime.set(id, Date.now());
    const task = new Promise(function (resolve) {
      let settled = false;
      const finish = function (value) {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        detailWaiters.delete(id);
        if (value) detailCache.set(id, { value: value, t: Date.now() });
        resolve(value);
      };
      detailWaiters.set(id, finish);
      const timeoutId = setTimeout(function () { finish(null); }, 8000);

      const url = 'https://x.com/i/status/' + id;
      fetch(url, { credentials: 'include', headers: { 'Accept': 'text/html' } })
        .then(function (response) { return response.text(); })
        .then(function (html) {
          const parsed = parseDetailHtml(html);
          if (parsed) finish(parsed);
        })
        .catch(function () {});

      window.postMessage({
        [TAG]: true,
        type: 'fetchDetail',
        id: id,
        handle: handle
      }, '*');
    }).then(function (value) {
      detailPending.delete(id);
      return value;
    });
    detailPending.set(id, task);
    return task;
  }

  function getRate(id) {
    const arr = (store[id] || []).slice().sort(function (a, b) { return a.t - b.t; });
    if (arr.length < 2) return { status: 'need-more', n: arr.length };
    const last = arr[arr.length - 1];
    const targetT = last.t - CFG.rateWindowMs;
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < arr.length - 1; i++) {
      const span = last.t - arr[i].t;
      if (span < CFG.minRateSpanMs / 2) continue;
      const score = Math.abs(span - CFG.rateWindowMs);
      if (score < bestScore) {
        bestScore = score;
        best = arr[i];
      }
    }
    if (!best) return { status: 'need-more', n: arr.length };
    const span = last.t - best.t;
    const delta = Math.max(0, last.v - best.v);
    const rate = delta / (span / 3600000);
    if (span < CFG.minRateSpanMs) {
      return { status: 'sampling', n: arr.length, span: span, rate: rate, delta: delta };
    }
    return {
      status: 'ok',
      n: arr.length,
      span: span,
      rate: rate,
      delta: delta,
      aligned: Math.abs(span - CFG.rateWindowMs) <= CFG.alignedToleranceMs
    };
  }

  function fmtNum(n) {
    if (n >= 1e8) return (n / 1e8).toFixed(1) + '亿';
    if (n >= 1e4) return (n / 1e4).toFixed(1) + '万';
    return Math.round(n).toLocaleString('zh-CN');
  }

  function fmtRate(n) {
    if (n < 10) return n.toFixed(1);
    return fmtNum(n);
  }

  function fmtDur(ms) {
    const minutes = Math.max(1, Math.round(ms / 60000));
    if (minutes < 60) return minutes + ' 分钟';
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return hours + ' 小时' + (rest ? rest + ' 分' : '');
  }

  let hoverEl = null;
  let hoverId = null;

  function updateCurrentBadge(id) {
    if (hoverEl && hoverId === id) {
      updateBadge(hoverEl, id);
    } else {
      refreshBadgeFor(id);
    }
  }

  function hideBadge(el) {
    if (!el) return;
    const badge = el.querySelector('.xh-badge');
    if (badge) badge.classList.remove('xh-badge-show');
  }

  function updateBadge(el, id) {
    const badge = getOrCreateBadge(el);
    badge.classList.add('xh-badge-show');
    if (store[id] && store[id].length) {
      renderBadge(el, id);
    } else if (failedIds.has(id)) {
      badge.innerHTML = '<span class="xh-badge-wait">无曝光</span>';
    } else {
      badge.innerHTML = '<span class="xh-badge-wait">获取中</span>';
    }
  }

  document.addEventListener('mouseover', function (event) {
    const el = getTweetEl(event.target);
    if (!el) return;
    if (hoverEl && hoverEl !== el) hideBadge(hoverEl);
    hoverEl = el;
    const id = extractTweetId(el);
    hoverId = id;
    if (!id) return;
    updateBadge(el, id);
    const data = readViews(el, id);
    if (data) {
      latestViews.set(id, data.views);
      upsertSnapshot(id, data.views, data.source, CFG.hoverSampleMinMs);
      updateBadge(el, id);
      return;
    }
    const lastFetch = lastFetchTime.get(id) || 0;
    const expired = Date.now() - lastFetch >= CFG.refreshIntervalMs;
    if (!detailPending.has(id) && (expired || !store[id] || !store[id].length)) {
      ensureBadgeData(el, id, extractHandle(el), expired);
    }
  }, true);

  document.addEventListener('mouseout', function (event) {
    const el = getTweetEl(event.target);
    if (!el) return;
    if (event.relatedTarget && el.contains(event.relatedTarget)) return;
    hideBadge(el);
    if (hoverEl === el) {
      hoverEl = null;
      hoverId = null;
    }
  }, true);

  function getOrCreateBadge(el) {
    let badge = el.querySelector('.xh-badge');
    if (!badge) {
      badge = document.createElement('div');
      badge.className = 'xh-badge';
      badge.textContent = '···';
      el.appendChild(badge);
    }
    return badge;
  }

  function renderBadge(el, id) {
    const badge = getOrCreateBadge(el);
    const fresh = latestViews.get(id);
    const arr = store[id] || [];
    const last = arr.slice(-1)[0];
    if (!fresh && !last) return;
    const displayViews = fresh !== undefined ? fresh : (last ? last.v : 0);
    const rate = getRate(id);
    let rateText = '';
    let rateClass = 'xh-badge-wait';
    if (rate.status === 'ok' && rate.aligned) {
      rateText = '+' + fmtRate(rate.rate) + '/时';
      rateClass = 'xh-badge-ok';
    } else if ((rate.status === 'ok' || rate.status === 'sampling') &&
               rate.rate !== undefined) {
      rateText = '~' + fmtRate(rate.rate) + '/时';
      rateClass = 'xh-badge-wait';
    } else {
      rateText = '采样中';
    }
    badge.innerHTML = '<b>' + fmtNum(displayViews) + '</b>' +
      '<span class="xh-badge-rate ' + rateClass + '">' + rateText + '</span>';
  }

  function refreshBadgeFor(id) {
    const elements = document.querySelectorAll('[data-testid="tweet"]');
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      const badge = el.querySelector('.xh-badge');
      if (badge && extractTweetId(el) === id) renderBadge(el, id);
    }
  }

  function ensureBadgeData(el, id, handle, force) {
    if (detailPending.has(id)) return;
    fetchDetailViews(id, handle, force).then(function (detail) {
      if (!detail) {
        failedIds.add(id);
        updateCurrentBadge(id);
        return;
      }
      failedIds.delete(id);
      latestViews.set(id, detail.views);
      upsertSnapshot(id, detail.views, detail.field, CFG.hoverSampleMinMs);
      updateCurrentBadge(id);
    });
  }

  function scanVisibleTweets() {
    const elements = document.querySelectorAll('[data-testid="tweet"]');
    let scanned = 0;
    for (let i = 0; i < elements.length && scanned < 60; i++) {
      const el = elements[i];
      const rect = el.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
      scanned++;
      const id = extractTweetId(el);
      if (!id) continue;
      const data = readViews(el, id);
      if (data) {
        upsertSnapshot(id, data.views, data.source, CFG.sampleIntervalMs);
        renderBadge(el, id);
      } else if (store[id] && store[id].length) {
        renderBadge(el, id);
      }
    }
  }

  function startPassiveScan() {
    setTimeout(scanVisibleTweets, 800);
    setInterval(scanVisibleTweets, CFG.passiveScanMs);
  }

  chrome.storage.local.get(['xh_imp_store', 'xh_imp_settings'], function (result) {
    store = result.xh_imp_store || {};
    if (result.xh_imp_settings) {
      settings = Object.assign({}, settings, result.xh_imp_settings);
    }
    ready = true;
    startPassiveScan();
  });
})();
