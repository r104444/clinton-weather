/**
 * weather-core.js
 * Shared modular core for Clinton, MA Temp/Rain/Snow Dashboard (index.html)
 * and Snow & Storm Tracker (snow.html).
 */
(function (global) {
  'use strict';

  const DEFAULT_LOCATION = Object.freeze({
    key: 'clinton',
    name: 'Clinton, MA',
    lat: 42.4168,
    lon: -71.6828,
    tz: 'America/New_York',
    countryCode: 'US',
    station: 'KFIT',
    stationName: 'Fitchburg Municipal Airport'
  });

  const PRESET_LOCATIONS = Object.freeze({
    clinton: DEFAULT_LOCATION,
    apex: Object.freeze({
      key: 'apex',
      name: 'Apex, NC',
      lat: 35.7327,
      lon: -78.8503,
      tz: 'America/New_York',
      countryCode: 'US',
      station: 'KRDU',
      stationName: 'Raleigh-Durham International Airport'
    })
  });

  const US_STATE_NAMES = Object.freeze({
    AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado',
    CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho',
    IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana',
    ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi',
    MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey',
    NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma',
    OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota',
    TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington',
    WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming', DC: 'District of Columbia'
  });

  const US_STATE_ABBR = Object.freeze(
    Object.fromEntries(Object.entries(US_STATE_NAMES).map(([k, v]) => [v.toLowerCase(), k]))
  );

  const OPEN_METEO_API_KEY = '';
  const OM_CUSTOMER_HOSTS = Object.freeze({
    'api.open-meteo.com': 'customer-api.open-meteo.com',
    'ensemble-api.open-meteo.com': 'customer-ensemble-api.open-meteo.com',
    'geocoding-api.open-meteo.com': 'customer-geocoding-api.open-meteo.com'
  });

  const BASE_DAILY = 'temperature_2m_max,temperature_2m_min,rain_sum,snowfall_sum';
  const BASE_HOURLY = 'temperature_2m,dewpoint_2m,precipitation,rain,showers,snowfall,wind_speed_10m,wind_gusts_10m';

  const OBS_MAX_AGE_MIN = 60;
  const OBS_AIRPORTS = Object.freeze({
    clinton: [
      ['KFIT', 'Fitchburg Municipal Airport', 42.5541, -71.7590],
      ['KAYE', 'Moore Army Airfield (Devens)', 42.5700, -71.6056],
      ['KORH', 'Worcester Regional Airport', 42.2673, -71.8757],
      ['KBED', 'Hanscom Field (Bedford)', 42.4700, -71.2890],
      ['KORE', 'Orange Municipal Airport', 42.5703, -72.2885],
      ['KBOS', 'Boston Logan International', 42.3643, -71.0052]
    ],
    apex: [
      ['KRDU', 'Raleigh-Durham International', 35.8776, -78.7875],
      ['KTTA', 'Sanford-Lee County Regional', 35.5826, -79.1011],
      ['KIGX', 'Horace Williams Airport (Chapel Hill)', 35.9303, -79.0628],
      ['KJNX', 'Johnston Regional (Smithfield)', 35.5403, -78.3903],
      ['KHRJ', 'Harnett Regional (Erwin)', 35.3794, -78.7367]
    ]
  });

  const MODEL_RUNS = Object.freeze([
    { label: 'ECMWF', dot: 'bg-sky-600', domains: ['ecmwf_ifs025'] },
    { label: 'GFS', dot: 'bg-amber-500', domains: ['ncep_gfs025', 'ncep_gfs013'] },
    { label: 'RRFS', dot: 'bg-emerald-600', domains: ['ncep_rrfs_conus'] },
    { label: 'EPS', dot: 'bg-sky-400', domains: ['ecmwf_ifs025_ensemble'] },
    { label: 'GEFS', dot: 'bg-amber-400', domains: ['ncep_gefs025'] }
  ]);

  const ENS_CACHE_PREFIX = 'wx_ens_cache_v2_';
  const ENS_CACHE_MAX_AGE_MS = 18 * 3600 * 1000;
  const _memEnsembleCache = new Map();
  const _nwsStationCache = new Map();

  let _geoSearchCtrl = null;
  let _activePageAdapter = null;

  function registerPageAdapter(adapter) { _activePageAdapter = adapter || null; }
  function getPageAdapter() { return _activePageAdapter; }

  function omUrl(url) {
    if (!OPEN_METEO_API_KEY) return url;
    try {
      const u = new URL(url);
      const h = OM_CUSTOMER_HOSTS[u.hostname];
      if (!h || u.pathname.startsWith('/data/')) return url;
      u.hostname = h;
      u.searchParams.set('apikey', OPEN_METEO_API_KEY);
      return u.toString();
    } catch (e) { return url; }
  }

  function isValidTimeZone(tz) {
    if (!tz || typeof tz !== 'string' || tz.length > 64) return false;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; }
  }

  function fallbackTimeZone() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York'; } catch (e) { return 'America/New_York'; }
  }

  function isValidCoord(la, lo) { return Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180; }
  function sanitizeCountryCode(cc) { return /^[A-Za-z]{2}$/.test(cc || '') ? cc.toUpperCase() : ''; }
  function escapeHtml(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function formatCoords(lat, lon, d = 2) { return `${Math.abs(lat).toFixed(d)}° ${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(d)}° ${lon >= 0 ? 'E' : 'W'}`; }
  function formatTempF(v) { return (v === null || v === undefined || Number.isNaN(Number(v))) ? null : Math.round(Number(v) * 10) / 10; }
  function formatRainIn(v) { return (v === null || v === undefined || Number.isNaN(Number(v))) ? null : Math.round(Number(v) * 100) / 100; }

  function snowValueToInches(value, unit = 'cm') {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
    const v = Number(value);
    const u = String(unit || '').toLowerCase();
    return (u.includes('inch') || u === 'in') ? v : v / 2.54;
  }

  function formatSnowIn(val, unit = 'cm') {
    const i = snowValueToInches(val, unit);
    return i === null ? null : Math.round(i * 10) / 10;
  }

  function formatWindMph(v) { return (v === null || v === undefined || Number.isNaN(Number(v))) ? null : Math.round(Number(v) * 10) / 10; }

  function nwsTempToF(p) {
    if (!p || p.value === null || p.value === undefined || !Number.isFinite(Number(p.value))) return null;
    const v = Number(p.value);
    return String(p.unitCode || '').includes('degF') ? Math.round(v * 10) / 10 : Math.round((v * 9 / 5 + 32) * 10) / 10;
  }

  function nwsWindToMph(p) {
    if (!p || p.value === null || p.value === undefined || !Number.isFinite(Number(p.value))) return null;
    const v = Number(p.value);
    const u = String(p.unitCode || '');
    if (u.includes('mi_h-1') || u.includes('mph')) return Math.round(v);
    if (u.includes('m_s-1')) return Math.round(v * 2.23694);
    if (u.includes('kt') || u.includes('kn')) return Math.round(v * 1.15078);
    return Math.round(v * 0.621371);
  }

  function degreesToCardinal(deg) {
    if (deg === null || deg === undefined || !Number.isFinite(Number(deg))) return '';
    const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
    return dirs[Math.round(((Number(deg) % 360) / 22.5)) % 16];
  }

  function computeWetBulbF(tempF, dewF) {
    if (tempF == null || dewF == null) return null;
    const tC = (tempF - 32) * 5 / 9, tdC = (dewF - 32) * 5 / 9;
    const rh = Math.max(1, Math.min(100, 100 * Math.exp((17.625 * tdC) / (243.04 + tdC) - (17.625 * tC) / (243.04 + tC))));
    const tw = tC * Math.atan(0.151977 * Math.pow(rh + 8.313659, 0.5))
      + Math.atan(tC + rh) - Math.atan(rh - 1.676331)
      + 0.00391838 * Math.pow(rh, 1.5) * Math.atan(0.023101 * rh) - 4.686035;
    return tw * 9 / 5 + 32;
  }

  function computeApparentTempF(tempF, windMph, dewF) {
    if (tempF == null) return null;
    const w = windMph != null ? Math.max(0, windMph) : 0;
    if (tempF <= 50 && w >= 3) return 35.74 + 0.6215 * tempF - 35.75 * Math.pow(w, 0.16) + 0.4275 * tempF * Math.pow(w, 0.16);
    if (tempF >= 80 && dewF != null) {
      const tC = (tempF - 32) * 5 / 9, tdC = (dewF - 32) * 5 / 9;
      const rh = Math.max(1, Math.min(100, 100 * Math.exp((17.625 * tdC) / (243.04 + tdC) - (17.625 * tC) / (243.04 + tC))));
      const simpleHi = 0.5 * (tempF + 61 + (tempF - 68) * 1.2 + rh * 0.094);
      let hi = simpleHi;
      if ((simpleHi + tempF) / 2 >= 80) {
        hi = -42.379 + 2.04901523 * tempF + 10.14333127 * rh - 0.22475541 * tempF * rh
          - 0.00683783 * tempF * tempF - 0.05481717 * rh * rh + 0.00122874 * tempF * tempF * rh
          + 0.00085282 * tempF * rh * rh - 0.00000199 * tempF * tempF * rh * rh;
        if (rh < 13 && tempF <= 112) hi -= ((13 - rh) / 4) * Math.sqrt((17 - Math.abs(tempF - 95)) / 17);
        else if (rh > 85 && tempF <= 87) hi += ((rh - 85) / 10) * ((87 - tempF) / 5);
      }
      return Math.max(tempF, hi);
    }
    return tempF;
  }

  function classifyHourlyPrecipPhase(q, rainRaw, showersRaw, snowIn, tempF, dewF) {
    const twF = computeWetBulbF(tempF, dewF);
    if (q == null || q < 0.004) return { phase: null, label: 'Dry', color: '#e2e8f0', twF };
    if ((tempF != null && tempF > 42) || (twF != null && twF > 36)) {
      return { phase: 'rain', label: `Rain${twF != null ? ` (Tw ${Math.round(twF)}°F)` : ''}`, color: '#22c55e', twF };
    }
    const hasExplicitRain = rainRaw != null || showersRaw != null;
    const r = (rainRaw || 0) + (showersRaw || 0);
    const sLiq = snowIn != null && snowIn > 0 ? snowIn / 10 : (hasExplicitRain ? Math.max(0, q - r) : 0);
    if (tempF != null && tempF <= 32 && r > 0.002 && r >= sLiq) {
      return { phase: 'mix', fz: true, label: `Freezing Rain Risk${twF != null ? ` (Tw ${Math.round(twF)}°F)` : ''}`, color: '#ec4899', twF };
    }
    const marginal = twF != null && twF >= 30.5 && twF <= 34.5;
    const mixed = (r > 0.002 && sLiq > 0.002);
    if (mixed || (marginal && (sLiq > 0 || (tempF != null && tempF <= 35.5)))) {
      const fzRain = tempF != null && tempF <= 32 && r > 0.002 && r >= sLiq;
      return { phase: 'mix', fz: fzRain, label: `${fzRain ? 'Freezing Rain Risk' : 'Wintry Mix / Sleet'}${twF != null ? ` (Tw ${Math.round(twF)}°F)` : ''}`, color: '#ec4899', twF };
    }
    if (sLiq > r || (twF != null && twF < 30.5)) {
      return { phase: 'snow', label: `Snow${twF != null ? ` (Tw ${Math.round(twF)}°F)` : ''}`, color: '#3b82f6', twF };
    }
    return { phase: 'rain', label: `Rain${twF != null ? ` (Tw ${Math.round(twF)}°F)` : ''}`, color: '#22c55e', twF };
  }

  function getLocationNowIsoHour(tz = 'America/New_York') {
    return new Date().toLocaleString('sv-SE', { timeZone: tz }).slice(0, 13).replace(' ', 'T') + ':00';
  }

  function computeQuantile(s, q) {
    if (!s || !s.length) return null;
    if (s.length === 1) return s[0];
    const pos = (s.length - 1) * q, b = Math.floor(pos), r = pos - b;
    return s[b + 1] !== undefined ? s[b] + r * (s[b + 1] - s[b]) : s[b];
  }

  function summarizeEnsembleMatrices(dates, maxM, minM, rainM, snowM, snowUnit = 'inch') {
    const valid = v => v !== null && v !== undefined && Number.isFinite(Number(v));
    const frac = (arr, thr) => { const a = arr.filter(valid); return a.length ? a.filter(v => v >= thr).length / a.length : null; };
    const dist = (arr) => {
      if (!arr.length) return null;
      const sum = arr.reduce((a, b) => a + b, 0);
      return {
        count: arr.length, min: arr[0], p10: computeQuantile(arr, 0.10), p25: computeQuantile(arr, 0.25),
        median: computeQuantile(arr, 0.5), mean: sum / arr.length, p75: computeQuantile(arr, 0.75),
        p90: computeQuantile(arr, 0.90), max: arr[arr.length - 1]
      };
    };
    const memberCount = Math.max(maxM[0]?.length || 0, minM[0]?.length || 0, rainM[0]?.length || 0, snowM[0]?.length || 0);
    const dailyStats = dates.map((dateStr, di) => {
      const maxRow = (maxM[di] || []).filter(valid).map(Number).sort((a, b) => a - b);
      const minRow = (minM[di] || []).filter(valid).map(Number).sort((a, b) => a - b);
      const rainRow = (rainM[di] || []).filter(valid).map(Number).sort((a, b) => a - b);
      const snowRow = (snowM[di] || []).filter(valid).map(Number).sort((a, b) => a - b);
      const rRaw = rainM[di] || [], sRaw = snowM[di] || [];
      const kLen = Math.max(rRaw.length, sRaw.length), qpfVals = [];
      for (let j = 0; j < kLen; j++) {
        const rv = valid(rRaw[j]) ? Number(rRaw[j]) : null;
        const sv = valid(sRaw[j]) ? Number(sRaw[j]) : null;
        if (rv !== null || sv !== null) qpfVals.push((rv || 0) + (sv || 0) / 10);
      }
      return {
        date: dateStr, max: dist(maxRow), min: dist(minRow), rain: dist(rainRow), snow: dist(snowRow),
        probs: {
          rain10: frac(rainRow, 0.1), rain50: frac(rainRow, 0.5),
          snow01: frac(snowRow, 0.1), snow1: frac(snowRow, 1), snow3: frac(snowRow, 3), snow6: frac(snowRow, 6),
          qpf01: frac(qpfVals, 0.1), qpf05: frac(qpfVals, 0.5), qpf1: frac(qpfVals, 1)
        }
      };
    });
    return { memberCount, snowUnit, dates, maxM, minM, snowM, rainM, days: dailyStats };
  }

  function parseEnsemblePayload(json) {
    if (!json || !json.daily || !json.daily.time) return null;
    const dates = json.daily.time, keys = Object.keys(json.daily);
    const maxKeys = keys.filter(k => k === 'temperature_2m_max' || k.startsWith('temperature_2m_max_member'));
    const minKeys = keys.filter(k => k === 'temperature_2m_min' || k.startsWith('temperature_2m_min_member'));
    const rainKeys = keys.filter(k => k === 'rain_sum' || k.startsWith('rain_sum_member'));
    const snowKeys = keys.filter(k => k === 'snowfall_sum' || k.startsWith('snowfall_sum_member'));
    const sUnitKey = Object.keys(json.daily_units || {}).find(k => k.startsWith('snowfall_sum'));
    const snowUnit = String(json.daily_units?.[sUnitKey] || 'cm');
    const snowIn = snowUnit.toLowerCase().includes('inch') || snowUnit.toLowerCase() === 'in' ? 1 : 1 / 2.54;
    const valid = v => v !== null && v !== undefined && Number.isFinite(Number(v));
    const r1 = v => Math.round(v * 10) / 10, r3 = v => Math.round(v * 1000) / 1000;
    return summarizeEnsembleMatrices(
      dates,
      dates.map((_, i) => maxKeys.map(k => valid(json.daily[k]?.[i]) ? r1(Number(json.daily[k][i])) : null)),
      dates.map((_, i) => minKeys.map(k => valid(json.daily[k]?.[i]) ? r1(Number(json.daily[k][i])) : null)),
      dates.map((_, i) => rainKeys.map(k => valid(json.daily[k]?.[i]) ? r3(Number(json.daily[k][i])) : null)),
      dates.map((_, i) => snowKeys.map(k => valid(json.daily[k]?.[i]) ? r3(Number(json.daily[k][i]) * snowIn) : null)),
      'inch'
    );
  }

  function combineParsedEnsembles(epsParsed, gefsParsed) {
    if (!epsParsed && !gefsParsed) return null;
    if (!epsParsed) return gefsParsed;
    if (!gefsParsed) return epsParsed;
    const eMap = new Map(epsParsed.dates.map((d, i) => [d, i]));
    const gMap = new Map(gefsParsed.dates.map((d, i) => [d, i]));
    const allDates = Array.from(new Set([...epsParsed.dates, ...gefsParsed.dates])).sort();
    const eK = epsParsed.memberCount || 0, gK = gefsParsed.memberCount || 0;
    const mergeMat = (eMat, gMat) => allDates.map(d => {
      const ei = eMap.get(d), gi = gMap.get(d);
      return ((ei !== undefined && eMat?.[ei]) ? eMat[ei] : new Array(eK).fill(null))
        .concat((gi !== undefined && gMat?.[gi]) ? gMat[gi] : new Array(gK).fill(null));
    });
    return summarizeEnsembleMatrices(
      allDates,
      mergeMat(epsParsed.maxM, gefsParsed.maxM),
      mergeMat(epsParsed.minM, gefsParsed.minM),
      mergeMat(epsParsed.rainM, gefsParsed.rainM),
      mergeMat(epsParsed.snowM, gefsParsed.snowM),
      'inch'
    );
  }

  function buildCleanRrfsDaily(data) {
    const dailyTimes = data.daily.time || [], hourlyTimes = data.hourly.time || [];
    const hT = data.hourly.temperature_2m_ncep_rrfs_conus || [];
    const dMax = data.daily.temperature_2m_max_ncep_rrfs_conus || [], dMin = data.daily.temperature_2m_min_ncep_rrfs_conus || [];
    const dRain = data.daily.rain_sum_ncep_rrfs_conus || [], dSnow = data.daily.snowfall_sum_ncep_rrfs_conus || [];
    const valid = {};
    hourlyTimes.forEach((ts, i) => { const dk = ts.slice(0, 10); if (hT[i] !== null && hT[i] !== undefined) valid[dk] = (valid[dk] || 0) + 1; });
    const clean = { max: [], min: [], rain: [], snow: [], validHours: [], hasAnyData: hT.some(v => v !== null && v !== undefined) };
    dailyTimes.forEach((ds, i) => {
      const hrs = valid[ds] || 0;
      clean.validHours.push(hrs);
      if (hrs >= 6 && dMax[i] !== null && dMax[i] !== undefined) {
        clean.max.push(dMax[i]); clean.min.push(dMin[i]); clean.rain.push(dRain[i] ?? 0); clean.snow.push(dSnow[i] ?? 0);
      } else { clean.max.push(null); clean.min.push(null); clean.rain.push(null); clean.snow.push(null); }
    });
    return clean;
  }

  function formatDayLabel(iso) { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }); }
  function formatShortMonthDay(iso) { const [y, m, d] = iso.split('-').map(Number); return `${new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short' }).toUpperCase()} ${d}`; }
  function formatWeekdayShort(iso) { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short' }); }
  function formatHourlyLabel(iso) { const [dp, tp] = iso.split('T'); const [y, m, d] = dp.split('-').map(Number); const hr = Number((tp || '00:00').split(':')[0]); const day = new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short' }); return `${day} ${hr % 12 === 0 ? 12 : hr % 12} ${hr >= 12 ? 'PM' : 'AM'}`; }
  function formatRunInitStamp(entry) {
    if (!entry || !entry.init) return null;
    const d = new Date(entry.init * 1000), z = String(d.getUTCHours()).padStart(2, '0') + 'Z';
    if (d.toLocaleDateString('en-US', { timeZone: 'UTC' }) === new Date().toLocaleDateString('en-US', { timeZone: 'UTC' })) return z;
    return d.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }) + ' ' + z;
  }

  function milesBetween(a, b, c, d) { const r = x => x * Math.PI / 180, h = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2; return 2 * 3958.8 * Math.asin(Math.sqrt(h)); }
  function fmtAge(min) { if (!Number.isFinite(min)) return 'unknown age'; const m = Math.max(0, Math.round(min)); if (m < 2) return 'just now'; if (m < 60) return `${m} min ago`; const h = Math.floor(m / 60); return h < 48 ? `${h}h ${m % 60}m ago` : `${Math.floor(h / 24)} days ago`; }

  async function fetchJson(url, options = {}, timeoutMs = 18000) {
    const c = new AbortController(), parentSignal = options.signal;
    let onParentAbort = null;
    if (parentSignal) {
      if (parentSignal.aborted) c.abort();
      else { onParentAbort = () => c.abort(); parentSignal.addEventListener('abort', onParentAbort, { once: true }); }
    }
    const timer = setTimeout(() => c.abort(), timeoutMs);
    try {
      const r = await fetch(omUrl(url), { ...options, signal: c.signal });
      if (!r.ok) {
        const err = new Error(`HTTP ${r.status}`);
        err.status = r.status;
        const ra = r.headers?.get?.('Retry-After');
        if (ra && Number.isFinite(Number(ra))) err.retryAfterMs = Math.min(4000, Math.max(500, Number(ra) * 1000));
        throw err;
      }
      return await r.json();
    } finally {
      clearTimeout(timer);
      if (parentSignal && onParentAbort) parentSignal.removeEventListener('abort', onParentAbort);
    }
  }

  function abortableSleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
      const t = setTimeout(() => { if (signal && onAbort) signal.removeEventListener('abort', onAbort); resolve(); }, ms);
      const onAbort = () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function fetchEnsembleWithRetry(url, options = {}, staggerMs = 0) {
    const signal = options.signal;
    if (staggerMs > 0) await abortableSleep(staggerMs, signal);
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      try { return await fetchJson(url, options, 20000); }
      catch (err) {
        if (err.name === 'AbortError' && signal?.aborted) throw err;
        lastErr = err;
        const retryable = err.status === 429 || err.status === 502 || err.status === 503 || err.status === 504 || err.name === 'AbortError';
        if (!retryable || attempt === 2) break;
        await abortableSleep(err.retryAfterMs || (900 * Math.pow(1.8, attempt) + Math.floor(Math.random() * 350)), signal);
      }
    }
    throw lastErr || new Error('Ensemble request failed');
  }

  function buildApiUrls(cfg) {
    const tzEnc = encodeURIComponent(cfg.tz);
    const q = `latitude=${cfg.lat}&longitude=${cfg.lon}&daily=${BASE_DAILY}&hourly=${BASE_HOURLY}&temperature_unit=fahrenheit&precipitation_unit=inch&wind_speed_unit=mph&timezone=${tzEnc}&forecast_days=15`;
    return {
      combined: `https://api.open-meteo.com/v1/forecast?${q}&models=ecmwf_ifs025,gfs_seamless`,
      rrfsSeamless: `https://api.open-meteo.com/v1/forecast?latitude=${cfg.lat}&longitude=${cfg.lon}&daily=${BASE_DAILY}&hourly=${BASE_HOURLY}&models=ncep_rrfs_conus&temperature_unit=fahrenheit&precipitation_unit=inch&wind_speed_unit=mph&timezone=${tzEnc}&forecast_days=4`,
      eps: `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${cfg.lat}&longitude=${cfg.lon}&daily=temperature_2m_max,temperature_2m_min,rain_sum,snowfall_sum&models=ecmwf_ifs025&temperature_unit=fahrenheit&precipitation_unit=inch&timezone=${tzEnc}&forecast_days=15`,
      gefs: `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${cfg.lat}&longitude=${cfg.lon}&daily=temperature_2m_max,temperature_2m_min,rain_sum,snowfall_sum&models=gfs025&temperature_unit=fahrenheit&precipitation_unit=inch&timezone=${tzEnc}&forecast_days=15`
    };
  }

  async function fetchRrfs84h(cfg, parentSignal) {
    const now = Date.now(), t = new Date(now), base = Math.floor(t.getUTCHours() / 6) * 6;
    let init = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate(), base);
    if (now - init < 4 * 3600 * 1000) init -= 6 * 3600 * 1000;
    const tzEnc = encodeURIComponent(cfg.tz);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (parentSignal?.aborted) return null;
      const iso = new Date(init).toISOString().slice(0, 16);
      const url = `https://single-runs-api.open-meteo.com/v1/forecast?latitude=${cfg.lat}&longitude=${cfg.lon}&daily=${BASE_DAILY}&hourly=${BASE_HOURLY}&models=ncep_rrfs_conus&run=${iso}&temperature_unit=fahrenheit&precipitation_unit=inch&wind_speed_unit=mph&timezone=${tzEnc}&forecast_days=4`;
      try {
        const j = await fetchJson(url, { signal: parentSignal }, 15000);
        const temps = (j.hourly?.temperature_2m_ncep_rrfs_conus || j.hourly?.temperature_2m || []);
        if (temps.filter(v => v != null).length >= 24) return j;
      } catch (e) { if (e.name === 'AbortError' && parentSignal?.aborted) return null; }
      init -= 6 * 3600 * 1000;
    }
    return null;
  }

  async function fetchDetSeparately(urls, ts, parentSignal) {
    const parts = [];
    for (const m of ['ecmwf_ifs025', 'gfs_seamless']) {
      if (parentSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
      try {
        const j = await fetchJson(urls.combined.replace('models=ecmwf_ifs025,gfs_seamless', `models=${m}`) + ts, { signal: parentSignal });
        ['daily', 'hourly', 'daily_units', 'hourly_units'].forEach(sec => {
          const o = {};
          Object.entries(j[sec] || {}).forEach(([k, v]) => { o[(k === 'time' || k.endsWith(`_${m}`)) ? k : `${k}_${m}`] = v; });
          j[sec] = o;
        });
        parts.push(j);
      } catch (e) { if (e.name === 'AbortError' && parentSignal?.aborted) throw e; }
    }
    if (!parts.length) throw new Error('Deterministic forecast unavailable (ECMWF and GFS both failed).');
    const base = parts[0];
    parts.slice(1).forEach(j => ['daily', 'hourly', 'daily_units', 'hourly_units'].forEach(sec => {
      Object.entries(j[sec]).forEach(([k, v]) => { if (k !== 'time') base[sec][k] = v; });
    }));
    return base;
  }

  function formatGeocodeResult(item) {
    const name = item.name || 'Unknown', admin1 = item.admin1 || '', cc = (item.country_code || '').toUpperCase();
    const stateAbbr = cc === 'US' ? (US_STATE_ABBR[admin1.toLowerCase()] || admin1) : admin1;
    const label = stateAbbr ? `${name}, ${stateAbbr}${cc && cc !== 'US' ? ' · ' + cc : ''}` : (cc ? `${name}, ${cc}` : name);
    return {
      key: `custom_${Number(item.latitude).toFixed(4)}_${Number(item.longitude).toFixed(4)}`,
      name: label, lat: Number(item.latitude), lon: Number(item.longitude),
      tz: item.timezone || 'America/New_York', countryCode: cc, admin1,
      population: item.population || 0, postcodes: item.postcodes || []
    };
  }

  async function queryOpenMeteoGeocode(rawQuery) {
    const q = String(rawQuery || '').trim();
    if (!q) return [];
    if (_geoSearchCtrl) { try { _geoSearchCtrl.abort(); } catch (e) {} }
    _geoSearchCtrl = new AbortController();
    const signal = _geoSearchCtrl.signal;
    const isUsZip = /^\d{5}(?:-\d{4})?$/.test(q), zip5 = isUsZip ? q.slice(0, 5) : null;
    const commaParts = q.split(',').map(s => s.trim()).filter(Boolean);
    const townPart = commaParts[0] || q, regionPart = commaParts[1] || '';
    const fetchGeo = async (nameStr, count = 10, cc = '') => {
      const u = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(nameStr)}&count=${count}&language=en&format=json${cc ? `&countryCode=${cc}` : ''}`;
      const j = await fetchJson(u, { signal }, 8000);
      return Array.isArray(j.results) ? j.results : [];
    };
    let rawResults = [];
    if (zip5) { rawResults = await fetchGeo(zip5, 10, 'US'); if (!rawResults.length) rawResults = await fetchGeo(zip5, 10); }
    else { rawResults = await fetchGeo(q, 10); if (!rawResults.length && commaParts.length > 1) rawResults = await fetchGeo(townPart, 15); }
    let formatted = rawResults.map(formatGeocodeResult);
    if (regionPart) {
      const rLow = regionPart.toLowerCase(), fullState = (US_STATE_NAMES[regionPart.toUpperCase()] || '').toLowerCase();
      const filtered = formatted.filter(r => {
        const a = (r.admin1 || '').toLowerCase(), n = r.name.toLowerCase();
        return a === rLow || (fullState && a === fullState) || n.endsWith(`, ${rLow}`);
      });
      if (filtered.length) formatted = filtered;
    }
    if (zip5) formatted.sort((a, b) => (b.postcodes.includes(zip5) ? 1 : 0) - (a.postcodes.includes(zip5) ? 1 : 0));
    return formatted.slice(0, 8);
  }

  function pruneStorageTier(storage, keepKey) {
    try {
      for (let i = storage.length - 1; i >= 0; i--) {
        const k = storage.key(i);
        if (k && (k.startsWith('wx_ens_cache_v1_') || (k.startsWith(ENS_CACHE_PREFIX) && k !== keepKey))) storage.removeItem(k);
      }
    } catch (e) {}
  }

  function loadEnsembleCache(cacheSlug) {
    const key = `${ENS_CACHE_PREFIX}${cacheSlug}`;
    if (_memEnsembleCache.has(key)) return _memEnsembleCache.get(key);
    for (const tierName of ['localStorage', 'sessionStorage']) {
      try {
        const st = global[tierName];
        if (!st) continue;
        const raw = st.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') { _memEnsembleCache.set(key, parsed); return parsed; }
        }
      } catch (e) {}
    }
    return {};
  }

  function saveEnsembleCache(cacheSlug, epsParsed, gefsParsed) {
    const key = `${ENS_CACHE_PREFIX}${cacheSlug}`;
    const existing = { ...loadEnsembleCache(cacheSlug) }, now = Date.now();
    const compact = p => p ? ({ memberCount: p.memberCount, snowUnit: p.snowUnit || 'inch', dates: p.dates, maxM: p.maxM, minM: p.minM, rainM: p.rainM, snowM: p.snowM }) : null;
    if (epsParsed) existing.eps = { savedAt: now, parsed: compact(epsParsed) };
    if (gefsParsed) existing.gefs = { savedAt: now, parsed: compact(gefsParsed) };
    _memEnsembleCache.set(key, existing);
    const serialized = JSON.stringify(existing);
    for (const tierName of ['localStorage', 'sessionStorage']) {
      try {
        const st = global[tierName];
        if (!st) continue;
        try { st.setItem(key, serialized); } catch (quotaErr) { pruneStorageTier(st, key); st.setItem(key, serialized); }
        break;
      } catch (e) {}
    }
  }

  function hydrateCachedEnsemble(entry, expectedFirstDate) {
    if (!entry) return null;
    if (entry.savedAt && Date.now() - entry.savedAt > ENS_CACHE_MAX_AGE_MS) return null;
    let parsed = null;
    if (entry.parsed?.dates && entry.parsed?.maxM && entry.parsed?.minM) {
      parsed = summarizeEnsembleMatrices(entry.parsed.dates, entry.parsed.maxM, entry.parsed.minM, entry.parsed.rainM || [], entry.parsed.snowM || [], entry.parsed.snowUnit || 'inch');
    } else if (entry.data?.daily?.time) parsed = parseEnsemblePayload(entry.data);
    if (!parsed) return null;
    if (expectedFirstDate && parsed.dates?.[0] !== expectedFirstDate) return null;
    return parsed;
  }

  async function resolveNwsStationsForPoint(lat, lon, locKey, signal) {
    if (OBS_AIRPORTS[locKey]) return OBS_AIRPORTS[locKey].map(([id, name, la, lo]) => ({ id, name, dist: milesBetween(lat, lon, la, lo) }));
    const cKey = `${lat.toFixed(2)},${lon.toFixed(2)}`;
    if (_nwsStationCache.has(cKey)) return _nwsStationCache.get(cKey);
    try {
      const pt = await fetchJson(`https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`, { headers: { Accept: 'application/geo+json' }, signal }, 8000);
      const stUrl = pt?.properties?.observationStations;
      if (!stUrl) return [];
      const stJson = await fetchJson(stUrl, { headers: { Accept: 'application/geo+json' }, signal }, 8000);
      const list = (stJson?.features || []).slice(0, 6).map(f => {
        const coords = f.geometry?.coordinates || [];
        return { id: f.properties?.stationIdentifier, name: f.properties?.name || f.properties?.stationIdentifier, dist: coords.length >= 2 ? milesBetween(lat, lon, coords[1], coords[0]) : null };
      }).filter(s => s.id);
      if (list.length) _nwsStationCache.set(cKey, list);
      return list;
    } catch (e) { return []; }
  }

  async function fetchStationObs(id, signal) {
    const json = await fetchJson(`https://api.weather.gov/stations/${id}/observations/latest`, { headers: { Accept: 'application/geo+json' }, signal }, 9000);
    const p = json?.properties; if (!p) throw new Error('no data');
    const t = p.timestamp ? Date.parse(p.timestamp) : NaN, tempF = nwsTempToF(p.temperature);
    return {
      tempF, dewF: nwsTempToF(p.dewpoint),
      rh: p.relativeHumidity?.value != null ? Math.round(Number(p.relativeHumidity.value)) : null,
      windMph: nwsWindToMph(p.windSpeed), gustMph: nwsWindToMph(p.windGust),
      windDirDeg: p.windDirection?.value ?? null, description: p.textDescription || 'Observed',
      timestamp: p.timestamp || null, ageMin: Number.isFinite(t) ? (Date.now() - t) / 60000 : Infinity, usable: tempF != null
    };
  }

  async function fetchOpenMeteoFallbackObs(lat, lon, tz, locName, signal) {
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,dew_point_2m,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=${encodeURIComponent(tz)}`;
    const j = await fetchJson(u, { signal }, 8000);
    const cur = j?.current; if (!cur || cur.temperature_2m == null) return null;
    const wmoMap = { 0:'Clear sky',1:'Mainly clear',2:'Partly cloudy',3:'Overcast',45:'Fog',48:'Rime fog',51:'Light drizzle',53:'Drizzle',55:'Dense drizzle',61:'Light rain',63:'Rain',65:'Heavy rain',66:'Freezing rain',67:'Heavy freezing rain',71:'Light snow',73:'Snow',75:'Heavy snow',77:'Snow grains',80:'Rain showers',81:'Moderate showers',82:'Violent showers',85:'Snow showers',86:'Heavy snow showers',95:'Thunderstorm',96:'Thunderstorm + hail',99:'Severe thunderstorm' };
    return {
      ok: true, stale: false, source: 'model', st: { id: 'MODEL', name: `${locName} Grid`, dist: 0 },
      primary: { st: { id: 'MODEL' }, usable: true, ageMin: 0 },
      tempF: cur.temperature_2m, dewF: cur.dew_point_2m, rh: cur.relative_humidity_2m != null ? Math.round(cur.relative_humidity_2m) : null,
      windMph: cur.wind_speed_10m != null ? Math.round(cur.wind_speed_10m) : null, gustMph: cur.wind_gusts_10m != null ? Math.round(cur.wind_gusts_10m) : null,
      windDirDeg: cur.wind_direction_10m ?? null, description: wmoMap[cur.weather_code] || 'Current Conditions', timestamp: null, ageMin: 0, usable: true
    };
  }

  async function fetchObservationForPoint(cfg, signal, maxAgeMin = OBS_MAX_AGE_MIN) {
    const stations = await resolveNwsStationsForPoint(cfg.lat, cfg.lon, cfg.key, signal);
    if (signal?.aborted) return null;
    if (stations.length) {
      const attempt = async st => { try { return { ...(await fetchStationObs(st.id, signal)), st }; } catch (e) { return { st, usable: false, ageMin: Infinity, err: e.message || 'unreachable' }; } };
      const fresh = r => r.usable && r.ageMin <= maxAgeMin;
      const first = await attempt(stations[0]), all = [first];
      if (signal?.aborted) return null;
      let pick = fresh(first) ? first : null;
      if (!pick && stations.length > 1) { all.push(...await Promise.all(stations.slice(1).map(attempt))); pick = all.find(fresh) || null; }
      if (signal?.aborted) return null;
      const best = pick || all.filter(r => r.usable).sort((a, b) => a.ageMin - b.ageMin)[0];
      if (best) return { ok: true, ...best, stale: !pick, primary: first, stations };
    }
    try { const fbObs = await fetchOpenMeteoFallbackObs(cfg.lat, cfg.lon, cfg.tz, cfg.name, signal); if (fbObs) return fbObs; } catch (e) { if (signal?.aborted) return null; }
    return { ok: false, error: `No station reporting near ${cfg.name}` };
  }

  async function fetchModelRuns(tz, signal) {
    const results = await Promise.all(MODEL_RUNS.map(async m => {
      for (const dom of m.domains) {
        try {
          const r = await fetch(`https://api.open-meteo.com/data/${dom}/static/meta.json?_=${Math.floor(Date.now() / 60000)}`, { signal });
          if (!r.ok) continue;
          const j = await r.json();
          if (j.last_run_initialisation_time) return { m, j };
        } catch (e) {}
      }
      return { m, j: null };
    }));
    if (signal?.aborted) return { meta: {}, results: [] };
    const meta = {};
    results.forEach(({ m, j }) => { if (j) meta[m.label] = { init: j.last_run_initialisation_time, avail: j.last_run_availability_time || j.last_run_modification_time }; });
    return { meta, results, tz };
  }

  async function fetchActiveAlertsForPoint(cfg, signal) {
    if (cfg.countryCode && cfg.countryCode !== 'US') return { usOnly: true, features: [] };
    const aj = await fetchJson(`https://api.weather.gov/alerts/active?point=${Number(cfg.lat).toFixed(4)},${Number(cfg.lon).toFixed(4)}`, { headers: { Accept: 'application/geo+json' }, signal }, 10000);
    return { usOnly: false, features: aj.features || [] };
  }

  function mergeRrfsPayload(target, rrfsData) {
    if (!rrfsData || !rrfsData.daily || !rrfsData.hourly) return;
    if (rrfsData.daily_units) {
      target.daily_units = target.daily_units || {};
      const su = rrfsData.daily_units.snowfall_sum_ncep_rrfs_conus || rrfsData.daily_units.snowfall_sum;
      if (su) target.daily_units.snowfall_sum_ncep_rrfs_conus = su;
    }
    const dLen = target.daily.time.length, hLen = target.hourly.time.length;
    const mapD = src => { const out = new Array(dLen).fill(null); if (!src) return out; rrfsData.daily.time.forEach((t, i) => { const ti = target.daily.time.indexOf(t); if (ti !== -1) out[ti] = src[i]; }); return out; };
    const hMap = new Map(target.hourly.time.map((t, i) => [t, i]));
    const mapH = src => { const out = new Array(hLen).fill(null); if (!src) return out; rrfsData.hourly.time.forEach((t, i) => { const ti = hMap.get(t); if (ti !== undefined) out[ti] = src[i]; }); return out; };
    const id = 'ncep_rrfs_conus';
    ['temperature_2m_max', 'temperature_2m_min', 'rain_sum', 'snowfall_sum'].forEach(v => { target.daily[`${v}_${id}`] = mapD(rrfsData.daily[`${v}_${id}`] || rrfsData.daily[v]); });
    ['temperature_2m', 'dewpoint_2m', 'precipitation', 'rain', 'showers', 'snowfall', 'wind_speed_10m', 'wind_gusts_10m'].forEach(v => { target.hourly[`${v}_${id}`] = mapH(rrfsData.hourly[`${v}_${id}`] || rrfsData.hourly[v]); });
  }

  function ensureModelArrays(data) {
    const dLen = data.daily.time.length, hLen = data.hourly.time.length;
    ['ecmwf_ifs025', 'gfs_seamless', 'ncep_rrfs_conus'].forEach(id => {
      ['temperature_2m_max', 'temperature_2m_min', 'rain_sum', 'snowfall_sum'].forEach(v => { const k = `${v}_${id}`; if (!Array.isArray(data.daily[k])) data.daily[k] = new Array(dLen).fill(null); });
      ['temperature_2m', 'dewpoint_2m', 'precipitation', 'rain', 'showers', 'snowfall', 'wind_speed_10m', 'wind_gusts_10m'].forEach(v => { const k = `${v}_${id}`; if (!Array.isArray(data.hourly[k])) data.hourly[k] = new Array(hLen).fill(null); });
    });
  }

  global.WeatherCore = Object.freeze({
    version: '1.0.0', DEFAULT_LOCATION, PRESET_LOCATIONS, US_STATE_NAMES, US_STATE_ABBR, MODEL_RUNS, OBS_MAX_AGE_MIN,
    registerPageAdapter, getPageAdapter, omUrl, isValidTimeZone, fallbackTimeZone, isValidCoord, sanitizeCountryCode,
    escapeHtml, formatCoords, formatTempF, formatRainIn, snowValueToInches, formatSnowIn, formatWindMph,
    nwsTempToF, nwsWindToMph, degreesToCardinal, computeWetBulbF, computeApparentTempF, classifyHourlyPrecipPhase,
    getLocationNowIsoHour, computeQuantile, summarizeEnsembleMatrices, parseEnsemblePayload, combineParsedEnsembles,
    buildCleanRrfsDaily, formatDayLabel, formatShortMonthDay, formatWeekdayShort, formatHourlyLabel, formatRunInitStamp,
    milesBetween, fmtAge, fetchJson, abortableSleep, fetchEnsembleWithRetry, buildApiUrls, fetchRrfs84h,
    fetchDetSeparately, formatGeocodeResult, queryOpenMeteoGeocode, loadEnsembleCache, saveEnsembleCache,
    hydrateCachedEnsemble, resolveNwsStationsForPoint, fetchStationObs, fetchOpenMeteoFallbackObs,
    fetchObservationForPoint, fetchModelRuns, fetchActiveAlertsForPoint, mergeRrfsPayload, ensureModelArrays
  });
})(typeof window !== 'undefined' ? window : globalThis);
