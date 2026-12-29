//! Derive process observations from this user's system, never from HTTP.
//! Only a single matching loopback listener may be released.
use crate::local_http::{catalog, memory::Process};
#[cfg(target_os = "linux")]
use std::fs;
use std::path::Path;
use std::process::Command;

fn system(program: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(program)
        .args(args)
        .env_clear()
        .env("LC_ALL", "C")
        .output()
        .ok()?;
    if !out.status.success() || out.stdout.len() > 4 * 1024 * 1024 {
        return None;
    }
    String::from_utf8(out.stdout).ok()
}

pub(super) fn total() -> u64 {
    #[cfg(target_os = "macos")]
    return system("/usr/sbin/sysctl", &["-n", "hw.memsize"])
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or_default();
    #[cfg(target_os = "linux")]
    return fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|line| line.starts_with("MemTotal:"))
                .and_then(|line| line.split_whitespace().nth(1)?.parse::<u64>().ok())
        })
        .unwrap_or(0)
        .saturating_mul(1024);
}

#[cfg(target_os = "macos")]
fn listener() -> Option<u32> {
    let line = system(
        "/usr/sbin/lsof",
        &["-nP", "-iTCP:8080", "-sTCP:LISTEN", "-Fpn"],
    )?;
    let mut pids = line.lines().filter_map(|s| s.strip_prefix('p'));
    let pid = pids.next()?.parse().ok()?;
    (pids.next().is_none()
        && line
            .lines()
            .filter(|s| s.starts_with('n'))
            .eq(["n127.0.0.1:8080"]))
    .then_some(pid)
}

#[cfg(target_os = "linux")]
fn listener() -> Option<u32> {
    let table = fs::read_to_string("/proc/net/tcp").ok()?;
    let mut sockets = table.lines().filter_map(|line| {
        let parts: Vec<_> = line.split_whitespace().collect();
        (parts.get(1) == Some(&"0100007F:1F90") && parts.get(3) == Some(&"0A"))
            .then(|| parts.get(9).copied())
            .flatten()
    });
    let inode = format!("socket:[{}]", sockets.next()?);
    if sockets.next().is_some() {
        return None;
    }
    let mut found = None;
    for entry in fs::read_dir("/proc").ok()?.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        if !fs::read_to_string(entry.path().join("comm")).is_ok_and(|s| s.trim() == "llama-server")
        {
            continue;
        }
        let Ok(mut fds) = fs::read_dir(entry.path().join("fd")) else {
            continue;
        };
        if fds
            .any(|e| e.is_ok_and(|e| fs::read_link(e.path()).is_ok_and(|p| p == Path::new(&inode))))
            && found.replace(pid).is_some()
        {
            return None;
        }
    }
    found
}

fn observe() -> Option<Vec<(u32, Process)>> {
    let port = listener();
    let data = system("/bin/ps", &["-ax", "-o", "pid=,uid=,rss=,lstart=,comm="])?;
    let uid = rustix::process::getuid().as_raw();
    let mut list = vec![];
    for line in data.lines() {
        let mut words = line.split_whitespace();
        let Some(pid) = words.next().and_then(|p| p.parse::<u32>().ok()) else {
            continue;
        };
        if pid < 2 || words.next().and_then(|n| n.parse::<u32>().ok()) != Some(uid) {
            continue;
        }
        let rss = words
            .next()
            .and_then(|n| n.parse::<u64>().ok())
            .and_then(|n| n.checked_mul(1024));
        let stamp = words.by_ref().take(5).collect::<Vec<_>>().join(" ");
        let command = words.collect::<Vec<_>>().join(" ");
        if Path::new(&command).file_name().and_then(|s| s.to_str()) != Some("llama-server") {
            continue;
        }
        #[cfg(target_os = "linux")]
        let command = fs::read_link(format!("/proc/{pid}/exe"))
            .ok()?
            .to_str()?
            .to_owned();
        let identity = catalog::key(&format!("{pid}:{stamp}:{command}"));
        list.push((
            pid,
            Process {
                identity,
                listener: Some(pid) == port,
                rss,
                trusted: false,
                name: "llama-server".into(),
            },
        ));
    }
    Some(list)
}

pub(super) fn inspect() -> Option<Vec<Process>> {
    Some(observe()?.into_iter().map(|(_, p)| p).collect())
}
pub(super) fn owned(pid: u32) -> Option<Process> {
    let mut proc = observe()?
        .into_iter()
        .find(|(id, p)| *id == pid && p.listener)?
        .1;
    proc.trusted = true;
    Some(proc)
}
