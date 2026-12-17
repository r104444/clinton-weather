/* wx-shared.js — shared cache health, validation and recovery layer
   Used by index.html and snow.html. Both dashboards share:
   IndexedDB: clinton_wx_shared_idb_v1 / payloads
   Their cache keys and forecast record formats remain separate.
*/
(() => {
  'use strict';
  const CFG = {
    DB_NAME: 'clinton_wx_shared_idb_v1', DB_VERSION: 2, STORE_NAME: 'payloads',
    DIAGNOSTICS_KEY: 'wx_cache_health_log_v1', MAX_DIAGNOSTICS: 40,
    MAX_RECORD_AGE_MS: 45 * 24 * 60 * 60 * 1000,
    MAX_MEMORY_ENTRIES: 200
  };
  const TAB_ID = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const memory = new Map();
  let dbPromise = null;

  function setMemory(key, value) {
    if (memory.has(key)) memory.delete(key);
    memory.set(key, value);
    if (memory.size > CFG.MAX_MEMORY_ENTRIES) {
      const oldestKey = memory.keys().next().value;
      if (oldestKey !== undefined) memory.delete(oldestKey);
    }
  }

  function log(event, details = {}) {
    const entry = { at: Date.now(), event, details, tab: TAB_ID };
    try {
      const old = JSON.parse(localStorage.getItem(CFG.DIAGNOSTICS_KEY) || '[]');
      const list = Array.isArray(old) ? old : [];
      list.push(entry);
      localStorage.setItem(CFG.DIAGNOSTICS_KEY, JSON.stringify(list.slice(-CFG.MAX_DIAGNOSTICS)));
    } catch (_) {}
    try { window.dispatchEvent(new CustomEvent('wx-cache-health', { detail: entry })); } catch (_) {}
  }

  function openDb() {
    if (dbPromise) return dbPromise;
    if (!('indexedDB' in window)) { dbPromise = Promise.resolve(null); log('indexeddb-unavailable'); return dbPromise; }
    dbPromise = new Promise(resolve => {
      let settled = false;
      const finish = value => { if (!settled) { settled = true; resolve(value); } };
      try {
        const req = indexedDB.open(CFG.DB_NAME, CFG.DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(CFG.STORE_NAME)) db.createObjectStore(CFG.STORE_NAME, { keyPath: 'key' });
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { try { db.close(); } catch (_) {} dbPromise = null; log('database-version-change'); };
          db.onclose = () => { dbPromise = null; log('database-closed'); };
          finish(db);
        };
        req.onerror = () => { log('database-open-error', { error: req.error?.name || 'unknown' }); finish(null); };
        req.onblocked = () => log('database-open-blocked');
      } catch (err) { log('database-open-exception', { error: String(err) }); finish(null); }
    });
    return dbPromise;
  }

  function validForecastPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    let hasValidSection = false;
    for (const sectionName of ['daily', 'hourly']) {
      const section = payload[sectionName];
      if (section == null) continue;
      if (typeof section !== 'object' || !Array.isArray(section.time) || section.time.length === 0) return false;
      for (const [name, value] of Object.entries(section)) {
        if (Array.isArray(value) && name !== 'time' && value.length !== section.time.length) return false;
      }
      hasValidSection = true;
    }
    return hasValidSection;
  }

  function validateRecord(key, record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return { ok: false, reason: 'not-an-object' };
    if (record.key !== key) return { ok: false, reason: 'key-mismatch' };
    for (const field of ['savedAt', 'updatedAt', 'ts']) {
      const ts = record[field];
      if (ts != null && (!Number.isFinite(Number(ts)) || Number(ts) <= 0 || Number(ts) > Date.now() + 300000)) return { ok: false, reason: `invalid-${field}` };
    }
    if (record.payload != null && !validForecastPayload(record.payload)) return { ok: false, reason: 'invalid-payload-shape' };
    if (record.data && typeof record.data === 'object' && (record.data.daily || record.data.hourly) && !validForecastPayload(record.data)) return { ok: false, reason: 'invalid-data-shape' };
    if (record.det && typeof record.det === 'object' && (record.det.daily || record.det.hourly) && !validForecastPayload(record.det)) return { ok: false, reason: 'invalid-deterministic-shape' };
    const stamp = Number(record.updatedAt || record.savedAt || record.ts || 0);
    if (stamp && Date.now() - stamp > CFG.MAX_RECORD_AGE_MS) return { ok: true, stale: true, reason: 'older-than-retention-window' };
    return { ok: true, stale: false, reason: null };
  }

  async function deleteRecord(key, reason = 'invalid-record') {
    memory.delete(key);
    const db = await openDb();
    if (!db) { log('record-invalid-memory-cleared', { key, reason }); return false; }
    return new Promise(resolve => {
      try {
        const tx = db.transaction(CFG.STORE_NAME, 'readwrite');
        tx.objectStore(CFG.STORE_NAME).delete(key);
        tx.oncomplete = () => { log('record-removed', { key, reason }); resolve(true); };
        tx.onerror = () => { log('record-remove-error', { key, reason, error: tx.error?.name || 'unknown' }); resolve(false); };
      } catch (err) { log('record-remove-exception', { key, reason, error: String(err) }); resolve(false); }
    });
  }

  async function getRecord(key) {
    if (memory.has(key)) {
      const cached = memory.get(key), verdict = validateRecord(key, cached);
      if (verdict.ok) {
        setMemory(key, cached);
        if (verdict.stale) log('stale-record-served-as-fallback', { key });
        return cached;
      }
      await deleteRecord(key, verdict.reason);
    }
    const db = await openDb();
    if (!db) return null;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(CFG.STORE_NAME, 'readonly');
        const req = tx.objectStore(CFG.STORE_NAME).get(key);
        req.onsuccess = async () => {
          const value = req.result || null;
          if (!value) return resolve(null);
          const verdict = validateRecord(key, value);
          if (!verdict.ok) { await deleteRecord(key, verdict.reason); return resolve(null); }
          setMemory(key, value);
          if (verdict.stale) log('stale-record-served-as-fallback', { key });
          resolve(value);
        };
        req.onerror = () => { log('record-read-error', { key, error: req.error?.name || 'unknown' }); resolve(null); };
      } catch (err) { log('record-read-exception', { key, error: String(err) }); resolve(null); }
    });
  }

  async function pruneNamespace(db, prefix, keepKey) {
    if (!prefix) return 0;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(CFG.STORE_NAME, 'readwrite'), store = tx.objectStore(CFG.STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => {
          const records = (Array.isArray(req.result) ? req.result : [])
            .filter(r => r && typeof r.key === 'string' && r.key.startsWith(prefix) && r.key !== keepKey)
            .sort((a, b) => Number(a.updatedAt || a.savedAt || a.ts || 0) - Number(b.updatedAt || b.savedAt || b.ts || 0));
          const count = Math.min(records.length, Math.max(1, Math.ceil(records.length * 0.2)));
          records.slice(0, count).forEach(r => { store.delete(r.key); memory.delete(r.key); });
          tx.oncomplete = () => { if (count) log('quota-prune', { prefix, removed: count }); resolve(count); };
          tx.onerror = () => resolve(0);
        };
        req.onerror = () => resolve(0);
      } catch (_) { resolve(0); }
    });
  }

  function recordQuality(record) {
    const payload = record?.payload || record?.data || record?.det || record || {};
    let score = 0;
    for (const sectionName of ['daily', 'hourly']) {
      const section = payload?.[sectionName];
      if (section && Array.isArray(section.time)) {
        const variableCount = Object.entries(section)
          .filter(([name, val]) => name !== 'time' && Array.isArray(val)).length;
        score += section.time.length * Math.max(1, variableCount);
      }
    }
    return score;
  }

  async function putRecord(key, record, namespacePrefix) {
    const verdict = validateRecord(key, record);
    if (!verdict.ok) { log('write-rejected', { key, reason: verdict.reason }); return false; }
    const db = await openDb();
    if (!db) { setMemory(key, record); log('write-memory-only', { key }); return false; }

    // Protect the last known good forecast from a structurally valid but
    // substantially less complete replacement response.
    const previous = await new Promise(resolve => {
      try {
        const tx = db.transaction(CFG.STORE_NAME, 'readonly');
        const req = tx.objectStore(CFG.STORE_NAME).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch (_) { resolve(null); }
    });
    const oldQuality = recordQuality(previous);
    const newQuality = recordQuality(record);
    if (previous && validateRecord(key, previous).ok && oldQuality > 0 && newQuality > 0 && newQuality < oldQuality * 0.75) {
      log('write-rejected-preserving-last-good', { key, oldQuality, newQuality });
      return false;
    }
    setMemory(key, record);
    const attempt = () => new Promise(resolve => {
      try {
        const tx = db.transaction(CFG.STORE_NAME, 'readwrite');
        tx.objectStore(CFG.STORE_NAME).put(record);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch (_) { resolve(false); }
    });
    if (await attempt()) { log('record-written', { key }); return true; }
    log('write-failed-attempting-recovery', { key });
    await pruneNamespace(db, namespacePrefix, key);
    if (await attempt()) { log('write-recovered-after-prune', { key }); return true; }
    log('write-recovery-failed', { key });
    return false;
  }

  async function healthCheck() {
    const db = await openDb();
    if (!db) return { available: false, checked: 0, removed: 0 };
    return new Promise(resolve => {
      try {
        const tx = db.transaction(CFG.STORE_NAME, 'readonly'), req = tx.objectStore(CFG.STORE_NAME).getAll();
        req.onsuccess = async () => {
          const records = Array.isArray(req.result) ? req.result : [];
          let removed = 0;
          const now = Date.now();
          for (const record of records) {
            const key = record?.key;
            if (typeof key === 'string' && (key.startsWith(API.RESPONSE_PREFIX) || key.startsWith(API.META_PREFIX) || key.startsWith(API.NWS_PREFIX)) && Number(record.cacheUntil) <= now) {
              if (await deleteRecord(key, 'expired-api-response')) removed++;
              continue;
            }
            const verdict = validateRecord(key, record);
            if (!verdict.ok) {
              if (typeof key === 'string' && await deleteRecord(key, verdict.reason)) removed++;
              else log('unkeyed-corrupt-record-found', { reason: verdict.reason });
            } else if (!key.startsWith(API.RESPONSE_PREFIX) && !key.startsWith(API.META_PREFIX) && !key.startsWith(API.NWS_PREFIX)) {
              setMemory(key, record);
            }
          }
          log('health-check-complete', { checked: records.length, removed });
          resolve({ available: true, checked: records.length, removed });
        };
        req.onerror = () => resolve({ available: true, checked: 0, removed: 0, error: 'read-failed' });
      } catch (err) { resolve({ available: false, checked: 0, removed: 0, error: String(err) }); }
    });
  }

  function diagnostics() {
    try { const value = JSON.parse(localStorage.getItem(CFG.DIAGNOSTICS_KEY) || '[]'); return Array.isArray(value) ? value : []; }
    catch (_) { return []; }
  }

  window.WxSharedCacheHealth = { CFG, TAB_ID, validateRecord, getRecord, putRecord, deleteRecord, healthCheck, diagnostics, log };

  /* Shared Open-Meteo request guard. It wraps the real fetch boundary so both
     dashboards (and their retry helpers) use the same lockout, weighted daily
     budget, short-lived response cache, metadata run-tracking, and cross-tab lock.

     Quota model: Open-Meteo's free tier allows 10,000 weighted calls per day
     (5,000/hour, 600/minute). A request with many variables, many models, many
     locations or more than 14 days counts as MORE than one call, so this guard
     estimates each request's weight and stops well before the real limits.
     The limit is enforced per IP address while these counters are per browser,
     so the budgets below leave headroom for other devices on the same network. */
  const API = {
    DAILY_LIMIT: 10000, HOURLY_LIMIT: 5000, MINUTE_LIMIT: 600,   // Open-Meteo reference limits
    DAILY_BUDGET: 8000,        // hard stop (estimated weighted calls)
    WARNING_AT: 6000,          // fire a usage warning
    LOW_PRIORITY_CUTOFF: 4500, // optional/background features pause above this
    HOURLY_BUDGET: 3500, MINUTE_BUDGET: 400,
    DAILY_KEY: 'wx_shared_api_daily_usage_v1',
    LOCKOUT_KEY: 'wx_shared_api_lockout_v1',
    RUN_STATE_KEY: 'wx_shared_meta_runs_v1',
    CHANNEL: 'wx_shared_api_guard_v1',
    RESPONSE_PREFIX: 'wx_api_response_v1_',
    META_PREFIX: 'wx_meta_response_v1_',
    NWS_PREFIX: 'wx_nws_points_v1_',
    NWS_POINTS_TTL_MS: 30 * 24 * 60 * 60 * 1000, // a lat/lon's NWS grid, zone and city never change
    RESPONSE_TTL_MS: 5 * 60 * 1000,            // forecast / ensemble / current conditions
    GEOCODE_TTL_MS: 24 * 60 * 60 * 1000,       // place search results barely change
    ARCHIVE_TTL_MS: 30 * 24 * 60 * 60 * 1000,  // historical data never changes
    SINGLE_RUN_TTL_MS: 6 * 60 * 60 * 1000,     // a pinned model run is immutable
    META_TTL_MS: 10 * 60 * 1000,
    NON_DAILY_LOCKOUT_MS: 15 * 60 * 1000,
    FETCH_TIMEOUT_MS: 30000
  };
  const nativeFetch = window.fetch.bind(window);
  const localInFlight = new Map();
  let fallbackDaily = { day: '', count: 0, calls: 0, recent: [] };
  let warnedDay = '';
  const apiChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(API.CHANNEL) : null;

  function utcDay() { return new Date().toISOString().slice(0, 10); }
  function nextUtcMidnightMs() {
    const nextUtc = new Date();
    nextUtc.setUTCHours(24, 0, 0, 0);
    return nextUtc.getTime();
  }
  function nextUtcHourMs() {
    const d = new Date();
    d.setUTCMinutes(0, 0, 0);
    return d.getTime() + 60 * 60 * 1000;
  }
  function round2(n) { return Math.round(n * 100) / 100; }
  function safeRead(key, fallback) {
    try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v == null ? fallback : v; }
    catch (_) { return fallback; }
  }
  function safeWrite(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (_) { return false; }
  }
  function extractUrl(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    if (input && typeof input.url === 'string') return input.url;
    return String(input);
  }
  function isOpenMeteoHost(host) {
    return ['api.open-meteo.com', 'ensemble-api.open-meteo.com',
      'single-runs-api.open-meteo.com', 'geocoding-api.open-meteo.com', 'archive-api.open-meteo.com'].includes(host);
  }
  function isMetaUrl(input) {
    try {
      const u = new URL(extractUrl(input), location.href);
      return isOpenMeteoHost(u.hostname.toLowerCase()) && u.pathname.endsWith('/static/meta.json');
    } catch (_) { return false; }
  }
  function quotaUrl(input) {
    try {
      const u = new URL(extractUrl(input), location.href);
      if (u.pathname.endsWith('/static/meta.json')) return false;
      return isOpenMeteoHost(u.hostname.toLowerCase());
    } catch (_) { return false; }
  }
  function isGeocodeUrl(href) {
    try { return new URL(href).hostname.toLowerCase() === 'geocoding-api.open-meteo.com'; } catch (_) { return false; }
  }
  function hashText(value) {
    let h = 2166136261;
    for (let i = 0; i < value.length; i++) { h ^= value.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }

  /* Canonical form of a request URL: parameters sorted, variable lists sorted.
     Two pages asking for the same data with a different parameter order share one
     cache entry and one network request. Geocoding drops "count" so a larger
     cached search can answer a smaller one. */
  function canonicalUrl(href, dropParams = []) {
    const u = new URL(href, location.href);
    const entries = [];
    u.searchParams.forEach((value, name) => {
      if (dropParams.includes(name)) return;
      if (name === 'daily' || name === 'hourly' || name === 'current' || name === 'minutely_15') {
        value = value.split(',').map(s => s.trim()).filter(Boolean).sort().join(',');
      }
      entries.push([name, value]);
    });
    entries.sort((a, b) => a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1));
    const qs = entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    return `${u.origin}${u.pathname}?${qs}`;
  }

  /* Estimated weight of a request, in Open-Meteo "API calls". Deliberately a little
     pessimistic: variables x models x locations x forecast length. */
  function listCount(value) {
    return value ? new Set(String(value).split(',').map(s => s.trim()).filter(Boolean)).size : 0;
  }
  function estimateCost(href) {
    try {
      const u = new URL(href, location.href);
      if (u.hostname.toLowerCase() === 'geocoding-api.open-meteo.com') return 1;
      const p = u.searchParams;
      const locations = Math.max(1, String(p.get('latitude') || '').split(',').filter(Boolean).length);
      const vars = listCount(p.get('daily')) + listCount(p.get('hourly')) + listCount(p.get('current')) + listCount(p.get('minutely_15'));
      const models = Math.max(1, listCount(p.get('models')));
      let days = Number(p.get('forecast_days'));
      if (p.get('start_date') && p.get('end_date')) {
        const span = (Date.parse(p.get('end_date')) - Date.parse(p.get('start_date'))) / 86400000 + 1;
        if (Number.isFinite(span) && span > 0) days = span;
      }
      if (!Number.isFinite(days) || days <= 0) days = p.get('current') && !p.get('daily') && !p.get('hourly') ? 1 : 7;
      days += Number(p.get('past_days')) || 0;
      const varUnits = Math.max(1, Math.max(1, vars) * models / 10);
      const dayUnits = Math.max(1, days / 14);
      return Math.max(1, round2(locations * varUnits * dayUnits));
    } catch (_) { return 1; }
  }
  function ttlFor(href) {
    try {
      const u = new URL(href, location.href);
      const host = u.hostname.toLowerCase();
      if (host === 'geocoding-api.open-meteo.com') return API.GEOCODE_TTL_MS;
      if (host === 'archive-api.open-meteo.com') return API.ARCHIVE_TTL_MS;
      if (host === 'single-runs-api.open-meteo.com' && u.searchParams.get('run')) return API.SINGLE_RUN_TTL_MS;
    } catch (_) {}
    return API.RESPONSE_TTL_MS;
  }

  function currentLockout() {
    const rec = safeRead(API.LOCKOUT_KEY, null);
    if (!rec || !Number(rec.until)) return null;
    if (Date.now() >= Number(rec.until)) {
      try { localStorage.removeItem(API.LOCKOUT_KEY); } catch (_) {}
      return null;
    }
    return rec;
  }
  function publishLockout(rec) {
    safeWrite(API.LOCKOUT_KEY, rec);
    try { apiChannel?.postMessage({ type: 'lockout', record: rec, from: TAB_ID }); } catch (_) {}
    log('shared-api-lockout-set', { until: rec.until, daily: !!rec.isDailyLimit, reason: rec.reason });
  }
  function makeBlockedResponse(reason, until, daily = false, kind = '') {
    const wait = Math.max(60, Math.ceil((until - Date.now()) / 1000));
    const body = JSON.stringify({ reason, message: reason, error: reason, isDailyLimit: daily });
    return new Response(body, { status: 429, statusText: 'Too Many Requests',
      headers: { 'Content-Type': 'application/json', 'Retry-After': String(wait),
        'X-Wx-Shared-Guard': kind || (daily ? 'daily-budget' : 'lockout') } });
  }
  function makeBufferedResponse(bodyText, response, extraHeaders = {}) {
    const headers = new Headers(response.headers);
    for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
    return new Response(bodyText, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  }
  async function underLock(name, fn) {
    if (navigator?.locks?.request) return navigator.locks.request(name, { mode: 'exclusive' }, fn);
    return fn();
  }
  /* Lets one caller abort its own wait without cancelling the shared network work
     that other callers (or the cache) are also depending on. */
  function raceAbort(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        v => { signal.removeEventListener('abort', onAbort); resolve(v); },
        e => { signal.removeEventListener('abort', onAbort); reject(e); }
      );
    });
  }

  /* Usage accounting: weighted daily total plus 10-second buckets for the
     rolling minute / hour windows. */
  function windowWait(recent, now, windowMs, cap, cost) {
    const inWin = recent.filter(e => now - e[0] < windowMs);
    let sum = inWin.reduce((s, e) => s + e[1], 0);
    if (sum === 0 || sum + cost <= cap) return 0;
    for (const e of inWin) {
      sum -= e[1];
      if (sum + cost <= cap) return Math.max(1000, e[0] + windowMs - now);
    }
    return windowMs;
  }
  async function reserveSlot(cost) {
    return underLock('wx-shared-api-daily-counter', async () => {
      const now = Date.now(), day = utcDay();
      let usage = safeRead(API.DAILY_KEY, fallbackDaily);
      if (!usage || usage.day !== day || !Number.isFinite(Number(usage.count))) usage = { day, count: 0, calls: 0, recent: [] };
      usage.count = Number(usage.count) || 0;
      usage.calls = Number(usage.calls) || 0;
      usage.recent = (Array.isArray(usage.recent) ? usage.recent : [])
        .filter(e => Array.isArray(e) && now - e[0] < 3600000 + 10000);
      if (usage.count + cost > API.DAILY_BUDGET) return { allowed: false, scope: 'day', usage, cost };
      const minuteWait = windowWait(usage.recent, now, 60000, API.MINUTE_BUDGET, cost);
      if (minuteWait) return { allowed: false, scope: 'minute', retryMs: minuteWait, usage, cost };
      const hourWait = windowWait(usage.recent, now, 3600000, API.HOURLY_BUDGET, cost);
      if (hourWait) return { allowed: false, scope: 'hour', retryMs: hourWait, usage, cost };

      usage.count = round2(usage.count + cost);
      usage.calls += 1;
      const bucket = Math.floor(now / 10000) * 10000;
      const last = usage.recent[usage.recent.length - 1];
      if (last && last[0] === bucket) last[1] = round2(last[1] + cost); else usage.recent.push([bucket, cost]);
      fallbackDaily = usage;
      safeWrite(API.DAILY_KEY, usage);
      if (usage.count >= API.WARNING_AT && warnedDay !== day) {
        warnedDay = day;
        log('shared-api-usage-warning', { day, count: usage.count, warningAt: API.WARNING_AT, hardLimit: API.DAILY_BUDGET });
        try { window.dispatchEvent(new CustomEvent('wx-api-usage-warning', { detail: usage })); } catch (_) {}
      }
      if (Math.floor(usage.count / 100) !== Math.floor((usage.count - cost) / 100)) log('shared-api-usage-checkpoint', { day, count: usage.count, calls: usage.calls });
      try { apiChannel?.postMessage({ type: 'usage', usage, from: TAB_ID }); } catch (_) {}
      return { allowed: true, usage, cost };
    });
  }
  async function markDailyExhausted() {
    return underLock('wx-shared-api-daily-counter', async () => {
      const day = utcDay();
      const usage = safeRead(API.DAILY_KEY, null);
      const next = usage && usage.day === day ? usage : { day, count: 0, calls: 0, recent: [] };
      next.count = Math.max(Number(next.count) || 0, API.DAILY_LIMIT);
      safeWrite(API.DAILY_KEY, next);
      fallbackDaily = next;
    });
  }

  /* A cached forecast fetched BEFORE a newer model run became available must not
     be reused for that run (it would be stamped as current but hold old data). */
  function newerRunSince(savedAt) {
    const runs = safeRead(API.RUN_STATE_KEY, {});
    const now = Date.now();
    for (const info of Object.values(runs || {})) {
      const avail = Number(info?.availabilityTime || 0) * 1000;
      if (avail > savedAt && avail <= now) return true;
    }
    return false;
  }

  async function cachedApiResponse(cacheKey, expectedUrl, opts = {}) {
    const rec = await getRecord(cacheKey);
    if (!rec || !rec.apiBody || Number(rec.cacheUntil) <= Date.now()) return null;
    if (rec.url && rec.url !== expectedUrl) return null;
    if (opts.runAware && newerRunSince(Number(rec.savedAt || 0))) return null;
    let body = rec.apiBody;
    if (opts.geoCount) {
      const have = Number(rec.geoCount || 0);
      const results = Array.isArray(body.results) ? body.results : [];
      // A smaller cached search can only answer a bigger one if it was not truncated.
      if (have < opts.geoCount && results.length >= have) return null;
      if (results.length > opts.geoCount) body = { ...body, results: results.slice(0, opts.geoCount) };
    }
    try {
      return new Response(JSON.stringify(body), { status: 200,
        headers: { 'Content-Type': 'application/json', 'X-Wx-Shared-Cache': 'hit' } });
    } catch (_) { return null; }
  }
  async function saveApiResponse(cacheKey, url, body, ttlMs = API.RESPONSE_TTL_MS, prefix = API.RESPONSE_PREFIX, extra = {}) {
    const now = Date.now();
    await putRecord(cacheKey, { key: cacheKey, url, savedAt: now, updatedAt: now,
      cacheUntil: now + ttlMs, apiBody: body, ...extra }, prefix);
  }
  function updateObservedMetaRun(metaUrl, body) {
    if (!body || typeof body !== 'object') return;
    const avail = Number(body.last_run_availability_time || 0);
    const init = Number(body.last_run_initialisation_time || 0);
    if (!avail && !init) return;
    const runs = safeRead(API.RUN_STATE_KEY, {});
    runs[metaUrl] = {
      availabilityTime: avail,
      initTime: init,
      updateInterval: Number(body.update_interval_seconds || 0),
      checkedAt: Date.now()
    };
    safeWrite(API.RUN_STATE_KEY, runs);
  }
  function nativeInitFor(init) {
    // Shared work gets its own timeout instead of any single caller's AbortSignal.
    const copy = Object.assign({}, init || {});
    delete copy.signal;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), API.FETCH_TIMEOUT_MS);
    copy.signal = ctrl.signal;
    return { init: copy, done: () => clearTimeout(timer) };
  }
  function isNwsPointsUrl(input) {
    try {
      const u = new URL(extractUrl(input), location.href);
      return u.hostname.toLowerCase() === 'api.weather.gov' && /^\/points\/-?[\d.]+,-?[\d.]+\/?$/.test(u.pathname);
    } catch (_) { return false; }
  }
  function guardedMetaFetch(input, init) { return guardedStaticFetch(input, init, API.META_PREFIX, API.META_TTL_MS, 'meta'); }
  /* Cached, de-duplicated GET for data that is free (not quota-counted) but slow-changing:
     Open-Meteo model metadata and NWS /points lookups. */
  async function guardedStaticFetch(input, init, prefix, ttlMs, kind) {
    const url = new URL(extractUrl(input), location.href).href;
    const key = prefix + hashText(url);
    const signal = init?.signal;
    if (localInFlight.has(key)) {
      const shared = await raceAbort(localInFlight.get(key), signal);
      return shared.clone();
    }
    const work = underLock('wx-shared-' + kind + '-request-' + hashText(url), async () => {
      const cached = await cachedApiResponse(key, url);
      if (cached) { log(`shared-${kind}-cache-hit`, { urlHash: hashText(url) }); return cached; }

      const native = nativeInitFor(init);
      let response;
      try { response = await nativeFetch(typeof input === 'string' || input instanceof URL ? url : input, native.init); }
      catch (err) { log('shared-meta-network-error', { urlHash: hashText(url), error: String(err) }); throw err; }
      finally { native.done(); }

      let bodyText = '';
      try { bodyText = await response.text(); } catch (_) {}
      if (response.ok && bodyText) {
        try {
          const body = JSON.parse(bodyText);
          if (body && typeof body === 'object') {
            if (kind === 'meta') updateObservedMetaRun(url, body);
            await saveApiResponse(key, url, body, ttlMs, prefix);
          }
        } catch (_) {}
      }
      return makeBufferedResponse(bodyText, response);
    });
    localInFlight.set(key, work);
    try { return (await raceAbort(work, signal)).clone(); }
    finally { if (localInFlight.get(key) === work) localInFlight.delete(key); }
  }
  function classifyRateLimit(bodyText, retryMs) {
    const daily = /daily api request limit|daily request limit|try again tomorrow/i.test(bodyText);
    const hourly = !daily && /hourly api request limit|next hour|hourly request limit/i.test(bodyText);
    const minutely = !daily && !hourly && /minutely api request limit|one minute|next minute|minutely request limit/i.test(bodyText);
    let until, reason;
    if (daily) {
      until = retryMs ? Date.now() + retryMs : nextUtcMidnightMs();
      reason = 'Daily Open-Meteo API request limit reached. Showing cached forecasts.';
    } else if (hourly) {
      until = retryMs ? Date.now() + retryMs : nextUtcHourMs();
      reason = 'Hourly Open-Meteo API request limit reached. Showing cached forecasts until the next hour.';
    } else if (minutely) {
      until = Date.now() + (retryMs || 65000);
      reason = 'Open-Meteo per-minute request limit reached. Showing cached forecasts briefly.';
    } else {
      until = Date.now() + (retryMs || API.NON_DAILY_LOCKOUT_MS);
      reason = 'Open-Meteo rate limit active. Showing cached forecasts.';
    }
    return { daily, until, reason };
  }
  async function guardedApiFetch(input, init) {
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (method !== 'GET') return nativeFetch(input, init);
    if (isMetaUrl(input)) return guardedMetaFetch(input, init);
    if (isNwsPointsUrl(input)) return guardedStaticFetch(input, init, API.NWS_PREFIX, API.NWS_POINTS_TTL_MS, 'nws-points');
    if (!quotaUrl(input)) return nativeFetch(input, init);

    const rawUrl = new URL(extractUrl(input), location.href).href;
    const geo = isGeocodeUrl(rawUrl);
    const url = canonicalUrl(rawUrl, geo ? ['count'] : []);
    const geoCount = geo ? (Number(new URL(rawUrl).searchParams.get('count')) || 10) : 0;
    const key = API.RESPONSE_PREFIX + hashText(url);
    const signal = init?.signal;
    const cacheOpts = geo ? { geoCount } : { runAware: ttlFor(rawUrl) === API.RESPONSE_TTL_MS };

    const inFlightKey = geo ? key + '_' + geoCount : key;
    if (localInFlight.has(inFlightKey)) {
      const shared = await raceAbort(localInFlight.get(inFlightKey), signal);
      return shared.clone();
    }
    const work = underLock('wx-shared-api-request-' + hashText(url), async () => {
      // Another tab or the other dashboard may have completed this exact request already.
      const cached = await cachedApiResponse(key, url, cacheOpts);
      if (cached) { log('shared-api-response-cache-hit', { urlHash: hashText(url) }); return cached; }

      const lock = currentLockout();
      if (lock) return makeBlockedResponse(lock.reason || 'Shared Open-Meteo rate-limit lockout active.', lock.until, !!lock.isDailyLimit);

      const cost = estimateCost(rawUrl);
      const slot = await reserveSlot(cost);
      if (!slot.allowed) {
        if (slot.scope === 'day') {
          const reason = `Daily API request limit exceeded: shared safety budget of ${API.DAILY_BUDGET.toLocaleString()} estimated calls reached (Open-Meteo allows ${API.DAILY_LIMIT.toLocaleString()}). Showing cached forecasts until the UTC day resets.`;
          const rec = { until: nextUtcMidnightMs(), setAt: Date.now(), isDailyLimit: true, reason, source: 'shared-safety-cap' };
          publishLockout(rec);
          return makeBlockedResponse(reason, rec.until, true, 'daily-budget');
        }
        const label = slot.scope === 'minute' ? 'per-minute' : 'hourly';
        const reason = `Request pacing: the shared ${label} safety budget is full. Showing cached forecasts and retrying shortly.`;
        const rec = { until: Date.now() + Math.max(60000, slot.retryMs), setAt: Date.now(), isDailyLimit: false, reason, source: `shared-${slot.scope}-cap` };
        publishLockout(rec);
        return makeBlockedResponse(reason, rec.until, false, `${slot.scope}-cap`);
      }

      const native = nativeInitFor(init);
      let response;
      try { response = await nativeFetch(typeof input === 'string' || input instanceof URL ? rawUrl : input, native.init); }
      catch (err) { log('shared-api-network-error', { urlHash: hashText(url), error: String(err) }); throw err; }
      finally { native.done(); }

      let bodyText = '';
      try { bodyText = await response.text(); } catch (_) {}

      if (response.status === 429) {
        const retryHeader = response.headers?.get?.('Retry-After');
        const retrySeconds = Number(retryHeader);
        const retryDate = Date.parse(retryHeader || '');
        const retryMs = Number.isFinite(retrySeconds) && retrySeconds > 0 ? retrySeconds * 1000
          : (Number.isFinite(retryDate) && retryDate > Date.now() ? retryDate - Date.now() : 0);
        const verdict = classifyRateLimit(bodyText, retryMs);
        if (verdict.daily) await markDailyExhausted();
        publishLockout({ until: verdict.until, setAt: Date.now(), isDailyLimit: verdict.daily,
          reason: verdict.reason, source: 'http-429' });
      } else if (response.ok && bodyText) {
        try {
          const body = JSON.parse(bodyText);
          if (body && typeof body === 'object') {
            await saveApiResponse(key, url, body, ttlFor(rawUrl), API.RESPONSE_PREFIX, geo ? { geoCount } : {});
          }
        } catch (_) { /* Non-JSON responses are deliberately not cached. */ }
      }
      return makeBufferedResponse(bodyText, response);
    });
    localInFlight.set(inFlightKey, work);
    try { return (await raceAbort(work, signal)).clone(); }
    finally { if (localInFlight.get(inFlightKey) === work) localInFlight.delete(inFlightKey); }
  }

  // Use one interception point for both pages. Metadata requests are cached
  // and deduplicated without counting against the daily quota; forecast,
  // ensemble, single-run and geocoding GETs are weighted and counted.
  if (!window.__wxSharedFetchGuardInstalled) {
    window.__wxSharedFetchGuardInstalled = true;
    window.fetch = (input, init) => guardedApiFetch(input, init);
  }

  async function hasNewModelRun(metaUrl, knownAvailabilityTime = 0) {
    try {
      const res = await guardedMetaFetch(metaUrl);
      if (!res.ok) return { hasNew: true, availabilityTime: 0, initTime: 0, error: `http-${res.status}` };
      const body = await res.json();
      const availabilityTime = Number(body?.last_run_availability_time || 0);
      const initTime = Number(body?.last_run_initialisation_time || 0);
      const known = Number(knownAvailabilityTime || 0);
      return {
        hasNew: !known || !availabilityTime || availabilityTime > known,
        availabilityTime,
        initTime,
        updateInterval: Number(body?.update_interval_seconds || 0)
      };
    } catch (err) {
      return { hasNew: true, availabilityTime: 0, initTime: 0, error: String(err) };
    }
  }

  function observedMetaRuns() {
    return safeRead(API.RUN_STATE_KEY, {});
  }

  function apiUsage() {
    const day = utcDay();
    const usage = safeRead(API.DAILY_KEY, fallbackDaily);
    const base = { warningAt: API.WARNING_AT, hardLimit: API.DAILY_BUDGET, officialLimit: API.DAILY_LIMIT,
      lockout: currentLockout() };
    return usage && usage.day === day
      ? { day, count: round2(Number(usage.count) || 0), calls: Number(usage.calls) || 0, ...base }
      : { day, count: 0, calls: 0, ...base };
  }
  /* Optional / background features (e.g. the national winter-alert scan) ask this
     first and skip their requests once the day's budget is getting used up. */
  function lowPriorityOk() {
    const u = apiUsage();
    return !u.lockout && u.count < API.LOW_PRIORITY_CUTOFF;
  }
  window.WxSharedApiGuard = { config: API, usage: apiUsage, lockout: currentLockout,
    clearExpiredLockout: currentLockout, hasNewModelRun, observedMetaRuns, diagnostics,
    estimateCost, lowPriorityOk, canonicalUrl };
  if (apiChannel) apiChannel.onmessage = event => {
    const msg = event?.data;
    if (!msg || msg.from === TAB_ID) return;
    if (msg.type === 'lockout' && msg.record && Number(msg.record.until) > Date.now()) {
      safeWrite(API.LOCKOUT_KEY, msg.record);
      log('shared-api-lockout-received', { until: msg.record.until, daily: !!msg.record.isDailyLimit });
    }
  };
  window.addEventListener('storage', event => {
    if (event.key === API.LOCKOUT_KEY && event.newValue) log('shared-api-lockout-storage-sync');
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => healthCheck().catch(() => {}), { once: true });
  else healthCheck().catch(() => {});
})();
