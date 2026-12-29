//! One optional, supervised sensor process per active interval. The helper
//! only sees stdin EOF and its own fixed path. Never send it model data.
//! Absence, invalid samples and timeouts degrade to a monotonic timer.
use crate::chat::Power;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Point {
    seconds: f64,
    samples: u64,
    source: Option<String>,
    watts: Option<f64>,
    wh: Option<f64>,
    cpu_pct: Option<f64>,
    temp_c: Option<f64>,
    battery_pct: Option<f64>,
}
impl Point {
    fn clean(self) -> Option<Value> {
        if self.samples == 0 || self.samples > 7200 || !(0.0..7200.).contains(&self.seconds) {
            return None;
        }
        let mut v = json!({"seconds":self.seconds,"samples":self.samples});
        if let Some(cpu) = self.cpu_pct.filter(|n| (0.0..=100.).contains(n)) {
            v["cpuPct"] = json!(cpu)
        }
        if let Some(t) = self.temp_c.filter(|n| *n > 10. && *n < 125.) {
            v["tempC"] = json!(t)
        }
        if let (Some(source @ ("system" | "battery" | "package")), Some(w), Some(wh)) =
            (self.source.as_deref(), self.watts, self.wh)
            && w > 0.
            && w < 500.
            && wh > 0.
            && self.seconds > 0.
            && self.samples >= 2
            && (wh * 3600. - w * self.seconds).abs() < 0.001
        {
            v["source"] = json!(source);
            v["watts"] = json!(w);
            v["wh"] = json!(wh);
            if source != "package"
                && let Some(p) = self.battery_pct.filter(|p| *p > 0. && *p <= 100.)
            {
                v["batteryPct"] = json!(p)
            }
        }
        Some(v)
    }
}

struct Sampler {
    child: Child,
    rx: Receiver<Value>,
}
impl Drop for Sampler {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn adapter() -> Option<PathBuf> {
    // Resolve only in the installation, never from cwd, request or PATH.
    let exe = std::env::current_exe().ok()?;
    let bin = exe.parent()?;
    let bundled = bin.join("libexec/power/sensors.py");
    if bundled.is_file() {
        return Some(bundled);
    }
    if bin.ends_with("libexec") {
        let path = bin.join("power/sensors.py");
        return path.is_file().then_some(path);
    }
    let core = bin.parent()?.parent()?;
    if core.file_name()? != "kepos-core" || bin.parent()?.file_name()? != "target" {
        return None;
    }
    let path = core.parent()?.join("power/sensors.py");
    path.is_file().then_some(path)
}

impl Sampler {
    fn launch(mut command: Command) -> Option<Self> {
        let child = command
            .current_dir("/")
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let (tx, rx) = mpsc::sync_channel(4);
        let mut sampler = Self { child, rx };
        let stdout = sampler.child.stdout.take()?;
        thread::Builder::new()
            .name("kepos-meter".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut line = String::new();
                for _ in 0..7202 {
                    line.clear();
                    if reader.by_ref().take(2048).read_line(&mut line).is_err()
                        || !line.ends_with('\n')
                    {
                        break;
                    }
                    let Ok(v) = serde_json::from_str::<Value>(&line) else {
                        break;
                    };
                    if v.get("live").is_some() {
                        if let Err(mpsc::TrySendError::Disconnected(_)) = tx.try_send(v) {
                            break;
                        }
                    } else if tx.send(v).is_err() {
                        break;
                    }
                }
            })
            .ok()?;
        (sampler.rx.recv_timeout(Duration::from_secs(1)).ok()? == json!({"ready":true}))
            .then_some(sampler)
    }
    fn finish(mut self) -> Option<Value> {
        drop(self.child.stdin.take());
        let end = Instant::now() + Duration::from_millis(600);
        while let Ok(mut v) = self
            .rx
            .recv_timeout(end.saturating_duration_since(Instant::now()))
        {
            if let Some(data) = v.get_mut("final") {
                return serde_json::from_value::<Point>(data.take()).ok()?.clean();
            }
        }
        None
    }
}

pub(super) struct Meter {
    sampler: Option<Sampler>,
    start: Instant,
}
impl Meter {
    pub(super) fn start() -> Self {
        let sampler = if cfg!(test)
            || std::env::var_os("KEPOS_SENSORS").as_deref() == Some(std::ffi::OsStr::new("0"))
        {
            None
        } else {
            adapter().and_then(|path| {
                let mut cmd = Command::new("/usr/bin/python3");
                cmd.args(["-I", "-B", "-u"]).arg(path);
                Sampler::launch(cmd)
            })
        };
        Self {
            sampler,
            start: Instant::now(),
        }
    }
    pub(super) fn report(
        &self,
        mode: Power,
        emit: &mut dyn FnMut(Value) -> bool,
        event: Value,
    ) -> bool {
        if let Some(s) = &self.sampler
            && let Some(mut sample) = s.rx.try_iter().last()
            && let Ok(point) = serde_json::from_value::<Point>(sample["live"].take())
            && let Some(mut live) = point.clean()
        {
            live["mode"] = json!(mode);
            if !emit(json!({"meter":live})) {
                return false;
            }
        }
        emit(event)
    }
    pub(super) fn finish(self) -> Value {
        let seconds = self.start.elapsed().as_secs_f64();
        self.sampler
            .and_then(Sampler::finish)
            .unwrap_or_else(|| json!({"seconds":seconds,"samples":0}))
    }
}
/// Combine measured intervals, never the gap while the owner was reading or
/// approving changes. A missing interval or a different sensor makes totals
/// incomparable. Keep only the metrics whose coverage remains valid.
pub(super) fn accumulate(first: &mut Value, next: &Value) {
    let a = first["seconds"].as_f64().unwrap_or_default();
    let b = next["seconds"].as_f64().unwrap_or_default();
    let n = first["samples"]
        .as_u64()
        .unwrap_or_default()
        .saturating_add(next["samples"].as_u64().unwrap_or_default());
    let both = |k: &str| first[k].as_f64().zip(next[k].as_f64());
    let mut result = json!({"seconds":a+b,"samples":n});
    if let Some((x, y)) = both("cpuPct")
        && a + b > 0.
    {
        result["cpuPct"] = json!((x * a + y * b) / (a + b))
    }
    if let Some((x, y)) = both("tempC") {
        result["tempC"] = json!(x.max(y))
    }
    if first["source"] == next["source"]
        && first["source"].is_string()
        && a > 0.
        && b > 0.
        && let Some((x, y)) = both("wh")
    {
        result["source"] = next["source"].clone();
        result["wh"] = json!(x + y);
        result["watts"] = json!(3600. * (x + y) / (a + b));
        if let Some((x, y)) = both("batteryPct") {
            result["batteryPct"] = json!(x + y)
        }
    }
    if let Some(map) = first.as_object_mut() {
        for name in ["source", "watts", "wh", "cpuPct", "tempC", "batteryPct"] {
            map.remove(name);
        }
        if let Value::Object(data) = result {
            map.extend(data)
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn readings_combine_only_with_continuous_coverage() {
        let mut a = json!({"mode":"eco","samples":4,"seconds":3.0,"source":"system","wh":0.015,"cpuPct":30.0,"tempC":60.0,"batteryPct":0.02});
        let b = json!({"samples":2,"seconds":1.0,"source":"system","wh":0.005,"cpuPct":10.0,"tempC":50.0,"batteryPct":0.01});
        accumulate(&mut a, &b);
        assert_eq!(
            a,
            json!({"mode":"eco","seconds":4.0,"samples":6,"source":"system","wh":0.02,"watts":18.0,"cpuPct":25.0,"tempC":60.0,"batteryPct":0.03})
        );
        accumulate(
            &mut a,
            &json!({"samples":2,"seconds":2.0,"source":"package","wh":0.003}),
        );
        assert_eq!(a, json!({"mode":"eco","seconds":6.0,"samples":8}));
        accumulate(&mut a, &b);
        assert!(a.get("wh").is_none());
    }
    #[test]
    fn invalid_or_missing_values_never_turn_into_power() {
        let v = json!({"samples":3,"seconds":1,"watts":42.,"source":"package","wh":1.0,"cpuPct":140,"tempC":-3.0});
        assert_eq!(
            serde_json::from_value::<Point>(v).unwrap().clean(),
            Some(json!({"samples":3,"seconds":1.0}))
        );
        let meter = Meter::start();
        assert_eq!(meter.finish()["samples"], 0);
    }
    #[test]
    fn bounded_helper_reports_only_known_fields_and_survives_failure() {
        let helper = |code: &str| {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", code]);
            Sampler::launch(command)
        };
        let success=helper(r#"echo '{"ready":true}'; read -r line; echo '{"final":{"seconds":0.5,"samples":2,"tempC":42}}'"#).unwrap();
        assert_eq!(success.finish().unwrap()["tempC"], 42.0);
        assert!(helper("exit 1").is_none());
        let bad=helper(r#"echo '{"ready":true}'; read -r line; echo '{"final":{"seconds":1,"samples":2,"command":"bad"}}'"#).unwrap();
        assert!(bad.finish().is_none());
    }
}
