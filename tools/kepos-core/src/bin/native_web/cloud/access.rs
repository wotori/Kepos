//! Authenticate every named-tunnel request, including the initial HTML.
//! Key lookup is pinned to the configured team. A JWT can only name a kid.
use super::{Config, Result};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ring::signature::{RSA_PKCS1_2048_8192_SHA256, RsaPublicKeyComponents};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

type Keys = HashMap<String, RsaPublicKeyComponents<Vec<u8>>>;
const ERROR: &str = "Недоступны ключи Cloudflare Access. Проверьте team и подключение.";

#[derive(Default)]
struct Cache {
    keys: Keys,
    expires: Option<Instant>,
    retry: Option<Instant>,
}

pub(super) struct Identity {
    client: reqwest::Client,
    pub config: Config,
    cache: Mutex<Cache>,
}

fn keys(raw: &[u8]) -> Option<Keys> {
    let doc: Value = serde_json::from_slice(raw).ok()?;
    let mut keys = Keys::new();
    for row in doc["keys"].as_array()? {
        if row["kty"] != "RSA"
            || row.get("alg").is_some_and(|s| s != "RS256")
            || row.get("use").is_some_and(|s| s != "sig")
        {
            continue;
        }
        let kid = row["kid"].as_str().filter(|s| !s.is_empty())?;
        let n = B64.decode(row["n"].as_str()?).ok()?;
        let e = B64.decode(row["e"].as_str()?).ok()?;
        if !(256..=1024).contains(&n.len())
            || e.is_empty()
            || e.len() > 5
            || keys
                .insert(kid.into(), RsaPublicKeyComponents { n, e })
                .is_some()
        {
            return None;
        }
    }
    (!keys.is_empty()).then_some(keys)
}

#[derive(Deserialize)]
struct Header {
    alg: String,
    kid: String,
    #[serde(default, deserialize_with = "reject_extension")]
    crit: (),
}

fn reject_extension<'de, D: serde::Deserializer<'de>>(_: D) -> std::result::Result<(), D::Error> {
    Err(serde::de::Error::custom("Unsupported extension"))
}

#[derive(Deserialize)]
struct Claims {
    iss: String,
    aud: Vec<String>,
    sub: String,
    email: String,
    exp: u64,
    iat: u64,
    #[serde(default, deserialize_with = "not_before")]
    nbf: Option<u64>,
    #[serde(rename = "type")]
    kind: String,
}
fn not_before<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<u64>, D::Error> {
    u64::deserialize(d).map(Some)
}

impl Claims {
    fn valid(&self, config: &Config, now: u64) -> bool {
        self.iss == config.issuer()
            && self.kind == "app"
            && self.aud.contains(&config.aud)
            && !self.sub.is_empty()
            && self.email.eq_ignore_ascii_case(&config.email)
            && self.exp > now
            && self.iat <= now + 30
            && self.iat < self.exp
            && self.nbf.is_none_or(|t| t <= now)
    }
}

struct Assertion<'a> {
    kid: String,
    message: &'a str,
    body: &'a str,
    signature: Vec<u8>,
}
impl<'a> Assertion<'a> {
    fn parse(token: &'a str) -> Option<Self> {
        if token.len() > 12000 {
            return None;
        }
        let (message, sig) = token.rsplit_once('.')?;
        let (header, body) = message.split_once('.')?;
        let Header { alg, kid, crit: () } =
            serde_json::from_slice(&B64.decode(header).ok()?).ok()?;
        if alg != "RS256" || kid.is_empty() || body.contains('.') {
            return None;
        }
        Some(Self {
            kid,
            message,
            body,
            signature: B64.decode(sig).ok()?,
        })
    }
    fn verify(&self, keys: &Keys, config: &Config, now: u64) -> Option<()> {
        keys.get(&self.kid)?
            .verify(
                &RSA_PKCS1_2048_8192_SHA256,
                self.message.as_bytes(),
                &self.signature,
            )
            .ok()?;
        let claims: Claims = serde_json::from_slice(&B64.decode(self.body).ok()?).ok()?;
        claims.valid(config, now).then_some(())
    }
}

impl Identity {
    pub async fn prepare(client: reqwest::Client, config: Config) -> Result<Self> {
        let id = Self {
            client,
            config,
            cache: Mutex::default(),
        };
        id.refresh(&mut *id.cache.lock().await).await?;
        Ok(id)
    }
    async fn refresh(&self, cache: &mut Cache) -> Result<()> {
        cache.retry = Some(Instant::now() + Duration::from_secs(30));
        let url = format!("{}/cdn-cgi/access/certs", self.config.issuer());
        let mut res = self.client.get(url).send().await.map_err(|_| ERROR)?;
        if !res.status().is_success() {
            return Err(ERROR);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|_| ERROR)? {
            if bytes.len() + chunk.len() > 256 * 1024 {
                return Err(ERROR);
            }
            bytes.extend_from_slice(&chunk);
        }
        cache.keys = keys(&bytes).ok_or(ERROR)?;
        cache.expires = Some(Instant::now() + Duration::from_secs(300));
        Ok(())
    }

    pub async fn accepts(&self, token: &str) -> bool {
        let Some(assertion) = Assertion::parse(token) else {
            return false;
        };
        let mut cache = self.cache.lock().await;
        let time = Instant::now();
        if (cache.expires.is_none_or(|t| t <= time) || !cache.keys.contains_key(&assertion.kid))
            && cache.retry.is_none_or(|t| t <= time)
            && self.refresh(&mut cache).await.is_err()
        {
            return false;
        }
        let Ok(now) = SystemTime::now().duration_since(UNIX_EPOCH) else {
            return false;
        };
        cache.expires.is_some_and(|t| t > Instant::now())
            && assertion
                .verify(&cache.keys, &self.config, now.as_secs())
                .is_some()
    }
}
