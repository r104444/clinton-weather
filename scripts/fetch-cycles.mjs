import fs from 'node:fs/promises';
import path from 'node:path';

const HISTORY_FILE = path.resolve('bufr-history.json');
const MAX_CYCLES_PER_MODEL = 4;

// TODO: Update these coordinates to match your dashboard's location
const LAT = 42.4167;
const LON = -71.6828;

// TODO: Adjust endpoint URLs / model slugs to match your HTML CONFIG
const MODELS = [
  {
    key: 'ecmwf',
    metaUrl: 'https://api.open-meteo.com/data/ecmwf_ifs025/static/meta.json',
    forecastUrl: `https://api.open-meteo.com/v1/ecmwf?latitude=${LAT}&longitude=${LON}&hourly=precipitation,rain,snowfall&precipitation_unit=inch&forecast_days=10&timezone=UTC`
  },
  {
    key: 'gfs',
    metaUrl: 'https://api.open-meteo.com/data/ncep_gfs025/static/meta.json',
    forecastUrl: `https://api.open-meteo.com/v1/gfs?latitude=${LAT}&longitude=${LON}&hourly=precipitation,rain,snowfall&precipitation_unit=inch&forecast_days=10&timezone=UTC`
  },
  {
    key: 'rrfs',
    metaUrl: 'https://api.open-meteo.com/data/ncep_rrfs_conus/static/meta.json',
    forecastUrl: `https://api.open-meteo.com/v1/forecast?latitude=${LAT}&longitude=${LON}&models=ncep_rrfs_conus&hourly=precipitation,rain,snowfall&precipitation_unit=inch&timezone=UTC`
  }
];

async function loadHistory() {
  try {
    const raw = await fs.readFile(HISTORY_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return { updatedAt: null, models: {} };
  }
}

async function main() {
  const history = await loadHistory();
  let changed = false;

  for (const model of MODELS) {
    try {
      const metaRes = await fetch(model.metaUrl);
      if (!metaRes.ok) {
        console.warn(`[${model.key}] Meta fetch failed: HTTP ${metaRes.status}`);
        continue;
      }

      const meta = await metaRes.json();
      // Open-Meteo meta.json exposes last_run_initialisation_time (Unix seconds)
      const initUnix = meta.last_run_initialisation_time;
      if (!initUnix) {
        console.warn(`[${model.key}] Missing last_run_initialisation_time`);
        continue;
      }

      const initDate = new Date(initUnix * 1000);
      const cycleHour = initDate.getUTCHours();
      const cycleLabel = `${String(cycleHour).padStart(2, '0')}Z`;
      const cycleId = initDate.toISOString(); // e.g., "2026-12-17T18:00:00.000Z"

      // Only record 00Z, 06Z, 12Z, and 18Z synoptic cycles
      if (![0, 6, 12, 18].includes(cycleHour)) {
        console.log(`[${model.key}] Skipping off-synoptic cycle ${cycleLabel} (${cycleId})`);
        continue;
      }

      const existing = history.models[model.key] || [];
      if (existing.some((entry) => entry.cycleId === cycleId)) {
        console.log(`[${model.key}] Cycle ${cycleId} already saved.`);
        continue;
      }

      console.log(`[${model.key}] New cycle detected: ${cycleId} (${cycleLabel}). Fetching forecast...`);
      const fcRes = await fetch(model.forecastUrl);
      if (!fcRes.ok) {
        console.warn(`[${model.key}] Forecast fetch failed: HTTP ${fcRes.status}`);
        continue;
      }

      const forecast = await fcRes.json();

      const updatedList = [
        {
          cycleId,
          cycleLabel,
          initUnix,
          fetchedAt: new Date().toISOString(),
          hourly: forecast.hourly || {}
        },
        ...existing
      ]
        // Keep newest cycles first, capped at MAX_CYCLES_PER_MODEL
        .sort((a, b) => b.initUnix - a.initUnix)
        .slice(0, MAX_CYCLES_PER_MODEL);

      history.models[model.key] = updatedList;
      changed = true;
    } catch (err) {
      console.error(`[${model.key}] Error:`, err.message);
    }
  }

  if (changed) {
    history.updatedAt = new Date().toISOString();
    await fs.writeFile(HISTORY_FILE, JSON.stringify(history, null, 2) + '\n', 'utf8');
    console.log('Saved updated bufr-history.json');
  } else {
    console.log('No updates needed.');
  }
}

main();
