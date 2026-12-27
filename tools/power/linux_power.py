"""Read the laptop battery, CPU package and thermal zones without changing permissions."""

from pathlib import Path


def read(path):
    try:
        return path.read_text().strip()
    except OSError:
        return ""


def number(path):
    try:
        return int(read(path))
    except ValueError:
        return None


class Linux:
    def __init__(self, root=Path("/sys/class")):
        self.batteries = [
            p
            for p in (root / "power_supply").glob("*")
            if read(p / "type") == "Battery"
            and read(p / "scope") != "Device"
            and read(p / "present") != "0"
        ]
        self.temps = [
            zone / "temp"
            for zone in (root / "thermal").glob("thermal_zone*")
            if read(zone / "type") in {"x86_pkg_temp", "cpu-thermal"}
        ]
        for chip in (root / "hwmon").glob("hwmon*"):
            if read(chip / "name") == "coretemp":
                self.temps.extend(
                    label.with_name(label.name.replace("_label", "_input"))
                    for label in chip.glob("temp*_label")
                    if read(label).startswith("Package id")
                )
        # Only count one package on a single-socket laptop. Never sum nested domains.
        packages = [
            p
            for p in (root / "powercap").glob("intel-rapl:*")
            if read(p / "name").startswith("package-")
        ]
        self.package = packages[0] if len(packages) == 1 else None
        self.previous = None
        self.total = 0
        self.maximum = (
            number(self.package / "max_energy_range_uj") if self.package else None
        )

    def joules(self):
        if not self.package:
            return None
        now = number(self.package / "energy_uj")
        if now is None or now < 0:
            self.package = None
            return None
        if self.previous is not None:
            delta = now - self.previous
            if delta < 0 and self.maximum:
                delta += self.maximum
            if delta < 0:
                self.package = None
                return None
            self.total += delta
        self.previous = now
        return self.total / 1e6

    def __call__(self):
        temps = [number(t) for t in self.temps]
        temp = max(
            (value / 1000 for value in temps if value and 10000 < value < 125000),
            default=None,
        )
        if len(self.batteries) == 1:
            battery = self.batteries[0]
            if read(battery / "status") == "Discharging":
                voltage = number(battery / "voltage_now") or 0
                power = (
                    number(battery / "power_now")
                    or abs(number(battery / "current_now") or 0) * voltage / 1e6
                )
                capacity = (
                    number(battery / "energy_full")
                    or (number(battery / "charge_full") or 0) * voltage / 1e6
                )
                return "battery", power / 1e6, temp, capacity / 1e6
        return "battery", None, temp, None
