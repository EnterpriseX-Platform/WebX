//! Page views (docs/page-views.md): how often a workspace's public pages were loaded on each day, counted without counting anyone.
//! One row for each workspace and day, and a row holds a total and nothing else: no address, user agent, cookie, path, referrer,
//! language or visitor id is stored, and none is read to decide what to count. The one thing a caller's address is used for is the
//! limit on how often one address may be counted, which main.rs keeps in memory (`rate_limited_to`); it is written nowhere.
//!
//! Counted by `POST /api/page-views?tenant=<key>`, which a public site's beacon calls once for each page load, and a site's beacon is
//! off unless the site's build switched it on (public-site/lib/pageViews.ts). Read by `GET /internal/page-views`, with the service
//! credential, for the Enterprise Overview's Visits card (webx-studio/lib/enterprise/traffic.md). A day is a UTC day. Nothing is
//! copied in from anywhere: counting begins when a site's beacon is switched on.
use crate::db::Connection;
use serde_json::{json, Value};

pub const DDL: &str = "
CREATE TABLE IF NOT EXISTS page_views(
  tenant_key TEXT NOT NULL,
  day TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_key, day)
);
";

/// How many page loads one address may have counted in a window (`visitors::RATE_WINDOW_MS`, a minute). A person loads a few pages
/// a minute; an office that shares one address loads more, so this is four times the limit of the other visitors' routes.
pub const RATE_LIMIT: u32 = 120;

/// The most days one read may ask for, both ends included. The Overview asks for 180.
pub const MAX_DAYS: i64 = 400;

const MS_PER_DAY: i64 = 86_400_000;

fn e<E: std::fmt::Display>(x: E) -> String {
    x.to_string()
}

/// The table, if this database does not have it yet (idempotent, and it changes nothing that is there).
pub fn init(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(DDL).map_err(e)
}

/// The day a time falls on, as the table keeps days: the UTC calendar day of `ms` (epoch milliseconds), written YYYY-MM-DD.
pub fn day_of(ms: i64) -> String {
    crate::jobs::iso(ms)[..10].to_string()
}

/// The epoch milliseconds at which a real calendar day begins (UTC), for a day written exactly YYYY-MM-DD; None for anything else
/// (February 30th, a time of day, another way of writing a date).
fn day_start(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' || !b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit()) {
        return None;
    }
    let ms = crate::jobs::parse_iso(&format!("{s}T00:00:00Z"))?;
    // a real day comes back as it went in; February 30th would come back as March 2nd
    (day_of(ms) == s).then_some(ms)
}

/// Both ends of a range of days a read asks for are real days, `from` is not after `to`, and there are at most MAX_DAYS of them.
pub fn check_range(from: &str, to: &str) -> Result<(), String> {
    let f = day_start(from).ok_or("from is not a day: write it YYYY-MM-DD")?;
    let t = day_start(to).ok_or("to is not a day: write it YYYY-MM-DD")?;
    if f > t {
        return Err("from is after to".into());
    }
    if (t - f) / MS_PER_DAY + 1 > MAX_DAYS {
        return Err(format!("at most {MAX_DAYS} days at a time"));
    }
    Ok(())
}

/// Whether a request's own headers ask not to be counted: Do Not Track (`DNT: 1`) or Global Privacy Control (`Sec-GPC: 1`). The
/// beacon does not send such a visitor's request at all; this is the same rule at this end, for a request that comes some other way.
pub fn asks_not_to_be_counted(dnt: Option<&str>, gpc: Option<&str>) -> bool {
    [dnt, gpc].iter().any(|v| v.is_some_and(|v| v.trim() == "1"))
}

/// Count one page load for a workspace on a day. One statement, so two loads at once are both counted.
pub fn count(conn: &Connection, tenant_key: &str, day: &str) -> Result<(), String> {
    conn.execute(
        // `page_views.views`, not `views`: Postgres cannot tell the stored column from the new row's in this place
        "INSERT INTO page_views(tenant_key, day, views) VALUES (?1, ?2, 1) ON CONFLICT(tenant_key, day) DO UPDATE SET views = page_views.views + 1",
        crate::params![tenant_key, day],
    )
    .map(|_| ())
    .map_err(e)
}

/// The days of a workspace from `from` to `to` (both included) that have a count, oldest first, with their totals. A day nothing was
/// counted on has no row: it is a day without a figure, which is not a day with none.
pub fn days(conn: &Connection, tenant_key: &str, from: &str, to: &str) -> Result<Vec<(String, i64)>, String> {
    conn.query_map(
        "SELECT day, views FROM page_views WHERE tenant_key = ?1 AND day >= ?2 AND day <= ?3 ORDER BY day",
        crate::params![tenant_key, from, to],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
    )
    .map_err(e)
}

/// What `GET /internal/page-views` was asked, after main.rs decoded the query string into pairs: `workspace` (optional), `from` and
/// `to`. Anything else is refused, as is a parameter given twice, so a mistyped one is not silently ignored.
pub struct Asked {
    pub workspace: Option<String>,
    pub from: String,
    pub to: String,
}

pub fn asked(pairs: &[(String, String)]) -> Result<Asked, String> {
    let (mut workspace, mut from, mut to) = (None, None, None);
    for (k, v) in pairs {
        let slot = match k.as_str() {
            "workspace" => &mut workspace,
            "from" => &mut from,
            "to" => &mut to,
            other => return Err(format!("unsupported parameter {other}")),
        };
        if slot.replace(v.clone()).is_some() {
            return Err(format!("{k} is given twice"));
        }
    }
    let (Some(from), Some(to)) = (from, to) else { return Err("from and to are required".into()) };
    check_range(&from, &to)?;
    Ok(Asked { workspace: workspace.filter(|w: &String| !w.trim().is_empty()), from, to })
}

/// The days a read asked for, or None when no workspace of the key it named is registered (a 404, decision D9: never another
/// workspace's figures). Naming none asks for the first workspace, as the visitors' routes file under it.
pub fn read(conn: &Connection, a: &Asked) -> Result<Option<Vec<(String, i64)>>, String> {
    let key = match a.workspace.as_deref().map(|w| w.trim().to_lowercase()) {
        Some(k) => match crate::registry::get(conn, &k)? {
            Some(_) => k,
            None => return Ok(None),
        },
        None => match crate::registry::default_key(conn) {
            Some(k) => k,
            None => return Ok(None),
        },
    };
    days(conn, &key, &a.from, &a.to).map(Some)
}

/// The answer as the Overview reads it: a list with a row for each day that has a count.
pub fn rows_json(days: &[(String, i64)]) -> Value {
    Value::Array(days.iter().map(|(date, views)| json!({"date": date, "views": views})).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: &str = "2026-12-15T10:00:00.000Z";

    fn db() -> Connection {
        let c = crate::db::test_db();
        crate::registry::init(&c).unwrap();
        init(&c).unwrap();
        c
    }
    fn tenant(c: &Connection, key: &str) {
        crate::registry::upsert(c, key, &json!({"engine": "strapi", "publicTemplate": "gov-portal"}), NOW).unwrap();
    }
    fn pairs(q: &[(&str, &str)]) -> Vec<(String, String)> {
        q.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }
    /// days as a read gives them
    fn want(rows: &[(&str, i64)]) -> Vec<(String, i64)> {
        rows.iter().map(|(d, n)| (d.to_string(), *n)).collect()
    }

    #[test]
    fn a_load_adds_one_to_its_workspace_and_day_and_nothing_else() {
        let c = db();
        for _ in 0..3 {
            count(&c, "initech", "2026-12-14").unwrap();
        }
        count(&c, "initech", "2026-12-15").unwrap();
        count(&c, "acme", "2026-12-14").unwrap();
        assert_eq!(days(&c, "initech", "2026-12-01", "2026-12-31").unwrap(), want(&[("2026-12-14", 3), ("2026-12-15", 1)]));
        assert_eq!(days(&c, "acme", "2026-12-01", "2026-12-31").unwrap(), want(&[("2026-12-14", 1)]), "another workspace's loads are its own");
        assert_eq!(days(&c, "globex", "2026-12-01", "2026-12-31").unwrap(), want(&[]), "a workspace nothing was counted for has no days");
    }

    #[test]
    fn a_row_holds_the_workspace_the_day_and_the_total_and_nothing_a_visitor_could_be_told_by() {
        let c = db();
        count(&c, "initech", "2026-12-14").unwrap();
        // rowid is how Postgres keeps SQLite's implicit one (db.rs): a row number, not data
        let cols: Vec<String> = c.columns("page_views").unwrap().into_iter().filter(|x| x != "rowid").collect();
        assert_eq!(cols, ["tenant_key", "day", "views"], "a new column is a new thing stored: change this test on purpose, and the how-to with it");
    }

    #[test]
    fn a_range_is_both_ends_included_and_oldest_first() {
        let c = db();
        for (day, n) in [("2026-12-15", 4), ("2026-12-12", 1), ("2026-12-14", 3), ("2026-12-16", 5), ("2026-12-13", 2)] {
            for _ in 0..n {
                count(&c, "initech", day).unwrap();
            }
        }
        assert_eq!(days(&c, "initech", "2026-12-13", "2026-12-15").unwrap(), want(&[("2026-12-13", 2), ("2026-12-14", 3), ("2026-12-15", 4)]));
        assert_eq!(days(&c, "initech", "2026-12-14", "2026-12-14").unwrap(), want(&[("2026-12-14", 3)]), "one day is a range");
        assert_eq!(days(&c, "initech", "2027-01-01", "2027-01-31").unwrap(), want(&[]));
    }

    #[test]
    fn a_day_is_a_utc_day() {
        assert_eq!(day_of(0), "1970-01-01");
        let end = day_start("2026-12-14").unwrap() + MS_PER_DAY - 1;
        assert_eq!((day_of(end), day_of(end + 1)), ("2026-12-14".to_string(), "2026-12-15".to_string()), "the day turns at midnight UTC, seven in the morning in Thailand");
        assert_eq!(day_of(day_start("2024-02-29").unwrap() + 12 * 3_600_000), "2024-02-29", "a leap day");
        assert_eq!(day_of(day_start("2026-12-31").unwrap() + MS_PER_DAY), "2027-01-01", "and a year's end");
    }

    #[test]
    fn only_a_real_day_written_year_month_day_is_a_day() {
        for ok in ["2026-12-14", "2024-02-29", "2000-01-01", "2026-12-31"] {
            assert!(day_start(ok).is_some(), "{ok}");
        }
        for bad in [
            "", "2026-12-1", "2026-1-14", "26-12-14", "2026/12/14", "20261214", "2026-12-14T00:00:00Z", "2026-12-14 ", " 2026-12-14", "2026-02-29", "2026-02-30", "2026-13-01",
            "2026-00-10", "2026-12-00", "2026-12-32", "2026-04-31", "+026-12-14", "\u{ff12}\u{ff10}\u{ff12}\u{ff16}-12-14", "2026-12-1\u{096a}",
        ] {
            assert!(day_start(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn a_range_that_may_be_asked_for() {
        assert!(check_range("2026-06-18", "2026-12-14").is_ok());
        assert!(check_range("2026-12-14", "2026-12-14").is_ok());
        assert!(check_range("2026-12-15", "2026-12-14").unwrap_err().contains("after"));
        assert!(check_range("2026-02-30", "2026-12-14").unwrap_err().starts_with("from "));
        assert!(check_range("2026-01-01", "soon").unwrap_err().starts_with("to "));
        // exactly MAX_DAYS days is allowed, one more is not
        let first = day_start("2026-01-01").unwrap();
        assert!(check_range("2026-01-01", &day_of(first + (MAX_DAYS - 1) * MS_PER_DAY)).is_ok());
        assert!(check_range("2026-01-01", &day_of(first + MAX_DAYS * MS_PER_DAY)).unwrap_err().contains("400"));
    }

    #[test]
    fn do_not_track_and_global_privacy_control_are_not_counted_and_nothing_else_is_taken_for_either() {
        assert!(asks_not_to_be_counted(Some("1"), None));
        assert!(asks_not_to_be_counted(None, Some("1")));
        assert!(asks_not_to_be_counted(Some(" 1 "), Some("0")));
        assert!(asks_not_to_be_counted(Some("0"), Some("1")));
        assert!(!asks_not_to_be_counted(None, None));
        assert!(!asks_not_to_be_counted(Some("0"), Some("0")), "0 is the visitor saying it is fine");
        assert!(!asks_not_to_be_counted(Some("unspecified"), Some("")));
        assert!(!asks_not_to_be_counted(Some("yes"), Some("true")), "only the value the standards give counts");
    }

    #[test]
    fn what_a_read_is_asked_is_checked_before_anything_is_looked_up() {
        let ok = asked(&pairs(&[("workspace", "initech"), ("from", "2026-06-18"), ("to", "2026-12-14")])).unwrap();
        assert_eq!((ok.workspace.as_deref(), ok.from.as_str(), ok.to.as_str()), (Some("initech"), "2026-06-18", "2026-12-14"));
        assert_eq!(asked(&pairs(&[("from", "2026-06-18"), ("to", "2026-12-14")])).unwrap().workspace, None, "a workspace is optional");
        assert_eq!(asked(&pairs(&[("workspace", " "), ("from", "2026-06-18"), ("to", "2026-12-14")])).unwrap().workspace, None, "and a blank one is none");
        for (what, q) in [
            ("no from", pairs(&[("to", "2026-12-14")])),
            ("no to", pairs(&[("from", "2026-12-14")])),
            ("nothing", pairs(&[])),
            ("a stray parameter", pairs(&[("from", "2026-12-01"), ("to", "2026-12-14"), ("key", "x")])),
            ("a parameter twice", pairs(&[("from", "2026-12-01"), ("to", "2026-12-14"), ("to", "2026-12-15")])),
            ("a workspace twice", pairs(&[("workspace", "a1"), ("workspace", "b1"), ("from", "2026-12-01"), ("to", "2026-12-14")])),
            ("a date that is not one", pairs(&[("from", "2026-02-30"), ("to", "2026-12-14")])),
            ("backwards", pairs(&[("from", "2026-12-14"), ("to", "2026-12-01")])),
            ("too many days", pairs(&[("from", "2020-01-01"), ("to", "2026-12-14")])),
        ] {
            assert!(asked(&q).is_err(), "{what}");
        }
    }

    #[test]
    fn a_read_answers_for_the_workspace_it_names_never_for_another_and_not_at_all_for_one_that_is_not_registered() {
        let c = db();
        tenant(&c, "acme");
        tenant(&c, "initech");
        count(&c, "initech", "2026-12-14").unwrap();
        count(&c, "acme", "2026-12-14").unwrap();
        count(&c, "acme", "2026-12-14").unwrap();
        // counted for a key nobody registered (nothing in this service does that, and the table does not stop it): never read back
        count(&c, "ghost", "2026-12-14").unwrap();
        let ask = |w: Option<&str>| {
            let mut q = vec![("from", "2026-12-01"), ("to", "2026-12-31")];
            if let Some(w) = w {
                q.push(("workspace", w));
            }
            read(&c, &asked(&pairs(&q)).unwrap()).unwrap()
        };
        assert_eq!(ask(Some("initech")), Some(want(&[("2026-12-14", 1)])));
        assert_eq!(ask(Some("INITECH")), Some(want(&[("2026-12-14", 1)])), "a key in capitals is that workspace, as everywhere else");
        assert_eq!(ask(Some("acme")), Some(want(&[("2026-12-14", 2)])));
        assert_eq!(ask(Some("ghost")), None);
        assert_eq!(ask(Some("nobody")), None);
        assert_eq!(ask(None), Some(want(&[("2026-12-14", 2)])), "none named: the first workspace made, acme");
        let empty = db();
        assert_eq!(read(&empty, &asked(&pairs(&[("from", "2026-12-01"), ("to", "2026-12-31")])).unwrap()).unwrap(), None, "none named and none registered");
    }

    #[test]
    fn the_answer_is_the_list_the_overview_reads() {
        assert_eq!(rows_json(&want(&[("2026-12-13", 412), ("2026-12-14", 0)])).to_string(), r#"[{"date":"2026-12-13","views":412},{"date":"2026-12-14","views":0}]"#);
        assert_eq!(rows_json(&[]).to_string(), "[]");
    }

    #[test]
    fn making_the_table_again_changes_nothing_that_is_there() {
        let c = db();
        count(&c, "initech", "2026-12-14").unwrap();
        init(&c).unwrap();
        init(&c).unwrap();
        assert_eq!(days(&c, "initech", "2026-12-14", "2026-12-14").unwrap(), want(&[("2026-12-14", 1)]));
    }
}
