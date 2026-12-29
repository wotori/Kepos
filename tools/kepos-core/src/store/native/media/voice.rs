//! 16 kHz, mono signed 16-bit PCM, 0.5–90 seconds. Dictation returns text
//! to the caller. It cannot append a turn or start an agent by itself.
use super::{Error, Failure, decode, pipe, utility};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{path::PathBuf, process::Command, sync::Mutex};

fn whisper() -> Option<(PathBuf, PathBuf)> {
    let cli = utility("whisper-cli")?;
    let model = std::env::var_os("KEPOS_WHISPER_MODEL")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .unwrap_or(std::env::home_dir()?.join(".cache/whisper/ggml-base.bin"));
    if !model.is_file() {
        return None;
    }
    Some((cli, model.canonicalize().ok()?))
}
pub(in crate::store::native) fn available() -> bool {
    whisper().is_some()
}

fn wav(encoded: &str) -> Result<Vec<u8>, Failure> {
    let bytes = decode(encoded, 90 * 32000)?;
    if bytes.len() < 16000 || bytes.len() % 2 != 0 {
        return Err(Error::Invalid.into());
    }
    let mut wav = Vec::with_capacity(bytes.len() + 44);
    wav.extend(b"RIFF");
    wav.extend((bytes.len() as u32 + 36).to_le_bytes());
    wav.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    wav.extend(16000u32.to_le_bytes());
    wav.extend(32000u32.to_le_bytes());
    wav.extend(b"\x02\0\x10\0data");
    wav.extend((bytes.len() as u32).to_le_bytes());
    wav.extend(bytes);
    Ok(wav)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Clip {
    pcm: String,
}

pub(in crate::store::native) fn recognize(
    data: Value,
    connected: &impl Fn() -> bool,
) -> Result<Value, Failure> {
    static BUSY: Mutex<()> = Mutex::new(());
    let Clip { pcm } = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
    let _slot = BUSY.try_lock().map_err(|_| Failure::Full)?;
    let audio = wav(&pcm)?;
    let (cli, model) = whisper().ok_or(Error::Unavailable)?;
    let text = pipe(
        Command::new(cli)
            .arg("-m")
            .arg(model)
            .args(["-np", "-nt", "-l", "auto", "-otxt", "-of", "-", "-f", "-"]),
        &audio,
        128 * 1024,
        180,
        connected,
    )?;
    let text = std::str::from_utf8(&text)
        .map_err(|_| Error::Invalid)?
        .trim();
    if text.is_empty() || text.contains('\0') || text.encode_utf16().count() > 8000 {
        return Err(Failure::NoSpeech);
    }
    Ok(json!({"text":text}))
}
#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};
    #[test]
    fn exact_header_and_canonical_audio_only() {
        let samples = vec![42u8; 16000];
        let encoded = STANDARD.encode(&samples);
        let clip = wav(&encoded).unwrap();
        assert_eq!(&clip[..4], b"RIFF");
        assert_eq!(&clip[4..8], &16036u32.to_le_bytes());
        assert_eq!(&clip[24..28], &16000u32.to_le_bytes());
        assert_eq!(&clip[40..44], &16000u32.to_le_bytes());
        assert_eq!(&clip[44..], samples);
        assert!(wav(encoded.trim_end_matches('=')).is_err());
        for len in [15998, 16001, 2880002] {
            assert!(wav(&STANDARD.encode(vec![0; len])).is_err())
        }
    }
}
