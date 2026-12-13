//! `webx-read-engine move-in`: one workspace, exported from Strapi by tools/export-tenant.mjs, added to this engine's
//! store beside whatever else is there. Its published entries go in exactly as Strapi served them, so its public site
//! builds the same; every document gets a draft, which is what the write API (and so Studio) reads; its files keep the
//! addresses they had. A run without `--apply` only says what it would do. A workspace the store already has is left
//! alone unless `--replace`, which takes its rows out first.
//!
//! The export is a folder: `tenant.json` and, in `files/`, every file its library holds, resized copies included.
//!
//! A running engine reads its content when it starts: restart it afterwards.

use crate::db::{self, Connection};
use crate::{media, params, store, write};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;

pub struct Options<'a> {
    pub from: &'a Path,
    pub db: &'a str,
    pub uploads: &'a str,
    pub apply: bool,
    pub replace: bool,
}

#[derive(Debug, Default)]
pub struct Summary {
    pub tenant: String,
    pub published: usize,
    pub drafts: usize,
    /// drafts that differ from what is published
    pub changed: usize,
    pub never_published: usize,
    /// entries of the media library
    pub library: usize,
    /// files on disk, resized copies included, and their size
    pub files: usize,
    pub bytes: u64,
    /// rows the store has of this workspace before the run
    pub there: usize,
}

struct File {
    id: i64,
    document_id: String,
    name: String,
    mime: String,
    /// its name on disk, which its address ends with
    file: String,
    size: i64,
    caption: Option<String>,
    alt: Option<String>,
    tags: Option<String>,
    created_at: String,
    width: Option<i64>,
    height: Option<i64>,
    formats: Option<Value>,
}

struct Bundle {
    tenant: String,
    doc: Value,
    library: Vec<File>,
}

fn e<E: std::fmt::Display>(x: E) -> String {
    x.to_string()
}

fn text(v: &Value, key: &str) -> Option<String> {
    v[key].as_str().map(str::to_string)
}

fn read_bundle(from: &Path) -> Result<Bundle, String> {
    let path = from.join("tenant.json");
    let raw = std::fs::read_to_string(&path).map_err(|x| format!("cannot read {}: {x}", path.display()))?;
    let doc: Value = serde_json::from_str(&raw).map_err(|x| format!("{}: {x}", path.display()))?;
    if doc["format"] != json!(1) || doc["kind"] != "webx-tenant" {
        return Err(format!("{} is not a workspace export (tools/export-tenant.mjs makes one)", path.display()));
    }
    let tenant = text(&doc, "tenant").unwrap_or_default();
    if tenant.is_empty() || !tenant.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_') {
        return Err(format!("the export names no usable workspace key (\"{tenant}\")"));
    }
    for part in ["data", "drafts"] {
        for (plural, locales) in doc[part].as_object().ok_or(format!("the export has no {part}"))? {
            for (locale, rows) in locales.as_object().ok_or(format!("{part}.{plural} is not an object"))? {
                let rows = rows.as_array().ok_or(format!("{part}.{plural}.{locale} is not a list"))?;
                if rows.iter().any(|r| r["documentId"].as_str().is_none()) {
                    return Err(format!("{part}.{plural}.{locale} has an entry with no documentId"));
                }
            }
        }
    }
    let mut library = Vec::new();
    for m in doc["media"].as_array().ok_or("the export has no media list")? {
        let file = text(m, "file").unwrap_or_default();
        if !media::plain(&file) {
            return Err(format!("the export names a file that is not a plain file name: \"{file}\""));
        }
        let document_id = text(m, "documentId").filter(|d| !d.is_empty()).ok_or(format!("{file} has no documentId"))?;
        library.push(File {
            id: m["id"].as_i64().ok_or(format!("{file} has no id"))?,
            document_id,
            name: text(m, "name").unwrap_or_else(|| file.clone()),
            mime: text(m, "mime").unwrap_or_else(|| "application/octet-stream".into()),
            file,
            size: m["size"].as_i64().unwrap_or(0),
            caption: text(m, "caption"),
            alt: text(m, "alt"),
            tags: text(m, "tags"),
            created_at: text(m, "createdAt").unwrap_or_else(write::now_iso),
            width: m["width"].as_i64(),
            height: m["height"].as_i64(),
            formats: m.get("formats").filter(|f| f.is_object()).cloned(),
        });
    }
    Ok(Bundle { tenant, doc, library })
}

/// Every file the library needs on disk, resized copies included, by name.
fn disk_files(library: &[File]) -> Result<Vec<String>, String> {
    let mut names = BTreeMap::new();
    for f in library {
        names.insert(f.file.clone(), ());
        for (key, format) in f.formats.iter().flat_map(Value::as_object).flatten() {
            let url = format["url"].as_str().unwrap_or("");
            match url.strip_prefix("/uploads/") {
                Some(name) if media::plain(name) => {
                    names.insert(name.to_string(), ());
                }
                _ => return Err(format!("{}: its {key} copy is not in the uploads folder (\"{url}\")", f.file)),
            }
        }
    }
    Ok(names.into_keys().collect())
}

fn rows_of<'a>(doc: &'a Value, part: &str) -> impl Iterator<Item = (&'a String, &'a String, &'a Vec<Value>)> {
    doc[part].as_object().into_iter().flatten().flat_map(|(plural, locales)| {
        locales.as_object().into_iter().flatten().filter_map(move |(locale, rows)| rows.as_array().map(|r| (plural, locale, r)))
    })
}

/// An entry without the keys the engine sets, to compare a draft with what is published.
fn content(row: &Value) -> Map<String, Value> {
    const META: [&str; 6] = ["id", "documentId", "createdAt", "updatedAt", "publishedAt", "locale"];
    row.as_object().map(|m| m.iter().filter(|(k, _)| !META.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect()).unwrap_or_default()
}

fn count(b: &Bundle) -> Summary {
    let mut s = Summary { tenant: b.tenant.clone(), library: b.library.len(), ..Summary::default() };
    s.published = rows_of(&b.doc, "data").map(|(_, _, r)| r.len()).sum();
    for (plural, locale, rows) in rows_of(&b.doc, "drafts") {
        let published = b.doc["data"][plural][locale].as_array();
        for d in rows {
            s.drafts += 1;
            match published.and_then(|p| p.iter().find(|p| p["documentId"] == d["documentId"])) {
                None => s.never_published += 1,
                Some(p) if content(p) != content(d) => s.changed += 1,
                Some(_) => {}
            }
        }
    }
    s
}

fn exists(target: &str) -> Result<bool, String> {
    if db::is_postgres_url(target) {
        return Connection::open(target, store::SCHEMA).map_err(|x| format!("{}: {x}", db::redacted(target)))?.has_table("meta").map_err(e);
    }
    Ok(Path::new(target).exists())
}

/// How many rows the store has of a workspace. Reads only.
fn rows_there(target: &str, tenant: &str) -> Result<usize, String> {
    if !exists(target)? {
        return Ok(0);
    }
    let conn = if db::is_postgres_url(target) { Connection::open(target, store::SCHEMA).map_err(e)? } else { Connection::open_read_only(target).map_err(e)? };
    let mut n = 0i64;
    for table in ["entries", "drafts", "media"] {
        if conn.has_table(table).map_err(e)? {
            n += conn.query_row(&format!("SELECT COUNT(*) FROM {table} WHERE tenant=?1"), params![tenant], |r| r.get::<_, i64>(0)).map_err(e)?;
        }
    }
    Ok(n as usize)
}

/// A store with the engine's tables and nothing in them, whose requests that name no workspace go to this one.
fn create_empty(target: &str, b: &Bundle) -> Result<(), String> {
    if !db::is_postgres_url(target) {
        if let Some(dir) = Path::new(target).parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir).map_err(e)?;
        }
    }
    let conn = Connection::open(target, store::SCHEMA).map_err(e)?;
    store::create_tables(&conn)?;
    let meta = [
        ("format", json!(1)),
        ("exportedAt", b.doc["exportedAt"].clone()),
        ("source", b.doc["source"].clone()),
        ("defaultTenant", json!(b.tenant)),
        ("tenants", json!([])),
        ("locales", b.doc["locales"].clone()),
    ];
    for (k, v) in meta {
        conn.execute("INSERT INTO meta(key, value) VALUES (?1, ?2)", params![k, v.to_string()]).map_err(e)?;
    }
    Ok(())
}

fn stored(conn: &Connection, sql: &str, key: &str) -> Option<Value> {
    conn.query_row(sql, params![key], |r| r.get::<_, String>(0)).ok().and_then(|s| serde_json::from_str(&s).ok())
}

fn put(conn: &Connection, table: &str, key: &str, value: &Value) -> Result<(), String> {
    let sql = format!("INSERT INTO {table}(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value=?2");
    conn.execute(&sql, params![key, value.to_string()]).map(|_| ()).map_err(e)
}

/// The workspace in the store's list of workspaces, its public record, and the collections it has (empty ones included,
/// so they answer an empty list and Studio can add to them).
fn register(conn: &Connection, b: &Bundle) -> Result<(), String> {
    let meta = "SELECT value FROM meta WHERE key=?1";
    let special = "SELECT value FROM special WHERE key=?1";

    let mut tenants = stored(conn, meta, "tenants").and_then(|v| v.as_array().cloned()).unwrap_or_default();
    if !tenants.iter().any(|t| t == &json!(b.tenant)) {
        tenants.push(json!(b.tenant));
    }
    put(conn, "meta", "tenants", &Value::Array(tenants))?;

    let mine = &b.doc["special"];
    if let Some(entry) = mine["tenants/keys"]["data"].as_array().and_then(|a| a.iter().find(|t| t["key"] == json!(b.tenant))) {
        let mut keys = stored(conn, special, "tenants/keys").unwrap_or_else(|| json!({"data": []}));
        let list = keys["data"].as_array_mut().ok_or("the store's list of workspaces is damaged")?;
        match list.iter_mut().find(|t| t["key"] == json!(b.tenant)) {
            Some(slot) => *slot = entry.clone(),
            None => list.push(entry.clone()),
        }
        put(conn, "special", "tenants/keys", &keys)?;
    }
    if let Some(answer) = mine["tenants/resolve"].get(&b.tenant) {
        let mut all = stored(conn, special, "tenants/resolve").filter(Value::is_object).unwrap_or_else(|| json!({}));
        all[&b.tenant] = answer.clone();
        put(conn, "special", "tenants/resolve", &all)?;
    }

    for kind in ["types", "components"] {
        for (name, v) in b.doc["schema"][kind].as_object().into_iter().flatten() {
            conn.execute("INSERT INTO schema_items(kind, name, value) VALUES (?1, ?2, ?3) ON CONFLICT(kind, name) DO UPDATE SET value=?3", params![kind, name, v.to_string()]).map_err(e)?;
        }
    }

    let mut shape = stored(conn, meta, store::SHAPE_KEY).filter(Value::is_object).unwrap_or_else(|| json!({}));
    for (plural, locales) in b.doc["data"].as_object().into_iter().flatten() {
        let by_tenant = shape.as_object_mut().unwrap().entry(plural.clone()).or_insert_with(|| json!({}));
        by_tenant[&b.tenant] = Value::Object(locales.as_object().into_iter().flatten().map(|(l, _)| (l.clone(), json!([]))).collect());
    }
    put(conn, "meta", store::SHAPE_KEY, &shape)
}

/// Where a file's number or document id is taken (by another workspace's file), the new one it got.
type Renumbered = HashMap<String, (i64, String)>;

fn add_library(conn: &Connection, b: &Bundle) -> Result<Renumbered, String> {
    let count = |sql: &str, p: db::Param| conn.query_row(sql, [p], |r| r.get::<_, i64>(0)).map_err(e);
    let highest: i64 = conn.query_row("SELECT COALESCE(MAX(id), 0) FROM media", (), |r| r.get(0)).map_err(e)?;
    let mut next = b.library.iter().map(|f| f.id).max().unwrap_or(0).max(highest) + 1;
    let mut renumbered = Renumbered::new();
    for f in &b.library {
        let (mut id, mut document_id) = (f.id, f.document_id.clone());
        let document_taken = count("SELECT COUNT(*) FROM media WHERE document_id=?1", db::Param::Text(document_id.clone()))? > 0;
        if document_taken || count("SELECT COUNT(*) FROM media WHERE id=?1", db::Param::Integer(id))? > 0 {
            id = next;
            next += 1;
            if document_taken {
                document_id = write::new_document_id();
            }
            renumbered.insert(f.document_id.clone(), (id, document_id.clone()));
        }
        let formats = f.formats.as_ref().map(Value::to_string);
        // the leading slash: the file is at the top of the uploads folder, where its address says it is (media::url_of)
        let file = format!("/{}", f.file);
        conn.execute(
            "INSERT INTO media(id, document_id, tenant, name, mime, file, size, caption, alt, tags, created_at, width, height, formats) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
            params![id, document_id, b.tenant, f.name, f.mime, file, f.size, f.caption, f.alt, f.tags, f.created_at, f.width, f.height, formats],
        )
        .map_err(e)?;
    }
    Ok(renumbered)
}

/// The files an entry shows, given their new numbers.
fn renumber(v: &mut Value, new: &Renumbered) {
    match v {
        Value::Array(items) => items.iter_mut().for_each(|i| renumber(i, new)),
        Value::Object(m) => {
            if m.contains_key("url") && m.contains_key("mime") {
                if let Some((id, document_id)) = m.get("documentId").and_then(Value::as_str).and_then(|d| new.get(d)).cloned() {
                    m.insert("id".into(), json!(id));
                    m.insert("documentId".into(), json!(document_id));
                }
            }
            m.values_mut().for_each(|x| renumber(x, new));
        }
        _ => {}
    }
}

/// Copies the export's files into the uploads folder; one that is there already with the same bytes is left.
fn copy_files(from: &Path, uploads: &str, names: &[String], apply: bool) -> Result<u64, String> {
    let mut bytes = 0;
    let mut missing = Vec::new();
    for name in names {
        let source = from.join("files").join(name);
        let content = std::fs::read(&source).map_err(|x| format!("the export's file {} cannot be read: {x}", source.display()))?;
        bytes += content.len() as u64;
        let target = Path::new(uploads).join(name);
        match std::fs::read(&target) {
            Ok(there) if there == content => {}
            Ok(_) => return Err(format!("{} is there already and is a different file: nothing was changed", target.display())),
            Err(_) => missing.push((target, content)),
        }
    }
    if apply {
        std::fs::create_dir_all(uploads).map_err(e)?;
        for (target, content) in missing {
            std::fs::write(&target, content).map_err(|x| format!("cannot write {}: {x}", target.display()))?;
        }
    }
    Ok(bytes)
}

pub fn run(o: &Options) -> Result<Summary, String> {
    let mut b = read_bundle(o.from)?;
    let names = disk_files(&b.library)?;
    let mut summary = count(&b);
    summary.files = names.len();
    summary.there = rows_there(o.db, &b.tenant)?;
    if summary.there > 0 && !o.replace {
        return Err(format!(
            "the store already has {} row(s) of {}. --replace takes them out first: anything edited here since it was last moved is lost",
            summary.there, b.tenant
        ));
    }
    // every file is read, and any clash found, before anything is written
    summary.bytes = copy_files(o.from, o.uploads, &names, false)?;
    if !o.apply {
        return Ok(summary);
    }
    copy_files(o.from, o.uploads, &names, true)?;
    if !exists(o.db)? {
        create_empty(o.db, &b)?;
    }
    let conn = store::open_rw(o.db)?;
    let tx = conn.transaction().map_err(e)?;
    if o.replace {
        for table in ["entries", "drafts", "media"] {
            tx.execute(&format!("DELETE FROM {table} WHERE tenant=?1"), params![b.tenant]).map_err(e)?;
        }
    }
    register(&tx, &b)?;
    let renumbered = add_library(&tx, &b)?;
    if !renumbered.is_empty() {
        renumber(&mut b.doc["data"], &renumbered);
        renumber(&mut b.doc["drafts"], &renumbered);
    }
    for (plural, locale, rows) in rows_of(&b.doc, "data") {
        for (seq, row) in rows.iter().enumerate() {
            tx.execute(
                "INSERT INTO entries(type, tenant, locale, seq, document_id, data) VALUES (?1,?2,?3,?4,?5,?6)",
                params![plural, b.tenant, locale, seq as i64, row["documentId"].as_str(), row.to_string()],
            )
            .map_err(e)?;
        }
    }
    for (plural, locale, rows) in rows_of(&b.doc, "drafts") {
        for row in rows {
            tx.execute(
                "INSERT INTO drafts(type, tenant, locale, document_id, data) VALUES (?1,?2,?3,?4,?5)",
                params![plural, b.tenant, locale, row["documentId"].as_str(), row.to_string()],
            )
            .map_err(e)?;
        }
    }
    // the files came with their numbers: Postgres has to be told to go on after the highest (SQLite does by itself)
    if tx.is_postgres() {
        tx.query_row("SELECT setval(pg_get_serial_sequence(?1, ?2), COALESCE((SELECT MAX(id) FROM media), 0) + 1, false)", params!["media", "id"], |_| Ok(())).map_err(e)?;
    }
    tx.commit().map_err(e)?;
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(std::path::PathBuf);
    impl Dir {
        fn new(name: &str) -> Dir {
            let d = std::env::temp_dir().join(format!("webx-movein-{name}-{}-{}", std::process::id(), write::random_hex(4)));
            std::fs::create_dir_all(&d).unwrap();
            Dir(d)
        }
        fn path(&self, p: &str) -> String {
            self.0.join(p).to_str().unwrap().to_string()
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// An export of `tenant`: one article published as it is, one changed since, one never published, and one picture with a
    /// thumbnail.
    fn export(dir: &Dir, name: &str, tenant: &str, image: &str) -> std::path::PathBuf {
        let from = dir.0.join(name);
        std::fs::create_dir_all(from.join("files")).unwrap();
        std::fs::write(from.join("files").join(format!("{image}.png")), b"full").unwrap();
        std::fs::write(from.join("files").join(format!("thumbnail_{image}.png")), b"small").unwrap();
        let picture = json!({"id": 7, "documentId": format!("pic-{image}"), "url": format!("/uploads/{image}.png"), "mime": "image/png"});
        let row = |d: &str, title: &str| json!({"id": 1, "documentId": d, "title": title, "updatedAt": "t", "locale": "th", "cover": picture});
        let doc = json!({
            "format": 1, "kind": "webx-tenant", "tenant": tenant, "exportedAt": "2026-12-11T00:00:00.000Z", "source": "test", "locales": ["th", "en"],
            "schema": {"types": {"articles": {"uid": "api::article.article", "attrs": {"cover": {"type": "media"}}}, "faqs": {"uid": "api::faq.faq", "attrs": {}}}, "components": {}},
            "special": {"tenants/keys": {"data": [{"key": tenant}]}, "tenants/resolve": {tenant: {"data": {"key": tenant}}}},
            "data": {"articles": {"th": [row("a", "A"), row("b", "B")], "en": []}, "faqs": {"th": [], "en": []}},
            "drafts": {"articles": {"th": [row("a", "A"), row("b", "B changed"), row("c", "C")], "en": []}, "faqs": {"th": [], "en": []}},
            "media": [{"id": 7, "documentId": format!("pic-{image}"), "name": "p.png", "mime": "image/png", "file": format!("{image}.png"), "size": 4,
                "formats": {"thumbnail": {"url": format!("/uploads/thumbnail_{image}.png")}}}],
        });
        std::fs::write(from.join("tenant.json"), doc.to_string()).unwrap();
        from
    }

    fn go(from: &Path, dir: &Dir, apply: bool, replace: bool) -> Result<Summary, String> {
        run(&Options { from, db: &dir.path("engine.db"), uploads: &dir.path("uploads"), apply, replace })
    }

    #[test]
    fn a_dry_run_writes_nothing() {
        let dir = Dir::new("dry");
        let from = export(&dir, "x", "acme", "one");
        let s = go(&from, &dir, false, false).unwrap();
        assert_eq!((s.published, s.drafts, s.changed, s.never_published, s.library, s.files, s.bytes), (2, 3, 1, 1, 1, 2, 9));
        assert!(!Path::new(&dir.path("engine.db")).exists());
        assert!(!Path::new(&dir.path("uploads")).exists());
    }

    #[test]
    fn a_moved_workspace_reads_as_it_was_and_has_its_drafts_and_files() {
        let dir = Dir::new("move");
        go(&export(&dir, "x", "acme", "one"), &dir, true, false).unwrap();
        let doc = store::load(&dir.path("engine.db")).unwrap();
        assert_eq!(doc["defaultTenant"], "acme");
        assert_eq!(doc["tenants"], json!(["acme"]));
        assert_eq!(doc["data"]["articles"]["acme"]["th"][1]["title"], "B");
        assert_eq!(doc["data"]["faqs"]["acme"], json!({"th": [], "en": []}), "an empty collection is still there");
        let conn = store::open_rw(&dir.path("engine.db")).unwrap();
        let drafts = store::load_drafts(&conn).unwrap();
        assert_eq!(drafts.len(), 3);
        let a = media::get(&conn, "acme", "pic-one").unwrap().unwrap();
        assert_eq!(media::url_of("acme", &a.file), "/uploads/one.png", "the address it had");
        assert_eq!(std::fs::read(dir.path("uploads/thumbnail_one.png")).unwrap(), b"small");
        // a new upload after the move gets a number of its own
        let next = media::insert(&conn, "acme", "new", "n.png", "image/png", "ab-n.png", 1, None, None, "t").unwrap();
        assert!(next.id > a.id);
    }

    #[test]
    fn a_second_run_is_refused_unless_it_replaces() {
        let dir = Dir::new("again");
        let from = export(&dir, "x", "acme", "one");
        go(&from, &dir, true, false).unwrap();
        assert!(go(&from, &dir, true, false).unwrap_err().contains("already has"));
        let s = go(&from, &dir, true, true).unwrap();
        assert!(s.there > 0);
        let doc = store::load(&dir.path("engine.db")).unwrap();
        assert_eq!(doc["data"]["articles"]["acme"]["th"].as_array().unwrap().len(), 2, "not doubled");
        assert_eq!(doc["tenants"], json!(["acme"]));
    }

    #[test]
    fn a_second_workspace_keeps_the_first_and_gets_free_numbers_for_its_files() {
        let dir = Dir::new("two");
        go(&export(&dir, "x", "acme", "one"), &dir, true, false).unwrap();
        // its picture has the same number, 7, as acme's
        go(&export(&dir, "y", "initech", "two"), &dir, true, false).unwrap();
        let doc = store::load(&dir.path("engine.db")).unwrap();
        assert_eq!(doc["tenants"], json!(["acme", "initech"]));
        assert_eq!(doc["defaultTenant"], "acme");
        assert_eq!(doc["special"]["tenants/keys"]["data"].as_array().unwrap().len(), 2);
        let conn = store::open_rw(&dir.path("engine.db")).unwrap();
        let theirs = media::get(&conn, "initech", "pic-two").unwrap().unwrap();
        assert_ne!(theirs.id, 7);
        assert_eq!(doc["data"]["articles"]["initech"]["th"][0]["cover"]["id"], json!(theirs.id), "the entries say the new number");
        assert_eq!(doc["data"]["articles"]["acme"]["th"][0]["cover"]["id"], json!(7));
    }

    #[test]
    fn a_file_that_is_there_and_differs_stops_the_move() {
        let dir = Dir::new("clash");
        std::fs::create_dir_all(dir.path("uploads")).unwrap();
        std::fs::write(dir.path("uploads/one.png"), b"someone else's").unwrap();
        let err = go(&export(&dir, "x", "acme", "one"), &dir, true, false).unwrap_err();
        assert!(err.contains("different file"), "{err}");
        assert!(!Path::new(&dir.path("engine.db")).exists());
    }

    #[test]
    fn a_name_that_leaves_the_folder_is_refused() {
        let dir = Dir::new("escape");
        let from = export(&dir, "x", "acme", "one");
        let path = from.join("tenant.json");
        let bad = std::fs::read_to_string(&path).unwrap().replace("\"file\":\"one.png\"", "\"file\":\"../one.png\"");
        std::fs::write(&path, bad).unwrap();
        assert!(go(&from, &dir, true, false).unwrap_err().contains("plain file name"));
    }
}
