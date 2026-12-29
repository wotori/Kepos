//! Synthetic, expired assertion and only the public key for a fictitious team.
use super::super::*;
use super::{Assertion, keys};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use serde_json::json;
const N: &str = "jxP1G9PwKkmvs_Yg2WkEmWdgVyS7M6bvUJjZUK-ZC99_FzbO1rAVY2V1hewNr7bSi1w1P2GYCDHTp-tX-Y0mDQBhfN1perUe1IkYesiC-jptWkgPThterOaL5Vpe9lAvhSK295PamX2CtvNNHMmI-YwwGWocLv_zE35Xumc596OttnXFrswZ-rcdkATJC_FC21UlNBFvTYITk0z5HrLX3usMgnq3CRIRSsfzN0nTSoSOG5meYP-m1vMZf8kJzJsCR9FTPbdWXCZ8rdeaazK9xufWQuy3PbNfygVM0Vhwhs9Oefo-VtKLzoufmWqycOkVstmK904kHhBETpxCN_DFPQ";
const ASSERTION: &str = "eyJraWQiOiJkZXYiLCJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIiwiZW1haWwiOiJvd25lckBleGFtcGxlLmludmFsaWQiLCJ0eXBlIjoiYXBwIiwiaXNzIjoiaHR0cHM6Ly90ZWFtLmNsb3VkZmxhcmVhY2Nlc3MuY29tIiwiYXVkIjpbImFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWEiXSwiaWF0IjoxMjM0MDAsIm5iZiI6MTIzNDAyLCJleHAiOjEyMzQ2MH0.b8Tuc4-7T7hxKdttYNqpCmt9kb9ePAUQOJhvDjoLEOZbgkDUTZmc9QhfFPhHZB3-NdTfOXRgEt9zojp9tC2SzVDDQwtggpyyzS-RXPXEXKc5VvkEbmh2bWHVX_Pj_tX1dP5Vr0KEQrKogmR-nurE8bg8vI26gAhOjCPjo92zQvT-GNJ4Xk2brPvv_pALxgkDS3wWKVvTpNW1hd2lbDDZt0fTqMVjulWfVJU3JZm6oC74CqlE4xQIqmPM5NpzBVubESoouUI3mhSfe6MKTUS0pHs6nzfZTmeKTvX5slBKDYZLxHHvNM2Gpr336tqW_z8E2wGY1qPjeMldIn7bLr5wJg";
fn config() -> Config {
    Config {
        email: "owner@example.invalid".into(),
        host: "home.example.invalid".into(),
        team: "team".into(),
        aud: "a".repeat(64),
        tunnel: "12345678-1234-1234-1234-1234567890ab".into(),
    }
}

#[test]
fn signed_owner_expiry_and_team() {
    let keys = keys(
        &serde_json::to_vec(
            &json!({"keys":[{"kid":"dev","kty":"RSA","n":N,"e":"AQAB","alg":"RS256","use":"sig"}]}),
        )
        .unwrap(),
    )
    .unwrap();
    let mut a = Assertion::parse(ASSERTION).unwrap();
    assert!(a.verify(&keys, &config(), 123402).is_some());
    for at in [123300, 123401, 123460] {
        assert!(a.verify(&keys, &config(), at).is_none())
    }
    let mut wrong = config();
    wrong.email = "other@example.invalid".into();
    assert!(a.verify(&keys, &wrong, 123402).is_none());
    wrong = config();
    wrong.team = "different".into();
    assert!(a.verify(&keys, &wrong, 123402).is_none());
    wrong = config();
    wrong.aud = "b".repeat(64);
    assert!(a.verify(&keys, &wrong, 123402).is_none());
    a.signature[0] ^= 1;
    assert!(a.verify(&keys, &config(), 123402).is_none());
    for header in [
        json!({"kid":"dev","alg":"none"}),
        json!({"kid":"dev","alg":"RS256","crit":null}),
    ] {
        let token = format!("{}.abc.def", B64.encode(header.to_string()));
        assert!(Assertion::parse(&token).is_none())
    }
}

#[test]
fn ingress_is_private_and_never_contains_credentials() {
    let dir = temp().unwrap();
    let config = config();
    let save = |name: &Path, mode, body: serde_json::Value| {
        File::options()
            .create_new(true)
            .write(true)
            .mode(mode)
            .open(name)
            .unwrap()
            .write_all(body.to_string().as_bytes())
            .unwrap();
    };
    save(&dir.path().join("kepos.json"), 0o600, json!(&config));
    let credentials = config.path(dir.path());
    save(
        &credentials,
        0o600,
        json!({"TunnelID":config.tunnel,"TunnelSecret":"fixture-only","AccountTag":"demo"}),
    );
    let config = Config::load(dir.path()).unwrap();
    let doc = config.ingress(dir.path(), "127.0.0.1:321");
    assert_eq!(
        doc["ingress"][0]["originRequest"]["access"]["required"],
        true
    );
    assert_eq!(doc["ingress"][1]["service"], "http_status:404");
    assert!(!doc.to_string().contains("fixture-only"));
    std::fs::set_permissions(credentials, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert!(Config::load(dir.path()).is_err());
}
