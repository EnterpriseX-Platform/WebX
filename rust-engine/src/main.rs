//! webx-read-engine: a read-only stand-in for Strapi's public REST API, for
//! public-site builds (docs/rust-engine-plan.md). It serves a snapshot written
//! by tools/export-snapshot.mjs and answers the requests listed in
//! docs/engine-contract.md, section 6. Started with --db it also has a write API
//! (write.rs, /write/*, one bearer token per tenant); otherwise no writes.
//!
//!   webx-read-engine [--snapshot snapshot/snapshot.json | --db snapshot/engine.db] [--port 1338] [--uploads ../strapi-cms/public/uploads]
//!   webx-read-engine import [--snapshot snapshot/snapshot.json] [--db snapshot/engine.db]
//!   webx-read-engine move-in --from <export folder> --uploads <folder> [--db snapshot/engine.db] [--apply] [--replace]
//!
//! `import` writes the snapshot into the engine's own SQLite store (store.rs,
//! docs/target-architecture.md track R2); `--db` then starts the engine from
//! that store instead of the export file. Reads are identical either way.
//! `move-in` adds one workspace from Strapi, drafts and files included, to a
//! store the engine serves and Studio writes to (movein.rs, track R5).

mod acting;
mod db;
mod media;
mod movein;
mod query;
mod store;
mod write;

use axum::{
    body::Bytes,
    extract::{Path, RawQuery, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Json, Response},
    routing::{any, get},
    Router,
};
use query::{Populate, Query};
use serde_json::{json, Map, Value};
use std::sync::{Arc, Mutex, RwLock};
use tower_http::services::ServeDir;

pub struct Snapshot {
    pub doc: Value,
    pub default_tenant: String,
    pub tenants: Vec<String>,
}

impl Snapshot {
    pub fn load(text: &str) -> Result<Self, String> {
        Self::from_doc(serde_json::from_str(text).map_err(|e| format!("snapshot: {e}"))?)
    }

    pub fn from_doc(doc: Value) -> Result<Self, String> {
        if doc.get("format") != Some(&json!(1)) { return Err("snapshot: unsupported format (expected 1)".into()); }
        let tenants: Vec<String> = doc["tenants"].as_array().map(|a| a.iter().filter_map(|t| t.as_str().map(str::to_string)).collect()).unwrap_or_default();
        // a snapshot that names no default has its first tenant as one
        let default_tenant = doc["defaultTenant"].as_str().map(str::to_string).or_else(|| tenants.first().cloned()).unwrap_or_default();
        Ok(Snapshot { doc, default_tenant, tenants })
    }

    /// Strapi's tenant middleware under decision D9 (engine-contract.md, section 2): the tenant ?tenant=<key>
    /// names, even one no tenant has, whose rows are then none, so the read is empty and never another
    /// tenant's; the snapshot's default tenant only when the request names no tenant.
    fn tenant(&self, asked: Option<&str>) -> String {
        match asked { Some(t) if !t.is_empty() => t.to_string(), _ => self.default_tenant.clone() }
    }

    fn attrs_of_type(&self, plural: &str) -> Option<&Map<String, Value>> {
        self.doc["schema"]["types"].get(plural)?.get("attrs")?.as_object()
    }

    fn attrs_of_component(&self, uid: &str) -> Option<&Map<String, Value>> {
        self.doc["schema"]["components"].get(uid)?.get("attrs")?.as_object()
    }

    fn rows(&self, plural: &str, q: &Query) -> Option<Vec<Value>> {
        let by_tenant = self.doc["data"].get(plural)?;
        let tenant = self.tenant(q.tenant.as_deref());
        let locale = q.locale.as_deref().unwrap_or("th");
        Some(by_tenant.get(&tenant).and_then(|l| l.get(locale)).and_then(Value::as_array).cloned().unwrap_or_default())
    }

    /// Keep what the request asks for: scalar fields (or only `fields`), and
    /// populatable attributes only when `populate` names them.
    fn trim(&self, entry: &Value, attrs: Option<&Map<String, Value>>, pop: &Populate, fields: Option<&[String]>) -> Value {
        let Some(obj) = entry.as_object() else { return entry.clone() };
        let empty = Map::new();
        let attrs = attrs.unwrap_or(&empty);
        let mut out = Map::new();
        for (k, v) in obj {
            match attrs.get(k) {
                Some(attr) => {
                    let inner = match pop {
                        Populate::None => continue,
                        Populate::Star => Populate::None,
                        Populate::Some(list) => match list.iter().find(|(n, _)| n == k) { Some((_, inner)) => inner.clone(), None => continue },
                    };
                    out.insert(k.clone(), self.trim_attr(v, attr, &inner));
                }
                None => {
                    if let Some(f) = fields {
                        if k != "id" && k != "documentId" && !f.iter().any(|x| x == k) { continue; }
                    }
                    out.insert(k.clone(), v.clone());
                }
            }
        }
        Value::Object(out)
    }

    fn trim_attr(&self, v: &Value, attr: &Value, inner: &Populate) -> Value {
        match attr["type"].as_str() {
            Some("component") => {
                let comp = self.attrs_of_component(attr["component"].as_str().unwrap_or(""));
                match v {
                    Value::Array(items) => Value::Array(items.iter().map(|i| self.trim(i, comp, inner, None)).collect()),
                    Value::Null => Value::Null,
                    one => self.trim(one, comp, inner, None),
                }
            }
            Some("dynamiczone") => match v {
                Value::Array(items) => Value::Array(items.iter().map(|i| {
                    let comp = self.attrs_of_component(i["__component"].as_str().unwrap_or(""));
                    self.trim(i, comp, inner, None)
                }).collect()),
                other => other.clone(),
            },
            // media and relations: exported one level deep, served as they are
            _ => v.clone(),
        }
    }
}

/// Strapi quirk, kept for byte-identical builds: in a sorted list, the sort
/// fields come first in each entry (in sort order), then the rest as usual.
fn sort_fields_first(v: Value, sort: &[&str]) -> Value {
    let Value::Object(mut m) = v else { return v };
    if sort.is_empty() { return Value::Object(m); }
    let mut out = Map::new();
    for f in sort { if let Some(x) = m.shift_remove(*f) { out.insert(f.to_string(), x); } }
    out.extend(m);
    Value::Object(out)
}

/// The served content plus, with --db, the store the write API saves to.
pub struct App {
    eng: RwLock<write::Engine>,
    conn: Option<Mutex<db::Connection>>,
    /// where uploaded files go (the same folder /uploads serves)
    uploads: String,
    /// who a write is for, from webx-control's signed token (src/acting.rs); None: the write token alone decides
    acting: Option<acting::Acting>,
}
type Shared = Arc<App>;

fn error(status: StatusCode, name: &str, message: &str) -> Response {
    (status, Json(json!({"data": null, "error": {"status": status.as_u16(), "name": name, "message": message, "details": {}}}))).into_response()
}
fn not_found() -> Response { error(StatusCode::NOT_FOUND, "NotFoundError", "Not Found") }

async fn api(State(app): State<Shared>, Path(rest): Path<String>, RawQuery(raw): RawQuery) -> Response {
    let guard = app.eng.read().unwrap();
    let s = &guard.snap;
    let q = match query::parse(raw.as_deref().unwrap_or("")) {
        Ok(q) => q,
        Err(msg) => return error(StatusCode::BAD_REQUEST, "ValidationError", &format!("webx-read-engine: {msg}")),
    };
    let parts: Vec<&str> = rest.trim_end_matches('/').split('/').collect();
    match parts.as_slice() {
        ["tenants", "keys"] => match s.doc["special"].get("tenants/keys") { Some(v) => Json(v.clone()).into_response(), None => not_found() },
        ["tenants", "resolve"] => {
            let t = s.tenant(q.tenant.as_deref());
            match s.doc["special"]["tenants/resolve"].get(&t) { Some(v) => Json(v.clone()).into_response(), None => not_found() }
        }
        [plural] => {
            let Some(mut rows) = s.rows(plural, &q) else { return not_found() };
            if let Some(f) = &q.filters { rows.retain(|r| query::matches(f, r)); }
            if !q.sort.is_empty() {
                rows.sort_by(|a, b| {
                    for (field, desc) in &q.sort {
                        let o = query::compare(a, b, field);
                        let o = if *desc { o.reverse() } else { o };
                        if o != std::cmp::Ordering::Equal { return o; }
                    }
                    std::cmp::Ordering::Equal
                });
            }
            let total = rows.len();
            let page_count = total.div_ceil(q.page_size);
            let attrs = s.attrs_of_type(plural);
            let sort_fields: Vec<&str> = q.sort.iter().map(|(f, _)| f.as_str()).collect();
            let data: Vec<Value> = rows.iter().skip((q.page - 1) * q.page_size).take(q.page_size)
                .map(|r| sort_fields_first(s.trim(r, attrs, &q.populate, q.fields.as_deref()), &sort_fields)).collect();
            Json(json!({"data": data, "meta": {"pagination": {"page": q.page, "pageSize": q.page_size, "pageCount": page_count, "total": total}}})).into_response()
        }
        [plural, document_id] => {
            let Some(rows) = s.rows(plural, &q) else { return not_found() };
            match rows.iter().find(|r| r["documentId"].as_str() == Some(document_id)) {
                Some(r) => Json(json!({"data": s.trim(r, s.attrs_of_type(plural), &q.populate, q.fields.as_deref()), "meta": {}})).into_response(),
                None => not_found(),
            }
        }
        _ => not_found(),
    }
}

/// What the person a write is for may do there (src/acting.rs): None when it may go ahead, else the refusal.
#[allow(clippy::too_many_arguments)]
fn police(app: &App, a: &acting::Acting, conn: &Mutex<db::Connection>, c: &acting::Claims, now: i64, method: &Method, tenant: &str, parts: &[&str]) -> Option<Response> {
    use acting::Access;
    let deny = |m: String| Some(error(StatusCode::FORBIDDEN, "ForbiddenError", &m));
    let role = c.role.clone().unwrap_or_else(|| "none".into());
    let media = parts.first() == Some(&"_media");
    let (action, kind, id): (&str, String, Option<&str>) = match (method.as_str(), parts) {
        ("GET", _) => ("read", String::new(), None),
        ("POST", ["_media"]) => ("upload", "_media".into(), None),
        ("PUT", ["_media", id]) => ("update", "_media".into(), Some(*id)),
        ("DELETE", ["_media", id]) => ("delete", "_media".into(), Some(*id)),
        ("POST", [p]) => ("create", p.to_string(), None),
        ("PUT", [p, id]) => ("update", p.to_string(), Some(*id)),
        ("DELETE", [p, id]) => ("delete", p.to_string(), Some(*id)),
        ("POST", [p, id, "publish" | "unpublish"]) => ("publish", p.to_string(), Some(*id)),
        _ => return None, // no such route: the router answers it
    };
    match acting::access(c, action) {
        Access::None => return deny(format!("Your role ({role}) does not permit this in this workspace.")),
        Access::Own => {
            let owner = id.and_then(|i| store::owner_of(&conn.lock().unwrap(), &kind, tenant, i));
            if owner.as_deref() != Some(c.uid.as_str()) {
                return deny(format!("Your role ({role}) changes only what was made for you."));
            }
        }
        Access::All => {}
    }
    // a custom role takes away per content type (by uid); media are not covered by custom roles
    if !media && action != "read" && c.custom_role.is_some() {
        let uid = app.eng.read().unwrap().types().get("data").and_then(|d| d.as_array()).and_then(|types| {
            types.iter().find(|t| t.get("pluralName").and_then(|v| v.as_str()) == Some(kind.as_str())).and_then(|t| t.get("uid")).and_then(|v| v.as_str()).map(str::to_string)
        });
        match a.custom_role(c, uid.as_deref().unwrap_or(""), now) {
            Err(m) => return Some(error(StatusCode::SERVICE_UNAVAILABLE, "ServiceUnavailableError", &m)),
            Ok(Some(perm)) if !acting::custom_allows(&perm, action) => return deny("This custom role does not permit this action on this content type.".into()),
            _ => {}
        }
    }
    None
}

fn werr(e: write::WErr) -> Response {
    let status = StatusCode::from_u16(e.status).unwrap();
    (status, Json(json!({"data": null, "error": {"status": e.status, "name": e.name, "message": e.message, "details": e.details}}))).into_response()
}

/// The write API, /write/<plural>[/<documentId>[/publish|unpublish]], every call
/// scoped to the tenant of the bearer token (docs/engine-contract.md, section 8).
async fn write_api(State(app): State<Shared>, method: Method, headers: HeaderMap, Path(rest): Path<String>, RawQuery(raw): RawQuery, body: Bytes) -> Response {
    let Some(conn) = &app.conn else { return error(StatusCode::METHOD_NOT_ALLOWED, "MethodNotAllowedError", "webx-read-engine: started without --db, the write API is off") };
    let token = headers.get("authorization").and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "));
    let tenant = match token.and_then(|t| store::token_tenant(&conn.lock().unwrap(), &write::sha256_hex(t))) {
        Some(t) => t,
        None => return error(StatusCode::UNAUTHORIZED, "UnauthorizedError", "Missing or invalid token"),
    };
    let q: std::collections::HashMap<&str, &str> = raw.as_deref().unwrap_or("").split('&').filter_map(|p| p.split_once('=')).collect();
    let parts: Vec<&str> = rest.trim_end_matches('/').split('/').collect();
    // R3/C4: with webx-control's link set, a write is believed only for someone, on its signed token for this token's tenant, and held
    // to that person's role (src/acting.rs); the write token alone is refused
    let who = match &app.acting {
        None => None,
        Some(a) => {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
            match a.check(headers.get("x-webx-acting").and_then(|v| v.to_str().ok()), &tenant, now) {
                Ok(c) => Some((c, now)),
                Err(m) => return error(StatusCode::FORBIDDEN, "ForbiddenError", &m),
            }
        }
    };
    if let (Some(a), Some((c, now))) = (&app.acting, &who) {
        if let Some(refusal) = police(&app, a, conn, c, *now, &method, &tenant, &parts) { return refusal; }
    }
    let owner = who.as_ref().map(|(c, _)| c.uid.clone());
    if parts[0] == "_media" { return media_api(&app, conn, &method, &tenant, &parts[1..], &q, &headers, &body, owner.as_deref()); }
    // what is not a plain parameter (filters[...], sort) goes through the read API's query parser
    let rest_query = raw.as_deref().unwrap_or("").split('&').filter(|p| !["page=", "pageSize=", "status=", "_q=", "locale=", "access="].iter().any(|k| p.starts_with(k))).collect::<Vec<_>>().join("&");
    let parsed = match query::parse(&rest_query) { Ok(p) => p, Err(m) => return error(StatusCode::BAD_REQUEST, "ValidationError", &format!("webx-read-engine: {m}")) };
    let search = q.get("_q").map(|v| query::percent_decode(v));
    let locale = q.get("locale").copied().unwrap_or("th");
    let num = |k: &str, d: usize| q.get(k).and_then(|v| v.parse::<usize>().ok()).filter(|n| *n >= 1).unwrap_or(d);
    let mut json_body: Value = if body.is_empty() { Value::Null } else {
        match serde_json::from_slice(&body) { Ok(v) => v, Err(_) => return error(StatusCode::BAD_REQUEST, "ValidationError", "body is not JSON") }
    };
    let mut eng = app.eng.write().unwrap();
    // a tenant with a token is a tenant of this engine, so the read API stops falling back to the default
    if !eng.snap.tenants.contains(&tenant) { eng.snap.tenants.push(tenant.clone()); }
    // a media field names a file of the tenant's library: what is kept is the whole file, which the public site can draw
    if matches!((method.as_str(), parts.as_slice()), ("POST", [_]) | ("PUT", [_, _])) {
        if let Some(data) = json_body.get_mut("data").and_then(Value::as_object_mut) {
            let c = conn.lock().unwrap();
            let find = |r: &write::FileRef| {
                let asset = match r {
                    write::FileRef::Id(id) => media::by_id(&c, &tenant, *id),
                    write::FileRef::Document(d) => media::get(&c, &tenant, d),
                };
                asset.map(|a| a.map(|a| media::as_field(&tenant, &a)))
            };
            if let Err(e) = write::fill_files(&eng.snap, parts[0], data, &find) { return werr(e); }
        }
    }
    let result: Result<(Value, Vec<write::Persist>), write::WErr> = match (method.as_str(), parts.as_slice()) {
        ("GET", ["_types"]) => Ok((eng.types(), vec![])),
        ("GET", [p]) => eng.list(p, &tenant, locale, q.get("status").copied(), parsed.filters.as_ref(), &parsed.sort, search.as_deref(), num("page", 1), num("pageSize", 25).min(100)).map(|v| (v, vec![])),
        ("GET", [p, id]) => eng.get(p, &tenant, locale, id).map(|v| (v, vec![])),
        ("POST", [p]) => eng.create(p, &tenant, locale, &json_body),
        ("PUT", [p, id]) => eng.update(p, &tenant, locale, id, &json_body),
        ("DELETE", [p, id]) => (if q.contains_key("locale") { eng.remove(p, &tenant, locale, id) } else { eng.remove_all(p, &tenant, id) }).map(|ps| (json!({"data": null, "meta": {}}), ps)),
        ("POST", [p, id, "publish"]) => eng.publish(p, &tenant, locale, id),
        ("POST", [p, id, "unpublish"]) => eng.unpublish(p, &tenant, locale, id),
        _ => return error(StatusCode::NOT_FOUND, "NotFoundError", "Not Found"),
    };
    let (mut out, persist) = match result { Ok(x) => x, Err(e) => return werr(e) };
    let mut c = conn.lock().unwrap();
    for op in persist {
        let r = match op {
            write::Persist::SaveDraft { plural, tenant, locale, doc_id, data } => store::save_draft(&c, &plural, &tenant, &locale, &doc_id, &data),
            write::Persist::DeleteDraft { plural, tenant, locale, doc_id } => store::delete_draft(&c, &plural, &tenant, &locale, &doc_id),
            write::Persist::Published { plural, tenant, locale } => store::rewrite_published(&mut c, &plural, &tenant, &locale, &eng.published_rows(&plural, &tenant, &locale)),
        };
        if let Err(m) = r { return error(StatusCode::INTERNAL_SERVER_ERROR, "InternalServerError", &m); }
    }
    // an entry made for someone is theirs (src/acting.rs), for an author's "own"
    if let (Some(o), "POST", [p]) = (owner.as_deref(), method.as_str(), parts.as_slice()) {
        if let Some(id) = out.get("data").and_then(|d| d.get("documentId")).and_then(|v| v.as_str()) {
            if let Err(m) = store::set_owner(&c, p, &tenant, id, o) { return error(StatusCode::INTERNAL_SERVER_ERROR, "InternalServerError", &m); }
        }
    }
    // a list asked with access=1, for a screen that offers changing its entries: which of them this person's change, and which their
    // delete, would be refused, as `police` answers each (Studio reads it: webx-studio lib/cms/governance.ts, entryAccess). Without
    // webx-control's link the write token alone decides, and nothing is refused
    if let (Some(a), Some((cl, now)), "GET", [p]) = (&app.acting, &who, method.as_str(), parts.as_slice()) {
        if q.get("access") == Some(&"1") {
            drop(c);
            drop(eng);
            let ids: Vec<String> = out["data"].as_array().map(|rows| rows.iter().filter_map(|r| r["documentId"].as_str().map(str::to_string)).collect()).unwrap_or_default();
            if let Some(cannot) = cannot_of(&ids, |m, id| police(&app, a, conn, cl, *now, m, &tenant, &[*p, id])) {
                out["meta"]["cannot"] = cannot;
            }
        }
    }
    Json(out).into_response()
}

/// For EntryList.cannot (webx-studio lib/cms/types.ts): the documentIds among `ids` whose change, and those whose delete, `check` refuses
/// the person (403). A check that cannot be answered now (any other answer: webx-control not reached for a custom role) is asked no
/// more, and then there is no answer, as Studio gives none.
fn cannot_of(ids: &[String], check: impl Fn(&Method, &str) -> Option<Response>) -> Option<Value> {
    let mut answer = Map::new();
    for (key, method) in [("update", Method::PUT), ("delete", Method::DELETE)] {
        let mut refused = Vec::new();
        for id in ids {
            match check(&method, id) {
                None => {}
                Some(r) if r.status() == StatusCode::FORBIDDEN => refused.push(Value::String(id.clone())),
                Some(_) => return None,
            }
        }
        answer.insert(key.into(), Value::Array(refused));
    }
    Some(Value::Object(answer))
}

/// R4, /write/_media: upload (raw body, ?name=), library list, edit, delete. Tenant-scoped.
#[allow(clippy::too_many_arguments)]
fn media_api(app: &App, conn: &Mutex<db::Connection>, method: &Method, tenant: &str, rest: &[&str], q: &std::collections::HashMap<&str, &str>, headers: &HeaderMap, body: &Bytes, owner: Option<&str>) -> Response {
    let fail = |m: String| error(StatusCode::INTERNAL_SERVER_ERROR, "InternalServerError", &m);
    let dir = std::path::Path::new(&app.uploads).join(media::safe(tenant));
    let num = |k: &str, d: usize| q.get(k).and_then(|v| v.parse::<usize>().ok()).filter(|n| *n >= 1).unwrap_or(d);
    match (method.as_str(), rest) {
        ("POST", []) => {
            if body.is_empty() { return error(StatusCode::BAD_REQUEST, "ValidationError", "the body is the file; it is empty"); }
            let name = q.get("name").map(|n| query::percent_decode(n)).filter(|n| !n.is_empty()).unwrap_or_else(|| "file".into());
            if !media::accepted(&name) { return error(StatusCode::BAD_REQUEST, "ValidationError", "this kind of file is not accepted: pictures, documents, data files, sound and video are"); }
            let mime = headers.get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("application/octet-stream").to_string();
            let file = format!("{}-{}", write::random_hex(6), media::safe(&name));
            if let Err(e) = std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(dir.join(&file), body)) { return fail(format!("cannot save the file: {e}")); }
            // Strapi's formats of an image, made before the store is locked: resizing a large image takes a moment,
            // so the runtime moves its other tasks off this thread meanwhile (as src/db.rs does)
            let make = || media::make_formats(&dir, tenant, &file, &name, body);
            let formats = match tokio::runtime::Handle::try_current() {
                Ok(h) if matches!(h.runtime_flavor(), tokio::runtime::RuntimeFlavor::MultiThread) => tokio::task::block_in_place(make),
                _ => make(),
            };
            let c = conn.lock().unwrap();
            let made = media::insert(&c, tenant, &write::random_hex(12), &name, &mime, &file, body.len() as i64, media::dimensions(body), formats.as_ref(), &write::now_iso());
            if made.is_err() {
                for f in formats.iter().flat_map(|v| v.as_object()).flatten().filter_map(|(_, f)| f["url"].as_str()).filter_map(|u| u.rsplit('/').next()) {
                    let _ = std::fs::remove_file(dir.join(media::safe(f)));
                }
            }
            match made {
                Ok(a) => {
                    // made for someone (src/acting.rs): theirs, for an author's "own"
                    if let Some(o) = owner {
                        if let Err(m) = store::set_owner(&c, "_media", tenant, &a.document_id, o) { return fail(m); }
                    }
                    Json(json!({"data": media::to_json(tenant, &a), "meta": {}})).into_response()
                }
                Err(m) => { let _ = std::fs::remove_file(dir.join(&file)); fail(m) }
            }
        }
        ("GET", []) => {
            let c = conn.lock().unwrap();
            let (page, size) = (num("page", 1), num("pageSize", 25).min(100));
            let search = q.get("search").map(|v| query::percent_decode(v));
            match media::list(&c, tenant, search.as_deref(), page, size) {
                Ok((rows, total)) => Json(json!({"data": rows.iter().map(|a| media::to_json(tenant, a)).collect::<Vec<_>>(),
                    "meta": {"pagination": {"page": page, "pageSize": size, "pageCount": total.div_ceil(size), "total": total}}})).into_response(),
                Err(m) => fail(m),
            }
        }
        ("GET", [id]) => match media::get(&conn.lock().unwrap(), tenant, id) { Ok(Some(a)) => Json(json!({"data": media::to_json(tenant, &a), "meta": {}})).into_response(), Ok(None) => not_found(), Err(m) => fail(m) },
        ("PUT", [id]) => {
            let patch: Value = match serde_json::from_slice(body) { Ok(v) => v, Err(_) => return error(StatusCode::BAD_REQUEST, "ValidationError", "body is not JSON") };
            let c = conn.lock().unwrap();
            match media::update(&c, tenant, id, &patch) {
                Ok(Some(a)) => Json(json!({"data": media::to_json(tenant, &a), "meta": {}})).into_response(),
                Ok(None) => not_found(),
                Err(m) => error(StatusCode::BAD_REQUEST, "ValidationError", &m),
            }
        }
        ("DELETE", [id]) => {
            let c = conn.lock().unwrap();
            match media::remove(&c, tenant, id) {
                Ok(Some(a)) => {
                    // the image and its formats
                    media::delete_files(&c, &app.uploads, tenant, &a);
                    Json(json!({"data": null, "meta": {}})).into_response()
                }
                Ok(None) => not_found(),
                Err(m) => fail(m),
            }
        }
        _ => not_found(),
    }
}

/// `webx-read-engine token --db <path> --tenant <key> [--label <text>]`: prints a new
/// write token for the tenant once; only its hash is stored.
fn token_command() {
    let db = database(&arg("db", "snapshot/engine.db"));
    let tenant = arg("tenant", "");
    if tenant.is_empty() { panic!("--tenant <key> is required"); }
    let conn = store::open_rw(&db).unwrap_or_else(|e| panic!("{e}"));
    let token = write::random_hex(32);
    store::add_token(&conn, &write::sha256_hex(&token), &tenant, &arg("label", ""), &write::now_iso()).unwrap_or_else(|e| panic!("{e}"));
    println!("{token}");
}

/// webx-control's link for checking who a write is for (src/acting.rs), when WEBX_CONTROL_URL and WEBX_CONTROL_ENGINE_TOKEN are set.
fn acting_from_env() -> Option<acting::Acting> {
    let a = acting::config_from_env().map(acting::Acting::new);
    eprintln!("[webx-read-engine] who a write is for: {}", if a.is_some() { "webx-control's signed token (X-WebX-Acting) required" } else { "the write token alone (set WEBX_CONTROL_URL and WEBX_CONTROL_ENGINE_TOKEN to check it)" });
    a
}

/// `webx-read-engine revoke --db <path> --tenant <key> [--label <text>]`: the tenant's write tokens stop working at once (C4 step
/// 10): all of them, or those made with that label. A rotation makes a new token (`token`), keeps it in webx-control
/// (webx-control/tools/engine-credentials.mjs rust), then revokes the old label.
fn revoke_command() {
    let db = database(&arg("db", "snapshot/engine.db"));
    let tenant = arg("tenant", "");
    if tenant.is_empty() { panic!("--tenant <key> is required"); }
    let label = arg("label", "");
    let conn = store::open_rw(&db).unwrap_or_else(|e| panic!("{e}"));
    let n = store::revoke_tokens(&conn, &tenant, if label.is_empty() { None } else { Some(&label) }).unwrap_or_else(|e| panic!("{e}"));
    println!("revoked {n} token(s) of {tenant}");
}

/// The database `--db` names: a SQLite file, or, when WEBX_ENGINE_DATABASE_URL is set, that Postgres address (decision D3,
/// db.rs), in the schema `webx_engine` unless the address ends `?schema=<name>` (`{db}` there: a name made from --db). The
/// address comes from the environment so its password is not on the command line.
fn database(db_arg: &str) -> String {
    db::target(std::env::var("WEBX_ENGINE_DATABASE_URL").ok().filter(|u| !u.trim().is_empty()), db_arg)
}

fn arg(name: &str, default: &str) -> String {
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == &format!("--{name}")).and_then(|i| args.get(i + 1).cloned()).unwrap_or_else(|| default.to_string())
}

/// `webx-read-engine copy-db --from <engine.db>`: a SQLite store copied into the empty schema WEBX_ENGINE_DATABASE_URL names
/// (decision D3: moving to Postgres). The file is brought up to this version first; ids and the order rows were written in
/// are kept.
fn copy_command() {
    let from = arg("from", "");
    if from.is_empty() || !std::path::Path::new(&from).exists() {
        panic!("copy-db: --from <the SQLite store to copy> is required, and must exist");
    }
    let target = database(&arg("db", ""));
    if !db::is_postgres_url(&target) {
        panic!("copy-db: set WEBX_ENGINE_DATABASE_URL to the Postgres database to copy into");
    }
    let shown = db::redacted(&target);
    let source = store::open_rw(&from).unwrap_or_else(|e| panic!("{from}: {e}"));
    let to = db::Connection::open(&target, store::SCHEMA).unwrap_or_else(|e| panic!("{shown}: {e}"));
    store::create_tables(&to).unwrap_or_else(|e| panic!("{shown}: {e}"));
    let done = db::copy(&source, &to).unwrap_or_else(|e| panic!("copy-db: {e}"));
    for (t, n) in &done {
        eprintln!("[webx-read-engine] {t}: {n} row(s)");
    }
    eprintln!("[webx-read-engine] copied {} row(s) in {} table(s) from {from} into {shown}", done.iter().map(|(_, n)| n).sum::<usize>(), done.len());
}

/// `webx-read-engine move-in --from <folder> --uploads <folder> [--db <path>] [--apply] [--replace]`: one workspace, as
/// tools/export-tenant.mjs exported it from Strapi, added to the store (movein.rs). Without --apply nothing is written.
fn move_in_command() {
    let from = arg("from", "");
    let uploads = arg("uploads", "");
    if from.is_empty() || uploads.is_empty() {
        eprintln!("move-in: --from <the folder tools/export-tenant.mjs made> and --uploads <the engine's uploads folder> are required");
        std::process::exit(2);
    }
    let db = database(&arg("db", "snapshot/engine.db"));
    let flag = |name: &str| std::env::args().any(|a| a == name);
    let (apply, replace) = (flag("--apply"), flag("--replace"));
    let s = match movein::run(&movein::Options { from: std::path::Path::new(&from), db: &db, uploads: &uploads, apply, replace }) {
        Ok(s) => s,
        Err(m) => {
            eprintln!("[webx-read-engine] move-in: {m}");
            std::process::exit(1);
        }
    };
    println!("workspace          {}", s.tenant);
    println!("published entries  {}", s.published);
    println!("drafts             {} ({} with changes not yet published, {} never published)", s.drafts, s.changed, s.never_published);
    println!("media library      {} ({} files, {:.1} MB)", s.library, s.files, s.bytes as f64 / 1e6);
    if s.there > 0 {
        println!("replaced           {} row(s) the store had of {}", s.there, s.tenant);
    }
    if apply {
        println!("moved into {}; files in {uploads}. Restart the engine, which reads its content when it starts.", db::redacted(&db));
    } else {
        println!("Dry run: nothing was written. Add --apply to move it into {}.", db::redacted(&db));
    }
}

/// `webx-read-engine import`: snapshot file -> the engine's own store (SQLite, or Postgres).
fn import_command() {
    let path = arg("snapshot", "snapshot/snapshot.json");
    let db = database(&arg("db", "snapshot/engine.db"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("cannot read {path}: {e}"));
    let snap = Snapshot::load(&text).unwrap_or_else(|e| panic!("{e}"));
    let n = store::import(&snap.doc, &db).unwrap_or_else(|e| panic!("{e}"));
    eprintln!("[webx-read-engine] imported {n} entries from {path} into {}", db::redacted(&db));
}

/// `/uploads`: the files in the uploads folder as they are, with the headers `media::served` adds.
fn uploads_route(dir: &str) -> Router {
    Router::new().fallback_service(ServeDir::new(dir)).layer(axum::middleware::map_response(media::served))
}

#[tokio::main]
async fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("import") => { import_command(); return; }
        Some("token") => { token_command(); return; }
        Some("revoke") => { revoke_command(); return; }
        Some("copy-db") => { copy_command(); return; }
        Some("move-in") => { move_in_command(); return; }
        _ => {}
    }
    // no --db and no WEBX_ENGINE_DATABASE_URL: read-only, from a snapshot file
    let db = if std::env::var("WEBX_ENGINE_DATABASE_URL").is_ok_and(|u| !u.trim().is_empty()) { database(&arg("db", "")) } else { arg("db", "") };
    let port: u16 = arg("port", "1338").parse().expect("--port");
    let host: std::net::IpAddr = arg("host", "127.0.0.1").parse().unwrap_or_else(|_| panic!("--host must be an IP address"));
    let uploads = arg("uploads", "../strapi-cms/public/uploads");
    let (snap, from) = if db.is_empty() {
        let path = arg("snapshot", "snapshot/snapshot.json");
        let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("cannot read {path}: {e}"));
        (Snapshot::load(&text).unwrap_or_else(|e| panic!("{e}")), format!("snapshot {path}"))
    } else {
        let doc = store::load(&db).unwrap_or_else(|e| panic!("{e}"));
        (Snapshot::from_doc(doc).unwrap_or_else(|e| panic!("{e}")), format!("database {}", db::redacted(&db)))
    };
    let n: usize = snap.doc["data"].as_object().map(|m| m.len()).unwrap_or(0);
    eprintln!("[webx-read-engine] from {from}: {n} collection(s), {} tenant(s), exported {} from {}", snap.tenants.len(),
        snap.doc["exportedAt"].as_str().unwrap_or("?"), snap.doc["source"].as_str().unwrap_or("?"));

    // with --db the engine is writable: drafts and tokens live in the store
    let conn = if db.is_empty() { None } else { Some(Mutex::new(store::open_rw(&db).unwrap_or_else(|e| panic!("{e}")))) };
    let mut eng = write::Engine::new(snap);
    if let Some(c) = &conn {
        for t in store::token_tenants(&c.lock().unwrap()) { if !eng.snap.tenants.contains(&t) { eng.snap.tenants.push(t); } }
    }
    if let Some(c) = &conn { eng.load_drafts(store::load_drafts(&c.lock().unwrap()).unwrap_or_else(|e| panic!("{e}"))); }
    let writable = conn.is_some();
    let app = Router::new()
        .route("/_health", get(move || async move { Json(json!({"ok": true, "engine": "webx-read-engine", "readOnly": !writable})) }))
        .route("/api/*rest", get(api))
        .route("/write/*rest", any(write_api).layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024)))
        .nest_service("/uploads", uploads_route(&uploads))
        .fallback(|| async { not_found() })
        .with_state(Arc::new(App { eng: RwLock::new(eng), conn, uploads: uploads.clone(), acting: acting_from_env() }));

    let listener = tokio::net::TcpListener::bind((host, port)).await.unwrap_or_else(|e| panic!("bind {host}:{port}: {e}"));
    eprintln!("[webx-read-engine] http://{host}:{port} ({}; uploads from {uploads})", if writable { "writable: /write needs a token" } else { "read-only" });
    axum::serve(listener, app).with_graceful_shutdown(async { let _ = tokio::signal::ctrl_c().await; }).await.unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snap() -> Snapshot {
        Snapshot::load(&json!({
            "format": 1, "defaultTenant": "acme", "tenants": ["acme", "hub"],
            "schema": {
                "types": {"pages": {"attrs": {"blocks": {"type": "dynamiczone"}, "cover": {"type": "media"}}}},
                "components": {"block.hero": {"attrs": {"image": {"type": "media"}, "items": {"type": "component", "component": "block.item", "repeatable": true}}}}
            },
            "special": {},
            "data": {"pages": {"hub": {"th": [
                {"id": 1, "documentId": "a", "slug": "home", "cover": {"url": "/uploads/c.png"},
                 "blocks": [{"__component": "block.hero", "id": 1, "heading": "Hi", "image": {"url": "/uploads/h.png"}, "items": [{"id": 2, "t": "x"}]}]}
            ]}, "acme": {"th": [{"id": 9, "documentId": "d", "slug": "acme-home"}]}}}
        }).to_string()).unwrap()
    }

    #[test]
    fn trims_to_the_requested_populate() {
        let s = snap();
        let q = query::parse("tenant=hub&populate[blocks][populate]=*").unwrap();
        let rows = s.rows("pages", &q).unwrap();
        let out = s.trim(&rows[0], s.attrs_of_type("pages"), &q.populate, None);
        assert!(out.get("cover").is_none(), "cover not asked for");
        assert_eq!(out["blocks"][0]["image"]["url"], "/uploads/h.png");
        assert_eq!(out["blocks"][0]["items"][0]["t"], "x");

        let q = query::parse("tenant=hub&fields[0]=slug").unwrap();
        let out = s.trim(&rows[0], s.attrs_of_type("pages"), &q.populate, q.fields.as_deref());
        assert_eq!(out, json!({"id": 1, "documentId": "a", "slug": "home"}));
    }

    #[test]
    fn sort_fields_come_first_like_strapi() {
        let v = sort_fields_first(json!({"id": 1, "title": "a", "order": 2}), &["order"]);
        assert_eq!(serde_json::to_string(&v).unwrap(), r#"{"order":2,"id":1,"title":"a"}"#);
    }

    #[test]
    fn an_unknown_tenant_reads_nothing_and_only_no_tenant_falls_back() {
        let s = snap();
        // D9: a key no tenant has is that (empty) tenant, not the default
        assert_eq!(s.tenant(Some("nope")), "nope");
        assert!(s.rows("pages", &query::parse("tenant=nope").unwrap()).unwrap().is_empty());
        assert!(s.rows("pages", &query::parse("tenant=hubb").unwrap()).unwrap().is_empty(), "a typo of a real key reads nothing");
        assert_eq!(s.rows("pages", &query::parse("tenant=HUB").unwrap()).unwrap().len(), 1, "keys are matched lower-cased, as Strapi does");
        // a request that names no tenant still gets the default, whose rows the unknown keys above did not see
        assert_eq!(s.tenant(None), "acme");
        assert_eq!(s.tenant(Some("")), "acme");
        assert_eq!(s.rows("pages", &query::parse("").unwrap()).unwrap()[0]["slug"], "acme-home");
    }

    #[test]
    fn uploads_are_shown_never_run_and_a_pdf_sound_or_video_opens_in_the_browsers_viewer() {
        let dir = std::env::temp_dir().join(format!("webx-uploads-{}", write::random_hex(4)));
        std::fs::create_dir_all(dir.join("acme")).unwrap();
        let svg = "<svg xmlns='http://www.w3.org/2000/svg'><script>document.title='ran'</script></svg>";
        for (name, body) in [("a-drawing.svg", svg), ("b-report.pdf", "%PDF-1.4"), ("c-logo.PNG", "png"), ("d-notes.txt", "<script>1</script>"),
            ("e-tone.wav", "RIFF"), ("f-talk.MP4", "mp4")] {
            std::fs::write(dir.join("acme").join(name), body).unwrap();
        }
        let rt = tokio::runtime::Runtime::new().unwrap();
        let listener = rt.block_on(tokio::net::TcpListener::bind("127.0.0.1:0")).unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new().nest_service("/uploads", uploads_route(dir.to_str().unwrap()));
        rt.spawn(async move { axum::serve(listener, app).await.unwrap() });
        let get = |path: &str| match ureq::get(&format!("http://{addr}{path}")).call() {
            Ok(r) | Err(ureq::Error::Status(_, r)) => r,
            Err(e) => panic!("{path}: {e}"),
        };
        for (path, status, kind) in [("/uploads/acme/a-drawing.svg", 200, Some("image/svg+xml")), ("/uploads/acme/c-logo.PNG", 200, Some("image/png")),
            ("/uploads/acme/d-notes.txt", 200, Some("text/plain")), ("/uploads/acme/none.html", 404, None)] {
            let r = get(path);
            assert_eq!(r.status(), status, "{path}");
            assert_eq!(r.header("content-type").map(|t| t.split(';').next().unwrap()), kind, "{path}");
            assert_eq!(r.header("x-content-type-options"), Some("nosniff"), "{path}");
            assert_eq!(r.header("content-security-policy"), Some(media::SANDBOX), "{path}");
        }
        for (path, kind) in [("/uploads/acme/b-report.pdf", "application/pdf"), ("/uploads/acme/e-tone.wav", "audio/"), ("/uploads/acme/f-talk.MP4", "video/mp4")] {
            let r = get(path);
            assert_eq!(r.status(), 200, "{path}");
            assert!(r.header("content-type").is_some_and(|t| t.starts_with(kind)), "{path}: {:?}", r.header("content-type"));
            assert_eq!(r.header("x-content-type-options"), Some("nosniff"), "{path}");
            assert_eq!(r.header("content-security-policy"), None, "{path}: left to the browser's own viewer or player, which the sandbox would stop");
        }
        assert_eq!(get("/uploads/acme/a-drawing.svg").into_string().unwrap(), svg, "the file itself is served unchanged");
        drop(rt);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_list_asked_for_access_names_the_entries_whose_change_or_delete_the_person_is_refused() {
        let conn = db::Connection::open_in_memory().unwrap();
        store::create_tables(&conn).unwrap();
        for (id, owner) in [("ann-1", "u-ann"), ("ava-1", "u-ava")] {
            store::set_owner(&conn, "block-types", "acme", id, owner).unwrap();
        }
        let app = App { eng: RwLock::new(write::Engine::new(snap())), conn: Some(Mutex::new(conn)), uploads: String::new(), acting: None };
        // no webx-control is reached: only a custom role is read there, and these people have none
        let a = acting::Acting::new(acting::Config::for_tests("http://127.0.0.1:9"));
        let conn = app.conn.as_ref().unwrap();
        let who = |role: &str, uid: &str| acting::Claims {
            email: format!("{uid}@acme.test"), uid: uid.into(), tenant: "acme".into(), role: Some(role.into()), custom_role: None, super_admin: false,
        };
        let ids: Vec<String> = ["ann-1", "ava-1", "nobodys-1"].iter().map(|s| s.to_string()).collect();
        let asked = std::cell::Cell::new(0);
        let cannot = |c: &acting::Claims| cannot_of(&ids, |m, id| { asked.set(asked.get() + 1); police(&app, &a, conn, c, 0, m, "acme", &["block-types", id]) });
        // an author changes and deletes only what was made for them: not another's entry, nor one made for no one
        assert_eq!(cannot(&who("author", "u-ava")), Some(json!({"update": ["ann-1", "nobodys-1"], "delete": ["ann-1", "nobodys-1"]})));
        // an editor and an admin change them all, a viewer none of them, and a super admin acting in the workspace all of them
        for role in ["editor", "admin"] {
            assert_eq!(cannot(&who(role, "u-ed")), Some(json!({"update": [], "delete": []})), "{role}");
        }
        assert_eq!(cannot(&who("viewer", "u-vi")), Some(json!({"update": ids.clone(), "delete": ids.clone()})));
        let mut operator = who("viewer", "u-op");
        operator.super_admin = true;
        assert_eq!(cannot(&operator), Some(json!({"update": [], "delete": []})));
        // a custom role is read from webx-control, which is not reached here: the check cannot be answered, is asked once, and there is
        // no answer
        let mut looker = who("editor", "u-lo");
        looker.custom_role = Some("looker".into());
        asked.set(0);
        assert_eq!(cannot(&looker), None);
        assert_eq!(asked.get(), 1);
    }
}
