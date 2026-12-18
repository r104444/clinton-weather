from datetime import datetime, timedelta, timezone
import math
from zoneinfo import ZoneInfo

import matplotlib.dates as mdates
import matplotlib.patches as mpatches
import matplotlib.pyplot as plt
import numpy as np
import requests

# --- Configuration (matched to index-storm-outlook-v2.html) ---
LAT = 42.4168
LON = -71.6828
TZ_NAME = "America/New_York"
LOCAL_TZ = ZoneInfo(TZ_NAME)
LOCATION_LABEL = "Clinton, MA"

MODELS = [
    ("ECMWF", "ecmwf_ifs025", 4),
    ("GFS", "gfs_seamless", 4),
    ("RRFS 3km", "ncep_rrfs_conus", 4),
]

# Phase colors matching the HTML legend
PHASE_COLORS = {
    "snow": "#2563eb",   # blue-600
    "rain": "#059669",   # emerald-600
    "mix": "#ec4899",    # pink-500
    "nodata": "#cbd5e1", # slate-300
}

SINGLE_RUN_URL = "https://single-runs-api.open-meteo.com/v1/forecast"
HOURLY_VARS = "temperature_2m,dewpoint_2m,precipitation,rain,showers,snowfall"


def get_recent_synoptic_cycles(count: int = 4) -> list[datetime]:
    """Return the most recent `count` 6-hourly synoptic cycles (00Z, 06Z, 12Z, 18Z)."""
    now = datetime.now(timezone.utc)
    # Step back ~4 hours so we don't ask for a cycle that hasn't finished ingesting
    ref = now - timedelta(hours=4)
    base_hour = (ref.hour // 6) * 6
    latest = ref.replace(hour=base_hour, minute=0, second=0, microsecond=0)
    return [latest - timedelta(hours=6 * i) for i in range(count)]


def compute_wet_bulb_f(temp_f: float | None, dew_f: float | None) -> float | None:
    """Same Stull wet-bulb approximation used in index-storm-outlook-v2.html."""
    if temp_f is None or dew_f is None:
        return None
    t_c = (temp_f - 32.0) * 5.0 / 9.0
    td_c = (dew_f - 32.0) * 5.0 / 9.0
    rh = max(
        1.0,
        min(
            100.0,
            100.0
            * math.exp(
                (17.625 * td_c) / (243.04 + td_c)
                - (17.625 * t_c) / (243.04 + t_c)
            ),
        ),
    )
    tw_c = (
        t_c * math.atan(0.151977 * math.sqrt(rh + 8.313659))
        + math.atan(t_c + rh)
        - math.atan(rh - 1.676331)
        + 0.00391838 * (rh**1.5) * math.atan(0.023101 * rh)
        - 4.686035
    )
    return tw_c * 9.0 / 5.0 + 32.0


def classify_hourly_phase(
    q: float | None,
    rain_raw: float | None,
    showers_raw: float | None,
    snow_in: float | None,
    temp_f: float | None,
    dew_f: float | None,
) -> str | None:
    """Classify hourly precip into 'rain', 'snow', 'mix', or None (dry)."""
    if q is None or q < 0.004:
        return None
    tw_f = compute_wet_bulb_f(temp_f, dew_f)
    if (temp_f is not None and temp_f > 42.0) or (tw_f is not None and tw_f > 36.0):
        return "rain"

    has_explicit_rain = rain_raw is not None or showers_raw is not None
    r = (rain_raw or 0.0) + (showers_raw or 0.0)
    s_liq = (
        (snow_in / 10.0)
        if (snow_in is not None and snow_in > 0)
        else (max(0.0, q - r) if has_explicit_rain else 0.0)
    )
    marginal = tw_f is not None and 30.5 <= tw_f <= 34.5
    mixed = r > 0.002 and s_liq > 0.002

    if mixed or (marginal and (s_liq > 0 or (temp_f is not None and temp_f <= 35.5))):
        return "mix"
    if s_liq > r or (tw_f is not None and tw_f < 30.5):
        return "snow"
    return "rain"


def fetch_model_cycle(model_id: str, run_dt: datetime, forecast_days: int = 4) -> dict | None:
    """Fetch a single synoptic run from Open-Meteo single-runs-api."""
    run_iso = run_dt.strftime("%Y-%m-%dT%H:%M")
    params = {
        "latitude": LAT,
        "longitude": LON,
        "hourly": HOURLY_VARS,
        "models": model_id,
        "run": run_iso,
        "temperature_unit": "fahrenheit",
        "precipitation_unit": "inch",
        "wind_speed_unit": "mph",
        "timezone": TZ_NAME,
        "forecast_days": forecast_days,
    }
    try:
        resp = requests.get(SINGLE_RUN_URL, params=params, timeout=15)
        resp.raise_for_status()
        data = resp.json()
    except requests.RequestException as exc:
        print(f"[warn] {model_id} {run_iso}Z failed: {exc}")
        return None

    hourly = data.get("hourly") or {}
    times_raw = hourly.get("time") or []
    if not times_raw:
        return None

    def get_arr(name: str) -> list:
        return hourly.get(f"{name}_{model_id}") or hourly.get(name) or [None] * len(times_raw)

    units = data.get("hourly_units") or {}
    snow_unit = str(units.get(f"snowfall_{model_id}") or units.get("snowfall") or "cm").lower()
    snow_to_in = 1.0 if ("inch" in snow_unit or snow_unit == "in") else (1.0 / 2.54)

    temps = get_arr("temperature_2m")
    dews = get_arr("dewpoint_2m")
    precips = get_arr("precipitation")
    rains = get_arr("rain")
    showers = get_arr("showers")
    snows = get_arr("snowfall")

    # Skip runs that have no actual data populated
    valid_count = sum(1 for p in precips if p is not None)
    if valid_count < 12:
        return None

    times = [datetime.fromisoformat(t).replace(tzinfo=LOCAL_TZ) for t in times_raw]
    phases = []
    qpf = []
    for i in range(len(times)):
        q = precips[i] if precips[i] is not None else 0.0
        sn_in = (snows[i] * snow_to_in) if snows[i] is not None else None
        phase = classify_hourly_phase(q, rains[i], showers[i], sn_in, temps[i], dews[i])
        qpf.append(float(q))
        phases.append(phase)

    return {
        "times": times,
        "qpf": np.array(qpf, dtype=float),
        "phases": phases,
        "total": float(np.nansum(qpf)),
    }


def render_bufr_comparison(output_path: str = "bufr_precip_comparison.png") -> None:
    cycles = get_recent_synoptic_cycles(4)
    rows = []
    global_max_rate = 0.05  # shared Y-axis floor (inches/hr)
    all_times = []

    print(f"Fetching {len(MODELS)} models x {len(cycles)} cycles for {LOCATION_LABEL}...")
    for label, model_id, fdays in MODELS:
        for run_dt in cycles:
            cycle_label = f"{label} {run_dt.strftime('%m/%d %HZ')}"
            payload = fetch_model_cycle(model_id, run_dt, forecast_days=fdays)
            rows.append((cycle_label, payload))
            if payload is not None:
                global_max_rate = max(global_max_rate, float(np.nanmax(payload["qpf"])))
                all_times.extend(payload["times"])

    if not all_times:
        raise RuntimeError("No model cycle data could be retrieved from Open-Meteo.")

    x_min, x_max = min(all_times), max(all_times)
    y_max = round(math.ceil(global_max_rate * 20.0) / 20.0 + 0.02, 2)
    bar_width_days = (0.88 / 24.0)

    fig, axes = plt.subplots(
        nrows=len(rows),
        ncols=1,
        figsize=(14, max(6, len(rows) * 1.15)),
        sharex=True,
        sharey=True,
        constrained_layout=True,
    )
    if len(rows) == 1:
        axes = [axes]

    fig.patch.set_facecolor("#ffffff")
    fig.suptitle(
        f"Model Forecast Precip Comparison (inches liquid equivalent) — {LOCATION_LABEL}",
        fontsize=13,
        fontweight="bold",
        color="#0f172a",
    )

    for ax, (cycle_label, payload) in zip(axes, rows):
        ax.set_facecolor("#f8fafc")
        ax.set_ylim(0, y_max)
        ax.set_xlim(x_min, x_max)
        ax.grid(axis="y", linestyle="--", linewidth=0.5, color="#cbd5e1", alpha=0.8)
        ax.grid(axis="x", linestyle=":", linewidth=0.5, color="#e2e8f0")

        if payload is None:
            ax.axvspan(x_min, x_max, color=PHASE_COLORS["nodata"], alpha=0.35)
            ax.text(
                0.5,
                0.5,
                "NO DATA",
                transform=ax.transAxes,
                ha="center",
                va="center",
                fontsize=9,
                fontweight="bold",
                color="#64748b",
            )
            ax.set_ylabel(cycle_label, rotation=0, ha="right", va="center", fontsize=8.5, fontweight="bold", color="#64748b")
            continue

        times_num = mdates.date2num(payload["times"])
        qpf = payload["qpf"]
        colors = [PHASE_COLORS[p] if p else "#94a3b8" for p in payload["phases"]]

        ax.bar(
            times_num,
            qpf,
            width=bar_width_days,
            color=colors,
            edgecolor="none",
            align="edge",
            zorder=3,
        )

        # Total liquid equivalent badge on the right
        ax.text(
            0.995,
            0.78,
            f"Total: {payload['total']:.2f}\"",
            transform=ax.transAxes,
            ha="right",
            va="top",
            fontsize=8,
            fontweight="bold",
            color="#0f172a",
            bbox=dict(boxstyle="round,pad=0.25", facecolor="#ffffff", edgecolor="#cbd5e1", alpha=0.9),
        )
        ax.set_ylabel(cycle_label, rotation=0, ha="right", va="center", fontsize=8.5, fontweight="bold", color="#0f172a")
        ax.tick_params(axis="y", labelsize=7.5, colors="#475569")

    # Format shared X-axis
    axes[-1].xaxis.set_major_locator(mdates.HourLocator(byhour=[0, 12], tz=LOCAL_TZ))
    axes[-1].xaxis.set_major_formatter(mdates.DateFormatter("%a %m/%d\n%I%p", tz=LOCAL_TZ))
    axes[-1].tick_params(axis="x", labelsize=8, colors="#334155")

    # Legend matching the HTML section
    legend_handles = [
        mpatches.Patch(color=PHASE_COLORS["snow"], label="Snow"),
        mpatches.Patch(color=PHASE_COLORS["rain"], label="Rain"),
        mpatches.Patch(color=PHASE_COLORS["mix"], label="Mix / Freezing rain / Sleet"),
        mpatches.Patch(color=PHASE_COLORS["nodata"], label="NO DATA"),
    ]
    fig.legend(
        handles=legend_handles,
        loc="lower center",
        ncol=4,
        frameon=False,
        fontsize=9,
        bbox_to_anchor=(0.5, -0.025),
    )

    fig.savefig(output_path, dpi=150, bbox_inches="tight")
    plt.close(fig)
    print(f"Saved chart to {output_path} (shared Y-axis max: {y_max:.2f} in/hr)")


if __name__ == "__main__":
    render_bufr_comparison()
