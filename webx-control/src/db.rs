//! One database API over SQLite and Postgres (docs/target-architecture.md, decision D3). This file is the same in
//! webx-control and rust-engine (CI compares them).
//!
//! SQLite is the default, for development and CI: a file path, or `:memory:`, opens one. A `postgres://`
//! address opens Postgres instead, for production, inside a schema of the service's own (`?schema=<name>` on the
//! address, else the service's default), so the control plane and the Rust engine can share one database.
//!
//! The calls are rusqlite's (`execute`, `query_row`, `prepare` + `query_map`, `transaction`, `params!`), on top of
//! sqlx, so the code above is the same for both databases. What differs between the two is handled here:
//!   - placeholders: `?1` and `?` become `$1`
//!   - in CREATE TABLE and ALTER TABLE: INTEGER is BIGINT (an `INTEGER PRIMARY KEY` is an identity column), BLOB is
//!     BYTEA, REAL is DOUBLE PRECISION, and TEXT compares and sorts byte by byte (COLLATE "C"), as it does in SQLite; a
//!     table without an INTEGER PRIMARY KEY gets SQLite's implicit `rowid` as a real column, so `ORDER BY rowid` (the
//!     order rows were written in) means the same on both
//!   - `PRAGMA user_version` is a one-row table (`user_version`), a table's columns come from information_schema
//!     (`columns`), and a value comes back as SQLite would give it (`Value`)
//!   - a unique violation reads "UNIQUE constraint failed: ..." on both
//!   - Postgres gets functions that do what SQLite's JSON functions and casts do (`webx_json_text`, `webx_real`,
//!     `webx_json_rank`, `webx_json_num`), for the queries that read fields of a JSON document
//!
//! The SQL itself is written to run on both (ON CONFLICT rather than INSERT OR IGNORE, RETURNING rather than
//! last_insert_rowid, COALESCE, ...); where it cannot be, the caller asks `dialect()`. `?` is always a placeholder.
//!
//! One connection, used by one caller at a time: the services keep it behind a mutex. The
//! calls block. They run sqlx on a small runtime of the connection's own, so the code above stays synchronous (from
//! inside the service's runtime they step aside with `block_in_place`). A Postgres connection that drops is opened
//! again on the next call, except inside a transaction, which fails instead.
#![allow(dead_code)]

use std::cell::{Cell, RefCell};
use std::fmt;
use std::future::Future;
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use sqlx::postgres::{PgConnectOptions, PgConnection, PgRow, PgValueFormat};
use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection, SqliteRow};
use sqlx::{AssertSqlSafe, Column as _, Connection as _, Row as _, TypeInfo as _, ValueRef as _};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

/// A value as the database holds it (rusqlite's `types::Value`).
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

/// What a NULL parameter stands in for: Postgres types every parameter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Integer,
    Real,
    Text,
    Blob,
}

/// A parameter, as bound.
#[derive(Clone, Debug, PartialEq)]
pub enum Param {
    Null(Kind),
    Integer(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

// ---------------------------------------------------------------------------------------------------------------------
// errors

#[derive(Debug)]
pub enum Error {
    QueryReturnedNoRows,
    InvalidColumnIndex(usize),
    InvalidColumnName(String),
    InvalidColumnType(usize, String, &'static str),
    IntegralValueOutOfRange(usize, i64),
    /// what the database said; `unique` when a unique index or key refused the row
    Database { message: String, unique: bool },
    Other(String),
}
pub type Result<T, E = Error> = std::result::Result<T, E>;

impl Error {
    pub fn is_unique_violation(&self) -> bool {
        matches!(self, Error::Database { unique: true, .. })
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::QueryReturnedNoRows => write!(f, "Query returned no rows"),
            Error::InvalidColumnIndex(i) => write!(f, "Invalid column index: {i}"),
            Error::InvalidColumnName(n) => write!(f, "Invalid column name: {n}"),
            Error::InvalidColumnType(i, n, got) => write!(f, "Invalid column type {got} at index: {i}, name: {n}"),
            Error::IntegralValueOutOfRange(i, v) => write!(f, "Integer {v} out of range at index {i}"),
            Error::Database { message, .. } => write!(f, "{message}"),
            Error::Other(m) => write!(f, "{m}"),
        }
    }
}
impl std::error::Error for Error {}

impl From<sqlx::Error> for Error {
    fn from(e: sqlx::Error) -> Self {
        match e {
            sqlx::Error::RowNotFound => Error::QueryReturnedNoRows,
            sqlx::Error::Database(d) => {
                let unique = d.is_unique_violation();
                let message = d.message().to_string();
                // SQLite says "UNIQUE constraint failed: <table>.<column>"; Postgres says the same thing in its own words
                let message = if unique && !message.contains("UNIQUE") { format!("UNIQUE constraint failed: {message}") } else { message };
                Error::Database { message, unique }
            }
            other => Error::Other(other.to_string()),
        }
    }
}

/// An error that leaves the connection unusable: it is opened again on the next call.
fn is_fatal(e: &sqlx::Error) -> bool {
    matches!(e, sqlx::Error::Io(_) | sqlx::Error::Tls(_) | sqlx::Error::Protocol(_) | sqlx::Error::WorkerCrashed | sqlx::Error::PoolClosed)
}

/// `.optional()`, as rusqlite's `OptionalExtension` has it: no row is `None`.
pub trait OptionalExtension<T> {
    fn optional(self) -> Result<Option<T>>;
}
impl<T> OptionalExtension<T> for Result<T> {
    fn optional(self) -> Result<Option<T>> {
        match self {
            Ok(v) => Ok(Some(v)),
            Err(Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e),
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// parameters

pub trait ToSql {
    fn to_param(&self) -> Param;
}
/// The type of a value, for a NULL of it (`Option<T>::None`).
pub trait SqlKind {
    const KIND: Kind;
}

impl<T: ToSql + ?Sized> ToSql for &T {
    fn to_param(&self) -> Param {
        (**self).to_param()
    }
}
impl<T: SqlKind + ?Sized> SqlKind for &T {
    const KIND: Kind = T::KIND;
}
impl<T: ToSql + ?Sized> ToSql for Box<T> {
    fn to_param(&self) -> Param {
        (**self).to_param()
    }
}
impl<T: ToSql + SqlKind> ToSql for Option<T> {
    fn to_param(&self) -> Param {
        match self {
            Some(v) => v.to_param(),
            None => Param::Null(T::KIND),
        }
    }
}
impl ToSql for str {
    fn to_param(&self) -> Param {
        Param::Text(self.to_string())
    }
}
impl SqlKind for str {
    const KIND: Kind = Kind::Text;
}
impl ToSql for String {
    fn to_param(&self) -> Param {
        Param::Text(self.clone())
    }
}
impl SqlKind for String {
    const KIND: Kind = Kind::Text;
}
impl ToSql for [u8] {
    fn to_param(&self) -> Param {
        Param::Blob(self.to_vec())
    }
}
impl SqlKind for [u8] {
    const KIND: Kind = Kind::Blob;
}
impl ToSql for Vec<u8> {
    fn to_param(&self) -> Param {
        Param::Blob(self.clone())
    }
}
impl SqlKind for Vec<u8> {
    const KIND: Kind = Kind::Blob;
}
impl ToSql for bool {
    fn to_param(&self) -> Param {
        Param::Integer(*self as i64)
    }
}
impl SqlKind for bool {
    const KIND: Kind = Kind::Integer;
}
impl ToSql for f64 {
    fn to_param(&self) -> Param {
        Param::Real(*self)
    }
}
impl SqlKind for f64 {
    const KIND: Kind = Kind::Real;
}
macro_rules! int_to_sql {
    ($($t:ty)+) => {$(
        impl ToSql for $t {
            fn to_param(&self) -> Param {
                Param::Integer(*self as i64)
            }
        }
        impl SqlKind for $t {
            const KIND: Kind = Kind::Integer;
        }
    )+};
}
int_to_sql!(i8 i16 i32 i64 u8 u16 u32 isize);
macro_rules! wide_int_to_sql {
    ($($t:ty)+) => {$(
        impl ToSql for $t {
            fn to_param(&self) -> Param {
                // as rusqlite: a value past i64 is an error, here at the database (it gets a NULL it cannot store)
                i64::try_from(*self).map(Param::Integer).unwrap_or(Param::Null(Kind::Integer))
            }
        }
        impl SqlKind for $t {
            const KIND: Kind = Kind::Integer;
        }
    )+};
}
wide_int_to_sql!(u64 usize);
impl ToSql for Value {
    fn to_param(&self) -> Param {
        match self {
            Value::Null => Param::Null(Kind::Text),
            Value::Integer(i) => Param::Integer(*i),
            Value::Real(f) => Param::Real(*f),
            Value::Text(s) => Param::Text(s.clone()),
            Value::Blob(b) => Param::Blob(b.clone()),
        }
    }
}
impl SqlKind for Value {
    const KIND: Kind = Kind::Text;
}
impl ToSql for Param {
    fn to_param(&self) -> Param {
        self.clone()
    }
}

/// A set of parameters, as rusqlite takes them: `params![...]`, `[a, b]`, `[]`, `()` or `params_from_iter(...)`.
pub trait Params {
    fn into_params(self) -> Vec<Param>;
}
impl Params for () {
    fn into_params(self) -> Vec<Param> {
        Vec::new()
    }
}
impl Params for &[&dyn ToSql] {
    fn into_params(self) -> Vec<Param> {
        self.iter().map(|p| p.to_param()).collect()
    }
}
// the empty array literal `[]` must have exactly one impl to be unambiguous (as in rusqlite)
impl Params for [&(dyn ToSql + Send + Sync); 0] {
    fn into_params(self) -> Vec<Param> {
        Vec::new()
    }
}
macro_rules! array_params {
    ($($n:literal)+) => {$(
        impl<T: ToSql> Params for [T; $n] {
            fn into_params(self) -> Vec<Param> {
                self.iter().map(ToSql::to_param).collect()
            }
        }
        impl<T: ToSql + ?Sized> Params for &[&T; $n] {
            fn into_params(self) -> Vec<Param> {
                self.iter().map(|p| p.to_param()).collect()
            }
        }
    )+};
}
array_params!(1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16);

pub struct ParamsFromIter<I>(I);
pub fn params_from_iter<I>(iter: I) -> ParamsFromIter<I>
where
    I: IntoIterator,
    I::Item: ToSql,
{
    ParamsFromIter(iter)
}
impl<I> Params for ParamsFromIter<I>
where
    I: IntoIterator,
    I::Item: ToSql,
{
    fn into_params(self) -> Vec<Param> {
        self.0.into_iter().map(|p| p.to_param()).collect()
    }
}

/// `params![a, b, c]`: a parameter list, as rusqlite's macro makes one.
#[macro_export]
macro_rules! params {
    () => {
        &[] as &[&dyn $crate::db::ToSql]
    };
    ($($p:expr),+ $(,)?) => {
        &[$(&$p as &dyn $crate::db::ToSql),+] as &[&dyn $crate::db::ToSql]
    };
}

// ---------------------------------------------------------------------------------------------------------------------
// rows

/// One row of an answer, read into values (rusqlite's `Row`).
pub struct Row {
    names: Arc<Vec<String>>,
    values: Vec<Value>,
}

pub trait RowIndex {
    fn index(&self, row: &Row) -> Result<usize>;
}
impl RowIndex for usize {
    fn index(&self, row: &Row) -> Result<usize> {
        if *self < row.values.len() { Ok(*self) } else { Err(Error::InvalidColumnIndex(*self)) }
    }
}
impl RowIndex for &str {
    fn index(&self, row: &Row) -> Result<usize> {
        row.names.iter().position(|n| n.eq_ignore_ascii_case(self)).ok_or_else(|| Error::InvalidColumnName(self.to_string()))
    }
}

pub enum FromSqlError {
    InvalidType,
    OutOfRange(i64),
}

pub trait FromSql: Sized {
    fn from_sql(v: &Value) -> Result<Self, FromSqlError>;
}
impl FromSql for i64 {
    fn from_sql(v: &Value) -> Result<Self, FromSqlError> {
        match v {
            Value::Integer(i) => Ok(*i),
            _ => Err(FromSqlError::InvalidType),
        }
    }
}
macro_rules! int_from_sql {
    ($($t:ty)+) => {$(
        impl FromSql for $t {
            fn from_sql(v: &Value) -> Result<Self, FromSqlError> {
                let i = i64::from_sql(v)?;
                <$t>::try_from(i).map_err(|_| FromSqlError::OutOfRange(i))
            }
        }
    )+};
}
int_from_sql!(i8 i16 i32 u8 u16 u32 u64 isize usize);
impl FromSql for f64 {
    fn from_sql(v: &Value) -> Result<Self, FromSqlError> {
        match v {
            Value::Real(f) => Ok(*f),
            Value::Integer(i) => Ok(*i as f64),
            _ => Err(FromSqlError::InvalidType),
        }
    }
}
impl FromSql for bool {
    fn from_sql(v: &Value) -> Result<Self, FromSqlError> {
        Ok(i64::from_sql(v)? != 0)
    }
}
impl FromSql for String {
    fn from_sql(v: &Value) -> Result<Self, FromSqlError> {
        match v {
            Value::Text(s) => Ok(s.clone()),
            _ => Err(FromSqlError::InvalidType),
        }
    }
}
impl FromSql for Vec<u8> {
    fn from_sql(v: &Value) -> Result<Self, FromSqlError> {
        match v {
            Value::Blob(b) => Ok(b.clone()),
            _ => Err(FromSqlError::InvalidType),
        }
    }
}
impl FromSql for Value {
    fn from_sql(v: &Value) -> Result<Self, FromSqlError> {
        Ok(v.clone())
    }
}
impl<T: FromSql> FromSql for Option<T> {
    fn from_sql(v: &Value) -> Result<Self, FromSqlError> {
        match v {
            Value::Null => Ok(None),
            v => T::from_sql(v).map(Some),
        }
    }
}

fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "Null",
        Value::Integer(_) => "Integer",
        Value::Real(_) => "Real",
        Value::Text(_) => "Text",
        Value::Blob(_) => "Blob",
    }
}

impl Row {
    pub fn get<I: RowIndex, T: FromSql>(&self, idx: I) -> Result<T> {
        let i = idx.index(self)?;
        let v = &self.values[i];
        T::from_sql(v).map_err(|e| match e {
            FromSqlError::InvalidType => Error::InvalidColumnType(i, self.names.get(i).cloned().unwrap_or_default(), type_name(v)),
            FromSqlError::OutOfRange(n) => Error::IntegralValueOutOfRange(i, n),
        })
    }
    pub fn get_unwrap<I: RowIndex, T: FromSql>(&self, idx: I) -> T {
        self.get(idx).unwrap()
    }
    pub fn len(&self) -> usize {
        self.values.len()
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// the connection

enum Backend {
    Sqlite(SqliteConnection),
    Pg(PgConnection),
}

#[derive(Clone)]
enum Target {
    Sqlite(SqliteConnectOptions),
    Pg(PgConnectOptions, String),
}

/// What one call does.
enum Op<'s> {
    Execute(&'s str, Vec<Param>),
    Fetch(&'s str, Vec<Param>),
    FetchOne(&'s str, Vec<Param>),
    /// statements without parameters, as written (a transaction's BEGIN and COMMIT, PRAGMAs)
    Raw(&'s str),
}
enum Out {
    Done(u64),
    Rows(Vec<Row>),
}

pub struct Connection {
    backend: RefCell<Option<Backend>>,
    target: Target,
    dialect: Dialect,
    /// open transactions (0 or 1)
    depth: Cell<u32>,
    last_used: Cell<Instant>,
    rt: Option<tokio::runtime::Runtime>,
    /// a test's schema, dropped when the connection closes
    drop_schema: bool,
}

/// A Postgres schema name we create and put first on the search path: lowercase letters, digits and `_`.
fn schema_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 63 && s.chars().next().is_some_and(|c| c.is_ascii_lowercase() || c == '_') && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

/// A sort direction that puts empty values where SQLite puts them (first going up, last going down), on both: Postgres
/// puts them the other way by default.
pub fn order(desc: bool) -> &'static str {
    if desc { "DESC NULLS LAST" } else { "ASC NULLS FIRST" }
}

/// What a service opens: `--db`'s value (a SQLite file), or, when its DATABASE_URL variable is set, that address. A `{db}`
/// in the address becomes a schema name made from `--db`'s value (`db_` and 20 hex digits of its SHA-256), so separate `--db`
/// values get separate schemas in one Postgres: how CI runs the same test suites on Postgres, each in its own.
pub fn target(url: Option<String>, db_arg: &str) -> String {
    use sha2::{Digest, Sha256};
    match url {
        Some(u) => {
            let h: String = Sha256::digest(db_arg.as_bytes()).iter().take(10).map(|b| format!("{b:02x}")).collect();
            u.replace("{db}", &format!("db_{h}"))
        }
        None => db_arg.to_string(),
    }
}

/// Whether `target` names a Postgres database rather than a SQLite file.
pub fn is_postgres_url(target: &str) -> bool {
    target.starts_with("postgres://") || target.starts_with("postgresql://")
}

/// A Postgres address without its `schema=` parameter, and that parameter.
fn split_schema(url: &str) -> (String, Option<String>) {
    let Some((base, query)) = url.split_once('?') else { return (url.to_string(), None) };
    let mut schema = None;
    let rest: Vec<&str> = query
        .split('&')
        .filter(|kv| match kv.split_once('=') {
            Some(("schema", v)) => {
                schema = Some(v.to_string());
                false
            }
            _ => !kv.is_empty(),
        })
        .collect();
    (if rest.is_empty() { base.to_string() } else { format!("{base}?{}", rest.join("&")) }, schema)
}

/// The address with its password replaced, for messages and logs.
pub fn redacted(target: &str) -> String {
    if !is_postgres_url(target) {
        return target.to_string();
    }
    let (scheme, rest) = target.split_once("://").unwrap_or(("postgres", target));
    match rest.split_once('@') {
        Some((cred, host)) => match cred.split_once(':') {
            Some((user, _)) => format!("{scheme}://{user}:***@{host}"),
            None => target.to_string(),
        },
        None => target.to_string(),
    }
}

impl Connection {
    /// A SQLite file (created when missing), `:memory:`, `sqlite:...`, or a `postgres://` address. `schema` is the
    /// service's own Postgres schema, used when the address names none; SQLite has none.
    pub fn open(target: &str, schema: &str) -> Result<Self> {
        if is_postgres_url(target) {
            let (url, named) = split_schema(target);
            let schema = named.unwrap_or_else(|| schema.to_string());
            if !schema_ok(&schema) {
                return Err(Error::Other(format!("db: schema {schema:?} must be lowercase letters, digits and _")));
            }
            let opts = PgConnectOptions::from_str(&url).map_err(|e| Error::Other(format!("db: {}: {e}", redacted(target))))?;
            let opts = opts.options([("search_path", schema.as_str())]);
            Self::connect(Target::Pg(opts, schema), Dialect::Postgres)
        } else {
            let opts = if target == ":memory:" || target == "sqlite::memory:" {
                SqliteConnectOptions::from_str("sqlite::memory:").map_err(Error::from)?
            } else if let Some(rest) = target.strip_prefix("sqlite:") {
                SqliteConnectOptions::from_str(&format!("sqlite:{rest}")).map_err(Error::from)?.create_if_missing(true)
            } else {
                SqliteConnectOptions::new().filename(target).create_if_missing(true)
            };
            Self::connect(Target::Sqlite(sqlite_defaults(opts)), Dialect::Sqlite)
        }
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::open(":memory:", "main")
    }

    /// A SQLite file opened for reading only (it must exist).
    pub fn open_read_only(path: &str) -> Result<Self> {
        let opts = SqliteConnectOptions::new().filename(path).read_only(true).create_if_missing(false);
        Self::connect(Target::Sqlite(sqlite_defaults(opts)), Dialect::Sqlite)
    }

    fn connect(target: Target, dialect: Dialect) -> Result<Self> {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| Error::Other(format!("db: {e}")))?;
        let conn = Connection { backend: RefCell::new(None), target, dialect, depth: Cell::new(0), last_used: Cell::new(Instant::now()), rt: Some(rt), drop_schema: false };
        let target = &conn.target;
        let backend = conn.block(async move { open_backend(target).await })?;
        *conn.backend.borrow_mut() = Some(backend);
        Ok(conn)
    }

    pub fn dialect(&self) -> Dialect {
        self.dialect
    }
    pub fn is_postgres(&self) -> bool {
        self.dialect == Dialect::Postgres
    }
    /// The Postgres schema this connection works in (None for SQLite).
    pub fn schema(&self) -> Option<&str> {
        match &self.target {
            Target::Pg(_, s) => Some(s),
            Target::Sqlite(_) => None,
        }
    }

    /// Run `f` to completion on this connection's runtime, from wherever we are: a plain thread, or a task of the
    /// service's own multi-thread runtime (which `block_in_place` lets block).
    fn block<F: Future>(&self, f: F) -> F::Output {
        let rt = self.rt.as_ref().expect("db: the connection is closed");
        match tokio::runtime::Handle::try_current() {
            Err(_) => rt.block_on(f),
            Ok(h) if matches!(h.runtime_flavor(), tokio::runtime::RuntimeFlavor::CurrentThread) => {
                panic!("db: called from a current-thread tokio runtime, which cannot block; use a multi-thread one")
            }
            Ok(_) => tokio::task::block_in_place(|| rt.block_on(f)),
        }
    }

    fn perform(&self, op: Op<'_>) -> Result<Out> {
        let taken = self.backend.borrow_mut().take();
        let in_tx = self.depth.get() > 0;
        if taken.is_none() && in_tx {
            return Err(Error::Other("db: the connection was lost inside a transaction".into()));
        }
        let idle = self.last_used.get().elapsed();
        let target = &self.target;
        let (backend, result) = self.block(async move {
            let mut backend = match taken {
                Some(b) => b,
                None => match open_backend(target).await {
                    Ok(b) => b,
                    Err(e) => return (None, Err(e)),
                },
            };
            // a Postgres connection idle for a while may have been closed by the server or a proxy: check before use
            if !in_tx && idle > Duration::from_secs(60) && !ping(&mut backend).await {
                backend = match open_backend(target).await {
                    Ok(b) => b,
                    Err(e) => return (None, Err(e)),
                };
            }
            match run(&mut backend, op).await {
                Ok(out) => (Some(backend), Ok(out)),
                Err(e) if is_fatal(&e) => (None, Err(Error::from(e))),
                Err(e) => (Some(backend), Err(Error::from(e))),
            }
        });
        *self.backend.borrow_mut() = backend;
        self.last_used.set(Instant::now());
        result
    }

    fn rows<P: Params>(&self, sql: &str, params: P) -> Result<Vec<Row>> {
        match self.perform(Op::Fetch(sql, params.into_params()))? {
            Out::Rows(r) => Ok(r),
            Out::Done(_) => Ok(Vec::new()),
        }
    }

    /// Run one statement; the number of rows it changed.
    pub fn execute<P: Params>(&self, sql: &str, params: P) -> Result<usize> {
        match self.perform(Op::Execute(sql, params.into_params()))? {
            Out::Done(n) => Ok(n as usize),
            Out::Rows(_) => Ok(0),
        }
    }

    /// Run statements separated by `;`, without parameters (a schema's DDL). For Postgres the column types are
    /// translated (see the top of this file).
    pub fn execute_batch(&self, sql: &str) -> Result<()> {
        for stmt in split_statements(sql) {
            self.perform(Op::Raw(&stmt))?;
        }
        Ok(())
    }

    /// The first row, through `f`; `Error::QueryReturnedNoRows` when there is none.
    pub fn query_row<T, P: Params, F: FnOnce(&Row) -> Result<T>>(&self, sql: &str, params: P, f: F) -> Result<T> {
        match self.perform(Op::FetchOne(sql, params.into_params()))? {
            Out::Rows(r) => match r.first() {
                Some(row) => f(row),
                None => Err(Error::QueryReturnedNoRows),
            },
            Out::Done(_) => Err(Error::QueryReturnedNoRows),
        }
    }

    /// Every row, through `f`.
    pub fn query_map<T, P: Params, F: FnMut(&Row) -> Result<T>>(&self, sql: &str, params: P, f: F) -> Result<Vec<T>> {
        self.rows(sql, params)?.iter().map(f).collect()
    }

    /// A statement to run (rusqlite's `prepare`; the SQL is checked when it runs).
    pub fn prepare(&self, sql: &str) -> Result<Statement<'_>> {
        Ok(Statement { conn: self, sql: sql.to_string() })
    }

    /// A transaction: rolled back when dropped without `commit`.
    pub fn transaction(&self) -> Result<Transaction<'_>> {
        self.begin("BEGIN")
    }
    pub fn unchecked_transaction(&self) -> Result<Transaction<'_>> {
        self.begin("BEGIN")
    }
    /// SQLite takes the write lock at once (BEGIN IMMEDIATE), so two processes on one file cannot both read and then
    /// write; Postgres takes its locks row by row, as statements run.
    pub fn transaction_immediate(&self) -> Result<Transaction<'_>> {
        self.begin(if self.is_postgres() { "BEGIN" } else { "BEGIN IMMEDIATE" })
    }
    fn begin(&self, sql: &str) -> Result<Transaction<'_>> {
        if self.depth.get() > 0 {
            return Err(Error::Other("cannot start a transaction within a transaction".into()));
        }
        self.perform(Op::Raw(sql))?;
        self.depth.set(1);
        Ok(Transaction { conn: self, done: false })
    }

    /// The schema version the service keeps (SQLite's `PRAGMA user_version`).
    pub fn user_version(&self) -> Result<i64> {
        if self.is_postgres() {
            Ok(self.query_row("SELECT v FROM user_version", (), |r| r.get(0)).optional()?.unwrap_or(0))
        } else {
            self.query_row("PRAGMA user_version", (), |r| r.get(0))
        }
    }
    pub fn set_user_version(&self, v: i64) -> Result<()> {
        if self.is_postgres() {
            self.execute("INSERT INTO user_version(k, v) VALUES (1, ?1) ON CONFLICT (k) DO UPDATE SET v = excluded.v", [v])?;
        } else {
            self.perform(Op::Raw(&format!("PRAGMA user_version = {v}")))?;
        }
        Ok(())
    }

    /// A table's columns, in order; empty when there is no such table.
    pub fn columns(&self, table: &str) -> Result<Vec<String>> {
        if self.is_postgres() {
            self.query_map("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?1 ORDER BY ordinal_position", [table], |r| r.get(0))
        } else {
            self.query_map("SELECT name FROM pragma_table_info(?1)", [table], |r| r.get(0))
        }
    }
    pub fn has_table(&self, table: &str) -> Result<bool> {
        Ok(!self.columns(table)?.is_empty())
    }

    /// The operator that matches as SQLite's LIKE does, ignoring the case of ASCII letters: LIKE there, ILIKE in Postgres.
    pub fn like(&self) -> &'static str {
        if self.is_postgres() { "ILIKE" } else { "LIKE" }
    }

    /// SQL for a field of a JSON document column, as text (SQLite: `CAST(json_extract(col, '$.field') AS TEXT)`).
    /// `field` must be a plain name (letters, digits, `_`).
    pub fn json_text(&self, col: &str, field: &str) -> String {
        match self.dialect {
            Dialect::Sqlite => format!("CAST(json_extract({col}, '$.{field}') AS TEXT)"),
            Dialect::Postgres => format!("webx_json_text({col}, '{field}')"),
        }
    }
}

/// Copy every table of a SQLite database into a Postgres one where the service has already made the same tables (and
/// they are empty): rows in the order they were written, ids kept, and identity columns going on after the highest
/// copied one. Tables another refers to go first. Returns each table with its row count, in the order copied.
pub fn copy(from: &Connection, to: &Connection) -> Result<Vec<(String, usize)>> {
    if from.is_postgres() || !to.is_postgres() {
        return Err(Error::Other("db: a copy goes from a SQLite file to Postgres".into()));
    }
    let tables: Vec<String> = from.query_map("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name", (), |r| r.get(0))?;
    // parents first: a table waits until every table it refers to is copied
    let mut refs: Vec<(String, Vec<String>)> = Vec::new();
    for t in &tables {
        let mut parents: Vec<String> = from.query_map("SELECT \"table\" FROM pragma_foreign_key_list(?1)", [t], |r| r.get(0))?;
        parents.retain(|p| p != t && tables.contains(p));
        refs.push((t.clone(), parents));
    }
    let mut order: Vec<String> = Vec::new();
    while order.len() < tables.len() {
        let next = refs.iter().find(|(t, ps)| !order.contains(t) && ps.iter().all(|p| order.contains(p))).map(|(t, _)| t.clone());
        match next {
            Some(t) => order.push(t),
            None => return Err(Error::Other("db: the tables refer to each other in a circle".into())),
        }
    }
    let mut done = Vec::new();
    for t in order {
        // the target's columns and what each holds, so an empty value is a NULL of the column's own type
        let target: Vec<(String, String, String)> = to.query_map(
            "SELECT column_name, data_type, COALESCE(identity_generation, '') FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?1 ORDER BY ordinal_position",
            [&t],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        if target.is_empty() {
            return Err(Error::Other(format!("db: the target has no table {t}: let the service make its tables there first")));
        }
        let have: i64 = to.query_row(&format!("SELECT COUNT(*) FROM \"{t}\""), (), |r| r.get(0))?;
        if have > 0 {
            return Err(Error::Other(format!("db: {t} already has {have} row(s) in the target: copy into an empty schema")));
        }
        let cols: Vec<String> = from.columns(&t)?;
        let mut kinds = Vec::new();
        for c in &cols {
            let Some((_, ty, _)) = target.iter().find(|(n, _, _)| n == c) else {
                return Err(Error::Other(format!("db: the target's {t} has no column {c}: is it the same version of the service?")));
            };
            kinds.push(match ty.as_str() {
                "bigint" | "integer" | "smallint" => Kind::Integer,
                "double precision" | "real" | "numeric" => Kind::Real,
                "bytea" => Kind::Blob,
                _ => Kind::Text,
            });
        }
        let list = cols.iter().map(|c| format!("\"{c}\"")).collect::<Vec<_>>().join(", ");
        let marks = (1..=cols.len()).map(|i| format!("?{i}")).collect::<Vec<_>>().join(", ");
        let insert = format!("INSERT INTO \"{t}\"({list}) VALUES ({marks})");
        let select = format!("SELECT rowid, {list} FROM \"{t}\" WHERE rowid > ?1 ORDER BY rowid LIMIT 200");
        let tx = to.transaction()?;
        // in pages, so a table of stored files is never all in memory at once
        let (mut last, mut copied) = (i64::MIN, 0usize);
        loop {
            let page: Vec<(i64, Vec<Value>)> = from.query_map(&select, [last], |r| Ok((r.get(0)?, (1..=cols.len()).map(|i| r.get::<_, Value>(i)).collect::<Result<Vec<_>>>()?)))?;
            if page.is_empty() {
                break;
            }
            for (rowid, row) in page {
                let params: Vec<Param> = row.iter().zip(&kinds).zip(&cols).map(|((v, k), c)| coerce(v, *k).map_err(|m| Error::Other(format!("db: {t}.{c}, rowid {rowid}: {m}")))).collect::<Result<_>>()?;
                tx.execute(&insert, params_from_iter(params))?;
                (last, copied) = (rowid, copied + 1);
            }
        }
        // an id column goes on after the highest id copied
        for (c, _, generation) in &target {
            if generation == "BY DEFAULT" {
                tx.query_row(&format!("SELECT setval(pg_get_serial_sequence(?1, ?2), COALESCE((SELECT MAX(\"{c}\") FROM \"{t}\"), 0) + 1, false)"), [t.as_str(), c.as_str()], |_| Ok(()))?;
            }
        }
        tx.commit()?;
        done.push((t, copied));
    }
    to.set_user_version(from.user_version()?)?;
    Ok(done)
}

/// A SQLite value as the target column's type takes it (SQLite lets a column hold any type; Postgres does not).
fn coerce(v: &Value, k: Kind) -> Result<Param, String> {
    Ok(match (v, k) {
        (Value::Null, k) => Param::Null(k),
        (Value::Integer(i), Kind::Integer) => Param::Integer(*i),
        (Value::Integer(i), Kind::Real) => Param::Real(*i as f64),
        (Value::Integer(i), Kind::Text) => Param::Text(i.to_string()),
        (Value::Real(f), Kind::Real | Kind::Integer) => Param::Real(*f),
        (Value::Real(f), Kind::Text) => Param::Text(f.to_string()),
        (Value::Text(s), Kind::Text) => Param::Text(s.clone()),
        (Value::Text(s), Kind::Integer) => Param::Integer(s.trim().parse().map_err(|_| format!("{s:?} is not a whole number"))?),
        (Value::Text(s), Kind::Real) => Param::Real(s.trim().parse().map_err(|_| format!("{s:?} is not a number"))?),
        (Value::Text(s), Kind::Blob) => Param::Blob(s.as_bytes().to_vec()),
        (Value::Blob(b), Kind::Blob) => Param::Blob(b.clone()),
        (Value::Blob(b), Kind::Text) => Param::Text(String::from_utf8(b.clone()).map_err(|_| "bytes that are not text".to_string())?),
        (v, k) => return Err(format!("a {} value cannot go in a {k:?} column", type_name(v))),
    })
}

impl Drop for Connection {
    fn drop(&mut self) {
        if self.drop_schema {
            if let Some(s) = self.schema().map(str::to_string) {
                let _ = self.perform(Op::Raw(&format!("DROP SCHEMA IF EXISTS \"{s}\" CASCADE")));
            }
        }
        if let Some(b) = self.backend.get_mut().take() {
            let _ = self.block(close_backend(b));
        }
        if let Some(rt) = self.rt.take() {
            rt.shutdown_background();
        }
    }
}

/// rusqlite's: foreign keys on (the bundled SQLite's default, and sqlx's), and a writer waits up to 5 s for another.
fn sqlite_defaults(o: SqliteConnectOptions) -> SqliteConnectOptions {
    o.foreign_keys(true).busy_timeout(Duration::from_secs(5))
}

/// Postgres functions that do what SQLite does for the JSON documents and casts some queries use. Created in the
/// service's schema on connecting (CREATE OR REPLACE: the same definitions every time).
const PG_SETUP: &str = r#"
BEGIN;
-- one connection at a time defines them (two processes starting together would otherwise collide)
SELECT pg_advisory_xact_lock(hashtext(current_schema()));
CREATE TABLE IF NOT EXISTS user_version(k INTEGER PRIMARY KEY CHECK (k = 1), v BIGINT NOT NULL);
-- CAST(json_extract(doc, '$.key') AS TEXT): a string as itself, a number as written, true and false as 1 and 0
CREATE OR REPLACE FUNCTION webx_json_text(doc TEXT, key TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$
  SELECT CASE jsonb_typeof(v) WHEN 'string' THEN v #>> '{}' WHEN 'boolean' THEN CASE WHEN v = 'true'::jsonb THEN '1' ELSE '0' END WHEN 'null' THEN NULL ELSE v::text END
  FROM (SELECT doc::jsonb -> key AS v) AS j
$f$;
-- CAST(t AS REAL): the number the text starts with, else 0
CREATE OR REPLACE FUNCTION webx_real(t TEXT) RETURNS DOUBLE PRECISION LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$
  SELECT COALESCE(substring(t from '^\s*([-+]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][-+]?[0-9]+)?)')::double precision, 0)
$f$;
-- how SQLite orders json_extract(doc, '$.key'): NULL, then numbers (true and false are 1 and 0), then text
CREATE OR REPLACE FUNCTION webx_json_rank(doc TEXT, key TEXT) RETURNS INTEGER LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$
  SELECT CASE WHEN v IS NULL THEN 0 ELSE CASE jsonb_typeof(v) WHEN 'number' THEN 1 WHEN 'boolean' THEN 1 WHEN 'null' THEN 0 ELSE 2 END END
  FROM (SELECT doc::jsonb -> key AS v) AS j
$f$;
CREATE OR REPLACE FUNCTION webx_json_num(doc TEXT, key TEXT) RETURNS DOUBLE PRECISION LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$
  SELECT CASE jsonb_typeof(v) WHEN 'number' THEN (v #>> '{}')::double precision WHEN 'boolean' THEN CASE WHEN v = 'true'::jsonb THEN 1 ELSE 0 END END
  FROM (SELECT doc::jsonb -> key AS v) AS j
$f$;
COMMIT;
"#;

async fn open_backend(target: &Target) -> Result<Backend> {
    {
        match target {
            Target::Sqlite(o) => Ok(Backend::Sqlite(SqliteConnection::connect_with(o).await?)),
            Target::Pg(o, schema) => {
                let mut c = PgConnection::connect_with(o).await?;
                // the schema first (when missing: CREATE SCHEMA needs the right to create in the database, which an
                // existing schema does not), then this layer's own table and functions in it
                let exists = sqlx::query("SELECT 1 FROM pg_namespace WHERE nspname = $1").bind(schema.as_str()).fetch_optional(&mut c).await?.is_some();
                if !exists {
                    sqlx::raw_sql(AssertSqlSafe(format!("CREATE SCHEMA IF NOT EXISTS \"{schema}\""))).execute(&mut c).await?;
                }
                sqlx::raw_sql(PG_SETUP).execute(&mut c).await?;
                Ok(Backend::Pg(c))
            }
        }
    }
}

async fn close_backend(b: Backend) -> Result<(), sqlx::Error> {
    match b {
        Backend::Sqlite(c) => c.close().await,
        Backend::Pg(c) => c.close().await,
    }
}

async fn ping(b: &mut Backend) -> bool {
    match b {
        Backend::Pg(c) => c.ping().await.is_ok(),
        Backend::Sqlite(_) => true,
    }
}

// sqlx 0.9 asks that a query string not known at compile time be marked as audited (AssertSqlSafe). Every
// string that reaches here is this layer's own SQL: values travel as bound parameters (Param), never in the text,
// and the one identifier, the Postgres schema name, is checked where it is read from the configuration.
async fn run(b: &mut Backend, op: Op<'_>) -> Result<Out, sqlx::Error> {
    match b {
        Backend::Sqlite(c) => match op {
            Op::Execute(sql, ps) => Ok(Out::Done(bind_sqlite(sqlx::query(AssertSqlSafe(sql)), ps).execute(&mut *c).await?.rows_affected())),
            Op::Fetch(sql, ps) => {
                let rows = bind_sqlite(sqlx::query(AssertSqlSafe(sql)), ps).fetch_all(&mut *c).await?;
                Ok(Out::Rows(sqlite_rows(&rows)?))
            }
            Op::FetchOne(sql, ps) => {
                let row = bind_sqlite(sqlx::query(AssertSqlSafe(sql)), ps).fetch_optional(&mut *c).await?;
                Ok(Out::Rows(sqlite_rows(row.as_slice())?))
            }
            Op::Raw(sql) => Ok(Out::Done(sqlx::raw_sql(AssertSqlSafe(sql)).execute(&mut *c).await?.rows_affected())),
        },
        Backend::Pg(c) => match op {
            Op::Execute(sql, ps) => {
                let sql = pg_placeholders(&pg_ddl(sql));
                Ok(Out::Done(bind_pg(sqlx::query(AssertSqlSafe(sql)), ps).execute(&mut *c).await?.rows_affected()))
            }
            Op::Fetch(sql, ps) => {
                let sql = pg_placeholders(sql);
                let rows = bind_pg(sqlx::query(AssertSqlSafe(sql)), ps).fetch_all(&mut *c).await?;
                Ok(Out::Rows(pg_rows(&rows)?))
            }
            Op::FetchOne(sql, ps) => {
                let sql = pg_placeholders(sql);
                let row = bind_pg(sqlx::query(AssertSqlSafe(sql)), ps).fetch_optional(&mut *c).await?;
                Ok(Out::Rows(pg_rows(row.as_slice())?))
            }
            Op::Raw(sql) => Ok(Out::Done(sqlx::raw_sql(AssertSqlSafe(pg_ddl(sql))).execute(&mut *c).await?.rows_affected())),
        },
    }
}

type SqliteQuery<'q> = sqlx::query::Query<'q, sqlx::Sqlite, sqlx::sqlite::SqliteArguments>;
type PgQuery<'q> = sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments>;

fn bind_sqlite(mut q: SqliteQuery<'_>, ps: Vec<Param>) -> SqliteQuery<'_> {
    for p in ps {
        q = match p {
            Param::Null(_) => q.bind(None::<i64>),
            Param::Integer(i) => q.bind(i),
            Param::Real(f) => q.bind(f),
            Param::Text(s) => q.bind(s),
            Param::Blob(b) => q.bind(b),
        };
    }
    q
}

fn bind_pg(mut q: PgQuery<'_>, ps: Vec<Param>) -> PgQuery<'_> {
    for p in ps {
        q = match p {
            Param::Null(Kind::Integer) => q.bind(None::<i64>),
            Param::Null(Kind::Real) => q.bind(None::<f64>),
            Param::Null(Kind::Text) => q.bind(None::<String>),
            Param::Null(Kind::Blob) => q.bind(None::<Vec<u8>>),
            Param::Integer(i) => q.bind(i),
            Param::Real(f) => q.bind(f),
            Param::Text(s) => q.bind(s),
            Param::Blob(b) => q.bind(b),
        };
    }
    q
}

fn decode_err(i: usize, e: impl fmt::Display) -> sqlx::Error {
    sqlx::Error::ColumnDecode { index: i.to_string(), source: e.to_string().into() }
}

fn sqlite_rows(rows: &[SqliteRow]) -> Result<Vec<Row>, sqlx::Error> {
    let Some(first) = rows.first() else { return Ok(Vec::new()) };
    let names = Arc::new(first.columns().iter().map(|c| c.name().to_string()).collect::<Vec<_>>());
    rows.iter()
        .map(|r| {
            let values = (0..r.len())
                .map(|i| {
                    let raw = r.try_get_raw(i)?;
                    if raw.is_null() {
                        return Ok(Value::Null);
                    }
                    // the value's own storage class, as rusqlite reads it (not the column's declared type)
                    let kind = raw.type_info().name().to_string();
                    Ok(match kind.as_str() {
                        "INTEGER" => Value::Integer(r.try_get_unchecked::<i64, _>(i)?),
                        "REAL" => Value::Real(r.try_get_unchecked::<f64, _>(i)?),
                        "TEXT" => Value::Text(r.try_get_unchecked::<String, _>(i)?),
                        "BLOB" => Value::Blob(r.try_get_unchecked::<Vec<u8>, _>(i)?),
                        "NULL" => Value::Null,
                        other => return Err(decode_err(i, format!("unexpected SQLite type {other}"))),
                    })
                })
                .collect::<Result<Vec<_>, sqlx::Error>>()?;
            Ok(Row { names: names.clone(), values })
        })
        .collect()
}

fn pg_rows(rows: &[PgRow]) -> Result<Vec<Row>, sqlx::Error> {
    let Some(first) = rows.first() else { return Ok(Vec::new()) };
    let names = Arc::new(first.columns().iter().map(|c| c.name().to_string()).collect::<Vec<_>>());
    rows.iter()
        .map(|r| {
            let values = (0..r.len())
                .map(|i| {
                    let raw = r.try_get_raw(i)?;
                    if raw.is_null() {
                        return Ok(Value::Null);
                    }
                    let ty = raw.type_info().name().to_string();
                    let format = raw.format();
                    Ok(match ty.as_str() {
                        "BOOL" => Value::Integer(r.try_get_unchecked::<bool, _>(i)? as i64),
                        "INT2" => Value::Integer(r.try_get_unchecked::<i16, _>(i)? as i64),
                        "INT4" => Value::Integer(r.try_get_unchecked::<i32, _>(i)? as i64),
                        "INT8" => Value::Integer(r.try_get_unchecked::<i64, _>(i)?),
                        "FLOAT4" => Value::Real(r.try_get_unchecked::<f32, _>(i)? as f64),
                        "FLOAT8" => Value::Real(r.try_get_unchecked::<f64, _>(i)?),
                        "NUMERIC" => numeric(raw.as_bytes().map_err(|e| decode_err(i, e))?, format).map_err(|e| decode_err(i, e))?,
                        "TEXT" | "VARCHAR" | "BPCHAR" | "NAME" | "UNKNOWN" | "JSON" | "CHAR" => Value::Text(r.try_get_unchecked::<String, _>(i)?),
                        "JSONB" => {
                            let b = raw.as_bytes().map_err(|e| decode_err(i, e))?;
                            // binary jsonb is a version byte (1) and the text
                            let b = if format == PgValueFormat::Binary && b.first() == Some(&1) { &b[1..] } else { b };
                            Value::Text(String::from_utf8(b.to_vec()).map_err(|e| decode_err(i, e))?)
                        }
                        "BYTEA" => Value::Blob(r.try_get_unchecked::<Vec<u8>, _>(i)?),
                        "VOID" => Value::Null,
                        other => return Err(decode_err(i, format!("Postgres type {other} is not read here: cast it to TEXT, BIGINT or DOUBLE PRECISION in the SQL"))),
                    })
                })
                .collect::<Result<Vec<_>, sqlx::Error>>()?;
            Ok(Row { names: names.clone(), values })
        })
        .collect()
}

/// A NUMERIC (what Postgres's SUM of integers gives): an Integer when it is whole and fits, else a Real.
fn numeric(b: &[u8], format: PgValueFormat) -> Result<Value, String> {
    let text = if format == PgValueFormat::Text {
        std::str::from_utf8(b).map_err(|e| e.to_string())?.to_string()
    } else {
        // ndigits, weight, sign, dscale, then ndigits base-10000 digits, all big-endian 16-bit
        let word = |i: usize| -> Result<i16, String> { b.get(i * 2..i * 2 + 2).map(|w| i16::from_be_bytes([w[0], w[1]])).ok_or_else(|| "short NUMERIC".to_string()) };
        let (n, weight, sign) = (word(0)? as usize, word(1)? as i32, word(2)? as u16);
        if sign == 0xC000 {
            return Ok(Value::Real(f64::NAN));
        }
        let mut int = String::new();
        let mut frac = String::new();
        for k in 0..n {
            let d = word(4 + k)?;
            let pos = weight - k as i32;
            if pos >= 0 { int.push_str(&if int.is_empty() { d.to_string() } else { format!("{d:04}") }) } else { frac.push_str(&format!("{d:04}")) }
        }
        // whole groups past the last digit are zeros
        let last = weight - n as i32 + 1;
        for _ in 0..last.max(0) {
            if !int.is_empty() {
                int.push_str("0000");
            }
        }
        if weight < 0 {
            frac = format!("{}{frac}", "0000".repeat((-weight - 1) as usize));
        }
        let int = if int.is_empty() { "0".to_string() } else { int };
        let frac = frac.trim_end_matches('0');
        format!("{}{int}{}", if sign == 0x4000 { "-" } else { "" }, if frac.is_empty() { String::new() } else { format!(".{frac}") })
    };
    if let Ok(i) = text.parse::<i64>() {
        return Ok(Value::Integer(i));
    }
    text.parse::<f64>().map(Value::Real).map_err(|e| format!("NUMERIC {text}: {e}"))
}

// ---------------------------------------------------------------------------------------------------------------------
// statements and transactions

/// rusqlite's `Statement`: SQL to run, with the same calls.
pub struct Statement<'c> {
    conn: &'c Connection,
    sql: String,
}

impl Statement<'_> {
    pub fn execute<P: Params>(&mut self, params: P) -> Result<usize> {
        self.conn.execute(&self.sql, params)
    }
    /// Every row through `f`, as an iterator of results (rusqlite's `MappedRows`).
    pub fn query_map<T, P: Params, F: FnMut(&Row) -> Result<T>>(&mut self, params: P, f: F) -> Result<std::vec::IntoIter<Result<T>>> {
        Ok(self.conn.rows(&self.sql, params)?.iter().map(f).collect::<Vec<_>>().into_iter())
    }
    pub fn query_row<T, P: Params, F: FnOnce(&Row) -> Result<T>>(&mut self, params: P, f: F) -> Result<T> {
        self.conn.query_row(&self.sql, params, f)
    }
    pub fn exists<P: Params>(&mut self, params: P) -> Result<bool> {
        self.conn.query_row(&self.sql, params, |_| Ok(())).optional().map(|o| o.is_some())
    }
}

/// An open transaction; the connection's calls work through it (it derefs to the connection).
pub struct Transaction<'c> {
    conn: &'c Connection,
    done: bool,
}

impl Transaction<'_> {
    /// COMMIT, while the connection still counts as inside the transaction: if the connection was lost on the way, that is
    /// an error, never a COMMIT on a new connection that would report the lost work as saved.
    pub fn commit(mut self) -> Result<()> {
        self.done = true;
        let r = self.conn.perform(Op::Raw("COMMIT"));
        self.conn.depth.set(0);
        if let Err(e) = r {
            // SQLite keeps the transaction open when COMMIT fails (a busy database); end it
            self.conn.end_lost_or_open();
            return Err(e);
        }
        Ok(())
    }
    pub fn rollback(mut self) -> Result<()> {
        self.done = true;
        let r = if self.conn.backend.borrow().is_some() { self.conn.perform(Op::Raw("ROLLBACK")).map(|_| ()) } else { Ok(()) };
        self.conn.depth.set(0);
        r
    }
}

impl Connection {
    /// After a transaction that did not commit: roll back what is open. A lost connection has nothing open (the server ended
    /// the transaction), and is not opened again just to say so.
    fn end_lost_or_open(&self) {
        if self.backend.borrow().is_some() {
            let _ = self.perform(Op::Raw("ROLLBACK"));
        }
        self.depth.set(0);
    }
}

impl std::ops::Deref for Transaction<'_> {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.conn
    }
}

impl Drop for Transaction<'_> {
    fn drop(&mut self) {
        if !self.done {
            self.conn.end_lost_or_open();
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// SQL text: statements, placeholders, Postgres DDL

#[derive(Clone, Copy, PartialEq, Debug)]
enum Tok {
    Word,
    Quoted,
    Comment,
    Space,
    Placeholder,
    Punct,
}

/// SQL as tokens: words, quoted strings and identifiers, comments, whitespace, `?NNN` placeholders, and single
/// characters. Enough to find statement ends, placeholders and type names without touching what is quoted.
fn tokens(sql: &str) -> Vec<(Tok, &str)> {
    let b = sql.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let start = i;
        let c = b[i];
        let kind = if c == b'\'' || c == b'"' {
            i += 1;
            while i < b.len() {
                if b[i] == c {
                    if i + 1 < b.len() && b[i + 1] == c {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            Tok::Quoted
        } else if c == b'-' && b.get(i + 1) == Some(&b'-') {
            while i < b.len() && b[i] != b'\n' {
                i += 1;
            }
            Tok::Comment
        } else if c == b'/' && b.get(i + 1) == Some(&b'*') {
            i += 2;
            while i < b.len() && !(b[i] == b'*' && b.get(i + 1) == Some(&b'/')) {
                i += 1;
            }
            i = (i + 2).min(b.len());
            Tok::Comment
        } else if c == b'$' && b.get(i + 1).is_some_and(|x| *x == b'$' || x.is_ascii_alphabetic() || *x == b'_') {
            // a Postgres dollar-quoted body: $tag$ ... $tag$
            let tag_end = sql[i + 1..].find('$').map(|p| i + 1 + p);
            match tag_end {
                Some(te) if sql[i + 1..te].bytes().all(|x| x.is_ascii_alphanumeric() || x == b'_') => {
                    let tag = &sql[i..=te];
                    match sql[te + 1..].find(tag) {
                        Some(p) => i = te + 1 + p + tag.len(),
                        None => i = b.len(),
                    }
                    Tok::Quoted
                }
                _ => {
                    i += 1;
                    Tok::Punct
                }
            }
        } else if c == b'?' {
            i += 1;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
            Tok::Placeholder
        } else if c.is_ascii_alphabetic() || c == b'_' {
            while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] == b'$') {
                i += 1;
            }
            Tok::Word
        } else if c.is_ascii_whitespace() {
            while i < b.len() && b[i].is_ascii_whitespace() {
                i += 1;
            }
            Tok::Space
        } else {
            // one character (a multi-byte one whole)
            i += sql[i..].chars().next().map_or(1, char::len_utf8);
            Tok::Punct
        };
        out.push((kind, &sql[start..i]));
    }
    out
}

/// The statements of a batch, without empty ones (only comments and whitespace).
fn split_statements(sql: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut real = false;
    for (k, t) in tokens(sql) {
        if k == Tok::Punct && t == ";" {
            if real {
                out.push(std::mem::take(&mut cur));
            }
            cur.clear();
            real = false;
            continue;
        }
        if !matches!(k, Tok::Space | Tok::Comment) {
            real = true;
        }
        // a statement starts at its first real token: a comment before CREATE TABLE stays out of it
        if real {
            cur.push_str(t);
        }
    }
    if real {
        out.push(cur);
    }
    out
}

/// `?NNN` and `?` as Postgres's `$NNN` (a bare `?` is one more than the highest number so far, as in SQLite).
fn pg_placeholders(sql: &str) -> String {
    if !sql.contains('?') {
        return sql.to_string();
    }
    let mut out = String::with_capacity(sql.len() + 8);
    let mut max = 0usize;
    for (k, t) in tokens(sql) {
        if k == Tok::Placeholder {
            let n = if t.len() > 1 { t[1..].parse::<usize>().unwrap_or(0) } else { max + 1 };
            max = max.max(n);
            out.push('$');
            out.push_str(&n.to_string());
        } else {
            out.push_str(t);
        }
    }
    out
}

/// A CREATE TABLE or ALTER TABLE statement in Postgres's types (see the top of this file); other statements as they are.
fn pg_ddl(stmt: &str) -> String {
    // most statements are not: a look at the first word decides it without reading the rest
    let first: String = stmt.trim_start().chars().take(6).collect::<String>().to_ascii_uppercase();
    if first != "CREATE" && !first.starts_with("ALTER") {
        return stmt.to_string();
    }
    let toks = tokens(stmt);
    let words: Vec<String> = toks.iter().filter(|(k, _)| *k == Tok::Word).take(2).map(|(_, t)| t.to_ascii_uppercase()).collect();
    if !(words.len() == 2 && (words[0] == "CREATE" || words[0] == "ALTER") && words[1] == "TABLE") {
        return stmt.to_string();
    }
    let create = words[0] == "CREATE";
    let sig: Vec<usize> = (0..toks.len()).filter(|&i| !matches!(toks[i].0, Tok::Space | Tok::Comment)).collect();
    let upper = |i: usize| -> String { if toks[i].0 == Tok::Word { toks[i].1.to_ascii_uppercase() } else { String::new() } };
    let mut out = String::with_capacity(stmt.len() + 64);
    let mut skip_until = 0usize; // token index up to which output is already written
    let mut s = 0usize; // position in `sig`
    // a new table without an INTEGER PRIMARY KEY gets SQLite's implicit rowid as a column of its own, so `ORDER BY rowid`
    // (the order rows were written in) means the same on both
    let (mut depth, mut has_rowid, mut closed) = (0usize, false, false);
    while s < sig.len() {
        let i = sig[s];
        if i < skip_until {
            s += 1;
            continue;
        }
        // copy what lies between the last written token and this one (whitespace, comments)
        for (_, t) in &toks[skip_until..i] {
            out.push_str(t);
        }
        let w = upper(i);
        let next = |n: usize| sig.get(s + n).map(|&j| upper(j)).unwrap_or_default();
        let prev = if s > 0 { upper(sig[s - 1]) } else { String::new() };
        if toks[i].0 == Tok::Punct && toks[i].1 == "(" {
            depth += 1;
        } else if toks[i].0 == Tok::Punct && toks[i].1 == ")" {
            if create && depth == 1 && !closed && !has_rowid {
                out.push_str(", rowid BIGINT GENERATED ALWAYS AS IDENTITY");
            }
            closed |= depth == 1;
            depth = depth.saturating_sub(1);
        }
        if w == "INTEGER" && next(1) == "PRIMARY" && next(2) == "KEY" {
            has_rowid = true;
            out.push_str("BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY");
            let consumed = if next(3) == "AUTOINCREMENT" { 4 } else { 3 };
            skip_until = sig[s + consumed - 1] + 1;
            s += consumed;
            continue;
        }
        let replacement = match w.as_str() {
            "INTEGER" => Some("BIGINT".to_string()),
            "BLOB" => Some("BYTEA".to_string()),
            "REAL" => Some("DOUBLE PRECISION".to_string()),
            "AUTOINCREMENT" => Some(String::new()),
            "TEXT" if prev != "AS" && next(1) != "COLLATE" => Some("TEXT COLLATE \"C\"".to_string()),
            _ => None,
        };
        match replacement {
            Some(r) => out.push_str(&r),
            None => out.push_str(toks[i].1),
        }
        skip_until = i + 1;
        s += 1;
    }
    for (_, t) in &toks[skip_until..] {
        out.push_str(t);
    }
    out
}

/// For tests: an empty database. In-memory SQLite, or, with WEBX_TEST_DATABASE_URL set (CI's Postgres runs), a schema
/// of its own in that Postgres, dropped again with the connection.
#[cfg(test)]
pub fn test_db() -> Connection {
    test_connection().unwrap_or_else(|| Connection::open_in_memory().unwrap())
}

/// The Postgres half of `test_db`: None when no database is given.
#[cfg(test)]
pub fn test_connection() -> Option<Connection> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static N: AtomicUsize = AtomicUsize::new(0);
    let url = std::env::var("WEBX_TEST_DATABASE_URL").ok().filter(|u| !u.trim().is_empty())?;
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().subsec_nanos();
    let schema = format!("t_{}_{}_{}", std::process::id(), nanos, N.fetch_add(1, Ordering::Relaxed));
    let mut c = Connection::open(&url, &schema).expect("WEBX_TEST_DATABASE_URL");
    c.drop_schema = true;
    Some(c)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placeholders_become_postgres_ones_outside_quotes() {
        assert_eq!(pg_placeholders("SELECT a FROM t WHERE b=?1 AND c=?2 AND d=?1"), "SELECT a FROM t WHERE b=$1 AND c=$2 AND d=$1");
        assert_eq!(pg_placeholders("INSERT INTO t VALUES (?, ?, '?', \"?\") -- ?"), "INSERT INTO t VALUES ($1, $2, '?', \"?\") -- ?");
        assert_eq!(pg_placeholders("x = ?3 OR y = ?"), "x = $3 OR y = $4", "a bare ? follows the highest number, as in SQLite");
        assert_eq!(pg_placeholders("SELECT 'it''s ?' , ?"), "SELECT 'it''s ?' , $1");
    }

    #[test]
    fn statements_split_at_semicolons_outside_quotes_and_comments() {
        let s = split_statements("CREATE TABLE a(x TEXT); -- a's comment; with a semicolon\nCREATE INDEX i ON a(x);\n  ;  -- nothing\n");
        assert_eq!(s.len(), 2, "{s:?}");
        assert!(s[1].contains("CREATE INDEX i ON a(x)"));
        assert_eq!(split_statements("SELECT ';' ; SELECT 2").len(), 2);
    }

    #[test]
    fn ddl_gets_postgres_types() {
        assert_eq!(
            pg_ddl("CREATE TABLE IF NOT EXISTS t(\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  n INTEGER NOT NULL DEFAULT 0, b BLOB, r REAL, s TEXT NOT NULL, -- a TEXT comment\n  k TEXT COLLATE \"C\"\n)"),
            "CREATE TABLE IF NOT EXISTS t(\n  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,\n  n BIGINT NOT NULL DEFAULT 0, b BYTEA, r DOUBLE PRECISION, s TEXT COLLATE \"C\" NOT NULL, -- a TEXT comment\n  k TEXT COLLATE \"C\"\n)"
        );
        assert_eq!(pg_ddl("ALTER TABLE t ADD COLUMN w INTEGER"), "ALTER TABLE t ADD COLUMN w BIGINT");
        assert_eq!(pg_ddl("CREATE TABLE u(user_id INTEGER PRIMARY KEY REFERENCES users(id))"), "CREATE TABLE u(user_id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY REFERENCES users(id))");
        assert_eq!(pg_ddl("CREATE INDEX i ON t(CAST(x AS INTEGER))"), "CREATE INDEX i ON t(CAST(x AS INTEGER))", "only tables are translated");
        // a table with no integer key gets SQLite's implicit rowid as a column
        assert_eq!(pg_ddl("CREATE TABLE v(x TEXT DEFAULT 'INTEGER', PRIMARY KEY(x))"), "CREATE TABLE v(x TEXT COLLATE \"C\" DEFAULT 'INTEGER', PRIMARY KEY(x), rowid BIGINT GENERATED ALWAYS AS IDENTITY)");
        assert_eq!(pg_ddl("CREATE TABLE w(k TEXT PRIMARY KEY CHECK (length(k) > 0))"), "CREATE TABLE w(k TEXT COLLATE \"C\" PRIMARY KEY CHECK (length(k) > 0), rowid BIGINT GENERATED ALWAYS AS IDENTITY)");
    }

    #[test]
    fn a_dollar_quoted_body_is_one_token() {
        let t = tokens("CREATE FUNCTION f() AS $f$ SELECT '?' ; $f$; SELECT ?");
        assert!(t.iter().any(|(k, s)| *k == Tok::Quoted && s.starts_with("$f$")));
        assert_eq!(split_statements("CREATE FUNCTION f() AS $f$ SELECT 1; $f$; SELECT 2").len(), 2);
    }

    #[test]
    fn schema_names_and_addresses() {
        assert!(schema_ok("webx_control") && schema_ok("t_1a2b") && !schema_ok("Webx") && !schema_ok("a-b") && !schema_ok("x\"; DROP"));
        assert_eq!(split_schema("postgres://u:p@h/db?schema=s1&sslmode=require"), ("postgres://u:p@h/db?sslmode=require".to_string(), Some("s1".to_string())));
        assert_eq!(split_schema("postgres://u:p@h/db?schema=s1"), ("postgres://u:p@h/db".to_string(), Some("s1".to_string())));
        assert_eq!(split_schema("postgres://h/db"), ("postgres://h/db".to_string(), None));
        assert_eq!(redacted("postgres://webx:secret@db:5432/webx"), "postgres://webx:***@db:5432/webx");
        assert_eq!(redacted("/data/control.db"), "/data/control.db");
    }

    #[test]
    fn numerics_read_as_integers_or_reals() {
        // 12345678 in NUMERIC's binary form: two base-10000 digits, 1234 and 5678, weight 1
        let b = [0u8, 2, 0, 1, 0, 0, 0, 0, 0x04, 0xD2, 0x16, 0x2E];
        assert_eq!(numeric(&b, PgValueFormat::Binary).unwrap(), Value::Integer(12345678));
        // 10000: one digit (1), weight 1
        assert_eq!(numeric(&[0, 1, 0, 1, 0, 0, 0, 0, 0, 1], PgValueFormat::Binary).unwrap(), Value::Integer(10000));
        // -1.5: digits 1 and 5000, weight 0, negative, dscale 1
        assert_eq!(numeric(&[0, 2, 0, 0, 0x40, 0, 0, 1, 0, 1, 0x13, 0x88], PgValueFormat::Binary).unwrap(), Value::Real(-1.5));
        // 0.05: one digit 500, weight -1
        assert_eq!(numeric(&[0, 1, 0xFF, 0xFF, 0, 0, 0, 2, 0x01, 0xF4], PgValueFormat::Binary).unwrap(), Value::Real(0.05));
        assert_eq!(numeric(b"42", PgValueFormat::Text).unwrap(), Value::Integer(42));
    }

    #[test]
    fn sqlite_round_trip_through_the_rusqlite_shaped_calls() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, s TEXT, n INTEGER, b BLOB, r REAL);").unwrap();
        let id: i64 = c.query_row("INSERT INTO t(s, n, b, r) VALUES (?1, ?2, ?3, ?4) RETURNING id", crate::params!["a", 7, vec![1u8, 2], 1.5], |r| r.get(0)).unwrap();
        assert_eq!(id, 1);
        c.execute("INSERT INTO t(s, n) VALUES (?1, ?2)", crate::params![None::<String>, Some(3i64)]).unwrap();
        let rows: Vec<(Option<String>, i64)> = c.prepare("SELECT s, n FROM t ORDER BY id").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect();
        assert_eq!(rows, vec![(Some("a".to_string()), 7), (None, 3)]);
        assert!(c.query_row("SELECT s FROM t WHERE id = ?1", [99], |r| r.get::<_, String>(0)).optional().unwrap().is_none());
        assert_eq!(c.query_row("SELECT b, r FROM t WHERE id = 1", (), |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, f64>(1)?))).unwrap(), (vec![1, 2], 1.5));
        assert_eq!(c.query_row("SELECT n FROM t WHERE id = 1", (), |r| r.get::<_, Value>("n")).unwrap(), Value::Integer(7));
        assert!(matches!(c.query_row("SELECT s FROM t WHERE id = 1", (), |r| r.get::<_, i64>(0)), Err(Error::InvalidColumnType(0, _, "Text"))));
        // transactions roll back unless committed
        {
            let tx = c.transaction().unwrap();
            tx.execute("DELETE FROM t", ()).unwrap();
            assert!(c.transaction().is_err(), "no transaction inside a transaction");
        }
        assert_eq!(c.query_row("SELECT COUNT(*) FROM t", (), |r| r.get::<_, i64>(0)).unwrap(), 2);
        let tx = c.transaction().unwrap();
        tx.execute("DELETE FROM t WHERE id = 2", ()).unwrap();
        tx.commit().unwrap();
        assert_eq!(c.query_row("SELECT COUNT(*) FROM t", (), |r| r.get::<_, i64>(0)).unwrap(), 1);
        // unique violations read as SQLite words them
        c.execute_batch("CREATE TABLE u(k TEXT PRIMARY KEY);").unwrap();
        c.execute("INSERT INTO u(k) VALUES ('x')", ()).unwrap();
        let e = c.execute("INSERT INTO u(k) VALUES ('x')", ()).unwrap_err();
        assert!(e.is_unique_violation() && e.to_string().contains("UNIQUE"), "{e}");
        assert_eq!(c.execute("INSERT INTO u(k) VALUES ('x') ON CONFLICT DO NOTHING", ()).unwrap(), 0);
        // the version and the columns
        assert_eq!(c.user_version().unwrap(), 0);
        c.set_user_version(3).unwrap();
        assert_eq!(c.user_version().unwrap(), 3);
        assert_eq!(c.columns("t").unwrap(), ["id", "s", "n", "b", "r"]);
        assert!(c.columns("nope").unwrap().is_empty());
    }

    #[test]
    fn a_transaction_whose_connection_was_lost_is_not_reported_as_committed() {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().subsec_nanos();
        let path = std::env::temp_dir().join(format!("webx-db-lost-{}-{nanos}.db", std::process::id()));
        let p = path.to_str().unwrap();
        {
            let c = Connection::open(p, "main").unwrap();
            c.execute_batch("CREATE TABLE t(x INTEGER)").unwrap();
            let tx = c.transaction().unwrap();
            tx.execute("INSERT INTO t VALUES (1)", ()).unwrap();
            // the connection drops, as a Postgres one can: the database ends the transaction
            drop(c.backend.borrow_mut().take());
            assert!(tx.commit().unwrap_err().to_string().contains("lost inside a transaction"));
            // the next call opens a connection again, outside any transaction, and the row was never saved
            assert_eq!(c.query_row("SELECT COUNT(*) FROM t", (), |r| r.get::<_, i64>(0)).unwrap(), 0);
            c.execute("INSERT INTO t VALUES (2)", ()).unwrap();
            assert_eq!(c.query_row("SELECT COUNT(*) FROM t", (), |r| r.get::<_, i64>(0)).unwrap(), 1);
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn calls_work_from_inside_a_runtime_too() {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        rt.block_on(async {
            let c = Connection::open_in_memory().unwrap();
            let n: i64 = tokio::spawn(async move { c.query_row("SELECT 40 + 2", (), |r| r.get(0)).unwrap() }).await.unwrap();
            assert_eq!(n, 42);
        });
    }

    /// With a Postgres given: a SQLite database copied over keeps its rows, their order and ids, and new ids follow on.
    #[test]
    fn a_sqlite_database_copies_into_postgres() {
        let Some(to) = test_connection() else { return };
        let ddl = "CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, seed BLOB, score REAL);
                   CREATE TABLE memberships(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, tenant TEXT NOT NULL, PRIMARY KEY(user_id, tenant));
                   CREATE TABLE notes(k TEXT PRIMARY KEY, body TEXT);";
        let from = Connection::open_in_memory().unwrap();
        from.execute_batch(ddl).unwrap();
        for (e, s) in [("a@x.org", 1.5), ("b@x.org", 2.0), ("c@x.org", 0.25)] {
            from.execute("INSERT INTO users(email, seed, score) VALUES (?1, ?2, ?3)", crate::params![e, vec![0u8, 255], s]).unwrap();
        }
        from.execute("DELETE FROM users WHERE email = 'b@x.org'", ()).unwrap();
        from.execute("INSERT INTO memberships(user_id, tenant) VALUES (3, 'acme'), (1, 'initech')", ()).unwrap();
        // written in this order, which is not the order of their keys
        from.execute("INSERT INTO notes(k, body) VALUES ('z', 'first'), ('a', NULL), ('m', 'third')", ()).unwrap();
        from.set_user_version(4).unwrap();
        to.execute_batch(ddl).unwrap();
        let done = copy(&from, &to).unwrap();
        assert_eq!(done.iter().map(|(t, _)| t.as_str()).collect::<Vec<_>>(), ["notes", "users", "memberships"], "users before the table that refers to it");
        assert_eq!(done.iter().map(|(_, n)| *n).sum::<usize>(), 7);
        let users: Vec<(i64, String, Vec<u8>, f64)> = to.query_map("SELECT id, email, seed, score FROM users ORDER BY id", (), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap();
        assert_eq!(users, vec![(1, "a@x.org".to_string(), vec![0, 255], 1.5), (3, "c@x.org".to_string(), vec![0, 255], 0.25)]);
        let next: i64 = to.query_row("INSERT INTO users(email) VALUES ('d@x.org') RETURNING id", (), |r| r.get(0)).unwrap();
        assert_eq!(next, 4, "a new id follows the highest copied one");
        assert_eq!(to.query_map("SELECT k FROM notes ORDER BY rowid", (), |r| r.get::<_, String>(0)).unwrap(), ["z", "a", "m"], "rows keep the order they were written in");
        assert_eq!(to.user_version().unwrap(), 4);
        assert!(copy(&from, &to).unwrap_err().to_string().contains("already has"), "a copy goes into empty tables only");
    }

    /// With WEBX_TEST_DATABASE_URL set (CI's Postgres job), the same calls against Postgres, in a schema of their own.
    #[test]
    fn postgres_round_trip_when_a_database_is_given() {
        let Some(c) = test_connection() else { return };
        c.execute_batch("CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, s TEXT, n INTEGER, b BLOB, r REAL);").unwrap();
        let id: i64 = c.query_row("INSERT INTO t(s, n, b, r) VALUES (?1, ?2, ?3, ?4) RETURNING id", crate::params!["a", 7, vec![1u8, 2], 1.5], |r| r.get(0)).unwrap();
        c.execute("INSERT INTO t(s, n) VALUES (?1, ?2)", crate::params![None::<String>, Some(3i64)]).unwrap();
        let rows: Vec<(Option<String>, i64)> = c.query_map("SELECT s, n FROM t ORDER BY id", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(rows, vec![(Some("a".to_string()), 7), (None, 3)]);
        assert_eq!(c.query_row("SELECT b, r FROM t WHERE id = ?1", [id], |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, f64>(1)?))).unwrap(), (vec![1, 2], 1.5));
        assert_eq!(c.query_row("SELECT SUM(n), COUNT(*), 1 = 1 FROM t", (), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, bool>(2)?))).unwrap(), (10, 2, true));
        {
            let tx = c.transaction().unwrap();
            tx.execute("DELETE FROM t", ()).unwrap();
        }
        assert_eq!(c.query_row("SELECT COUNT(*) FROM t", (), |r| r.get::<_, i64>(0)).unwrap(), 2);
        c.execute_batch("CREATE TABLE u(k TEXT PRIMARY KEY);").unwrap();
        c.execute("INSERT INTO u(k) VALUES ('x')", ()).unwrap();
        let e = c.execute("INSERT INTO u(k) VALUES ('x')", ()).unwrap_err();
        assert!(e.is_unique_violation() && e.to_string().contains("UNIQUE"), "{e}");
        // byte order, as SQLite sorts
        c.execute("INSERT INTO u(k) VALUES ('B'), ('a'), ('-b')", ()).unwrap();
        assert_eq!(c.query_map("SELECT k FROM u ORDER BY k", [], |r| r.get::<_, String>(0)).unwrap(), ["-b", "B", "a", "x"]);
        c.set_user_version(5).unwrap();
        assert_eq!(c.user_version().unwrap(), 5);
        assert_eq!(c.columns("t").unwrap(), ["id", "s", "n", "b", "r"]);
        // the JSON helpers read fields as SQLite does
        let j = |doc: &str, f: &str| c.query_row(&format!("SELECT {}", c.json_text("?1", f)), [doc], |r| r.get::<_, Option<String>>(0)).unwrap();
        assert_eq!(j(r#"{"a":"x","n":9,"t":true,"z":null}"#, "a").as_deref(), Some("x"));
        assert_eq!(j(r#"{"n":9}"#, "n").as_deref(), Some("9"));
        assert_eq!(j(r#"{"t":true}"#, "t").as_deref(), Some("1"));
        assert_eq!(j(r#"{"z":null}"#, "z"), None);
        assert_eq!(j(r#"{}"#, "a"), None);
        assert_eq!(c.query_row("SELECT webx_real('12abc'), webx_real('x'), webx_real(' -1.5e1 ')", (), |r| Ok((r.get::<_, f64>(0)?, r.get::<_, f64>(1)?, r.get::<_, f64>(2)?))).unwrap(), (12.0, 0.0, -15.0));
    }
}
