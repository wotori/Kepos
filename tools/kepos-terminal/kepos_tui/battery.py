"""Client-side battery samples. These include everything running on this laptop."""
from pathlib import Path
import re
import subprocess
import sys

from .i18n import tr


def read(path):
    try:
        return path.read_text().strip()
    except OSError:
        return ""


def number(path):
    data = read(path)
    return int(data) if data.isdecimal() else None


def sample(root=Path("/sys/class/power_supply")):
    if sys.platform == "darwin" and not root.exists():
        try:
            raw = subprocess.check_output(["/usr/bin/pmset", "-g", "batt"], timeout=2).decode()
        except (OSError, subprocess.SubprocessError):
            return {}
        percent = re.search(r"(\d+)%", raw)
        return {"percent": int(percent.group(1)), "battery": "Battery Power" in raw} if percent else {}
    batteries = [p for p in root.glob("BAT*") if read(p / "status")]
    if len(batteries) != 1:
        return {}
    path = batteries[0]
    state = read(path / "status")
    data = {"percent": number(path / "capacity"), "battery": state == "Discharging", "state": state}
    if data["battery"]:
        power = number(path / "power_now")
        if power is None:
            current, voltage = number(path / "current_now"), number(path / "voltage_now")
            if current is not None and voltage:
                power = current * voltage / 1e6
        if power:
            data["watts"] = power / 1e6
        data["energy"] = number(path / "energy_now")
    return data


class Battery:
    def __init__(self):
        self.start = None
        self.last = {}
        self.due = 0

    def update(self, now, data):
        self.last = data
        self.due = now + 30
        if not data.get("battery"):
            self.start = None
        elif self.start is None:
            self.start = now, data

    def summary(self):
        parts = []
        if self.last.get("percent") is not None:
            parts.append(f"{self.last['percent']}%")
        if "watts" in self.last:
            parts.append(f"{self.last['watts']:.1f} W")
        if self.last and not self.last.get("battery") and self.last.get("state") != "Unknown":
            parts.append(tr("сеть"))
        return "  ".join(parts)

    def report(self):
        lines = [tr("Весь ноутбук с терминалом · замер раз в 30 с"),
                 self.summary() or tr("Нет показаний батареи")]
        if self.start:
            start, first = self.start
            elapsed = self.due - 30 - start
            lines.append(tr("От батареи · {} мин {} с", int(elapsed // 60), int(elapsed % 60)))
            if first.get("percent") is not None and self.last.get("percent") is not None:
                lines.append(tr("Заряд · {}% → {}%", first['percent'], self.last['percent']))
            if first.get("energy") and self.last.get("energy") is not None:
                delta = (first["energy"] - self.last["energy"]) / 1e6
                if delta > 0 and elapsed > 0:
                    lines.append(tr("Расход · {:.2f} Вт·ч   Среднее · {:.1f} Вт", delta, delta * 3600 / elapsed))
                else:
                    lines.append(tr("Жду изменения показаний энергии"))
        lines.append(tr("При подключении питания замер начинается заново"))
        return lines
