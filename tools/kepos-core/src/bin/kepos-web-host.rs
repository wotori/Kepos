//! Opt-in loopback owner. Bind before opening the profile or starting any worker.
#![forbid(unsafe_code)]
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod native_web;
use std::process::ExitCode;

fn main() -> ExitCode {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    match native_web::run() {
        Ok(()) => return ExitCode::SUCCESS,
        Err(message) => eprintln!("{message}"),
    }
    ExitCode::FAILURE
}
