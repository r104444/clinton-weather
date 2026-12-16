/* wx-shared.js — Unified Open-Meteo Fetch, Metadata & Cache Layer for index.html and snow.html */
(() => {
  'use strict';

  const WX_CFG = {
    SCHEMA: 'v1',
    DB_NAME: 'clinton_wx_unified_v1',
    STORE_NAME: 'cache',
    META_KEY: 'wx_unified_meta_v1',
    LOCKOUT_KEY: 'wx_unified_lockout_v1',
    GEO_PREFIX: 'wx_unified_geo_v1_',
    BC_NAME: 'clinton_wx_unified_sync_v1',
    META_TTL_MS: 12 * 60 * 1000,
    PROPAGATION_BUFFER_SEC: 10 * 60,
    GEO_TTL_MS: 24 * 60 * 60 * 1000,
    DEFAULT_429_MS: 24 * 60 * 60 * 1000,
    FORECAST_DAYS_DET: 15,
    FORECAST_DAYS_ENS: 15
  };

  // Superset of daily & hourly fields needed by both index.html and snow.html
  const UNIFIED_DAILY = [
    'temperature_2m_max',
    'temperature_2m_min',
    'rain_sum',
    'snowfall_sum',
    'precipitation_sum',
    'wind_gusts_10m_max'
  ].join(',');

  const UNIFIED_HOURLY = [
    'temperature_2m',
    'dew_point_2m',
    'dewpoint_2m',
    'precipitation',
    'rain',
    'showers',
    'snowfall',
    'snow_depth',
    'wind_speed_10m',
    'wind_gusts_10m',
    'precipitation_type',
    'categorical_freezing_rain'
  ].join(',');

  const UNIFIED_ENS_DAILY = [
    'temperature_2m_max',
    'temperature_2m_min',
    'rain_sum',
    'snowfall_sum',
    'precipitation_sum'
  ].join(',');

  const MODEL_DOMAINS = [
    { key: 'ecmwf', label: 'ECMWF', domains: ['ecmwf_ifs025'] },
    { key: 'gfs',   label: 'GFS',   domains: ['ncep_gfs_seamless', 'ncep_gfs025', 'ncep_gfs013'] },
    { key: 'rrfs',  label: 'RRFS',  domains: ['ncep_rrfs_conus'] },
    { key: 'eps',   label: 'EPS',   domains: ['ecmwf_ifs025_ensemble'] },
    { key: 'gefs',  label: 'GEFS',  domains: ['ncep_gefs025'] }
  ];

  const TAB_ID = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const _inFlight = new Map();
  const _memCache = new Map();
  let _dbPromise = null;
  const _bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(WX_CFG.BC_NAME) : null;

  function coordKey(lat, lon) {
    return `${Number(lat).toFixed(3)}_${Number(lon).toFixed(3)}`;
  }

  function locationPrefix(lat, lon, tz) {
    const cleanTz = String(tz || 'America/New_York').replace(/[^a-zA-Z0-9_-]/g, '_');
    return `wx_${WX_CFG.SCHEMA}_${coordKey(lat, lon)}_${cleanTz}`;
  }

  /* ---------------- IndexedDB ---------------- */
  function openDb() {
    if (_dbPromise) return _dbPromise;
    if (typeof indexedDB === 'undefined') {
      _dbPromise = Promise.resolve(null);
      return _dbPromise;
    }
    _dbPromise = new Promise(resolve => {
      try {
        const req = indexedDB.open(WX_CFG.DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(WX_CFG.STORE_NAME)) {
            db.createObjectStore(WX_CFG.STORE_NAME, { keyPath: 'key' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch (e) {
        resolve(null);
      }
    });
    return _dbPromise;
  }

  async function idbGet(key) {
    if (_memCache.has(key)) return _memCache.get(key);
    const db = await openDb();
    if (!db) return null;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(WX_CFG.STORE_NAME, 'readonly');
        const req = tx.objectStore(WX_CFG.STORE_NAME).get(key);
        req.onsuccess = () => {
          const val = req.result || null;
          if (val) _memCache.set(key, val);
          resolve(val);
        };
        req.onerror = () => resolve(null);
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function idbSet(key, record) {
    const wrapped = { key, savedAt: Date.now(), ...record };
    _memCache.set(key, wrapped);
    const db = await openDb();
    if (!db) return false;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(WX_CFG.STORE_NAME, 'readwrite');
        tx.objectStore(WX_CFG.STORE_NAME).put(wrapped);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch (e) {
        resolve(false);
      }
    });
  }

  /* ---------------- Shared 429 Lockout ---------------- */
  function getLockout() {
    try {
      const raw = localStorage.getItem(WX_CFG.LOCKOUT_KEY);
      if (!raw) return null;
      const rec = JSON.parse(raw);
      if (!rec || !rec.until || Date.now() >= rec.until) {
        localStorage.removeItem(WX_CFG.LOCKOUT_KEY);
        return null;
      }
      return rec;
    } catch (e) {
      return null;
    }
  }

  function setLockout(durationMs, reason, isDailyLimit = false) {
    const safeMs = Math.max(60 * 1000, Math.min(48 * 3600 * 1000, durationMs || WX_CFG.DEFAULT_429_MS));
    const rec = {
      until: Date.now() + safeMs,
      setAt: Date.now(),
      reason: reason || 'Open-Meteo rate limit active',
      isDailyLimit: !!isDailyLimit
    };
    try { localStorage.setItem(WX_CFG.LOCKOUT_KEY, JSON.stringify(rec)); } catch (e) {}
    if (_bc) {
      try { _bc.postMessage({ type: 'RATE_LIMIT_LOCKOUT', record: rec, from: TAB_ID }); } catch (e) {}
    }
    return rec;
  }

  function isQuotaCountedUrl(url) {
    try {
      const u = new URL(url);
      if (!u.hostname.endsWith('open-meteo.com')) return false;
      if (/\/data\/[^/]+\/static\/meta\.json$/i.test(u.pathname)) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function parseRetryAfter(val) {
    if (!val) return null;
    const sec = Number(val);
    if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
    const dt = Date.parse(val);
    return Number.isFinite(dt) && dt > Date.now() ? dt - Date.now() : null;
  }

  async function fetchJson(url, options = {}, timeoutMs = 18000) {
    const quota = isQuotaCountedUrl(url);
    if (quota) {
      const lock = getLockout();
      if (lock) {
        const err = new Error(lock.reason);
        err.status = 429;
        err.isRateLimitLockout = true;
        throw err;
      }
    }

    const canDedup = !options.signal && (!options.method || options.method === 'GET');
    if (canDedup && _inFlight.has(url)) return _inFlight.get(url);

    const task = (async () => {
      const ctrl = new AbortController();
      let onAbort = null;
      if (options.signal) {
        if (options.signal.aborted) ctrl.abort();
        else {
          onAbort = () => ctrl.abort();
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
      }
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(url, { ...options, signal: ctrl.signal });
        if (!res.ok) {
          const err = new Error(`HTTP ${res.status}`);
          err.status = res.status;
          const ra = parseRetryAfter(res.headers?.get?.('Retry-After'));
          if (ra) err.retryAfterMs = ra;
          if (res.status === 429 && quota) {
            let reason = '';
            try {
              const txt = await res.text();
              const parsed = JSON.parse(txt);
              reason = parsed?.reason || parsed?.error || txt;
            } catch (e) {}
            const isDaily = /daily api request limit/i.test(reason);
            setLockout(ra || WX_CFG.DEFAULT_429_MS, reason || 'Open-Meteo rate limit exceeded', isDaily);
            err.isDailyLimit = isDaily;
          }
          throw err;
        }
        return await res.json();
      } finally {
        clearTimeout(timer);
        if (options.signal && onAbort) options.signal.removeEventListener('abort', onAbort);
      }
    })().finally(() => {
      if (canDedup) _inFlight.delete(url);
    });

    if (canDedup) _inFlight.set(url, task);
    return task;
  }

  /* ---------------- Shared Metadata Check ---------------- */
  async function fetchMetadata(forceNetwork = false) {
    try {
      const cached = JSON.parse(localStorage.getItem(WX_CFG.META_KEY) || 'null');
      if (!forceNetwork && cached?.meta && (Date.now() - cached.savedAt) < WX_CFG.META_TTL_MS) {
        return { meta: cached.meta, fromCache: true, failed: false };
      }
    } catch (e) {}

    let failed = false;
    const entries = await Promise.all(MODEL_DOMAINS.map(async m => {
      for (const dom of m.domains) {
        try {
          const j = await fetchJson(`https://api.open-meteo.com/data/${dom}/static/meta.json`, {}, 9000);
          if (j?.last_run_initialisation_time) {
            return [m.label, {
              domain: dom,
              init: Number(j.last_run_initialisation_time),
              avail: Number(j.last_run_availability_time || j.last_run_modification_time || j.last_run_initialisation_time),
              mod: Number(j.last_run_modification_time || j.last_run_availability_time || j.last_run_initialisation_time)
            }];
          }
        } catch (e) {}
      }
      failed = true;
      return [m.label, null];
    }));

    const meta = {};
    entries.forEach(([label, info]) => { if (info) meta[label] = info; });
    if (Object.keys(meta).length) {
      try { localStorage.setItem(WX_CFG.META_KEY, JSON.stringify({ savedAt: Date.now(), meta })); } catch (e) {}
    }
    return { meta, fromCache: false, failed };
  }

  function runSig(info) {
    return info?.init ? `${info.init}_${info.mod || info.avail || 0}` : null;
  }

  function isUpdateReady(info, cachedSig) {
    if (!info?.init) return !cachedSig;
    if (cachedSig === runSig(info)) return false;
    const avail = info.avail || info.mod || info.init;
    return Math.floor(Date.now() / 1000) >= (avail + WX_CFG.PROPAGATION_BUFFER_SEC);
  }

  function withLock(lockName, fn) {
    if (typeof navigator !== 'undefined' && navigator.locks?.request) {
      return navigator.locks.request(lockName, { mode: 'exclusive' }, fn);
    }
    return fn();
  }

  /* ---------------- Unified Forecast Fetch & Cache ---------------- */
  async function syncLocationForecasts({ lat, lon, tz, countryCode = 'US', forceMeta = false }) {
    const prefix = locationPrefix(lat, lon, tz);
    const [detRec, rrfsRec, epsRec, gefsRec] = await Promise.all([
      idbGet(`${prefix}_det`),
      idbGet(`${prefix}_rrfs`),
      idbGet(`${prefix}_eps`),
      idbGet(`${prefix}_gefs`)
    ]);

    const { meta } = await fetchMetadata(forceMeta);
    const inConus = countryCode === 'US' && lat >= 24 && lat <= 50 && lon >= -125 && lon <= -66;

    const needDet = !detRec?.payload || isUpdateReady(meta.ECMWF, detRec.ecmwfSig) || isUpdateReady(meta.GFS, detRec.gfsSig);
    const needRrfs = inConus && (!rrfsRec?.payload || isUpdateReady(meta.RRFS, rrfsRec.runSig));
    const needEps = !epsRec?.payload || isUpdateReady(meta.EPS, epsRec.runSig);
    const needGefs = !gefsRec?.payload || isUpdateReady(meta.GEFS, gefsRec.runSig);

    if ((!needDet && !needRrfs && !needEps && !needGefs) || getLockout()) {
      return { detRec, rrfsRec, epsRec, gefsRec, meta, updated: false };
    }

    let nextDet = detRec, nextRrfs = rrfsRec, nextEps = epsRec, nextGefs = gefsRec;
    let updated = false;

    await withLock(`lock_${prefix}`, async () => {
      const tzEnc = encodeURIComponent(tz || 'America/New_York');
      const base = `latitude=${lat}&longitude=${lon}&temperature_unit=fahrenheit&precipitation_unit=inch&wind_speed_unit=mph&timezone=${tzEnc}`;
      const tasks = [];

      if (needDet) {
        const u = `https://api.open-meteo.com/v1/forecast?${base}&daily=${UNIFIED_DAILY}&hourly=${UNIFIED_HOURLY}&models=ecmwf_ifs025,gfs_seamless&forecast_days=${WX_CFG.FORECAST_DAYS_DET}`;
        tasks.push(fetchJson(u).then(async payload => {
          nextDet = { payload, ecmwfSig: runSig(meta.ECMWF), gfsSig: runSig(meta.GFS) };
          await idbSet(`${prefix}_det`, nextDet);
          updated = true;
        }).catch(() => {}));
      }

      if (needRrfs) {
        const initMs = meta.RRFS?.init ? meta.RRFS.init * 1000 : null;
        const iso = initMs ? new Date(initMs).toISOString().slice(0, 16) : null;
        const u84 = iso
          ? `https://single-runs-api.open-meteo.com/v1/forecast?${base}&daily=${UNIFIED_DAILY}&hourly=${UNIFIED_HOURLY}&models=ncep_rrfs_conus&run=${iso}&forecast_days=4`
          : null;
        const uSl = `https://api.open-meteo.com/v1/forecast?${base}&daily=${UNIFIED_DAILY}&hourly=${UNIFIED_HOURLY}&models=ncep_rrfs_conus&forecast_days=4`;
        tasks.push((async () => {
          let payload = null, source = 'single-run-84h';
          if (u84) payload = await fetchJson(u84, {}, 14000).catch(() => null);
          if (!payload?.hourly?.temperature_2m_ncep_rrfs_conus) {
            payload = await fetchJson(uSl, {}, 14000).catch(() => null);
            source = 'seamless';
          }
          if (payload?.daily?.time) {
            nextRrfs = { payload, source, runSig: runSig(meta.RRFS) };
            await idbSet(`${prefix}_rrfs`, nextRrfs);
            updated = true;
          }
        })());
      }

      if (needEps) {
        const u = `https://ensemble-api.open-meteo.com/v1/ensemble?${base}&daily=${UNIFIED_ENS_DAILY}&models=ecmwf_ifs025&forecast_days=${WX_CFG.FORECAST_DAYS_ENS}`;
        tasks.push(fetchJson(u, {}, 22000).then(async payload => {
          nextEps = { payload, runSig: runSig(meta.EPS) };
          await idbSet(`${prefix}_eps`, nextEps);
          updated = true;
        }).catch(() => {}));
      }

      if (needGefs) {
        const u = `https://ensemble-api.open-meteo.com/v1/ensemble?${base}&daily=${UNIFIED_ENS_DAILY}&models=gfs025&forecast_days=${WX_CFG.FORECAST_DAYS_ENS}`;
        tasks.push(fetchJson(u, {}, 22000).then(async payload => {
          nextGefs = { payload, runSig: runSig(meta.GEFS) };
          await idbSet(`${prefix}_gefs`, nextGefs);
          updated = true;
        }).catch(() => {}));
      }

      await Promise.all(tasks);
    });

    if (updated && _bc) {
      try { _bc.postMessage({ type: 'CACHE_UPDATED', prefix, from: TAB_ID }); } catch (e) {}
    }

    return { detRec: nextDet, rrfsRec: nextRrfs, epsRec: nextEps, gefsRec: nextGefs, meta, updated };
  }

  window.WxShared = {
    CFG: WX_CFG,
    TAB_ID,
    coordKey,
    locationPrefix,
    idbGet,
    idbSet,
    getLockout,
    setLockout,
    fetchJson,
    fetchMetadata,
    syncLocationForecasts,
    onBroadcast(handler) {
      if (!_bc) return;
      _bc.onmessage = ev => {
        if (ev?.data && ev.data.from !== TAB_ID) handler(ev.data);
      };
    }
  };
})();
