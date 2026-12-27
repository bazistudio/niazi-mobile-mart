/**
 * Auth Service — TypeScript implementation of online authentication logic.
 *
 * This is the NEW ONLINE AUTHENTICATION AUTHORITY for Phase 1 migration.
 * It replaces the Rust auth_service.rs for all HTTP-originated auth flows.
 *
 * Responsibilities:
 *   - Login credential verification (password or PIN)
 *   - Atomic lockout enforcement (5 failed attempts → 15 min lock)
 *   - Progressive delay on attempt 4 to slow brute-force
 *   - JWT issuance via jwt.service.ts
 *   - User status enforcement (active/disabled/pending)
 *
 * What remains in Rust (intentionally NOT migrated):
 *   - auth_login_snapshot IPC command (offline Tauri auth — native capability)
 *   - Local credential hash verification in the desktop binary
 *
 * Lockout thresholds (mirrors Rust auth_service.rs exactly):
 *   - Login: 5 failed attempts → 15 min lockout (900_000 ms)
 *   - PIN:   5 failed attempts →  5 min lockout (300_000 ms)
 *
 * SECURITY NOTE: Login failure handling uses recordFailedLoginAtomic() which
 * atomically increments the attempt counter AND sets the lockout timestamp in
 * a single SQL UPDATE RETURNING, eliminating the race condition present in the
 * prior two-query approach (recordFailedLogin + lockLoginUntil).
 *
 * Mirrors: src-tauri/src/services/auth_service.rs
 */

import { AuthRepo, UserRow } from '../repositories/auth.repo';
import { verifyArgon2 } from './argon2.service';
import { issueToken } from './jwt.service';
import { BLOCKED_LEGACY_ADMIN_ROLES } from '../auth';
import { Pool } from 'pg';
import { recordLoginAttendanceForUser, DailyLoginAttendanceResult } from './hr.service';

// Organization ID constant for attendance recording
const NIAZI_ORGANIZATION_ID_FOR_ATTENDANCE = '00000000-0000-0000-0000-000000000001';

// ---------------------------------------------------------------------------
// Constants — must match Rust
// ---------------------------------------------------------------------------

export const MAX_LOGIN_ATTEMPTS = 5;
export const LOGIN_LOCKOUT_MS = 15 * 60 * 1_000;  // 15 minutes = 900_000 ms

export const MAX_PIN_ATTEMPTS = 5;
export const PIN_LOCKOUT_MS = 5 * 60 * 1_000;     // 5 minutes = 300_000 ms

/**
 * On the 4th failed attempt, add a 2-second server-side delay before responding.
 * This slows brute-force probing without triggering a full lockout yet, giving
 * legitimate users a warning window before the 5th attempt locks them out.
 */
const PROGRESSIVE_DELAY_ATTEMPT = 4;
const PROGRESSIVE_DELAY_MS = 2_000;

export const DUMMY_ARGON2_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$gGLUmjJpv3skSCJrTv6vA$LCy/AYMfidUhpW3cNDWFqkjdzmTGodQEGTrlkIXwpf0';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class AuthServiceError extends Error {
  constructor(
    message: string,
    public readonly code: 'INVALID_CREDENTIALS' | 'LOCKED_OUT' | 'DISABLED' | 'PENDING' | 'SERVER_ERROR' | 'INVALID_PIN' | 'USER_NOT_FOUND' | 'NO_PIN_CONFIGURED',
    public readonly statusCode: number,
    public readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'AuthServiceError';
  }
}

// ---------------------------------------------------------------------------
// Result Types
// ---------------------------------------------------------------------------

export interface LoginResult {
  token: string;
  user: SafeUser;
  daily_welcome?: DailyLoginAttendanceResult;
}

export interface SafeUser {
  id: string;
  name: string;
  username: string;
  role: string;
  status: string;
  is_active: boolean;
  must_change_password: boolean;
  access_profile: { allowed_pages: string[]; allowed_actions: string[] };
  branch_id: string | null;
  has_pin: boolean;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sanitizeUser(u: UserRow): SafeUser {
  return {
    id: u.id,
    name: u.name,
    username: u.username,
    role: u.role,
    status: u.status,
    is_active: u.is_active,
    must_change_password: u.must_change_password,
    access_profile: u.access_profile,
    branch_id: u.branch_id,
    has_pin: u.pin_hash !== null && u.pin_hash !== '',
    created_at: u.created_at,
    updated_at: u.updated_at,
  };
}

/**
 * Check if a lockout timestamp (epoch ms stored as string/bigint) has passed.
 * Returns remaining lockout milliseconds if still locked (>0), or 0 if unlocked.
 */
function remainingLockout(lockedUntilMs: string | null): number {
  if (!lockedUntilMs) return 0;
  const lockedUntil = parseInt(lockedUntilMs, 10);
  if (isNaN(lockedUntil)) return 0;
  const now = Date.now();
  const remaining = lockedUntil - now;
  return remaining > 0 ? remaining : 0;
}

/**
 * Async sleep — used for progressive delay on attempt 4.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Auth Service
// ---------------------------------------------------------------------------

export class AuthService {
  constructor(
    private readonly repo: AuthRepo,
    private readonly pool?: Pool
  ) {}

  /**
   * Authenticate a user with username + password.
   *
   * DEF-BROWSER-01: Terminal PIN is NOT accepted for initial session login.
   * Initial login requires strict verification of `login_key_hash` (password).
   * PIN verification is strictly reserved for the dedicated `/api/auth/unlock` endpoint.
   *
   * SECURITY: On the 4th failed attempt, a 2-second progressive delay is
   * applied before responding to slow brute-force attacks without yet locking
   * the account. On the 5th attempt, an atomic SQL UPDATE sets the lockout
   * timestamp in the same statement that increments the counter, eliminating
   * the previous race condition.
   *
   * @throws AuthServiceError on invalid credentials, lockout, or account issues
   */
  async login(username: string, password: string): Promise<LoginResult> {
    // 1. Find user
    const user = await this.repo.findByUsername(username);
    if (!user) {
      // Constant-time-safe: still perform a dummy hash check to prevent
      // timing-based username enumeration
      await verifyArgon2(password, DUMMY_ARGON2_HASH);
      throw new AuthServiceError(
        'Invalid username or password',
        'INVALID_CREDENTIALS',
        401
      );
    }

    // 2. Check account status & legacy role deprecation (BEFORE lockout to avoid
    //    leaking attempt state to deprecated-role accounts)
    if (BLOCKED_LEGACY_ADMIN_ROLES.has(String(user.role || '').toUpperCase())) {
      throw new AuthServiceError(
        'Account role is deprecated or blocked. Contact your administrator.',
        'DISABLED',
        403
      );
    }

    if (user.status === 'PENDING') {
      throw new AuthServiceError(
        'Account is pending approval. Contact your administrator.',
        'PENDING',
        403
      );
    }
    if (user.status === 'REJECTED') {
      throw new AuthServiceError(
        'Account has been rejected. Contact your administrator.',
        'DISABLED',
        403
      );
    }
    if (!user.is_active || user.status === 'DISABLED') {
      throw new AuthServiceError(
        'Account is disabled. Contact your administrator.',
        'DISABLED',
        403
      );
    }

    // 3. Check login lockout (from DB state at findByUsername time)
    const loginLockRemaining = remainingLockout(user.login_locked_until_ms);
    if (loginLockRemaining > 0) {
      throw new AuthServiceError(
        `Account is temporarily locked due to too many failed login attempts. Try again in ${Math.ceil(loginLockRemaining / 60_000)} minute(s).`,
        'LOCKED_OUT',
        429,
        loginLockRemaining
      );
    } else if (user.login_locked_until_ms !== null || user.failed_login_attempts >= MAX_LOGIN_ATTEMPTS) {
      // Prior lockout period has elapsed: reset login counters so a new attempt starts fresh at 0
      await this.repo.resetLoginLockout(user.id);
      user.failed_login_attempts = 0;
      user.login_locked_until_ms = null;
    }

    // 4. Try login_key_hash (password) first
    const passwordMatch = await verifyArgon2(password, user.login_key_hash);

    if (passwordMatch) {
      // 5a. Successful password login — reset lockouts
      await this.repo.resetLoginLockout(user.id);
      if (user.failed_pin_attempts > 0 || user.pin_locked_until_ms !== null) {
        await this.repo.resetPinLockout(user.id);
      }

      const token = issueToken({
        userId: user.id,
        username: user.username,
        role: user.role,
        accessProfile: user.access_profile,
        branchId: user.branch_id,
      });

      // Non-fatal attendance recording — login MUST NOT be blocked by attendance errors
      let dailyWelcome: DailyLoginAttendanceResult | undefined;
      if (this.pool) {
        try {
          const attResult = await recordLoginAttendanceForUser(this.pool, user.id);
          if (attResult?.is_first_login_today) {
            dailyWelcome = attResult;
          }
        } catch (err: unknown) {
          console.error('[auth.service] Attendance recording failed (non-fatal):', err);
        }
      }

      return dailyWelcome
        ? { token, user: sanitizeUser(user), daily_welcome: dailyWelcome }
        : { token, user: sanitizeUser(user) };
    }

    // 5b. Try pin_hash (4-digit PIN login for desktop & browser users, matching Rust auth_service.rs)
    if (user.pin_hash && user.pin_hash.trim() !== '') {
      const pinLockRemaining = remainingLockout(user.pin_locked_until_ms);
      if (pinLockRemaining > 0) {
        throw new AuthServiceError(
          `PIN is temporarily locked. Try again in ${Math.ceil(pinLockRemaining / 60_000)} minute(s).`,
          'LOCKED_OUT',
          429,
          pinLockRemaining
        );
      } else if (user.pin_locked_until_ms !== null || user.failed_pin_attempts >= MAX_PIN_ATTEMPTS) {
        await this.repo.resetPinLockout(user.id);
        user.failed_pin_attempts = 0;
        user.pin_locked_until_ms = null;
      }

      const pinMatch = await verifyArgon2(password.trim(), user.pin_hash);

      if (pinMatch) {
        // Successful PIN login — reset both PIN and login lockout counters
        await this.repo.resetPinLockout(user.id);
        if (user.failed_login_attempts > 0 || user.login_locked_until_ms !== null) {
          await this.repo.resetLoginLockout(user.id);
        }

        const token = issueToken({
          userId: user.id,
          username: user.username,
          role: user.role,
          accessProfile: user.access_profile,
          branchId: user.branch_id,
        });

        // Non-fatal attendance recording — login MUST NOT be blocked by attendance errors
        let dailyWelcome: DailyLoginAttendanceResult | undefined;
        if (this.pool) {
          try {
            const attResult = await recordLoginAttendanceForUser(this.pool, user.id);
            if (attResult?.is_first_login_today) {
              dailyWelcome = attResult;
            }
          } catch (err: unknown) {
            console.error('[auth.service] Attendance recording failed (non-fatal):', err);
          }
        }

        return dailyWelcome
          ? { token, user: sanitizeUser(user), daily_welcome: dailyWelcome }
          : { token, user: sanitizeUser(user) };
      }
    }

    // 6. Both password and PIN failed.
    //    Use ATOMIC recordFailedLoginAtomic — single UPDATE RETURNING that
    //    increments the counter AND conditionally sets the lockout timestamp.
    //    This eliminates the race condition of the prior two-query approach.
    const { attempts: newLoginAttempts, lockedUntilMs } =
      await this.repo.recordFailedLoginAtomic(user.id, MAX_LOGIN_ATTEMPTS, LOGIN_LOCKOUT_MS);

    // Progressive delay: on attempt 4 (penultimate before lockout), add a
    // server-side 2-second pause to slow brute-force probing.
    if (newLoginAttempts === PROGRESSIVE_DELAY_ATTEMPT) {
      await sleep(PROGRESSIVE_DELAY_MS);
    }

    // If the atomic update applied a lockout (attempt 5+), throw LOCKED_OUT.
    if (lockedUntilMs !== null) {
      const lockedUntil = parseInt(lockedUntilMs, 10);
      const retryAfterMs = isNaN(lockedUntil) ? LOGIN_LOCKOUT_MS : Math.max(0, lockedUntil - Date.now());
      throw new AuthServiceError(
        `Too many failed login attempts. Account locked for 15 minutes.`,
        'LOCKED_OUT',
        429,
        retryAfterMs
      );
    }

    const attemptsRemaining = Math.max(0, MAX_LOGIN_ATTEMPTS - newLoginAttempts);
    throw new AuthServiceError(
      `Invalid username or password. ${attemptsRemaining} attempt(s) remaining before lockout.`,
      'INVALID_CREDENTIALS',
      401
    );
  }

  /**
   * DEF-BROWSER-01: Dedicated Terminal PIN Unlock
   *
   * Unlocks an already-authenticated session using the user's configured PIN.
   * - Restricted strictly to the session's authenticated user ID.
   * - Does NOT issue a replacement JWT token.
   * - Failed attempts increment `failed_pin_attempts` and lock PIN only,
   *   without affecting password login counters.
   *
   * @throws AuthServiceError on invalid PIN, locked PIN, or missing PIN configuration
   */
  async unlock(userId: string, pin: string): Promise<{ success: true }> {
    const cleanPin = pin ? pin.trim() : '';
    if (!cleanPin) {
      throw new AuthServiceError('PIN cannot be empty', 'INVALID_PIN', 400);
    }

    const user = await this.repo.findById(userId);
    if (!user) {
      throw new AuthServiceError('Active session user not found', 'USER_NOT_FOUND', 401);
    }

    if (!user.is_active || user.status === 'DISABLED') {
      throw new AuthServiceError('Account is disabled. Contact your administrator.', 'DISABLED', 403);
    }

    // Check PIN lockout
    const pinLockRemaining = remainingLockout(user.pin_locked_until_ms);
    if (pinLockRemaining > 0) {
      throw new AuthServiceError(
        `Terminal unlock is temporarily locked due to repeated incorrect attempts. Try again in ${Math.ceil(pinLockRemaining / 60_000)} minute(s).`,
        'LOCKED_OUT',
        429,
        pinLockRemaining
      );
    } else if (user.pin_locked_until_ms !== null || user.failed_pin_attempts >= MAX_PIN_ATTEMPTS) {
      // Prior lockout period has elapsed: reset counters (desktop parity)
      await this.repo.resetPinLockout(user.id);
    }

    if (!user.pin_hash || user.pin_hash.trim() === '') {
      throw new AuthServiceError(
        'No PIN is configured for this account. Please sign out and log in with your password, or contact your administrator.',
        'NO_PIN_CONFIGURED',
        400
      );
    }

    const pinMatch = await verifyArgon2(cleanPin, user.pin_hash);

    if (pinMatch) {
      // Successful unlock: reset PIN lockout and return success (no token replacement)
      await this.repo.resetPinLockout(user.id);
      return { success: true };
    }

    // PIN verification failed: record failed attempt on PIN counters atomically
    const { attempts: newPinAttempts, lockedUntilMs } =
      await this.repo.recordFailedPinAtomic(user.id, MAX_PIN_ATTEMPTS, PIN_LOCKOUT_MS);

    if (lockedUntilMs !== null) {
      const lockedUntil = parseInt(lockedUntilMs, 10);
      const retryAfterMs = isNaN(lockedUntil) ? PIN_LOCKOUT_MS : Math.max(0, lockedUntil - Date.now());
      throw new AuthServiceError(
        'Terminal unlock locked for 5 minutes due to repeated failed attempts.',
        'LOCKED_OUT',
        429,
        retryAfterMs
      );
    }

    const remaining = Math.max(0, MAX_PIN_ATTEMPTS - newPinAttempts);
    throw new AuthServiceError(
      `Incorrect PIN. ${remaining} attempt(s) remaining.`,
      'INVALID_PIN',
      401
    );
  }

  /**
   * Look up the current authenticated user's full record (for /api/auth/me).
   * The identity is already verified via the auth middleware.
   */
  async getCurrentUser(userId: string): Promise<SafeUser | null> {
    const user = await this.repo.findById(userId);
    if (!user) return null;
    return sanitizeUser(user);
  }
}
