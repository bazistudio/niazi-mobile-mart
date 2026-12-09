//! Gate 6E-2: Local SQLite Backup Restore Engine.
//!
//! Fail-closed, recoverable local SQLite restore foundation:
//! - Strict manifest & artifact validation (size <= 64 KB, no unknown fields, no duplicate keys, SHA-256, SQLite integrity)
//! - Private same-volume staging + TOCTOU re-verification
//! - Strategy B staged schema upgrade via `MigrationRunner::run` + `PRAGMA foreign_key_check`
//! - Fail-closed installation/organization/branch/device identity policy
//! - Mandatory Gate 6D pre-restore safety backup
//! - Durable `.restore_journal.json` state machine (`sync_all()`) + startup recovery guard
//! - Exclusive connection drain, WAL checkpoint, Windows file swap, and automatic rollback

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};

use crate::db::backup::{
    compute_file_sha256_and_size, create_local_backup, verify_sqlite_backup_integrity,
    LocalBackupManifest, LocalBackupResult,
};
use crate::db::connection::DatabaseConnection;
use crate::db::errors::{DbError, DbResult};
use crate::db::migrations::{MigrationRunner, MIGRATIONS};
use crate::db::offline_foundation::{
    get_installation_metadata, get_schema_version, LocalInstallationMetadata,
};
use crate::db::types::{generate_uuid_v4, utc_now};

const MAX_MANIFEST_BYTES: u64 = 65_536;
const SUPPORTED_MANIFEST_VERSION: u32 = 1;
const SUPPORTED_JOURNAL_VERSION: u32 = 1;
pub const RESTORE_JOURNAL_FILENAME: &str = ".restore_journal.json";

/// Strict manifest schema with `deny_unknown_fields`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct StrictBackupManifest {
    manifest_version: u32,
    app_version: String,
    sqlite_schema_version: i32,
    backup_created_at_utc: String,
    installation_id: Option<String>,
    organization_id: Option<String>,
    branch_id: Option<String>,
    device_id: Option<String>,
    backup_filename: String,
    file_size_bytes: u64,
    sha256: String,
    integrity_check: String,
}

impl From<StrictBackupManifest> for LocalBackupManifest {
    fn from(m: StrictBackupManifest) -> Self {
        Self {
            manifest_version: m.manifest_version,
            app_version: m.app_version,
            sqlite_schema_version: m.sqlite_schema_version,
            backup_created_at_utc: m.backup_created_at_utc,
            installation_id: m.installation_id,
            organization_id: m.organization_id,
            branch_id: m.branch_id,
            device_id: m.device_id,
            backup_filename: m.backup_filename,
            file_size_bytes: m.file_size_bytes,
            sha256: m.sha256,
            integrity_check: m.integrity_check,
        }
    }
}

/// Persistent restore state machine written to `.restore_journal.json`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RestoreState {
    Validating,
    SafetyBackupCreated,
    CandidateReady,
    SwapPrepared,
    OldDatabasePreserved,
    CandidateInstalled,
    CandidateVerified,
    RestoreCompleted,
    RollbackRequired,
    RecoveryRequired,
}

/// Durable restore journal persisted alongside the live SQLite database.
/// Contains ZERO credentials, JWTs, passwords, or device secrets.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RestoreJournal {
    pub journal_version: u32,
    pub operation_id: String,
    pub state: RestoreState,
    pub live_db_path: PathBuf,
    pub staged_candidate_path: PathBuf,
    pub previous_db_path: PathBuf,
    pub safety_backup_db_path: Option<PathBuf>,
    pub safety_backup_manifest_path: Option<PathBuf>,
    pub original_db_sha256: String,
    pub original_db_size_bytes: u64,
    pub original_schema_version: i32,
    pub original_installation_id: String,
    pub original_organization_id: String,
    pub original_branch_id: String,
    pub original_device_id: Option<String>,
    pub expected_candidate_sha256: String,
    pub expected_candidate_size_bytes: u64,
    pub expected_candidate_schema_version: i32,
    pub candidate_installation_id: String,
    pub candidate_organization_id: String,
    pub candidate_branch_id: String,
    pub candidate_device_id: Option<String>,
    pub updated_at_utc: String,
    pub last_error: Option<String>,
}

/// Validation policy controlling restore checks (fail-closed defaults).
#[derive(Debug, Clone)]
pub struct RestoreValidationPolicy {
    pub app_version: String,
    pub current_supported_schema_version: i32,
}

impl RestoreValidationPolicy {
    pub fn current(app_version: impl Into<String>) -> Self {
        let max_ver = MIGRATIONS.iter().map(|m| m.version).max().unwrap_or(0);
        Self {
            app_version: app_version.into(),
            current_supported_schema_version: max_ver,
        }
    }
}

/// Result of pre-swap backup validation.
#[derive(Debug, Clone)]
pub struct ValidatedBackupCandidate {
    pub manifest: LocalBackupManifest,
    pub staged_path: PathBuf,
    pub staged_sha256: String,
    pub staged_size_bytes: u64,
    pub original_schema_version: i32,
    pub final_schema_version: i32,
    pub metadata: LocalInstallationMetadata,
}

/// Result returned by `restore_local_backup`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalRestoreResult {
    pub operation_id: String,
    pub success: bool,
    pub previous_schema_version: i32,
    pub restored_schema_version: i32,
    pub safety_backup_path: PathBuf,
    pub safety_manifest_path: PathBuf,
    pub final_state: RestoreState,
    pub rolled_back: bool,
    pub recovery_required: bool,
}

/// Rejects duplicate object keys in a JSON string (strict single-level + nested scan).
fn reject_duplicate_json_keys(raw: &str) -> DbResult<()> {
    // Lightweight recursive lexer-level check via serde_json::Value is insufficient because
    // serde_json overwrites duplicate keys; use a custom Visitor to reject duplicate keys.
    struct NoDupVisitor;
    impl<'de> serde::de::Visitor<'de> for NoDupVisitor {
        type Value = ();
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("JSON without duplicate object keys")
        }
        fn visit_bool<E>(self, _: bool) -> Result<(), E> { Ok(()) }
        fn visit_i64<E>(self, _: i64) -> Result<(), E> { Ok(()) }
        fn visit_u64<E>(self, _: u64) -> Result<(), E> { Ok(()) }
        fn visit_f64<E>(self, _: f64) -> Result<(), E> { Ok(()) }
        fn visit_str<E>(self, _: &str) -> Result<(), E> { Ok(()) }
        fn visit_unit<E>(self) -> Result<(), E> { Ok(()) }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
            while seq.next_element_seed(NoDupSeed)?.is_some() {}
            Ok(())
        }
        fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            let mut seen = HashSet::new();
            while let Some(key) = map.next_key::<String>()? {
                if !seen.insert(key.clone()) {
                    return Err(serde::de::Error::custom(format!(
                        "Duplicate JSON key detected: '{key}'"
                    )));
                }
                map.next_value_seed(NoDupSeed)?;
            }
            Ok(())
        }
    }
    struct NoDupSeed;
    impl<'de> serde::de::DeserializeSeed<'de> for NoDupSeed {
        type Value = ();
        fn deserialize<D: serde::de::Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
            d.deserialize_any(NoDupVisitor)
        }
    }

    let mut de = serde_json::Deserializer::from_str(raw);
    NoDupVisitor
        .visit_map_or_any(&mut de)
        .map_err(|e| DbError::ValidationError(format!("Manifest JSON validation failed: {e}")))
}

trait VisitHelper {
    fn visit_map_or_any<'de, D: serde::de::Deserializer<'de>>(
        self,
        de: D,
    ) -> Result<(), D::Error>;
}

impl<T: for<'de> serde::de::Visitor<'de, Value = ()>> VisitHelper for T {
    fn visit_map_or_any<'de, D: serde::de::Deserializer<'de>>(
        self,
        de: D,
    ) -> Result<(), D::Error> {
        de.deserialize_any(self)
    }
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'))
}

fn is_safe_single_filename(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && Path::new(name).file_name().and_then(|s| s.to_str()) == Some(name)
}

fn reject_symlink(path: &Path) -> DbResult<()> {
    let meta = fs::symlink_metadata(path).map_err(|e| {
        DbError::ValidationError(format!("Failed to inspect path '{}': {e}", path.display()))
    })?;
    if meta.file_type().is_symlink() {
        return Err(DbError::ValidationError(format!(
            "Symlink/reparse-point backup path is not permitted: '{}'",
            path.display()
        )));
    }
    if !meta.file_type().is_file() {
        return Err(DbError::ValidationError(format!(
            "Backup path must be a regular file: '{}'",
            path.display()
        )));
    }
    Ok(())
}

/// Derives the Gate 6D companion manifest path (`<base>.manifest.json`) from `<base>.db`.
pub fn derive_manifest_path(backup_db_path: &Path) -> DbResult<PathBuf> {
    let fname = backup_db_path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| DbError::ValidationError("Invalid backup filename".to_string()))?;
    let stem = fname.strip_suffix(".db").ok_or_else(|| {
        DbError::ValidationError("Backup database file must end with '.db'".to_string())
    })?;
    Ok(backup_db_path.with_file_name(format!("{stem}.manifest.json")))
}

/// Parses and validates a Gate 6D manifest file strictly.
pub fn parse_and_validate_manifest(
    manifest_path: &Path,
    expected_backup_filename: &str,
) -> DbResult<LocalBackupManifest> {
    reject_symlink(manifest_path)?;
    let meta = fs::metadata(manifest_path).map_err(|e| {
        DbError::ValidationError(format!("Failed to stat manifest '{}': {e}", manifest_path.display()))
    })?;
    if meta.len() > MAX_MANIFEST_BYTES {
        return Err(DbError::ValidationError(format!(
            "Manifest exceeds maximum allowed size of {MAX_MANIFEST_BYTES} bytes"
        )));
    }
    let raw = fs::read_to_string(manifest_path).map_err(|e| {
        DbError::ValidationError(format!("Failed to read manifest: {e}"))
    })?;
    reject_duplicate_json_keys(&raw)?;

    let strict: StrictBackupManifest = serde_json::from_str(&raw).map_err(|e| {
        DbError::ValidationError(format!("Malformed or invalid backup manifest JSON: {e}"))
    })?;

    if strict.manifest_version != SUPPORTED_MANIFEST_VERSION {
        return Err(DbError::ValidationError(format!(
            "Unsupported manifest_version {}; expected {SUPPORTED_MANIFEST_VERSION}",
            strict.manifest_version
        )));
    }
    if !is_safe_single_filename(&strict.backup_filename) {
        return Err(DbError::ValidationError(
            "Manifest backup_filename contains invalid path characters".to_string(),
        ));
    }
    if strict.backup_filename != expected_backup_filename {
        return Err(DbError::ValidationError(format!(
            "Manifest backup_filename '{}' does not match selected file '{expected_backup_filename}'",
            strict.backup_filename
        )));
    }
    if !is_valid_sha256_hex(&strict.sha256) {
        return Err(DbError::ValidationError(
            "Manifest sha256 is not a valid 64-character lowercase hex digest".to_string(),
        ));
    }
    if !strict.integrity_check.trim().eq_ignore_ascii_case("ok") {
        return Err(DbError::ValidationError(
            "Manifest integrity_check is not 'ok'".to_string(),
        ));
    }
    if strict.sqlite_schema_version <= 0 {
        return Err(DbError::ValidationError(
            "Manifest sqlite_schema_version must be positive".to_string(),
        ));
    }

    Ok(strict.into())
}

/// Strictly removes SQLite `-wal` and `-shm` sidecars for `db_path` (F-6E-01).
/// `NotFound` is acceptable; any other I/O error (e.g., locked/permission denied) is fatal.
pub fn remove_sqlite_sidecars_strict(db_path: &Path) -> DbResult<()> {
    for suffix in ["-wal", "-shm"] {
        let sidecar = PathBuf::from(format!("{}{}", db_path.display(), suffix));
        match fs::remove_file(&sidecar) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(DbError::Internal(format!(
                    "Failed to remove SQLite sidecar '{}': {e}",
                    sidecar.display()
                )));
            }
        }
        if sidecar.exists() {
            return Err(DbError::Internal(format!(
                "SQLite sidecar still exists after removal attempt: '{}'",
                sidecar.display()
            )));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn replace_file_atomic_platform(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }
    let src_w: Vec<u16> = src.as_os_str().encode_wide().chain(Some(0)).collect();
    let dst_w: Vec<u16> = dst.as_os_str().encode_wide().chain(Some(0)).collect();
    let ok = unsafe {
        MoveFileExW(
            src_w.as_ptr(),
            dst_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn replace_file_atomic_platform(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::rename(src, dst)
}

/// Writes the durable restore journal without a remove-before-rename crash window (F-6E-02):
/// temp file -> `sync_all()` -> read-back validation -> atomic replace -> final read-back validation.
pub fn write_restore_journal(journal_path: &Path, journal: &RestoreJournal) -> DbResult<()> {
    let serialized = serde_json::to_string_pretty(journal).map_err(|e| {
        DbError::Internal(format!("Failed to serialize restore journal: {e}"))
    })?;
    let tmp_path = journal_path.with_extension(format!("json.tmp.{}", generate_uuid_v4()));
    {
        let mut f = File::create(&tmp_path).map_err(|e| {
            DbError::Internal(format!("Failed to create temp restore journal: {e}"))
        })?;
        f.write_all(serialized.as_bytes()).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            DbError::Internal(format!("Failed to write temp restore journal: {e}"))
        })?;
        f.sync_all().map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            DbError::Internal(format!("Failed to sync temp restore journal: {e}"))
        })?;
    }
    // Validate temp journal before replacing authoritative journal
    let tmp_check = fs::read_to_string(&tmp_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        DbError::Internal(format!("Failed to re-read temp restore journal: {e}"))
    })?;
    let _tmp_parsed: RestoreJournal = serde_json::from_str(&tmp_check).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        DbError::Internal(format!("Temp restore journal failed validation: {e}"))
    })?;

    // Replace existing journal without deleting it first
    replace_file_atomic_platform(&tmp_path, journal_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        DbError::Internal(format!("Failed to persist restore journal: {e}"))
    })?;

    // Verify persisted journal is readable and valid JSON
    let check_raw = fs::read_to_string(journal_path).map_err(|e| {
        DbError::Internal(format!("Failed to re-read persisted restore journal: {e}"))
    })?;
    let _parsed: RestoreJournal = serde_json::from_str(&check_raw).map_err(|e| {
        DbError::Internal(format!("Persisted restore journal failed verification: {e}"))
    })?;
    Ok(())
}

/// Reads and validates an existing `.restore_journal.json`, if present.
pub fn read_restore_journal(journal_path: &Path) -> DbResult<Option<RestoreJournal>> {
    if !journal_path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(journal_path).map_err(|e| {
        DbError::Internal(format!("Failed to read restore journal: {e}"))
    })?;
    let journal: RestoreJournal = serde_json::from_str(&raw).map_err(|e| {
        DbError::ValidationError(format!("Malformed restore journal: {e}"))
    })?;
    if journal.journal_version != SUPPORTED_JOURNAL_VERSION {
        return Err(DbError::ValidationError(format!(
            "Unsupported restore journal version {}",
            journal.journal_version
        )));
    }
    Ok(Some(journal))
}

/// Validates identity compatibility between live installation metadata and backup metadata.
pub fn validate_identity_compatibility(
    live: &LocalInstallationMetadata,
    backup: &LocalInstallationMetadata,
) -> DbResult<()> {
    if live.installation_id != backup.installation_id {
        return Err(DbError::ValidationError(format!(
            "Installation ID mismatch: live '{}' vs backup '{}'",
            live.installation_id, backup.installation_id
        )));
    }
    if live.organization_id != backup.organization_id {
        return Err(DbError::ValidationError(format!(
            "Organization ID mismatch: live '{}' vs backup '{}'",
            live.organization_id, backup.organization_id
        )));
    }
    if live.branch_id != backup.branch_id {
        return Err(DbError::ValidationError(format!(
            "Branch ID mismatch: live '{}' vs backup '{}'",
            live.branch_id, backup.branch_id
        )));
    }
    match (&live.device_id, &backup.device_id) {
        (Some(l), Some(b)) if l == b => Ok(()),
        (None, None) => Ok(()),
        (l, b) => Err(DbError::ValidationError(format!(
            "Device ID mismatch: live '{:?}' vs backup '{:?}'",
            l, b
        ))),
    }
}

pub fn verify_foreign_key_check(conn: &Connection) -> DbResult<()> {
    let mut stmt = conn.prepare("PRAGMA foreign_key_check")?;
    let mut rows = stmt.query([])?;
    if rows.next()?.is_some() {
        return Err(DbError::ConstraintViolation(
            "SQLite PRAGMA foreign_key_check reported foreign key violations".to_string(),
        ));
    }
    Ok(())
}

fn verify_db_file_against_expected(
    db_path: &Path,
    expected_sha256: &str,
    expected_size_bytes: u64,
    expected_schema_version: i32,
    expected_installation_id: &str,
    expected_organization_id: &str,
    expected_branch_id: &str,
    expected_device_id: &Option<String>,
    label: &str,
) -> DbResult<()> {
    if !db_path.exists() {
        return Err(DbError::NotFound(format!(
            "{label} database file does not exist: '{}'",
            db_path.display()
        )));
    }
    let (actual_sha, actual_size) = compute_file_sha256_and_size(db_path)?;
    if actual_size != expected_size_bytes || actual_sha != expected_sha256 {
        return Err(DbError::ValidationError(format!(
            "{label} database fingerprint mismatch: expected size={expected_size_bytes} sha={expected_sha256}, got size={actual_size} sha={actual_sha}"
        )));
    }
    verify_sqlite_backup_integrity(db_path)?;
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    verify_foreign_key_check(&conn)?;
    let sch = get_schema_version(&conn)?;
    if sch != expected_schema_version {
        return Err(DbError::ValidationError(format!(
            "{label} schema version mismatch: expected {expected_schema_version}, got {sch}"
        )));
    }
    let meta = get_installation_metadata(&conn)?.ok_or_else(|| {
        DbError::ValidationError(format!("{label} database is missing local_installation_metadata"))
    })?;
    if meta.installation_id != expected_installation_id
        || meta.organization_id != expected_organization_id
        || meta.branch_id != expected_branch_id
        || &meta.device_id != expected_device_id
    {
        return Err(DbError::ValidationError(format!(
            "{label} database installation identity does not match journal"
        )));
    }
    Ok(())
}

/// Proves that `db_path` is the exact verified original database recorded in `journal`.
pub fn verify_db_matches_original(db_path: &Path, journal: &RestoreJournal) -> DbResult<()> {
    verify_db_file_against_expected(
        db_path,
        &journal.original_db_sha256,
        journal.original_db_size_bytes,
        journal.original_schema_version,
        &journal.original_installation_id,
        &journal.original_organization_id,
        &journal.original_branch_id,
        &journal.original_device_id,
        "Original",
    )
}

/// Proves that `db_path` is the exact verified candidate database recorded in `journal`.
pub fn verify_db_matches_candidate(db_path: &Path, journal: &RestoreJournal) -> DbResult<()> {
    verify_db_file_against_expected(
        db_path,
        &journal.expected_candidate_sha256,
        journal.expected_candidate_size_bytes,
        journal.expected_candidate_schema_version,
        &journal.candidate_installation_id,
        &journal.candidate_organization_id,
        &journal.candidate_branch_id,
        &journal.candidate_device_id,
        "Candidate",
    )
}

/// Full fail-closed validation + private same-volume staging + Strategy B staged migration upgrade.
/// Never touches the live database.
pub fn validate_backup_for_restore(
    source_backup_path: &Path,
    live_db_dir: &Path,
    live_meta: &LocalInstallationMetadata,
    policy: &RestoreValidationPolicy,
) -> DbResult<ValidatedBackupCandidate> {
    reject_symlink(source_backup_path)?;
    let canonical_source = fs::canonicalize(source_backup_path).map_err(|e| {
        DbError::ValidationError(format!(
            "Failed to canonicalize backup path '{}': {e}",
            source_backup_path.display()
        ))
    })?;
    let backup_filename = canonical_source
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| DbError::ValidationError("Invalid backup filename".to_string()))?
        .to_string();
    let manifest_path = derive_manifest_path(&canonical_source)?;
    if !manifest_path.exists() {
        return Err(DbError::NotFound(format!(
            "Companion manifest not found: '{}'",
            manifest_path.display()
        )));
    }

    let manifest = parse_and_validate_manifest(&manifest_path, &backup_filename)?;

    // Check source bytes against manifest
    let (src_sha, src_size) = compute_file_sha256_and_size(&canonical_source)?;
    if src_size != manifest.file_size_bytes {
        return Err(DbError::ValidationError(format!(
            "Backup file size mismatch: expected {} bytes, got {src_size}",
            manifest.file_size_bytes
        )));
    }
    if src_sha != manifest.sha256 {
        return Err(DbError::ValidationError(
            "Backup SHA-256 mismatch against manifest".to_string(),
        ));
    }
    verify_sqlite_backup_integrity(&canonical_source)?;

    // Copy to private same-volume staging file (TOCTOU protection)
    fs::create_dir_all(live_db_dir).map_err(|e| {
        DbError::Internal(format!("Failed to access live DB directory: {e}"))
    })?;
    let staged_path = live_db_dir.join(format!(".restore_stage_{}.db.tmp", generate_uuid_v4()));
    let cleanup_staged = || {
        let _ = fs::remove_file(&staged_path);
        let _ = fs::remove_file(format!("{}-wal", staged_path.display()));
        let _ = fs::remove_file(format!("{}-shm", staged_path.display()));
    };

    if let Err(e) = fs::copy(&canonical_source, &staged_path) {
        cleanup_staged();
        return Err(DbError::Internal(format!(
            "Failed to copy backup to staging: {e}"
        )));
    }

    // Re-verify staged copy bytes & integrity
    let (staged_sha, staged_size) = match compute_file_sha256_and_size(&staged_path) {
        Ok(res) => res,
        Err(e) => {
            cleanup_staged();
            return Err(e);
        }
    };
    if staged_size != manifest.file_size_bytes || staged_sha != manifest.sha256 {
        cleanup_staged();
        return Err(DbError::ValidationError(
            "Staged backup bytes changed during copy (TOCTOU mismatch)".to_string(),
        ));
    }
    if let Err(e) = verify_sqlite_backup_integrity(&staged_path) {
        cleanup_staged();
        return Err(e);
    }

    // Verify actual staged DB schema & metadata against manifest BEFORE any migration
    let (actual_schema, staged_meta) = {
        let conn = match Connection::open_with_flags(&staged_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
            Ok(c) => c,
            Err(e) => {
                cleanup_staged();
                return Err(DbError::Internal(format!(
                    "Failed to open staged backup read-only: {e}"
                )));
            }
        };
        let sch = match get_schema_version(&conn) {
            Ok(v) => v,
            Err(e) => {
                cleanup_staged();
                return Err(e);
            }
        };
        let meta = match get_installation_metadata(&conn) {
            Ok(Some(m)) => m,
            Ok(None) => {
                cleanup_staged();
                return Err(DbError::ValidationError(
                    "Backup database is missing local_installation_metadata".to_string(),
                ));
            }
            Err(e) => {
                cleanup_staged();
                return Err(e);
            }
        };
        (sch, meta)
    };

    if actual_schema != manifest.sqlite_schema_version {
        cleanup_staged();
        return Err(DbError::ValidationError(format!(
            "Manifest schema version ({}) does not match backup database schema version ({actual_schema})",
            manifest.sqlite_schema_version
        )));
    }
    if actual_schema > policy.current_supported_schema_version {
        cleanup_staged();
        return Err(DbError::ValidationError(format!(
            "Backup schema version ({actual_schema}) is newer than supported version ({})",
            policy.current_supported_schema_version
        )));
    }

    // Manifest identity must match actual DB identity
    if manifest.installation_id.as_deref() != Some(staged_meta.installation_id.as_str())
        || manifest.organization_id.as_deref() != Some(staged_meta.organization_id.as_str())
        || manifest.branch_id.as_deref() != Some(staged_meta.branch_id.as_str())
        || manifest.device_id != staged_meta.device_id
    {
        cleanup_staged();
        return Err(DbError::ValidationError(
            "Manifest identity fields do not match actual backup database metadata".to_string(),
        ));
    }

    // Compare backup DB identity against live DB identity
    if let Err(e) = validate_identity_compatibility(live_meta, &staged_meta) {
        cleanup_staged();
        return Err(e);
    }

    // Strategy B: If older schema, run migrations against the STAGED copy only
    let mut final_schema = actual_schema;
    if actual_schema < policy.current_supported_schema_version {
        let mut rw_conn = match Connection::open(&staged_path) {
            Ok(c) => c,
            Err(e) => {
                cleanup_staged();
                return Err(DbError::Internal(format!(
                    "Failed to open staged DB for migration upgrade: {e}"
                )));
            }
        };
        if let Err(e) = rw_conn.pragma_update(None, "journal_mode", "DELETE") {
            cleanup_staged();
            return Err(e.into());
        }
        if let Err(e) = rw_conn.pragma_update(None, "foreign_keys", "ON") {
            cleanup_staged();
            return Err(e.into());
        }
        if let Err(e) = MigrationRunner::run(&mut rw_conn) {
            cleanup_staged();
            return Err(e);
        }
        final_schema = match get_schema_version(&rw_conn) {
            Ok(v) => v,
            Err(e) => {
                cleanup_staged();
                return Err(e);
            }
        };
        if final_schema != policy.current_supported_schema_version {
            cleanup_staged();
            return Err(DbError::MigrationError(format!(
                "Staged migration ended at version {final_schema}; expected {}",
                policy.current_supported_schema_version
            )));
        }
        if let Err(e) = verify_foreign_key_check(&rw_conn) {
            cleanup_staged();
            return Err(e);
        }
        // Checkpoint any WAL frames before closing staged connection (F-6E-05)
        let _ = rw_conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
        drop(rw_conn);
        if let Err(e) = remove_sqlite_sidecars_strict(&staged_path) {
            cleanup_staged();
            return Err(e);
        }
        if let Err(e) = verify_sqlite_backup_integrity(&staged_path) {
            cleanup_staged();
            return Err(e);
        }
    }

    let (final_sha, final_size) = match compute_file_sha256_and_size(&staged_path) {
        Ok(res) => res,
        Err(e) => {
            cleanup_staged();
            return Err(e);
        }
    };

    Ok(ValidatedBackupCandidate {
        manifest,
        staged_path,
        staged_sha256: final_sha,
        staged_size_bytes: final_size,
        original_schema_version: actual_schema,
        final_schema_version: final_schema,
        metadata: staged_meta,
    })
}

/// Helper to preserve a rejected live DB aside under a unique operation-owned name without overwriting.
fn preserve_rejected_live_db(live_db_path: &Path, operation_id: &str) -> DbResult<()> {
    if !live_db_path.exists() {
        return Ok(());
    }
    let parent = live_db_path
        .parent()
        .ok_or_else(|| DbError::Internal("Live DB has no parent directory".to_string()))?;
    let mut rejected_path = parent.join(format!(".restore_rejected_{operation_id}.db.bak"));
    if rejected_path.exists() {
        rejected_path = parent.join(format!(
            ".restore_rejected_{operation_id}_{}.db.bak",
            generate_uuid_v4()
        ));
    }
    fs::rename(live_db_path, &rejected_path).map_err(|e| {
        DbError::Internal(format!(
            "Failed to preserve rejected live DB to '{}': {e}",
            rejected_path.display()
        ))
    })?;
    Ok(())
}

/// Startup recovery guard invoked by `DatabaseConnection::open_file` before opening `live_db_path`.
/// Deterministically proves authority via fingerprints + schema + identity (F-6E-04) and fails closed
/// whenever evidence is missing or contradictory.
pub fn recover_interrupted_restore_if_needed(live_db_path: &Path) -> DbResult<()> {
    let Some(parent) = live_db_path.parent() else {
        return Ok(());
    };
    let journal_path = parent.join(RESTORE_JOURNAL_FILENAME);
    let Some(journal) = read_restore_journal(&journal_path)? else {
        return Ok(());
    };

    match journal.state {
        RestoreState::Validating
        | RestoreState::SafetyBackupCreated
        | RestoreState::CandidateReady
        | RestoreState::SwapPrepared => {
            // Live DB was not yet replaced; verify live DB integrity before cleaning temp artifacts
            verify_sqlite_backup_integrity(live_db_path)?;
            let _ = fs::remove_file(&journal.staged_candidate_path);
            let _ = remove_sqlite_sidecars_strict(&journal.staged_candidate_path);
            let _ = fs::remove_file(&journal_path);
            Ok(())
        }
        RestoreState::OldDatabasePreserved | RestoreState::RollbackRequired => {
            // NEVER accept live_db_path merely because it exists!
            // If live_db_path is already proven to be the exact original DB, finish cleanup.
            if live_db_path.exists() && verify_db_matches_original(live_db_path, &journal).is_ok() {
                let _ = fs::remove_file(&journal.staged_candidate_path);
                let _ = fs::remove_file(&journal_path);
                return Ok(());
            }

            // Otherwise, previous_db_path MUST be proven to be the exact original DB
            if let Err(orig_err) = verify_db_matches_original(&journal.previous_db_path, &journal) {
                return Err(DbError::Internal(format!(
                    "RECOVERY_REQUIRED: Cannot prove original DB authority during {:?} recovery ({orig_err}). Artifacts preserved.",
                    journal.state
                )));
            }

            // Preserve any rejected candidate currently sitting at live_db_path
            preserve_rejected_live_db(live_db_path, &journal.operation_id)?;
            remove_sqlite_sidecars_strict(live_db_path)?;
            remove_sqlite_sidecars_strict(&journal.previous_db_path)?;

            fs::rename(&journal.previous_db_path, live_db_path).map_err(|e| {
                DbError::Internal(format!(
                    "RECOVERY_REQUIRED: Startup recovery failed to restore verified original DB: {e}"
                ))
            })?;
            verify_db_matches_original(live_db_path, &journal)?;
            let _ = fs::remove_file(&journal.staged_candidate_path);
            let _ = fs::remove_file(&journal_path);
            Ok(())
        }
        RestoreState::CandidateInstalled | RestoreState::CandidateVerified => {
            // Re-verify installed candidate fingerprint, schema, integrity, FK, and identity
            if verify_db_matches_candidate(live_db_path, &journal).is_ok() {
                let _ = fs::remove_file(&journal.previous_db_path);
                let _ = fs::remove_file(&journal_path);
                Ok(())
            } else if verify_db_matches_original(&journal.previous_db_path, &journal).is_ok() {
                preserve_rejected_live_db(live_db_path, &journal.operation_id)?;
                remove_sqlite_sidecars_strict(live_db_path)?;
                remove_sqlite_sidecars_strict(&journal.previous_db_path)?;
                fs::rename(&journal.previous_db_path, live_db_path).map_err(|e| {
                    DbError::Internal(format!(
                        "RECOVERY_REQUIRED: Startup rollback failed to restore verified original DB: {e}"
                    ))
                })?;
                verify_db_matches_original(live_db_path, &journal)?;
                let _ = fs::remove_file(&journal_path);
                Ok(())
            } else {
                Err(DbError::Internal(
                    "RECOVERY_REQUIRED: Interrupted restore left neither candidate nor original DB verified. Artifacts preserved.".to_string(),
                ))
            }
        }
        RestoreState::RestoreCompleted => {
            // Verify live DB integrity and candidate identity before removing leftover previous_db_path/journal
            verify_sqlite_backup_integrity(live_db_path)?;
            let conn = Connection::open_with_flags(live_db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let meta = get_installation_metadata(&conn)?.ok_or_else(|| {
                DbError::Internal("RECOVERY_REQUIRED: Live DB missing metadata in RestoreCompleted".to_string())
            })?;
            if meta.installation_id != journal.candidate_installation_id
                || meta.organization_id != journal.candidate_organization_id
                || meta.branch_id != journal.candidate_branch_id
            {
                return Err(DbError::Internal(
                    "RECOVERY_REQUIRED: Live DB identity contradicts RestoreCompleted journal".to_string(),
                ));
            }
            drop(conn);
            let _ = fs::remove_file(&journal.previous_db_path);
            let _ = fs::remove_file(&journal_path);
            Ok(())
        }
        RestoreState::RecoveryRequired => Err(DbError::Internal(format!(
            "RECOVERY_REQUIRED: Previous restore rollback failed (operation {}). Manual recovery required from safety backup {:?}.",
            journal.operation_id, journal.safety_backup_db_path
        ))),
    }
}

/// Orchestrates a complete, fail-closed, recoverable local SQLite backup restore.
pub async fn restore_local_backup(
    db: &DatabaseConnection,
    source_backup_path: &Path,
    safety_backup_dir: &Path,
    policy: &RestoreValidationPolicy,
) -> DbResult<LocalRestoreResult> {
    let live_db_path = db
        .path()
        .ok_or_else(|| {
            DbError::ValidationError("Cannot restore into an in-memory SQLite database".to_string())
        })?
        .to_path_buf();
    let live_db_dir = live_db_path
        .parent()
        .ok_or_else(|| DbError::Internal("Live database has no parent directory".to_string()))?
        .to_path_buf();

    // 1. Read live schema & installation metadata
    let (live_schema, live_meta) = db
        .call_blocking(|conn| {
            let sch = get_schema_version(conn)?;
            let meta = get_installation_metadata(conn)?.ok_or_else(|| {
                DbError::ValidationError(
                    "Live database is missing local_installation_metadata; restore refused"
                        .to_string(),
                )
            })?;
            Ok((sch, meta))
        })
        .await?;

    // 2. Full fail-closed validation + private staging + Strategy B staged upgrade
    let candidate = validate_backup_for_restore(source_backup_path, &live_db_dir, &live_meta, policy)?;

    // 3. Mandatory pre-restore safety backup (abort before touching live DB on any failure)
    let safety: LocalBackupResult = match create_local_backup(db, safety_backup_dir, &policy.app_version).await {
        Ok(res) => res,
        Err(e) => {
            let _ = fs::remove_file(&candidate.staged_path);
            return Err(DbError::Internal(format!(
                "Pre-restore safety backup failed; restore aborted: {e}"
            )));
        }
    };

    // Independently verify safety backup before proceeding
    let (safe_sha, safe_size) = compute_file_sha256_and_size(&safety.backup_path)?;
    if safe_sha != safety.manifest.sha256 || safe_size != safety.manifest.file_size_bytes {
        let _ = fs::remove_file(&candidate.staged_path);
        return Err(DbError::Internal(
            "Pre-restore safety backup failed independent SHA-256/size verification; restore aborted"
                .to_string(),
        ));
    }
    verify_sqlite_backup_integrity(&safety.backup_path)?;

    let operation_id = generate_uuid_v4();
    let previous_db_path = live_db_dir.join(format!(".restore_prev_{operation_id}.db.bak"));
    let journal_path = live_db_dir.join(RESTORE_JOURNAL_FILENAME);

    let mut journal = RestoreJournal {
        journal_version: SUPPORTED_JOURNAL_VERSION,
        operation_id: operation_id.clone(),
        state: RestoreState::SwapPrepared,
        live_db_path: live_db_path.clone(),
        staged_candidate_path: candidate.staged_path.clone(),
        previous_db_path: previous_db_path.clone(),
        safety_backup_db_path: Some(safety.backup_path.clone()),
        safety_backup_manifest_path: Some(safety.manifest_path.clone()),
        original_db_sha256: safety.manifest.sha256.clone(),
        original_db_size_bytes: safety.manifest.file_size_bytes,
        original_schema_version: live_schema,
        original_installation_id: live_meta.installation_id.clone(),
        original_organization_id: live_meta.organization_id.clone(),
        original_branch_id: live_meta.branch_id.clone(),
        original_device_id: live_meta.device_id.clone(),
        expected_candidate_sha256: candidate.staged_sha256.clone(),
        expected_candidate_size_bytes: candidate.staged_size_bytes,
        expected_candidate_schema_version: candidate.final_schema_version,
        candidate_installation_id: candidate.metadata.installation_id.clone(),
        candidate_organization_id: candidate.metadata.organization_id.clone(),
        candidate_branch_id: candidate.metadata.branch_id.clone(),
        candidate_device_id: candidate.metadata.device_id.clone(),
        updated_at_utc: utc_now(),
        last_error: None,
    };

    write_restore_journal(&journal_path, &journal)?;

    // 4. Exclusive drain, WAL checkpoint, handle release, Windows file swap, reopen & verify
    let swap_res = db
        .replace_file_with_rollback(
            &candidate.staged_path,
            &previous_db_path,
            &journal_path,
            &mut journal,
            candidate.final_schema_version,
            &live_meta,
        )
        .await;

    match swap_res {
        Ok(()) => {
            journal.state = RestoreState::RestoreCompleted;
            journal.updated_at_utc = utc_now();
            write_restore_journal(&journal_path, &journal)?;
            let _ = fs::remove_file(&previous_db_path);
            let _ = fs::remove_file(&journal_path);

            Ok(LocalRestoreResult {
                operation_id,
                success: true,
                previous_schema_version: live_schema,
                restored_schema_version: candidate.final_schema_version,
                safety_backup_path: safety.backup_path,
                safety_manifest_path: safety.manifest_path,
                final_state: RestoreState::RestoreCompleted,
                rolled_back: false,
                recovery_required: false,
            })
        }
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::offline_foundation::initialize_installation_metadata;
    use crate::db::transaction::with_transaction;
    use rusqlite::params;

    const ORG_ID: &str = "00000000-0000-0000-0000-000000000001";
    const BRANCH_MAIN: &str = "00000000-0000-0000-0000-000000000002";
    const BRANCH_OTHER: &str = "00000000-0000-0000-0000-000000000003";

    fn temp_test_dir(prefix: &str) -> PathBuf {
        std::env::temp_dir().join(format!("{prefix}_{}", generate_uuid_v4()))
    }

    #[tokio::test]
    async fn test_restore_valid_backup_roundtrip_and_preserves_safety_backup() {
        let root = temp_test_dir("nmm_gate6e_roundtrip");
        let live_path = root.join("live").join("niazi_local.db");
        let backup_dir = root.join("backups");
        let safety_dir = root.join("safety");

        let db = DatabaseConnection::open_file(&live_path).unwrap();
        with_transaction(&db, |tx| {
            initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, Some("PC-1"))?;
            tx.execute(
                "INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
                 VALUES ('11111111-1111-1111-1111-111111111111', ?1, 'Original User', 'orig_u', 'h', 'CASHIER', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                params![BRANCH_MAIN],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        // Create Gate 6D backup containing 'orig_u'
        let bak = create_local_backup(&db, &backup_dir, "1.4.5").await.unwrap();

        // Mutate live DB after backup
        with_transaction(&db, |tx| {
            tx.execute(
                "INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
                 VALUES ('22222222-2222-2222-2222-222222222222', ?1, 'After Backup User', 'after_u', 'h', 'CASHIER', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                params![BRANCH_MAIN],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let policy = RestoreValidationPolicy::current("1.4.5");
        let res = restore_local_backup(&db, &bak.backup_path, &safety_dir, &policy)
            .await
            .unwrap();

        assert!(res.success);
        assert!(!res.rolled_back);
        assert!(!res.recovery_required);
        assert!(res.safety_backup_path.exists());
        assert!(res.safety_manifest_path.exists());

        // Verify live DB now has 'orig_u' and NOT 'after_u'
        let (has_orig, has_after): (i64, i64) = db
            .call_blocking(|conn| {
                let c1: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM users WHERE username = 'orig_u'",
                    [],
                    |r| r.get(0),
                )?;
                let c2: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM users WHERE username = 'after_u'",
                    [],
                    |r| r.get(0),
                )?;
                Ok((c1, c2))
            })
            .await
            .unwrap();
        assert_eq!(has_orig, 1);
        assert_eq!(has_after, 0);

        drop(db);
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn test_restore_rejects_tampered_sha256_duplicate_keys_and_identity_mismatch() {
        let root = temp_test_dir("nmm_gate6e_reject");
        let live_path = root.join("live").join("niazi_local.db");
        let backup_dir = root.join("backups");
        let safety_dir = root.join("safety");

        let db = DatabaseConnection::open_file(&live_path).unwrap();
        with_transaction(&db, |tx| {
            initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, None)?;
            Ok(())
        })
        .await
        .unwrap();

        let bak = create_local_backup(&db, &backup_dir, "1.4.5").await.unwrap();
        let policy = RestoreValidationPolicy::current("1.4.5");

        // 1. Duplicate JSON keys rejected
        assert!(reject_duplicate_json_keys(r#"{"a": 1, "a": 2}"#).is_err());

        // 2. Tampered backup bytes rejected before touching live DB
        let orig_bytes = fs::read(&bak.backup_path).unwrap();
        let mut tampered = orig_bytes.clone();
        tampered[0] ^= 0xFF;
        fs::write(&bak.backup_path, &tampered).unwrap();
        let err = restore_local_backup(&db, &bak.backup_path, &safety_dir, &policy).await;
        assert!(err.is_err());
        // Restore original bytes
        fs::write(&bak.backup_path, &orig_bytes).unwrap();

        // 3. Identity mismatch (different installation_id) rejected
        let live_meta = LocalInstallationMetadata {
            installation_id: "99999999-9999-9999-9999-999999999999".to_string(),
            organization_id: ORG_ID.to_string(),
            branch_id: BRANCH_MAIN.to_string(),
            device_id: None,
            device_label: None,
            created_at: utc_now(),
            updated_at: utc_now(),
        };
        let bak_meta = LocalInstallationMetadata {
            installation_id: "88888888-8888-8888-8888-888888888888".to_string(),
            organization_id: ORG_ID.to_string(),
            branch_id: BRANCH_OTHER.to_string(),
            device_id: Some("77777777-7777-7777-7777-777777777777".to_string()),
            device_label: None,
            created_at: utc_now(),
            updated_at: utc_now(),
        };
        assert!(validate_identity_compatibility(&live_meta, &bak_meta).is_err());

        drop(db);
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn test_startup_recovery_from_persisted_journal() {
        let root = temp_test_dir("nmm_gate6e_recovery");
        let live_dir = root.join("live");
        let live_path = live_dir.join("niazi_local.db");
        let prev_path = live_dir.join(".restore_prev_sim.db.bak");
        let staged_path = live_dir.join(".restore_stage_sim.db.tmp");
        let journal_path = live_dir.join(RESTORE_JOURNAL_FILENAME);

        // Create a valid DB with installation metadata, then move it to prev_path to simulate crash
        let (orig_sha, orig_size, orig_meta) = {
            let db = DatabaseConnection::open_file(&live_path).unwrap();
            let meta = with_transaction(&db, |tx| {
                initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, Some("PC-1"))
            })
            .await
            .unwrap();
            drop(db);
            let _ = remove_sqlite_sidecars_strict(&live_path);
            let (sha, sz) = compute_file_sha256_and_size(&live_path).unwrap();
            (sha, sz, meta)
        };
        fs::rename(&live_path, &prev_path).unwrap();

        let make_journal = |state: RestoreState| RestoreJournal {
            journal_version: SUPPORTED_JOURNAL_VERSION,
            operation_id: generate_uuid_v4(),
            state,
            live_db_path: live_path.clone(),
            staged_candidate_path: staged_path.clone(),
            previous_db_path: prev_path.clone(),
            safety_backup_db_path: None,
            safety_backup_manifest_path: None,
            original_db_sha256: orig_sha.clone(),
            original_db_size_bytes: orig_size,
            original_schema_version: 25,
            original_installation_id: orig_meta.installation_id.clone(),
            original_organization_id: orig_meta.organization_id.clone(),
            original_branch_id: orig_meta.branch_id.clone(),
            original_device_id: orig_meta.device_id.clone(),
            expected_candidate_sha256: "a".repeat(64),
            expected_candidate_size_bytes: 1024,
            expected_candidate_schema_version: 25,
            candidate_installation_id: orig_meta.installation_id.clone(),
            candidate_organization_id: orig_meta.organization_id.clone(),
            candidate_branch_id: orig_meta.branch_id.clone(),
            candidate_device_id: orig_meta.device_id.clone(),
            updated_at_utc: utc_now(),
            last_error: None,
        };

        // 1. OldDatabasePreserved restores verified prev_path -> live_path
        let j1 = make_journal(RestoreState::OldDatabasePreserved);
        write_restore_journal(&journal_path, &j1).unwrap();
        let recovered_db = DatabaseConnection::open_file(&live_path).unwrap();
        assert!(live_path.exists());
        assert!(!journal_path.exists());
        drop(recovered_db);

        // 2. RollbackRequired with a REJECTED candidate still sitting at live_path (F-6E-04)
        let _ = remove_sqlite_sidecars_strict(&live_path);
        fs::rename(&live_path, &prev_path).unwrap();
        // Place a different (rejected) SQLite file at live_path
        {
            let bad_db = DatabaseConnection::open_file(&live_path).unwrap();
            drop(bad_db);
            let _ = remove_sqlite_sidecars_strict(&live_path);
        }
        let j2 = make_journal(RestoreState::RollbackRequired);
        write_restore_journal(&journal_path, &j2).unwrap();
        let recovered_db2 = DatabaseConnection::open_file(&live_path).unwrap();
        assert!(live_path.exists());
        assert!(!journal_path.exists());
        // Rejected candidate must have been preserved aside
        let rejected_aside = live_dir.join(format!(".restore_rejected_{}.db.bak", j2.operation_id));
        assert!(rejected_aside.exists());
        // Live DB must have the verified original installation metadata
        let live_meta = recovered_db2
            .call_blocking(|c| get_installation_metadata(c))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(live_meta.installation_id, orig_meta.installation_id);
        drop(recovered_db2);

        // 3. RollbackRequired with missing previous_db_path fails closed
        let j3 = make_journal(RestoreState::RollbackRequired);
        write_restore_journal(&journal_path, &j3).unwrap();
        // Remove prev_path and corrupt live_path so neither matches original
        let _ = fs::remove_file(&prev_path);
        fs::write(&live_path, b"not-the-original").unwrap();
        assert!(DatabaseConnection::open_file(&live_path).is_err());

        // 4. RECOVERY_REQUIRED must fail closed on startup
        let j4 = make_journal(RestoreState::RecoveryRequired);
        write_restore_journal(&journal_path, &j4).unwrap();
        assert!(DatabaseConnection::open_file(&live_path).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn test_candidate_installed_and_verified_revalidation_and_fallback() {
        let root = temp_test_dir("nmm_gate6e_cand_recov");
        let live_dir = root.join("live");
        let live_path = live_dir.join("niazi_local.db");
        let prev_path = live_dir.join(".restore_prev_cand.db.bak");
        let journal_path = live_dir.join(RESTORE_JOURNAL_FILENAME);

        // Create original DB
        let (orig_sha, orig_size, orig_meta) = {
            let db = DatabaseConnection::open_file(&live_path).unwrap();
            let meta = with_transaction(&db, |tx| {
                initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, Some("PC-1"))
            })
            .await
            .unwrap();
            drop(db);
            let _ = remove_sqlite_sidecars_strict(&live_path);
            let (sha, sz) = compute_file_sha256_and_size(&live_path).unwrap();
            (sha, sz, meta)
        };
        fs::rename(&live_path, &prev_path).unwrap();

        // Create tampered candidate at live_path
        fs::write(&live_path, b"tampered-candidate-bytes").unwrap();

        let journal = RestoreJournal {
            journal_version: SUPPORTED_JOURNAL_VERSION,
            operation_id: generate_uuid_v4(),
            state: RestoreState::CandidateVerified,
            live_db_path: live_path.clone(),
            staged_candidate_path: live_dir.join(".stage.tmp"),
            previous_db_path: prev_path.clone(),
            safety_backup_db_path: None,
            safety_backup_manifest_path: None,
            original_db_sha256: orig_sha,
            original_db_size_bytes: orig_size,
            original_schema_version: 25,
            original_installation_id: orig_meta.installation_id.clone(),
            original_organization_id: orig_meta.organization_id.clone(),
            original_branch_id: orig_meta.branch_id.clone(),
            original_device_id: orig_meta.device_id.clone(),
            expected_candidate_sha256: "b".repeat(64),
            expected_candidate_size_bytes: 4096,
            expected_candidate_schema_version: 25,
            candidate_installation_id: orig_meta.installation_id.clone(),
            candidate_organization_id: orig_meta.organization_id.clone(),
            candidate_branch_id: orig_meta.branch_id.clone(),
            candidate_device_id: orig_meta.device_id.clone(),
            updated_at_utc: utc_now(),
            last_error: None,
        };
        write_restore_journal(&journal_path, &journal).unwrap();

        // CandidateVerified with tampered candidate must NOT accept candidate; must roll back to verified original
        let db = DatabaseConnection::open_file(&live_path).unwrap();
        let meta = db
            .call_blocking(|c| get_installation_metadata(c))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(meta.installation_id, orig_meta.installation_id);
        assert!(!journal_path.exists());
        drop(db);

        // Malformed journal and unsupported journal version must fail closed
        fs::write(&journal_path, "{not-valid-json").unwrap();
        assert!(DatabaseConnection::open_file(&live_path).is_err());

        let mut bad_ver = journal;
        bad_ver.journal_version = 999;
        fs::write(&journal_path, serde_json::to_string(&bad_ver).unwrap()).unwrap();
        assert!(DatabaseConnection::open_file(&live_path).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn test_manifest_strict_validation_and_schema_rejections() {
        let root = temp_test_dir("nmm_gate6e_manifest_strict");
        let live_path = root.join("live").join("niazi_local.db");
        let backup_dir = root.join("backups");
        let safety_dir = root.join("safety");

        let db = DatabaseConnection::open_file(&live_path).unwrap();
        with_transaction(&db, |tx| {
            initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, None)?;
            Ok(())
        })
        .await
        .unwrap();

        let bak = create_local_backup(&db, &backup_dir, "1.4.5").await.unwrap();
        let orig_manifest_raw = fs::read_to_string(&bak.manifest_path).unwrap();
        let policy = RestoreValidationPolicy::current("1.4.5");

        // 1. Unknown manifest field rejected
        let mut val: serde_json::Value = serde_json::from_str(&orig_manifest_raw).unwrap();
        val["unexpected_secret"] = serde_json::json!("bad");
        fs::write(&bak.manifest_path, serde_json::to_string(&val).unwrap()).unwrap();
        assert!(restore_local_backup(&db, &bak.backup_path, &safety_dir, &policy).await.is_err());

        // 2. Manifest > 64 KB rejected
        let huge = format!("{}{}", " ", "a".repeat(70_000));
        fs::write(&bak.manifest_path, huge).unwrap();
        assert!(restore_local_backup(&db, &bak.backup_path, &safety_dir, &policy).await.is_err());

        // 3. Manifest schema version mismatch vs actual DB rejected
        let mut val_sch: serde_json::Value = serde_json::from_str(&orig_manifest_raw).unwrap();
        val_sch["sqlite_schema_version"] = serde_json::json!(24);
        fs::write(&bak.manifest_path, serde_json::to_string(&val_sch).unwrap()).unwrap();
        assert!(restore_local_backup(&db, &bak.backup_path, &safety_dir, &policy).await.is_err());

        // 4. Future schema version rejected
        fs::write(&bak.manifest_path, &orig_manifest_raw).unwrap();
        let future_policy = RestoreValidationPolicy {
            app_version: "1.4.5".to_string(),
            current_supported_schema_version: 24,
        };
        assert!(restore_local_backup(&db, &bak.backup_path, &safety_dir, &future_policy).await.is_err());

        // 5. One-sided device_id rejected, both-NULL device_id allowed
        let base_meta = LocalInstallationMetadata {
            installation_id: "11111111-1111-1111-1111-111111111111".to_string(),
            organization_id: ORG_ID.to_string(),
            branch_id: BRANCH_MAIN.to_string(),
            device_id: None,
            device_label: None,
            created_at: utc_now(),
            updated_at: utc_now(),
        };
        assert!(validate_identity_compatibility(&base_meta, &base_meta).is_ok());
        let mut one_sided = base_meta.clone();
        one_sided.device_id = Some("22222222-2222-2222-2222-222222222222".to_string());
        assert!(validate_identity_compatibility(&base_meta, &one_sided).is_err());

        drop(db);
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn test_mid_swap_rollback_and_double_failure_poisons_connection() {
        let root = temp_test_dir("nmm_gate6e_rollback_poison");
        let live_dir = root.join("live");
        let live_path = live_dir.join("niazi_local.db");
        let prev_path = live_dir.join(".restore_prev_rb.db.bak");
        let journal_path = live_dir.join(RESTORE_JOURNAL_FILENAME);

        let db = DatabaseConnection::open_file(&live_path).unwrap();
        let live_meta = with_transaction(&db, |tx| {
            initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, Some("PC-1"))
        })
        .await
        .unwrap();

        // 1. Mid-swap rollback: pass a corrupted staged candidate so post-reopen integrity fails -> rolls back cleanly
        let bad_staged = live_dir.join(".bad_stage.db.tmp");
        fs::write(&bad_staged, b"corrupted-sqlite-file").unwrap();

        let mut journal = RestoreJournal {
            journal_version: SUPPORTED_JOURNAL_VERSION,
            operation_id: generate_uuid_v4(),
            state: RestoreState::SwapPrepared,
            live_db_path: live_path.clone(),
            staged_candidate_path: bad_staged.clone(),
            previous_db_path: prev_path.clone(),
            safety_backup_db_path: None,
            safety_backup_manifest_path: None,
            original_db_sha256: String::new(),
            original_db_size_bytes: 0,
            original_schema_version: 25,
            original_installation_id: live_meta.installation_id.clone(),
            original_organization_id: live_meta.organization_id.clone(),
            original_branch_id: live_meta.branch_id.clone(),
            original_device_id: live_meta.device_id.clone(),
            expected_candidate_sha256: "c".repeat(64),
            expected_candidate_size_bytes: 21,
            expected_candidate_schema_version: 25,
            candidate_installation_id: live_meta.installation_id.clone(),
            candidate_organization_id: live_meta.organization_id.clone(),
            candidate_branch_id: live_meta.branch_id.clone(),
            candidate_device_id: live_meta.device_id.clone(),
            updated_at_utc: utc_now(),
            last_error: None,
        };
        write_restore_journal(&journal_path, &journal).unwrap();

        let rb_err = db
            .replace_file_with_rollback(&bad_staged, &prev_path, &journal_path, &mut journal, 25, &live_meta)
            .await;
        assert!(rb_err.is_err());
        assert!(db.recovery_required_reason().is_none(), "Clean rollback must not poison connection");
        // Original DB must still be queryable and intact
        let meta_after = db
            .call_blocking(|c| get_installation_metadata(c))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(meta_after.installation_id, live_meta.installation_id);

        // 2. Rollback double-failure: wrong original_schema_version causes rollback verification to fail -> poisons connection
        let bad_staged2 = live_dir.join(".bad_stage2.db.tmp");
        fs::write(&bad_staged2, b"corrupted-sqlite-file-2").unwrap();
        journal.operation_id = generate_uuid_v4();
        journal.state = RestoreState::SwapPrepared;
        journal.original_schema_version = 999; // Forces rollback original verification to fail
        write_restore_journal(&journal_path, &journal).unwrap();

        let double_err = db
            .replace_file_with_rollback(&bad_staged2, &prev_path, &journal_path, &mut journal, 25, &live_meta)
            .await;
        assert!(double_err.is_err());
        assert!(
            db.recovery_required_reason().is_some(),
            "Double failure must poison DatabaseConnection into RECOVERY_REQUIRED"
        );
        // Subsequent call_blocking must fail closed and NEVER expose an empty in-memory DB
        let blocked = db.call_blocking(|_| Ok(())).await;
        assert!(blocked.is_err());

        drop(db);
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn test_strategy_b_staged_migration_and_online_first_invariants() {
        let root = temp_test_dir("nmm_gate6e_strategy_b");
        let live_path = root.join("live").join("niazi_local.db");
        let backup_dir = root.join("backups");
        let safety_dir = root.join("safety");

        let db = DatabaseConnection::open_file(&live_path).unwrap();
        let live_meta = with_transaction(&db, |tx| {
            initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, Some("PC-1"))
        })
        .await
        .unwrap();

        // Create a valid backup, then simulate an older schema_version=24 in the backup + manifest
        // while keeping local_installation_metadata intact (so Strategy B runs MigrationRunner on staged copy)
        let bak = create_local_backup(&db, &backup_dir, "1.4.5").await.unwrap();
        {
            let c = Connection::open(&bak.backup_path).unwrap();
            c.execute("DELETE FROM schema_migrations WHERE version = 25", []).unwrap();
            drop(c);
        }
        let (new_sha, new_size) = compute_file_sha256_and_size(&bak.backup_path).unwrap();
        let mut m: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&bak.manifest_path).unwrap()).unwrap();
        m["sqlite_schema_version"] = serde_json::json!(24);
        m["sha256"] = serde_json::json!(new_sha);
        m["file_size_bytes"] = serde_json::json!(new_size);
        fs::write(&bak.manifest_path, serde_json::to_string_pretty(&m).unwrap()).unwrap();

        let policy = RestoreValidationPolicy::current("1.4.5");
        let res = restore_local_backup(&db, &bak.backup_path, &safety_dir, &policy)
            .await
            .unwrap();
        assert!(res.success);
        assert_eq!(res.restored_schema_version, 25);

        // Online-first invariant: offline_pos_outbox remains empty (zero outbox events inserted)
        let outbox_count: i64 = db
            .call_blocking(|c| {
                let cnt: i64 = c.query_row("SELECT COUNT(*) FROM offline_pos_outbox", [], |r| r.get(0))?;
                Ok(cnt)
            })
            .await
            .unwrap();
        assert_eq!(outbox_count, 0);
        assert_eq!(
            db.call_blocking(|c| get_installation_metadata(c))
                .await
                .unwrap()
                .unwrap()
                .installation_id,
            live_meta.installation_id
        );

        drop(db);
        let _ = fs::remove_dir_all(&root);
    }
}
