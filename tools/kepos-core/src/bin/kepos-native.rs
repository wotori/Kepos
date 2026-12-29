//! Stdio-only local host. The TUI owns its lifetime and terminates it on Esc.
#![forbid(unsafe_code)]
use std::process::ExitCode;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod native_relay;

fn main() -> ExitCode {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use kepos_core::store::native::transport;
        let mut args = std::env::args().skip(1);
        let result = match (args.next().as_deref(), args.next()) {
            (Some("stdio"), None) => transport::terminal(),
            (Some("bridge"), None) => transport::bridge(),
            (Some("relay"), None) => native_relay::run(),
            (Some("skills"), None) => kepos_core::store::native::skills()
                .map(|catalog| println!("{catalog}"))
                .inspect_err(|e| eprintln!("Kepos · {e}")),
            (
                Some(action @ ("memory" | "models" | "models-json" | "unload" | "unload-all")),
                None,
            ) => transport::admin::run(action).inspect_err(|e| eprintln!("Kepos · {e}")),
            _ => return ExitCode::FAILURE,
        };
        if result.is_ok() {
            return ExitCode::SUCCESS;
        }
    }
    ExitCode::FAILURE
}
