//! Search statistics (docs/target-architecture.md, track C5, decision D12): what visitors type into the public site's search
//! box, counted anonymously. A port of strapi-cms/src/api/search-stat: one row per workspace, language and normalised query,
//! with how often it was searched, how many results the last time, and how often it found nothing. It never stores who searched
//! (no address, user agent, cookie or path), and drops a query that looks like personal data instead of storing it.
//!
//! Strapi's counts are merged in by `import` (a migration), each of its rows once: `search_stat_imports` remembers every row taken
//! with what it had counted, and `copied_count`/`copied_zero` keep the part of a row's counts that came that way, for the view
//! that leaves out what Strapi still counts itself (`list` with the filter `engineCopy:ne:strapi`).
use crate::records::Query;
use crate::db::{params_from_iter, Value as Sql, Connection, OptionalExtension};
use serde_json::{json, Value};

pub const DDL: &str = "
CREATE TABLE IF NOT EXISTS search_stats(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id TEXT NOT NULL UNIQUE,
  tenant_key TEXT NOT NULL,
  locale TEXT NOT NULL,
  query TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  results INTEGER NOT NULL DEFAULT 0,
  zero_count INTEGER NOT NULL DEFAULT 0,
  last_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  copied_count INTEGER NOT NULL DEFAULT 0,
  copied_zero INTEGER NOT NULL DEFAULT 0,
  UNIQUE(tenant_key, locale, query)
);
CREATE TABLE IF NOT EXISTS search_stat_imports(
  source_id TEXT PRIMARY KEY,
  tenant_key TEXT NOT NULL,
  locale TEXT NOT NULL,
  query TEXT NOT NULL,
  count INTEGER NOT NULL,
  zero_count INTEGER NOT NULL,
  imported_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
";

/// The tables, and the `copied_count` and `copied_zero` columns where a table lacks them (idempotent).
pub fn init(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(DDL).map_err(e)?;
    let cols = conn.columns("search_stats").map_err(e)?;
    for c in ["copied_count", "copied_zero"] {
        if !cols.iter().any(|x| x == c) {
            conn.execute_batch(&format!("ALTER TABLE search_stats ADD COLUMN {c} INTEGER NOT NULL DEFAULT 0")).map_err(e)?;
        }
    }
    Ok(())
}

/// How many different queries one workspace keeps. Past it a query not seen before is dropped (ones already there still
/// count), so an anonymous caller typing endless distinct words cannot fill the disk.
pub const MAX_DISTINCT: usize = 20_000;
const MAX_QUERY: usize = 100;

fn e<E: std::fmt::Display>(x: E) -> String {
    x.to_string()
}

fn looks_like_email(s: &str) -> bool {
    s.split_whitespace().any(|tok| {
        let c: Vec<char> = tok.chars().collect();
        c.iter().enumerate().any(|(i, &ch)| {
            if ch != '@' || i == 0 || c[i - 1] == '@' {
                return false;
            }
            // text, a dot, text: some '.' with a character before it and one after it
            let rest: Vec<char> = c[i + 1..].iter().copied().take_while(|&x| x != '@').collect();
            rest.iter().enumerate().any(|(j, &x)| x == '.' && j >= 1 && j + 1 < rest.len())
        })
    })
}

/// A number of 9 or more digits, with or without single spaces or dashes between the groups (a phone, national ID or
/// account number); a list or range of years such as "2566-2570" is not one.
fn looks_like_number(s: &str) -> bool {
    let c: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < c.len() {
        if !c[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let mut groups: Vec<usize> = vec![];
        loop {
            let start = i;
            while i < c.len() && c[i].is_ascii_digit() {
                i += 1;
            }
            groups.push(i - start);
            if i + 1 < c.len() && (c[i] == '-' || c[i].is_whitespace()) && c[i + 1].is_ascii_digit() {
                i += 1;
            } else {
                break;
            }
        }
        if groups.iter().sum::<usize>() >= 9 && !groups.iter().all(|&g| g == 4) {
            return true;
        }
    }
    false
}

/// A visitor's search as it is stored: single spaces, trimmed, lower case, at most 100 characters. None (do not store) for an
/// empty query or one that looks like personal data. A port of strapi-cms/src/utils/search-query.ts, without its Unicode
/// NFC step (Thai text is unchanged by it; a Latin letter typed as a base plus a combining mark would be counted apart).
pub fn normalise_query(q: &str) -> Option<String> {
    let s: String = q.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase().chars().take(MAX_QUERY).collect();
    if s.is_empty() || looks_like_email(&s) || looks_like_number(&s) {
        return None;
    }
    Some(s)
}

/// Count one search. Returns false when it was dropped because the workspace already keeps `cap` different queries.
pub fn log(conn: &Connection, tenant_key: &str, query: &str, locale: &str, results: i64, cap: usize, now: &str) -> Result<bool, String> {
    let zero = if results == 0 { 1 } else { 0 };
    let changed = conn
        .execute(
            "UPDATE search_stats SET count = count + 1, results = ?1, zero_count = zero_count + ?2, last_at = ?3, updated_at = ?3 WHERE tenant_key = ?4 AND locale = ?5 AND query = ?6",
            crate::params![results, zero, now, tenant_key, locale, query],
        )
        .map_err(e)?;
    if changed > 0 {
        return Ok(true);
    }
    let have: i64 = conn.query_row("SELECT COUNT(*) FROM search_stats WHERE tenant_key = ?1", [tenant_key], |r| r.get(0)).map_err(e)?;
    if have as usize >= cap {
        return Ok(false);
    }
    conn.execute(
        "INSERT INTO search_stats(document_id, tenant_key, locale, query, count, results, zero_count, last_at, created_at, updated_at) VALUES (?1,?2,?3,?4,1,?5,?6,?7,?7,?7)",
        crate::params![crate::records::new_document_id(), tenant_key, locale, query, results, zero, now],
    )
    .map_err(e)?;
    Ok(true)
}

/// What became of one row an import was given.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Imported {
    /// a query its workspace and language had not counted here: a row of its own
    Added,
    /// its counts added to the row of a query already counted here
    Merged,
    /// taken before, and it has counted more since: what it gained is added
    Updated,
    /// taken before, nothing new (a rerun)
    Skipped,
    /// empty, or looks like personal data: not stored, as a visitor's search would not be
    Rejected,
    /// a new query for a workspace that already keeps `cap` different ones
    Capped,
}

impl Imported {
    pub const ALL: [Imported; 6] = [Imported::Added, Imported::Merged, Imported::Updated, Imported::Skipped, Imported::Rejected, Imported::Capped];
    pub fn name(self) -> &'static str {
        match self {
            Imported::Added => "added",
            Imported::Merged => "merged",
            Imported::Updated => "updated",
            Imported::Skipped => "skipped",
            Imported::Rejected => "rejected",
            Imported::Capped => "capped",
        }
    }
}

fn whole(v: &Value, k: &str) -> Result<i64, String> {
    match v.get(k) {
        None | Some(Value::Null) => Ok(0),
        Some(x) => x.as_i64().filter(|n| *n >= 0).ok_or_else(|| format!("{k} must be a whole number, 0 or more")),
    }
}

/// A time as this service writes its own (`jobs::iso`), so rows compare as text the same whichever way they came.
fn time(v: &Value, k: &str) -> Result<Option<String>, String> {
    match v.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => crate::jobs::parse_iso(s).map(|ms| Some(crate::jobs::iso(ms))).ok_or_else(|| format!("{k} is not a time")),
        Some(_) => Err(format!("{k} is not a time")),
    }
}

/// Add an imported row's counts to the row of a query: the counts and their copied part, the result count and time of whichever
/// was searched last, the earlier creation and the later change. The number of rows changed (0: no such query counted here).
#[allow(clippy::too_many_arguments)]
fn add(conn: &Connection, key: (&str, &str, &str), more: i64, more_zero: i64, results: i64, last: &str, created: &str, updated: &str) -> Result<usize, String> {
    conn.execute(
        "UPDATE search_stats SET count = count + ?4, zero_count = zero_count + ?5, copied_count = copied_count + ?4, copied_zero = copied_zero + ?5,
           results = CASE WHEN last_at < ?7 THEN ?6 ELSE results END, last_at = CASE WHEN last_at < ?7 THEN ?7 ELSE last_at END,
           created_at = CASE WHEN created_at > ?8 THEN ?8 ELSE created_at END, updated_at = CASE WHEN updated_at < ?9 THEN ?9 ELSE updated_at END
         WHERE tenant_key = ?1 AND locale = ?2 AND query = ?3",
        crate::params![key.0, key.1, key.2, more, more_zero, results, last, created, updated],
    )
    .map_err(e)
}

/// Merge one of an engine's per-query rows (Strapi's search-stat, `{documentId, tenantKey, query, locale, count, results, zeroCount,
/// lastAt, createdAt, updatedAt}`) into the counts here, never the same searches twice: the row's documentId is remembered with what
/// it had counted (`search_stat_imports`), so a rerun adds only what it has counted since (a row whose counts went down adds
/// nothing). A row's counts stay with the query they were first merged into. The query goes through `normalise_query` as a
/// visitor's does, so nothing that looks like personal data comes in this way either (Rejected, not remembered), and a query that
/// is new to its workspace is not taken past `cap` different ones (Capped, not remembered: a later run may take it). What an import
/// adds is also kept apart (`copied_count`, `copied_zero`), for `list`'s view without the engine's copies. One transaction a row.
pub fn import(conn: &Connection, v: &Value, cap: usize, now: &str) -> Result<Imported, String> {
    let source = v.get("documentId").and_then(Value::as_str).filter(|d| !d.is_empty()).ok_or("an imported row needs its documentId")?;
    let tenant = match v.get("tenantKey").and_then(Value::as_str) {
        Some(t) if crate::identity::valid_tenant(t) => t,
        _ => return Err("tenantKey is not a workspace key".into()),
    };
    let query = match v.get("query") {
        None | Some(Value::Null) => "",
        Some(Value::String(s)) => s.as_str(),
        Some(_) => return Err("query must be text".into()),
    };
    // the same rules as a visitor's search (main.rs search_stat_log)
    let locale = if v.get("locale").and_then(Value::as_str) == Some("en") { "en" } else { "th" };
    let count = whole(v, "count")?;
    let zero = whole(v, "zeroCount")?.min(count);
    let results = whole(v, "results")?.min(10_000);
    let (created, updated) = (time(v, "createdAt")?, time(v, "updatedAt")?);
    let last = time(v, "lastAt")?.or_else(|| updated.clone()).or_else(|| created.clone()).unwrap_or_else(|| now.to_string());
    let (created, updated) = (created.unwrap_or_else(|| last.clone()), updated.unwrap_or_else(|| last.clone()));

    let tx = conn.transaction_immediate().map_err(e)?;
    let done = (|| -> Result<Imported, String> {
        let prior: Option<(String, String, String, i64, i64)> = conn
            .query_row("SELECT tenant_key, locale, query, count, zero_count FROM search_stat_imports WHERE source_id = ?1", [source], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
            .optional()
            .map_err(e)?;
        if let Some((t, l, q, had, had_zero)) = prior {
            let (more, more_zero) = ((count - had).max(0), (zero - had_zero).max(0));
            let remember = |c: &Connection| c.execute("UPDATE search_stat_imports SET count = ?2, zero_count = ?3, updated_at = ?4 WHERE source_id = ?1", crate::params![source, count, zero, now]).map_err(e);
            if more == 0 && more_zero == 0 {
                if (count, zero) != (had, had_zero) {
                    remember(conn)?; // it went down: what it counts from here on is what is new
                }
                return Ok(Imported::Skipped);
            }
            if add(conn, (&t, &l, &q), more, more_zero, results, &last, &created, &updated)? > 0 {
                remember(conn)?;
                return Ok(Imported::Updated);
            }
            // the row it went into is gone (nothing here deletes one): taken again as new
            conn.execute("DELETE FROM search_stat_imports WHERE source_id = ?1", [source]).map_err(e)?;
        }
        let Some(q) = normalise_query(query) else { return Ok(Imported::Rejected) };
        let outcome = if add(conn, (tenant, locale, &q), count, zero, results, &last, &created, &updated)? > 0 {
            Imported::Merged
        } else {
            let have: i64 = conn.query_row("SELECT COUNT(*) FROM search_stats WHERE tenant_key = ?1", [tenant], |r| r.get(0)).map_err(e)?;
            if have as usize >= cap {
                return Ok(Imported::Capped);
            }
            conn.execute(
                "INSERT INTO search_stats(document_id, tenant_key, locale, query, count, results, zero_count, last_at, created_at, updated_at, copied_count, copied_zero) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?5,?7)",
                crate::params![crate::records::new_document_id(), tenant, locale, q, count, results, zero, last, created, updated],
            )
            .map_err(e)?;
            Imported::Added
        };
        conn.execute(
            "INSERT INTO search_stat_imports(source_id, tenant_key, locale, query, count, zero_count, imported_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?7)",
            crate::params![source, tenant, locale, q, count, zero, now],
        )
        .map_err(e)?;
        Ok(outcome)
    })();
    match done {
        Ok(x) => { tx.commit().map_err(e)?; Ok(x) }
        Err(m) => { drop(tx); Err(m) }
    }
}

fn row_json(r: &crate::db::Row) -> crate::db::Result<Value> {
    Ok(json!({
        "id": r.get::<_, i64>(0)?,
        "documentId": r.get::<_, String>(1)?,
        "tenantKey": r.get::<_, String>(2)?,
        "locale": r.get::<_, String>(3)?,
        "query": r.get::<_, String>(4)?,
        "count": r.get::<_, i64>(5)?,
        "results": r.get::<_, i64>(6)?,
        "zeroCount": r.get::<_, i64>(7)?,
        "lastAt": r.get::<_, String>(8)?,
        "createdAt": r.get::<_, String>(9)?,
        "updatedAt": r.get::<_, String>(10)?,
    }))
}
fn like(s: &str) -> String {
    format!("%{}%", s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"))
}

/// Rows in Strapi's shape, with a total. Filters: `tenantKey` and `locale` (eq), `query` (contains), and `engineCopy:ne:strapi`:
/// the counts without what was imported from Strapi (which Strapi still counts itself; a row all of whose counts came that way is
/// left out), for a reader that adds Strapi's own counts to these. Sorts: count (the default, most searched first), results,
/// zeroCount, lastAt, query, createdAt, id.
pub fn list(conn: &Connection, q: &Query) -> Result<(Vec<Value>, usize), String> {
    let mut wh: Vec<String> = vec![];
    let mut args: Vec<Sql> = vec![];
    let mut native = false;
    for f in &q.filters {
        match (f.field.as_str(), f.op.as_str()) {
            ("tenantKey", "eq") => { wh.push("tenant_key = ?".into()); args.push(Sql::Text(f.value.clone())); }
            ("locale", "eq") => { wh.push("locale = ?".into()); args.push(Sql::Text(f.value.clone())); }
            ("query", "contains") => { wh.push(format!("query {} ? ESCAPE '\\'", conn.like())); args.push(Sql::Text(like(&f.value))); }
            ("engineCopy", "ne") if f.value == "strapi" => native = true,
            (field, op) => return Err(format!("unsupported filter {field}:{op}")),
        }
    }
    let (count, zero) = if native { ("count - copied_count", "zero_count - copied_zero") } else { ("count", "zero_count") };
    if native {
        wh.push(format!("{count} > 0"));
    }
    let where_sql = if wh.is_empty() { String::new() } else { format!(" WHERE {}", wh.join(" AND ")) };
    let total: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM search_stats{where_sql}"), params_from_iter(args.iter()), |r| r.get(0)).map_err(e)?;
    let (field, desc) = q.sort.clone().unwrap_or(("count".into(), true));
    let col = match field.as_str() {
        "count" => count,
        "results" => "results",
        "zeroCount" => zero,
        "lastAt" => "last_at",
        "query" => "query",
        "createdAt" => "created_at",
        "id" => "id",
        other => return Err(format!("unsupported sort {other}")),
    };
    let dir = if desc { "DESC" } else { "ASC" };
    args.push(Sql::Integer(q.page_size as i64));
    args.push(Sql::Integer(((q.page - 1) * q.page_size) as i64));
    let cols = format!("id, document_id, tenant_key, locale, query, {count}, results, {zero}, last_at, created_at, updated_at");
    let mut st = conn.prepare(&format!("SELECT {cols} FROM search_stats{where_sql} ORDER BY {col} {dir}, id {dir} LIMIT ? OFFSET ?")).map_err(e)?;
    let rows = st.query_map(params_from_iter(args.iter()), row_json).map_err(e)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(e)?);
    }
    Ok((out, total as usize))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::records::Filter;
    const NOW: &str = "2026-11-25T10:00:00.000Z";

    fn db() -> Connection {
        let c = crate::db::test_db();
        init(&c).unwrap();
        c
    }
    fn q(filters: &[(&str, &str, &str)], sort: Option<(&str, bool)>) -> Query {
        Query { filters: filters.iter().map(|(f, o, v)| Filter { field: f.to_string(), op: o.to_string(), value: v.to_string() }).collect(), sort: sort.map(|(f, d)| (f.to_string(), d)), page: 1, page_size: 50 }
    }
    /// Strapi's search-stat row, as migrate-records.mjs sends it
    fn strapi(id: &str, tenant: &str, query: &str, count: i64, zero: i64, last: &str) -> Value {
        json!({"documentId": id, "tenantKey": tenant, "query": query, "locale": "th", "count": count, "results": 4, "zeroCount": zero, "lastAt": last, "createdAt": "2026-10-01T00:00:00.000Z", "updatedAt": last, "engineCopy": "strapi"})
    }
    fn one(c: &Connection, tenant: &str, query: &str, native: bool) -> Option<Value> {
        let mut f = vec![("tenantKey", "eq", tenant), ("query", "contains", query)];
        if native {
            f.push(("engineCopy", "ne", "strapi"));
        }
        list(c, &q(&f, None)).unwrap().0.into_iter().find(|r| r["query"] == query)
    }

    #[test]
    fn an_import_adds_a_strapi_row_once_and_a_rerun_only_what_it_has_counted_since() {
        let c = db();
        assert_eq!(import(&c, &strapi("s1", "initech", "Open  Data", 5, 1, "2026-11-01T00:00:00.000Z"), 100, NOW).unwrap(), Imported::Added);
        let r = one(&c, "initech", "open data", false).unwrap();
        assert_eq!((r["count"].as_i64(), r["zeroCount"].as_i64(), r["results"].as_i64()), (Some(5), Some(1), Some(4)), "normalised as a visitor's query is");
        assert_eq!((r["lastAt"].as_str(), r["createdAt"].as_str()), (Some("2026-11-01T00:00:00.000Z"), Some("2026-10-01T00:00:00.000Z")));
        assert_eq!(import(&c, &strapi("s1", "initech", "Open  Data", 5, 1, "2026-11-01T00:00:00.000Z"), 100, NOW).unwrap(), Imported::Skipped, "the same row again adds nothing");
        assert_eq!(one(&c, "initech", "open data", false).unwrap()["count"], 5);
        // Strapi went on counting before the public site moved: the rerun adds the 3 searches since, not 8
        assert_eq!(import(&c, &strapi("s1", "initech", "open data", 8, 2, "2026-11-20T00:00:00.000Z"), 100, NOW).unwrap(), Imported::Updated);
        let r = one(&c, "initech", "open data", false).unwrap();
        assert_eq!((r["count"].as_i64(), r["zeroCount"].as_i64(), r["lastAt"].as_str()), (Some(8), Some(2), Some("2026-11-20T00:00:00.000Z")));
        // a row whose counts went down adds nothing, and what it counts from there on is new
        assert_eq!(import(&c, &strapi("s1", "initech", "open data", 2, 0, "2026-11-21T00:00:00.000Z"), 100, NOW).unwrap(), Imported::Skipped);
        assert_eq!(one(&c, "initech", "open data", false).unwrap()["count"], 8);
        assert_eq!(import(&c, &strapi("s1", "initech", "open data", 3, 0, "2026-11-22T00:00:00.000Z"), 100, NOW).unwrap(), Imported::Updated);
        assert_eq!(one(&c, "initech", "open data", false).unwrap()["count"], 9);
    }

    #[test]
    fn an_import_merges_into_a_query_already_counted_here_and_keeps_the_newer_result_count() {
        let c = db();
        assert!(log(&c, "initech", "budget", "th", 7, 100, "2026-11-10T00:00:00.000Z").unwrap());
        assert!(log(&c, "initech", "budget", "th", 7, 100, "2026-11-10T01:00:00.000Z").unwrap());
        assert_eq!(import(&c, &strapi("s1", "initech", "budget", 4, 1, "2026-11-01T00:00:00.000Z"), 100, NOW).unwrap(), Imported::Merged);
        let r = one(&c, "initech", "budget", false).unwrap();
        assert_eq!((r["count"].as_i64(), r["zeroCount"].as_i64(), r["results"].as_i64(), r["lastAt"].as_str()), (Some(6), Some(1), Some(7), Some("2026-11-10T01:00:00.000Z")), "the search made here is the later one");
        assert_eq!(r["createdAt"], "2026-10-01T00:00:00.000Z", "first seen when Strapi first saw it");
        // a second Strapi row that normalises to the same query (another spacing) is merged too, and remembered apart
        assert_eq!(import(&c, &strapi("s2", "initech", " BUDGET ", 1, 0, "2026-11-30T00:00:00.000Z"), 100, NOW).unwrap(), Imported::Merged);
        let r = one(&c, "initech", "budget", false).unwrap();
        assert_eq!((r["count"].as_i64(), r["results"].as_i64(), r["lastAt"].as_str()), (Some(7), Some(4), Some("2026-11-30T00:00:00.000Z")), "Strapi's is the later one now");
        // the view without Strapi's copies: what was searched here alone
        let own = one(&c, "initech", "budget", true).unwrap();
        assert_eq!((own["count"].as_i64(), own["zeroCount"].as_i64()), (Some(2), Some(0)));
        // a search after the import counts in both views
        assert!(log(&c, "initech", "budget", "th", 0, 100, "2026-12-01T00:00:00.000Z").unwrap());
        assert_eq!((one(&c, "initech", "budget", false).unwrap()["count"].as_i64(), one(&c, "initech", "budget", true).unwrap()["count"].as_i64()), (Some(8), Some(3)));
    }

    #[test]
    fn the_view_without_strapis_copies_leaves_out_a_query_only_strapi_counted() {
        let c = db();
        import(&c, &strapi("s1", "initech", "only strapi", 9, 0, "2026-11-01T00:00:00.000Z"), 100, NOW).unwrap();
        log(&c, "initech", "only here", "th", 1, 100, NOW).unwrap();
        log(&c, "initech", "only here", "th", 1, 100, NOW).unwrap();
        let all = list(&c, &q(&[("tenantKey", "eq", "initech")], None)).unwrap();
        assert_eq!((all.1, all.0[0]["query"].as_str()), (2, Some("only strapi")));
        let own = list(&c, &q(&[("tenantKey", "eq", "initech"), ("engineCopy", "ne", "strapi")], Some(("count", true)))).unwrap();
        assert_eq!((own.1, own.0.len(), own.0[0]["query"].as_str(), own.0[0]["count"].as_i64()), (1, 1, Some("only here"), Some(2)));
        assert!(list(&c, &q(&[("engineCopy", "ne", "wordpress")], None)).is_err());
        assert!(list(&c, &q(&[("engineCopy", "eq", "strapi")], None)).is_err());
    }

    #[test]
    fn an_import_keeps_out_what_a_visitors_search_would_and_respects_the_cap() {
        let c = db();
        assert_eq!(import(&c, &strapi("s1", "initech", "somchai@example.com", 3, 0, NOW), 100, NOW).unwrap(), Imported::Rejected);
        assert_eq!(import(&c, &strapi("s2", "initech", "081-234-5678", 3, 0, NOW), 100, NOW).unwrap(), Imported::Rejected);
        assert_eq!(import(&c, &strapi("s3", "initech", "   ", 3, 0, NOW), 100, NOW).unwrap(), Imported::Rejected);
        assert_eq!(list(&c, &q(&[], None)).unwrap().1, 0, "nothing that looks like personal data is stored");
        assert_eq!(import(&c, &strapi("s1", "initech", "somchai@example.com", 3, 0, NOW), 100, NOW).unwrap(), Imported::Rejected, "and it is not remembered either");
        // two different queries is initech's room here
        assert_eq!(import(&c, &strapi("s4", "initech", "a", 1, 0, NOW), 2, NOW).unwrap(), Imported::Added);
        assert_eq!(import(&c, &strapi("s5", "initech", "b", 1, 0, NOW), 2, NOW).unwrap(), Imported::Added);
        assert_eq!(import(&c, &strapi("s6", "initech", "c", 1, 0, NOW), 2, NOW).unwrap(), Imported::Capped);
        assert_eq!(import(&c, &strapi("s7", "initech", "a", 1, 0, NOW), 2, NOW).unwrap(), Imported::Merged, "a known query still counts");
        assert_eq!(import(&c, &strapi("s6", "acme", "c", 1, 0, NOW), 2, NOW).unwrap(), Imported::Added, "the capped row was not remembered, and another workspace has its own room");
        assert_eq!(list(&c, &q(&[("tenantKey", "eq", "initech")], None)).unwrap().1, 2);
    }

    #[test]
    fn a_row_an_import_cannot_read_is_refused_and_changes_nothing() {
        let c = db();
        let good = strapi("s1", "initech", "x", 1, 0, NOW);
        for (k, v) in [("documentId", json!(null)), ("tenantKey", json!("Not A Key")), ("tenantKey", json!(null)), ("count", json!(-1)), ("count", json!("7")), ("zeroCount", json!(1.5)), ("lastAt", json!("soon")), ("query", json!(5))] {
            let mut bad = good.clone();
            bad[k] = v.clone();
            assert!(import(&c, &bad, 100, NOW).is_err(), "{k}: {v}");
        }
        assert_eq!(list(&c, &q(&[], None)).unwrap().1, 0);
        // the rest is taken as Strapi's own controller takes a search: a locale that is not English is Thai, results at most 10000
        let mut odd = good.clone();
        odd["locale"] = json!("fr");
        odd["results"] = json!(99_999);
        odd["zeroCount"] = json!(9);
        assert_eq!(import(&c, &odd, 100, NOW).unwrap(), Imported::Added);
        let r = one(&c, "initech", "x", false).unwrap();
        assert_eq!((r["locale"].as_str(), r["results"].as_i64(), r["zeroCount"].as_i64()), (Some("th"), Some(10_000), Some(1)), "never more zero-result searches than searches");
    }

    #[test]
    fn a_database_without_the_import_columns_gets_them_and_keeps_its_rows() {
        let c = crate::db::test_db();
        c.execute_batch("CREATE TABLE search_stats(id INTEGER PRIMARY KEY AUTOINCREMENT, document_id TEXT NOT NULL UNIQUE, tenant_key TEXT NOT NULL, locale TEXT NOT NULL, query TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, results INTEGER NOT NULL DEFAULT 0, zero_count INTEGER NOT NULL DEFAULT 0, last_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_key, locale, query))").unwrap();
        log(&c, "initech", "old", "th", 1, 100, NOW).unwrap();
        init(&c).unwrap();
        init(&c).unwrap();
        assert_eq!(one(&c, "initech", "old", true).unwrap()["count"], 1, "a row from before counts as this service's own");
        assert_eq!(import(&c, &strapi("s1", "initech", "old", 2, 0, NOW), 100, NOW).unwrap(), Imported::Merged);
        assert_eq!((one(&c, "initech", "old", false).unwrap()["count"].as_i64(), one(&c, "initech", "old", true).unwrap()["count"].as_i64()), (Some(3), Some(1)));
    }

    // the cases of strapi-cms/tests/search-query.test.ts
    #[test]
    fn queries_are_trimmed_lower_cased_single_spaced_and_capped() {
        assert_eq!(normalise_query("  Open   DATA  ").as_deref(), Some("open data"));
        assert_eq!(normalise_query("ข้อมูลเปิด").as_deref(), Some("ข้อมูลเปิด"));
        assert_eq!(normalise_query(&"x".repeat(300)).unwrap().chars().count(), 100);
        assert_eq!(normalise_query(""), None);
        assert_eq!(normalise_query("   "), None);
    }

    #[test]
    fn queries_that_look_like_personal_data_are_not_stored() {
        assert_eq!(normalise_query("somchai@example.com"), None);
        assert_eq!(normalise_query("081-234-5678"), None);
        assert_eq!(normalise_query("1 2345 67890 12 3"), None);
        assert_eq!(normalise_query("0812345678"), None, "a bare phone number");
        assert_eq!(normalise_query("EGDI 2026").as_deref(), Some("egdi 2026"), "a year is fine");
        assert_eq!(normalise_query("แผน 2566-2570").as_deref(), Some("แผน 2566-2570"), "a Thai year range is fine (8 digits but split)");
        assert_eq!(normalise_query("2566-2570-2575").as_deref(), Some("2566-2570-2575"), "a list of years is not a number");
        assert_eq!(normalise_query("a@b").as_deref(), Some("a@b"), "an @ without a dotted domain is not an address");
        assert_eq!(normalise_query("mail me at x@y.z please"), None, "an address anywhere in the query");
        assert_eq!(normalise_query("12345678").as_deref(), Some("12345678"), "8 digits is under the limit");
    }

    #[test]
    fn a_repeated_search_counts_up_and_remembers_the_last_result_count() {
        let c = db();
        assert!(log(&c, "initech", "open data", "th", 7, 100, NOW).unwrap());
        assert!(log(&c, "initech", "open data", "th", 0, 100, "2026-11-25T11:00:00.000Z").unwrap());
        assert!(log(&c, "initech", "open data", "th", 3, 100, "2026-11-25T12:00:00.000Z").unwrap());
        let (rows, total) = list(&c, &q(&[("tenantKey", "eq", "initech")], None)).unwrap();
        assert_eq!(total, 1);
        let r = &rows[0];
        assert_eq!((r["count"].as_i64(), r["results"].as_i64(), r["zeroCount"].as_i64()), (Some(3), Some(3), Some(1)));
        assert_eq!(r["lastAt"], "2026-11-25T12:00:00.000Z");
        assert_eq!(r["createdAt"], NOW, "created once");
        assert_eq!((r["query"].as_str(), r["locale"].as_str(), r["tenantKey"].as_str()), (Some("open data"), Some("th"), Some("initech")));
        assert!(r["documentId"].as_str().unwrap().len() > 10);
    }

    #[test]
    fn workspace_and_language_are_part_of_the_key() {
        let c = db();
        for (t, l) in [("initech", "th"), ("initech", "en"), ("acme", "th")] {
            log(&c, t, "budget", l, 1, 100, NOW).unwrap();
        }
        assert_eq!(list(&c, &q(&[], None)).unwrap().1, 3);
        assert_eq!(list(&c, &q(&[("tenantKey", "eq", "initech")], None)).unwrap().1, 2);
        assert_eq!(list(&c, &q(&[("tenantKey", "eq", "initech"), ("locale", "eq", "en")], None)).unwrap().1, 1);
    }

    #[test]
    fn a_workspace_stops_taking_new_queries_at_its_cap_but_keeps_counting_the_ones_it_has() {
        let c = db();
        assert!(log(&c, "initech", "a", "th", 1, 2, NOW).unwrap());
        assert!(log(&c, "initech", "b", "th", 1, 2, NOW).unwrap());
        assert!(!log(&c, "initech", "c", "th", 1, 2, NOW).unwrap(), "a third distinct query is dropped");
        assert!(log(&c, "initech", "a", "th", 1, 2, NOW).unwrap(), "a known one still counts");
        assert!(log(&c, "acme", "c", "th", 1, 2, NOW).unwrap(), "another workspace has its own room");
        assert_eq!(list(&c, &q(&[("tenantKey", "eq", "initech")], None)).unwrap().1, 2);
    }

    #[test]
    fn lists_sort_most_searched_first_by_default_and_page_with_a_total() {
        let c = db();
        for (word, n) in [("one", 1), ("three", 3), ("two", 2)] {
            for _ in 0..n {
                log(&c, "initech", word, "th", 1, 100, NOW).unwrap();
            }
        }
        let (rows, total) = list(&c, &q(&[], None)).unwrap();
        assert_eq!(rows.iter().map(|r| r["query"].as_str().unwrap()).collect::<Vec<_>>(), ["three", "two", "one"]);
        assert_eq!(total, 3);
        let mut p = q(&[], Some(("query", false)));
        p.page_size = 2;
        p.page = 2;
        let (rows, total) = list(&c, &p).unwrap();
        assert_eq!(rows.iter().map(|r| r["query"].as_str().unwrap()).collect::<Vec<_>>(), ["two"], "page 2 of 2 per page, A to Z: one, three | two");
        assert_eq!(total, 3);
        assert_eq!(list(&c, &q(&[("query", "contains", "t")], None)).unwrap().1, 2, "three and two");
    }

    #[test]
    fn bad_filters_and_sorts_are_refused() {
        let c = db();
        assert!(list(&c, &q(&[("tenant.key", "eq", "initech")], None)).is_err());
        assert!(list(&c, &q(&[("locale", "contains", "t")], None)).is_err());
        assert!(list(&c, &q(&[], Some(("drop table", true)))).is_err());
    }
}
