//! Who a scheduled release publishes as (scheduled publishing on the Rust engine, docs/c4-identity-plan.md). The Rust engine takes a
//! write only for a person, on webx-control's short acting token (rust-engine/src/acting.rs), and webx-control gives that token for a
//! live session or for a background job a worker is running. A release that falls due has neither: nobody is signed in. So the person
//! who schedules a release leaves a grant here, signed in (their own access token, next to Studio's broker credential, as for a change
//! to a workspace's people), and when the release is due Studio asks for a token for it (sessions.rs, `EngineRequest::Release`). That
//! token names the person, in that workspace, with the role they have then: someone who has left, been disabled, lost the right to
//! publish, or is overdue with the second factor the workspace requires gets none, and the release fails saying why.
//!
//! Whoever last changed a scheduled release (its time, or what is in it) is the one it publishes as: Studio records the grant again for
//! every such change, and webx-control refuses it to anyone who may not publish. The grant is for one release in one workspace; it
//! lists no items and gives no right to publish anything the person's role does not already allow (the engine applies their role
//! and custom role to every item).
//!
//! A grant works from five minutes before the time it was made for (the clocks of Studio and webx-control may differ) until a week
//! after it (or after the day it was made, for a time already past): a release the scheduler never reached in that week fails, and is
//! scheduled again. Studio removes the grant once the release is done, and when it is unscheduled or deleted.
use crate::db::{Connection, OptionalExtension};
use crate::identity::{self, Keys, User};
use crate::jobs;
use crate::params;
use crate::roles;
use crate::sessions::{self, Refusal};
use serde_json::{json, Value};

pub const DDL: &str = "
CREATE TABLE IF NOT EXISTS release_grants(
  tenant_key TEXT NOT NULL,
  release_ref TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  due_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL,
  created_ms INTEGER NOT NULL,
  PRIMARY KEY(tenant_key, release_ref)
);
CREATE INDEX IF NOT EXISTS release_grants_user ON release_grants(user_id);
";

/// A grant works this long before its time.
pub const EARLY_SECS: i64 = 300;
/// A grant works this long after its time, or after the day it was made when that time was already past.
pub const LATE_SECS: i64 = 7 * 24 * 3600;

fn e<E: std::fmt::Display>(x: E) -> String {
    x.to_string()
}

/// A release's id as Studio's records name it: letters, digits, hyphen and underscore. It goes into an address and into the `job`
/// claim of a token (`release:<id>`).
pub fn valid_release(r: &str) -> bool {
    (1..=128).contains(&r.len()) && r.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Whether `user` may publish in `tenant`: a super admin, or a member whose base role does (a custom role may take publishing away
/// per content type, which the engine applies).
pub fn may_publish(user: &User, tenant: &str) -> bool {
    user.super_admin || roles::may(user.role_in(tenant).unwrap_or(""), user.custom_role_in(tenant), "publish")
}

/// A release's grant as stored.
pub struct ReleaseGrant {
    pub user_id: i64,
    pub due_ms: i64,
    pub expires_ms: i64,
}

pub fn find(conn: &Connection, tenant: &str, release: &str) -> Result<Option<ReleaseGrant>, String> {
    conn.query_row(
        "SELECT user_id, due_ms, expires_ms FROM release_grants WHERE tenant_key=?1 AND release_ref=?2",
        params![tenant, release],
        |r| Ok(ReleaseGrant { user_id: r.get(0)?, due_ms: r.get(1)?, expires_ms: r.get(2)? }),
    )
    .optional()
    .map_err(e)
}

/// The person behind `token` vouches that `release` of `tenant` may publish at `body.scheduledAt` (an ISO 8601 UTC time), and it
/// publishes as them from then on, in place of whoever vouched before. The token has to be a good session of full scope in `tenant`, of
/// someone who may publish there. Returns {tenantKey, releaseId, ownerEmail, scheduledAt, expiresAt}.
pub fn save(conn: &Connection, keys: &Keys, token: &str, tenant: &str, release: &str, body: &Value, now: i64) -> Result<Value, Refusal> {
    if !identity::valid_tenant(tenant) {
        return Err(Refusal::bad("tenantKey is not valid"));
    }
    if !valid_release(release) {
        return Err(Refusal::bad("the release's id is not valid"));
    }
    let (user, sid, in_tenant, scope) = sessions::person_of(conn, keys, token, now)?;
    if scope != "full" {
        return Err(Refusal::denied("mfa_enrolment_required", "set up a second factor first"));
    }
    if in_tenant.as_deref() != Some(tenant) {
        return Err(Refusal::denied("other_workspace", "this session works in another workspace"));
    }
    sessions::open_for_sessions(sessions::policy(conn, tenant)?).map_err(|(reason, message)| Refusal::denied(reason, message))?;
    if !may_publish(&user, tenant) {
        return Err(Refusal::denied("cannot_publish", "only someone who may publish in this workspace can schedule a release or change one that is scheduled"));
    }
    let Some(due_ms) = body.get("scheduledAt").and_then(Value::as_str).and_then(jobs::parse_iso) else {
        return Err(Refusal::bad("scheduledAt must be a time, as ISO 8601 in UTC"));
    };
    let expires_ms = due_ms.max(now * 1000) + LATE_SECS * 1000;
    let tx = conn.unchecked_transaction().map_err(e)?;
    // grants nobody can use any more are not kept
    tx.execute("DELETE FROM release_grants WHERE expires_ms < ?1", [now * 1000]).map_err(e)?;
    tx.execute(
        "INSERT INTO release_grants(tenant_key, release_ref, user_id, due_ms, expires_ms, created_ms) VALUES (?1,?2,?3,?4,?5,?6)
         ON CONFLICT(tenant_key, release_ref) DO UPDATE SET user_id=?3, due_ms=?4, expires_ms=?5, created_ms=?6",
        params![tenant, release, user.id, due_ms, expires_ms, now * 1000],
    )
    .map_err(e)?;
    sessions::audit_row(&tx, now, "release_grant_saved", "webx::release", Some(release), Some(&user.email), Some(tenant), &user.email, &format!("session {sid}, due {}", jobs::iso(due_ms)))?;
    tx.commit().map_err(e)?;
    Ok(json!({"tenantKey": tenant, "releaseId": release, "ownerEmail": user.email, "scheduledAt": jobs::iso(due_ms), "expiresAt": jobs::iso(expires_ms)}))
}

/// Take a release's grant away (it was unscheduled, deleted or done): false when it had none. Studio's broker credential is enough,
/// for it only ever takes authority away.
pub fn remove(conn: &Connection, tenant: &str, release: &str, now: i64) -> Result<bool, Refusal> {
    if !identity::valid_tenant(tenant) || !valid_release(release) {
        return Err(Refusal::bad("tenantKey or the release's id is not valid"));
    }
    let tx = conn.unchecked_transaction().map_err(e)?;
    let had = tx.execute("DELETE FROM release_grants WHERE tenant_key=?1 AND release_ref=?2", params![tenant, release]).map_err(e)? > 0;
    if had {
        sessions::audit_row(&tx, now, "release_grant_removed", "webx::release", Some(release), None, Some(tenant), "studio", "")?;
    }
    tx.commit().map_err(e)?;
    Ok(had)
}

/// A workspace removed from the registry takes the grants of its releases with it (in the caller's transaction).
pub fn workspace_removed(conn: &Connection, tenant: &str) -> Result<(), String> {
    conn.execute("DELETE FROM release_grants WHERE tenant_key=?1", params![tenant]).map(|_| ()).map_err(e)
}

/// Whose a release's grant is and for when: {tenantKey, releaseId, ownerEmail, scheduledAt, expiresAt}, or None when it has none.
/// Studio reads the person to apply its own checks for them (their custom role's rights over each item) before it asks for a token.
pub fn get(conn: &Connection, tenant: &str, release: &str) -> Result<Option<Value>, Refusal> {
    if !identity::valid_tenant(tenant) || !valid_release(release) {
        return Err(Refusal::bad("tenantKey or the release's id is not valid"));
    }
    let Some(g) = find(conn, tenant, release)? else { return Ok(None) };
    let owner = identity::get_by_id(conn, g.user_id)?.map(|u| u.email);
    Ok(Some(json!({"tenantKey": tenant, "releaseId": release, "ownerEmail": owner, "scheduledAt": jobs::iso(g.due_ms), "expiresAt": jobs::iso(g.expires_ms)})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audit;
    use crate::identity::AUD_ENGINE;
    use crate::mfa;
    use crate::sessions::{Begun, Config, EngineRequest, SignIn};

    const T0: i64 = 1_800_000_000;
    const ACME: &str = "https://idp.example/realms/acme";
    const INITECH: &str = "https://idp.example/realms/initech";
    /// when the releases in these tests are due
    const DUE: i64 = T0 + 3600;

    fn setup() -> (Connection, Keys, Config) {
        let c = crate::db::test_db();
        c.execute_batch(audit::DDL).unwrap();
        c.execute_batch(identity::DDL).unwrap();
        c.execute_batch(sessions::DDL).unwrap();
        sessions::migrate(&c).unwrap();
        c.execute_batch(mfa::DDL).unwrap();
        c.execute_batch(jobs::DDL).unwrap();
        c.execute_batch(DDL).unwrap();
        let keys = Keys::load(&c, None, None).unwrap();
        for (t, i) in [("acme", ACME), ("initech", INITECH)] {
            sessions::put_policy(&c, None, t, &json!({"mode": "both", "issuer": i, "clientId": "webx-studio"}), T0).unwrap();
        }
        let user = |email: &str, ms: Value| identity::upsert(&c, email, &json!({"memberships": ms}), &sessions::stamp(T0)).unwrap();
        user("ann@example.org", json!([{"tenantKey": "acme", "role": "admin"}, {"tenantKey": "initech", "role": "viewer"}]));
        user("bob@example.org", json!([{"tenantKey": "acme", "role": "editor"}]));
        user("cat@example.org", json!([{"tenantKey": "acme", "role": "editor", "customRole": "reviewer"}]));
        user("dan@example.org", json!([{"tenantKey": "acme", "role": "author"}]));
        user("eve@example.org", json!([{"tenantKey": "acme", "role": "viewer"}]));
        (c, keys, Config::default())
    }
    /// The access token of a session for `email` in `tenant` (signed in through the workspace's provider), and the session's id.
    fn signed_in(c: &Connection, k: &Keys, cfg: &Config, email: &str, tenant: &str, now: i64) -> (String, String) {
        let req = SignIn {
            issuer: if tenant == "initech" { INITECH } else { ACME }.into(), subject: format!("sub-{email}"), email: email.into(), email_verified: true,
            amr: vec![], ip: None, user_agent: None, tenant: tenant.into(),
        };
        match sessions::sign_in(c, k, cfg, &req, now).unwrap() {
            Begun::Session(v) => (v["accessToken"].as_str().unwrap().to_string(), v["sessionId"].as_str().unwrap().to_string()),
            Begun::MfaRequired(v) => panic!("no second factor expected: {v}"),
        }
    }
    fn vouch(c: &Connection, k: &Keys, token: &str, tenant: &str, release: &str, due: i64, now: i64) -> Result<Value, Refusal> {
        save(c, k, token, tenant, release, &json!({"scheduledAt": jobs::iso(due * 1000)}), now)
    }
    fn mint(c: &Connection, k: &Keys, cfg: &Config, tenant: &str, release: &str, now: i64) -> Result<Value, Refusal> {
        sessions::engine_token(c, k, cfg, &EngineRequest::Release { tenant, release }, now)
    }
    fn reason<T: std::fmt::Debug>(r: Result<T, Refusal>) -> &'static str {
        r.unwrap_err().reason
    }
    fn count(c: &Connection, sql: &str) -> i64 {
        c.query_row(sql, [], |r| r.get(0)).unwrap()
    }
    /// The audit rows of one action, oldest first: (e-mail, tenant, entry, actor, target_ref).
    fn rows(c: &Connection, action: &str) -> Vec<(String, String, String, String, String)> {
        c.query_map(
            "SELECT COALESCE(admin_email, ''), COALESCE(tenant_key, ''), COALESCE(entry_id, ''), actor, COALESCE(target_ref, '') FROM audit WHERE action=?1 ORDER BY id",
            params![action],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .unwrap()
    }

    #[test]
    fn a_release_id_is_plain_text() {
        for ok in ["abc123", "a-b_C", "x", &"a".repeat(128)] {
            assert!(valid_release(ok), "{ok}");
        }
        for bad in ["", "a b", "a/b", "a:b", "é", "a\nb", "a.b", &"a".repeat(129)] {
            assert!(!valid_release(bad), "{bad:?}");
        }
    }

    #[test]
    fn who_may_publish() {
        let user = |role: &str, custom: Option<&str>, sa: bool| User {
            id: 1,
            email: "a@b.co".into(),
            name: None,
            disabled: false,
            super_admin: sa,
            memberships: vec![identity::Membership { tenant_key: "acme".into(), role: role.into(), custom_role: custom.map(str::to_string) }],
        };
        assert!(may_publish(&user("admin", None, false), "acme"));
        assert!(may_publish(&user("editor", Some("reviewer"), false), "acme"), "a custom role narrows per content type, which the engine applies");
        assert!(!may_publish(&user("author", None, false), "acme"));
        assert!(!may_publish(&user("viewer", None, false), "acme"));
        assert!(!may_publish(&user("editor", None, false), "initech"), "not a member there");
        assert!(may_publish(&user("viewer", None, true), "initech"), "a super admin acts in every workspace");
    }

    #[test]
    fn someone_who_may_publish_vouches_for_a_release_and_it_publishes_as_them() {
        let (c, k, cfg) = setup();
        let (bob, bob_sid) = signed_in(&c, &k, &cfg, "bob@example.org", "acme", T0);
        let g = vouch(&c, &k, &bob, "acme", "rel-1", DUE, T0 + 1).unwrap();
        assert_eq!(
            (g["tenantKey"].clone(), g["releaseId"].clone(), g["ownerEmail"].clone(), g["scheduledAt"].clone(), g["expiresAt"].clone()),
            (json!("acme"), json!("rel-1"), json!("bob@example.org"), json!(jobs::iso(DUE * 1000)), json!(jobs::iso((DUE + LATE_SECS) * 1000)))
        );
        // Studio reads who it is, in that workspace only
        assert_eq!(get(&c, "acme", "rel-1").unwrap().unwrap(), g);
        assert_eq!(get(&c, "acme", "rel-2").unwrap(), None);
        assert_eq!(get(&c, "initech", "rel-1").unwrap(), None, "a release is one workspace's");
        // on the record under his address, with his session
        let saved = rows(&c, "release_grant_saved");
        assert_eq!(saved.len(), 1);
        assert_eq!((saved[0].0.as_str(), saved[0].1.as_str(), saved[0].2.as_str(), saved[0].3.as_str()), ("bob@example.org", "acme", "rel-1", "bob@example.org"));
        assert!(saved[0].4.contains(&bob_sid), "{}", saved[0].4);
        // an admin and an editor with a custom role (the engine narrows it per content type) may too, and so may a super admin
        let (cat, _) = signed_in(&c, &k, &cfg, "cat@example.org", "acme", T0);
        assert!(vouch(&c, &k, &cat, "acme", "rel-2", DUE, T0 + 1).is_ok());
        let (ann, _) = signed_in(&c, &k, &cfg, "ann@example.org", "acme", T0);
        assert!(vouch(&c, &k, &ann, "acme", "rel-3", DUE, T0 + 1).is_ok());
        identity::upsert(&c, "root@example.org", &json!({"superAdmin": true, "memberships": []}), &sessions::stamp(T0)).unwrap();
        sessions::set_identities(&c, "root@example.org", &json!({"identities": [{"issuer": ACME, "subject": "sub-root@example.org"}]}), T0).unwrap();
        let (root, _) = signed_in(&c, &k, &cfg, "root@example.org", "acme", T0);
        assert!(vouch(&c, &k, &root, "acme", "rel-4", DUE, T0 + 1).is_ok());
        assert_eq!(count(&c, "SELECT COUNT(*) FROM release_grants"), 4);
    }

    #[test]
    fn only_a_good_full_session_in_that_workspace_of_someone_who_may_publish_vouches() {
        let (c, k, cfg) = setup();
        for (who, why) in [("dan@example.org", "an author"), ("eve@example.org", "a viewer")] {
            let (t, _) = signed_in(&c, &k, &cfg, who, "acme", T0);
            assert_eq!(reason(vouch(&c, &k, &t, "acme", "rel-1", DUE, T0 + 1)), "cannot_publish", "{why}");
        }
        // ann is an admin of acme, but her session in initech (where she is a viewer) is initech's, and is not acme's to use
        let (ann_initech, _) = signed_in(&c, &k, &cfg, "ann@example.org", "initech", T0);
        assert_eq!(reason(vouch(&c, &k, &ann_initech, "acme", "rel-1", DUE, T0 + 1)), "other_workspace");
        assert_eq!(reason(vouch(&c, &k, &ann_initech, "initech", "rel-1", DUE, T0 + 1)), "cannot_publish");
        // not a session's token, and one that has ended
        assert_eq!(reason(vouch(&c, &k, "not.a.token", "acme", "rel-1", DUE, T0 + 1)), "unauthenticated");
        let (bob, bob_sid) = signed_in(&c, &k, &cfg, "bob@example.org", "acme", T0);
        sessions::logout(&c, &bob_sid, T0 + 1).unwrap();
        assert_eq!(reason(vouch(&c, &k, &bob, "acme", "rel-1", DUE, T0 + 2)), "unauthenticated", "after logout");
        // a session that may only set up a second factor
        sessions::put_policy(&c, None, "acme", &json!({"mode": "both", "issuer": ACME, "clientId": "webx-studio", "mfaRequired": true, "mfaRequiredAt": "2026-01-01T00:00:00.000Z"}), T0 + 3).unwrap();
        let (cat, _) = signed_in(&c, &k, &cfg, "cat@example.org", "acme", T0 + 4);
        assert_eq!(reason(vouch(&c, &k, &cat, "acme", "rel-1", DUE, T0 + 5)), "mfa_enrolment_required");
        // none of it left a grant, or a row saying one was made
        assert_eq!(count(&c, "SELECT COUNT(*) FROM release_grants"), 0);
        assert!(rows(&c, "release_grant_saved").is_empty());
    }

    #[test]
    fn whoever_vouched_last_is_who_the_release_publishes_as() {
        let (c, k, cfg) = setup();
        let (bob, _) = signed_in(&c, &k, &cfg, "bob@example.org", "acme", T0);
        let (ann, _) = signed_in(&c, &k, &cfg, "ann@example.org", "acme", T0);
        vouch(&c, &k, &bob, "acme", "rel-1", DUE, T0 + 1).unwrap();
        assert_eq!(get(&c, "acme", "rel-1").unwrap().unwrap()["ownerEmail"], json!("bob@example.org"));
        // ann moves it to a later time: it is hers now, and the time is the one she gave
        vouch(&c, &k, &ann, "acme", "rel-1", DUE + 600, T0 + 2).unwrap();
        let g = get(&c, "acme", "rel-1").unwrap().unwrap();
        assert_eq!((g["ownerEmail"].clone(), g["scheduledAt"].clone()), (json!("ann@example.org"), json!(jobs::iso((DUE + 600) * 1000))));
        assert_eq!(count(&c, "SELECT COUNT(*) FROM release_grants"), 1, "one grant for a release");
        assert_eq!(reason(mint(&c, &k, &cfg, "acme", "rel-1", DUE)), "release_not_due", "the first time no longer counts");
        let t = mint(&c, &k, &cfg, "acme", "rel-1", DUE + 600).unwrap();
        let claims = identity::verify_token(&k, t["token"].as_str().unwrap(), AUD_ENGINE, DUE + 600, 0).unwrap();
        assert_eq!((claims["sub"].clone(), claims["role"].clone()), (json!("ann@example.org"), json!("admin")));
    }

    #[test]
    fn a_token_comes_only_while_the_release_is_due_and_its_grant_is_good() {
        let (c, k, cfg) = setup();
        let (bob, _) = signed_in(&c, &k, &cfg, "bob@example.org", "acme", T0);
        vouch(&c, &k, &bob, "acme", "rel-1", DUE, T0 + 1).unwrap();
        // not before the leeway that covers the clocks of Studio and of this service
        let early = mint(&c, &k, &cfg, "acme", "rel-1", DUE - EARLY_SECS - 1).unwrap_err();
        assert_eq!((early.status, early.reason), (403, "release_not_due"));
        let t = mint(&c, &k, &cfg, "acme", "rel-1", DUE - EARLY_SECS).unwrap();
        // what the engine reads: bob, in acme, with the role he has, for this release, and no session
        let claims = identity::verify_token(&k, t["token"].as_str().unwrap(), AUD_ENGINE, DUE - EARLY_SECS, 0).unwrap();
        assert_eq!(
            (claims["aud"].clone(), claims["sub"].clone(), claims["tid"].clone(), claims["role"].clone(), claims["purpose"].clone(), claims["job"].clone(), claims["sid"].clone()),
            (json!("engine"), json!("bob@example.org"), json!("acme"), json!("editor"), json!("job"), json!("release:rel-1"), Value::Null)
        );
        assert_eq!(t["expiresAt"], json!(DUE - EARLY_SECS + cfg.engine_secs));
        assert!(mint(&c, &k, &cfg, "acme", "rel-1", DUE + 5).is_ok());
        assert!(mint(&c, &k, &cfg, "acme", "rel-1", DUE + LATE_SECS).is_ok(), "up to a week after");
        let late = mint(&c, &k, &cfg, "acme", "rel-1", DUE + LATE_SECS + 1).unwrap_err();
        assert_eq!((late.status, late.reason), (403, "grant_expired"));
        // a time that was past already when it was set gets its week from then
        vouch(&c, &k, &bob, "acme", "rel-2", T0 - 10_000, T0 + 2).unwrap();
        assert!(mint(&c, &k, &cfg, "acme", "rel-2", T0 + 3).is_ok());
        assert!(mint(&c, &k, &cfg, "acme", "rel-2", T0 + 2 + LATE_SECS).is_ok());
        assert_eq!(reason(mint(&c, &k, &cfg, "acme", "rel-2", T0 + 3 + LATE_SECS)), "grant_expired");
        // the grant outlives bob's session: the token never needed it
        assert!(sessions::person_of(&c, &k, &bob, DUE).is_err());
    }

    #[test]
    fn the_owners_standing_is_looked_at_again_when_the_token_is_asked_for() {
        let (c, k, cfg) = setup();
        let (bob, _) = signed_in(&c, &k, &cfg, "bob@example.org", "acme", T0);
        vouch(&c, &k, &bob, "acme", "rel-1", DUE, T0 + 1).unwrap();
        let sessions_before = count(&c, "SELECT COUNT(*) FROM sessions");
        let set_bob = |body: Value, now: i64| {
            sessions::replace_user(&c, "bob@example.org", &body, now).unwrap();
        };
        let now = DUE;
        assert!(mint(&c, &k, &cfg, "acme", "rel-1", now).is_ok());
        // demoted to an author: he may not publish, whatever he could when he scheduled it
        set_bob(json!({"memberships": [{"tenantKey": "acme", "role": "author"}]}), now + 1);
        assert_eq!(reason(mint(&c, &k, &cfg, "acme", "rel-1", now + 1)), "owner_cannot_publish");
        // a custom role does not take it away here (the engine narrows it per content type)
        set_bob(json!({"memberships": [{"tenantKey": "acme", "role": "editor", "customRole": "reviewer"}]}), now + 2);
        assert!(mint(&c, &k, &cfg, "acme", "rel-1", now + 2).is_ok());
        // taken out of the workspace; disabled
        set_bob(json!({"memberships": [{"tenantKey": "initech", "role": "editor"}]}), now + 3);
        assert_eq!(reason(mint(&c, &k, &cfg, "acme", "rel-1", now + 3)), "owner_revoked");
        set_bob(json!({"disabled": true, "memberships": [{"tenantKey": "acme", "role": "editor"}]}), now + 4);
        assert_eq!(reason(mint(&c, &k, &cfg, "acme", "rel-1", now + 4)), "owner_revoked");
        set_bob(json!({"memberships": [{"tenantKey": "acme", "role": "editor"}]}), now + 5);
        assert!(mint(&c, &k, &cfg, "acme", "rel-1", now + 5).is_ok(), "back as he was");
        // overdue with the second factor the workspace requires, and then with one
        sessions::put_policy(&c, None, "acme", &json!({"mode": "both", "issuer": ACME, "clientId": "webx-studio", "mfaRequired": true, "mfaRequiredAt": "2026-01-01T00:00:00.000Z"}), now + 6).unwrap();
        assert_eq!(reason(mint(&c, &k, &cfg, "acme", "rel-1", now + 6)), "owner_mfa_required");
        let bob_id = identity::get(&c, "bob@example.org").unwrap().unwrap().id;
        c.execute("INSERT INTO mfa(user_id, enabled, secret, updated_at) VALUES (?1, 1, 'x', 0)", [bob_id]).unwrap();
        assert!(mint(&c, &k, &cfg, "acme", "rel-1", now + 7).is_ok(), "with a second factor");
        // a workspace that does not sign in through control any more
        sessions::put_policy(&c, None, "acme", &json!({"mode": "legacy"}), now + 8).unwrap();
        assert_eq!(reason(mint(&c, &k, &cfg, "acme", "rel-1", now + 8)), "workspace_legacy");
        // each refusal is on the record with the release and the person; so is each token
        let refused = rows(&c, "engine_token_refused");
        assert_eq!(refused.iter().map(|r| r.4.as_str()).collect::<Vec<_>>(), ["owner_cannot_publish", "owner_revoked", "owner_revoked", "owner_mfa_required", "workspace_legacy"]);
        assert!(refused.iter().all(|r| r.0 == "bob@example.org" && r.1 == "acme" && r.2 == "release:rel-1" && r.3 == "release"), "{refused:?}");
        let minted = rows(&c, "engine_token_release");
        assert_eq!(minted.len(), 4);
        assert!(minted.iter().all(|r| r.0 == "bob@example.org" && r.1 == "acme" && r.2 == "release:rel-1" && r.4 == "minted"), "{minted:?}");
        assert_eq!(count(&c, "SELECT COUNT(*) FROM sessions"), sessions_before, "no session was made for any of it");
    }

    #[test]
    fn a_release_nobody_vouched_for_gets_no_token_and_a_request_cannot_name_the_person() {
        let (c, k, cfg) = setup();
        assert_eq!(reason(mint(&c, &k, &cfg, "acme", "rel-1", DUE)), "grant_unknown");
        let (bob, _) = signed_in(&c, &k, &cfg, "bob@example.org", "acme", T0);
        vouch(&c, &k, &bob, "acme", "rel-1", DUE, T0 + 1).unwrap();
        // a request that names someone else (and a session) is read, and what it names is not used
        let asked = json!({"purpose": "release", "releaseId": "rel-1", "tenantKey": "acme", "ownerEmail": "ann@example.org", "sessionId": "s"});
        let t = sessions::engine_token(&c, &k, &cfg, &EngineRequest::from_json(&asked).unwrap(), DUE).unwrap();
        assert_eq!(identity::verify_token(&k, t["token"].as_str().unwrap(), AUD_ENGINE, DUE, 0).unwrap()["sub"], json!("bob@example.org"));
        // another workspace's request for the same id has no grant
        assert_eq!(reason(mint(&c, &k, &cfg, "initech", "rel-1", DUE)), "grant_unknown");
        // withdrawn: nothing to publish as any more, and a second withdrawal changes nothing
        assert!(remove(&c, "acme", "rel-1", DUE + 1).unwrap());
        assert!(!remove(&c, "acme", "rel-1", DUE + 2).unwrap());
        assert_eq!(reason(mint(&c, &k, &cfg, "acme", "rel-1", DUE + 3)), "grant_unknown");
        assert_eq!(get(&c, "acme", "rel-1").unwrap(), None);
        assert_eq!(rows(&c, "release_grant_removed").len(), 1);
        assert_eq!(rows(&c, "engine_token_refused").iter().map(|r| r.4.as_str()).collect::<Vec<_>>(), ["grant_unknown", "grant_unknown", "grant_unknown"]);
    }

    #[test]
    fn grants_go_with_their_person_and_their_workspace_and_old_ones_are_swept() {
        let (c, k, cfg) = setup();
        let (bob, _) = signed_in(&c, &k, &cfg, "bob@example.org", "acme", T0);
        let (ann, _) = signed_in(&c, &k, &cfg, "ann@example.org", "acme", T0);
        vouch(&c, &k, &bob, "acme", "rel-1", DUE, T0 + 1).unwrap();
        vouch(&c, &k, &ann, "acme", "rel-2", DUE, T0 + 1).unwrap();
        // a person who is deleted takes their grants
        assert!(sessions::remove_user(&c, "bob@example.org", T0 + 2).unwrap());
        assert_eq!(get(&c, "acme", "rel-1").unwrap(), None);
        assert_eq!(reason(mint(&c, &k, &cfg, "acme", "rel-1", DUE)), "grant_unknown");
        assert!(get(&c, "acme", "rel-2").unwrap().is_some());
        // a workspace that is removed takes its grants, and only its own
        identity::upsert(&c, "pax@example.org", &json!({"memberships": [{"tenantKey": "initech", "role": "editor"}]}), &sessions::stamp(T0)).unwrap();
        let (pax, _) = signed_in(&c, &k, &cfg, "pax@example.org", "initech", T0 + 3);
        vouch(&c, &k, &pax, "initech", "rel-9", DUE, T0 + 4).unwrap();
        assert_eq!(count(&c, "SELECT COUNT(*) FROM release_grants WHERE tenant_key='initech'"), 1);
        workspace_removed(&c, "initech").unwrap();
        assert_eq!(count(&c, "SELECT COUNT(*) FROM release_grants WHERE tenant_key='initech'"), 0);
        assert_eq!(count(&c, "SELECT COUNT(*) FROM release_grants WHERE tenant_key='acme'"), 1);
        // a grant past its week is swept when another is saved
        let later = DUE + LATE_SECS + 10;
        let (ann_later, _) = signed_in(&c, &k, &cfg, "ann@example.org", "acme", later);
        vouch(&c, &k, &ann_later, "acme", "rel-10", later + 60, later).unwrap();
        assert_eq!(get(&c, "acme", "rel-2").unwrap(), None, "rel-2's week was over");
        assert!(get(&c, "acme", "rel-10").unwrap().is_some());
    }

    #[test]
    fn what_is_sent_is_checked() {
        let (c, k, cfg) = setup();
        let (bob, _) = signed_in(&c, &k, &cfg, "bob@example.org", "acme", T0);
        let at = json!({"scheduledAt": jobs::iso(DUE * 1000)});
        for (tenant, release, body, why) in [
            ("acme", "rel-1", json!({}), "no time"),
            ("acme", "rel-1", json!({"scheduledAt": "tomorrow"}), "not a time"),
            ("acme", "rel-1", json!({"scheduledAt": DUE}), "a number"),
            ("acme", "rel 1", at.clone(), "a release id with a space"),
            ("acme", "a/b", at.clone(), "a release id with a slash"),
            ("ACME", "rel-1", at.clone(), "a workspace key"),
        ] {
            assert_eq!(reason(save(&c, &k, &bob, tenant, release, &body, T0 + 1)), "bad_request", "{why}");
        }
        assert_eq!(count(&c, "SELECT COUNT(*) FROM release_grants"), 0);
        for bad in [
            json!({"purpose": "release"}),
            json!({"purpose": "release", "releaseId": "r"}),
            json!({"purpose": "release", "tenantKey": "acme"}),
            json!({"purpose": "release", "releaseId": "a b", "tenantKey": "acme"}),
            json!({"purpose": "release", "releaseId": "r", "tenantKey": "BAD"}),
        ] {
            assert_eq!(EngineRequest::from_json(&bad).err().map(|r| r.status), Some(400), "{bad}");
        }
        assert!(matches!(EngineRequest::from_json(&json!({"purpose": "release", "releaseId": "r-1", "tenantKey": "acme"})), Ok(EngineRequest::Release { tenant: "acme", release: "r-1" })));
        assert_eq!(reason(remove(&c, "BAD", "rel-1", T0)), "bad_request");
        assert_eq!(reason(remove(&c, "acme", "a b", T0)), "bad_request");
        assert_eq!(reason(get(&c, "acme", "a b")), "bad_request");
    }
}
