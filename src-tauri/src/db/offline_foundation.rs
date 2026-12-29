//! Gate 6C-2: Dormant Local Offline POS Storage Foundation.
//!
//! Provides local installation ownership metadata, canonical SHA-256 payload fingerprinting,
//! and a transactional offline event outbox built on the existing SQLite `rusqlite` layer.
//! Does NOT activate offline POS, background synchronization, or UI workflows.

use std::collections::BTreeMap;

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::db::errors::{DbError, DbResult};
use crate::db::types::{generate_uuid_v4, utc_now, validate_uuid};

const MAX_CANONICAL_PAYLOAD_BYTES: usize = 65_536;
const MAX_PENDING_LIMIT: usize = 500;

/// Singleton local installation ownership metadata (row id = 1).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalInstallationMetadata {
    pub installation_id: String,
    pub organization_id: String,
    pub branch_id: String,
    pub device_id: Option<String>,
    pub device_label: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// Outbox synchronization status (legacy combined status preserved for backward compatibility).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum OutboxSyncStatus {
    Pending,
    Synced,
    Failed,
    Conflict,
}

impl OutboxSyncStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "PENDING",
            Self::Synced => "SYNCED",
            Self::Failed => "FAILED",
            Self::Conflict => "CONFLICT",
        }
    }

    pub fn parse(raw: &str) -> DbResult<Self> {
        match raw {
            "PENDING" => Ok(Self::Pending),
            "SYNCED" => Ok(Self::Synced),
            "FAILED" => Ok(Self::Failed),
            "CONFLICT" => Ok(Self::Conflict),
            other => Err(DbError::ValidationError(format!(
                "Invalid offline outbox sync_status: {other}"
            ))),
        }
    }
}

/// Independent local durability status.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum LocalDeliveryStatus {
    LocalSaved,
}

impl LocalDeliveryStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::LocalSaved => "LOCAL_SAVED",
        }
    }

    pub fn parse(raw: &str) -> DbResult<Self> {
        match raw {
            "LOCAL_SAVED" => Ok(Self::LocalSaved),
            other => Err(DbError::ValidationError(format!(
                "Invalid local_status: {other}"
            ))),
        }
    }
}

/// Independent branch-LAN delivery status.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum LanDeliveryStatus {
    NotSent,
    LanDelivered,
    LanFailed,
}

impl LanDeliveryStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotSent => "NOT_SENT",
            Self::LanDelivered => "LAN_DELIVERED",
            Self::LanFailed => "LAN_FAILED",
        }
    }

    pub fn parse(raw: &str) -> DbResult<Self> {
        match raw {
            "NOT_SENT" => Ok(Self::NotSent),
            "LAN_DELIVERED" => Ok(Self::LanDelivered),
            "LAN_FAILED" => Ok(Self::LanFailed),
            other => Err(DbError::ValidationError(format!(
                "Invalid lan_status: {other}"
            ))),
        }
    }
}

/// Independent central-cloud delivery status.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum CloudDeliveryStatus {
    NotSent,
    CloudSyncing,
    CloudConfirmed,
    SyncFailed,
    ConflictReview,
}

impl CloudDeliveryStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotSent => "NOT_SENT",
            Self::CloudSyncing => "CLOUD_SYNCING",
            Self::CloudConfirmed => "CLOUD_CONFIRMED",
            Self::SyncFailed => "SYNC_FAILED",
            Self::ConflictReview => "CONFLICT_REVIEW",
        }
    }

    pub fn parse(raw: &str) -> DbResult<Self> {
        match raw {
            "NOT_SENT" => Ok(Self::NotSent),
            "CLOUD_SYNCING" => Ok(Self::CloudSyncing),
            "CLOUD_CONFIRMED" => Ok(Self::CloudConfirmed),
            "SYNC_FAILED" => Ok(Self::SyncFailed),
            "CONFLICT_REVIEW" => Ok(Self::ConflictReview),
            other => Err(DbError::ValidationError(format!(
                "Invalid cloud_status: {other}"
            ))),
        }
    }
}

/// Strict typed, allowlisted offline foundation event payload.
/// Rejects unknown fields at deserialization and excludes all authentication/credential fields.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", deny_unknown_fields)]
pub enum OfflineEventPayload {
    /// Dormant foundation envelope for structured business references (no secrets).
    FoundationRecord {
        entity_type: String,
        entity_id: String,
        reference_code: String,
        amount_minor: i64,
        attributes: BTreeMap<String, String>,
    },
}

impl OfflineEventPayload {
    fn validate(&self) -> DbResult<()> {
        match self {
            Self::FoundationRecord {
                entity_type,
                entity_id,
                reference_code,
                ..
            } => {
                if entity_type.trim().is_empty() {
                    return Err(DbError::ValidationError(
                        "entity_type cannot be empty".to_string(),
                    ));
                }
                validate_uuid(entity_id)?;
                if reference_code.trim().is_empty() {
                    return Err(DbError::ValidationError(
                        "reference_code cannot be empty".to_string(),
                    ));
                }
                Ok(())
            }
        }
    }
}

/// Request to enqueue a typed offline event inside an existing SQLite transaction.
#[derive(Debug, Clone)]
pub struct EnqueueOfflineEventInput {
    pub event_id: Option<String>,
    pub transaction_id: Option<String>,
    pub schema_version: u32,
    pub idempotency_key: String,
    pub organization_id: String,
    pub branch_id: String,
    pub device_id: Option<String>,
    pub user_id: String,
    pub event_type: String,
    pub payload: OfflineEventPayload,
}

/// Persisted offline outbox row with independent LAN & Cloud delivery tracking.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OfflineOutboxEvent {
    pub local_seq: i64,
    pub event_id: String,
    pub transaction_id: String,
    pub schema_version: u32,
    pub idempotency_key: String,
    pub payload_fingerprint: String,
    pub organization_id: String,
    pub branch_id: String,
    pub device_id: Option<String>,
    pub user_id: String,
    pub event_type: String,
    pub payload_json: String,
    pub sync_status: OutboxSyncStatus,
    pub local_status: LocalDeliveryStatus,
    pub lan_status: LanDeliveryStatus,
    pub cloud_status: CloudDeliveryStatus,
    pub server_ack_json: Option<String>,
    pub retry_count: i64,
    pub last_error: Option<String>,
    pub local_created_at: String,
    pub synced_at: Option<String>,
}

/// Recursively canonicalizes a `serde_json::Value` so object keys are deterministically sorted
/// at every nesting level.
pub fn canonicalize_json_value(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut sorted = serde_json::Map::new();
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            for k in keys {
                if let Some(v) = map.get(k) {
                    sorted.insert(k.clone(), canonicalize_json_value(v));
                }
            }
            serde_json::Value::Object(sorted)
        }
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.iter().map(canonicalize_json_value).collect())
        }
        other => other.clone(),
    }
}

/// Produces deterministic canonical JSON and its 64-char lowercase SHA-256 hex digest.
pub fn canonical_json_and_sha256(value: &serde_json::Value) -> DbResult<(String, String)> {
    if !value.is_object() {
        return Err(DbError::ValidationError(
            "Offline event payload must serialize to a JSON object".to_string(),
        ));
    }
    let canonical_val = canonicalize_json_value(value);
    let canonical_str = serde_json::to_string(&canonical_val).map_err(|e| {
        DbError::Internal(format!("Failed to serialize canonical payload: {e}"))
    })?;
    if canonical_str.len() > MAX_CANONICAL_PAYLOAD_BYTES {
        return Err(DbError::ValidationError(format!(
            "Offline event payload exceeds maximum size of {MAX_CANONICAL_PAYLOAD_BYTES} bytes"
        )));
    }
    let mut hasher = Sha256::new();
    hasher.update(canonical_str.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    Ok((canonical_str, hex))
}

/// Reads the maximum applied SQLite schema migration version from `schema_migrations`.
/// Returns `Ok(0)` if no migrations have been recorded yet.
pub fn get_schema_version(conn: &Connection) -> DbResult<i32> {
    let version: Option<i32> = conn
        .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
            row.get(0)
        })
        .optional()?
        .flatten();
    Ok(version.unwrap_or(0))
}

/// Reads the singleton local installation metadata, if initialized.
pub fn get_installation_metadata(conn: &Connection) -> DbResult<Option<LocalInstallationMetadata>> {
    let row = conn
        .query_row(
            "SELECT installation_id, organization_id, branch_id, device_id, device_label, created_at, updated_at
               FROM local_installation_metadata
              WHERE id = 1",
            [],
            |r| {
                Ok(LocalInstallationMetadata {
                    installation_id: r.get(0)?,
                    organization_id: r.get(1)?,
                    branch_id: r.get(2)?,
                    device_id: r.get(3)?,
                    device_label: r.get(4)?,
                    created_at: r.get(5)?,
                    updated_at: r.get(6)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

/// Initializes singleton local installation ownership metadata inside a transaction.
///
/// - Verifies `branch_id` exists and belongs to `organization_id` (fail-closed).
/// - Idempotent when called again with the exact same `organization_id` and `branch_id`.
/// - Returns a conflict error if already initialized with a different organization or branch.
pub fn initialize_installation_metadata(
    tx: &Transaction<'_>,
    installation_id: Option<&str>,
    organization_id: &str,
    branch_id: &str,
    device_id: Option<&str>,
    device_label: Option<&str>,
) -> DbResult<LocalInstallationMetadata> {
    validate_uuid(organization_id)?;
    validate_uuid(branch_id)?;
    if let Some(dev_id) = device_id {
        validate_uuid(dev_id)?;
    }

    // Verify branch exists and belongs to organization_id
    let branch_org: Option<String> = tx
        .query_row(
            "SELECT organization_id FROM branches WHERE id = ?1",
            params![branch_id],
            |r| r.get(0),
        )
        .optional()?;
    match branch_org {
        Some(org) if org == organization_id => {}
        Some(_) => {
            return Err(DbError::ValidationError(format!(
                "Branch '{branch_id}' does not belong to organization '{organization_id}'"
            )));
        }
        None => {
            return Err(DbError::NotFound(format!(
                "Branch '{branch_id}' not found"
            )));
        }
    }

    if let Some(existing) = get_installation_metadata(tx)? {
        if existing.organization_id == organization_id && existing.branch_id == branch_id {
            return Ok(existing);
        }
        return Err(DbError::ConstraintViolation(format!(
            "Local installation is already bound to org '{}' / branch '{}'; cannot reassign to org '{}' / branch '{}'",
            existing.organization_id, existing.branch_id, organization_id, branch_id
        )));
    }

    let resolved_install_id = match installation_id {
        Some(id) => {
            validate_uuid(id)?;
            id.to_string()
        }
        None => generate_uuid_v4(),
    };
    let now = utc_now();

    tx.execute(
        "INSERT INTO local_installation_metadata
            (id, installation_id, organization_id, branch_id, device_id, device_label, created_at, updated_at)
         VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            resolved_install_id,
            organization_id,
            branch_id,
            device_id,
            device_label,
            now,
            now
        ],
    )?;

    Ok(LocalInstallationMetadata {
        installation_id: resolved_install_id,
        organization_id: organization_id.to_string(),
        branch_id: branch_id.to_string(),
        device_id: device_id.map(str::to_string),
        device_label: device_label.map(str::to_string),
        created_at: now.clone(),
        updated_at: now,
    })
}

const OUTBOX_SELECT_COLS: &str = "local_seq, event_id, idempotency_key, payload_fingerprint, organization_id, branch_id,
       device_id, user_id, event_type, payload_json, sync_status, retry_count, last_error,
       local_created_at, synced_at,
       COALESCE(transaction_id, event_id) AS transaction_id,
       COALESCE(schema_version, 1) AS schema_version,
       COALESCE(local_status, 'LOCAL_SAVED') AS local_status,
       COALESCE(lan_status, 'NOT_SENT') AS lan_status,
       COALESCE(cloud_status, 'NOT_SENT') AS cloud_status,
       server_ack_json";

/// Idempotently ensures the dual-path tracking columns exist on `offline_pos_outbox`.
pub fn ensure_dual_path_outbox_columns(conn: &Connection) -> DbResult<()> {
    let mut stmt = conn.prepare("PRAGMA table_info(offline_pos_outbox)")?;
    let existing: std::collections::HashSet<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<_, _>>()?;

    let alters = [
        ("transaction_id", "ALTER TABLE offline_pos_outbox ADD COLUMN transaction_id TEXT"),
        ("schema_version", "ALTER TABLE offline_pos_outbox ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1"),
        ("local_status", "ALTER TABLE offline_pos_outbox ADD COLUMN local_status TEXT NOT NULL DEFAULT 'LOCAL_SAVED'"),
        ("lan_status", "ALTER TABLE offline_pos_outbox ADD COLUMN lan_status TEXT NOT NULL DEFAULT 'NOT_SENT'"),
        ("cloud_status", "ALTER TABLE offline_pos_outbox ADD COLUMN cloud_status TEXT NOT NULL DEFAULT 'NOT_SENT'"),
        ("server_ack_json", "ALTER TABLE offline_pos_outbox ADD COLUMN server_ack_json TEXT"),
    ];
    for (col, sql) in alters {
        if !existing.contains(col) {
            conn.execute(sql, [])?;
        }
    }
    Ok(())
}

fn map_outbox_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<OfflineOutboxEvent> {
    let status_str: String = r.get(10)?;
    let sync_status = OutboxSyncStatus::parse(&status_str).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(
            10,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string())),
        )
    })?;
    let local_str: String = r.get(17)?;
    let local_status = LocalDeliveryStatus::parse(&local_str).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(
            17,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string())),
        )
    })?;
    let lan_str: String = r.get(18)?;
    let lan_status = LanDeliveryStatus::parse(&lan_str).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(
            18,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string())),
        )
    })?;
    let cloud_str: String = r.get(19)?;
    let cloud_status = CloudDeliveryStatus::parse(&cloud_str).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(
            19,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string())),
        )
    })?;
    let schema_ver_i64: i64 = r.get(16)?;
    Ok(OfflineOutboxEvent {
        local_seq: r.get(0)?,
        event_id: r.get(1)?,
        transaction_id: r.get(15)?,
        schema_version: schema_ver_i64.max(1) as u32,
        idempotency_key: r.get(2)?,
        payload_fingerprint: r.get(3)?,
        organization_id: r.get(4)?,
        branch_id: r.get(5)?,
        device_id: r.get(6)?,
        user_id: r.get(7)?,
        event_type: r.get(8)?,
        payload_json: r.get(9)?,
        sync_status,
        local_status,
        lan_status,
        cloud_status,
        server_ack_json: r.get(20)?,
        retry_count: r.get(11)?,
        last_error: r.get(12)?,
        local_created_at: r.get(13)?,
        synced_at: r.get(14)?,
    })
}

/// Enqueues a typed offline event inside an existing SQLite transaction.
///
/// Enforces:
/// - Initialized `local_installation_metadata` matching `organization_id` and `branch_id`.
/// - Active `user_id` bound to the exact `branch_id` (branchless users fail closed).
/// - Global `idempotency_key` deduplication (same key + same SHA-256 returns existing; different SHA-256 conflicts).
pub fn enqueue_offline_event(
    tx: &Transaction<'_>,
    input: &EnqueueOfflineEventInput,
) -> DbResult<OfflineOutboxEvent> {
    if input.schema_version == 0 {
        return Err(DbError::ValidationError(
            "schema_version must be >= 1".to_string(),
        ));
    }
    ensure_dual_path_outbox_columns(tx)?;
    let idem_key = input.idempotency_key.trim();
    if idem_key.is_empty() {
        return Err(DbError::ValidationError(
            "idempotency_key cannot be empty".to_string(),
        ));
    }
    let event_type = input.event_type.trim();
    if event_type.is_empty() {
        return Err(DbError::ValidationError(
            "event_type cannot be empty".to_string(),
        ));
    }
    validate_uuid(&input.organization_id)?;
    validate_uuid(&input.branch_id)?;
    validate_uuid(&input.user_id)?;
    if let Some(ref dev_id) = input.device_id {
        validate_uuid(dev_id)?;
    }
    input.payload.validate()?;

    // 1. Require initialized local installation metadata
    let meta = get_installation_metadata(tx)?.ok_or_else(|| {
        DbError::ValidationError(
            "Local installation metadata is not initialized; cannot enqueue offline event"
                .to_string(),
        )
    })?;
    if meta.organization_id != input.organization_id || meta.branch_id != input.branch_id {
        return Err(DbError::ValidationError(
            "Event organization_id/branch_id does not match local installation metadata"
                .to_string(),
        ));
    }

    // 2. Verify branch still belongs to organization
    let branch_org: Option<String> = tx
        .query_row(
            "SELECT organization_id FROM branches WHERE id = ?1",
            params![input.branch_id],
            |r| r.get(0),
        )
        .optional()?;
    if branch_org.as_deref() != Some(input.organization_id.as_str()) {
        return Err(DbError::ValidationError(
            "Event branch does not belong to event organization".to_string(),
        ));
    }

    // 3. Verify user exists, is active, and is bound to the exact branch (branchless fails closed)
    let user_row: Option<(Option<String>, i64)> = tx
        .query_row(
            "SELECT branch_id, is_active FROM users WHERE id = ?1",
            params![input.user_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    match user_row {
        Some((Some(u_branch), 1)) if u_branch == input.branch_id => {}
        Some((None, _)) => {
            return Err(DbError::ValidationError(
                "Branchless user cannot enqueue branch-scoped offline events".to_string(),
            ));
        }
        Some((_, active)) if active != 1 => {
            return Err(DbError::ValidationError(
                "Inactive user cannot enqueue offline events".to_string(),
            ));
        }
        Some(_) => {
            return Err(DbError::ValidationError(
                "User is not assigned to the event branch".to_string(),
            ));
        }
        None => {
            return Err(DbError::NotFound(format!(
                "User '{}' not found",
                input.user_id
            )));
        }
    }

    // 4. Canonical JSON + SHA-256 fingerprint
    let raw_val = serde_json::to_value(&input.payload).map_err(|e| {
        DbError::Internal(format!("Failed to convert payload to JSON value: {e}"))
    })?;
    let (canonical_json, fingerprint) = canonical_json_and_sha256(&raw_val)?;

    // 5. Idempotency check
    let existing_sql = format!("SELECT {OUTBOX_SELECT_COLS} FROM offline_pos_outbox WHERE idempotency_key = ?1");
    let existing: Option<OfflineOutboxEvent> = tx
        .query_row(&existing_sql, params![idem_key], map_outbox_row)
        .optional()?;

    if let Some(ex) = existing {
        if ex.payload_fingerprint == fingerprint {
            return Ok(ex);
        }
        return Err(DbError::ConstraintViolation(format!(
            "Idempotency key '{idem_key}' already exists with a different payload fingerprint"
        )));
    }

    let event_id = match input.event_id.as_deref() {
        Some(id) => {
            validate_uuid(id)?;
            id.to_string()
        }
        None => generate_uuid_v4(),
    };
    let transaction_id = match input.transaction_id.as_deref() {
        Some(tid) => {
            validate_uuid(tid)?;
            tid.to_string()
        }
        None => event_id.clone(),
    };
    let now = utc_now();

    tx.execute(
        "INSERT INTO offline_pos_outbox
            (event_id, idempotency_key, payload_fingerprint, organization_id, branch_id, device_id,
             user_id, event_type, payload_json, sync_status, retry_count, last_error, local_created_at, synced_at,
             transaction_id, schema_version, local_status, lan_status, cloud_status, server_ack_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'PENDING', 0, NULL, ?10, NULL, ?11, ?12, 'LOCAL_SAVED', 'NOT_SENT', 'NOT_SENT', NULL)",
        params![
            event_id,
            idem_key,
            fingerprint,
            input.organization_id,
            input.branch_id,
            input.device_id,
            input.user_id,
            event_type,
            canonical_json,
            now,
            transaction_id,
            input.schema_version as i64
        ],
    )?;

    let local_seq = tx.last_insert_rowid();

    Ok(OfflineOutboxEvent {
        local_seq,
        event_id,
        transaction_id,
        schema_version: input.schema_version,
        idempotency_key: idem_key.to_string(),
        payload_fingerprint: fingerprint,
        organization_id: input.organization_id.clone(),
        branch_id: input.branch_id.clone(),
        device_id: input.device_id.clone(),
        user_id: input.user_id.clone(),
        event_type: event_type.to_string(),
        payload_json: canonical_json,
        sync_status: OutboxSyncStatus::Pending,
        local_status: LocalDeliveryStatus::LocalSaved,
        lan_status: LanDeliveryStatus::NotSent,
        cloud_status: CloudDeliveryStatus::NotSent,
        server_ack_json: None,
        retry_count: 0,
        last_error: None,
        local_created_at: now,
        synced_at: None,
    })
}

/// Fetches a single outbox event by `event_id`.
pub fn get_offline_event_by_id(
    conn: &Connection,
    event_id: &str,
) -> DbResult<Option<OfflineOutboxEvent>> {
    validate_uuid(event_id)?;
    ensure_dual_path_outbox_columns(conn)?;
    let sql = format!("SELECT {OUTBOX_SELECT_COLS} FROM offline_pos_outbox WHERE event_id = ?1");
    let row = conn.query_row(&sql, params![event_id], map_outbox_row).optional()?;
    Ok(row)
}

/// Marks LAN delivery as `LAN_DELIVERED` without altering `cloud_status` or deleting the event.
/// Idempotent on repeated calls.
pub fn mark_lan_delivered(
    tx: &Transaction<'_>,
    event_id: &str,
) -> DbResult<OfflineOutboxEvent> {
    let current = get_offline_event_by_id(tx, event_id)?
        .ok_or_else(|| DbError::NotFound(format!("Offline outbox event '{event_id}' not found")))?;
    if current.lan_status == LanDeliveryStatus::LanDelivered {
        return Ok(current);
    }
    tx.execute(
        "UPDATE offline_pos_outbox SET lan_status = 'LAN_DELIVERED' WHERE event_id = ?1",
        params![event_id],
    )?;
    get_offline_event_by_id(tx, event_id)?
        .ok_or_else(|| DbError::NotFound(format!("Offline outbox event '{event_id}' not found")))
}

/// Marks LAN delivery as `LAN_FAILED` without altering `cloud_status` or deleting the event.
pub fn mark_lan_failed(
    tx: &Transaction<'_>,
    event_id: &str,
    error_message: &str,
) -> DbResult<OfflineOutboxEvent> {
    let _ = get_offline_event_by_id(tx, event_id)?
        .ok_or_else(|| DbError::NotFound(format!("Offline outbox event '{event_id}' not found")))?;
    tx.execute(
        "UPDATE offline_pos_outbox SET lan_status = 'LAN_FAILED', last_error = ?2 WHERE event_id = ?1",
        params![event_id, error_message.trim()],
    )?;
    get_offline_event_by_id(tx, event_id)?
        .ok_or_else(|| DbError::NotFound(format!("Offline outbox event '{event_id}' not found")))
}

/// Marks central cloud delivery as `CLOUD_CONFIRMED` with a validated JSON acknowledgment.
/// Preserves `lan_status` independently. Idempotent for identical ack; rejects conflicting ack.
pub fn mark_cloud_confirmed(
    tx: &Transaction<'_>,
    event_id: &str,
    server_ack_json: &str,
) -> DbResult<OfflineOutboxEvent> {
    let trimmed = server_ack_json.trim();
    if trimmed.is_empty() {
        return Err(DbError::ValidationError(
            "server_ack_json cannot be empty".to_string(),
        ));
    }
    let parsed: serde_json::Value = serde_json::from_str(trimmed).map_err(|e| {
        DbError::ValidationError(format!("Invalid server_ack_json: {e}"))
    })?;
    let (canonical_ack, _) = canonical_json_and_sha256(&parsed)?;

    let current = get_offline_event_by_id(tx, event_id)?
        .ok_or_else(|| DbError::NotFound(format!("Offline outbox event '{event_id}' not found")))?;

    if current.cloud_status == CloudDeliveryStatus::CloudConfirmed {
        if let Some(ref existing_ack) = current.server_ack_json {
            if existing_ack == &canonical_ack {
                return Ok(current);
            }
            return Err(DbError::ConstraintViolation(
                "Conflicting server_ack_json for already CLOUD_CONFIRMED event".to_string(),
            ));
        }
    }

    let now = utc_now();
    tx.execute(
        "UPDATE offline_pos_outbox
            SET cloud_status = 'CLOUD_CONFIRMED',
                sync_status = 'SYNCED',
                server_ack_json = ?2,
                synced_at = COALESCE(synced_at, ?3),
                last_error = NULL
          WHERE event_id = ?1",
        params![event_id, canonical_ack, now],
    )?;
    get_offline_event_by_id(tx, event_id)?
        .ok_or_else(|| DbError::NotFound(format!("Offline outbox event '{event_id}' not found")))
}

/// Marks cloud delivery as `SYNC_FAILED`, increments `retry_count`, preserves `lan_status` and `transaction_id`.
/// Never deletes the event.
pub fn mark_sync_failed(
    tx: &Transaction<'_>,
    event_id: &str,
    error_message: &str,
) -> DbResult<OfflineOutboxEvent> {
    let current = get_offline_event_by_id(tx, event_id)?
        .ok_or_else(|| DbError::NotFound(format!("Offline outbox event '{event_id}' not found")))?;
    if current.cloud_status == CloudDeliveryStatus::CloudConfirmed {
        return Err(DbError::ConstraintViolation(
            "Cannot mark already CLOUD_CONFIRMED event as SYNC_FAILED".to_string(),
        ));
    }
    tx.execute(
        "UPDATE offline_pos_outbox
            SET cloud_status = 'SYNC_FAILED',
                sync_status = 'FAILED',
                retry_count = retry_count + 1,
                last_error = ?2
          WHERE event_id = ?1",
        params![event_id, error_message.trim()],
    )?;
    get_offline_event_by_id(tx, event_id)?
        .ok_or_else(|| DbError::NotFound(format!("Offline outbox event '{event_id}' not found")))
}

/// Transitions cloud delivery to `CONFLICT_REVIEW`, preserving `lan_status` and never deleting the event.
pub fn mark_conflict_review(
    tx: &Transaction<'_>,
    event_id: &str,
    reason: &str,
) -> DbResult<OfflineOutboxEvent> {
    let current = get_offline_event_by_id(tx, event_id)?
        .ok_or_else(|| DbError::NotFound(format!("Offline outbox event '{event_id}' not found")))?;
    if current.cloud_status == CloudDeliveryStatus::CloudConfirmed {
        return Err(DbError::ConstraintViolation(
            "Cannot mark already CLOUD_CONFIRMED event as CONFLICT_REVIEW".to_string(),
        ));
    }
    tx.execute(
        "UPDATE offline_pos_outbox
            SET cloud_status = 'CONFLICT_REVIEW',
                sync_status = 'CONFLICT',
                last_error = ?2
          WHERE event_id = ?1",
        params![event_id, reason.trim()],
    )?;
    get_offline_event_by_id(tx, event_id)?
        .ok_or_else(|| DbError::NotFound(format!("Offline outbox event '{event_id}' not found")))
}

/// Lists only `PENDING` offline outbox events in deterministic `local_seq ASC` order.
pub fn list_pending_offline_events(
    conn: &Connection,
    limit: usize,
) -> DbResult<Vec<OfflineOutboxEvent>> {
    ensure_dual_path_outbox_columns(conn)?;
    let bounded = limit.clamp(1, MAX_PENDING_LIMIT) as i64;
    let sql = format!(
        "SELECT {OUTBOX_SELECT_COLS} FROM offline_pos_outbox WHERE sync_status = 'PENDING' ORDER BY local_seq ASC LIMIT ?1"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params![bounded], map_outbox_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Transitions an offline outbox event status according to the strict state machine:
/// - `PENDING -> SYNCED | FAILED | CONFLICT`
/// - `FAILED  -> PENDING | SYNCED | CONFLICT`
/// - `SYNCED` is terminal and immutable.
/// - `CONFLICT` has no outbound transitions in Gate 6C.
pub fn mark_offline_event_status(
    tx: &Transaction<'_>,
    event_id: &str,
    next_status: OutboxSyncStatus,
    error_message: Option<&str>,
) -> DbResult<OfflineOutboxEvent> {
    validate_uuid(event_id)?;

    let current: OfflineOutboxEvent = get_offline_event_by_id(tx, event_id)?
        .ok_or_else(|| DbError::NotFound(format!("Offline outbox event '{event_id}' not found")))?;

    let allowed = matches!(
        (current.sync_status, next_status),
        (OutboxSyncStatus::Pending, OutboxSyncStatus::Synced)
            | (OutboxSyncStatus::Pending, OutboxSyncStatus::Failed)
            | (OutboxSyncStatus::Pending, OutboxSyncStatus::Conflict)
            | (OutboxSyncStatus::Failed, OutboxSyncStatus::Pending)
            | (OutboxSyncStatus::Failed, OutboxSyncStatus::Synced)
            | (OutboxSyncStatus::Failed, OutboxSyncStatus::Conflict)
    );

    if !allowed {
        return Err(DbError::ValidationError(format!(
            "Invalid offline outbox status transition: {} -> {}",
            current.sync_status.as_str(),
            next_status.as_str()
        )));
    }

    let next_retry_count = match next_status {
        OutboxSyncStatus::Failed => current.retry_count + 1,
        _ => current.retry_count,
    };
    let next_synced_at = match next_status {
        OutboxSyncStatus::Synced => Some(utc_now()),
        _ => None,
    };
    let next_last_error = match next_status {
        OutboxSyncStatus::Synced => None,
        OutboxSyncStatus::Pending => current.last_error.clone(),
        OutboxSyncStatus::Failed | OutboxSyncStatus::Conflict => {
            error_message.map(str::to_string).or(current.last_error)
        }
    };

    tx.execute(
        "UPDATE offline_pos_outbox
            SET sync_status = ?1,
                retry_count = ?2,
                last_error = ?3,
                synced_at = ?4
          WHERE event_id = ?5",
        params![
            next_status.as_str(),
            next_retry_count,
            next_last_error,
            next_synced_at,
            event_id
        ],
    )?;

    Ok(OfflineOutboxEvent {
        sync_status: next_status,
        retry_count: next_retry_count,
        last_error: next_last_error,
        synced_at: next_synced_at,
        ..current
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connection::DatabaseConnection;
    use crate::db::transaction::with_transaction;

    const ORG_ID: &str = "00000000-0000-0000-0000-000000000001";
    const BRANCH_MAIN: &str = "00000000-0000-0000-0000-000000000002";
    const BRANCH_OTHER: &str = "00000000-0000-0000-0000-000000000003";
    const USER_ACTIVE: &str = "11111111-1111-1111-1111-111111111111";
    const USER_INACTIVE: &str = "22222222-2222-2222-2222-222222222222";
    const USER_BRANCHLESS: &str = "33333333-3333-3333-3333-333333333333";

    async fn setup_db() -> DatabaseConnection {
        let db = DatabaseConnection::open_in_memory().unwrap();
        with_transaction(&db, |tx| {
            tx.execute(
                "INSERT INTO branches (id, organization_id, name, code, is_active, created_at, updated_at)
                 VALUES (?1, ?2, 'Other Branch', 'OTH', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                params![BRANCH_OTHER, ORG_ID],
            )?;
            tx.execute(
                "INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
                 VALUES (?1, ?2, 'Active Staff', 'active_staff', 'hash', 'CASHIER', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                params![USER_ACTIVE, BRANCH_MAIN],
            )?;
            tx.execute(
                "INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
                 VALUES (?1, ?2, 'Inactive Staff', 'inactive_staff', 'hash', 'CASHIER', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                params![USER_INACTIVE, BRANCH_MAIN],
            )?;
            tx.execute(
                "INSERT INTO users (id, branch_id, name, username, login_key_hash, role, is_active, created_at, updated_at)
                 VALUES (?1, NULL, 'Branchless Admin', 'branchless_admin', 'hash', 'ADMIN', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                params![USER_BRANCHLESS],
            )?;
            Ok(())
        })
        .await
        .unwrap();
        db
    }

    fn sample_payload(ref_code: &str, amount: i64) -> OfflineEventPayload {
        let mut attrs = BTreeMap::new();
        attrs.insert("b_key".to_string(), "val_b".to_string());
        attrs.insert("a_key".to_string(), "val_a".to_string());
        OfflineEventPayload::FoundationRecord {
            entity_type: "SALE".to_string(),
            entity_id: "44444444-4444-4444-4444-444444444444".to_string(),
            reference_code: ref_code.to_string(),
            amount_minor: amount,
            attributes: attrs,
        }
    }

    #[tokio::test]
    async fn test_migration_25_and_schema_version() {
        let db = setup_db().await;
        let conn = db.inner();
        let guard = conn.lock().await;
        let ver = get_schema_version(&guard).unwrap();
        assert_eq!(ver, 25);
    }

    #[tokio::test]
    async fn test_installation_metadata_init_idempotent_and_conflict() {
        let db = setup_db().await;
        let meta1 = with_transaction(&db, |tx| {
            initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, Some("Counter-1"))
        })
        .await
        .unwrap();

        // Repeated same org+branch is idempotent and preserves installation_id
        let meta2 = with_transaction(&db, |tx| {
            initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, Some("Counter-1"))
        })
        .await
        .unwrap();
        assert_eq!(meta1.installation_id, meta2.installation_id);

        // Different branch must fail with Conflict
        let diff_branch = with_transaction(&db, |tx| {
            initialize_installation_metadata(tx, None, ORG_ID, BRANCH_OTHER, None, None)
        })
        .await;
        assert!(matches!(diff_branch, Err(DbError::ConstraintViolation(_))));
    }

    #[tokio::test]
    async fn test_canonical_sha256_nested_key_order_independent() {
        let v1 = serde_json::json!({
            "z": 1,
            "nested": { "b": "two", "a": "one" },
            "arr": [{ "y": 2, "x": 1 }]
        });
        let v2 = serde_json::json!({
            "arr": [{ "x": 1, "y": 2 }],
            "nested": { "a": "one", "b": "two" },
            "z": 1
        });
        let (c1, h1) = canonical_json_and_sha256(&v1).unwrap();
        let (c2, h2) = canonical_json_and_sha256(&v2).unwrap();
        assert_eq!(c1, c2);
        assert_eq!(h1, h2);
        assert_eq!(h1.len(), 64);
        assert!(h1.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    }

    #[tokio::test]
    async fn test_outbox_enqueue_idempotency_ownership_and_fifo() {
        let db = setup_db().await;

        // Missing metadata must fail closed
        let no_meta = with_transaction(&db, |tx| {
            enqueue_offline_event(
                tx,
                &EnqueueOfflineEventInput {
                    event_id: None,
                    transaction_id: None,
                    schema_version: 1,
                    idempotency_key: "key-no-meta".to_string(),
                    organization_id: ORG_ID.to_string(),
                    branch_id: BRANCH_MAIN.to_string(),
                    device_id: None,
                    user_id: USER_ACTIVE.to_string(),
                    event_type: "SALE_CREATED".to_string(),
                    payload: sample_payload("INV-1", 1000),
                },
            )
        })
        .await;
        assert!(no_meta.is_err());

        // Initialize metadata
        with_transaction(&db, |tx| {
            initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, None)
        })
        .await
        .unwrap();

        // Inactive user fails
        let inactive_res = with_transaction(&db, |tx| {
            enqueue_offline_event(
                tx,
                &EnqueueOfflineEventInput {
                    event_id: None,
                    transaction_id: None,
                    schema_version: 1,
                    idempotency_key: "key-inactive".to_string(),
                    organization_id: ORG_ID.to_string(),
                    branch_id: BRANCH_MAIN.to_string(),
                    device_id: None,
                    user_id: USER_INACTIVE.to_string(),
                    event_type: "SALE_CREATED".to_string(),
                    payload: sample_payload("INV-1", 1000),
                },
            )
        })
        .await;
        assert!(inactive_res.is_err());

        // Branchless user fails closed
        let branchless_res = with_transaction(&db, |tx| {
            enqueue_offline_event(
                tx,
                &EnqueueOfflineEventInput {
                    event_id: None,
                    transaction_id: None,
                    schema_version: 1,
                    idempotency_key: "key-branchless".to_string(),
                    organization_id: ORG_ID.to_string(),
                    branch_id: BRANCH_MAIN.to_string(),
                    device_id: None,
                    user_id: USER_BRANCHLESS.to_string(),
                    event_type: "SALE_CREATED".to_string(),
                    payload: sample_payload("INV-1", 1000),
                },
            )
        })
        .await;
        assert!(branchless_res.is_err());

        // Valid enqueue + idempotent replay + conflict on different payload
        let ev1 = with_transaction(&db, |tx| {
            enqueue_offline_event(
                tx,
                &EnqueueOfflineEventInput {
                    event_id: None,
                    transaction_id: None,
                    schema_version: 1,
                    idempotency_key: "idem-001".to_string(),
                    organization_id: ORG_ID.to_string(),
                    branch_id: BRANCH_MAIN.to_string(),
                    device_id: None,
                    user_id: USER_ACTIVE.to_string(),
                    event_type: "SALE_CREATED".to_string(),
                    payload: sample_payload("INV-1", 1000),
                },
            )
        })
        .await
        .unwrap();

        let ev1_replay = with_transaction(&db, |tx| {
            enqueue_offline_event(
                tx,
                &EnqueueOfflineEventInput {
                    event_id: None,
                    transaction_id: None,
                    schema_version: 1,
                    idempotency_key: "idem-001".to_string(),
                    organization_id: ORG_ID.to_string(),
                    branch_id: BRANCH_MAIN.to_string(),
                    device_id: None,
                    user_id: USER_ACTIVE.to_string(),
                    event_type: "SALE_CREATED".to_string(),
                    payload: sample_payload("INV-1", 1000),
                },
            )
        })
        .await
        .unwrap();
        assert_eq!(ev1.event_id, ev1_replay.event_id);

        let ev1_conflict = with_transaction(&db, |tx| {
            enqueue_offline_event(
                tx,
                &EnqueueOfflineEventInput {
                    event_id: None,
                    transaction_id: None,
                    schema_version: 1,
                    idempotency_key: "idem-001".to_string(),
                    organization_id: ORG_ID.to_string(),
                    branch_id: BRANCH_MAIN.to_string(),
                    device_id: None,
                    user_id: USER_ACTIVE.to_string(),
                    event_type: "SALE_CREATED".to_string(),
                    payload: sample_payload("INV-1", 9999),
                },
            )
        })
        .await;
        assert!(matches!(ev1_conflict, Err(DbError::ConstraintViolation(_))));

        // Second event verifies FIFO order
        let ev2 = with_transaction(&db, |tx| {
            enqueue_offline_event(
                tx,
                &EnqueueOfflineEventInput {
                    event_id: None,
                    transaction_id: None,
                    schema_version: 1,
                    idempotency_key: "idem-002".to_string(),
                    organization_id: ORG_ID.to_string(),
                    branch_id: BRANCH_MAIN.to_string(),
                    device_id: None,
                    user_id: USER_ACTIVE.to_string(),
                    event_type: "SALE_CREATED".to_string(),
                    payload: sample_payload("INV-2", 2000),
                },
            )
        })
        .await
        .unwrap();
        assert!(ev2.local_seq > ev1.local_seq);
    }

    #[tokio::test]
    async fn test_outbox_lifecycle_trigger_and_tx_rollback() {
        let db = setup_db().await;
        with_transaction(&db, |tx| {
            initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, None)
        })
        .await
        .unwrap();

        // Enqueue inside a failing transaction -> must roll back
        let rolled_back: DbResult<()> = with_transaction(&db, |tx| {
            enqueue_offline_event(
                tx,
                &EnqueueOfflineEventInput {
                    event_id: None,
                    transaction_id: None,
                    schema_version: 1,
                    idempotency_key: "idem-rollback".to_string(),
                    organization_id: ORG_ID.to_string(),
                    branch_id: BRANCH_MAIN.to_string(),
                    device_id: None,
                    user_id: USER_ACTIVE.to_string(),
                    event_type: "SALE_CREATED".to_string(),
                    payload: sample_payload("INV-RB", 500),
                },
            )?;
            Err(DbError::TransactionError("forced rollback".to_string()))
        })
        .await;
        assert!(rolled_back.is_err());

        let pending_after_rb = {
            let conn = db.inner();
            let guard = conn.lock().await;
            list_pending_offline_events(&guard, 10).unwrap()
        };
        assert!(pending_after_rb.is_empty());

        // Valid enqueue + lifecycle transitions
        let ev = with_transaction(&db, |tx| {
            enqueue_offline_event(
                tx,
                &EnqueueOfflineEventInput {
                    event_id: None,
                    transaction_id: None,
                    schema_version: 1,
                    idempotency_key: "idem-life-1".to_string(),
                    organization_id: ORG_ID.to_string(),
                    branch_id: BRANCH_MAIN.to_string(),
                    device_id: None,
                    user_id: USER_ACTIVE.to_string(),
                    event_type: "SALE_CREATED".to_string(),
                    payload: sample_payload("INV-L1", 1500),
                },
            )
        })
        .await
        .unwrap();

        // PENDING -> FAILED (retry_count = 1, synced_at = None)
        let failed = with_transaction(&db, |tx| {
            mark_offline_event_status(tx, &ev.event_id, OutboxSyncStatus::Failed, Some("timeout"))
        })
        .await
        .unwrap();
        assert_eq!(failed.retry_count, 1);
        assert!(failed.synced_at.is_none());

        // FAILED -> PENDING (preserves retry_count = 1)
        let retried = with_transaction(&db, |tx| {
            mark_offline_event_status(tx, &ev.event_id, OutboxSyncStatus::Pending, None)
        })
        .await
        .unwrap();
        assert_eq!(retried.retry_count, 1);

        // PENDING -> SYNCED (sets synced_at, terminal & immutable)
        let synced = with_transaction(&db, |tx| {
            mark_offline_event_status(tx, &ev.event_id, OutboxSyncStatus::Synced, None)
        })
        .await
        .unwrap();
        assert!(synced.synced_at.is_some());

        // Attempting to modify SYNCED via helper fails
        let mutate_synced = with_transaction(&db, |tx| {
            mark_offline_event_status(tx, &ev.event_id, OutboxSyncStatus::Failed, Some("nope"))
        })
        .await;
        assert!(mutate_synced.is_err());

        // Attempting direct SQL UPDATE on SYNCED fails via SQLite trigger
        let raw_update = with_transaction(&db, |tx| {
            tx.execute(
                "UPDATE offline_pos_outbox SET last_error = 'tamper' WHERE event_id = ?1",
                params![ev.event_id],
            )?;
            Ok(())
        })
        .await;
        assert!(raw_update.is_err());

        // CONFLICT excluded from pending retrieval & cannot transition out
        let ev2 = with_transaction(&db, |tx| {
            enqueue_offline_event(
                tx,
                &EnqueueOfflineEventInput {
                    event_id: None,
                    transaction_id: None,
                    schema_version: 1,
                    idempotency_key: "idem-life-2".to_string(),
                    organization_id: ORG_ID.to_string(),
                    branch_id: BRANCH_MAIN.to_string(),
                    device_id: None,
                    user_id: USER_ACTIVE.to_string(),
                    event_type: "SALE_CREATED".to_string(),
                    payload: sample_payload("INV-L2", 2500),
                },
            )
        })
        .await
        .unwrap();
        with_transaction(&db, |tx| {
            mark_offline_event_status(tx, &ev2.event_id, OutboxSyncStatus::Conflict, Some("dup"))
        })
        .await
        .unwrap();
        let pending_end = {
            let conn = db.inner();
            let guard = conn.lock().await;
            list_pending_offline_events(&guard, 10).unwrap()
        };
        assert!(pending_end.is_empty());
    }

    #[tokio::test]
    async fn test_stage2b1_dual_path_independent_lan_and_cloud_tracking() {
        let db = setup_db().await;
        with_transaction(&db, |tx| {
            initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, None)
        })
        .await
        .unwrap();
        let txn_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".to_string();
        let ev = with_transaction(&db, |tx| {
            enqueue_offline_event(
                tx,
                &EnqueueOfflineEventInput {
                    event_id: None,
                    transaction_id: Some(txn_id.clone()),
                    schema_version: 2,
                    idempotency_key: "idem-2b1-1".to_string(),
                    organization_id: ORG_ID.to_string(),
                    branch_id: BRANCH_MAIN.to_string(),
                    device_id: None,
                    user_id: USER_ACTIVE.to_string(),
                    event_type: "SALE_CREATED".to_string(),
                    payload: sample_payload("INV-2B1-1", 5000),
                },
            )
        })
        .await
        .unwrap();

        assert_eq!(ev.transaction_id, txn_id);
        assert_eq!(ev.schema_version, 2);
        assert_eq!(ev.local_status, LocalDeliveryStatus::LocalSaved);
        assert_eq!(ev.lan_status, LanDeliveryStatus::NotSent);
        assert_eq!(ev.cloud_status, CloudDeliveryStatus::NotSent);
        assert!(ev.server_ack_json.is_none());

        // LAN delivery does not alter cloud_status; repeated call is idempotent
        let after_lan = with_transaction(&db, |tx| mark_lan_delivered(tx, &ev.event_id))
            .await
            .unwrap();
        assert_eq!(after_lan.lan_status, LanDeliveryStatus::LanDelivered);
        assert_eq!(after_lan.cloud_status, CloudDeliveryStatus::NotSent);
        let after_lan_2 = with_transaction(&db, |tx| mark_lan_delivered(tx, &ev.event_id))
            .await
            .unwrap();
        assert_eq!(after_lan_2.lan_status, LanDeliveryStatus::LanDelivered);

        // Cloud failure updates cloud_status & retry_count, preserves lan_status and event
        let after_fail = with_transaction(&db, |tx| mark_sync_failed(tx, &ev.event_id, "timeout"))
            .await
            .unwrap();
        assert_eq!(after_fail.cloud_status, CloudDeliveryStatus::SyncFailed);
        assert_eq!(after_fail.lan_status, LanDeliveryStatus::LanDelivered);
        assert_eq!(after_fail.retry_count, 1);

        // Invalid ack rejected
        let bad_ack = with_transaction(&db, |tx| mark_cloud_confirmed(tx, &ev.event_id, "not-json"))
            .await;
        assert!(bad_ack.is_err());

        // Valid cloud confirmation preserves lan_status, stores canonical ack, idempotent on same ack
        let ack = r#"{"server_event_id":"srv-1","status":"CONFIRMED"}"#;
        let confirmed = with_transaction(&db, |tx| mark_cloud_confirmed(tx, &ev.event_id, ack))
            .await
            .unwrap();
        assert_eq!(confirmed.cloud_status, CloudDeliveryStatus::CloudConfirmed);
        assert_eq!(confirmed.lan_status, LanDeliveryStatus::LanDelivered);
        assert!(confirmed.server_ack_json.is_some());

        let confirmed_again = with_transaction(&db, |tx| mark_cloud_confirmed(tx, &ev.event_id, ack))
            .await
            .unwrap();
        assert_eq!(confirmed_again.server_ack_json, confirmed.server_ack_json);

        // Conflicting ack rejected
        let conflict_ack = with_transaction(&db, |tx| {
            mark_cloud_confirmed(tx, &ev.event_id, r#"{"server_event_id":"srv-2"}"#)
        })
        .await;
        assert!(conflict_ack.is_err());
    }

    #[tokio::test]
    async fn test_stage2b1_atomic_business_and_outbox_rollback_and_conflict() {
        let db = setup_db().await;
        with_transaction(&db, |tx| {
            initialize_installation_metadata(tx, None, ORG_ID, BRANCH_MAIN, None, None)
        })
        .await
        .unwrap();
        {
            let conn = db.inner();
            let guard = conn.lock().await;
            guard
                .execute(
                    "CREATE TABLE test_business_tx (id TEXT PRIMARY KEY, amount INTEGER NOT NULL)",
                    [],
                )
                .unwrap();
        }

        // Rollback both business row and outbox event when business step fails
        let res = with_transaction(&db, |tx| {
            tx.execute("INSERT INTO test_business_tx (id, amount) VALUES ('b1', 5000)", [])?;
            let _ = enqueue_offline_event(
                tx,
                &EnqueueOfflineEventInput {
                    event_id: None,
                    transaction_id: None,
                    schema_version: 1,
                    idempotency_key: "idem-rb-1".to_string(),
                    organization_id: ORG_ID.to_string(),
                    branch_id: BRANCH_MAIN.to_string(),
                    device_id: None,
                    user_id: USER_ACTIVE.to_string(),
                    event_type: "SALE_CREATED".to_string(),
                    payload: sample_payload("INV-RB", 5000),
                },
            )?;
            Err::<(), DbError>(DbError::Internal("Simulated crash".to_string()))
        })
        .await;
        assert!(res.is_err());

        let (biz_count, outbox_count): (i64, i64) = {
            let conn = db.inner();
            let guard = conn.lock().await;
            let b: i64 = guard.query_row("SELECT COUNT(*) FROM test_business_tx", [], |r| r.get(0)).unwrap();
            let o: i64 = guard.query_row("SELECT COUNT(*) FROM offline_pos_outbox", [], |r| r.get(0)).unwrap();
            (b, o)
        };
        assert_eq!(biz_count, 0);
        assert_eq!(outbox_count, 0);

        // Commit both, then mark CONFLICT_REVIEW and verify event is preserved
        let ev = with_transaction(&db, |tx| {
            tx.execute("INSERT INTO test_business_tx (id, amount) VALUES ('b2', 3000)", [])?;
            enqueue_offline_event(
                tx,
                &EnqueueOfflineEventInput {
                    event_id: None,
                    transaction_id: None,
                    schema_version: 1,
                    idempotency_key: "idem-ok-1".to_string(),
                    organization_id: ORG_ID.to_string(),
                    branch_id: BRANCH_MAIN.to_string(),
                    device_id: None,
                    user_id: USER_ACTIVE.to_string(),
                    event_type: "SALE_CREATED".to_string(),
                    payload: sample_payload("INV-OK", 3000),
                },
            )
        })
        .await
        .unwrap();

        let conflicted = with_transaction(&db, |tx| {
            mark_conflict_review(tx, &ev.event_id, "Stock mismatch")
        })
        .await
        .unwrap();
        assert_eq!(conflicted.cloud_status, CloudDeliveryStatus::ConflictReview);
        assert_eq!(conflicted.lan_status, LanDeliveryStatus::NotSent);
    }
}
