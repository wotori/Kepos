//! Only physical private IPv4 LAN addresses. Never bind a wildcard, VPN,
//! Docker bridge or public address. Guests must share the selected subnet.
use std::{net::Ipv4Addr, process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command, time::timeout};

#[derive(Clone, Copy)]
pub(super) struct Network {
    pub ip: Ipv4Addr,
    pub mask: u32,
}
impl Network {
    fn new(ip: Ipv4Addr, mask: u32) -> Option<Self> {
        let bits = mask.leading_ones();
        if !ip.is_private() || !(8..=30).contains(&bits) || mask.count_ones() != bits {
            return None;
        }
        Some(Self { ip, mask })
    }
    pub fn allows(&self, peer: Ipv4Addr) -> bool {
        #[cfg(all(test, feature = "browser-fixtures"))]
        if self.ip == Ipv4Addr::LOCALHOST {
            return peer == self.ip;
        }
        peer.is_private() && (u32::from(peer) & self.mask) == (u32::from(self.ip) & self.mask)
    }
}

fn choose(text: &str, mac: bool) -> Option<Network> {
    let mut lan = false;
    for line in text.lines() {
        let mut words = line.split_ascii_whitespace();
        if mac {
            if !line.starts_with(char::is_whitespace) {
                let name = words.next()?.trim_end_matches(':');
                lan = name
                    .strip_prefix("en")
                    .is_some_and(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()));
            } else if lan && words.next() == Some("inet") {
                let Some(ip) = words.next().and_then(|s| s.parse().ok()) else {
                    continue;
                };
                if words.next() != Some("netmask") {
                    continue;
                }
                if let Some(mask) = words
                    .next()
                    .and_then(|v| u32::from_str_radix(v.trim_start_matches("0x"), 16).ok())
                    && let Some(net) = Network::new(ip, mask)
                {
                    return Some(net);
                }
            }
        } else {
            let Some(name) = words.nth(1) else { continue };
            if !["eth", "en", "wl"]
                .iter()
                .any(|prefix| name.starts_with(prefix))
                || !name.bytes().all(|c| c.is_ascii_alphanumeric())
                || words.next() != Some("inet")
            {
                continue;
            }
            let Some((ip, bits)) = words.next().and_then(|s| s.split_once('/')) else {
                continue;
            };
            if let (Ok(ip), Ok(bits @ 8..=30)) = (ip.parse(), bits.parse::<u32>())
                && let Some(net) = Network::new(ip, u32::MAX << (32 - bits))
            {
                return Some(net);
            }
        }
    }
    None
}

pub(super) async fn local() -> Option<Network> {
    #[cfg(all(test, feature = "browser-fixtures"))]
    if std::env::var_os("KEPOS_BROWSER_TEST").is_some() {
        return Some(Network {
            ip: Ipv4Addr::LOCALHOST,
            mask: u32::MAX,
        });
    }
    let mac = cfg!(target_os = "macos");
    let mut command = if mac {
        let mut cmd = Command::new("/sbin/ifconfig");
        cmd.arg("-a");
        cmd
    } else {
        let mut cmd = Command::new(if std::path::Path::new("/usr/sbin/ip").is_file() {
            "/usr/sbin/ip"
        } else {
            "/usr/bin/ip"
        });
        cmd.args(["-o", "-4", "addr", "show", "up"]);
        cmd
    };
    let out = timeout(
        Duration::from_secs(3),
        command.env_clear().kill_on_drop(true).output(),
    )
    .await
    .ok()?
    .ok()?;
    if !out.status.success() {
        return None;
    }
    choose(std::str::from_utf8(&out.stdout).ok()?, mac)
}

// Core Image reads from stdin so the invitation cannot appear in process listings.
pub(super) async fn qr(url: &str) -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    const SCRIPT: &str = r#"
ObjC.import('CoreImage')
ObjC.import('AppKit')
const code=$.CIFilter.filterWithName('CIQRCodeGenerator')
code.setValueForKey($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile,'inputMessage')
const image=$.NSBitmapImageRep.alloc.initWithCIImage(code.outputImage)
const png=image.representationUsingTypeProperties($.NSBitmapImageFileTypePNG,$.NSDictionary.dictionary)
ObjC.unwrap(png.base64EncodedStringWithOptions(0))"#;
    let mut cmd = Command::new("/usr/bin/osascript")
        .args(["-l", "JavaScript", "-e", SCRIPT])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    cmd.stdin.take()?.write_all(url.as_bytes()).await.ok()?;
    let out = timeout(Duration::from_millis(3500), cmd.wait_with_output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() || out.stdout.len() > 65536 {
        return None;
    }
    Some(String::from_utf8(out.stdout).ok()?.trim().into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_physical_lan() {
        let network=choose("utun0: flags\n  inet 10.1.0.1 netmask 0xffffff00\nen0: flags\n  inet 192.168.3.4 netmask 0xffffff00",true).unwrap();
        assert!(network.allows([192, 168, 3, 200].into()));
        assert!(!network.allows([192, 168, 4, 1].into()));
        assert!(choose("1: tailscale0 inet 10.0.0.2/24\n2: docker0 inet 172.17.0.1/16\n3: eth0 inet 8.8.8.8/8",false).is_none());
        assert!(choose("2: wlp4s0 inet 10.0.0.3/24", false).is_some());
        assert!(choose("en0: flags\n  inet 192.168.3.4 netmask 0xff00ff00", true).is_none());
    }
}
