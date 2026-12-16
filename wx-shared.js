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
            if (typeof key === 'string' && (key.startsWith(API.RESPONSE_PREFIX) || key.startsWith(API.META_PREFIX)) && Number(record.cacheUntil) <= now) {
              if (await deleteRecord(key, 'expired-api-response')) removed++;
              continue;
            }
            const verdict = validateRecord(key, record);
            if (!verdict.ok) {
              if (typeof key === 'string' && await deleteRecord(key, verdict.reason)) removed++;
              else log('unkeyed-corrupt-record-found', { reason: verdict.reason });
            } else if (!key.startsWith(API.RESPONSE_PREFIX) && !key.startsWith(API.META_PREFIX)) {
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
     dashboards (and their retry helpers) use the same lockout, daily budget,
     short-lived response cache, metadata run-tracking, and cross-tab lock. */
  const API = {
    DAILY_LIMIT: 3000, WARNING_AT: 2200,
    DAILY_KEY: 'wx_shared_api_daily_usage_v1',
    LOCKOUT_KEY: 'wx_shared_api_lockout_v1',
    RUN_STATE_KEY: 'wx_shared_meta_runs_v1',
    CHANNEL: 'wx_shared_api_guard_v1',
    RESPONSE_PREFIX: 'wx_api_response_v1_',
    META_PREFIX: 'wx_meta_response_v1_',
    RESPONSE_TTL_MS: 5 * 60 * 1000,
    META_TTL_MS: 10 * 60 * 1000,
    NON_DAILY_LOCKOUT_MS: 60 * 60 * 1000
  };
  const nativeFetch = window.fetch.bind(window);
  const localInFlight = new Map();
  let fallbackDaily = { day: '', count: 0 };
  let warnedDay = '';
  const apiChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(API.CHANNEL) : null;

  function utcDay() { return new Date().toISOString().slice(0, 10); }
  function nextUtcMidnightMs() {
    const nextUtc = new Date();
    nextUtc.setUTCHours(24, 0, 0, 0);
    return nextUtc.getTime();
  }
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
      'single-runs-api.open-meteo.com', 'geocoding-api.open-meteo.com'].includes(host);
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
  function hashText(value) {
    let h = 2166136261;
    for (let i = 0; i < value.length; i++) { h ^= value.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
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
  function makeBlockedResponse(reason, until, daily = false) {
    const wait = Math.max(60, Math.ceil((until - Date.now()) / 1000));
    const body = JSON.stringify({ reason, message: reason, error: reason, isDailyLimit: daily });
    return new Response(body, { status: 429, statusText: 'Too Many Requests',
      headers: { 'Content-Type': 'application/json', 'Retry-After': String(wait), 'X-Wx-Shared-Guard': daily ? 'daily-budget' : 'lockout' } });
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
  async function reserveDailySlot() {
    return underLock('wx-shared-api-daily-counter', async () => {
      const day = utcDay();
      let usage = safeRead(API.DAILY_KEY, fallbackDaily);
      if (!usage || usage.day !== day || !Number.isFinite(Number(usage.count))) usage = { day, count: 0 };
      if (usage.count >= API.DAILY_LIMIT) return { allowed: false, usage };
      usage.count += 1;
      fallbackDaily = usage;
      safeWrite(API.DAILY_KEY, usage);
      if (usage.count >= API.WARNING_AT && warnedDay !== day) {
        warnedDay = day;
        log('shared-api-usage-warning', { day, count: usage.count, warningAt: API.WARNING_AT, hardLimit: API.DAILY_LIMIT });
        try { window.dispatchEvent(new CustomEvent('wx-api-usage-warning', { detail: usage })); } catch (_) {}
      }
      if (usage.count % 100 === 0) log('shared-api-usage-checkpoint', { day, count: usage.count });
      try { apiChannel?.postMessage({ type: 'usage', usage, from: TAB_ID }); } catch (_) {}
      return { allowed: true, usage };
    });
  }
  async function cachedApiResponse(cacheKey, expectedUrl) {
    const rec = await getRecord(cacheKey);
    if (!rec || !rec.apiBody || Number(rec.cacheUntil) <= Date.now()) return null;
    if (rec.url && rec.url !== expectedUrl) return null;
    try {
      return new Response(JSON.stringify(rec.apiBody), { status: 200,
        headers: { 'Content-Type': 'application/json', 'X-Wx-Shared-Cache': 'hit' } });
    } catch (_) { return null; }
  }
  async function saveApiResponse(cacheKey, url, body, ttlMs = API.RESPONSE_TTL_MS, prefix = API.RESPONSE_PREFIX) {
    const now = Date.now();
    await putRecord(cacheKey, { key: cacheKey, url, savedAt: now, updatedAt: now,
      cacheUntil: now + ttlMs, apiBody: body }, prefix);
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
  async function guardedMetaFetch(input, init) {
    const url = new URL(extractUrl(input), location.href).href;
    const key = API.META_PREFIX + hashText(url);
    if (localInFlight.has(key)) {
      const shared = await localInFlight.get(key);
      return shared.clone();
    }
    const work = underLock('wx-shared-meta-request-' + hashText(url), async () => {
      const cached = await cachedApiResponse(key, url);
      if (cached) { log('shared-meta-cache-hit', { urlHash: hashText(url) }); return cached; }

      let response;
      try { response = await nativeFetch(input, init); }
      catch (err) { log('shared-meta-network-error', { urlHash: hashText(url), error: String(err) }); throw err; }

      let bodyText = '';
      try { bodyText = await response.text(); } catch (_) {}
      if (response.ok && bodyText) {
        try {
          const body = JSON.parse(bodyText);
          if (body && typeof body === 'object') {
            updateObservedMetaRun(url, body);
            await saveApiResponse(key, url, body, API.META_TTL_MS, API.META_PREFIX);
          }
        } catch (_) {}
      }
      return makeBufferedResponse(bodyText, response);
    });
    localInFlight.set(key, work);
    try { return (await work).clone(); }
    finally { if (localInFlight.get(key) === work) localInFlight.delete(key); }
  }
  async function guardedApiFetch(input, init) {
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (method !== 'GET') return nativeFetch(input, init);
    if (isMetaUrl(input)) return guardedMetaFetch(input, init);
    if (!quotaUrl(input)) return nativeFetch(input, init);

    const url = new URL(extractUrl(input), location.href).href;
    const key = API.RESPONSE_PREFIX + hashText(url);
    if (localInFlight.has(key)) {
      const shared = await localInFlight.get(key);
      return shared.clone();
    }
    const work = underLock('wx-shared-api-request-' + hashText(url), async () => {
      // A second tab may have completed this exact request while we waited.
      const cached = await cachedApiResponse(key, url);
      if (cached) { log('shared-api-response-cache-hit', { urlHash: hashText(url) }); return cached; }

      const lock = currentLockout();
      if (lock) return makeBlockedResponse(lock.reason || 'Shared Open-Meteo rate-limit lockout active.', lock.until, !!lock.isDailyLimit);

      const slot = await reserveDailySlot();
      if (!slot.allowed) {
        const reason = `Daily API request limit exceeded: shared safety cap of ${API.DAILY_LIMIT.toLocaleString()} network requests reached. Showing cached forecasts until the UTC day resets.`;
        const rec = { until: nextUtcMidnightMs(), setAt: Date.now(), isDailyLimit: true, reason, source: 'shared-safety-cap' };
        publishLockout(rec);
        return makeBlockedResponse(reason, rec.until, true);
      }

      let response;
      try { response = await nativeFetch(input, init); }
      catch (err) { log('shared-api-network-error', { urlHash: hashText(url), error: String(err) }); throw err; }

      let bodyText = '';
      try { bodyText = await response.text(); } catch (_) {}

      if (response.status === 429) {
        const retryHeader = response.headers?.get?.('Retry-After');
        const retrySeconds = Number(retryHeader);
        const retryDate = Date.parse(retryHeader || '');
        const retryMs = Number.isFinite(retrySeconds) && retrySeconds > 0 ? retrySeconds * 1000
          : (Number.isFinite(retryDate) && retryDate > Date.now() ? retryDate - Date.now() : 0);
        const daily = /daily api request limit exceeded|daily request limit|try again tomorrow/i.test(bodyText);
        const until = daily ? (retryMs ? Date.now() + retryMs : nextUtcMidnightMs()) : (Date.now() + (retryMs || API.NON_DAILY_LOCKOUT_MS));
        publishLockout({ until, setAt: Date.now(), isDailyLimit: daily,
          reason: daily ? 'Daily Open-Meteo API request limit reached. Showing cached forecasts.' : 'Open-Meteo rate limit active. Showing cached forecasts.',
          source: 'http-429' });
      } else if (response.ok && bodyText) {
        try {
          const body = JSON.parse(bodyText);
          if (body && typeof body === 'object') await saveApiResponse(key, url, body);
        } catch (_) { /* Non-JSON responses are deliberately not cached. */ }
      }
      return makeBufferedResponse(bodyText, response);
    });
    localInFlight.set(key, work);
    try { return (await work).clone(); }
    finally { if (localInFlight.get(key) === work) localInFlight.delete(key); }
  }

  // Use one interception point for both pages. Metadata requests are cached
  // and deduplicated without counting against the daily quota; forecast,
  // ensemble, single-run and geocoding GETs are counted conservatively.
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
    return usage && usage.day === day ? { day, count: Number(usage.count) || 0,
      warningAt: API.WARNING_AT, hardLimit: API.DAILY_LIMIT,
      lockout: currentLockout() } : { day, count: 0, warningAt: API.WARNING_AT,
      hardLimit: API.DAILY_LIMIT, lockout: currentLockout() };
  }
  window.WxSharedApiGuard = { config: API, usage: apiUsage, lockout: currentLockout,
    clearExpiredLockout: currentLockout, hasNewModelRun, observedMetaRuns, diagnostics };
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
