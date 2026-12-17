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
            // Timed out earlier; avoid leaking the late connection.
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
    // Note: multi-location Open-Meteo responses are JSON arrays, so arrays are valid here.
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
      // Drop corrupt memory entry first and check IDB in case another tab healed it.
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
            for (const r of records) {
              if (r && isApiCacheKey(r.key) && isExpiredApiRecord(r, now)) {
                store.delete(r.key);
                clearCacheMemory(r.key);
                removed++;
              }
            }
          } catch (_) {
            try { tx.abort(); } catch (__) {}
            finish(0);
          }
        };
        req.onerror = () => finish(0);
      } catch (err) {
        if (err?.name === 'InvalidStateError') dbPromise = null;
        try { tx.abort(); } catch (_) {}
        finish(0);
      }
    });
  }

  function pruneNamespace(db, prefix, keepKey) {
    if (!prefix) return Promise.resolve(0);
    return new Promise(resolve => {
      const tx = openTx(db, 'readwrite');
      if (!tx) return resolve(0);
      let settled = false;
      let count = 0;
      const finish = removed => { if (!settled) { settled = true; resolve(removed); } };
      tx.oncomplete = () => { if (count) log('quota-prune', { prefix, removed: count }); finish(count); };
      tx.onerror = () => finish(0);
      tx.onabort = () => finish(0);
      try {
        const store = tx.objectStore(CFG.STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => {
          try {
            const records = (Array.isArray(req.result) ? req.result : [])
              .filter(r => r && typeof r.key === 'string' && r.key.startsWith(prefix) && r.key !== keepKey)
              .sort((a, b) => recordTimestamp(a) - recordTimestamp(b));
            count = Math.min(records.length, Math.max(1, Math.ceil(records.length * 0.2)));
            for (const r of records.slice(0, count)) {
              store.delete(r.key);
              clearCacheMemory(r.key);
            }
          } catch (_) {
            try { tx.abort(); } catch (__) {}
            finish(0);
          }
        };
        req.onerror = () => finish(0);
      } catch (err) {
        if (err?.name === 'InvalidStateError') dbPromise = null;
        try { tx.abort(); } catch (_) {}
        finish(0);
      }
    });
  }

  async function putRecord(key, record, namespacePrefix) {
    const verdict = validateRecord(key, record);
    if (!verdict.ok) { log('write-rejected', { key, reason: verdict.reason }); return false; }
    const db = await openDb();
    if (!db) { setCacheMemory(key, record); log('write-memory-only', { key }); return false; }

    // Atomic read-compare-write in one readwrite transaction protects the last
    // known good (non-stale) forecast from a substantially less complete replacement.
    const attemptWrite = (activeDb, checkQuality) => new Promise(resolve => {
      const tx = openTx(activeDb, 'readwrite');
      if (!tx) return resolve('failed');
      let settled = false;
      let outcome = 'failed';
      const finish = status => { if (!settled) { settled = true; resolve(status); } };
      tx.oncomplete = () => finish(outcome === 'rejected' ? 'rejected' : 'written');
      tx.onerror = () => finish('failed');
      tx.onabort = () => finish(outcome === 'rejected' ? 'rejected' : 'failed');
      try {
        const store = tx.objectStore(CFG.STORE_NAME);
        const putNow = () => {
          outcome = 'writing';
          store.put(record);
        };
        if (!checkQuality || isApiCacheKey(key)) { putNow(); return; }
        const getReq = store.get(key);
        getReq.onsuccess = () => {
          const previous = getReq.result || null;
          if (previous) {
            const prevVerdict = validateRecord(key, previous);
            const oldQuality = recordQuality(previous);
            const newQuality = recordQuality(record);
            if (prevVerdict.ok && !prevVerdict.stale && oldQuality > 0 && newQuality > 0 && newQuality < oldQuality * 0.75) {
              outcome = 'rejected';
              log('write-rejected-preserving-last-good', { key, oldQuality, newQuality });
              return;
            }
          }
          putNow();
        };
        getReq.onerror = event => { event.preventDefault(); putNow(); };
      } catch (err) {
        if (err?.name === 'InvalidStateError') dbPromise = null;
        try { tx.abort(); } catch (_) {}
        finish('failed');
      }
    });

    let result = await attemptWrite(db, true);
    if (result === 'rejected') return false;
    setCacheMemory(key, record);
    if (result === 'written') { log('record-written', { key }); return true; }

    log('write-failed-attempting-recovery', { key });
    let retryDb = await openDb();
    if (!retryDb) { log('write-recovery-failed', { key }); return false; }

    // Stage 1: reclaim expired API/meta/NWS cache entries before evicting valid data.
    const expiredRemoved = await pruneExpiredApi(retryDb);
    if (expiredRemoved > 0) {
      retryDb = await openDb();
      if (retryDb && await attemptWrite(retryDb, false) === 'written') {
        log('write-recovered-after-prune', { key, stage: 'expired-api' });
        return true;
      }
    }

    // Stage 2: evict the oldest 20% within this namespace and retry once.
    retryDb = await openDb();
    if (retryDb) {
      await pruneNamespace(retryDb, namespacePrefix, key);
      retryDb = await openDb();
      if (retryDb && await attemptWrite(retryDb, false) === 'written') {
        log('write-recovered-after-prune', { key, stage: 'namespace' });
        return true;
      }
    }
    log('write-recovery-failed', { key });
    return false;
  }

  async function healthCheck() {
    const db = await openDb();
    if (!db) return { available: false, checked: 0, removed: 0 };
    return new Promise(resolve => {
      const tx = openTx(db, 'readonly');
      if (!tx) return resolve({ available: false, checked: 0, removed: 0, error: 'transaction-unavailable' });
      let settled = false;
      const finish = result => { if (!settled) { settled = true; resolve(result); } };
      tx.onerror = () => finish({ available: true, checked: 0, removed: 0, error: tx.error?.name || 'read-failed' });
      tx.onabort = () => finish({ available: false, checked: 0, removed: 0, error: tx.error?.name || 'aborted' });
      try {
        const req = tx.objectStore(CFG.STORE_NAME).getAll();
        req.onsuccess = async () => {
          try {
            const records = Array.isArray(req.result) ? req.result : [];
            const now = Date.now();
            const toDelete = [];
            for (const record of records) {
              const key = record?.key;
              if (typeof key !== 'string' || !key) {
                log('unkeyed-corrupt-record-found', { reason: 'invalid-key' });
                continue;
              }
              if (isApiCacheKey(key) && isExpiredApiRecord(record, now)) {
                toDelete.push({ key, reason: 'expired-api-response' });
                continue;
              }
              const verdict = validateRecord(key, record);
              if (!verdict.ok) {
                toDelete.push({ key, reason: verdict.reason });
              } else if (!isApiCacheKey(key)) {
                setCacheMemory(key, record);
              }
            }
            const removed = toDelete.length ? await deleteMany(db, toDelete) : 0;
            log('health-check-complete', { checked: records.length, removed });
            finish({ available: true, checked: records.length, removed });
          } catch (err) {
            finish({ available: false, checked: 0, removed: 0, error: String(err) });
          }
        };
        req.onerror = () => finish({ available: true, checked: 0, removed: 0, error: 'read-failed' });
      } catch (err) {
        if (err?.name === 'InvalidStateError') dbPromise = null;
        finish({ available: false, checked: 0, removed: 0, error: String(err) });
      }
    });
  }

  window.WxSharedCacheHealth = {
    CFG,
    TAB_ID,
    validateRecord,
    getRecord,
    putRecord,
    deleteRecord,
    healthCheck,
    diagnostics,
    log
  };

  /* ── Shared Open-Meteo request guard ───────────────────────────────────── */
  const nativeFetch = window.fetch.bind(window);
  const localInFlight = new Map();
  let fallbackDaily = { day: '', count: 0, calls: 0, recent: [] };
  let fallbackLockout = null;
  let warnedDay = '';
  const apiChannel = (() => {
    try { return typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(API.CHANNEL) : null; }
    catch (_) { return null; }
  })();

  function utcDay() { return new Date().toISOString().slice(0, 10); }
  function nextUtcMidnightMs() {
    const nextUtc = new Date();
    nextUtc.setUTCHours(24, 0, 0, 0);
    return nextUtc.getTime();
  }
  function nextUtcHourMs() {
    const d = new Date();
    d.setUTCMinutes(0, 0, 0);
    return d.getTime() + HOUR_MS;
  }
  function round2(n) { return Math.round(n * 100) / 100; }
  function baseHref() { return typeof location !== 'undefined' && location.href ? location.href : undefined; }
  function extractUrl(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    if (input && typeof input.url === 'string') return input.url;
    return String(input);
  }
  function parseUrl(input) {
    try { return new URL(extractUrl(input), baseHref()); }
    catch (_) { return null; }
  }
  function isMetaParsed(u) {
    return !!u && OPEN_METEO_HOSTS.has(u.hostname.toLowerCase()) && u.pathname.endsWith('/static/meta.json');
  }
  function isQuotaParsed(u) {
    return !!u && !u.pathname.endsWith('/static/meta.json') && OPEN_METEO_HOSTS.has(u.hostname.toLowerCase());
  }
  function isGeocodeParsed(u) {
    return !!u && u.hostname.toLowerCase() === 'geocoding-api.open-meteo.com';
  }
  function isNwsPointsParsed(u) {
    return !!u && u.hostname.toLowerCase() === 'api.weather.gov' && NWS_POINTS_RE.test(u.pathname);
  }
  function hashText(value) {
    let h = 2166136261;
    for (let i = 0; i < value.length; i++) {
      h ^= value.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  /* Canonical form of a request URL: parameters sorted, variable/model lists
     deduplicated and sorted (coordinate order in latitude/longitude is preserved).
     Two pages asking for the same data with different parameter order share one
     cache entry and one network request. Geocoding drops "count" so a larger
     cached search can answer a smaller one. */
  function canonicalUrlFromParsed(u, dropParams = []) {
    const dropSet = dropParams.length ? new Set(dropParams) : null;
    const entries = [];
    u.searchParams.forEach((value, name) => {
      if (dropSet && dropSet.has(name)) return;
      if (SORTED_LIST_PARAMS.has(name)) {
        value = Array.from(new Set(value.split(',').map(s => s.trim()).filter(Boolean))).sort().join(',');
      }
      entries.push([name, value]);
    });
    entries.sort((a, b) => a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1));
    const qs = entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    return qs ? `${u.origin}${u.pathname}?${qs}` : `${u.origin}${u.pathname}`;
  }
  function canonicalUrl(href, dropParams = []) {
    return canonicalUrlFromParsed(new URL(href, baseHref()), dropParams);
  }

  function listCount(value) {
    return value ? new Set(String(value).split(',').map(s => s.trim()).filter(Boolean)).size : 0;
  }

  /* Estimated weight of a request, in Open-Meteo "API calls". Deliberately a little
     pessimistic: variables x models x locations x forecast length. */
  function estimateCostFromParsed(u) {
    try {
      if (u.hostname.toLowerCase() === 'geocoding-api.open-meteo.com') return 1;
      const p = u.searchParams;
      const locations = Math.max(1, String(p.get('latitude') || '').split(',').map(s => s.trim()).filter(Boolean).length);
      const vars = listCount(p.get('daily')) + listCount(p.get('hourly')) + listCount(p.get('current')) + listCount(p.get('minutely_15'));
      const models = Math.max(1, listCount(p.get('models')));
      const pastDays = Math.max(0, Number(p.get('past_days')) || 0);
      const hasForecastDays = p.has('forecast_days') && p.get('forecast_days').trim() !== '';
      let days = hasForecastDays ? Number(p.get('forecast_days')) : NaN;
      if (p.get('start_date') && p.get('end_date')) {
        const span = (Date.parse(p.get('end_date')) - Date.parse(p.get('start_date'))) / 86400000 + 1;
        if (Number.isFinite(span) && span > 0) days = span;
      }
      if (!Number.isFinite(days) || days < 0 || (days === 0 && pastDays === 0)) {
        days = p.get('current') && !p.get('daily') && !p.get('hourly') ? 1 : 7;
      }
      days += pastDays;
      const varUnits = Math.max(1, Math.max(1, vars) * models / 10);
      const dayUnits = Math.max(1, days / 14);
      return Math.max(1, round2(locations * varUnits * dayUnits));
    } catch (_) {
      return 1;
    }
  }

  function estimateCost(href) {
    try { return estimateCostFromParsed(new URL(href, baseHref())); } catch (_) { return 1; }
  }

  function ttlForParsed(u) {
    if (!u) return API.RESPONSE_TTL_MS;
    const host = u.hostname.toLowerCase();
    if (host === 'geocoding-api.open-meteo.com') return API.GEOCODE_TTL_MS;
    if (host === 'archive-api.open-meteo.com') return API.ARCHIVE_TTL_MS;
    if (host === 'single-runs-api.open-meteo.com' && u.searchParams.get('run')) return API.SINGLE_RUN_TTL_MS;
    return API.RESPONSE_TTL_MS;
  }

  function currentLockout() {
    const rec = safeRead(API.LOCKOUT_KEY, fallbackLockout);
    if (!rec || typeof rec !== 'object') return null;
    const until = Number(rec.until);
    if (!Number.isFinite(until) || until <= 0 || Date.now() >= until) {
      fallbackLockout = null;
      try { localStorage.removeItem(API.LOCKOUT_KEY); } catch (_) {}
      return null;
    }
    return rec;
  }

  function publishLockout(rec) {
    const until = Number(rec?.until);
    if (!Number.isFinite(until) || until <= Date.now()) return;
    const existing = currentLockout();
    // Never let a shorter/older lockout shorten an active longer or daily lockout.
    if (existing && until <= Number(existing.until) && !(rec.isDailyLimit && !existing.isDailyLimit)) return;
    fallbackLockout = rec;
    safeWrite(API.LOCKOUT_KEY, rec);
    try { apiChannel?.postMessage({ type: 'lockout', record: rec, from: TAB_ID }); } catch (_) {}
    log('shared-api-lockout-set', { until, daily: !!rec.isDailyLimit, reason: rec.reason });
  }

  function makeBlockedResponse(reason, until, daily = false, kind = '') {
    const wait = Math.max(1, Math.ceil((until - Date.now()) / 1000));
    const body = JSON.stringify({ reason, message: reason, error: reason, isDailyLimit: daily });
    return new Response(body, {
      status: 429,
      statusText: 'Too Many Requests',
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': String(wait),
        'X-Wx-Shared-Guard': kind || (daily ? 'daily-budget' : 'lockout')
      }
    });
  }

  function makeBufferedResponse(bodyText, response, extraHeaders = {}) {
    const headers = new Headers(response.headers);
    // Body has already been read/decoded by fetch().text(), so drop stale wire headers.
    headers.delete('content-encoding');
    headers.delete('content-length');
    headers.delete('transfer-encoding');
    for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
    const body = NULL_BODY_STATUSES.has(response.status) ? null : bodyText;
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  }

  async function underLock(name, fn) {
    if (typeof navigator !== 'undefined' && navigator?.locks?.request) {
      return navigator.locks.request(name, { mode: 'exclusive' }, fn);
    }
    return fn();
  }

  function requestSignal(input, init) {
    if (init?.signal) return init.signal;
    if (typeof Request !== 'undefined' && input instanceof Request) return input.signal;
    return undefined;
  }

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
  function normalizeRecent(recent, now) {
    if (!Array.isArray(recent)) return [];
    const cleaned = [];
    for (const entry of recent) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const ts = Number(entry[0]);
      const val = Number(entry[1]);
      if (!Number.isFinite(ts) || !Number.isFinite(val) || val <= 0) continue;
      if (now - ts < -60000 || now - ts >= HOUR_MS + WINDOW_BUCKET_MS) continue;
      cleaned.push([ts, val]);
    }
    cleaned.sort((a, b) => a[0] - b[0]);
    return cleaned;
  }

  function windowWait(recent, now, windowMs, cap, cost) {
    const inWin = recent.filter(e => now - e[0] < windowMs);
    let sum = inWin.reduce((s, e) => s + e[1], 0);
    if (sum === 0 || sum + cost <= cap) return 0;
    for (const e of inWin) {
      sum -= e[1];
      if (sum + cost <= cap) return Math.min(windowMs, Math.max(1000, e[0] + windowMs - now));
    }
    return windowMs;
  }

  async function reserveSlot(cost) {
    return underLock('wx-shared-api-daily-counter', async () => {
      const now = Date.now();
      const day = utcDay();
      let usage = safeRead(API.DAILY_KEY, fallbackDaily);
      const recentCarry = normalizeRecent(usage?.recent, now);
      if (!usage || usage.day !== day || !Number.isFinite(Number(usage.count))) {
        usage = { day, count: 0, calls: 0, recent: recentCarry };
      } else {
        usage.count = Math.max(0, Number(usage.count) || 0);
        usage.calls = Math.max(0, Number(usage.calls) || 0);
        usage.recent = recentCarry;
      }

      if (usage.count + cost > API.DAILY_BUDGET) return { allowed: false, scope: 'day', usage, cost };
      const minuteWait = windowWait(usage.recent, now, 60000, API.MINUTE_BUDGET, cost);
      if (minuteWait) return { allowed: false, scope: 'minute', retryMs: minuteWait, usage, cost };
      const hourWait = windowWait(usage.recent, now, HOUR_MS, API.HOURLY_BUDGET, cost);
      if (hourWait) return { allowed: false, scope: 'hour', retryMs: hourWait, usage, cost };

      usage.count = round2(usage.count + cost);
      usage.calls += 1;
      const bucket = Math.floor(now / WINDOW_BUCKET_MS) * WINDOW_BUCKET_MS;
      const lastBucket = usage.recent[usage.recent.length - 1];
      if (lastBucket && lastBucket[0] === bucket) {
        lastBucket[1] = round2(lastBucket[1] + cost);
      } else if (!lastBucket || bucket > lastBucket[0]) {
        usage.recent.push([bucket, cost]);
      } else {
        const existingBucket = usage.recent.find(e => e[0] === bucket);
        if (existingBucket) existingBucket[1] = round2(existingBucket[1] + cost);
        else {
          usage.recent.push([bucket, cost]);
          usage.recent.sort((a, b) => a[0] - b[0]);
        }
      }

      fallbackDaily = usage;
      safeWrite(API.DAILY_KEY, usage);
      if (usage.count >= API.WARNING_AT && warnedDay !== day) {
        warnedDay = day;
        log('shared-api-usage-warning', { day, count: usage.count, warningAt: API.WARNING_AT, hardLimit: API.DAILY_BUDGET });
        try { window.dispatchEvent(new CustomEvent('wx-api-usage-warning', { detail: usage })); } catch (_) {}
      }
      if (Math.floor(usage.count / 100) !== Math.floor((usage.count - cost) / 100)) {
        log('shared-api-usage-checkpoint', { day, count: usage.count, calls: usage.calls });
      }
      try { apiChannel?.postMessage({ type: 'usage', usage, from: TAB_ID }); } catch (_) {}
      return { allowed: true, usage, cost };
    });
  }

  async function markDailyExhausted() {
    return underLock('wx-shared-api-daily-counter', async () => {
      const day = utcDay();
      const usage = safeRead(API.DAILY_KEY, fallbackDaily);
      const next = usage && usage.day === day ? { ...usage } : { day, count: 0, calls: 0, recent: [] };
      next.count = Math.max(Number(next.count) || 0, API.DAILY_LIMIT);
      safeWrite(API.DAILY_KEY, next);
      fallbackDaily = next;
    });
  }

  /* A cached forecast fetched BEFORE a newer model run became available must not
     be reused for that run (it would be stamped as current but hold old data). */
  function newerRunSince(savedAt) {
    const saved = Number(savedAt);
    if (!Number.isFinite(saved) || saved <= 0) return true;
    const runs = safeRead(API.RUN_STATE_KEY, {});
    const now = Date.now();
    for (const info of Object.values(runs || {})) {
      const avail = Number(info?.availabilityTime || 0) * 1000;
      if (Number.isFinite(avail) && avail > saved && avail <= now) return true;
    }
    return false;
  }

  async function cachedApiResponse(cacheKey, expectedUrl, opts = {}) {
    const rec = await getRecord(cacheKey);
    if (!rec || !rec.apiBody) return null;
    if (isExpiredApiRecord(rec)) {
      deleteRecord(cacheKey, 'expired-api-response').catch(() => {});
      return null;
    }
    if (rec.url && rec.url !== expectedUrl) return null;
    if (opts.runAware && newerRunSince(rec.savedAt)) {
      deleteRecord(cacheKey, 'superseded-by-new-run').catch(() => {});
      return null;
    }
    let body = rec.apiBody;
    if (opts.geoCount) {
      const have = Number(rec.geoCount || 0);
      const results = Array.isArray(body.results) ? body.results : [];
      // A smaller cached search can only answer a bigger one if it was not truncated.
      if (have < opts.geoCount && results.length >= have) return null;
      if (results.length > opts.geoCount) body = { ...body, results: results.slice(0, opts.geoCount) };
    }
    try {
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'X-Wx-Shared-Cache': 'hit' }
      });
    } catch (_) {
      return null;
    }
  }

  async function saveApiResponse(cacheKey, url, body, ttlMs = API.RESPONSE_TTL_MS, prefix = API.RESPONSE_PREFIX, extra = {}) {
    const now = Date.now();
    await putRecord(cacheKey, {
      key: cacheKey,
      url,
      savedAt: now,
      updatedAt: now,
      cacheUntil: now + ttlMs,
      apiBody: body,
      ...extra
    }, prefix);
  }

  async function updateObservedMetaRun(metaUrl, body) {
    if (!body || typeof body !== 'object') return;
    const avail = Number(body.last_run_availability_time || 0);
    const init = Number(body.last_run_initialisation_time || 0);
    if (!Number.isFinite(avail) || !Number.isFinite(init) || (!avail && !init)) return;
    await underLock('wx-shared-meta-runs', async () => {
      const runs = safeRead(API.RUN_STATE_KEY, {});
      const prev = runs?.[metaUrl];
      if (prev && Number(prev.availabilityTime || 0) > avail && avail > 0) return;
      runs[metaUrl] = {
        availabilityTime: avail,
        initTime: init,
        updateInterval: Number(body.update_interval_seconds || 0) || 0,
        checkedAt: Date.now()
      };
      safeWrite(API.RUN_STATE_KEY, runs);
    });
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

  function normalizeStaticUrl(input, stripTrailingSlash = false) {
    const u = new URL(extractUrl(input), baseHref());
    u.hash = '';
    if (stripTrailingSlash && u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.href;
  }

  function guardedMetaFetch(input, init) {
    return guardedStaticFetch(input, init, API.META_PREFIX, API.META_TTL_MS, 'meta');
  }

  /* Cached, de-duplicated GET for data that is free (not quota-counted) but slow-changing:
     Open-Meteo model metadata and NWS /points lookups. */
  async function guardedStaticFetch(input, init, prefix, ttlMs, kind) {
    const signal = requestSignal(input, init);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const url = normalizeStaticUrl(input, kind === 'nws-points');
    const urlHash = hashText(url);
    const key = prefix + urlHash;
    if (localInFlight.has(key)) {
      const shared = await raceAbort(localInFlight.get(key), signal);
      return shared.clone();
    }
    const work = underLock(`wx-shared-${kind}-request-${urlHash}`, async () => {
      const cached = await cachedApiResponse(key, url);
      if (cached) { log(`shared-${kind}-cache-hit`, { urlHash }); return cached; }

      const native = nativeInitFor(init);
      let response;
      try {
        response = await nativeFetch(typeof input === 'string' || input instanceof URL ? url : input, native.init);
      } catch (err) {
        log(`shared-${kind}-network-error`, { urlHash, error: String(err) });
        throw err;
      } finally {
        native.done();
      }

      let bodyText = '';
      try { bodyText = await response.text(); } catch (_) {}
      if (response.ok && bodyText) {
        try {
          const body = JSON.parse(bodyText);
          if (body && typeof body === 'object') {
            if (kind === 'meta') await updateObservedMetaRun(url, body);
            await saveApiResponse(key, url, body, ttlMs, prefix);
          }
        } catch (_) {}
      }
      return makeBufferedResponse(bodyText, response);
    });
    // Keep entry alive until the shared promise settles even if the first caller aborts.
    const cleanup = () => {
      if (localInFlight.get(key) === work) localInFlight.delete(key);
    };
    localInFlight.set(key, work);
    work.then(cleanup, cleanup);
    return (await raceAbort(work, signal)).clone();
  }

  function classifyRateLimit(bodyText, retryMs) {
    const clampedRetry = Number.isFinite(retryMs) && retryMs > 0
      ? Math.min(retryMs, API.MAX_NON_DAILY_LOCKOUT_MS)
      : 0;
    const daily = /daily api request limit|daily request limit|try again tomorrow/i.test(bodyText);
    const hourly = !daily && /hourly api request limit|next hour|hourly request limit/i.test(bodyText);
    const minutely = !daily && !hourly && /minutely api request limit|one minute|next minute|minutely request limit/i.test(bodyText);
    let until, reason;
    if (daily) {
      const midnight = nextUtcMidnightMs();
      until = clampedRetry ? Math.min(Date.now() + clampedRetry, midnight) : midnight;
      reason = 'Daily Open-Meteo API request limit reached. Showing cached forecasts.';
    } else if (hourly) {
      until = clampedRetry ? Date.now() + clampedRetry : nextUtcHourMs();
      reason = 'Hourly Open-Meteo API request limit reached. Showing cached forecasts until the next hour.';
    } else if (minutely) {
      until = Date.now() + (clampedRetry || 65000);
      reason = 'Open-Meteo per-minute request limit reached. Showing cached forecasts briefly.';
    } else {
      until = Date.now() + (clampedRetry || API.NON_DAILY_LOCKOUT_MS);
      reason = 'Open-Meteo rate limit active. Showing cached forecasts.';
    }
    return { daily, until, reason };
  }

  async function guardedApiFetch(input, init) {
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (method !== 'GET') return nativeFetch(input, init);
    const parsed = parseUrl(input);
    if (!parsed) return nativeFetch(input, init);
    if (isMetaParsed(parsed)) return guardedMetaFetch(input, init);
    if (isNwsPointsParsed(parsed)) return guardedStaticFetch(input, init, API.NWS_PREFIX, API.NWS_POINTS_TTL_MS, 'nws-points');
    if (!isQuotaParsed(parsed)) return nativeFetch(input, init);

    const signal = requestSignal(input, init);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const rawUrl = parsed.href;
    const geo = isGeocodeParsed(parsed);
    const url = canonicalUrlFromParsed(parsed, geo ? ['count'] : []);
    const geoCount = geo ? Math.max(1, Number(parsed.searchParams.get('count')) || 10) : 0;
    const urlHash = hashText(url);
    const key = API.RESPONSE_PREFIX + urlHash;
    const responseTtl = ttlForParsed(parsed);
    const cacheOpts = geo ? { geoCount } : { runAware: responseTtl === API.RESPONSE_TTL_MS };

    const inFlightKey = geo ? `${key}_${geoCount}` : key;
    if (localInFlight.has(inFlightKey)) {
      const shared = await raceAbort(localInFlight.get(inFlightKey), signal);
      return shared.clone();
    }

    const work = underLock(`wx-shared-api-request-${urlHash}`, async () => {
      // Another tab or the other dashboard may have completed this exact request already.
      const cached = await cachedApiResponse(key, url, cacheOpts);
      if (cached) { log('shared-api-response-cache-hit', { urlHash }); return cached; }

      const lock = currentLockout();
      if (lock) return makeBlockedResponse(lock.reason || 'Shared Open-Meteo rate-limit lockout active.', Number(lock.until), !!lock.isDailyLimit);

      const cost = estimateCostFromParsed(parsed);
      const slot = await reserveSlot(cost);
      if (!slot.allowed) {
        if (slot.scope === 'day') {
          const reason = `Daily API request limit exceeded: shared safety budget of ${API.DAILY_BUDGET.toLocaleString()} estimated calls reached (Open-Meteo allows ${API.DAILY_LIMIT.toLocaleString()}). Showing cached forecasts until the UTC day resets.`;
          const rec = { until: nextUtcMidnightMs(), setAt: Date.now(), isDailyLimit: true, reason, source: 'shared-safety-cap' };
          publishLockout(rec);
          return makeBlockedResponse(reason, rec.until, true, 'daily-budget');
        }
        const label = slot.scope === 'minute' ? 'per-minute' : 'hourly';
        const waitMs = slot.scope === 'minute'
          ? Math.max(5000, Math.min(slot.retryMs, 65000))
          : Math.max(60000, Math.min(slot.retryMs, HOUR_MS));
        const reason = `Request pacing: the shared ${label} safety budget is full. Showing cached forecasts and retrying shortly.`;
        const rec = { until: Date.now() + waitMs, setAt: Date.now(), isDailyLimit: false, reason, source: `shared-${slot.scope}-cap` };
        publishLockout(rec);
        return makeBlockedResponse(reason, rec.until, false, `${slot.scope}-cap`);
      }

      const native = nativeInitFor(init);
      let response;
      try {
        response = await nativeFetch(typeof input === 'string' || input instanceof URL ? rawUrl : input, native.init);
      } catch (err) {
        log('shared-api-network-error', { urlHash, error: String(err) });
        throw err;
      } finally {
        native.done();
      }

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
        publishLockout({
          until: verdict.until,
          setAt: Date.now(),
          isDailyLimit: verdict.daily,
          reason: verdict.reason,
          source: 'http-429'
        });
      } else if (response.ok && bodyText) {
        try {
          const body = JSON.parse(bodyText);
          if (body && typeof body === 'object') {
            await saveApiResponse(key, url, body, responseTtl, API.RESPONSE_PREFIX, geo ? { geoCount } : {});
          }
        } catch (_) { /* Non-JSON responses are deliberately not cached. */ }
      }
      return makeBufferedResponse(bodyText, response);
    });

    // Keep entry alive until the shared promise settles even if the first caller aborts.
    const cleanup = () => {
      if (localInFlight.get(inFlightKey) === work) localInFlight.delete(inFlightKey);
    };
    localInFlight.set(inFlightKey, work);
    work.then(cleanup, cleanup);
    return (await raceAbort(work, signal)).clone();
  }

  // Use one interception point for the page. Metadata requests are cached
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
        updateInterval: Number(body?.update_interval_seconds || 0) || 0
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
    const base = {
      warningAt: API.WARNING_AT,
      hardLimit: API.DAILY_BUDGET,
      officialLimit: API.DAILY_LIMIT,
      lockout: currentLockout()
    };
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

  window.WxSharedApiGuard = {
    config: API,
    usage: apiUsage,
    lockout: currentLockout,
    clearExpiredLockout: currentLockout,
    hasNewModelRun,
    observedMetaRuns,
    diagnostics,
    estimateCost,
    lowPriorityOk,
    canonicalUrl
  };

  if (apiChannel) {
    apiChannel.onmessage = event => {
      const msg = event?.data;
      if (!msg || msg.from === TAB_ID) return;
      if (msg.type === 'lockout' && msg.record && typeof msg.record === 'object') {
        const until = Number(msg.record.until);
        if (!Number.isFinite(until) || until <= Date.now()) return;
        const existing = currentLockout();
        if (!existing || until > Number(existing.until) || (msg.record.isDailyLimit && !existing.isDailyLimit)) {
          fallbackLockout = msg.record;
          safeWrite(API.LOCKOUT_KEY, msg.record);
          log('shared-api-lockout-received', { until, daily: !!msg.record.isDailyLimit });
        }
      } else if (msg.type === 'usage' && msg.usage && typeof msg.usage === 'object') {
        const day = utcDay();
        const incomingCount = Number(msg.usage.count);
        if (msg.usage.day === day && Number.isFinite(incomingCount)) {
          if (fallbackDaily.day !== day || incomingCount > Number(fallbackDaily.count || 0)) {
            fallbackDaily = msg.usage;
          }
        }
      }
    };
  }

  window.addEventListener('storage', event => {
    if (event.key === API.LOCKOUT_KEY) {
      if (event.newValue) {
        try {
          const parsed = JSON.parse(event.newValue);
          if (parsed && typeof parsed === 'object') fallbackLockout = parsed;
        } catch (_) {}
        log('shared-api-lockout-storage-sync');
      } else {
        fallbackLockout = null;
      }
    } else if (event.key === API.DAILY_KEY && event.newValue) {
      try {
        const parsed = JSON.parse(event.newValue);
        if (parsed && typeof parsed === 'object' && parsed.day === utcDay()) {
          if (fallbackDaily.day !== parsed.day || Number(parsed.count || 0) > Number(fallbackDaily.count || 0)) {
            fallbackDaily = parsed;
          }
        }
      } catch (_) {}
    } else if (event.key === CFG.DIAGNOSTICS_KEY) {
      diagBuffer = null;
    }
  });

  const scheduleHealthCheck = () => {
    const run = () => healthCheck().catch(() => {});
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(run, { timeout: 2500 });
    } else {
      setTimeout(run, 1500);
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleHealthCheck, { once: true });
  } else {
    scheduleHealthCheck();
  }
})();
