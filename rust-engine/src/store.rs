//! The engine's own durable store (docs/target-architecture.md, track R2).
//!
//! A snapshot exported from Strapi is one JSON document. This module keeps the
//! same document in the engine's database (SQLite, or Postgres in production:
//! decision D3, db.rs), one row per entry, so the engine can start from its
//! own database instead of an export file, and so later milestones (the write
//! API, R3) have somewhere to put what editors save. The read logic is
//! unchanged: `read_doc` rebuilds the document and the engine serves it from
//! memory exactly as it serves a snapshot.
//!
//! Tables (user_version 1):
//!   meta(key, value)                 every top-level key except data/schema/special, as JSON
//!   schema_items(kind, name, value)  kind "types" or "components"; value is the JSON schema map
//!   special(key, value)              tenants/keys, tenants/resolve answers, as Strapi gave them
//!   entries(type, tenant, locale, seq, document_id, data)
//!                                    data is the entry's JSON text, verbatim, so key order is kept;
//!                                    seq keeps export order (id ascending)
use crate::db::{self, Connection};
use crate::params;
use serde_json::{Map, Value};

/// The Postgres schema the engine works in when its address names none (it can share a database with the control
/// plane, which keeps to its own: decision D3).
pub const SCHEMA: &str = "webx_engine";

/// Every table the engine keeps: what `import` replaces.
const TABLES: &str = "meta, schema_items, special, entries, drafts, tokens, media, owners";

/// 1 = reads only (R2); 2 adds drafts and write tokens (R3). `open_rw` upgrades 1 to 2.
const VERSION: i64 = 2;
const OLDEST: i64 = 1;
const DDL2: &str = "
CREATE TABLE IF NOT EXISTS drafts(
  type TEXT NOT NULL, tenant TEXT NOT NULL, locale TEXT NOT NULL, document_id TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY(type, tenant, locale, document_id)
);
CREATE TABLE IF NOT EXISTS tokens(hash TEXT PRIMARY KEY, tenant TEXT NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS owners(kind TEXT NOT NULL, tenant TEXT NOT NULL, id TEXT NOT NULL, owner TEXT NOT NULL, PRIMARY KEY(kind, tenant, id));
";

const DDL: &str = "
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE schema_items(kind TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind, name));
CREATE TABLE special(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE entries(
  type TEXT NOT NULL, tenant TEXT NOT NULL, locale TEXT NOT NULL, seq INTEGER NOT NULL,
  document_id TEXT, data TEXT NOT NULL,
  PRIMARY KEY(type, tenant, locale, seq)
);
CREATE INDEX entries_document ON entries(type, document_id);
";

/// Stored in `meta` under this key; never part of the rebuilt document's own keys.
pub const SHAPE_KEY: &str = "__data_shape";

fn e<E: std::fmt::Display>(x: E) -> String { x.to_string() }

/// `data` with every list of entries replaced by an empty list.
fn shape_of(v: &Value) -> Value {
    match v {
        Value::Object(m) => Value::Object(m.iter().map(|(k, x)| (k.clone(), shape_of(x))).collect()),
        Value::Array(_) => Value::Array(Vec::new()),
        other => other.clone(),
    }
}

/// Write the snapshot document into an empty database. Returns the entry count.
pub fn write_doc(conn: &mut Connection, doc: &Value) -> Result<usize, String> {
    let tx = conn.transaction().map_err(e)?;
    tx.execute_batch(DDL).map_err(e)?;
    tx.execute_batch(DDL2).map_err(e)?;
    crate::media::ensure(&tx).map_err(e)?;
    tx.set_user_version(VERSION).map_err(e)?;

    let obj = doc.as_object().ok_or("store: the snapshot is not an object")?;
    for (k, v) in obj {
        if matches!(k.as_str(), "data" | "schema" | "special") { continue; }
        tx.execute("INSERT INTO meta(key, value) VALUES (?1, ?2)", params![k, v.to_string()]).map_err(e)?;
    }
    for kind in ["types", "components"] {
        if let Some(items) = doc["schema"].get(kind).and_then(Value::as_object) {
            for (name, v) in items {
                tx.execute("INSERT INTO schema_items(kind, name, value) VALUES (?1, ?2, ?3)", params![kind, name, v.to_string()]).map_err(e)?;
            }
        }
    }
    if let Some(special) = doc.get("special").and_then(Value::as_object) {
        for (k, v) in special {
            tx.execute("INSERT INTO special(key, value) VALUES (?1, ?2)", params![k, v.to_string()]).map_err(e)?;
        }
    }

    // A collection with no entries must still exist (the read API answers 200 with an
    // empty list, not 404), so the shape of `data` is stored with every list emptied.
    if let Some(data) = doc.get("data") {
        tx.execute("INSERT INTO meta(key, value) VALUES (?1, ?2)", params![SHAPE_KEY, shape_of(data).to_string()]).map_err(e)?;
    }

    let mut count = 0usize;
    if let Some(data) = doc.get("data").and_then(Value::as_object) {
        let mut ins = tx.prepare("INSERT INTO entries(type, tenant, locale, seq, document_id, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)").map_err(e)?;
        for (plural, tenants) in data {
            for (tenant, locales) in tenants.as_object().ok_or("store: data.<type> is not an object")? {
                for (locale, rows) in locales.as_object().ok_or("store: data.<type>.<tenant> is not an object")? {
                    for (seq, row) in rows.as_array().ok_or("store: data.<type>.<tenant>.<locale> is not an array")?.iter().enumerate() {
                        ins.execute(params![plural, tenant, locale, seq as i64, row["documentId"].as_str(), row.to_string()]).map_err(e)?;
                        count += 1;
                    }
                }
            }
        }
    }
    tx.commit().map_err(e)?;
    Ok(count)
}

/// Rebuild the snapshot document from the database.
pub fn read_doc(conn: &Connection) -> Result<Value, String> {
    let v: i64 = conn.user_version().map_err(e)?;
    if !(OLDEST..=VERSION).contains(&v) { return Err(format!("store: unsupported database version {v} (expected {OLDEST} to {VERSION}); run `import` again")); }
    let parse = |s: String| -> Result<Value, String> { serde_json::from_str(&s).map_err(e) };

    let mut doc = Map::new();
    let mut st = conn.prepare("SELECT key, value FROM meta ORDER BY rowid").map_err(e)?;
    for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map_err(e)? {
        let (k, s) = r.map_err(e)?;
        doc.insert(k, parse(s)?);
    }

    let mut schema = Map::new();
    for kind in ["types", "components"] { schema.insert(kind.into(), Value::Object(Map::new())); }
    let mut st = conn.prepare("SELECT kind, name, value FROM schema_items ORDER BY rowid").map_err(e)?;
    for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))).map_err(e)? {
        let (kind, name, s) = r.map_err(e)?;
        if let Some(Value::Object(m)) = schema.get_mut(&kind) { m.insert(name, parse(s)?); }
    }
    doc.insert("schema".into(), Value::Object(schema));

    let mut special = Map::new();
    let mut st = conn.prepare("SELECT key, value FROM special ORDER BY rowid").map_err(e)?;
    for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map_err(e)? {
        let (k, s) = r.map_err(e)?;
        special.insert(k, parse(s)?);
    }
    doc.insert("special".into(), Value::Object(special));

    // data[type][tenant][locale] = rows in export order, starting from the stored shape so
    // collections, tenants and locales that have no entries are still there
    let mut data: Map<String, Value> = match doc.remove(SHAPE_KEY) {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    };
    let mut st = conn.prepare("SELECT type, tenant, locale, data FROM entries ORDER BY type, tenant, locale, seq").map_err(e)?;
    for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?))).map_err(e)? {
        let (plural, tenant, locale, s) = r.map_err(e)?;
        let by_tenant = data.entry(plural).or_insert_with(|| Value::Object(Map::new()));
        let by_locale = by_tenant.as_object_mut().unwrap().entry(tenant).or_insert_with(|| Value::Object(Map::new()));
        let rows = by_locale.as_object_mut().unwrap().entry(locale).or_insert_with(|| Value::Array(Vec::new()));
        rows.as_array_mut().unwrap().push(parse(s)?);
    }
    doc.insert("data".into(), Value::Object(data));
    Ok(Value::Object(doc))
}

/// Open the engine's database: a Postgres address (in its schema), or a SQLite file that must already be there.
fn open_existing(target: &str) -> Result<Connection, String> {
    let shown = db::redacted(target);
    if db::is_postgres_url(target) {
        let conn = Connection::open(target, SCHEMA).map_err(|x| format!("store: {shown}: {x}"))?;
        if !conn.has_table("meta").map_err(e)? { return Err(format!("store: no engine database in {shown}; run `import` first")); }
        return Ok(conn);
    }
    if !std::path::Path::new(target).exists() { return Err(format!("store: no database at {target}; run `import` first")); }
    Connection::open(target, SCHEMA).map_err(e)
}

/// Create a fresh database from a snapshot document: replaces any SQLite file at `target`, or every engine table in the
/// Postgres schema.
pub fn import(doc: &Value, target: &str) -> Result<usize, String> {
    let mut conn = if db::is_postgres_url(target) {
        let conn = Connection::open(target, SCHEMA).map_err(|x| format!("store: {}: {x}", db::redacted(target)))?;
        conn.execute_batch(&format!("DROP TABLE IF EXISTS {TABLES}")).map_err(e)?;
        conn
    } else {
        let _ = std::fs::remove_file(target);
        if let Some(dir) = std::path::Path::new(target).parent() { if !dir.as_os_str().is_empty() { std::fs::create_dir_all(dir).map_err(e)?; } }
        Connection::open(target, SCHEMA).map_err(e)?
    };
    write_doc(&mut conn, doc)
}

/// Load the snapshot document from the database (a SQLite file is opened read-only).
pub fn load(target: &str) -> Result<Value, String> {
    if db::is_postgres_url(target) {
        return read_doc(&open_existing(target)?);
    }
    if !std::path::Path::new(target).exists() { return Err(format!("store: no database at {target}; run `import` first")); }
    let conn = Connection::open_read_only(target).map_err(e)?;
    read_doc(&conn)
}

/// Open for writing; a version 1 database gets the R3 tables and becomes version 2.
pub fn open_rw(target: &str) -> Result<Connection, String> {
    let conn = open_existing(target)?;
    let v: i64 = conn.user_version().map_err(e)?;
    if !(OLDEST..=VERSION).contains(&v) { return Err(format!("store: unsupported database version {v}")); }
    conn.execute_batch(DDL2).map_err(e)?;
    crate::media::ensure(&conn).map_err(e)?;
    conn.set_user_version(VERSION).map_err(e)?;
    Ok(conn)
}

/// The engine's tables, empty, in a database that has none yet (where `copy-db` puts a SQLite store's rows).
pub fn create_tables(conn: &Connection) -> Result<(), String> {
    if conn.has_table("meta").map_err(e)? {
        return Err("store: the target already has the engine's tables".into());
    }
    conn.execute_batch(DDL).map_err(e)?;
    conn.execute_batch(DDL2).map_err(e)?;
    crate::media::ensure(conn).map_err(e)?;
    conn.set_user_version(VERSION).map_err(e)
}

/// Every draft: (type, tenant, locale, entry JSON).
pub fn load_drafts(conn: &Connection) -> Result<Vec<(String, String, String, Value)>, String> {
    let mut st = conn.prepare("SELECT type, tenant, locale, data FROM drafts ORDER BY rowid").map_err(e)?;
    let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?))).map_err(e)?;
    let mut out = Vec::new();
    for r in rows { let (a, b, c, d) = r.map_err(e)?; out.push((a, b, c, serde_json::from_str(&d).map_err(e)?)); }
    Ok(out)
}

/// Save a draft. A draft saved again is written anew (deleted, then inserted: what INSERT OR REPLACE does in SQLite), so it comes
/// last in `load_drafts`' order (the order the engine lists drafts in after a restart).
pub fn save_draft(conn: &Connection, plural: &str, tenant: &str, locale: &str, doc_id: &str, data: &Value) -> Result<(), String> {
    let tx = conn.transaction().map_err(e)?;
    tx.execute("DELETE FROM drafts WHERE type=?1 AND tenant=?2 AND locale=?3 AND document_id=?4", params![plural, tenant, locale, doc_id]).map_err(e)?;
    tx.execute("INSERT INTO drafts(type, tenant, locale, document_id, data) VALUES (?1,?2,?3,?4,?5)", params![plural, tenant, locale, doc_id, data.to_string()]).map_err(e)?;
    tx.commit().map_err(e)
}

pub fn delete_draft(conn: &Connection, plural: &str, tenant: &str, locale: &str, doc_id: &str) -> Result<(), String> {
    conn.execute("DELETE FROM drafts WHERE type=?1 AND tenant=?2 AND locale=?3 AND document_id=?4", params![plural, tenant, locale, doc_id]).map_err(e)?;
    Ok(())
}

/// Replace the published rows of one (type, tenant, locale) with `rows`.
pub fn rewrite_published(conn: &mut Connection, plural: &str, tenant: &str, locale: &str, rows: &[Value]) -> Result<(), String> {
    let tx = conn.transaction().map_err(e)?;
    tx.execute("DELETE FROM entries WHERE type=?1 AND tenant=?2 AND locale=?3", params![plural, tenant, locale]).map_err(e)?;
    for (seq, row) in rows.iter().enumerate() {
        tx.execute("INSERT INTO entries(type, tenant, locale, seq, document_id, data) VALUES (?1,?2,?3,?4,?5,?6)",
            params![plural, tenant, locale, seq as i64, row["documentId"].as_str(), row.to_string()]).map_err(e)?;
    }
    tx.commit().map_err(e)
}

pub fn add_token(conn: &Connection, hash: &str, tenant: &str, label: &str, now: &str) -> Result<(), String> {
    conn.execute("INSERT INTO tokens(hash, tenant, label, created_at) VALUES (?1,?2,?3,?4)", params![hash, tenant, label, now]).map_err(e)?;
    Ok(())
}

/// Every tenant that has a token: these are tenants of this engine even when the
/// imported snapshot never had content for them (a new tenant created through the write API).
pub fn token_tenants(conn: &Connection) -> Vec<String> {
    let Ok(mut st) = conn.prepare("SELECT DISTINCT tenant FROM tokens ORDER BY tenant") else { return vec![] };
    st.query_map([], |r| r.get::<_, String>(0)).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
}

/// Who an entry (`kind` its plural) or a file (`kind` "_media") was made for: their webx-control id (src/acting.rs), recorded as it
/// was made, for an author's "own".
pub fn set_owner(conn: &Connection, kind: &str, tenant: &str, id: &str, owner: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO owners(kind, tenant, id, owner) VALUES (?1,?2,?3,?4) ON CONFLICT(kind, tenant, id) DO UPDATE SET owner=?4",
        params![kind, tenant, id, owner],
    )
    .map(|_| ())
    .map_err(e)
}

pub fn owner_of(conn: &Connection, kind: &str, tenant: &str, id: &str) -> Option<String> {
    conn.query_row("SELECT owner FROM owners WHERE kind=?1 AND tenant=?2 AND id=?3", params![kind, tenant, id], |r| r.get(0)).ok()
}

/// Revokes a tenant's write tokens (C4 step 10): every one of them, or only those with `label`. Returns how many there were.
pub fn revoke_tokens(conn: &Connection, tenant: &str, label: Option<&str>) -> Result<usize, String> {
    match label {
        Some(l) => conn.execute("DELETE FROM tokens WHERE tenant=?1 AND label=?2", params![tenant, l]),
        None => conn.execute("DELETE FROM tokens WHERE tenant=?1", params![tenant]),
    }
    .map_err(e)
}

/// Tenant a token (by hash) may write to.
pub fn token_tenant(conn: &Connection, hash: &str) -> Option<String> {
    conn.query_row("SELECT tenant FROM tokens WHERE hash=?1", params![hash], |r| r.get(0)).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn doc() -> Value {
        json!({
            "format": 1, "defaultTenant": "acme", "tenants": ["acme", "hub"], "exportedAt": "2026-11-23T00:00:00Z", "source": "test",
            "schema": {"types": {"pages": {"attrs": {"cover": {"type": "media"}}}}, "components": {"block.hero": {"attrs": {}}}},
            "special": {"tenants/keys": {"data": [{"key": "acme"}]}, "tenants/resolve": {"acme": {"data": {"key": "acme"}}}},
            "data": {
                "pages": {"hub": {"th": [
                    {"id": 1, "documentId": "a", "slug": "home", "title": "บ้าน", "z": 1, "a": 2},
                    {"id": 2, "documentId": "b", "slug": "about"}
                ], "en": [{"id": 3, "documentId": "a", "slug": "home", "title": "Home"}]}},
                "faqs": {"acme": {"th": [{"id": 9, "documentId": "q", "question": "?"}]}},
                "datasets": {"acme": {"th": [], "en": []}},
                "galleries": {}
            }
        })
    }

    #[test]
    fn round_trip_keeps_the_document_and_the_key_order() {
        let mut conn = crate::db::test_db();
        let n = write_doc(&mut conn, &doc()).unwrap();
        assert_eq!(n, 4);
        let back = read_doc(&conn).unwrap();
        assert_eq!(back, doc());
        // an entry's own key order is what makes builds byte-identical
        assert_eq!(
            serde_json::to_string(&back["data"]["pages"]["hub"]["th"][0]).unwrap(),
            serde_json::to_string(&doc()["data"]["pages"]["hub"]["th"][0]).unwrap()
        );
    }

    #[test]
    fn empty_collections_survive_the_round_trip() {
        // the read API answers 200 with an empty list for these, never 404
        let mut conn = crate::db::test_db();
        write_doc(&mut conn, &doc()).unwrap();
        let back = read_doc(&conn).unwrap();
        assert_eq!(back["data"]["datasets"], json!({"acme": {"th": [], "en": []}}));
        assert_eq!(back["data"]["galleries"], json!({}));
        assert!(back.get(SHAPE_KEY).is_none(), "the shape row is not a document key");
    }

    #[test]
    fn entries_keep_export_order() {
        let mut conn = crate::db::test_db();
        write_doc(&mut conn, &doc()).unwrap();
        let back = read_doc(&conn).unwrap();
        let slugs: Vec<&str> = back["data"]["pages"]["hub"]["th"].as_array().unwrap().iter().map(|r| r["slug"].as_str().unwrap()).collect();
        assert_eq!(slugs, ["home", "about"]);
    }

    #[test]
    fn a_tenant_s_tokens_are_revoked_all_or_by_label() {
        let conn = crate::db::test_db();
        conn.execute_batch(DDL2).unwrap();
        add_token(&conn, "h1", "acme", "studio", "t").unwrap();
        add_token(&conn, "h2", "acme", "old", "t").unwrap();
        add_token(&conn, "h3", "initech", "studio", "t").unwrap();
        assert_eq!(revoke_tokens(&conn, "acme", Some("old")).unwrap(), 1);
        assert_eq!(token_tenant(&conn, "h2"), None, "a revoked token writes nothing");
        assert_eq!(token_tenant(&conn, "h1").as_deref(), Some("acme"), "another label of the tenant still works");
        assert_eq!(revoke_tokens(&conn, "acme", None).unwrap(), 1);
        assert_eq!(token_tenant(&conn, "h1"), None);
        assert_eq!(token_tenant(&conn, "h3").as_deref(), Some("initech"), "another tenant's is untouched");
    }

    #[test]
    fn a_database_from_another_version_is_refused() {
        let mut conn = crate::db::test_db();
        write_doc(&mut conn, &doc()).unwrap();
        conn.set_user_version(99).unwrap();
        assert!(read_doc(&conn).unwrap_err().contains("unsupported database version 99"));
    }

    /// With a Postgres given (CI): a SQLite store copied over reads back as the same document, drafts in their order.
    #[test]
    fn a_sqlite_store_copies_into_postgres() {
        let Some(to) = crate::db::test_connection() else { return };
        let mut from = crate::db::Connection::open_in_memory().unwrap();
        write_doc(&mut from, &doc()).unwrap();
        save_draft(&from, "pages", "hub", "th", "b", &serde_json::json!({"documentId": "b", "slug": "b2"})).unwrap();
        save_draft(&from, "pages", "hub", "th", "a", &serde_json::json!({"documentId": "a", "slug": "a2"})).unwrap();
        create_tables(&to).unwrap();
        crate::db::copy(&from, &to).unwrap();
        assert_eq!(read_doc(&to).unwrap(), doc());
        let ids: Vec<String> = load_drafts(&to).unwrap().into_iter().map(|d| d.3["documentId"].as_str().unwrap().to_string()).collect();
        assert_eq!(ids, ["b", "a"], "drafts keep the order they were saved in");
        assert!(create_tables(&to).is_err(), "tables are made only where there are none");
    }

    #[test]
    fn import_then_load_through_a_file() {
        let path = std::env::temp_dir().join(format!("webx-store-test-{}.db", std::process::id()));
        let p = path.to_str().unwrap();
        assert_eq!(import(&doc(), p).unwrap(), 4);
        assert_eq!(load(p).unwrap(), doc());
        assert_eq!(import(&doc(), p).unwrap(), 4, "importing again replaces the database");
        let _ = std::fs::remove_file(&path);
    }
}
