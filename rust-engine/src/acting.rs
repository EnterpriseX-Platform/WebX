//! Who a write is for (docs/c4-identity-plan.md, decision D18; track R3). Studio writes to this engine on a workspace's own write
//! token (C4 step 10: webx-control keeps it) for a person signed in through webx-control, or for a background job's owner, and sends
//! webx-control's 60-second engine token in X-WebX-Acting. With WEBX_CONTROL_URL and WEBX_CONTROL_ENGINE_TOKEN set, the engine
//! believes a write only with that token, for the write token's own tenant, and holds it to the person it names, as Strapi (step 8)
//! and WordPress (step 9) do:
//!
//!            create  update/delete  publish  media
//!   admin    yes     all            yes      upload, change all
//!   editor   yes     all            yes      upload, change all
//!   author   yes     own            no       upload, change own
//!   viewer   no      none           no       none
//!   a super admin acting in a workspace: everything there. A role the catalogue does not know: nothing.
//!
//! "Own" is what was made for them (the `owners` table records the person's webx-control id when an entry or file is made). Reads
//! are the tenant's for every role but none (an author reads the tenant's entries: the difference from Strapi is written in the
//! plan). A custom role, read from webx-control (`GET /engine/tenants/<key>/custom-roles`, kept 15 seconds), only takes away;
//! one webx-control does not have allows nothing. Without the two variables the write token alone decides.
//!
//! The token is checked as webx-control checks its own (`identity::verify_token`): EdDSA, the key `kid` names in the published key
//! set (kept five minutes, read again for an unknown key id at most once a minute, kept a day while webx-control cannot be reached),
//! the signature in its one canonical spelling, `iss` "webx-control", `aud` "engine", the times with 30 seconds of leeway, and the
//! claims a verifier relies on.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::sync::Mutex;

const ISSUER: &str = "webx-control";
const AUDIENCE: &str = "engine";
const LEEWAY: i64 = 30;
const MAX_TOKEN: usize = 32 * 1024;

pub struct Config {
    base: String,
    engine_token: String,
}

#[cfg(test)]
impl Config {
    /// A link to a webx-control at `base`, for a test that reads nothing from it (only a custom role is read there).
    pub fn for_tests(base: &str) -> Config {
        Config { base: base.into(), engine_token: "test".into() }
    }
}

/// The engine's link to webx-control, or None when this check is off.
pub fn config_from_env() -> Option<Config> {
    let base = std::env::var("WEBX_CONTROL_URL").unwrap_or_default().trim().trim_end_matches('/').to_string();
    let engine_token = std::env::var("WEBX_CONTROL_ENGINE_TOKEN").unwrap_or_default().trim().to_string();
    (!base.is_empty() && !engine_token.is_empty()).then_some(Config { base, engine_token })
}

/// What a good token says.
#[derive(Debug, Clone, PartialEq)]
pub struct Claims {
    pub email: String,
    pub uid: String,
    pub tenant: String,
    pub role: Option<String>,
    pub custom_role: Option<String>,
    pub super_admin: bool,
}

/// base64url in its one canonical spelling (a signature with other unused bits must not pass).
fn part(s: &str) -> Option<Vec<u8>> {
    if !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return None;
    }
    let b = B64.decode(s).ok()?;
    (B64.encode(&b) == s).then_some(b)
}
fn object(b: &[u8]) -> Option<Map<String, Value>> {
    match serde_json::from_slice::<Value>(b).ok()? {
        Value::Object(m) => Some(m),
        _ => None,
    }
}
fn text(m: &Map<String, Value>, k: &str) -> Option<String> {
    m.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}
/// Absent or null is None; an empty string or another type is a malformed token.
fn text_or_null(m: &Map<String, Value>, k: &str) -> Result<Option<String>, ()> {
    match m.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if !s.is_empty() => Ok(Some(s.clone())),
        _ => Err(()),
    }
}
pub fn valid_tenant(k: &str) -> bool {
    (2..=32).contains(&k.len()) && k.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Checks an acting token; `key_for` gives the public key a key id names.
pub fn verify(token: &str, now: i64, key_for: &mut dyn FnMut(&str) -> Option<VerifyingKey>) -> Result<Claims, &'static str> {
    if token.is_empty() || token.len() > MAX_TOKEN {
        return Err("not a token");
    }
    let pieces: Vec<&str> = token.split('.').collect();
    if pieces.len() != 3 {
        return Err("not a token");
    }
    let header = part(pieces[0]).and_then(|b| object(&b)).ok_or("unsupported algorithm")?;
    if header.get("alg").and_then(Value::as_str) != Some("EdDSA") {
        return Err("unsupported algorithm");
    }
    let kid = text(&header, "kid").ok_or("no key id")?;
    let key = key_for(&kid).ok_or("unknown signing key")?;
    let sig = part(pieces[2]).filter(|s| s.len() == 64).ok_or("bad signature")?;
    let sig = Signature::from_slice(&sig).map_err(|_| "bad signature")?;
    key.verify_strict(format!("{}.{}", pieces[0], pieces[1]).as_bytes(), &sig).map_err(|_| "bad signature")?;
    let c = part(pieces[1]).and_then(|b| object(&b)).ok_or("not a token")?;
    if c.get("iss").and_then(Value::as_str) != Some(ISSUER) {
        return Err("wrong issuer");
    }
    if c.get("aud").and_then(Value::as_str) != Some(AUDIENCE) {
        return Err("wrong audience");
    }
    let (Some(exp), Some(nbf)) = (c.get("exp").and_then(Value::as_i64), c.get("nbf").and_then(Value::as_i64)) else { return Err("not a token") };
    if exp + LEEWAY <= now {
        return Err("expired");
    }
    if nbf - LEEWAY > now {
        return Err("not yet valid");
    }
    let (Some(email), Some(uid), Some(_jti)) = (text(&c, "sub"), text(&c, "uid"), text(&c, "jti")) else { return Err("not a token") };
    let tenant = text(&c, "tid").filter(|t| valid_tenant(t)).ok_or("no workspace")?;
    let role = text_or_null(&c, "role").map_err(|_| "not a token")?;
    let custom_role = text_or_null(&c, "crole").map_err(|_| "not a token")?;
    let Some(super_admin) = c.get("sa").and_then(Value::as_bool) else { return Err("not a token") };
    let job = c.get("purpose").and_then(Value::as_str) == Some("job");
    if if job { text(&c, "job").is_none() } else { text(&c, "sid").is_none() } {
        return Err("neither a session nor a job");
    }
    Ok(Claims { email: email.to_lowercase(), uid, tenant, role, custom_role, super_admin })
}

/// What a base role allows for an action: all, own or none.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Access {
    All,
    Own,
    None,
}

/// `action`: read, create, update, delete, publish, upload.
pub fn access(c: &Claims, action: &str) -> Access {
    if c.super_admin {
        return Access::All;
    }
    match (action, c.role.as_deref().unwrap_or("")) {
        ("read", "admin" | "editor" | "author" | "viewer") => Access::All,
        ("create" | "upload", "admin" | "editor" | "author") => Access::All,
        ("update" | "delete", "admin" | "editor") => Access::All,
        ("update" | "delete", "author") => Access::Own,
        ("publish", "admin" | "editor") => Access::All,
        _ => Access::None,
    }
}

/// webx-control's key set and the workspaces' custom roles, as this process keeps them.
pub struct Acting {
    cfg: Config,
    keys: Mutex<(HashMap<String, VerifyingKey>, i64, i64)>,
    roles: Mutex<HashMap<String, (i64, Map<String, Value>)>>,
}

fn get_json(url: &str, bearer: Option<&str>) -> Option<Value> {
    let mut req = ureq::get(url).timeout(std::time::Duration::from_secs(5));
    if let Some(b) = bearer {
        req = req.set("Authorization", &format!("Bearer {b}"));
    }
    req.call().ok()?.into_json::<Value>().ok()
}

/// A published key set ({keys: [JWK]}) as public keys by kid: Ed25519 only, malformed entries skipped.
pub fn parse_jwks(body: &Value) -> HashMap<String, VerifyingKey> {
    let mut out = HashMap::new();
    for k in body.get("keys").and_then(Value::as_array).into_iter().flatten() {
        if k.get("kty").and_then(Value::as_str) != Some("OKP") || k.get("crv").and_then(Value::as_str) != Some("Ed25519") {
            continue;
        }
        if k.get("alg").is_some_and(|a| a.as_str() != Some("EdDSA")) {
            continue;
        }
        let (Some(kid), Some(x)) = (k.get("kid").and_then(Value::as_str).filter(|s| !s.is_empty()), k.get("x").and_then(Value::as_str)) else { continue };
        let Some(raw) = part(x).filter(|r| r.len() == 32) else { continue };
        let Ok(bytes) = <[u8; 32]>::try_from(raw.as_slice()) else { continue };
        if let Ok(vk) = VerifyingKey::from_bytes(&bytes) {
            out.insert(kid.to_string(), vk);
        }
    }
    out
}

impl Acting {
    pub fn new(cfg: Config) -> Acting {
        Acting { cfg, keys: Mutex::new((HashMap::new(), i64::MIN / 2, i64::MIN / 2)), roles: Mutex::new(HashMap::new()) }
    }

    /// The public key `kid` names (D16's rules for a verifier).
    fn key(&self, kid: &str, now: i64) -> Option<VerifyingKey> {
        let mut k = self.keys.lock().unwrap();
        let (stale, unknown) = (now - k.1 > 300, !k.0.contains_key(kid));
        if (stale || unknown) && now - k.2 >= 60 {
            k.2 = now;
            if let Some(body) = get_json(&format!("{}/.well-known/jwks.json", self.cfg.base), None) {
                let fresh = parse_jwks(&body);
                if !fresh.is_empty() {
                    k.0 = fresh;
                    k.1 = now;
                }
            }
        }
        if now - k.1 > 86_400 {
            return None; // nothing fresher than a day: nobody is believed
        }
        k.0.get(kid).copied()
    }

    /// Checks X-WebX-Acting for a write on `tenant`'s token: the person, or why not.
    pub fn check(&self, token: Option<&str>, tenant: &str, now: i64) -> Result<Claims, String> {
        let Some(t) = token.map(str::trim).filter(|t| !t.is_empty()) else {
            return Err("this engine writes only for someone, on webx-control's token (X-WebX-Acting)".into());
        };
        let c = verify(t, now, &mut |kid| self.key(kid, now)).map_err(|why| format!("the acting token is not good: {why}"))?;
        if c.tenant != tenant {
            return Err("the acting token is for another workspace than this write token's".into());
        }
        Ok(c)
    }

    /// What `c`'s custom role allows on a content type (by uid): create, update, delete, publish. A role webx-control does not have
    /// allows nothing. Err when webx-control cannot be asked: the caller refuses.
    pub fn custom_role(&self, c: &Claims, uid: &str, now: i64) -> Result<Option<Map<String, Value>>, String> {
        let Some(role_key) = &c.custom_role else { return Ok(None) };
        let mut cache = self.roles.lock().unwrap();
        let fresh = cache.get(&c.tenant).filter(|(at, _)| now - at < 15).map(|(_, m)| m.clone());
        let roles = match fresh {
            Some(m) => m,
            None => {
                let body = get_json(&format!("{}/engine/tenants/{}/custom-roles", self.cfg.base, c.tenant), Some(&self.cfg.engine_token))
                    .ok_or("webx-control cannot be asked what this custom role allows")?;
                let mut m = Map::new();
                for row in body.get("data").and_then(Value::as_array).into_iter().flatten() {
                    if row.get("tenantKey").and_then(Value::as_str) != Some(c.tenant.as_str()) {
                        continue;
                    }
                    if let Some(k) = row.get("roleKey").and_then(Value::as_str) {
                        m.insert(k.to_string(), row.get("permissions").cloned().unwrap_or(Value::Null));
                    }
                }
                if cache.len() > 5000 {
                    cache.clear();
                }
                cache.insert(c.tenant.clone(), (now, m.clone()));
                m
            }
        };
        let perm = roles.get(role_key).and_then(|p| p.get(uid)).and_then(Value::as_object).cloned().unwrap_or_default();
        Ok(Some(perm))
    }
}

/// Whether a custom role's permissions (`perm`, from `Acting::custom_role`) allow `action`.
pub fn custom_allows(perm: &Map<String, Value>, action: &str) -> bool {
    perm.get(action).and_then(Value::as_bool).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;

    const NOW: i64 = 1_800_000_000;

    fn key() -> SigningKey {
        SigningKey::from_bytes(&[9u8; 32])
    }
    fn mint(claims: Value, k: &SigningKey, kid: &str) -> String {
        let h = B64.encode(serde_json::to_vec(&json!({"alg": "EdDSA", "typ": "JWT", "kid": kid})).unwrap());
        let c = B64.encode(serde_json::to_vec(&claims).unwrap());
        let s = B64.encode(k.sign(format!("{h}.{c}").as_bytes()).to_bytes());
        format!("{h}.{c}.{s}")
    }
    fn claims(over: Value) -> Value {
        let mut c = json!({"iss": "webx-control", "aud": "engine", "sub": "Ann@ACME.local", "uid": "7", "sid": "S1", "tid": "acme", "role": "editor",
            "crole": null, "sa": false, "iat": NOW, "nbf": NOW, "exp": NOW + 60, "jti": "j1"});
        for (k, v) in over.as_object().unwrap() {
            c[k] = v.clone();
        }
        c
    }
    fn check(t: &str) -> Result<Claims, &'static str> {
        let vk = key().verifying_key();
        verify(t, NOW, &mut |kid| (kid == "k1").then_some(vk))
    }

    #[test]
    fn a_good_token_reads_as_webx_control_wrote_it() {
        let c = check(&mint(claims(json!({})), &key(), "k1")).unwrap();
        assert_eq!(c, Claims { email: "ann@acme.local".into(), uid: "7".into(), tenant: "acme".into(), role: Some("editor".into()), custom_role: None, super_admin: false });
        assert!(check(&mint(claims(json!({"purpose": "job", "job": "J1", "sid": null})), &key(), "k1")).is_ok(), "a job's");
    }

    #[test]
    fn what_is_refused() {
        let other = SigningKey::from_bytes(&[3u8; 32]);
        let bad: Vec<(&str, String, &str)> = vec![
            ("another key under the key id", mint(claims(json!({})), &other, "k1"), "bad signature"),
            ("an unknown key", mint(claims(json!({})), &key(), "nope"), "unknown signing key"),
            ("expired", mint(claims(json!({"exp": NOW - 31, "nbf": NOW - 90})), &key(), "k1"), "expired"),
            ("not yet valid", mint(claims(json!({"nbf": NOW + 31, "exp": NOW + 90})), &key(), "k1"), "not yet valid"),
            ("Studio's audience", mint(claims(json!({"aud": "webx-studio"})), &key(), "k1"), "wrong audience"),
            ("another issuer", mint(claims(json!({"iss": "x"})), &key(), "k1"), "wrong issuer"),
            ("no session and no job", mint(claims(json!({"sid": null})), &key(), "k1"), "neither a session nor a job"),
            ("a workspace that is not a key", mint(claims(json!({"tid": "Not A Key"})), &key(), "k1"), "no workspace"),
            ("a role that is not text", mint(claims(json!({"role": 5})), &key(), "k1"), "not a token"),
            ("no super-admin flag", mint(claims(json!({"sa": null})), &key(), "k1"), "not a token"),
            ("garbage", "a.b.c".into(), "unsupported algorithm"),
        ];
        for (what, t, why) in bad {
            assert_eq!(check(&t).unwrap_err(), why, "{what}");
        }
        // the same signature with other unused bits: refused (canonical spelling only)
        let t = mint(claims(json!({})), &key(), "k1");
        let (head, sig) = t.rsplit_once('.').unwrap();
        let mut raw = B64.decode(sig).unwrap();
        raw.push(0);
        assert!(check(&format!("{head}.{}", B64.encode(&raw))).is_err());
    }

    #[test]
    fn the_role_table() {
        let c = |role: Option<&str>, sa: bool| Claims { email: "a@b".into(), uid: "1".into(), tenant: "acme".into(), role: role.map(str::to_string), custom_role: None, super_admin: sa };
        let row = |r: Option<&str>, sa: bool| ["read", "create", "update", "delete", "publish", "upload"].map(|a| access(&c(r, sa), a));
        use Access::{All, Own};
        let no = Access::None;
        assert_eq!(row(Some("admin"), false), [All, All, All, All, All, All]);
        assert_eq!(row(Some("editor"), false), [All, All, All, All, All, All]);
        assert_eq!(row(Some("author"), false), [All, All, Own, Own, no, All]);
        assert_eq!(row(Some("viewer"), false), [All, no, no, no, no, no]);
        assert_eq!(row(Some("other"), false), [no; 6]);
        assert_eq!(row(None, true), [All; 6]);
    }

    #[test]
    fn a_key_set_keeps_ed25519_keys_only() {
        let x = B64.encode(key().verifying_key().to_bytes());
        let set = parse_jwks(&json!({"keys": [
            {"kty": "OKP", "crv": "Ed25519", "kid": "k1", "x": x, "alg": "EdDSA"},
            {"kty": "RSA", "kid": "r", "n": "x"},
            {"kty": "OKP", "crv": "Ed25519", "kid": "short", "x": "AAAA"},
            {"kty": "OKP", "crv": "Ed25519", "kid": "alg", "x": x, "alg": "RS256"},
        ]}));
        assert_eq!(set.keys().collect::<Vec<_>>(), vec!["k1"]);
    }
}
