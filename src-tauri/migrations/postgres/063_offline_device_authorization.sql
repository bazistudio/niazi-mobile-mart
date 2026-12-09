-- Migration 063: Offline Device Authorization Foundation (Dormant by Default)
-- Safe, additive, idempotent. Transaction owned by backend/src/migrate.ts.
-- Do NOT add explicit BEGIN / COMMIT statements here.
--
-- Known architectural notes:
-- 1. Branchless users (users.branch_id IS NULL) fail closed because users has no organization_id column.
-- 2. SELECT ... FOR SHARE locks are transaction-scoped and do not permanently prevent later re-parenting
--    of branches.organization_id or users.branch_id.
-- 3. Append-only triggers protect against ordinary application roles; privileged PostgreSQL owners or
--    superusers can disable or drop ordinary triggers.
-- 4. Lease issuance remains disabled/fail-closed while max_lease_minutes IS NULL or org/branch policies are FALSE.

-- 1. Organization-wide offline policy (fail-closed defaults)
CREATE TABLE IF NOT EXISTS offline_org_policies (
    organization_id TEXT PRIMARY KEY CHECK (length(organization_id) = 36) REFERENCES organizations(id) ON DELETE RESTRICT,
    offline_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    max_lease_minutes INT CHECK (max_lease_minutes IS NULL OR max_lease_minutes > 0),
    updated_by TEXT CHECK (updated_by IS NULL OR length(updated_by) = 36) REFERENCES users(id) ON DELETE RESTRICT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 2. Branch-level offline policy (cannot override disabled organization policy)
CREATE TABLE IF NOT EXISTS offline_branch_policies (
    branch_id TEXT PRIMARY KEY CHECK (length(branch_id) = 36) REFERENCES branches(id) ON DELETE RESTRICT,
    organization_id TEXT NOT NULL CHECK (length(organization_id) = 36) REFERENCES organizations(id) ON DELETE RESTRICT,
    offline_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    updated_by TEXT CHECK (updated_by IS NULL OR length(updated_by) = 36) REFERENCES users(id) ON DELETE RESTRICT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_offline_branch_policies_org
    ON offline_branch_policies (organization_id);

-- 3. Authorized offline device registry (credential_hash only; never plaintext secrets)
CREATE TABLE IF NOT EXISTS offline_authorized_devices (
    id TEXT PRIMARY KEY CHECK (length(id) = 36),
    organization_id TEXT NOT NULL CHECK (length(organization_id) = 36) REFERENCES organizations(id) ON DELETE RESTRICT,
    branch_id TEXT NOT NULL CHECK (length(branch_id) = 36) REFERENCES branches(id) ON DELETE RESTRICT,
    assigned_user_id TEXT NOT NULL CHECK (length(assigned_user_id) = 36) REFERENCES users(id) ON DELETE RESTRICT,
    device_label TEXT NOT NULL,
    credential_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'DISABLED' CHECK (status IN ('DISABLED', 'ENABLED', 'REVOKED')),
    lease_version INT NOT NULL DEFAULT 1 CHECK (lease_version >= 1),
    lease_issued_at TEXT,
    lease_expires_at TEXT,
    last_heartbeat_at TEXT,
    last_sync_at TEXT,
    revoked_at TEXT,
    revoked_by TEXT CHECK (revoked_by IS NULL OR length(revoked_by) = 36) REFERENCES users(id) ON DELETE RESTRICT,
    revocation_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CONSTRAINT chk_offline_device_revocation_state CHECK (
        (status = 'REVOKED' AND revoked_at IS NOT NULL)
        OR (status <> 'REVOKED' AND revoked_at IS NULL AND revoked_by IS NULL AND revocation_reason IS NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_offline_devices_org_branch
    ON offline_authorized_devices (organization_id, branch_id);
CREATE INDEX IF NOT EXISTS idx_offline_devices_user
    ON offline_authorized_devices (assigned_user_id);
CREATE INDEX IF NOT EXISTS idx_offline_devices_status
    ON offline_authorized_devices (status);

-- 4. Append-only offline device audit log (ON DELETE RESTRICT preserves immutability)
CREATE TABLE IF NOT EXISTS offline_device_audit_log (
    id TEXT PRIMARY KEY CHECK (length(id) = 36),
    organization_id TEXT NOT NULL CHECK (length(organization_id) = 36) REFERENCES organizations(id) ON DELETE RESTRICT,
    device_id TEXT CHECK (device_id IS NULL OR length(device_id) = 36) REFERENCES offline_authorized_devices(id) ON DELETE RESTRICT,
    branch_id TEXT CHECK (branch_id IS NULL OR length(branch_id) = 36) REFERENCES branches(id) ON DELETE RESTRICT,
    actor_user_id TEXT CHECK (actor_user_id IS NULL OR length(actor_user_id) = 36) REFERENCES users(id) ON DELETE RESTRICT,
    event_type TEXT NOT NULL CHECK (event_type IN (
        'ORG_POLICY_UPDATED', 'BRANCH_POLICY_UPDATED',
        'REGISTERED', 'ENABLED', 'DISABLED', 'REVOKED', 'CREDENTIAL_ROTATED',
        'LEASE_ISSUED', 'LEASE_EXPIRED', 'HEARTBEAT', 'SYNC_SUCCESS', 'SYNC_FAILURE', 'AUTH_ANOMALY'
    )),
    correlation_id TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_offline_audit_org_created
    ON offline_device_audit_log (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_offline_audit_device_created
    ON offline_device_audit_log (device_id, created_at DESC);

-- Function 1: Verify non-null user belongs to p_org_id via a non-null home branch (fail-closed)
CREATE OR REPLACE FUNCTION fn_offline_assert_user_in_org(p_user_id TEXT, p_org_id TEXT)
RETURNS VOID AS $$
DECLARE
    v_user_org TEXT;
BEGIN
    IF p_user_id IS NULL THEN
        RETURN;
    END IF;

    SELECT b.organization_id INTO v_user_org
      FROM users u
      JOIN branches b ON b.id = u.branch_id
     WHERE u.id = p_user_id
       FOR SHARE;

    IF v_user_org IS NULL OR v_user_org IS DISTINCT FROM p_org_id THEN
        RAISE EXCEPTION 'User % does not belong to organization %', p_user_id, p_org_id;
    END IF;
END;
$$ LANGUAGE plpgsql;

-- Function 2: Append-only enforcement on offline_device_audit_log (UPDATE, DELETE, TRUNCATE)
-- Valid for both row-level BEFORE UPDATE OR DELETE and statement-level BEFORE TRUNCATE (uses TG_OP only).
CREATE OR REPLACE FUNCTION fn_offline_device_audit_log_append_only()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'offline_device_audit_log is append-only; % is not permitted', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_offline_device_audit_log_append_only ON offline_device_audit_log;
CREATE TRIGGER trg_offline_device_audit_log_append_only
    BEFORE UPDATE OR DELETE ON offline_device_audit_log
    FOR EACH ROW
    EXECUTE FUNCTION fn_offline_device_audit_log_append_only();

DROP TRIGGER IF EXISTS trg_offline_device_audit_log_no_truncate ON offline_device_audit_log;
CREATE TRIGGER trg_offline_device_audit_log_no_truncate
    BEFORE TRUNCATE ON offline_device_audit_log
    FOR EACH STATEMENT
    EXECUTE FUNCTION fn_offline_device_audit_log_append_only();

-- Function 3: Validate org policy user reference
CREATE OR REPLACE FUNCTION fn_offline_validate_org_policy()
RETURNS TRIGGER AS $$
BEGIN
    PERFORM fn_offline_assert_user_in_org(NEW.updated_by, NEW.organization_id);
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_offline_org_policies_user_check ON offline_org_policies;
CREATE TRIGGER trg_offline_org_policies_user_check
    BEFORE INSERT OR UPDATE ON offline_org_policies
    FOR EACH ROW
    EXECUTE FUNCTION fn_offline_validate_org_policy();

-- Function 4: Validate branch->org ownership, active user branch match, revoked transitions & user refs
CREATE OR REPLACE FUNCTION fn_offline_validate_branch_and_device()
RETURNS TRIGGER AS $$
DECLARE
    v_branch_org TEXT;
    v_user_branch TEXT;
    v_user_active INT;
BEGIN
    SELECT organization_id INTO v_branch_org
      FROM branches
     WHERE id = NEW.branch_id
       FOR SHARE;

    IF v_branch_org IS NULL OR v_branch_org IS DISTINCT FROM NEW.organization_id THEN
        RAISE EXCEPTION 'Branch % does not belong to organization %', NEW.branch_id, NEW.organization_id;
    END IF;

    IF TG_TABLE_NAME = 'offline_branch_policies' THEN
        PERFORM fn_offline_assert_user_in_org(NEW.updated_by, NEW.organization_id);
    ELSIF TG_TABLE_NAME = 'offline_authorized_devices' THEN
        SELECT branch_id, is_active
          INTO v_user_branch, v_user_active
          FROM users
         WHERE id = NEW.assigned_user_id
           FOR SHARE;

        IF v_user_active IS NULL OR v_user_active IS DISTINCT FROM 1 THEN
            RAISE EXCEPTION 'Assigned user % is not active', NEW.assigned_user_id;
        END IF;

        IF v_user_branch IS NULL OR v_user_branch IS DISTINCT FROM NEW.branch_id THEN
            RAISE EXCEPTION 'Assigned user % is not bound to branch %', NEW.assigned_user_id, NEW.branch_id;
        END IF;

        PERFORM fn_offline_assert_user_in_org(NEW.revoked_by, NEW.organization_id);

        IF TG_OP = 'UPDATE' AND OLD.status = 'REVOKED' AND NEW.status IS DISTINCT FROM 'REVOKED' THEN
            IF NEW.credential_hash IS NOT DISTINCT FROM OLD.credential_hash
               OR NEW.lease_version <= OLD.lease_version THEN
                RAISE EXCEPTION 'Leaving REVOKED status requires credential_hash rotation and lease_version increment';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_offline_branch_policies_org_check ON offline_branch_policies;
CREATE TRIGGER trg_offline_branch_policies_org_check
    BEFORE INSERT OR UPDATE ON offline_branch_policies
    FOR EACH ROW
    EXECUTE FUNCTION fn_offline_validate_branch_and_device();

DROP TRIGGER IF EXISTS trg_offline_authorized_devices_org_user_check ON offline_authorized_devices;
CREATE TRIGGER trg_offline_authorized_devices_org_user_check
    BEFORE INSERT OR UPDATE ON offline_authorized_devices
    FOR EACH ROW
    EXECUTE FUNCTION fn_offline_validate_branch_and_device();

-- Function 5: Validate audit log event-specific reference shapes and org/device/branch/actor consistency
CREATE OR REPLACE FUNCTION fn_offline_validate_audit_org()
RETURNS TRIGGER AS $$
DECLARE
    v_dev_org TEXT;
    v_dev_branch TEXT;
    v_branch_org TEXT;
BEGIN
    PERFORM fn_offline_assert_user_in_org(NEW.actor_user_id, NEW.organization_id);

    IF NEW.event_type = 'ORG_POLICY_UPDATED' THEN
        IF NEW.device_id IS NOT NULL OR NEW.branch_id IS NOT NULL THEN
            RAISE EXCEPTION 'ORG_POLICY_UPDATED requires device_id IS NULL and branch_id IS NULL';
        END IF;
        RETURN NEW;

    ELSIF NEW.event_type = 'BRANCH_POLICY_UPDATED' THEN
        IF NEW.device_id IS NOT NULL OR NEW.branch_id IS NULL THEN
            RAISE EXCEPTION 'BRANCH_POLICY_UPDATED requires device_id IS NULL and branch_id IS NOT NULL';
        END IF;

        SELECT organization_id INTO v_branch_org
          FROM branches
         WHERE id = NEW.branch_id
           FOR SHARE;

        IF v_branch_org IS NULL OR v_branch_org IS DISTINCT FROM NEW.organization_id THEN
            RAISE EXCEPTION 'Audit branch % does not belong to organization %', NEW.branch_id, NEW.organization_id;
        END IF;
        RETURN NEW;

    ELSIF NEW.event_type = 'AUTH_ANOMALY' THEN
        IF NEW.device_id IS NOT NULL THEN
            SELECT organization_id, branch_id
              INTO v_dev_org, v_dev_branch
              FROM offline_authorized_devices
             WHERE id = NEW.device_id
               FOR SHARE;

            IF v_dev_org IS NULL OR v_dev_org IS DISTINCT FROM NEW.organization_id THEN
                RAISE EXCEPTION 'Audit device % does not belong to organization %', NEW.device_id, NEW.organization_id;
            END IF;
            IF NEW.branch_id IS NULL OR NEW.branch_id IS DISTINCT FROM v_dev_branch THEN
                RAISE EXCEPTION 'Device AUTH_ANOMALY for device % must carry exact device branch %', NEW.device_id, v_dev_branch;
            END IF;
        ELSIF NEW.branch_id IS NOT NULL THEN
            SELECT organization_id INTO v_branch_org
              FROM branches
             WHERE id = NEW.branch_id
               FOR SHARE;

            IF v_branch_org IS NULL OR v_branch_org IS DISTINCT FROM NEW.organization_id THEN
                RAISE EXCEPTION 'Audit branch % does not belong to organization %', NEW.branch_id, NEW.organization_id;
            END IF;
        END IF;
        RETURN NEW;

    ELSE
        IF NEW.device_id IS NULL OR NEW.branch_id IS NULL THEN
            RAISE EXCEPTION 'Device event % requires both device_id and branch_id', NEW.event_type;
        END IF;

        SELECT organization_id, branch_id
          INTO v_dev_org, v_dev_branch
          FROM offline_authorized_devices
         WHERE id = NEW.device_id
           FOR SHARE;

        IF v_dev_org IS NULL OR v_dev_org IS DISTINCT FROM NEW.organization_id THEN
            RAISE EXCEPTION 'Audit device % does not belong to organization %', NEW.device_id, NEW.organization_id;
        END IF;

        IF NEW.branch_id IS DISTINCT FROM v_dev_branch THEN
            RAISE EXCEPTION 'Audit branch % does not match device branch %', NEW.branch_id, v_dev_branch;
        END IF;
        RETURN NEW;
    END IF;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_offline_device_audit_log_org_check ON offline_device_audit_log;
CREATE TRIGGER trg_offline_device_audit_log_org_check
    BEFORE INSERT ON offline_device_audit_log
    FOR EACH ROW
    EXECUTE FUNCTION fn_offline_validate_audit_org();
