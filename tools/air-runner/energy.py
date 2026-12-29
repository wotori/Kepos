"""Profile selection and the same per-answer meter as the Mac owner server."""

import json
import os
import sys
from pathlib import Path

POWER = Path(__file__).resolve().parents[1] / "power"
sys.path.insert(0, str(POWER))
from sensors import Meter

__all__ = ["PROFILES", "Meter", "describe", "settings"]

PROFILE_PATH = POWER.parent / "kepos-core" / "src" / "library" / "power.json"
PROFILES = json.loads(PROFILE_PATH.read_text(encoding="utf-8"))


def settings(mode, threads=None, tokens=None):
    if not isinstance(mode, str) or mode not in PROFILES:
        raise ValueError("Invalid power profile")
    profile = PROFILES[mode]
    cores = min(64, os.cpu_count() or 1)
    target = profile["threads"]
    if target == "all":
        target = cores
    count = min(cores, target or threads or 4, threads or cores)
    limit = min(
        tokens or 512, profile["tokens"] or (512 if mode == "plugged" else tokens or 32)
    )
    return count, limit


def describe(stats):
    power = "energy unavailable"
    if "wh" in stats:
        power = f"~{stats['wh'] * 1000:.2f} mWh ({stats['source']}) · {stats['watts']:.1f} W avg"
    if "batteryPct" in stats:
        power += f" · ~{stats['batteryPct']:.3f}% battery"
    if "cpuPct" in stats:
        power += f" · CPU {stats['cpuPct']:.1f}%"
    if "tempC" in stats:
        power += f" · {stats['tempC']:.1f} °C peak"
    return power
