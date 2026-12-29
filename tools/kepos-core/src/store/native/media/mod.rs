//! Transient media. Only preselected local executables receive bytes on stdin.
//! No caller-supplied path, command, argument list or temporary file.
mod attachment;
#[cfg(test)]
mod tests;
mod voice;
use super::{Error, Failure};
pub(super) use attachment::{Attachment, pdf};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    io::{Read, Write},
    os::unix::{fs::PermissionsExt, process::CommandExt},
    path::PathBuf,
    process::{Command, Stdio},
    time::{Duration, Instant},
};
pub(super) use voice::{available, recognize};

fn decode(data: &str, max: usize) -> Result<Vec<u8>, Failure> {
    if data.is_empty() || data.len() > max.div_ceil(3) * 4 {
        return Err(Error::Invalid.into());
    }
    let bytes = STANDARD.decode(data).map_err(|_| Error::Invalid)?;
    if bytes.len() > max {
        return Err(Error::Limit.into());
    }
    Ok(bytes)
}
fn utility(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .chain(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from))
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|bin| {
            bin.metadata()
                .is_ok_and(|s| s.is_file() && s.permissions().mode() & 0o111 != 0)
        })
}

fn pipe(
    command: &mut Command,
    bytes: &[u8],
    limit: usize,
    seconds: u64,
    connected: &impl Fn() -> bool,
) -> Result<Vec<u8>, Failure> {
    if !connected() {
        return Err(Failure::Disconnected);
    }
    let start = Instant::now();
    let mut child = command
        .current_dir("/")
        .process_group(0)
        .env_clear()
        .env("LC_ALL", "C")
        .env("PATH", "/usr/bin:/bin")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| Error::Unavailable)?;
    let mut input = child.stdin.take().ok_or(Error::Unavailable)?;
    let output = child.stdout.take().ok_or(Error::Unavailable)?;
    std::thread::scope(|scope| {
        let writer = scope.spawn(move || input.write_all(bytes));
        let reader = scope.spawn(move || {
            let mut out = Vec::new();
            output.take(limit as u64 + 1).read_to_end(&mut out)?;
            Ok::<_, std::io::Error>(out)
        });
        let status = loop {
            match child.try_wait() {
                Ok(Some(s)) => break s,
                Ok(None) if connected() && start.elapsed() < Duration::from_secs(seconds) => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                other => {
                    if let Some(pid) = rustix::process::Pid::from_raw(child.id() as i32) {
                        let _ =
                            rustix::process::kill_process_group(pid, rustix::process::Signal::KILL);
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(if other.is_err() {
                        Error::Unavailable.into()
                    } else {
                        Failure::Disconnected
                    });
                }
            }
        };
        let out = reader
            .join()
            .ok()
            .and_then(Result::ok)
            .ok_or(Error::Unavailable)?;
        if out.len() > limit {
            return Err(Error::Limit.into());
        }
        if !status.success() || !writer.join().is_ok_and(|s| s.is_ok()) {
            return Err(Error::Invalid.into());
        }
        if !connected() {
            return Err(Failure::Disconnected);
        }
        Ok(out)
    })
}
#[cfg(test)]
mod pipe_tests {
    use super::*;
    #[test]
    fn bounded_pipes_reject_extra_output_and_kill_on_disconnect() {
        let buf = vec![42; 256 * 1024];
        let cat = || Command::new("/bin/cat");
        assert_eq!(pipe(&mut cat(), &buf, buf.len(), 3, &|| true).unwrap(), buf);
        assert!(pipe(&mut cat(), &buf, 8, 3, &|| true).is_err());
        let tick = std::cell::Cell::new(true);
        assert_eq!(
            pipe(Command::new("/bin/sleep").arg("3"), &[], 8, 6, &|| tick
                .replace(false)),
            Err(Failure::Disconnected)
        );
    }
}
