//! Rotating the key personal data is encrypted with (WEBX_PII_KEY): every value sealed under the old key is opened and sealed
//! again under the new one, in one transaction, so a failure part-way leaves the database as it was. What it covers is
//! everything pii.rs, files.rs and outbox.rs seal: the personal-data fields of the form collections' records, the files kept
//! with them, and mails still waiting in the outbox.
//!
//!   WEBX_PII_KEY=<old> WEBX_PII_KEY_NEW=<new> webx-control rotate-pii --dry-run    reads everything, writes nothing
//!   WEBX_PII_KEY=<old> WEBX_PII_KEY_NEW=<new> webx-control rotate-pii              rotates
//!
//! Run it with the service stopped (a form sent meanwhile would be sealed under the old key after the rotation read the
//! table), then start the service with the new key. A value that already opens under the new key is counted and left alone,
//! so running it again after a rotation that committed is harmless; a value that opens under neither key stops the whole
//! rotation, naming the row, and nothing is written. Plain text an import kept as it was stays plain (it is counted).
use crate::db::Connection;
use crate::pii::{self, Pii};
use serde_json::Value;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    /// records rows looked at, and of them the ones with a value sealed again
    pub records: usize,
    pub records_changed: usize,
    /// personal-data values sealed again, already under the new key, and kept in plain text by an import
    pub values: usize,
    pub already_new: usize,
    pub plain: usize,
    pub files: usize,
    pub files_already_new: usize,
    /// outbox fields (recipient, subject, text) of mails not yet sent
    pub mail_fields: usize,
    pub mail_fields_already_new: usize,
}

impl Report {
    pub fn summary(&self) -> String {
        format!(
            "records: {} looked at, {} changed ({} values sealed again, {} already under the new key, {} plain text left as it was); \
             files: {} sealed again, {} already under the new key; waiting mails: {} fields sealed again, {} already under the new key",
            self.records, self.records_changed, self.values, self.already_new, self.plain, self.files, self.files_already_new, self.mail_fields, self.mail_fields_already_new
        )
    }
}

enum Turn<T> {
    Again(T),
    AlreadyNew,
}

fn text(old: &Pii, new: &Pii, v: &str) -> Result<Turn<String>, String> {
    match old.decrypt(v) {
        Ok(plain) => new.encrypt(&plain).map(Turn::Again),
        Err(_) if new.decrypt(v).is_ok() => Ok(Turn::AlreadyNew),
        Err(m) => Err(m),
    }
}

fn bytes(old: &Pii, new: &Pii, v: &[u8]) -> Result<Turn<Vec<u8>>, String> {
    match old.decrypt_bytes(v) {
        Ok(plain) => new.encrypt_bytes(&plain).map(Turn::Again),
        Err(_) if new.decrypt_bytes(v).is_ok() => Ok(Turn::AlreadyNew),
        Err(m) => Err(m),
    }
}

fn e(err: impl std::fmt::Display) -> String {
    err.to_string()
}

/// Seal everything again under `new`; with `dry_run` every value is opened and sealed but nothing is written.
pub fn rotate(conn: &Connection, old: &Pii, new: &Pii, dry_run: bool) -> Result<Report, String> {
    let tx = conn.transaction_immediate().map_err(e)?;
    let mut r = Report::default();

    let rows: Vec<(i64, String, String, String)> = tx
        .query_map("SELECT id, collection, document_id, data FROM records ORDER BY id", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
        .map_err(e)?;
    for (id, collection, doc, data) in rows {
        let fields = pii::fields_of(&collection);
        if fields.is_empty() {
            continue;
        }
        r.records += 1;
        let mut v: Value = serde_json::from_str(&data).map_err(|m| format!("{collection} {doc}: the stored row is not JSON ({m})"))?;
        let Some(obj) = v.as_object_mut() else { continue };
        let mut changed = false;
        for f in fields {
            let Some(Value::String(s)) = obj.get(*f) else { continue };
            if s.is_empty() {
                continue;
            }
            if !pii::looks_encrypted(s) {
                r.plain += 1;
                continue;
            }
            match text(old, new, s).map_err(|m| format!("{collection} {doc}, field {f}: {m} (it opens under neither key; nothing was changed)"))? {
                Turn::Again(sealed) => {
                    obj.insert((*f).to_string(), Value::String(sealed));
                    r.values += 1;
                    changed = true;
                }
                Turn::AlreadyNew => r.already_new += 1,
            }
        }
        if changed {
            r.records_changed += 1;
            if !dry_run {
                tx.execute("UPDATE records SET data = ?1 WHERE id = ?2", crate::params![v.to_string(), id]).map_err(e)?;
            }
        }
    }

    let files: Vec<(i64, String, Vec<u8>)> = tx.query_map("SELECT id, document_id, data FROM files ORDER BY id", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).map_err(e)?;
    for (id, doc, data) in files {
        match bytes(old, new, &data).map_err(|m| format!("file {doc}: {m} (it opens under neither key; nothing was changed)"))? {
            Turn::Again(sealed) => {
                r.files += 1;
                if !dry_run {
                    tx.execute("UPDATE files SET data = ?1 WHERE id = ?2", crate::params![sealed, id]).map_err(e)?;
                }
            }
            Turn::AlreadyNew => r.files_already_new += 1,
        }
    }

    // a sent mail keeps nothing (its fields are wiped); one waiting, or given up on and kept a week, holds them sealed
    let mails: Vec<(i64, String, String, String, String)> = tx
        .query_map("SELECT id, document_id, to_addr, subject, body FROM outbox WHERE sent_ms IS NULL ORDER BY id", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)))
        .map_err(e)?;
    for (id, doc, to, subject, body) in mails {
        let mut out = [to, subject, body];
        let mut changed = false;
        for (i, name) in ["recipient", "subject", "text"].iter().enumerate() {
            if out[i].is_empty() {
                continue;
            }
            match text(old, new, &out[i]).map_err(|m| format!("waiting mail {doc}, {name}: {m} (it opens under neither key; nothing was changed)"))? {
                Turn::Again(sealed) => {
                    out[i] = sealed;
                    r.mail_fields += 1;
                    changed = true;
                }
                Turn::AlreadyNew => r.mail_fields_already_new += 1,
            }
        }
        if changed && !dry_run {
            let [to, subject, body] = out;
            tx.execute("UPDATE outbox SET to_addr = ?1, subject = ?2, body = ?3 WHERE id = ?4", crate::params![to, subject, body, id]).map_err(e)?;
        }
    }

    if dry_run {
        tx.rollback().map_err(e)?;
    } else {
        tx.commit().map_err(e)?;
    }
    Ok(r)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const OLD: &str = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
    fn key(b: u8) -> Pii {
        use base64::{engine::general_purpose::STANDARD as B64, Engine};
        Pii::from_base64(&B64.encode([b; 32])).unwrap()
    }
    fn db() -> Connection {
        let c = crate::db::test_db();
        crate::records::init(&c).unwrap();
        c.execute_batch(crate::files::DDL).unwrap();
        c.execute_batch(crate::outbox::DDL).unwrap();
        c
    }
    fn put(c: &Connection, collection: &str, doc: &str, data: Value) {
        c.execute("INSERT INTO records(collection, document_id, tenant_key, data, created_at, updated_at) VALUES (?1,?2,'hub',?3,'t','t')", crate::params![collection, doc, data.to_string()]).unwrap();
    }
    fn row(c: &Connection, doc: &str) -> Value {
        serde_json::from_str(&c.query_row("SELECT data FROM records WHERE document_id = ?1", crate::params![doc], |r| r.get::<_, String>(0)).unwrap()).unwrap()
    }
    /// a complaint, an imported plain-text contact message, a page view-like row with no personal data, a file and a waiting mail
    fn seed(c: &Connection, old: &Pii) -> Vec<u8> {
        put(c, "complaint", "c1", json!({"ref": "HUB-1", "name": old.encrypt("สมชาย").unwrap(), "email": old.encrypt("s@x.th").unwrap(), "phone": "", "subject": "เรื่อง"}));
        put(c, "contact-message", "m1", json!({"name": "imported plain", "email": old.encrypt("p@x.th").unwrap()}));
        put(c, "faq-vote", "v1", json!({"name": "not personal data here"}));
        let pdf = b"%PDF-1.4 evidence".to_vec();
        crate::files::store(c, old, "hub", "complaint", "a.pdf", "application/pdf", &pdf, "t").unwrap();
        crate::outbox::enqueue(c, old, &crate::outbox::Mail { kind: "complaint-ack", tenant_key: Some("hub".into()), to: "s@x.th".into(), subject: "รับเรื่อง".into(), text: "ข้อความ".into() }, 0).unwrap();
        pdf
    }

    #[test]
    fn everything_sealed_under_the_old_key_opens_under_the_new_one_and_no_longer_under_the_old() {
        let (c, old, new) = (db(), Pii::from_base64(OLD).unwrap(), key(7));
        let pdf = seed(&c, &old);
        let r = rotate(&c, &old, &new, false).unwrap();
        assert_eq!((r.records, r.records_changed, r.values, r.plain, r.files, r.mail_fields), (2, 2, 3, 1, 1, 3), "{}", r.summary());
        let mut c1 = row(&c, "c1");
        assert!(pii::open(&old, "complaint", &mut c1.clone()).is_err(), "the old key no longer opens it");
        pii::open(&new, "complaint", &mut c1).unwrap();
        assert_eq!((c1["name"].as_str(), c1["email"].as_str(), c1["subject"].as_str(), c1["ref"].as_str()), (Some("สมชาย"), Some("s@x.th"), Some("เรื่อง"), Some("HUB-1")));
        assert_eq!(row(&c, "m1")["name"], "imported plain", "plain text stays plain");
        assert_eq!(row(&c, "v1")["name"], "not personal data here", "a collection without personal data is not touched");
        let doc: String = c.query_row("SELECT document_id FROM files", [], |r| r.get(0)).unwrap();
        assert_eq!(crate::files::load(&c, &new, &doc).unwrap().unwrap().bytes, pdf);
        assert!(crate::files::load(&c, &old, &doc).is_err());
        let to: String = c.query_row("SELECT to_addr FROM outbox", [], |r| r.get(0)).unwrap();
        assert_eq!(new.decrypt(&to).unwrap(), "s@x.th");
    }

    #[test]
    fn a_dry_run_writes_nothing_and_a_second_run_finds_everything_already_rotated() {
        let (c, old, new) = (db(), Pii::from_base64(OLD).unwrap(), key(7));
        seed(&c, &old);
        let before = row(&c, "c1");
        let dry = rotate(&c, &old, &new, true).unwrap();
        assert_eq!((dry.values, dry.files, dry.mail_fields), (3, 1, 3));
        assert_eq!(row(&c, "c1"), before, "a dry run changes nothing");
        rotate(&c, &old, &new, false).unwrap();
        let again = rotate(&c, &old, &new, false).unwrap();
        assert_eq!((again.values, again.already_new, again.files, again.files_already_new, again.mail_fields, again.mail_fields_already_new), (0, 3, 0, 1, 0, 3), "{}", again.summary());
    }

    #[test]
    fn a_value_that_opens_under_neither_key_stops_the_rotation_and_nothing_is_written() {
        let (c, old, new, stranger) = (db(), Pii::from_base64(OLD).unwrap(), key(7), key(9));
        seed(&c, &old);
        put(&c, "registration", "r9", json!({"email": stranger.encrypt("x@y.th").unwrap()}));
        let before = row(&c, "c1");
        let err = rotate(&c, &old, &new, false).unwrap_err();
        assert!(err.contains("registration r9, field email") && err.contains("nothing was changed"), "{err}");
        assert_eq!(row(&c, "c1"), before, "the rows before it were not changed either");
    }
}
