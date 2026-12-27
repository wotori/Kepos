import struct
import tempfile
import unittest
from pathlib import Path

from linux_power import Linux
from sensors import Meter, Samples, windows_reading


class EnergyTests(unittest.TestCase):
    def test_integrates_irregular_readings_in_wh(self):
        points = Samples()
        points.add(0, "system", 3, 40, 50)
        points.add(2, "system", 9, 60, 50)
        stats = points.add(3, "system", 15, 44, 50)
        self.assertAlmostEqual(stats["wh"], 24 / 3600)
        self.assertEqual(stats["watts"], 8)
        self.assertEqual(stats["tempC"], 60)
        self.assertAlmostEqual(stats["batteryPct"], 24 / 3600 * 2)

    def test_gaps_and_missing_power_never_display_zero(self):
        for time, watts in [(1, None), (1, 0), (1, 700), (9, 20)]:
            seq = Samples()
            seq.add(0, "battery", 10, None, None)
            self.assertNotIn("wh", seq.add(time, "battery", watts, None, None))
            self.assertNotIn("wh", seq.add(time + 1, "battery", 10, None, None))

    def test_windows_rate_and_charging(self):
        def read(rate, ac=0):
            return windows_reading(
                struct.pack("<4B4xIIi", ac, 1, 0, 1, 53000, 24000, rate)
            )

        self.assertEqual(read(-14500), ("battery", 14.5, None, 53))
        for value in (read(-1), read(10), read(-100, 1)):
            self.assertIsNone(value[1])

    def test_linux_battery_voltage_current_and_temperature(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            battery = path / "power_supply/BAT0"
            chip = path / "hwmon/hwmon0"
            for folder in (battery, chip):
                folder.mkdir(parents=True)
            for name, value in {
                "type": "Battery",
                "status": "Discharging",
                "voltage_now": "12000000",
                "current_now": "1000000",
                "charge_full": "4000000",
            }.items():
                (battery / name).write_text(value)
            (chip / "name").write_text("coretemp")
            (chip / "temp1_label").write_text("Package id 0")
            (chip / "temp1_input").write_text("58000")
            probe = Linux(path)
            self.assertEqual(probe(), ("battery", 12, 58, 48))
            (battery / "power_now").write_text("11000000")
            self.assertEqual(probe()[1], 11)
            (battery / "status").write_text("Charging")
            self.assertIsNone(probe()[1])

    def test_linux_rapl_wrap_and_missing_permissions(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            folder = root / "powercap/intel-rapl:0"
            folder.mkdir(parents=True)
            (folder / "name").write_text("package-0")
            (folder / "max_energy_range_uj").write_text("100000000")
            energy = folder / "energy_uj"
            energy.write_text("98000000")
            sensor = Linux(root)
            self.assertEqual(sensor.joules(), 0)
            energy.write_text("5000000")
            self.assertEqual(sensor.joules(), 7)
            energy.unlink()
            self.assertIsNone(sensor.joules())

    def test_absent_sensor_and_abort(self):
        with self.assertRaises(RuntimeError), Meter(reader=lambda: None) as meter:
            raise RuntimeError("cancelled")
        self.assertNotIn("wh", meter.result)
        self.assertFalse(meter.worker.is_alive())
