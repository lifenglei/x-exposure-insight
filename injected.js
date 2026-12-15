(() => {
  const TAG = '__xhProbe';
  const diag = {
    responses: 0,
    tweetObjects: 0,
    viewKeys: {},
    samples: [],
    urls: [],
    urlsSeen: [],
    topKeys: [],
    raw: {},
    idLike: 0,
    idSamples: [],
    rawViewObjects: [],
    inlineScans: 0,
    inlineHits: 0,
    detailFetches: []
  };
  window.__xhProbeDiag = diag;

  const originalFetch = window.fetch;
  window.fetch = function (...args) {
    const request = originalFetch.apply(this, args);
    try {
      const url = typeof args[0] === 'string'
        ? args[0]
        : (args[0] && args[0].url) || '';
      if (url.indexOf('/i/api/') !== -1) {
        request.then(function (response) {
          try {
            response.clone().json().then(function (json) {
              noteResponse(json, url);
              scan(json, url, 0);
            }).catch(function () {});
          } catch (error) {}
        }).catch(function () {});
      }
    } catch (error) {}
    return request;
  };

  diag.xhrPatched = false;
  try {
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__xhUrl = url;
      return originalOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      const self = this;
      this.addEventListener('load', function () {
        try {
          if (self.__xhUrl && String(self.__xhUrl).indexOf('/i/api/') !== -1) {
            const json = JSON.parse(self.responseText);
            noteResponse(json, String(self.__xhUrl));
            scan(json, String(self.__xhUrl), 0);
          }
        } catch (error) {}
      });
      return originalSend.apply(this, arguments);
    };
    diag.xhrPatched = true;
  } catch (error) {}

  function noteResponse(json, url) {
    diag.responses++;
    const short = String(url).split('?')[0];
    if (diag.urlsSeen.length < 20 && diag.urlsSeen.indexOf(short) === -1) {
      diag.urlsSeen.push(short.slice(-110));
    }
    if (diag.topKeys.length < 12) {
      const keys = json && typeof json === 'object' ? Object.keys(json) : [];
      diag.topKeys.push(keys.slice(0, 15).join(','));
    }
    let text = '';
    try { text = JSON.stringify(json); } catch (error) { return; }
    if (!text) return;
    if (text.length > 4000000) {
      diag.raw.truncated = (diag.raw.truncated || 0) + 1;
      text = text.slice(0, 4000000);
    }
    const patterns = {
      rest_id: /"rest_id"/g,
      view: /"views?"/gi,
      impression: /"impressions?"/gi,
      tweet: /"tweet"/gi,
      legacy: /"legacy"/g
    };
    Object.keys(patterns).forEach(function (key) {
      const matches = text.match(patterns[key]);
      if (matches) diag.raw[key] = (diag.raw[key] || 0) + matches.length;
    });
    const ids = text.match(/"\d{15,20}"/g);
    if (ids) diag.idLike = (diag.idLike || 0) + ids.length;
  }

  function noteKey(key) {
    diag.viewKeys[key] = (diag.viewKeys[key] || 0) + 1;
  }

  function scan(node, url, depth) {
    if (!node || typeof node !== 'object' || depth > 30) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && i < 1000; i++) scan(node[i], url, depth + 1);
      return;
    }

    const id = node.rest_id || node.id_str ||
      (typeof node.id === 'string' ? node.id : null);
    const isTweet = !!id && /^\d{15,20}$/.test(String(id));

    if (node.rest_id && diag.idSamples.length < 8) {
      diag.idSamples.push({
        id: String(node.rest_id).slice(0, 25),
        keys: Object.keys(node).slice(0, 16).join(',')
      });
    }
    if (!isTweet && diag.rawViewObjects.length < 12) {
      Object.keys(node).forEach(function (key) {
        if (/view|impression/i.test(key) && diag.rawViewObjects.length < 12) {
          const value = node[key];
          diag.rawViewObjects.push({
            key: key,
            value: typeof value === 'object'
              ? JSON.stringify(value).slice(0, 120)
              : String(value).slice(0, 60)
          });
        }
      });
    }

    if (isTweet) {
      diag.tweetObjects++;
      const found = [];
      const consider = function (value, key) {
        if (value === null || value === undefined) return;
        const n = Number(String(value).replace(/,/g, ''));
        if (Number.isFinite(n) && n >= 0) {
          found.push({ key: key, n: n });
          noteKey(key);
        }
      };

      consider(node.view_count, 'view_count');
      consider(node.viewCount, 'viewCount');
      consider(node.impression_count, 'impression_count');
      consider(node.impressionCount, 'impressionCount');

      if (node.views && typeof node.views === 'object') {
        consider(node.views.count, 'views.count');
        consider(node.views.view_count, 'views.view_count');
        consider(node.views.viewCount, 'views.viewCount');
        consider(node.views.impression_count, 'views.impression_count');
      }
      if (node.legacy && typeof node.legacy === 'object') {
        consider(node.legacy.view_count, 'legacy.view_count');
        if (node.legacy.views && typeof node.legacy.views === 'object') {
          consider(node.legacy.views.count, 'legacy.views.count');
        }
      }
      Object.keys(node).forEach(function (key) {
        if (/view|impression/i.test(key) && key.indexOf('other:') !== 0) {
          consider(node[key], 'other:' + key);
        }
      });

      let best = null;
      for (let i = 0; i < found.length; i++) {
        const item = found[i];
        if (!best || item.n > best.n ||
            item.key === 'views.count' || item.key === 'view_count') {
          best = item;
        }
      }
      if (best) {
        if (diag.urls.length < 20) {
          const short = url.split('?')[0].split('/graphql/')[1] || url.slice(0, 90);
          if (diag.urls.indexOf(short) === -1) diag.urls.push(short);
        }
        if (diag.samples.length < 30) {
          diag.samples.push({
            id: String(id),
            views: best.n,
            field: best.key,
            all: found.map(function (f) { return f.key + ':' + f.n; })
          });
        }
        window.postMessage({
          [TAG]: true,
          type: 'tweet',
          id: String(id),
          views: best.n,
          field: best.key
        }, '*');
      }
    }

    Object.keys(node).forEach(function (key) {
      const value = node[key];
      if (value && typeof value === 'object') scan(value, url, depth + 1);
    });
  }

  function scanInlineScripts() {
    let scripts = [];
    try { scripts = document.querySelectorAll('script:not([src])'); } catch (error) { return; }
    for (let i = 0; i < scripts.length; i++) {
      const text = scripts[i].textContent || '';
      if (text.length < 100 || text.indexOf('rest_id') === -1) continue;
      diag.inlineScans++;
      const viewMatches = [];
      let match;
      const viewCountRe = /"views"\s*:\s*\{\s*"count"\s*:\s*"(\d+)"\s*\}/g;
      while ((match = viewCountRe.exec(text)) !== null) {
        viewMatches.push({ pos: match.index, n: Number(match[1]), key: 'inline:views.count' });
      }
      const legacyRe = /"view_count"\s*:\s*"?(\d+)"?/g;
      while ((match = legacyRe.exec(text)) !== null) {
        viewMatches.push({ pos: match.index, n: Number(match[1]), key: 'inline:view_count' });
      }
      for (let j = 0; j < viewMatches.length; j++) {
        const item = viewMatches[j];
        const start = Math.max(0, item.pos - 4000);
        const chunk = text.slice(start, item.pos + 4000);
        const idRe = /"rest_id"\s*:\s*"(\d{15,20})"/g;
        let idMatch;
        let bestId = null;
        let bestDist = Infinity;
        while ((idMatch = idRe.exec(chunk)) !== null) {
          const distance = Math.abs((start + idMatch.index) - item.pos);
          if (distance < bestDist) {
            bestDist = distance;
            bestId = idMatch[1];
          }
        }
        if (bestId && bestDist < 4000) {
          diag.inlineHits++;
          noteKey(item.key);
          if (diag.samples.length < 30) {
            diag.samples.push({
              id: bestId,
              views: item.n,
              field: item.key,
              all: [item.key + ':' + item.n]
            });
          }
          window.postMessage({
            [TAG]: true,
            type: 'tweet',
            id: bestId,
            views: item.n,
            field: item.key
          }, '*');
        }
      }
    }
  }

  try {
    document.addEventListener('DOMContentLoaded', function () {
      setTimeout(scanInlineScripts, 500);
    });
    setInterval(scanInlineScripts, 15000);
  } catch (error) {}

  function parseDetailViews(html, record) {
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
      if (record) record.snippet = match[0].slice(0, 100);
      return { views: Math.round(value), field: 'detail:' + i };
    }
    if (record) {
      const idx = html.search(/views?|浏览|观看|曝光/i);
      if (idx >= 0) record.snippet = html.slice(Math.max(0, idx - 60), idx + 60);
    }
    return null;
  }

  function fetchDetail(id, handle) {
    const url = 'https://x.com/i/status/' + id;
    const record = { id: id, url: url, status: null, len: 0, hasViews: false, found: null, error: null };
    diag.detailFetches.unshift(record);
    if (diag.detailFetches.length > 8) diag.detailFetches.pop();

    fetch(url, { credentials: 'include', headers: { 'Accept': 'text/html' } })
      .then(function (response) {
        record.status = response.status;
        return response.text();
      })
      .then(function (html) {
        record.len = html.length;
        record.hasViews = /views?|浏览|观看|曝光/i.test(html);
        record.found = parseDetailViews(html, record);
        window.postMessage({
          [TAG]: true,
          type: 'detailResult',
          id: id,
          value: record.found
        }, '*');
      })
      .catch(function (error) {
        record.error = String(error && error.message || error);
        window.postMessage({ [TAG]: true, type: 'detailResult', id: id, value: null }, '*');
      });
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window || !event.data || event.data[TAG] !== true) return;
    if (event.data.type === 'fetchDetail') {
      fetchDetail(String(event.data.id || ''), event.data.handle);
      return;
    }
    if (event.data.type === 'getDiag') {
      window.postMessage({ [TAG]: true, type: 'diag', data: diag }, '*');
    }
  });
})();
