//! Gate 6D: Local SQLite Backup Creation Engine.
//!
//! Creates consistent, standalone SQLite snapshots via `VACUUM INTO`, verifies snapshot
//! integrity with `PRAGMA integrity_check`, computes exact byte size and SHA-256,
//! and writes a companion JSON manifest (excluding all credentials/secrets).
//! Does NOT implement restore, offline activation, or UI controls.

use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::db::connection::DatabaseConnection;
use crate::db::errors::{DbError, DbResult};
use crate::db::offline_foundation::{get_installation_metadata, get_schema_version};
use crate::db::types::utc_now;

/// Companion manifest written alongside every verified local SQLite backup.
/// Contains ZERO credentials, JWTs, passwords, or device secrets.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalBackupManifest {
    pub manifest_version: u32,
    pub app_version: String,
    pub sqlite_schema_version: i32,
    pub backup_created_at_utc: String,
    pub installation_id: Option<String>,
    pub organization_id: Option<String>,
    pub branch_id: Option<String>,
    pub device_id: Option<String>,
    pub backup_filename: String,
    pub file_size_bytes: u64,
    pub sha256: String,
    pub integrity_check: String,
}

/// Result returned when a local backup is created and independently verified.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalBackupResult {
    pub backup_path: PathBuf,
    pub manifest_path: PathBuf,
    pub manifest: LocalBackupManifest,
}

/// Computes lowercase 64-character SHA-256 hex digest and exact byte size of a file.
pub fn compute_file_sha256_and_size(path: &Path) -> DbResult<(String, u64)> {
    let file = File::open(path)
        .map_err(|e| DbError::Internal(format!("Failed to open backup file for hashing: {e}")))?;
    let metadata = file
        .metadata()
        .map_err(|e| DbError::Internal(format!("Failed to stat backup file: {e}")))?;
    let mut reader = BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 16_384];
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| DbError::Internal(format!("Failed to read backup file: {e}")))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    Ok((hex, metadata.len()))
}

/// Opens a backup file read-only and executes `PRAGMA integrity_check`.
/// Rejects any backup that does not return exactly `"ok"`.
pub fn verify_sqlite_backup_integrity(backup_path: &Path) -> DbResult<String> {
    let conn = Connection::open_with_flags(backup_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| DbError::Internal(format!("Failed to open backup for integrity check: {e}")))?;
    let result: String = conn
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .map_err(|e| DbError::Internal(format!("Failed to execute PRAGMA integrity_check: {e}")))?;
    if result.trim().eq_ignore_ascii_case("ok") {
        Ok("ok".to_string())
    } else {
        Err(DbError::Internal(format!(
            "SQLite backup failed PRAGMA integrity_check: {result}"
        )))
    }
}

/// Creates a consistent, verified local SQLite backup in `destination_dir`.
///
/// Steps:
/// 1. Validates destination directory and creates it if absent.
/// 2. Acquires the active `DatabaseConnection` lock and executes `VACUUM INTO` to a `.tmp` file
///    (transactionally consistent even while WAL mode is active).
/// 3. Reads `sqlite_schema_version` and `local_installation_metadata` under the same lock.
/// 4. Independently opens the `.tmp` snapshot read-only and verifies `PRAGMA integrity_check = ok`.
/// 5. Computes exact byte size and SHA-256 over the `.tmp` snapshot.
/// 6. Atomically renames `.tmp` -> final `.db` and writes the `.manifest.json` sidecar.
/// 7. On any failure, removes temporary artifacts so no corrupt/incomplete backup remains.
pub async fn create_local_backup(
    db: &DatabaseConnection,
    destination_dir: &Path,
    app_version: &str,
) -> DbResult<LocalBackupResult> {
    if app_version.trim().is_empty() {
        return Err(DbError::ValidationError(
            "app_version cannot be empty".to_string(),
        ));
    }

    fs::create_dir_all(destination_dir).map_err(|e| {
        DbError::Internal(format!(
            "Failed to create backup destination directory '{}': {e}",
            destination_dir.display()
        ))
    })?;

    let created_at = utc_now();
    let compact_ts = created_at
        .chars()
        .filter(|c| c.is_ascii_digit())
        .take(14)
        .collect::<String>();
    let unique_suffix = crate::db::types::generate_uuid_v4()
        .chars()
        .take(8)
        .collect::<String>();
    let base_name = format!("nmm_local_backup_{compact_ts}_{unique_suffix}");
    let backup_filename = format!("{base_name}.db");
    let tmp_backup_path = destination_dir.join(format!("{base_name}.db.tmp"));
    let final_backup_path = destination_dir.join(&backup_filename);
    let tmp_manifest_path = destination_dir.join(format!("{base_name}.manifest.json.tmp"));
    let final_manifest_path = destination_dir.join(format!("{base_name}.manifest.json"));

    let cleanup = || {
        let _ = fs::remove_file(&tmp_backup_path);
        let _ = fs::remove_file(&tmp_manifest_path);
    };

    // Execute VACUUM INTO + metadata read while holding the connection lock
    let tmp_path_str = tmp_backup_path.to_string_lossy().to_string();
    let (schema_version, meta) = match db
        .call_blocking(move |conn| {
            let schema_ver = get_schema_version(conn)?;
            let install_meta = get_installation_metadata(conn)?;
            conn.execute("VACUUM INTO ?1", params![tmp_path_str])?;
            Ok((schema_ver, install_meta))
        })
        .await
    {
        Ok(res) => res,
        Err(e) => {
            cleanup();
            return Err(e);
        }
    };

    // Independently verify snapshot integrity & compute SHA-256 + byte size
    let integrity_check = match verify_sqlite_backup_integrity(&tmp_backup_path) {
        Ok(ok) => ok,
        Err(e) => {
            cleanup();
            return Err(e);
        }
    };

    let (sha256, file_size_bytes) = match compute_file_sha256_and_size(&tmp_backup_path) {
        Ok(res) => res,
        Err(e) => {
            cleanup();
            return Err(e);
        }
    };

    let manifest = LocalBackupManifest {
        manifest_version: 1,
        app_version: app_version.trim().to_string(),
        sqlite_schema_version: schema_version,
        backup_created_at_utc: created_at,
        installation_id: meta.as_ref().map(|m| m.installation_id.clone()),
        organization_id: meta.as_ref().map(|m| m.organization_id.clone()),
        branch_id: meta.as_ref().map(|m| m.branch_id.clone()),
        device_id: meta.as_ref().and_then(|m| m.device_id.clone()),
        backup_filename,
        file_size_bytes,
        sha256,
        integrity_check,
    };

    let manifest_json = match serde_json::to_string_pretty(&manifest) {
        Ok(s) => s,
        Err(e) => {
            cleanup();
            return Err(DbError::Internal(format!(
                "Failed to serialize backup manifest: {e}"
            )));
        }
    };

    if let Err(e) = fs::write(&tmp_manifest_path, manifest_json.as_bytes()) {
        cleanup();
        return Err(DbError::Internal(format!(
            "Failed to write temporary backup manifest: {e}"
        )));
    }

    if let Err(e) = fs::rename(&tmp_backup_path, &final_backup_path) {
        cleanup();
        return Err(DbError::Internal(format!(
            "Failed to finalize backup file: {e}"
        )));
    }

    if let Err(e) = fs::rename(&tmp_manifest_path, &final_manifest_path) {
        let _ = fs::remove_file(&final_backup_path);
        cleanup();
        return Err(DbError::Internal(format!(
            "Failed to finalize backup manifest: {e}"
        )));
    }

    Ok(LocalBackupResult {
        backup_path: final_backup_path,
        manifest_path: final_manifest_path,
        manifest,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::offline_foundation::initialize_installation_metadata;
    use crate::db::transaction::with_transaction;

    const ORG_ID: &str = "00000000-0000-0000-0000-000000000001";
    const BRANCH_MAIN: &str = "00000000-0000-0000-0000-000000000002";

    #[tokio::test]
    async fn test_create_local_backup_wal_consistent_manifest_and_sha256() {
        let temp_root = std::env::temp_dir().join(format!(
            "nmm_gate6d_test_{}",
            crate::db::types::generate_uuid_v4()
        ));
        let db_file = temp_root.join("live.db");
        let backup_dir = temp_root.join("backups");

        let db = DatabaseConnection::open_file(&db_file).unwrap();
        let meta = with_transaction(&db, |tx| {
            initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, Some("PC-01"))
        })
        .await
        .unwrap();

        let res = create_local_backup(&db, &backup_dir, "1.4.5").await.unwrap();

        assert!(res.backup_path.exists());
        assert!(res.manifest_path.exists());
        assert_eq!(res.manifest.app_version, "1.4.5");
        assert_eq!(res.manifest.sqlite_schema_version, 25);
        assert_eq!(
            res.manifest.installation_id.as_deref(),
            Some(meta.installation_id.as_str())
        );
        assert_eq!(res.manifest.organization_id.as_deref(), Some(ORG_ID));
        assert_eq!(res.manifest.branch_id.as_deref(), Some(BRANCH_MAIN));
        assert_eq!(res.manifest.integrity_check, "ok");
        assert_eq!(res.manifest.sha256.len(), 64);

        // Re-verify actual bytes on disk match manifest SHA-256 and size
        let (recomputed_sha, recomputed_size) =
            compute_file_sha256_and_size(&res.backup_path).unwrap();
        assert_eq!(recomputed_sha, res.manifest.sha256);
        assert_eq!(recomputed_size, res.manifest.file_size_bytes);

        // Verify no .tmp files left behind
        let leftover_tmp = fs::read_dir(&backup_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().ends_with(".tmp"));
        assert!(!leftover_tmp);

        // Clean up temp test directory
        drop(db);
        let _ = fs::remove_dir_all(&temp_root);
    }

    #[tokio::test]
    async fn test_verify_sqlite_backup_integrity_rejects_corrupt_file() {
        let temp_root = std::env::temp_dir().join(format!(
            "nmm_gate6d_corrupt_{}",
            crate::db::types::generate_uuid_v4()
        ));
        fs::create_dir_all(&temp_root).unwrap();
        let bad_file = temp_root.join("corrupt.db");
        fs::write(&bad_file, b"not a valid sqlite database").unwrap();

        let check = verify_sqlite_backup_integrity(&bad_file);
        assert!(check.is_err());

        let _ = fs::remove_dir_all(&temp_root);
    }
}
