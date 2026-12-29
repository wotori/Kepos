//! Stdio-only local host. The TUI owns its lifetime and terminates it on Esc.
#![forbid(unsafe_code)]
use std::process::ExitCode;

fn main() -> ExitCode {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if std::env::args().skip(1).eq(["stdio"])
        && kepos_core::store::native::transport::terminal().is_ok()
    {
        return ExitCode::SUCCESS;
    }
    ExitCode::FAILURE
}
