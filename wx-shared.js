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
    MAX_RECORD_AGE_MS: 45 * 24 * 60 * 60 * 1000
  };
  const TAB_ID = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const memory = new Map();
  let dbPromise = null;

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
    for (const sectionName of ['daily', 'hourly']) {
      const section = payload[sectionName];
      if (section == null) continue;
      if (typeof section !== 'object' || !Array.isArray(section.time) || section.time.length === 0) return false;
      for (const [name, value] of Object.entries(section)) {
        if (Array.isArray(value) && name !== 'time' && value.length !== section.time.length) return false;
      }
    }
    return true;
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
      if (verdict.ok) return cached;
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
          memory.set(key, value);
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
        score += section.time.length;
        score += Object.values(section).filter(Array.isArray).length;
      }
    }
    return score;
  }

  async function putRecord(key, record, namespacePrefix) {
    const verdict = validateRecord(key, record);
    if (!verdict.ok) { log('write-rejected', { key, reason: verdict.reason }); return false; }
    const db = await openDb();
    if (!db) { memory.set(key, record); log('write-memory-only', { key }); return false; }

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
    memory.set(key, record);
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
          for (const record of records) {
            const verdict = validateRecord(record?.key, record);
            if (!verdict.ok) {
              if (typeof record?.key === 'string' && await deleteRecord(record.key, verdict.reason)) removed++;
              else log('unkeyed-corrupt-record-found', { reason: verdict.reason });
            } else memory.set(record.key, record);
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
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => healthCheck().catch(() => {}), { once: true });
  else healthCheck().catch(() => {});
})();
