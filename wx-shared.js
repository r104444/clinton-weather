/* wx-shared.js — shared cache health, validation and recovery layer
   Used by index.html.
   IndexedDB: clinton_wx_shared_idb_v1 / payloads
*/
(() => {
  'use strict';

  const CFG = {
    DB_NAME: 'clinton_wx_shared_idb_v1',
    DB_VERSION: 2,
    STORE_NAME: 'payloads',
    DIAGNOSTICS_KEY: 'wx_cache_health_log_v1',
    MAX_DIAGNOSTICS: 40,
    MAX_RECORD_AGE_MS: 45 * 24 * 60 * 60 * 1000,
    MAX_MEMORY_ENTRIES: 200,
    MAX_API_MEMORY_ENTRIES: 120,
    OPEN_DB_TIMEOUT_MS: 8000,
    CLOCK_SKEW_TOLERANCE_MS: 5 * 60 * 1000
  };

  /* Shared Open-Meteo request guard configuration. It wraps the real fetch
     boundary so the dashboard (and its retry helpers) use the same lockout,
     weighted daily budget, short-lived response cache, metadata run-tracking,
     and cross-tab lock.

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
    RESPONSE_TTL_MS: 5 * 60 * 1000,              // forecast / ensemble / current conditions
    GEOCODE_TTL_MS: 24 * 60 * 60 * 1000,         // place search results barely change
    ARCHIVE_TTL_MS: 30 * 24 * 60 * 60 * 1000,    // historical data never changes
    SINGLE_RUN_TTL_MS: 6 * 60 * 60 * 1000,       // a pinned model run is immutable
    META_TTL_MS: 10 * 60 * 1000,
    NON_DAILY_LOCKOUT_MS: 15 * 60 * 1000,
    MAX_NON_DAILY_LOCKOUT_MS: 24 * 60 * 60 * 1000,
    FETCH_TIMEOUT_MS: 30000
  };

  const OPEN_METEO_HOSTS = new Set([
    'api.open-meteo.com',
    'ensemble-api.open-meteo.com',
    'single-runs-api.open-meteo.com',
    'geocoding-api.open-meteo.com',
    'archive-api.open-meteo.com'
  ]);
  const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
  const SORTED_LIST_PARAMS = new Set(['daily', 'hourly', 'current', 'minutely_15', 'models']);
  const NWS_POINTS_RE = /^\/points\/-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?\/?$/;
  const WINDOW_BUCKET_MS = 10000;
  const HOUR_MS = 60 * 60 * 1000;

  const TAB_ID = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const memory = new Map();    // forecast / dashboard records
  const apiMemory = new Map(); // short-lived API / meta / NWS records (kept separate so they never evict forecasts)
  let dbPromise = null;
  let idbUnavailable = false;

  /* ── Shared storage & utility helpers ──────────────────────────────────── */
  function safeRead(key, fallback) {
    try {
      const v = JSON.parse(localStorage.getItem(key) || 'null');
      return v == null ? fallback : v;
    } catch (_) {
      return fallback;
    }
  }

  function safeWrite(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (_) {
      return false;
    }
  }

  function isApiCacheKey(key) {
    return typeof key === 'string' && (
      key.startsWith(API.RESPONSE_PREFIX) ||
      key.startsWith(API.META_PREFIX) ||
      key.startsWith(API.NWS_PREFIX)
    );
  }

  function isExpiredApiRecord(record, now = Date.now()) {
    const until = Number(record?.cacheUntil);
    return !Number.isFinite(until) || until <= now;
  }

  function setLru(map, key, value, maxEntries) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    if (map.size > maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
  }

  function setCacheMemory(key, value) {
    if (isApiCacheKey(key)) setLru(apiMemory, key, value, CFG.MAX_API_MEMORY_ENTRIES);
    else setLru(memory, key, value, CFG.MAX_MEMORY_ENTRIES);
  }

  function getCacheMemory(key) {
    if (isApiCacheKey(key)) return apiMemory.has(key) ? apiMemory.get(key) : undefined;
    return memory.has(key) ? memory.get(key) : undefined;
  }

  function hasCacheMemory(key) {
    return isApiCacheKey(key) ? apiMemory.has(key) : memory.has(key);
  }

  function clearCacheMemory(key) {
    memory.delete(key);
    apiMemory.delete(key);
  }

  let diagBuffer = null;
  let diagFlushTimer = null;

  function flushDiagnostics() {
    if (diagFlushTimer) { clearTimeout(diagFlushTimer); diagFlushTimer = null; }
    if (!diagBuffer) return;
    safeWrite(CFG.DIAGNOSTICS_KEY, diagBuffer.slice(-CFG.MAX_DIAGNOSTICS));
  }

  function ensureDiagBuffer() {
    if (!diagBuffer) {
      const old = safeRead(CFG.DIAGNOSTICS_KEY, []);
      diagBuffer = Array.isArray(old) ? old.slice(-CFG.MAX_DIAGNOSTICS) : [];
    }
    return diagBuffer;
  }

  function log(event, details = {}) {
    const entry = { at: Date.now(), event, details, tab: TAB_ID };
    const list = ensureDiagBuffer();
    list.push(entry);
    if (list.length > CFG.MAX_DIAGNOSTICS) list.splice(0, list.length - CFG.MAX_DIAGNOSTICS);
    if (!diagFlushTimer) {
      diagFlushTimer = setTimeout(flushDiagnostics, 150);
    }
    try { window.dispatchEvent(new CustomEvent('wx-cache-health', { detail: entry })); } catch (_) {}
  }

  function diagnostics() {
    return ensureDiagBuffer().slice();
  }

  window.addEventListener('pagehide', flushDiagnostics);
  window.addEventListener('beforeunload', flushDiagnostics);

  function recordTimestamp(record) {
    return Number(record?.updatedAt || record?.savedAt || record?.ts || 0) || 0;
  }

  function isValidTimestamp(ts, now) {
    if (ts == null) return true;
    if (typeof ts === 'boolean') return false;
    if (typeof ts === 'string' && ts.trim() === '') return false;
    const n = Number(ts);
    return Number.isFinite(n) && n > 0 && n <= now + CFG.CLOCK_SKEW_TOLERANCE_MS;
  }

  /* ── IndexedDB lifecycle & helpers ─────────────────────────────────────── */
  function openDb() {
    if (idbUnavailable) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    if (typeof indexedDB === 'undefined') {
      idbUnavailable = true;
      log('indexeddb-unavailable');
      return Promise.resolve(null);
    }
    let shouldCachePromise = true;
    const promise = new Promise(resolve => {
      let settled = false;
      let timer = null;
      const finish = (value, resetPromise = false) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (resetPromise) {
          shouldCachePromise = false;
          if (dbPromise === promise) dbPromise = null;
        }
        resolve(value);
      };
      timer = setTimeout(() => {
        log('database-open-timeout');
        finish(null, true);
      }, CFG.OPEN_DB_TIMEOUT_MS);

      try {
        const req = indexedDB.open(CFG.DB_NAME, CFG.DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(CFG.STORE_NAME)) {
            db.createObjectStore(CFG.STORE_NAME, { keyPath: 'key' });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          if (settled) {
            try { db.close(); } catch (_) {}
            return;
          }
          db.onversionchange = () => {
            try { db.close(); } catch (_) {}
            if (dbPromise === promise) dbPromise = null;
            log('database-version-change');
          };
          db.onclose = () => {
            if (dbPromise === promise) dbPromise = null;
            log('database-closed');
          };
          finish(db, false);
        };
        req.onerror = () => {
          log('database-open-error', { error: req.error?.name || 'unknown' });
          finish(null, true);
        };
        req.onblocked = () => log('database-open-blocked');
      } catch (err) {
        log('database-open-exception', { error: String(err) });
        finish(null, true);
      }
    });
    if (shouldCachePromise) dbPromise = promise;
    return promise;
  }

  function openTx(db, mode) {
    try {
      return db.transaction(CFG.STORE_NAME, mode);
    } catch (err) {
      if (err?.name === 'InvalidStateError') dbPromise = null;
      return null;
    }
  }

  /* ── Record validation & quality scoring ───────────────────────────────── */
  function validForecastPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    let hasValidSection = false;
    for (const sectionName of ['daily', 'hourly']) {
      const section = payload[sectionName];
      if (section == null) continue;
      if (typeof section !== 'object' || Array.isArray(section) || !Array.isArray(section.time) || section.time.length === 0) {
        return false;
      }
      for (const [name, value] of Object.entries(section)) {
        if (Array.isArray(value) && name !== 'time' && value.length !== section.time.length) return false;
      }
      hasValidSection = true;
    }
    return hasValidSection;
  }

  function validateRecord(key, record) {
    if (typeof key !== 'string' || !key) return { ok: false, reason: 'invalid-key' };
    if (!record || typeof record !== 'object' || Array.isArray(record)) return { ok: false, reason: 'not-an-object' };
    if (record.key !== key) return { ok: false, reason: 'key-mismatch' };
    const now = Date.now();
    for (const field of ['savedAt', 'updatedAt', 'ts']) {
      if (!isValidTimestamp(record[field], now)) return { ok: false, reason: `invalid-${field}` };
    }
    if (record.payload != null && !validForecastPayload(record.payload)) return { ok: false, reason: 'invalid-payload-shape' };
    if (record.data && typeof record.data === 'object' && (record.data.daily || record.data.hourly) && !validForecastPayload(record.data)) {
      return { ok: false, reason: 'invalid-data-shape' };
    }
    if (record.det && typeof record.det === 'object' && (record.det.daily || record.det.hourly) && !validForecastPayload(record.det)) {
      return { ok: false, reason: 'invalid-deterministic-shape' };
    }
    if (record.apiBody != null && typeof record.apiBody !== 'object') return { ok: false, reason: 'invalid-api-body' };
    const stamp = recordTimestamp(record);
    if (stamp && now - stamp > CFG.MAX_RECORD_AGE_MS) return { ok: true, stale: true, reason: 'older-than-retention-window' };
    return { ok: true, stale: false, reason: null };
  }

  function recordQuality(record) {
    const payload = record?.payload || record?.data || record?.det || record || {};
    let score = 0;
    for (const sectionName of ['daily', 'hourly']) {
      const section = payload?.[sectionName];
      if (section && !Array.isArray(section) && Array.isArray(section.time)) {
        const variableCount = Object.entries(section)
          .filter(([name, val]) => name !== 'time' && Array.isArray(val)).length;
        score += section.time.length * Math.max(1, variableCount);
      }
    }
    return score;
  }

  /* ── Cache CRUD & recovery ─────────────────────────────────────────────── */
  function deleteMany(db, items) {
    if (!db || !items.length) return Promise.resolve(0);
    for (const item of items) clearCacheMemory(item.key);
    return new Promise(resolve => {
      const tx = openTx(db, 'readwrite');
      if (!tx) return resolve(0);
      let settled = false;
      const finish = count => { if (!settled) { settled = true; resolve(count); } };
      tx.oncomplete = () => {
        if (items.length <= 5) {
          for (const item of items) log('record-removed', { key: item.key, reason: item.reason });
        } else {
          const reasons = {};
          for (const item of items) reasons[item.reason] = (reasons[item.reason] || 0) + 1;
          log('records-removed-batch', { count: items.length, reasons });
        }
        finish(items.length);
      };
      tx.onerror = () => {
        log('record-remove-error', { count: items.length, error: tx.error?.name || 'unknown' });
        finish(0);
      };
      tx.onabort = () => {
        log('record-remove-abort', { count: items.length, error: tx.error?.name || 'unknown' });
        finish(0);
      };
      try {
        const store = tx.objectStore(CFG.STORE_NAME);
        for (const item of items) store.delete(item.key);
      } catch (err) {
        if (err?.name === 'InvalidStateError') dbPromise = null;
        log('record-remove-exception', { count: items.length, error: String(err) });
        try { tx.abort(); } catch (_) {}
        finish(0);
      }
    });
  }

  async function deleteRecord(key, reason = 'invalid-record') {
    clearCacheMemory(key);
    const db = await openDb();
    if (!db) { log('record-invalid-memory-cleared', { key, reason }); return false; }
    return new Promise(resolve => {
      const tx = openTx(db, 'readwrite');
      if (!tx) { log('record-remove-error', { key, reason, error: 'transaction-unavailable' }); return resolve(false); }
      let settled = false;
      const finish = ok => { if (!settled) { settled = true; resolve(ok); } };
      tx.oncomplete = () => { log('record-removed', { key, reason }); finish(true); };
      tx.onerror = () => { log('record-remove-error', { key, reason, error: tx.error?.name || 'unknown' }); finish(false); };
      tx.onabort = () => { log('record-remove-abort', { key, reason, error: tx.error?.name || 'unknown' }); finish(false); };
      try {
        tx.objectStore(CFG.STORE_NAME).delete(key);
      } catch (err) {
        if (err?.name === 'InvalidStateError') dbPromise = null;
        log('record-remove-exception', { key, reason, error: String(err) });
        try { tx.abort(); } catch (_) {}
        finish(false);
      }
    });
  }

  async function getRecord(key) {
    if (hasCacheMemory(key)) {
      const cached = getCacheMemory(key);
      const verdict = validateRecord(key, cached);
      if (verdict.ok) {
        setCacheMemory(key, cached);
        if (verdict.stale) log('stale-record-served-as-fallback', { key });
        return cached;
      }
      clearCacheMemory(key);
    }
    const db = await openDb();
    if (!db) return null;
    return new Promise(resolve => {
      const tx = openTx(db, 'readonly');
      if (!tx) return resolve(null);
      let settled = false;
      const finish = value => { if (!settled) { settled = true; resolve(value); } };
      tx.onerror = () => { log('record-read-error', { key, error: tx.error?.name || 'unknown' }); finish(null); };
      tx.onabort = () => { log('record-read-abort', { key, error: tx.error?.name || 'unknown' }); finish(null); };
      try {
        const req = tx.objectStore(CFG.STORE_NAME).get(key);
        req.onsuccess = async () => {
          try {
            const value = req.result || null;
            if (!value) return finish(null);
            const verdict = validateRecord(key, value);
            if (!verdict.ok) {
              await deleteRecord(key, verdict.reason);
              return finish(null);
            }
            setCacheMemory(key, value);
            if (verdict.stale) log('stale-record-served-as-fallback', { key });
            finish(value);
          } catch (err) {
            log('record-read-exception', { key, error: String(err) });
            finish(null);
          }
        };
        req.onerror = () => { log('record-read-error', { key, error: req.error?.name || 'unknown' }); finish(null); };
      } catch (err) {
        if (err?.name === 'InvalidStateError') dbPromise = null;
        log('record-read-exception', { key, error: String(err) });
        finish(null);
      }
    });
  }

  function pruneExpiredApi(db) {
    return new Promise(resolve => {
      const tx = openTx(db, 'readwrite');
      if (!tx) return resolve(0);
      let settled = false;
      let removed = 0;
      const finish = count => { if (!settled) { settled = true; resolve(count); } };
      tx.oncomplete = () => { if (removed) log('quota-prune-expired-api', { removed }); finish(removed); };
      tx.onerror = () => finish(0);
      tx.onabort = () => finish(0);
      try {
        const store = tx.objectStore(CFG.STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => {
          try {
            const now = Date.now();
            const records = Array.isArray(req.result) ? req.result : [];
            for (
