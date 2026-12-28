//! R4: the media library of the write API (/write/_media). Files live in the
//! uploads folder under one folder per tenant, so the read side's /uploads
//! route serves them unchanged; their metadata (name, mime, caption, alt text,
//! tags) is in the store's `media` table. Every call is scoped to the tenant of
//! the bearer token; another tenant's asset is a 404.
//!
//! A file moved here from Strapi (src/movein.rs) keeps the address it had
//! there, at the top of the uploads folder, so every page that shows it still
//! does: its row keeps the name as `/<name>` (`url_of`, `folder_of`).
//!
//! An uploaded JPEG, PNG or WebP image gets Strapi's formats, made as Strapi
//! makes them (`make_formats`): a `thumbnail` that fits inside 245 x 156, and
//! `large`, `medium` and `small` that fit inside 1000, 750 and 500 pixels
//! square, each only when the image is bigger than that, in the image's own
//! format, beside it in the tenant's folder. They come back as Strapi gives
//! them (`formats`, each {name, hash, ext, mime, path, width, height, size,
//! sizeInBytes, url}) and go with the image when it is deleted. A GIF keeps no
//! formats (resizing one would drop its animation), nor does anything else.
use crate::db::{Connection, OptionalExtension};
use crate::params;
use serde_json::{json, Value};

pub const DDL: &str = "
CREATE TABLE IF NOT EXISTS media(
  id INTEGER PRIMARY KEY AUTOINCREMENT, document_id TEXT NOT NULL UNIQUE, tenant TEXT NOT NULL,
  name TEXT NOT NULL, mime TEXT NOT NULL, file TEXT NOT NULL, size INTEGER NOT NULL,
  caption TEXT, alt TEXT, tags TEXT, created_at TEXT NOT NULL,
  width INTEGER, height INTEGER, formats TEXT
);
CREATE INDEX IF NOT EXISTS media_tenant ON media(tenant, id);
";

/// Creates the table, and adds width, height and formats to a table that lacks them.
pub fn ensure(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(DDL).map_err(e)?;
    let cols = conn.columns("media").map_err(e)?;
    for (c, ty) in [("width", "INTEGER"), ("height", "INTEGER"), ("formats", "TEXT")] {
        if !cols.iter().any(|x| x == c) {
            conn.execute_batch(&format!("ALTER TABLE media ADD COLUMN {c} {ty};")).map_err(e)?;
        }
    }
    Ok(())
}

/// Strapi's thumbnail box, and its responsive breakpoints (largest first).
const THUMBNAIL: (u32, u32) = (245, 156);
const BREAKPOINTS: [(&str, u32); 3] = [("large", 1000), ("medium", 750), ("small", 500)];
/// An image with more pixels than this is kept as it is: decoding it would take too much memory.
const MAX_PIXELS: u64 = 40_000_000;

/// Size in kilobytes as Strapi gives it: bytes / 1000, two decimals.
fn kb(bytes: usize) -> f64 {
    (bytes as f64 / 10.0).round() / 100.0
}

/// Makes Strapi's formats of an image just saved as `file` (in `dir`, the tenant's folder; `name` is what it was uploaded as) and
/// returns the `formats` object to keep, or None when there are none: not a JPEG, PNG or WebP, too large to decode, damaged, or
/// smaller than every format. A format that cannot be made is left out; the upload never fails over one.
pub fn make_formats(dir: &std::path::Path, tenant: &str, file: &str, name: &str, bytes: &[u8]) -> Option<Value> {
    use image::{imageops::FilterType, DynamicImage, ImageFormat};
    let fmt = image::guess_format(bytes).ok()?;
    let mime = match fmt {
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Png => "image/png",
        ImageFormat::WebP => "image/webp",
        _ => return None,
    };
    let (w, h) = dimensions(bytes)?;
    let mut wanted: Vec<(&str, u32, u32)> = Vec::new();
    if w > THUMBNAIL.0 || h > THUMBNAIL.1 {
        wanted.push(("thumbnail", THUMBNAIL.0, THUMBNAIL.1));
    }
    for (key, bp) in BREAKPOINTS {
        if w > bp || h > bp {
            wanted.push((key, bp, bp));
        }
    }
    if wanted.is_empty() || (w as u64) * (h as u64) > MAX_PIXELS {
        return None;
    }
    let mut reader = image::ImageReader::with_format(std::io::Cursor::new(bytes), fmt);
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(512 * 1024 * 1024);
    reader.limits(limits);
    let img = reader.decode().ok()?;
    let ext = file.rsplit_once('.').map(|(_, x)| format!(".{}", x.to_ascii_lowercase())).unwrap_or_default();
    let mut out = serde_json::Map::new();
    for (key, bw, bh) in wanted {
        let r = img.resize(bw, bh, FilterType::CatmullRom);
        let mut buf: Vec<u8> = Vec::new();
        let made = match fmt {
            // Strapi's (sharp's) default quality for a JPEG; a JPEG has no alpha
            ImageFormat::Jpeg => image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 80).encode_image(&r.to_rgb8()).is_ok(),
            ImageFormat::Png => r.write_to(&mut std::io::Cursor::new(&mut buf), ImageFormat::Png).is_ok(),
            _ => DynamicImage::ImageRgba8(r.to_rgba8()).write_to(&mut std::io::Cursor::new(&mut buf), ImageFormat::WebP).is_ok(),
        };
        let f = format!("{key}_{file}");
        if !made || std::fs::write(dir.join(&f), &buf).is_err() {
            continue;
        }
        let hash = f.rsplit_once('.').map_or(f.as_str(), |(stem, _)| stem).to_string();
        out.insert(key.to_string(), json!({
            "name": format!("{key}_{name}"), "hash": hash, "ext": ext, "mime": mime, "path": null,
            "width": r.width(), "height": r.height(), "size": kb(buf.len()), "sizeInBytes": buf.len(), "url": url_of(tenant, &f),
        }));
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

/// The files of an asset's formats, beside the asset's own file (`folder_of`), to delete with it.
pub fn format_files(a: &Asset) -> Vec<String> {
    let Some(v) = a.formats.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok()) else { return vec![] };
    v.as_object()
        .into_iter()
        .flatten()
        .filter_map(|(_, f)| f.get("url").and_then(Value::as_str).and_then(|u| u.rsplit('/').next()))
        .filter(|n| plain(n))
        .map(str::to_string)
        .collect()
}

/// A file name and nothing more: no folder in it, nothing hidden, so joined to a folder it stays inside it.
pub fn plain(name: &str) -> bool {
    !name.is_empty() && name.len() <= 200 && !name.starts_with('.') && !name.chars().any(|c| c == '/' || c == '\\' || c == ':' || c.is_control())
}

/// The folder an asset's files are in: its tenant's, or the top of the uploads folder for one moved from Strapi.
pub fn folder_of(uploads: &str, tenant: &str, file: &str) -> std::path::PathBuf {
    let top = std::path::Path::new(uploads);
    if file.starts_with('/') { top.to_path_buf() } else { top.join(safe(tenant)) }
}

/// Deletes an asset's file and its formats, unless another asset has the same file (a Strapi file that two workspaces' pages
/// show was moved for both).
pub fn delete_files(conn: &Connection, uploads: &str, tenant: &str, a: &Asset) {
    let shared: i64 = conn.query_row("SELECT COUNT(*) FROM media WHERE file=?1 AND file LIKE '/%'", params![a.file], |r| r.get(0)).unwrap_or(1);
    if shared > 0 {
        return;
    }
    let folder = folder_of(uploads, tenant, &a.file);
    let name = a.file.strip_prefix('/').unwrap_or(&a.file);
    if plain(name) {
        let _ = std::fs::remove_file(folder.join(name));
    }
    for f in format_files(a) {
        let _ = std::fs::remove_file(folder.join(f));
    }
}

/// Width and height in pixels, read from the header of a PNG, GIF, JPEG or
/// WebP file; None for anything else (or a damaged header).
pub fn dimensions(b: &[u8]) -> Option<(u32, u32)> {
    let be32 = |i: usize| b.get(i..i + 4).map(|x| u32::from_be_bytes([x[0], x[1], x[2], x[3]]));
    let le16 = |i: usize| b.get(i..i + 2).map(|x| u16::from_le_bytes([x[0], x[1]]) as u32);
    let le24 = |i: usize| b.get(i..i + 3).map(|x| x[0] as u32 | (x[1] as u32) << 8 | (x[2] as u32) << 16);
    let dims = |w: u32, h: u32| if w > 0 && h > 0 { Some((w, h)) } else { None };
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        return if b.get(12..16) == Some(b"IHDR") { dims(be32(16)?, be32(20)?) } else { None };
    }
    if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        return dims(le16(6)?, le16(8)?);
    }
    if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        return match b.get(12..16)? {
            b"VP8X" => dims(le24(24)? + 1, le24(27)? + 1),
            b"VP8L" => {
                if *b.get(20)? != 0x2f { return None; }
                let v = u32::from_le_bytes([*b.get(21)?, *b.get(22)?, *b.get(23)?, *b.get(24)?]);
                dims((v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1)
            }
            b"VP8 " => {
                if b.get(23..26)? != [0x9d, 0x01, 0x2a] { return None; }
                dims(le16(26)? & 0x3fff, le16(28)? & 0x3fff)
            }
            _ => None,
        };
    }
    if b.starts_with(&[0xff, 0xd8]) {
        let mut i = 2;
        while i + 4 <= b.len() {
            if b[i] != 0xff { return None; }
            let m = b[i + 1];
            if m == 0xff { i += 1; continue; }
            if m == 0xd8 || m == 0x01 || (0xd0..=0xd7).contains(&m) { i += 2; continue; }
            let len = u16::from_be_bytes([b[i + 2], b[i + 3]]) as usize;
            // SOF0-SOF15 except DHT (c4), JPG (c8) and DAC (cc)
            if (0xc0..=0xcf).contains(&m) && ![0xc4, 0xc8, 0xcc].contains(&m) {
                let h = b.get(i + 5..i + 7)?;
                let w = b.get(i + 7..i + 9)?;
                return dims(u16::from_be_bytes([w[0], w[1]]) as u32, u16::from_be_bytes([h[0], h[1]]) as u32);
            }
            i += 2 + len;
        }
    }
    None
}

pub struct Asset {
    pub id: i64,
    pub document_id: String,
    pub name: String,
    pub mime: String,
    pub file: String,
    pub size: i64,
    pub caption: Option<String>,
    pub alt: Option<String>,
    pub tags: Option<String>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    /// Strapi's formats (`make_formats`), as JSON text; None when the asset has none
    pub formats: Option<String>,
}

fn e<E: std::fmt::Display>(x: E) -> String {
    x.to_string()
}

/// Letters, digits, dot, dash and underscore only; no path can come out of it.
pub fn safe(name: &str) -> String {
    let s: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' }).collect();
    let s = s.trim_start_matches('.').to_string();
    if s.is_empty() { "file".into() } else { s.chars().take(100).collect() }
}

/// The kinds of file a library takes, by the name's ending, which is also what /uploads serves them as. A page or a script is
/// none of them: kept here it would run at the address of whoever serves it.
const KINDS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "svg", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
    "odt", "ods", "odp", "rtf", "txt", "csv", "json", "zip", "epub", "mp3", "m4a", "ogg", "wav", "mp4", "webm", "mov", "vtt", "srt"];

pub fn accepted(name: &str) -> bool {
    safe(name).rsplit_once('.').is_some_and(|(_, x)| KINDS.contains(&x.to_ascii_lowercase().as_str()))
}

/// The policy every file but a PDF, a sound or a video goes out of /uploads with (`served`): opened at that address on its
/// own, a page or a drawing still shows, pictures kept inside it too, but runs no script, sends no form and loads nothing
/// from elsewhere.
pub const SANDBOX: &str = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";

/// The headers /uploads (main.rs) adds to every file it serves, whatever its kind, a file moved in from Strapi too, which
/// never passed `accepted`: `nosniff`, so a browser takes the type the name gives and never guesses another from the
/// content, and `SANDBOX`. A picture, sound or video a page embeds is not affected by either. A PDF, a sound or a video goes
/// without the sandbox, so the browser's own viewer or player opens it (one opened on its own would not load its own sound
/// or video under `default-src 'none'`); none of them runs script. Studio's media route leaves a PDF out the same way
/// (webx-studio/app/api/strapi/[...path]/route.ts).
pub async fn served(mut res: axum::response::Response) -> axum::response::Response {
    use axum::http::{header, HeaderValue};
    let h = res.headers_mut();
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    let kind = h.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").trim_start().to_ascii_lowercase();
    let viewer = kind.starts_with("application/pdf") || kind.starts_with("audio/") || kind.starts_with("video/");
    if !viewer { h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(SANDBOX)); }
    res
}

pub fn url_of(tenant: &str, file: &str) -> String {
    match file.strip_prefix('/') {
        Some(moved) => format!("/uploads/{moved}"),
        None => format!("/uploads/{}/{}", safe(tenant), file),
    }
}

/// The asset as an entry's media field keeps it: the shape Strapi gives a populated file, which is what public-site draws.
pub fn as_field(tenant: &str, a: &Asset) -> Value {
    let formats = a.formats.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok()).unwrap_or(Value::Null);
    json!({"id": a.id, "documentId": a.document_id, "name": a.name, "alternativeText": a.alt, "caption": a.caption,
        "width": a.width, "height": a.height, "formats": formats, "mime": a.mime, "size": kb(a.size.max(0) as usize), "url": url_of(tenant, &a.file)})
}

pub fn to_json(tenant: &str, a: &Asset) -> Value {
    let url = url_of(tenant, &a.file);
    let formats = a.formats.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok()).unwrap_or(Value::Null);
    // the thumbnail where there is one, as Studio's media library shows it; the file itself otherwise
    let thumbnail = formats.get("thumbnail").and_then(|t| t.get("url")).and_then(Value::as_str).map_or_else(|| url.clone(), str::to_string);
    json!({"id": a.id, "documentId": a.document_id, "url": url, "thumbnailUrl": thumbnail, "mime": a.mime, "name": a.name,
        "size": a.size, "width": a.width, "height": a.height, "formats": formats, "caption": a.caption, "alt": a.alt, "tags": a.tags})
}

fn row(r: &crate::db::Row) -> crate::db::Result<Asset> {
    Ok(Asset { id: r.get(0)?, document_id: r.get(1)?, name: r.get(2)?, mime: r.get(3)?, file: r.get(4)?, size: r.get(5)?, caption: r.get(6)?, alt: r.get(7)?, tags: r.get(8)?, width: r.get(9)?, height: r.get(10)?, formats: r.get(11)? })
}
const COLS: &str = "id, document_id, name, mime, file, size, caption, alt, tags, width, height, formats";

#[allow(clippy::too_many_arguments)]
pub fn insert(conn: &Connection, tenant: &str, document_id: &str, name: &str, mime: &str, file: &str, size: i64, dims: Option<(u32, u32)>, formats: Option<&Value>, now: &str) -> Result<Asset, String> {
    let (w, h) = dims.map_or((None, None), |(w, h)| (Some(w as i64), Some(h as i64)));
    let formats = formats.map(Value::to_string);
    conn.execute("INSERT INTO media(document_id, tenant, name, mime, file, size, created_at, width, height, formats) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)", params![document_id, tenant, name, mime, file, size, now, w, h, formats]).map_err(e)?;
    get(conn, tenant, document_id)?.ok_or_else(|| "media: row vanished".to_string())
}

pub fn get(conn: &Connection, tenant: &str, document_id: &str) -> Result<Option<Asset>, String> {
    conn.query_row(&format!("SELECT {COLS} FROM media WHERE tenant=?1 AND document_id=?2"), params![tenant, document_id], row).optional().map_err(e)
}

/// The tenant's asset with this number.
pub fn by_id(conn: &Connection, tenant: &str, id: i64) -> Result<Option<Asset>, String> {
    conn.query_row(&format!("SELECT {COLS} FROM media WHERE tenant=?1 AND id=?2"), params![tenant, id], row).optional().map_err(e)
}

/// Newest first; `search` matches name, caption, alt text and tags (case-insensitive).
pub fn list(conn: &Connection, tenant: &str, search: Option<&str>, page: usize, size: usize) -> Result<(Vec<Asset>, usize), String> {
    let like = format!("%{}%", search.unwrap_or("").replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"));
    // LIKE ignores the case of ASCII letters in SQLite; ILIKE does in Postgres
    let filter = format!("tenant=?1 AND (?2='%%' OR name {l} ?2 ESCAPE '\\' OR caption {l} ?2 ESCAPE '\\' OR alt {l} ?2 ESCAPE '\\' OR tags {l} ?2 ESCAPE '\\')", l = conn.like());
    let total: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM media WHERE {filter}"), params![tenant, like], |r| r.get(0)).map_err(e)?;
    let mut st = conn.prepare(&format!("SELECT {COLS} FROM media WHERE {filter} ORDER BY id DESC LIMIT ?3 OFFSET ?4")).map_err(e)?;
    let rows = st.query_map(params![tenant, like, size as i64, ((page - 1) * size) as i64], row).map_err(e)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(e)?);
    }
    Ok((out, total as usize))
}

/// A key that is absent from `patch` is left alone; an explicit null clears it.
pub fn update(conn: &Connection, tenant: &str, document_id: &str, patch: &Value) -> Result<Option<Asset>, String> {
    if get(conn, tenant, document_id)?.is_none() {
        return Ok(None);
    }
    for (key, col) in [("caption", "caption"), ("alt", "alt"), ("tags", "tags")] {
        if let Some(v) = patch.get(key) {
            let val: Option<&str> = v.as_str();
            if !v.is_null() && val.is_none() {
                return Err(format!("{key} must be text or null"));
            }
            conn.execute(&format!("UPDATE media SET {col}=?1 WHERE tenant=?2 AND document_id=?3"), params![val, tenant, document_id]).map_err(e)?;
        }
    }
    get(conn, tenant, document_id)
}

/// Deletes the row and returns it (the caller removes the file).
pub fn remove(conn: &Connection, tenant: &str, document_id: &str) -> Result<Option<Asset>, String> {
    let a = get(conn, tenant, document_id)?;
    if a.is_some() {
        conn.execute("DELETE FROM media WHERE tenant=?1 AND document_id=?2", params![tenant, document_id]).map_err(e)?;
    }
    Ok(a)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let c = crate::db::test_db();
        ensure(&c).unwrap();
        c
    }
    fn add(c: &Connection, tenant: &str, id: &str, name: &str) -> Asset {
        insert(c, tenant, id, name, "image/png", &format!("{id}-{name}"), 3, None, None, "2026-01-01T00:00:00.000Z").unwrap()
    }

    #[test]
    fn dimensions_from_headers() {
        let png = [&b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"[..], &[0, 0, 1, 0, 0, 0, 0, 0x80]].concat();
        assert_eq!(dimensions(&png), Some((256, 128)));
        assert_eq!(dimensions(b"GIF89a\x20\x00\x10\x00"), Some((32, 16)));
        // JPEG: SOI, an APP0 segment, then SOF0 (height 20, width 30)
        let jpg = [0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 20, 0, 30, 3];
        assert_eq!(dimensions(&jpg), Some((30, 20)));
        // WebP: VP8X (canvas 100 x 50), VP8L (64 x 32), VP8 lossy (40 x 24)
        let mut x = b"RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0".to_vec();
        x.extend([99, 0, 0, 49, 0, 0]);
        assert_eq!(dimensions(&x), Some((100, 50)));
        let v = 63u32 | (31 << 14);
        let mut l = b"RIFF\0\0\0\0WEBPVP8L\0\0\0\0\x2f".to_vec();
        l.extend(v.to_le_bytes());
        assert_eq!(dimensions(&l), Some((64, 32)));
        let mut p = b"RIFF\0\0\0\0WEBPVP8 \0\0\0\0\0\0\0".to_vec();
        p.extend([0x9d, 0x01, 0x2a, 40, 0, 24, 0]);
        assert_eq!(dimensions(&p), Some((40, 24)));
        assert_eq!(dimensions(b"not an image"), None);
        assert_eq!(dimensions(&png[..20]), None, "truncated");
        assert_eq!(dimensions(&[]), None);
    }

    #[test]
    fn dimensions_are_stored_and_returned() {
        let c = db();
        let a = insert(&c, "acme", "a1", "x.png", "image/png", "f", 3, Some((30, 20)), None, "2026-01-01T00:00:00.000Z").unwrap();
        let j = to_json("acme", &a);
        assert_eq!((j["width"].as_i64(), j["height"].as_i64()), (Some(30), Some(20)));
        assert!(to_json("acme", &add(&c, "acme", "a2", "y.pdf"))["width"].is_null());
    }

    #[test]
    fn a_table_without_dimensions_is_upgraded() {
        let c = crate::db::test_db();
        c.execute_batch("CREATE TABLE media(id INTEGER PRIMARY KEY AUTOINCREMENT, document_id TEXT NOT NULL UNIQUE, tenant TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, file TEXT NOT NULL, size INTEGER NOT NULL, caption TEXT, alt TEXT, tags TEXT, created_at TEXT NOT NULL);
            INSERT INTO media(document_id, tenant, name, mime, file, size, created_at) VALUES ('o','acme','n','image/png','f',1,'t');").unwrap();
        ensure(&c).unwrap();
        ensure(&c).unwrap();
        assert!(get(&c, "acme", "o").unwrap().unwrap().width.is_none());
    }

    /// An image of `w` x `h` in `fmt`, as bytes.
    fn picture(w: u32, h: u32, fmt: image::ImageFormat) -> Vec<u8> {
        let img = image::RgbImage::from_fn(w, h, |x, y| image::Rgb([(x % 251) as u8, (y % 241) as u8, 120]));
        let mut buf = Vec::new();
        image::DynamicImage::ImageRgb8(img).write_to(&mut std::io::Cursor::new(&mut buf), fmt).unwrap();
        buf
    }
    fn folder(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("webx-formats-{tag}-{}", crate::write::random_hex(4)));
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn size_of(f: &Value, key: &str) -> (u64, u64) {
        (f[key]["width"].as_u64().unwrap(), f[key]["height"].as_u64().unwrap())
    }

    #[test]
    fn a_large_image_gets_every_format_strapi_makes_in_its_own_format() {
        let d = folder("png");
        let bytes = picture(1200, 800, image::ImageFormat::Png);
        std::fs::write(d.join("ab12cd-photo.png"), &bytes).unwrap();
        let f = make_formats(&d, "acme", "ab12cd-photo.png", "photo.png", &bytes).unwrap();
        assert_eq!(size_of(&f, "thumbnail"), (234, 156), "inside 245 x 156");
        assert_eq!(size_of(&f, "large"), (1000, 667));
        assert_eq!(size_of(&f, "medium"), (750, 500));
        assert_eq!(size_of(&f, "small"), (500, 333));
        let t = &f["thumbnail"];
        assert_eq!(t["name"], "thumbnail_photo.png");
        assert_eq!(t["hash"], "thumbnail_ab12cd-photo");
        assert_eq!((t["ext"].as_str(), t["mime"].as_str()), (Some(".png"), Some("image/png")));
        assert!(t["path"].is_null());
        assert_eq!(t["url"], "/uploads/acme/thumbnail_ab12cd-photo.png");
        let on_disk = std::fs::read(d.join("thumbnail_ab12cd-photo.png")).unwrap();
        assert_eq!(t["sizeInBytes"].as_u64(), Some(on_disk.len() as u64));
        assert_eq!(dimensions(&on_disk), Some((234, 156)), "a real image of that size");
        let a = Asset { id: 1, document_id: "d".into(), name: "photo.png".into(), mime: "image/png".into(), file: "ab12cd-photo.png".into(), size: 1, caption: None, alt: None, tags: None, width: Some(1200), height: Some(800), formats: Some(f.to_string()) };
        let mut files = format_files(&a);
        files.sort();
        assert_eq!(files, ["large_ab12cd-photo.png", "medium_ab12cd-photo.png", "small_ab12cd-photo.png", "thumbnail_ab12cd-photo.png"]);
        let j = to_json("acme", &a);
        assert_eq!(j["thumbnailUrl"], "/uploads/acme/thumbnail_ab12cd-photo.png", "the library shows the thumbnail");
        assert_eq!(j["formats"]["small"]["width"], 500);
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn a_format_is_made_only_when_the_image_is_bigger_than_it() {
        let d = folder("jpg");
        let jpg = picture(800, 600, image::ImageFormat::Jpeg);
        let f = make_formats(&d, "acme", "x-a.jpg", "a.jpg", &jpg).unwrap();
        let mut keys: Vec<&str> = f.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort();
        assert_eq!(keys, ["medium", "small", "thumbnail"], "800 wide: no large");
        assert_eq!(f["medium"]["mime"], "image/jpeg");
        assert_eq!(dimensions(&std::fs::read(d.join("medium_x-a.jpg")).unwrap()), Some((750, 563)));
        let only_thumb = make_formats(&d, "acme", "y-b.png", "b.png", &picture(400, 300, image::ImageFormat::Png)).unwrap();
        assert_eq!(only_thumb.as_object().unwrap().len(), 1);
        assert!(make_formats(&d, "acme", "z-c.png", "c.png", &picture(200, 100, image::ImageFormat::Png)).is_none(), "smaller than every format");
        assert!(make_formats(&d, "acme", "w-d.pdf", "d.pdf", b"%PDF-1.4 not an image").is_none());
        assert!(make_formats(&d, "acme", "g.gif", "g.gif", b"GIF89a\x20\x00\x10\x00").is_none(), "a GIF keeps its animation");
        let webp = picture(600, 300, image::ImageFormat::WebP);
        let wf = make_formats(&d, "acme", "v-e.webp", "e.webp", &webp).unwrap();
        assert_eq!((wf["small"]["mime"].as_str(), size_of(&wf, "small")), (Some("image/webp"), (500, 250)));
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn a_page_or_a_script_is_not_taken() {
        for n in ["a.PNG", "report.pdf", "data.csv", "logo.svg", "รูป.jpg"] { assert!(accepted(n), "{n}"); }
        for n in ["x.html", "x.HTM", "x.svgz", "x.js", "x.xhtml", "x.xml", "x.png.html", "x.exe", "file", "x.", "x.png/", "x.html\0.exe"] { assert!(!accepted(n), "{n}"); }
        assert!(!accepted(&format!("{}.png", "a".repeat(120))), "the ending is cut off, so it is not one");
    }

    #[test]
    fn names_cannot_escape_the_folder() {
        assert_eq!(safe("../../etc/passwd"), "_.._etc_passwd");
        assert!(!safe("a/b\\c").contains('/') && !safe("a/b\\c").contains('\\'));
        assert_eq!(safe(""), "file");
        assert_eq!(safe("..."), "file");
        assert_eq!(safe("รูป ภาพ.png"), "_______.png");
    }

    #[test]
    fn list_is_per_tenant_newest_first_and_searchable() {
        let c = db();
        add(&c, "acme", "a1", "logo.png");
        add(&c, "acme", "a2", "banner.png");
        add(&c, "initech", "b1", "logo.png");
        let (rows, total) = list(&c, "acme", None, 1, 25).unwrap();
        assert_eq!((total, rows[0].document_id.as_str()), (2, "a2"));
        update(&c, "acme", "a1", &json!({"caption": "Our Logo", "tags": "brand"})).unwrap();
        assert_eq!(list(&c, "acme", Some("brand"), 1, 25).unwrap().1, 1);
        assert_eq!(list(&c, "acme", Some("our logo"), 1, 25).unwrap().1, 1);
        assert_eq!(list(&c, "acme", Some("100%"), 1, 25).unwrap().1, 0, "wildcards are literal");
        assert_eq!(list(&c, "acme", None, 2, 1).unwrap().0.len(), 1);
    }

    #[test]
    fn update_leaves_absent_keys_and_null_clears() {
        let c = db();
        add(&c, "acme", "a1", "x.png");
        update(&c, "acme", "a1", &json!({"caption": "c", "alt": "a"})).unwrap();
        let a = update(&c, "acme", "a1", &json!({"alt": null})).unwrap().unwrap();
        assert_eq!((a.caption.as_deref(), a.alt.as_deref()), (Some("c"), None));
        assert!(update(&c, "acme", "a1", &json!({"caption": 5})).is_err());
    }

    #[test]
    fn another_tenant_sees_nothing() {
        let c = db();
        add(&c, "acme", "a1", "x.png");
        assert!(get(&c, "initech", "a1").unwrap().is_none());
        assert!(update(&c, "initech", "a1", &json!({"caption": "x"})).unwrap().is_none());
        assert!(remove(&c, "initech", "a1").unwrap().is_none());
        assert!(get(&c, "acme", "a1").unwrap().is_some());
        assert_eq!(remove(&c, "acme", "a1").unwrap().unwrap().file, "a1-x.png");
        assert!(get(&c, "acme", "a1").unwrap().is_none());
    }
}
