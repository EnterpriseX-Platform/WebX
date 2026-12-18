//! Each workspace's own engine credential (docs/c4-identity-plan.md, C4 step 10, decision D18). Studio used to call every engine on
//! one shared service account (the scheduler's Strapi super admin and WordPress administrator): whoever held it held every workspace.
//! Now each workspace has a service account of its own on its engine, kept here sealed (secrets.rs, under
//! `engine-credential:<key>:<kind>`), and Studio asks for the workspace's credential when it calls the engine for someone there. The
//! engines believe a webx-control acting token from a workspace's service account only for that workspace, and without one the account
//! is an editor of its workspace like any other: a credential that leaks gives its own workspace, never another's.
//!
//! The account a credential names is the workspace's by its name, which the engines read the workspace from:
//!   strapi     an admin `svc-<key>@<domain>` (an Editor; no roster lists it, its name places it)
//!   wordpress  a user `svc-<key>` with an application password (an editor; no roster lists it either)
//!   rust       the engine's own per-tenant write token (`webx-read-engine token --tenant <key>`); the principal is its label
//!
//!   GET    /admin/engines/<key>/credential          what is kept for the workspace (never a secret)    the admin token
//!   PUT    /admin/engines/<key>/credential          {kind, principal, secret}: set or rotate            the admin token
//!   DELETE /admin/engines/<key>/credential/<kind>   Studio goes back to the shared account (rollback)   the admin token
//!   GET    /internal/engines/<key>/credential/<kind>  {kind, principal, secret, rotatedAt}               the broker credential
//!
//! Every read, set, rotation and removal is a row in the audit table (never with the secret). Reads are limited per workspace and
//! engine (main.rs). Rotating is putting the new secret: Studio keeps a credential a few minutes and asks again when the engine
//! turns it down, so the old secret is withdrawn at the engine after that (tools/engine-credentials.mjs does both).
use crate::db::{Connection, OptionalExtension};
use crate::identity;
use crate::params;
use crate::secrets::SecretKey;
use crate::sessions::{self, Refusal};
use serde_json::{json, Value};

pub const DDL: &str = "
CREATE TABLE IF NOT EXISTS engine_credentials(
  tenant_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  principal TEXT NOT NULL,
  secret TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  rotated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_key, kind)
);
";

/// The engines a workspace can have a credential for.
pub const KINDS: [&str; 3] = ["strapi", "wordpress", "rust"];
const MAX_SECRET: usize = 4096;

fn e<E: std::fmt::Display>(x: E) -> String {
    x.to_string()
}

fn context(tenant: &str, kind: &str) -> String {
    format!("engine-credential:{tenant}:{kind}")
}

/// Whether `principal` is the workspace's own service account on `kind`, by the name the engines read the workspace from.
pub fn principal_ok(kind: &str, tenant: &str, principal: &str) -> bool {
    match kind {
        "strapi" => principal.strip_prefix(&format!("svc-{tenant}@")).is_some_and(|domain| {
            !domain.is_empty() && domain.len() <= 200 && domain.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        }),
        "wordpress" => principal == format!("svc-{tenant}"),
        "rust" => !principal.is_empty() && principal.chars().count() <= 200 && !principal.chars().any(char::is_control),
        _ => false,
    }
}

/// What is kept for a workspace, as an operator sees it: never the secret.
pub fn list(conn: &Connection, tenant: &str) -> Result<Vec<Value>, String> {
    conn.query_map(
        "SELECT kind, principal, created_at, rotated_at FROM engine_credentials WHERE tenant_key=?1 ORDER BY kind",
        params![tenant],
        |r| {
            let (kind, principal, created, rotated): (String, String, i64, i64) = (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?);
            Ok(json!({"tenantKey": tenant, "kind": kind, "principal": principal, "createdAt": sessions::stamp(created), "rotatedAt": sessions::stamp(rotated)}))
        },
    )
    .map_err(e)
}

/// Sets the workspace's credential for an engine from `{kind, principal, secret}`, or rotates it (the same kind again). Returns whether
/// it is new.
pub fn put(conn: &Connection, key: Option<&SecretKey>, tenant: &str, body: &Value, now: i64) -> Result<bool, Refusal> {
    let Some(key) = key else { return Err(Refusal::new(503, "secret_key_missing", "WEBX_CONTROL_SECRET_KEY is not set: no credential can be kept")) };
    if !identity::valid_tenant(tenant) {
        return Err(Refusal::new(400, "invalid_tenant", "not a workspace key"));
    }
    let Some(obj) = body.as_object() else { return Err(Refusal::new(400, "invalid_body", "the body must be an object")) };
    if let Some(k) = obj.keys().find(|k| !matches!(k.as_str(), "kind" | "principal" | "secret")) {
        return Err(Refusal::new(400, "invalid_body", &format!("unknown field {k}: give kind, principal and secret")));
    }
    let text = |f: &str| obj.get(f).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    let (Some(kind), Some(principal), Some(secret)) = (text("kind"), text("principal"), obj.get("secret").and_then(Value::as_str)) else {
        return Err(Refusal::new(400, "invalid_body", "kind, principal and secret are required"));
    };
    if !KINDS.contains(&kind) {
        return Err(Refusal::new(400, "invalid_kind", "kind is strapi, wordpress or rust"));
    }
    if !principal_ok(kind, tenant, principal) {
        let want = match kind {
            "strapi" => format!("svc-{tenant}@<domain>"),
            "wordpress" => format!("svc-{tenant}"),
            _ => "the token's label".to_string(),
        };
        return Err(Refusal::new(400, "invalid_principal", &format!("a {kind} credential of {tenant} names its own service account: {want}")));
    }
    if secret.is_empty() || secret.len() > MAX_SECRET || secret.chars().any(char::is_control) {
        return Err(Refusal::new(400, "invalid_secret", "the secret is 1 to 4096 characters, none of them control characters"));
    }
    let sealed = key.seal(&context(tenant, kind), secret).map_err(|m| Refusal::new(500, "seal_failed", &m))?;
    let tx = conn.unchecked_transaction().map_err(|x| Refusal::new(500, "db", &e(x)))?;
    let existed = tx
        .query_row("SELECT 1 FROM engine_credentials WHERE tenant_key=?1 AND kind=?2", params![tenant, kind], |_| Ok(()))
        .optional()
        .map_err(|x| Refusal::new(500, "db", &e(x)))?
        .is_some();
    tx.execute(
        "INSERT INTO engine_credentials(tenant_key, kind, principal, secret, created_at, rotated_at) VALUES (?1,?2,?3,?4,?5,?5)
         ON CONFLICT(tenant_key, kind) DO UPDATE SET principal=?3, secret=?4, rotated_at=?5",
        params![tenant, kind, principal, sealed, now],
    )
    .map_err(|x| Refusal::new(500, "db", &e(x)))?;
    let action = if existed { "engine_credential_rotated" } else { "engine_credential_set" };
    sessions::audit_row(&tx, now, action, "webx::engine-credential", Some(kind), None, Some(tenant), "operator", &format!("principal={principal}"))
        .map_err(|m| Refusal::new(500, "db", &m))?;
    tx.commit().map_err(|x| Refusal::new(500, "db", &e(x)))?;
    Ok(!existed)
}

/// The workspace's credential for an engine, opened, for Studio (`who` is written in the audit row with it). None when there is none:
/// Studio then uses the shared account, as before step 10.
pub fn read(conn: &Connection, key: Option<&SecretKey>, tenant: &str, kind: &str, who: &str, now: i64) -> Result<Option<Value>, Refusal> {
    let Some(key) = key else { return Err(Refusal::new(503, "secret_key_missing", "WEBX_CONTROL_SECRET_KEY is not set: no credential can be read")) };
    if !identity::valid_tenant(tenant) || !KINDS.contains(&kind) {
        return Err(Refusal::new(400, "invalid_request", "a workspace key and strapi, wordpress or rust"));
    }
    let row = conn
        .query_row(
            "SELECT principal, secret, rotated_at FROM engine_credentials WHERE tenant_key=?1 AND kind=?2",
            params![tenant, kind],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)),
        )
        .optional()
        .map_err(|x| Refusal::new(500, "db", &e(x)))?;
    let Some((principal, sealed, rotated)) = row else { return Ok(None) };
    // a sealed value moved to another workspace's row, or another engine's, does not open (the context is part of the seal)
    let secret = key.open(&context(tenant, kind), &sealed).map_err(|_| Refusal::new(500, "unseal_failed", "the credential does not open under this key"))?;
    sessions::audit_row(conn, now, "engine_credential_read", "webx::engine-credential", Some(kind), None, Some(tenant), who, &format!("principal={principal}"))
        .map_err(|m| Refusal::new(500, "db", &m))?;
    Ok(Some(json!({"tenantKey": tenant, "kind": kind, "principal": principal, "secret": secret, "rotatedAt": sessions::stamp(rotated)})))
}

/// Takes the workspace's credential for an engine away (Studio goes back to the shared account). Returns whether there was one.
pub fn remove(conn: &Connection, tenant: &str, kind: &str, now: i64) -> Result<bool, String> {
    let tx = conn.unchecked_transaction().map_err(e)?;
    let n = tx.execute("DELETE FROM engine_credentials WHERE tenant_key=?1 AND kind=?2", params![tenant, kind]).map_err(e)?;
    if n > 0 {
        sessions::audit_row(&tx, now, "engine_credential_removed", "webx::engine-credential", Some(kind), None, Some(tenant), "operator", "")?;
    }
    tx.commit().map_err(e)?;
    Ok(n > 0)
}

/// A workspace removed from the registry takes its credentials with it (in the caller's transaction).
pub fn workspace_removed(conn: &Connection, tenant: &str) -> Result<(), String> {
    conn.execute("DELETE FROM engine_credentials WHERE tenant_key=?1", params![tenant]).map(|_| ()).map_err(e)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000;

    fn db() -> Connection {
        let c = crate::db::test_db();
        c.execute_batch(crate::audit::DDL).unwrap();
        c.execute_batch(DDL).unwrap();
        c
    }
    fn key() -> SecretKey {
        SecretKey::from_base64(&base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [7u8; 32])).unwrap()
    }
    fn audit_actions(c: &Connection) -> Vec<String> {
        c.query_map("SELECT action FROM audit ORDER BY id", params![], |r| r.get::<_, String>(0)).unwrap_or_default()
    }

    #[test]
    fn a_credential_names_its_own_workspace_s_service_account() {
        assert!(principal_ok("strapi", "acme", "svc-acme@svc.webx.internal"));
        assert!(!principal_ok("strapi", "acme", "svc-initech@svc.webx.internal"), "another workspace's");
        assert!(!principal_ok("strapi", "acme", "scheduler@webx.local"), "the shared account");
        assert!(!principal_ok("strapi", "acme", "svc-acme@"), "no domain");
        assert!(!principal_ok("strapi", "acme", "svc-acme@a@b"), "two at signs");
        assert!(!principal_ok("strapi", "dg", "svc-acme@x.y"), "a key is the whole local part after svc-");
        assert!(principal_ok("wordpress", "hooli", "svc-hooli"));
        assert!(!principal_ok("wordpress", "hooli", "wpadmin"));
        assert!(principal_ok("rust", "acme", "studio"));
        assert!(!principal_ok("other", "acme", "svc-acme"));
    }

    #[test]
    fn set_read_rotate_and_remove_each_leave_a_row_never_with_the_secret() {
        let c = db();
        let k = key();
        let body = json!({"kind": "strapi", "principal": "svc-acme@svc.webx.internal", "secret": "first-secret"});
        assert!(put(&c, Some(&k), "acme", &body, NOW).unwrap());
        let got = read(&c, Some(&k), "acme", "strapi", "studio", NOW + 1).unwrap().unwrap();
        assert_eq!(got["secret"], "first-secret");
        assert_eq!(got["principal"], "svc-acme@svc.webx.internal");
        assert!(!put(&c, Some(&k), "acme", &json!({"kind": "strapi", "principal": "svc-acme@svc.webx.internal", "secret": "second-secret"}), NOW + 2).unwrap());
        assert_eq!(read(&c, Some(&k), "acme", "strapi", "studio", NOW + 3).unwrap().unwrap()["secret"], "second-secret");
        let listed = list(&c, "acme").unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].get("secret").is_none(), "an operator's list never carries the secret");
        assert!(remove(&c, "acme", "strapi", NOW + 4).unwrap());
        assert!(read(&c, Some(&k), "acme", "strapi", "studio", NOW + 5).unwrap().is_none(), "none: Studio uses the shared account");
        assert_eq!(audit_actions(&c), vec!["engine_credential_set", "engine_credential_read", "engine_credential_rotated", "engine_credential_read", "engine_credential_removed"]);
        let dump: String = c.query_map("SELECT COALESCE(target_ref,'') FROM audit", params![], |r| r.get::<_, String>(0)).unwrap().join(" ");
        assert!(!dump.contains("secret"), "no secret in the audit rows: {dump}");
    }

    #[test]
    fn a_sealed_secret_does_not_open_in_another_workspace_s_row() {
        let c = db();
        let k = key();
        put(&c, Some(&k), "acme", &json!({"kind": "wordpress", "principal": "svc-acme", "secret": "acme-app-password"}), NOW).unwrap();
        put(&c, Some(&k), "initech", &json!({"kind": "wordpress", "principal": "svc-initech", "secret": "initech-app-password"}), NOW).unwrap();
        let acme: String = c.query_row("SELECT secret FROM engine_credentials WHERE tenant_key='acme'", params![], |r| r.get(0)).unwrap();
        c.execute("UPDATE engine_credentials SET secret=?1 WHERE tenant_key='initech'", params![acme]).unwrap();
        assert_eq!(read(&c, Some(&k), "initech", "wordpress", "studio", NOW).unwrap_err().reason, "unseal_failed");
    }

    #[test]
    fn what_is_refused() {
        let c = db();
        let k = key();
        let put_ = |t: &str, b: Value| put(&c, Some(&k), t, &b, NOW).unwrap_err().reason;
        assert_eq!(put_("acme", json!({"kind": "strapi", "principal": "scheduler@webx.local", "secret": "x"})), "invalid_principal");
        assert_eq!(put_("acme", json!({"kind": "mongo", "principal": "svc-acme", "secret": "x"})), "invalid_kind");
        assert_eq!(put_("acme", json!({"kind": "wordpress", "principal": "svc-acme", "secret": ""})), "invalid_secret");
        assert_eq!(put_("acme", json!({"kind": "wordpress", "principal": "svc-acme", "secret": "a\nb"})), "invalid_secret");
        assert_eq!(put_("acme", json!({"kind": "wordpress", "principal": "svc-acme", "secret": "x", "extra": 1})), "invalid_body");
        assert_eq!(put_("Not A Key", json!({"kind": "wordpress", "principal": "svc-x", "secret": "x"})), "invalid_tenant");
        assert_eq!(put(&c, None, "acme", &json!({"kind": "wordpress", "principal": "svc-acme", "secret": "x"}), NOW).unwrap_err().reason, "secret_key_missing");
        assert_eq!(read(&c, Some(&k), "acme", "mongo", "studio", NOW).unwrap_err().reason, "invalid_request");
    }

    #[test]
    fn a_removed_workspace_takes_its_credentials() {
        let c = db();
        let k = key();
        put(&c, Some(&k), "acme", &json!({"kind": "rust", "principal": "studio", "secret": "token"}), NOW).unwrap();
        workspace_removed(&c, "acme").unwrap();
        assert!(list(&c, "acme").unwrap().is_empty());
    }
}
