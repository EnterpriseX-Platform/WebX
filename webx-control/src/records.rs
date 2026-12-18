//! Bookkeeping records (docs/target-architecture.md, track C3): the small typed
//! collections Studio's governance keeps about a workspace, such as custom roles,
//! page templates, page versions, reviews and releases. Each is a set of JSON documents in one
//! table, addressed by collection and `documentId`. Unlike the audit log they
//! can be changed and deleted. Rows come back in the shape Strapi gives them,
//! so governance reads and writes them unchanged.
//!
//! Only collections named in `COLLECTIONS` exist: a collection moves here by being
//! added to that list and switched on in Studio, one at a time.
use crate::db::{params_from_iter, Connection, Dialect, OptionalExtension, Value as Sql};
use serde_json::{json, Map, Value};

pub const DDL: &str = "
CREATE TABLE IF NOT EXISTS records(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  collection TEXT NOT NULL,
  document_id TEXT NOT NULL UNIQUE,
  tenant_key TEXT,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS records_collection_tenant ON records(collection, tenant_key);
";
/// A reference number (a complaint's or an application's) names one row of its collection: a visitor tracks by it. The
/// index is on the expression `find_by_ref` asks for, which differs between the two databases (`ref_sql`).
const REF_INDEX: &str = "CREATE UNIQUE INDEX IF NOT EXISTS records_ref ON records(collection, {ref}) WHERE {ref} IS NOT NULL";

/// The table and its indexes.
pub fn init(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(DDL).map_err(e)?;
    conn.execute_batch(&REF_INDEX.replace("{ref}", &ref_sql(conn.dialect()))).map_err(e)
}

/// A row's reference number: `json_extract(data, '$.ref')` in SQLite (the indexed expression since the table began), the same
/// text through `webx_json_text` in Postgres (db.rs).
fn ref_sql(d: Dialect) -> String {
    match d {
        Dialect::Sqlite => "json_extract(data, '$.ref')".into(),
        Dialect::Postgres => "webx_json_text(data, 'ref')".into(),
    }
}

/// The collections served here, by the route name Studio uses (the content type's singular name). The last three are C3's rest
/// (2026-12-01): field policies (read by Strapi too, `GET /engine/field-policies`), the public sites' menu items (read by them,
/// `GET /api/menu-items`) and the workspaces' own records; Studio holds each here once its operator names it in WEBX_CONTROL_HOLDS.
pub const COLLECTIONS: [&str; 14] = ["custom-role", "page-template", "page-version", "consent-log", "complaint", "application", "registration", "contact-message", "agent-thread", "review", "release", "field-policy", "menu-item", "tenant"];

fn e<E: std::fmt::Display>(x: E) -> String {
    x.to_string()
}
pub fn known(collection: &str) -> bool {
    COLLECTIONS.contains(&collection)
}

/// fields kept in their own columns, not in the data document
const RESERVED: [&str; 4] = ["id", "documentId", "createdAt", "updatedAt"];

/// The mark on a row copied here from an engine that still keeps its own copy (`"engineCopy": "strapi"`), so a reader that counts
/// the engine's table and this one side by side (Strapi's analytics and its form export, Studio's cookie-consent list while the
/// engine is still read) can leave the copy out: each row counted once whichever side holds it, before WEBX_CONTROL_OWNS=1, after
/// it (the engine's tables then frozen copies) and after a rollback. Only an import sets it and only `set_engine_copy` changes it
/// (a migration's `--move` takes it off before deleting the engine's row); a create drops it and an update keeps what the row had.
pub const ENGINE_COPY: &str = "engineCopy";
/// The engines a row may be marked a copy of.
pub const COPY_ENGINES: [&str; 1] = ["strapi"];

fn engine_copy_of(v: &Value) -> Result<Option<String>, String> {
    match v.get(ENGINE_COPY) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if COPY_ENGINES.contains(&s.as_str()) => Ok(Some(s.clone())),
        _ => Err(format!("{ENGINE_COPY} is one of {} or absent", COPY_ENGINES.join(", "))),
    }
}

fn field_ok(f: &str) -> bool {
    !f.is_empty() && f.len() <= 64 && f.chars().next().unwrap().is_ascii_alphabetic() && f.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// A field in SQL: a column, or a path into the data document. `text` is its value as text, `real` as a number, and `order`
/// what it sorts by (`{dir}` and `{nulls}` filled in, or the direction appended), each as SQLite gives them: a field of the
/// document sorts as json_extract's value does there (empty, then numbers, then text, byte by byte). Postgres gets the same
/// through db.rs's functions.
struct Field {
    text: String,
    real: String,
    order: Vec<String>,
}

fn expr(d: Dialect, field: &str) -> Result<Field, String> {
    let column = match field {
        "id" => Some("id"),
        "documentId" => Some("document_id"),
        "tenantKey" => Some("tenant_key"),
        "createdAt" => Some("created_at"),
        "updatedAt" => Some("updated_at"),
        f if field_ok(f) => None,
        f => return Err(format!("unsupported field {f}")),
    };
    Ok(match (d, column) {
        (Dialect::Sqlite, Some(c)) => Field { text: format!("CAST({c} AS TEXT)"), real: format!("CAST({c} AS REAL)"), order: vec![c.to_string()] },
        (Dialect::Sqlite, None) => {
            let x = format!("json_extract(data, '$.{field}')");
            Field { text: format!("CAST({x} AS TEXT)"), real: format!("CAST({x} AS REAL)"), order: vec![x] }
        }
        // a column's text sorts byte by byte already (COLLATE "C"); empty first, as in SQLite
        (Dialect::Postgres, Some(c)) => Field { text: format!("CAST({c} AS TEXT)"), real: format!("webx_real(CAST({c} AS TEXT))"), order: vec![format!("{c} {{dir}} NULLS {{nulls}}")] },
        (Dialect::Postgres, None) => {
            let t = format!("webx_json_text(data, '{field}')");
            Field {
                text: format!("({t} COLLATE \"C\")"),
                real: format!("webx_real({t})"),
                order: vec![format!("webx_json_rank(data, '{field}')"), format!("webx_json_num(data, '{field}')"), format!("{t} COLLATE \"C\"")],
            }
        }
    })
}

fn row_json(r: &crate::db::Row) -> crate::db::Result<Value> {
    let data: String = r.get(3)?;
    let mut o = match serde_json::from_str::<Value>(&data) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    };
    let mut out = Map::new();
    out.insert("id".into(), json!(r.get::<_, i64>(0)?));
    out.insert("documentId".into(), json!(r.get::<_, String>(1)?));
    if let Some(t) = r.get::<_, Option<String>>(2)? {
        o.insert("tenantKey".into(), json!(t));
    }
    out.extend(o);
    out.insert("createdAt".into(), json!(r.get::<_, String>(4)?));
    out.insert("updatedAt".into(), json!(r.get::<_, String>(5)?));
    Ok(Value::Object(out))
}
const COLS: &str = "id, document_id, tenant_key, data, created_at, updated_at";

pub fn new_document_id() -> String {
    crate::audit::new_document_id()
}

fn payload(v: &Value) -> Result<Map<String, Value>, String> {
    let mut m = v.as_object().ok_or("a record is an object")?.clone();
    for k in RESERVED {
        m.remove(k);
    }
    Ok(m)
}
fn tenant_of(m: &Map<String, Value>) -> Result<Option<String>, String> {
    match m.get("tenantKey") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err("tenantKey must be a string".into()),
    }
}

pub fn create(conn: &Connection, collection: &str, v: &Value, now: &str) -> Result<Value, String> {
    let mut m = payload(v)?;
    let tenant = tenant_of(&m)?;
    m.remove("tenantKey");
    // a new row is this service's own, never a copy (only an import marks one)
    m.remove(ENGINE_COPY);
    let doc = new_document_id();
    conn.execute(
        "INSERT INTO records(collection, document_id, tenant_key, data, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?5)",
        crate::params![collection, doc, tenant, Value::Object(m).to_string(), now],
    )
    .map_err(e)?;
    get(conn, collection, &doc)?.ok_or_else(|| "record vanished".to_string())
}

/// A migration: the row keeps its own documentId and times. Returns false when it is already there.
pub fn import(conn: &Connection, collection: &str, v: &Value, now: &str) -> Result<bool, String> {
    let doc = v.get("documentId").and_then(Value::as_str).filter(|d| !d.is_empty()).ok_or("an imported record needs its documentId")?;
    if get(conn, collection, doc)?.is_some() || conn.query_row("SELECT 1 FROM records WHERE document_id=?1", [doc], |_| Ok(())).is_ok() {
        return Ok(false);
    }
    let mut m = payload(v)?;
    let tenant = tenant_of(&m)?;
    m.remove("tenantKey");
    match engine_copy_of(v)? {
        Some(engine) => { m.insert(ENGINE_COPY.into(), json!(engine)); }
        None => { m.remove(ENGINE_COPY); }
    }
    let created = v.get("createdAt").and_then(Value::as_str).unwrap_or(now);
    let updated = v.get("updatedAt").and_then(Value::as_str).unwrap_or(created);
    conn.execute(
        "INSERT INTO records(collection, document_id, tenant_key, data, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6)",
        crate::params![collection, doc, tenant, Value::Object(m).to_string(), created, updated],
    )
    .map_err(e)?;
    Ok(true)
}

pub fn get(conn: &Connection, collection: &str, document_id: &str) -> Result<Option<Value>, String> {
    let mut st = conn.prepare(&format!("SELECT {COLS} FROM records WHERE collection=?1 AND document_id=?2")).map_err(e)?;
    let mut rows = st.query_map([collection, document_id], row_json).map_err(e)?;
    rows.next().transpose().map_err(e)
}

/// Merge `v`'s fields into the record (as Strapi's update does); null clears a field. Whether the row is an engine's copy is not
/// the caller's to change (`set_engine_copy` is).
pub fn update(conn: &Connection, collection: &str, document_id: &str, v: &Value, now: &str) -> Result<Option<Value>, String> {
    let Some(cur) = get(conn, collection, document_id)? else { return Ok(None) };
    let mut patch = payload(v)?;
    patch.remove(ENGINE_COPY);
    let mut m = payload(&cur)?;
    for (k, val) in patch {
        m.insert(k, val);
    }
    let tenant = tenant_of(&m)?;
    m.remove("tenantKey");
    conn.execute(
        "UPDATE records SET tenant_key=?1, data=?2, updated_at=?3 WHERE collection=?4 AND document_id=?5",
        crate::params![tenant, Value::Object(m).to_string(), now, collection, document_id],
    )
    .map_err(e)?;
    get(conn, collection, document_id)
}

/// Mark a row as a copy of `engine`'s row, or (None) as this service's own, without touching anything else of it (its
/// `updatedAt` included: the row did not change). False when there is no such row.
pub fn set_engine_copy(conn: &Connection, collection: &str, document_id: &str, engine: Option<&str>) -> Result<bool, String> {
    if engine.is_some_and(|x| !COPY_ENGINES.contains(&x)) {
        return Err(format!("{ENGINE_COPY} is one of {}", COPY_ENGINES.join(", ")));
    }
    let data: Option<String> = conn.query_row("SELECT data FROM records WHERE collection=?1 AND document_id=?2", [collection, document_id], |r| r.get(0)).optional().map_err(e)?;
    let Some(data) = data else { return Ok(false) };
    let mut m = match serde_json::from_str::<Value>(&data) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    };
    match engine {
        Some(x) => { m.insert(ENGINE_COPY.into(), json!(x)); }
        None => { m.remove(ENGINE_COPY); }
    }
    conn.execute("UPDATE records SET data=?1 WHERE collection=?2 AND document_id=?3", crate::params![Value::Object(m).to_string(), collection, document_id]).map_err(e)?;
    Ok(true)
}

pub fn remove(conn: &Connection, collection: &str, document_id: &str) -> Result<bool, String> {
    Ok(conn.execute("DELETE FROM records WHERE collection=?1 AND document_id=?2", [collection, document_id]).map_err(e)? > 0)
}

/// The row of a collection with this reference number (`json_extract(data, '$.ref')`, the indexed expression) in this workspace.
pub fn find_by_ref(conn: &Connection, collection: &str, tenant_key: &str, reference: &str) -> Result<Option<Value>, String> {
    let mut st = conn.prepare(&format!("SELECT {COLS} FROM records WHERE collection=?1 AND {}=?2 AND tenant_key=?3", ref_sql(conn.dialect()))).map_err(e)?;
    let mut rows = st.query_map([collection, reference, tenant_key], row_json).map_err(e)?;
    rows.next().transpose().map_err(e)
}

pub struct Filter {
    pub field: String,
    pub op: String,
    pub value: String,
}

/// Every row of a collection that matches (`filters()` is asked for the filters of each page), by id, read a page of 500 at a time to
/// the end. For the collections that are read whole by what applies them (field policies), where the first page was all that was read
/// and a row past the 500th held nobody. 20,000 rows is the most it reads.
pub fn list_all(conn: &Connection, collection: &str, filters: impl Fn() -> Vec<Filter>) -> Result<Vec<Value>, String> {
    const PAGE: usize = 500;
    const MOST: usize = 40;
    let mut out: Vec<Value> = Vec::new();
    for page in 1..=MOST {
        let q = Query { filters: filters(), sort: Some(("id".into(), false)), page, page_size: PAGE };
        let (rows, total) = list(conn, collection, &q)?;
        let got = rows.len();
        out.extend(rows);
        if got < PAGE || out.len() >= total {
            break;
        }
    }
    Ok(out)
}

/// The longest key asked about (what Strapi's `uid` type allows).
const MOST_KEY_CHARS: usize = 256;

/// Whether a text can stand for a workspace's key in a question about its rows: not empty, not longer than a `uid` and with no
/// control character in it. The key is only ever a value the rows are looked up by (a bound parameter, never part of the query), so
/// that is all it needs: a workspace the public sign-up made has up to 40 characters and may carry Thai letters, and an operator
/// types any key. The narrow rule (identity::valid_tenant, 2 to 32 characters of a-z, 0-9 and `-`) is for what is signed with a key.
pub fn plausible_workspace_key(key: &str) -> bool {
    !key.is_empty() && key.chars().count() <= MOST_KEY_CHARS && !key.chars().any(char::is_control)
}

/// A workspace's rows of a collection and the shared ones, those that name no workspace (no key, or an empty one), by id: what holds
/// a workspace's people when the rows of other workspaces do not (field policies, 15 Dec 2026).
pub fn list_for_workspace_and_shared(conn: &Connection, collection: &str, tenant_key: &str) -> Result<Vec<Value>, String> {
    let on = |op: &str, value: &str| {
        let (op, value) = (op.to_string(), value.to_string());
        move || vec![Filter { field: "tenantKey".into(), op: op.clone(), value: value.clone() }]
    };
    let mut rows = list_all(conn, collection, on("eq", tenant_key))?;
    rows.extend(list_all(conn, collection, on("null", ""))?);
    rows.extend(list_all(conn, collection, on("eq", ""))?);
    rows.sort_by_key(|r| r["id"].as_i64().unwrap_or(0));
    Ok(rows)
}
pub struct Query {
    pub filters: Vec<Filter>,
    pub sort: Option<(String, bool)>,
    pub page: usize,
    pub page_size: usize,
}

fn like(s: &str) -> String {
    format!("%{}%", s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"))
}

pub fn list(conn: &Connection, collection: &str, q: &Query) -> Result<(Vec<Value>, usize), String> {
    let mut wh = vec!["collection = ?".to_string()];
    let mut args: Vec<Sql> = vec![Sql::Text(collection.to_string())];
    let d = conn.dialect();
    // SQLite's LIKE ignores the case of ASCII letters; in Postgres that is ILIKE
    let like_op = if d == Dialect::Postgres { "ILIKE" } else { "LIKE" };
    for f in &q.filters {
        let x = expr(d, &f.field)?;
        let num = f.value.parse::<f64>().ok();
        let t = &x.text;
        match f.op.as_str() {
            "eq" => { wh.push(format!("{t} = ?")); args.push(Sql::Text(f.value.clone())); }
            "ne" => { wh.push(format!("({t} IS NULL OR {t} <> ?)")); args.push(Sql::Text(f.value.clone())); }
            "contains" => { wh.push(format!("{t} {like_op} ? ESCAPE '\\'")); args.push(Sql::Text(like(&f.value))); }
            op @ ("gte" | "lte") => {
                let sym = if op == "gte" { ">=" } else { "<=" };
                // ordering a number: 9 comes before 10; dates and ids order as text
                match num {
                    Some(n) if f.field != "documentId" && f.field != "createdAt" && f.field != "updatedAt" => { wh.push(format!("{} {sym} ?", x.real)); args.push(Sql::Real(n)); }
                    _ => { wh.push(format!("{t} {sym} ?")); args.push(Sql::Text(f.value.clone())); }
                }
            }
            // whether a field has a value at all (C3: a menu item is published when it has a publishedAt), as Strapi's $notNull/$null
            "notNull" => wh.push(format!("{t} IS NOT NULL")),
            "null" => wh.push(format!("{t} IS NULL")),
            other => return Err(format!("unsupported filter operator {other}")),
        }
    }
    let where_sql = format!(" WHERE {}", wh.join(" AND "));
    let total: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM records{where_sql}"), params_from_iter(args.iter()), |r| r.get(0)).map_err(e)?;
    let (sf, desc) = q.sort.clone().unwrap_or(("id".into(), false));
    let dir = if desc { "DESC" } else { "ASC" };
    let nulls = if desc { "LAST" } else { "FIRST" };
    let order = expr(d, &sf)?.order.iter().map(|o| if o.contains("{dir}") { o.replace("{dir}", dir).replace("{nulls}", nulls) } else { format!("{o} {dir}") }).collect::<Vec<_>>().join(", ");
    let sql = format!("SELECT {COLS} FROM records{where_sql} ORDER BY {order}, id {dir} LIMIT ? OFFSET ?");
    args.push(Sql::Integer(q.page_size as i64));
    args.push(Sql::Integer(((q.page - 1) * q.page_size) as i64));
    let mut st = conn.prepare(&sql).map_err(e)?;
    let rows = st.query_map(params_from_iter(args.iter()), row_json).map_err(e)?;
    let mut out = Vec::new();
    for r in rows { out.push(r.map_err(e)?); }
    Ok((out, total as usize))
}

/// What a count is of: one workspace (or all), a creation window `[from, before)` (times as `jobs::iso` writes them), and
/// optionally without the rows that are copies of an engine's own (`except_copies_of`, see ENGINE_COPY): what a reader that counts
/// that engine's table next to this one asks for.
#[derive(Default, Clone, Copy)]
pub struct Scope<'a> {
    pub tenant: Option<&'a str>,
    pub from: Option<&'a str>,
    pub before: Option<&'a str>,
    pub except_copies_of: Option<&'a str>,
}

fn scoped(d: Dialect, collection: &str, s: &Scope) -> Result<(Vec<String>, Vec<Sql>), String> {
    let mut wh = vec!["collection = ?".to_string()];
    let mut args: Vec<Sql> = vec![Sql::Text(collection.to_string())];
    if let Some(t) = s.tenant { wh.push("tenant_key = ?".into()); args.push(Sql::Text(t.into())); }
    if let Some(f) = s.from { wh.push("created_at >= ?".into()); args.push(Sql::Text(f.into())); }
    if let Some(b) = s.before { wh.push("created_at < ?".into()); args.push(Sql::Text(b.into())); }
    if let Some(engine) = s.except_copies_of {
        let t = expr(d, ENGINE_COPY)?.text;
        wh.push(format!("({t} IS NULL OR {t} <> ?)"));
        args.push(Sql::Text(engine.into()));
    }
    Ok((wh, args))
}

/// How many rows a collection has inside a scope.
pub fn count(conn: &Connection, collection: &str, scope: &Scope) -> Result<usize, String> {
    let (wh, args) = scoped(conn.dialect(), collection, scope)?;
    let n: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM records WHERE {}", wh.join(" AND ")), params_from_iter(args.iter()), |r| r.get(0)).map_err(e)?;
    Ok(n as usize)
}

/// How many rows of a collection hold each value of one field (its text; None where the field is absent), inside a scope: the
/// numbers behind an analytics screen without reading every row.
pub fn count_by(conn: &Connection, collection: &str, field: &str, scope: &Scope) -> Result<Vec<(Option<String>, usize)>, String> {
    let x = expr(conn.dialect(), field)?.text;
    let (wh, args) = scoped(conn.dialect(), collection, scope)?;
    let sql = format!("SELECT {x}, COUNT(*) FROM records WHERE {} GROUP BY 1", wh.join(" AND "));
    let mut st = conn.prepare(&sql).map_err(e)?;
    let rows = st.query_map(params_from_iter(args.iter()), |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)? as usize))).map_err(e)?;
    let mut out = Vec::new();
    for r in rows { out.push(r.map_err(e)?); }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: &str = "2026-11-24T10:00:00.000Z";
    fn db() -> Connection {
        let c = crate::db::test_db();
        init(&c).unwrap();
        c
    }
    fn q(filters: &[(&str, &str, &str)]) -> Query {
        Query { filters: filters.iter().map(|(f, o, v)| Filter { field: f.to_string(), op: o.to_string(), value: v.to_string() }).collect(), sort: None, page: 1, page_size: 25 }
    }

    #[test]
    fn a_workspace_reads_its_rows_and_the_shared_ones_and_a_table_is_read_to_its_end() {
        let c = db();
        let mk = |key: Option<&str>, role: &str| {
            let mut v = json!({"role": role, "contentType": "api::article.article", "hidden": ["seo"]});
            if let Some(k) = key {
                v["tenantKey"] = json!(k);
            }
            create(&c, "field-policy", &v, NOW).unwrap();
        };
        mk(Some("acme"), "Editor");
        mk(Some("globex"), "Editor");
        mk(None, "Author");
        mk(Some(""), "Viewer");
        mk(Some("acme"), "Author");
        // another collection's rows with the same keys are not field policies
        create(&c, "menu-item", &json!({"tenantKey": "acme", "label": "x"}), NOW).unwrap();
        let roles = |rows: Vec<Value>| rows.iter().map(|r| r["role"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        // by id: the workspace's own, the one that names no key, the one whose key is empty
        assert_eq!(roles(list_for_workspace_and_shared(&c, "field-policy", "acme").unwrap()), ["Editor", "Author", "Viewer", "Author"]);
        assert_eq!(roles(list_for_workspace_and_shared(&c, "field-policy", "globex").unwrap()), ["Editor", "Author", "Viewer"]);
        assert_eq!(roles(list_for_workspace_and_shared(&c, "field-policy", "initech").unwrap()), ["Author", "Viewer"], "a workspace with none of its own is held to the platform's");
        assert_eq!(list_all(&c, "field-policy", Vec::new).unwrap().len(), 5, "no workspace named: every row");

        // more rows than a page: all of them, in order, once each
        let c = db();
        for i in 0..1600 {
            let key = if i % 3 == 0 { json!("acme") } else if i % 3 == 1 { json!(null) } else { json!("globex") };
            create(&c, "field-policy", &json!({"role": "Editor", "contentType": format!("api::t{i}.t{i}"), "tenantKey": key}), NOW).unwrap();
        }
        let ids = |rows: &[Value]| rows.iter().map(|r| r["id"].as_i64().unwrap()).collect::<Vec<_>>();
        let all = list_all(&c, "field-policy", Vec::new).unwrap();
        assert_eq!(all.len(), 1600);
        assert!(ids(&all).windows(2).all(|w| w[0] < w[1]), "by id, none twice");
        let acme = list_for_workspace_and_shared(&c, "field-policy", "acme").unwrap();
        assert_eq!(acme.len(), 534 + 533, "acme's 534 and the 533 that name no workspace, each more than a page");
        assert!(ids(&acme).windows(2).all(|w| w[0] < w[1]));
        assert!(acme.iter().all(|r| r.get("tenantKey").map_or(true, |k| k == "acme")), "none of globex's");
    }

    #[test]
    fn c3_s_collections_and_a_field_with_a_value_or_none() {
        assert!(known("field-policy") && known("menu-item") && known("tenant"));
        let c = db();
        create(&c, "menu-item", &json!({"tenantKey": "acme", "label": "live", "order": 1, "publishedAt": NOW}), NOW).unwrap();
        create(&c, "menu-item", &json!({"tenantKey": "acme", "label": "draft", "order": 2}), NOW).unwrap();
        create(&c, "menu-item", &json!({"tenantKey": "acme", "label": "unpublished", "order": 3, "publishedAt": null}), NOW).unwrap();
        let (live, n) = list(&c, "menu-item", &q(&[("publishedAt", "notNull", "")])).unwrap();
        assert_eq!((n, live[0]["label"].as_str()), (1, Some("live")));
        assert_eq!(list(&c, "menu-item", &q(&[("publishedAt", "null", "")])).unwrap().1, 2, "absent and null alike");
    }

    #[test]
    fn a_record_round_trips_in_strapis_shape() {
        let c = db();
        let r = create(&c, "custom-role", &json!({"tenantKey": "acme", "roleKey": "editor-lite", "name": "Lite", "permissions": {"a": [1, 2]}, "id": 99, "documentId": "x"}), NOW).unwrap();
        assert_eq!(r["tenantKey"], "acme");
        assert_eq!(r["permissions"], json!({"a": [1, 2]}));
        assert_eq!(r["createdAt"], NOW);
        assert_ne!(r["documentId"], "x", "callers cannot choose ids");
        assert!(r["id"].as_i64().unwrap() >= 1);
        assert_eq!(get(&c, "custom-role", r["documentId"].as_str().unwrap()).unwrap().unwrap(), r);
    }

    #[test]
    fn an_import_keeps_ids_and_times_and_can_run_again() {
        let c = db();
        let row = json!({"documentId": "abc", "tenantKey": "acme", "name": "N", "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-02-01T00:00:00.000Z", "id": 7});
        assert!(import(&c, "page-template", &row, NOW).unwrap());
        assert!(!import(&c, "page-template", &row, NOW).unwrap(), "already there");
        let got = get(&c, "page-template", "abc").unwrap().unwrap();
        assert_eq!((got["createdAt"].clone(), got["updatedAt"].clone(), got["name"].clone()), (json!("2026-01-01T00:00:00.000Z"), json!("2026-02-01T00:00:00.000Z"), json!("N")));
        assert!(import(&c, "page-template", &json!({"name": "no id"}), NOW).is_err());
    }

    #[test]
    fn update_merges_and_null_clears() {
        let c = db();
        let r = create(&c, "page-template", &json!({"tenantKey": "acme", "key": "t1", "name": "A", "description": "d"}), NOW).unwrap();
        let id = r["documentId"].as_str().unwrap();
        let u = update(&c, "page-template", id, &json!({"name": "B", "description": null}), "2026-11-24T11:00:00.000Z").unwrap().unwrap();
        assert_eq!((u["name"].clone(), u["key"].clone(), u["description"].clone()), (json!("B"), json!("t1"), Value::Null));
        assert_eq!((u["createdAt"].clone(), u["updatedAt"].clone()), (json!(NOW), json!("2026-11-24T11:00:00.000Z")));
        assert!(update(&c, "page-template", "nope", &json!({}), NOW).unwrap().is_none());
    }

    #[test]
    fn collections_do_not_see_each_other_and_delete_works() {
        let c = db();
        let a = create(&c, "custom-role", &json!({"tenantKey": "acme", "name": "x"}), NOW).unwrap();
        create(&c, "page-version", &json!({"tenantKey": "acme", "label": "v1"}), NOW).unwrap();
        assert_eq!(list(&c, "custom-role", &q(&[])).unwrap().1, 1);
        assert!(get(&c, "page-version", a["documentId"].as_str().unwrap()).unwrap().is_none());
        assert!(remove(&c, "custom-role", a["documentId"].as_str().unwrap()).unwrap());
        assert!(!remove(&c, "custom-role", a["documentId"].as_str().unwrap()).unwrap());
        assert_eq!(list(&c, "custom-role", &q(&[])).unwrap().1, 0);
    }

    #[test]
    fn reviews_and_releases_keep_their_json_and_filter_by_workspace_and_stage() {
        let c = db();
        let items = json!([{"contentType": "api::article.article", "documentRef": "a1", "title": "T"}]);
        let r = create(&c, "release", &json!({"tenantKey": "acme", "name": "R1", "state": "scheduled", "scheduledAt": "2026-11-25T01:00:00.000Z", "items": items}), NOW).unwrap();
        assert_eq!(r["items"], items, "a release's items come back as they went in");
        create(&c, "release", &json!({"tenantKey": "acme", "name": "R2", "state": "done"}), NOW).unwrap();
        create(&c, "release", &json!({"tenantKey": "initech", "name": "R3", "state": "scheduled"}), NOW).unwrap();
        create(&c, "review", &json!({"tenantKey": "acme", "documentRef": "a1", "contentType": "api::article.article", "stage": "in_review", "history": [{"to": "in_review"}]}), NOW).unwrap();
        // the releases of a workspace that are still open (the entry editor's list), and the scheduler's query across workspaces
        assert_eq!(list(&c, "release", &q(&[("tenantKey", "eq", "acme"), ("state", "ne", "done")])).unwrap().1, 1);
        assert_eq!(list(&c, "release", &q(&[("state", "eq", "scheduled")])).unwrap().1, 2);
        // the publish gate's lookup: the review of one entry, in its own workspace only
        assert_eq!(list(&c, "review", &q(&[("documentRef", "eq", "a1"), ("contentType", "eq", "api::article.article")])).unwrap().1, 1);
        assert_eq!(list(&c, "review", &q(&[("documentRef", "eq", "a1"), ("tenantKey", "eq", "initech")])).unwrap().1, 0);
        // a row with no workspace is nobody's: a workspace filter never matches it
        create(&c, "review", &json!({"documentRef": "a2", "stage": "in_review"}), NOW).unwrap();
        assert_eq!(list(&c, "review", &q(&[("documentRef", "eq", "a2"), ("tenantKey", "eq", "acme")])).unwrap().1, 0);
        assert_eq!(list(&c, "review", &q(&[("documentRef", "eq", "a2")])).unwrap().1, 1);
        assert!(known("review") && known("release"));
    }

    #[test]
    fn filters_on_columns_and_on_fields_of_the_document() {
        let c = db();
        create(&c, "page-version", &json!({"tenantKey": "acme", "documentRef": "p1", "label": "first", "n": 9}), NOW).unwrap();
        create(&c, "page-version", &json!({"tenantKey": "acme", "documentRef": "p2", "label": "second", "n": 10}), NOW).unwrap();
        create(&c, "page-version", &json!({"tenantKey": "initech", "documentRef": "p1", "label": "third", "n": 11}), NOW).unwrap();
        assert_eq!(list(&c, "page-version", &q(&[("tenantKey", "eq", "acme")])).unwrap().1, 2);
        assert_eq!(list(&c, "page-version", &q(&[("tenantKey", "eq", "acme"), ("documentRef", "eq", "p1")])).unwrap().1, 1);
        assert_eq!(list(&c, "page-version", &q(&[("label", "contains", "ir")])).unwrap().1, 2);
        assert_eq!(list(&c, "page-version", &q(&[("tenantKey", "ne", "acme")])).unwrap().1, 1);
        assert_eq!(list(&c, "page-version", &q(&[("n", "gte", "10")])).unwrap().1, 2, "numbers order as numbers");
        assert!(list(&c, "page-version", &q(&[("tenant.key", "eq", "x")])).is_err(), "no relation paths");
        assert!(list(&c, "page-version", &q(&[("a'); DROP TABLE records;--", "eq", "x")])).is_err());
    }

    #[test]
    fn a_reference_number_finds_its_row_in_its_workspace_and_is_unique_in_its_collection() {
        let c = db();
        create(&c, "complaint", &json!({"tenantKey": "initech", "ref": "REF-CMP-2569-111111", "subject": "mine"}), NOW).unwrap();
        create(&c, "application", &json!({"tenantKey": "initech", "ref": "REF-CMP-2569-111111"}), NOW).unwrap();
        assert_eq!(find_by_ref(&c, "complaint", "initech", "REF-CMP-2569-111111").unwrap().unwrap()["subject"], "mine");
        assert!(find_by_ref(&c, "complaint", "acme", "REF-CMP-2569-111111").unwrap().is_none(), "another workspace does not find it");
        assert!(find_by_ref(&c, "complaint", "initech", "REF-CMP-2569-999999").unwrap().is_none());
        assert!(find_by_ref(&c, "registration", "initech", "REF-CMP-2569-111111").unwrap().is_none(), "nor does another collection");
        let dup = create(&c, "complaint", &json!({"tenantKey": "acme", "ref": "REF-CMP-2569-111111"}), NOW).unwrap_err();
        assert!(dup.contains("UNIQUE"), "{dup}");
        create(&c, "complaint", &json!({"tenantKey": "acme", "subject": "no ref at all"}), NOW).unwrap();
        create(&c, "complaint", &json!({"tenantKey": "acme", "subject": "and another with none"}), NOW).unwrap();
    }

    #[test]
    fn a_plain_count_respects_the_workspace_and_the_window() {
        let c = db();
        for (t, at) in [("initech", "2026-10-31T23:59:59.999Z"), ("initech", "2026-11-02T10:00:00.000Z"), ("acme", "2026-11-03T10:00:00.000Z")] {
            create(&c, "complaint", &json!({"tenantKey": t}), at).unwrap();
        }
        create(&c, "application", &json!({"tenantKey": "initech"}), "2026-11-04T10:00:00.000Z").unwrap();
        let all = Scope::default();
        let initech = Scope { tenant: Some("initech"), ..all };
        assert_eq!(count(&c, "complaint", &all).unwrap(), 3);
        assert_eq!(count(&c, "complaint", &initech).unwrap(), 2);
        assert_eq!(count(&c, "complaint", &Scope { from: Some("2026-11-01T00:00:00.000Z"), before: Some("2026-12-01T00:00:00.000Z"), ..initech }).unwrap(), 1);
        assert_eq!(count(&c, "application", &all).unwrap(), 1);
        assert_eq!(count(&c, "registration", &all).unwrap(), 0);
    }

    #[test]
    fn an_engines_copy_is_marked_only_by_an_import_and_left_out_of_a_count_that_asks() {
        let c = db();
        let copy = json!({"documentId": "s1", "tenantKey": "initech", "action": "accept_all", "engineCopy": "strapi", "createdAt": "2026-11-02T10:00:00.000Z"});
        assert!(import(&c, "consent-log", &copy, NOW).unwrap());
        assert!(import(&c, "consent-log", &json!({"documentId": "s2", "tenantKey": "initech", "action": "reject", "engineCopy": null}), NOW).unwrap());
        assert!(import(&c, "consent-log", &json!({"documentId": "s3", "engineCopy": "wordpress"}), NOW).is_err(), "only an engine this knows");
        assert!(import(&c, "consent-log", &json!({"documentId": "s4", "engineCopy": true}), NOW).is_err());
        let own = create(&c, "consent-log", &json!({"tenantKey": "initech", "action": "accept_all", "engineCopy": "strapi"}), NOW).unwrap();
        assert!(own.get("engineCopy").is_none(), "a caller cannot make a new row a copy");
        assert_eq!(get(&c, "consent-log", "s1").unwrap().unwrap()["engineCopy"], "strapi");
        assert!(get(&c, "consent-log", "s2").unwrap().unwrap().get("engineCopy").is_none());

        let initech = Scope { tenant: Some("initech"), ..Scope::default() };
        let native = Scope { except_copies_of: Some("strapi"), ..initech };
        assert_eq!(count(&c, "consent-log", &initech).unwrap(), 3, "all of them by default, as before");
        assert_eq!(count(&c, "consent-log", &native).unwrap(), 2, "without the copy Strapi still counts itself");
        let by = count_by(&c, "consent-log", "action", &native).unwrap();
        assert_eq!(by.iter().find(|(a, _)| a.as_deref() == Some("accept_all")).unwrap().1, 1);

        // an update cannot change the mark; set_engine_copy can, without touching the row's time
        let u = update(&c, "consent-log", "s1", &json!({"engineCopy": null, "path": "/x"}), "2026-12-01T00:00:00.000Z").unwrap().unwrap();
        assert_eq!((u["engineCopy"].as_str(), u["path"].as_str()), (Some("strapi"), Some("/x")));
        let before = get(&c, "consent-log", "s1").unwrap().unwrap()["updatedAt"].clone();
        assert!(set_engine_copy(&c, "consent-log", "s1", None).unwrap());
        let after = get(&c, "consent-log", "s1").unwrap().unwrap();
        assert!(after.get("engineCopy").is_none());
        assert_eq!((after["updatedAt"].clone(), after["path"].as_str()), (before, Some("/x")), "nothing else of the row changed");
        assert_eq!(count(&c, "consent-log", &native).unwrap(), 3);
        assert!(set_engine_copy(&c, "consent-log", "s2", Some("strapi")).unwrap());
        assert_eq!(count(&c, "consent-log", &native).unwrap(), 2);
        assert!(set_engine_copy(&c, "consent-log", "s2", Some("drupal")).is_err());
        assert!(!set_engine_copy(&c, "consent-log", "nope", Some("strapi")).unwrap());
        assert!(!set_engine_copy(&c, "complaint", "s2", None).unwrap(), "another collection's row is not this one");
    }

    #[test]
    fn counts_group_by_a_field_inside_a_workspace_and_a_window() {
        let c = db();
        for (t, a, at) in [("initech", "accept_all", "2026-10-31T23:59:59.999Z"), ("initech", "accept_all", "2026-11-02T10:00:00.000Z"), ("initech", "reject", "2026-11-03T10:00:00.000Z"), ("acme", "reject", "2026-11-03T11:00:00.000Z")] {
            create(&c, "consent-log", &json!({"tenantKey": t, "action": a}), at).unwrap();
        }
        create(&c, "consent-log", &json!({"tenantKey": "initech"}), "2026-11-04T10:00:00.000Z").unwrap();
        create(&c, "page-version", &json!({"tenantKey": "initech", "action": "x"}), "2026-11-04T10:00:00.000Z").unwrap();
        let all = count_by(&c, "consent-log", "action", &Scope::default()).unwrap();
        assert_eq!(all.iter().map(|(_, n)| n).sum::<usize>(), 5, "every row of the collection, none of another");
        let in_initech = Scope { tenant: Some("initech"), ..Scope::default() };
        let initech = count_by(&c, "consent-log", "action", &in_initech).unwrap();
        assert_eq!(initech.iter().find(|(a, _)| a.as_deref() == Some("accept_all")).unwrap().1, 2);
        assert!(initech.iter().any(|(a, n)| a.is_none() && *n == 1), "a row without the field is counted under None");
        let nov = count_by(&c, "consent-log", "action", &Scope { from: Some("2026-11-01T00:00:00.000Z"), before: Some("2026-12-01T00:00:00.000Z"), ..in_initech }).unwrap();
        assert_eq!(nov.iter().map(|(_, n)| n).sum::<usize>(), 3, "the window is from-inclusive, before-exclusive");
        assert!(count_by(&c, "consent-log", "bad field!", &Scope::default()).is_err());
    }

    #[test]
    fn sorts_and_pages_with_a_total() {
        let c = db();
        for n in 1..=5 {
            create(&c, "page-version", &json!({"tenantKey": "acme", "label": format!("v{n}"), "n": n}), &format!("2026-11-24T10:00:0{n}.000Z")).unwrap();
        }
        let mut query = q(&[]);
        query.sort = Some(("createdAt".into(), true));
        query.page_size = 2;
        query.page = 2;
        let (rows, total) = list(&c, "page-version", &query).unwrap();
        assert_eq!(total, 5);
        assert_eq!(rows.iter().map(|r| r["label"].as_str().unwrap().to_string()).collect::<Vec<_>>(), ["v3", "v2"]);
    }
}
