//! Personal origins require both a verified proxy identity and a per-launch
//! code. No access tokens or account identities are persisted in the profile.
use super::{Body, Bytes, Value, answer, io, json, problem};
use super::{cloud, tailscale};
use hyper::{HeaderMap, Response};
use std::{
    io::Read,
    sync::Mutex,
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;

pub(super) enum Access {
    #[cfg(all(test, feature = "browser-fixtures"))]
    Test(Pairing, bool),
    Tail(tailscale::Access),
    Cloud(Box<cloud::Gate>),
}
impl Access {
    pub async fn accepts(&self, h: &HeaderMap, listener: &str) -> bool {
        match self {
            #[cfg(all(test, feature = "browser-fixtures"))]
            Self::Test(_, cloud) => {
                unique(h, "host") == Some(listener)
                    && if *cloud {
                        unique(h, "cookie") == Some("CF_Authorization=fixture")
                    } else {
                        unique(h, "tailscale-user-login") == Some("owner@example.invalid")
                    }
            }
            Self::Tail(t) => t.accepts(h, listener),
            Self::Cloud(c) => c.accepts(h).await,
        }
    }
    pub fn pairing(&self) -> &Pairing {
        match self {
            #[cfg(all(test, feature = "browser-fixtures"))]
            Self::Test(pair, _) => pair,
            Self::Tail(t) => &t.pairing,
            Self::Cloud(c) => &c.pairing,
        }
    }
}

pub(super) fn unique<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

pub(super) struct Pairing {
    code: String,
    attempts: Mutex<(u8, Instant)>,
}
impl Pairing {
    #[cfg(all(test, feature = "browser-fixtures"))]
    pub fn test_code(&self) -> &str {
        &self.code
    }
    pub fn new() -> io::Result<Self> {
        let mut random = std::fs::File::open("/dev/urandom")?;
        let mut code = String::new();
        while code.len() < 12 {
            let mut bytes = [0; 16];
            random.read_exact(&mut bytes)?;
            for byte in bytes {
                if byte < 250 && code.len() < 12 {
                    code.push(char::from(b'0' + byte % 10));
                }
            }
        }
        Ok(Self {
            code,
            attempts: Mutex::new((0, Instant::now())),
        })
    }

    pub fn show(&self, origin: &str) {
        println!(
            "Kepos · {origin}/\nКод входа до остановки сервера  {} {} {}",
            &self.code[..4],
            &self.code[4..8],
            &self.code[8..]
        );
        println!(
            "Код открывает историю и управление моделями. Никому его не передавайте. Для остановки нажмите Ctrl+C."
        );
    }

    pub fn check(&self, data: &Value, token: &str) -> Response<Body> {
        let Ok(mut state) = self.attempts.lock() else {
            return problem(503);
        };
        let now = Instant::now();
        if now < state.1 {
            return problem(429);
        }
        let code = data["code"].as_str().unwrap_or_default();
        let (status, result) = if bool::from(code.as_bytes().ct_eq(self.code.as_bytes())) {
            state.0 = 0;
            (200, json!({"token":token, "native":true}))
        } else {
            state.0 += 1;
            if state.0 >= 5 {
                *state = (0, now + Duration::from_secs(60));
            }
            (403, json!({"error":"invalid_code"}))
        };
        answer(
            status,
            "application/json",
            Body::one(Bytes::from(result.to_string())),
        )
    }
}

// Deny new local capabilities by default, even with a valid pairing.
pub fn permits(route: &str) -> bool {
    matches!(
        route,
        "/pair"
            | "/session"
            | "/catalog"
            | "/sessions"
            | "/art/dialogues"
            | "/art/favorites"
            | "/art/stream"
            | "/memory"
            | "/read"
            | "/search"
            | "/graph"
            | "/projects"
            | "/tree/import"
            | "/tree/export"
            | "/delete"
            | "/archive"
            | "/delete-turn"
            | "/directions"
            | "/branch"
            | "/note"
            | "/rename"
            | "/receipt"
            | "/continue"
            | "/send"
            | "/temporary"
            | "/settings"
            | "/release"
            | "/load"
            | "/start"
            | "/title"
            | "/ideas"
            | "/reflect"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pairs_only_during_valid_attempt_window() {
        let p = Pairing::new().unwrap();
        assert_eq!(p.code.len(), 12);
        let valid = json!({"code":p.code});
        assert_eq!(p.check(&valid, "token").status(), 200);
        for _ in 0..5 {
            assert_eq!(p.check(&json!({"code":"wrong"}), "token").status(), 403)
        }
        assert_eq!(p.check(&valid, "token").status(), 429);
        p.attempts.lock().unwrap().1 = Instant::now();
        assert_eq!(p.check(&valid, "token").status(), 200);
    }
}
