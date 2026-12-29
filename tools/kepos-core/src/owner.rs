//! Profile identity and exclusive local ownership on macOS and Linux.
use std::io::{self, ErrorKind};
use std::path::PathBuf;

/// Exclusive scheduler lease. Separate from the short model-slot lock on the
/// conversations directory. The kernel drops it on close, including crashes.
pub fn lock_profile(fd: impl std::os::fd::AsFd) -> io::Result<()> {
    use rustix::fs::{FileType, FlockOperation, flock, fstat};
    let st = fstat(&fd)?;
    if FileType::from_raw_mode(st.st_mode) != FileType::RegularFile
        || st.st_nlink != 1
        || st.st_uid != rustix::process::getuid().as_raw()
        || st.st_mode & 0o077 != 0
        || st.st_size != 0
    {
        return Err(ErrorKind::PermissionDenied.into());
    }
    Ok(flock(fd, FlockOperation::NonBlockingLockExclusive)?)
}

/// Keep existing histories in place on Linux installations predating XDG.
/// All local clients resolve the same profile before processing any input.
pub fn local_profile() -> io::Result<PathBuf> {
    let home = std::env::home_dir()
        .filter(|p| p.is_absolute())
        .ok_or(ErrorKind::NotFound)?;
    let legacy = home.join("Library/Application Support/QwenRunner");
    if cfg!(target_os = "linux") && !legacy.join("conversations").try_exists()? {
        return Ok(home.join(".local/share/kepos"));
    }
    Ok(legacy)
}

#[cfg(all(feature = "sqlite", feature = "local-http"))]
pub(crate) fn socket_stamp_at(profile: &std::path::Path, name: &str) -> io::Result<(u64, u64)> {
    use std::{
        fs,
        os::unix::fs::{FileTypeExt, MetadataExt},
    };
    let uid = rustix::process::getuid().as_raw();
    let folder = profile.join("launcher");
    for (path, mask) in [
        (profile.to_owned(), 0o022),
        (profile.join("conversations"), 0o022),
        (folder.clone(), 0o077),
    ] {
        let info = fs::symlink_metadata(path)?;
        if !info.is_dir() || info.uid() != uid || info.mode() & mask != 0 {
            return Err(ErrorKind::PermissionDenied.into());
        }
    }
    let socket = fs::symlink_metadata(folder.join(name))?;
    if !socket.file_type().is_socket() || socket.uid() != uid {
        return Err(ErrorKind::PermissionDenied.into());
    }
    Ok((socket.dev(), socket.ino()))
}
