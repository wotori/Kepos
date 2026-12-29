//! Fixed-purpose local owner adapter. A single request on stdin, no paths
//! on the command line and no logging of the private inventory.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn main() -> std::io::Result<()> {
    use kepos_core::project::{self, Binding};
    use std::io::{self, Read};
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Request {
        question: String,
        prior: Option<Binding>,
        context: Option<project::Context>,
    }
    let mut bytes = Vec::new();
    io::stdin().take(65537).read_to_end(&mut bytes)?;
    if bytes.len() > 65536 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let input: Request = serde_json::from_slice(&bytes)?;
    let home = std::env::home_dir().ok_or(io::ErrorKind::NotFound)?;
    serde_json::to_writer(
        io::stdout(),
        &match input.context {
            Some(context) => project::route(&home, &input.question, input.prior.as_ref(), context),
            None => project::inspect(&home, &input.question, input.prior.as_ref()),
        },
    )?;
    Ok(())
}
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn main() {
    std::process::exit(1)
}
