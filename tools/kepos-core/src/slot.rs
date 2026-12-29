//! Advisory coordination for cooperating hosts using the same conversation
//! directory. The host supplies a fresh read-only directory descriptor on fd 3.
//! Neither a path nor an identifier for the directory appears on the wire.

use std::io;

#[cfg(any(target_os = "linux", target_os = "macos"))]
use rustix::fs::{FlockOperation, flock};
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::fs::File;

pub(super) struct ModelSlot {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    directory: File,
    owner: Option<u32>,
}

impl ModelSlot {
    pub fn inherited() -> io::Result<Self> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        return Self::new(File::open("/dev/fd/3")?);

        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        Err(io::ErrorKind::Unsupported.into())
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub fn new(directory: File) -> io::Result<Self> {
        if !directory.metadata()?.is_dir() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(Self {
            directory,
            owner: None,
        })
    }

    pub fn acquire(&mut self, channel: u32) -> io::Result<bool> {
        // flock may succeed again on the same open file description.
        if self.owner.is_some() {
            return Ok(false);
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        match flock(&self.directory, FlockOperation::NonBlockingLockExclusive) {
            Ok(()) => {
                self.owner = Some(channel);
                Ok(true)
            }
            Err(rustix::io::Errno::WOULDBLOCK) => Ok(false),
            Err(error) => Err(error.into()),
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        {
            let _ = channel;
            Err(io::ErrorKind::Unsupported.into())
        }
    }

    // A read-only probe never holds the lock across an IPC round trip.
    // Do not downgrade or unlock our own active exclusive lock.
    pub fn available(&self) -> io::Result<bool> {
        if self.owner.is_some() {
            return Ok(false);
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        match flock(&self.directory, FlockOperation::NonBlockingLockShared) {
            Ok(()) => {
                flock(&self.directory, FlockOperation::Unlock)?;
                Ok(true)
            }
            Err(rustix::io::Errno::WOULDBLOCK) => Ok(false),
            Err(error) => Err(error.into()),
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        Err(io::ErrorKind::Unsupported.into())
    }

    pub fn release(&mut self, channel: u32) -> io::Result<()> {
        if self.owner == Some(channel) {
            self.shutdown()?;
        }
        Ok(())
    }

    pub fn shutdown(&mut self) -> io::Result<()> {
        if self.owner.is_some() {
            // Closing the duplicate alone may leave the inherited fd locked.
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            flock(&self.directory, FlockOperation::Unlock)?;
            self.owner = None;
        }
        Ok(())
    }
}
