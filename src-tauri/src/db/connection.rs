use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use rusqlite::Connection;
use tokio::sync::Mutex;
use tracing::info;

use crate::db::errors::{DbError, DbResult};

/// Thread-safe wrapper around a SQLite connection configured with enterprise-grade durability pragmas
#[derive(Clone)]
pub struct DatabaseConnection {
    conn: Arc<Mutex<Connection>>,
    db_path: Option<PathBuf>,
    unavailable_reason: Arc<std::sync::RwLock<Option<String>>>,
}

impl DatabaseConnection {
    /// Opens or creates a file-backed SQLite database at the specified path
    pub fn open_file(path: impl AsRef<Path>) -> DbResult<Self> {
        let path_ref = path.as_ref();
        if let Some(parent) = path_ref.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| DbError::ConnectionError(format!("Failed to create database directory: {e}")))?;
        }

        // Gate 6E: Deterministic startup recovery guard before opening the SQLite file
        crate::db::restore::recover_interrupted_restore_if_needed(path_ref)?;

        let mut attempts = 0;
        let mut conn = loop {
            match Connection::open(path_ref) {
                Ok(c) => break c,
                Err(e) => {
                    attempts += 1;
                    if attempts >= 10 {
                        return Err(e.into());
                    }
                    std::thread::sleep(Duration::from_millis(300));
                }
            }
        };

        Self::apply_pragmas(&conn)?;
        crate::db::migrations::MigrationRunner::run(&mut conn)?;

        info!("SQLite database initialized at: {}", path_ref.display());

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            db_path: Some(path_ref.to_path_buf()),
            unavailable_reason: Arc::new(std::sync::RwLock::new(None)),
        })
    }

    /// Opens an isolated in-memory SQLite database (for unit tests and diagnostics)
    pub fn open_in_memory() -> DbResult<Self> {
        let mut conn = Connection::open_in_memory()?;
        Self::apply_pragmas(&conn)?;
        crate::db::migrations::MigrationRunner::run(&mut conn)?;

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            db_path: None,
            unavailable_reason: Arc::new(std::sync::RwLock::new(None)),
        })
    }

    /// Applies permanent SQLite configuration pragmas:
    /// - foreign_keys = ON (enforces relational integrity)
    /// - journal_mode = WAL (Write-Ahead Logging for non-blocking concurrent reads)
    /// - synchronous = NORMAL (ACID compliance in WAL mode with fast write performance)
    /// - busy_timeout = 5000ms (avoids immediate locks under concurrency)
    /// - temp_store = MEMORY (fast temporary tables/sorts)
    fn apply_pragmas(conn: &Connection) -> DbResult<()> {
        conn.busy_timeout(Duration::from_millis(5000))?;

        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "temp_store", "MEMORY")?;

        Ok(())
    }

    /// Returns a reference to the inner Tokio mutex for thread-safe access
    pub fn inner(&self) -> Arc<Mutex<Connection>> {
        self.conn.clone()
    }

    /// Returns the recovery-required reason if this connection has been poisoned by a failed rollback.
    pub fn recovery_required_reason(&self) -> Option<String> {
        self.unavailable_reason
            .read()
            .ok()
            .and_then(|g| g.clone())
    }

    fn check_available(&self) -> DbResult<()> {
        if let Some(reason) = self.recovery_required_reason() {
            return Err(DbError::Internal(format!(
                "RECOVERY_REQUIRED: Database connection is blocked pending recovery: {reason}"
            )));
        }
        Ok(())
    }

    fn mark_recovery_required(&self, reason: String) {
        if let Ok(mut g) = self.unavailable_reason.write() {
            *g = Some(reason);
        }
    }

    /// Opens a sealed read-only in-memory placeholder connection (never writable, never business tables).
    fn open_sealed_placeholder() -> DbResult<Connection> {
        let c = Connection::open_in_memory()?;
        let _ = c.pragma_update(None, "query_only", "ON");
        Ok(c)
    }

    /// Executes synchronous SQLite work safely off Tokio worker threads using spawn_blocking.
    /// Preserves transaction atomicity, foreign key enforcement, WAL mode, and busy timeout.
    pub async fn call_blocking<F, R>(&self, f: F) -> DbResult<R>
    where
        F: FnOnce(&mut Connection) -> DbResult<R> + Send + 'static,
        R: Send + 'static,
    {
        self.check_available()?;
        let conn_arc = self.conn.clone();
        let unavail_arc = self.unavailable_reason.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = conn_arc.blocking_lock();
            if let Ok(g) = unavail_arc.read() {
                if let Some(ref reason) = *g {
                    return Err(DbError::Internal(format!(
                        "RECOVERY_REQUIRED: Database connection is blocked pending recovery: {reason}"
                    )));
                }
            }
            f(&mut *guard)
        })
        .await
        .map_err(|e| DbError::ConnectionError(format!("Database task join error: {e}")))?
    }

    /// Path to the physical database file (None if in-memory)
    pub fn path(&self) -> Option<&Path> {
        self.db_path.as_deref()
    }

    /// Gate 6E-4: Exclusively drains the SQLite connection, checkpoints WAL, releases the Windows
    /// file handle via `std::mem::replace`, strictly removes WAL/SHM sidecars, swaps in the validated
    /// staged candidate with crash-safe `.restore_journal.json` error propagation, reopens, verifies
    /// integrity/foreign-keys/schema/identity, and rolls back (or blocks in RECOVERY_REQUIRED) on failure.
    pub async fn replace_file_with_rollback(
        &self,
        staged_candidate_path: &Path,
        previous_db_path: &Path,
        journal_path: &Path,
        journal: &mut crate::db::restore::RestoreJournal,
        expected_schema_version: i32,
        expected_meta: &crate::db::offline_foundation::LocalInstallationMetadata,
    ) -> DbResult<()> {
        self.check_available()?;
        let live_path = self
            .db_path
            .clone()
            .ok_or_else(|| DbError::ValidationError("Cannot replace an in-memory database".to_string()))?;

        let mut guard = self.conn.lock().await;
        self.check_available()?;

        // 1. Checkpoint WAL cleanly before releasing handle
        let checkpoint_res: Result<(i64, i64, i64), _> = guard.query_row(
            "PRAGMA wal_checkpoint(TRUNCATE)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        );
        match checkpoint_res {
            Ok((busy, _, _)) if busy != 0 => {
                return Err(DbError::DatabaseLocked(
                    "SQLite WAL checkpoint reported busy; restore aborted before modifying active DB"
                        .to_string(),
                ));
            }
            Err(e) => {
                return Err(DbError::Internal(format!(
                    "SQLite WAL checkpoint failed; restore aborted: {e}"
                )));
            }
            Ok(_) => {}
        }

        // 2. Release Windows file handle on live_path by swapping with a sealed read-only placeholder
        let placeholder = Self::open_sealed_placeholder()?;
        let old_conn = std::mem::replace(&mut *guard, placeholder);
        drop(old_conn);

        // Helper to reopen original live_path before any destructive rename occurred
        let reopen_original_pre_swap = |guard: &mut Connection| -> Result<(), String> {
            let reopened = Connection::open(&live_path).map_err(|e| e.to_string())?;
            Self::apply_pragmas(&reopened).map_err(|e| e.to_string())?;
            *guard = reopened;
            Ok(())
        };

        // Strict WAL/SHM sidecar removal (F-6E-01) — never ignore removal errors
        if let Err(e) = crate::db::restore::remove_sqlite_sidecars_strict(&live_path) {
            if let Err(reopen_err) = reopen_original_pre_swap(&mut *guard) {
                self.mark_recovery_required(format!(
                    "Sidecar cleanup failed ({e}) and original DB reopen failed ({reopen_err})"
                ));
            }
            return Err(DbError::Internal(format!(
                "Strict WAL/SHM cleanup failed before swap; restore aborted: {e}"
            )));
        }

        // Record authoritative post-checkpoint fingerprint of original DB in journal before moving it
        let (orig_sha, orig_size) = match crate::db::backup::compute_file_sha256_and_size(&live_path) {
            Ok(res) => res,
            Err(e) => {
                if let Err(reopen_err) = reopen_original_pre_swap(&mut *guard) {
                    self.mark_recovery_required(format!(
                        "Original fingerprint failed ({e}) and reopen failed ({reopen_err})"
                    ));
                }
                return Err(e);
            }
        };
        journal.original_db_sha256 = orig_sha;
        journal.original_db_size_bytes = orig_size;
        journal.updated_at_utc = crate::db::types::utc_now();
        if let Err(e) = crate::db::restore::write_restore_journal(journal_path, journal) {
            if let Err(reopen_err) = reopen_original_pre_swap(&mut *guard) {
                self.mark_recovery_required(format!(
                    "Journal update failed ({e}) and original DB reopen failed ({reopen_err})"
                ));
            }
            return Err(DbError::Internal(format!(
                "Failed to persist original DB fingerprint in journal; restore aborted: {e}"
            )));
        }

        // 3. Preserve old DB
        if let Err(e) = std::fs::rename(&live_path, previous_db_path) {
            if let Err(reopen_err) = reopen_original_pre_swap(&mut *guard) {
                self.mark_recovery_required(format!(
                    "Failed to preserve active DB ({e}) and reopen failed ({reopen_err})"
                ));
            }
            return Err(DbError::Internal(format!(
                "Failed to preserve active DB before swap: {e}"
            )));
        }

        // Helper closure to roll back previous_db_path -> live_path with full verification (F-6E-03)
        let rollback = |guard: &mut Connection, journal: &mut crate::db::restore::RestoreJournal, reason: String| -> DbError {
            journal.state = crate::db::restore::RestoreState::RollbackRequired;
            journal.last_error = Some(reason.clone());
            journal.updated_at_utc = crate::db::types::utc_now();
            let _ = crate::db::restore::write_restore_journal(journal_path, journal);

            // Preserve rejected candidate at live_path (if present) under unique operation-owned name
            if live_path.exists() {
                if let Some(parent) = live_path.parent() {
                    let rejected_path = parent.join(format!(
                        ".restore_rejected_{}.db.bak",
                        journal.operation_id
                    ));
                    if !rejected_path.exists() {
                        if let Err(mv_err) = std::fs::rename(&live_path, &rejected_path) {
                            let msg = format!("{reason}; failed to move rejected candidate aside: {mv_err}");
                            journal.state = crate::db::restore::RestoreState::RecoveryRequired;
                            journal.last_error = Some(msg.clone());
                            journal.updated_at_utc = crate::db::types::utc_now();
                            let _ = crate::db::restore::write_restore_journal(journal_path, journal);
                            self.mark_recovery_required(msg.clone());
                            return DbError::Internal(format!("RECOVERY_REQUIRED: {msg}"));
                        }
                    } else if let Err(rm_err) = std::fs::remove_file(&live_path) {
                        let msg = format!("{reason}; failed to clear rejected live_path: {rm_err}");
                        journal.state = crate::db::restore::RestoreState::RecoveryRequired;
                        journal.last_error = Some(msg.clone());
                        journal.updated_at_utc = crate::db::types::utc_now();
                        let _ = crate::db::restore::write_restore_journal(journal_path, journal);
                        self.mark_recovery_required(msg.clone());
                        return DbError::Internal(format!("RECOVERY_REQUIRED: {msg}"));
                    }
                }
            }

            if let Err(sc_err) = crate::db::restore::remove_sqlite_sidecars_strict(&live_path) {
                let msg = format!("{reason}; rollback sidecar cleanup failed: {sc_err}");
                journal.state = crate::db::restore::RestoreState::RecoveryRequired;
                journal.last_error = Some(msg.clone());
                journal.updated_at_utc = crate::db::types::utc_now();
                let _ = crate::db::restore::write_restore_journal(journal_path, journal);
                self.mark_recovery_required(msg.clone());
                return DbError::Internal(format!("RECOVERY_REQUIRED: {msg}"));
            }

            // Verify previous_db_path is genuinely the original DB before restoring
            if let Err(orig_err) = crate::db::restore::verify_db_matches_original(previous_db_path, journal) {
                let msg = format!("{reason}; previous DB verification failed: {orig_err}");
                journal.state = crate::db::restore::RestoreState::RecoveryRequired;
                journal.last_error = Some(msg.clone());
                journal.updated_at_utc = crate::db::types::utc_now();
                let _ = crate::db::restore::write_restore_journal(journal_path, journal);
                self.mark_recovery_required(msg.clone());
                return DbError::Internal(format!("RECOVERY_REQUIRED: {msg}"));
            }

            let restored_res: DbResult<Connection> = (|| {
                std::fs::rename(previous_db_path, &live_path).map_err(|e| {
                    DbError::Internal(format!("Failed to rename previous DB back to live: {e}"))
                })?;
                let reopened = Connection::open(&live_path)?;
                Self::apply_pragmas(&reopened)?;
                let integrity: String = reopened.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
                if !integrity.trim().eq_ignore_ascii_case("ok") {
                    return Err(DbError::Internal(format!(
                        "Rollback integrity_check failed: {integrity}"
                    )));
                }
                crate::db::restore::verify_foreign_key_check(&reopened)?;
                let rb_schema = crate::db::offline_foundation::get_schema_version(&reopened)?;
                if rb_schema != journal.original_schema_version {
                    return Err(DbError::Internal(format!(
                        "Rollback schema mismatch: {rb_schema} != {}",
                        journal.original_schema_version
                    )));
                }
                let rb_meta = crate::db::offline_foundation::get_installation_metadata(&reopened)?
                    .ok_or_else(|| DbError::Internal("Rollback metadata missing".to_string()))?;
                crate::db::restore::validate_identity_compatibility(expected_meta, &rb_meta)?;
                Ok(reopened)
            })();

            match restored_res {
                Ok(restored_old) => {
                    *guard = restored_old;
                    let _ = std::fs::remove_file(staged_candidate_path);
                    let _ = std::fs::remove_file(journal_path);
                    DbError::Internal(format!("Restore failed and rolled back cleanly: {reason}"))
                }
                Err(rb_err) => {
                    let msg = format!("{reason}; rollback error: {rb_err}");
                    journal.state = crate::db::restore::RestoreState::RecoveryRequired;
                    journal.last_error = Some(msg.clone());
                    journal.updated_at_utc = crate::db::types::utc_now();
                    let _ = crate::db::restore::write_restore_journal(journal_path, journal);
                    self.mark_recovery_required(msg.clone());
                    DbError::Internal(format!("RECOVERY_REQUIRED: {msg}"))
                }
            }
        };

        journal.state = crate::db::restore::RestoreState::OldDatabasePreserved;
        journal.updated_at_utc = crate::db::types::utc_now();
        if let Err(e) = crate::db::restore::write_restore_journal(journal_path, journal) {
            return Err(rollback(&mut *guard, journal, format!("Journal write failed at OldDatabasePreserved: {e}")));
        }

        // 4. Install validated staged candidate
        if let Err(e) = std::fs::rename(staged_candidate_path, &live_path) {
            return Err(rollback(&mut *guard, journal, format!("Candidate rename failed: {e}")));
        }
        journal.state = crate::db::restore::RestoreState::CandidateInstalled;
        journal.updated_at_utc = crate::db::types::utc_now();
        if let Err(e) = crate::db::restore::write_restore_journal(journal_path, journal) {
            return Err(rollback(&mut *guard, journal, format!("Journal write failed at CandidateInstalled: {e}")));
        }

        // 5. Reopen candidate, reapply pragmas, verify integrity, foreign keys, schema & identity
        let new_conn = match Connection::open(&live_path) {
            Ok(c) => c,
            Err(e) => {
                return Err(rollback(&mut *guard, journal, format!("Candidate reopen failed: {e}")));
            }
        };
        if let Err(e) = Self::apply_pragmas(&new_conn) {
            drop(new_conn);
            return Err(rollback(&mut *guard, journal, format!("Pragma application failed: {e}")));
        }
        let integrity: Result<String, _> = new_conn.query_row("PRAGMA integrity_check", [], |r| r.get(0));
        if !matches!(integrity, Ok(ref s) if s.trim().eq_ignore_ascii_case("ok")) {
            drop(new_conn);
            return Err(rollback(&mut *guard, journal, "Post-reopen PRAGMA integrity_check failed".to_string()));
        }
        if let Err(e) = crate::db::restore::verify_foreign_key_check(&new_conn) {
            drop(new_conn);
            return Err(rollback(&mut *guard, journal, format!("Post-reopen PRAGMA foreign_key_check failed: {e}")));
        }
        let post_schema = match crate::db::offline_foundation::get_schema_version(&new_conn) {
            Ok(v) => v,
            Err(e) => {
                drop(new_conn);
                return Err(rollback(&mut *guard, journal, format!("Post-reopen schema read failed: {e}")));
            }
        };
        if post_schema != expected_schema_version {
            drop(new_conn);
            return Err(rollback(&mut *guard, journal, format!("Post-reopen schema mismatch: {post_schema} != {expected_schema_version}")));
        }
        let post_meta = match crate::db::offline_foundation::get_installation_metadata(&new_conn) {
            Ok(Some(m)) => m,
            _ => {
                drop(new_conn);
                return Err(rollback(&mut *guard, journal, "Post-reopen metadata missing".to_string()));
            }
        };
        if let Err(e) = crate::db::restore::validate_identity_compatibility(expected_meta, &post_meta) {
            drop(new_conn);
            return Err(rollback(&mut *guard, journal, format!("Post-reopen identity mismatch: {e}")));
        }

        journal.state = crate::db::restore::RestoreState::CandidateVerified;
        journal.updated_at_utc = crate::db::types::utc_now();
        if let Err(e) = crate::db::restore::write_restore_journal(journal_path, journal) {
            drop(new_conn);
            return Err(rollback(&mut *guard, journal, format!("Journal write failed at CandidateVerified: {e}")));
        }

        *guard = new_conn;
        Ok(())
    }

    /// Resolves the default persistent application database path with backward compatibility
    pub fn default_db_path() -> PathBuf {
        if let Ok(custom_path) = std::env::var("NIAZI_DB_PATH") {
            return PathBuf::from(custom_path);
        }

        if let Some(app_data) = dirs_sys_app_data() {
            let canonical_dir = app_data.join("com.bazi.niazimobilemart").join("data");
            let canonical_path = canonical_dir.join("niazi_local.db");

            if !canonical_path.exists() {
                // Check legacy paths to preserve existing user databases without data loss
                let legacy_path_1 = app_data.join("bazistudio.niazimobilemart").join("data").join("niazi_local.db");
                let legacy_path_2 = PathBuf::from("./niazi_local.db");

                let legacy_to_migrate = if legacy_path_1.exists() {
                    Some(legacy_path_1)
                } else if legacy_path_2.exists() {
                    Some(legacy_path_2)
                } else {
                    None
                };

                if let Some(legacy_path) = legacy_to_migrate {
                    if std::fs::create_dir_all(&canonical_dir).is_ok() {
                        if let Err(e) = std::fs::copy(&legacy_path, &canonical_path) {
                            info!("Failed to copy legacy database from {} to {}: {}", legacy_path.display(), canonical_path.display(), e);
                            return legacy_path;
                        } else {
                            info!("Successfully migrated legacy database from {} to {}", legacy_path.display(), canonical_path.display());
                        }
                    }
                }
            }

            canonical_path
        } else {
            PathBuf::from("./niazi_local.db")
        }
    }
}

/// Fallback cross-platform AppData directory resolver
fn dirs_sys_app_data() -> Option<PathBuf> {
    if let Ok(appdata) = std::env::var("APPDATA") {
        Some(PathBuf::from(appdata))
    } else if let Ok(home) = std::env::var("USERPROFILE") {
        Some(PathBuf::from(home).join("AppData").join("Roaming"))
    } else if let Ok(home) = std::env::var("HOME") {
        Some(PathBuf::from(home).join(".local").join("share"))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_pragmas_applied() {
        let db = DatabaseConnection::open_in_memory().unwrap();
        let conn = db.inner();
        let guard = conn.lock().await;

        let fk: i64 = guard.query_row("PRAGMA foreign_keys;", [], |r| r.get(0)).unwrap();
        assert_eq!(fk, 1, "Foreign keys must be enabled");

        let busy: i64 = guard.query_row("PRAGMA busy_timeout;", [], |r| r.get(0)).unwrap();
        assert_eq!(busy, 5000, "Busy timeout must be 5000ms");
    }
}
