"""Read-only, unprivileged notebook sensors. Power in watts, temperature in °C."""

import ctypes as c
import json
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path


class Apple:
    """AppleSMC user client. Only read fixed keys with float payloads."""

    def __init__(self):
        io = self.io = c.CDLL("/System/Library/Frameworks/IOKit.framework/IOKit")
        io.IOServiceMatching.restype = c.c_void_p
        io.IOServiceGetMatchingService.argtypes = [c.c_uint, c.c_void_p]
        service = io.IOServiceGetMatchingService(0, io.IOServiceMatching(b"AppleSMC"))
        if not service:
            raise OSError("SMC unavailable")
        self.connection = c.c_uint()
        task = c.c_uint.in_dll(c.CDLL(None), "mach_task_self_")
        try:
            if io.IOServiceOpen(service, task, 0, c.byref(self.connection)):
                raise OSError("SMC unavailable")
        finally:
            io.IOObjectRelease(service)
        self.keys = {}
        try:
            self.capacity = mac_capacity()
        except (
            ValueError,
            OSError,
            TypeError,
            KeyError,
            IndexError,
            subprocess.SubprocessError,
        ):
            self.capacity = None

    def close(self):
        self.io.IOServiceClose(self.connection)

    def read(self, key):
        # SMCKeyData: key at 0, keyInfo at 28, result at 40, command at 42, data at 48.
        request = bytearray(80)
        request[:4] = key[::-1]
        result = c.create_string_buffer(80)

        def call(command):
            request[42] = command
            length = c.c_size_t(80)
            rc = self.io.IOConnectCallStructMethod(
                self.connection,
                2,
                bytes(request),
                c.c_size_t(80),
                result,
                c.byref(length),
            )
            return not rc and length.value == 80 and result.raw[40] == 0

        if key not in self.keys:
            self.keys[key] = (
                call(9)
                and result.raw[32:36] == b" tlf"
                and struct.unpack_from("<I", result.raw, 28)[0] == 4
            )
        if not self.keys[key]:
            return None
        request[28] = 4
        if call(5):
            return struct.unpack_from("<f", result.raw, 48)[0]
        return None

    def __call__(self):
        watts = self.read(b"PSTR")
        temps = (
            self.read(key)
            for key in (b"Tp01", b"Tp05", b"Tp09", b"Tp0D", b"Te05", b"Te09")
        )
        return (
            "system",
            watts,
            max((t for t in temps if t and 15 < t < 120), default=None),
            self.capacity,
        )


def mac_capacity():
    import plistlib

    data = subprocess.check_output(
        ["/usr/sbin/ioreg", "-r", "-c", "AppleSmartBattery", "-a", "-d", "1"],
        timeout=1,
    )
    battery = plistlib.loads(data)[0]
    if battery.get("ExternalConnected") is False:
        return battery["AppleRawMaxCapacity"] * battery["Voltage"] / 1e6
    return None


def windows_reading(state):
    # SYSTEM_BATTERY_STATE. Rate is a signed value in mW despite ULONG in the ABI.
    plugged, present, charging, draining, full, _, rate = struct.unpack_from(
        "<4B4xIIi", state
    )
    if plugged or not present or charging or not draining or rate >= -1:
        return "battery", None, None, None
    return "battery", -rate / 1000, None, full / 1000


def windows():
    state = c.create_string_buffer(32)
    if c.windll.powrprof.CallNtPowerInformation(5, None, 0, state, len(state)) != 0:
        raise OSError("Battery unavailable")
    return windows_reading(state)


def cpu_ticks():
    try:
        if sys.platform.startswith("linux"):
            with Path("/proc/stat").open() as counters:
                ticks = [int(x) for x in counters.readline().split()[1:9]]
            return sum(ticks), ticks[3] + ticks[4]
        if sys.platform == "win32":
            idle, kernel, user = c.c_uint64(), c.c_uint64(), c.c_uint64()
            if c.windll.kernel32.GetSystemTimes(
                c.byref(idle), c.byref(kernel), c.byref(user)
            ):
                return kernel.value + user.value, idle.value
        if sys.platform == "darwin":
            lib = c.CDLL(None)
            values = (c.c_uint32 * 4)()
            size = c.c_uint(4)
            port = lib.mach_host_self()
            try:
                if not lib.host_statistics(port, 3, values, c.byref(size)):
                    return sum(values), values[2]
            finally:
                lib.mach_port_deallocate(c.c_uint.in_dll(lib, "mach_task_self_"), port)
    except (OSError, ValueError, AttributeError, IndexError):
        return None
    return None


def sensor():
    if sys.platform == "darwin":
        return Apple()
    if sys.platform == "win32":
        return windows
    if sys.platform.startswith("linux"):
        from linux_power import Linux

        return Linux()
    return None


class Samples:
    """Integrate instantaneous power. Never fill gaps with zero or nominal TDP."""

    def __init__(self):
        self.last = None
        self.joules = 0.0
        self.valid = True
        self.peak = None
        self.count = 0
        self.capacity = None

    def add(self, seconds, source, watts, temp, capacity):
        if temp is not None and 10 < temp < 125:
            self.peak = max(self.peak or temp, temp)
        if not (watts and 0 < watts < 500):
            self.valid = False
        if self.last:
            prior, kind, value = self.last
            if seconds - prior > 4 or source != kind:
                self.valid = False
            if self.valid:
                self.joules += (seconds - prior) * (value + watts) / 2
        else:
            self.capacity = capacity
        self.last = seconds, source, watts
        self.count += 1
        data = {"seconds": seconds, "samples": self.count}
        if self.peak:
            data["tempC"] = round(self.peak, 1)
        if self.valid and seconds > 0 and self.count >= 2:
            data.update(
                source=source, watts=self.joules / seconds, wh=self.joules / 3600
            )
            if self.capacity and 1 <= self.capacity <= 200 and capacity:
                data["batteryPct"] = data["wh"] * 100 / self.capacity
        return data


class Meter:
    """One sampler per active answer. Sampling failures must not abort inference."""

    def __init__(self, report=None, reader=sensor):
        self.report = report
        self.samples = Samples()
        self.stopped = threading.Event()
        self.probe = None
        try:
            self.probe = reader()
        except (OSError, AttributeError):
            pass

    def sample(self):
        try:
            reading = self.probe() if self.probe else ("unknown", None, None, None)
        except (OSError, ValueError, AttributeError, IndexError, KeyError, TypeError):
            reading = ("unknown", None, None, None)
        seconds = time.monotonic() - self.start if self.samples.count else 0
        data = self.samples.add(seconds, *reading)
        ticks = cpu_ticks()
        if ticks and self.baseline:
            total, idle = ticks[0] - self.baseline[0], ticks[1] - self.baseline[1]
            if total > 0 and 0 <= idle <= total:
                data["cpuPct"] = round((total - idle) * 100 / total, 1)
        if hasattr(self.probe, "joules"):
            joules = self.probe.joules()
            if "wh" not in data and joules and seconds and 0 < joules / seconds < 500:
                data.update(source="package", wh=joules / 3600, watts=joules / seconds)
        return data

    def poll(self):
        while not self.stopped.wait(1):
            point = self.sample()
            if self.report:
                try:
                    self.report(point)
                except OSError:
                    break

    def __enter__(self):
        self.baseline = cpu_ticks()
        self.start = time.monotonic()
        self.sample()
        self.worker = threading.Thread(target=self.poll, daemon=True)
        self.worker.start()
        return self

    def __exit__(self, *_):
        self.stopped.set()
        self.worker.join()
        self.result = self.sample()
        if self.probe and hasattr(self.probe, "close"):
            self.probe.close()


def pipe():
    def send(kind, values):
        print(json.dumps({kind: values}, allow_nan=False), flush=True)

    with Meter(lambda point: send("live", point)) as meter:
        send("ready", True)
        sys.stdin.buffer.read(1)
    send("final", meter.result)


if __name__ == "__main__":
    # Kepos runs Python with -I, which excludes this helper's directory.
    if sys.platform.startswith("linux") and sys.flags.isolated:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
    if "--check" in sys.argv:
        with Meter() as meter:
            time.sleep(2)
        print(json.dumps(meter.result, indent=2))
    else:
        pipe()
