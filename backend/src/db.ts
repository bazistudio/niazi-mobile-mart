import { Pool } from 'pg';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(`FATAL: Environment variable ${name} is required but missing or empty.`);
  }
  return value.trim();
}

let _pool: Pool | null = null;

export function getPool(): Pool {
  if (!_pool) {
    const connectionString = requireEnv('DATABASE_URL');
    const ssl = connectionString.includes('sslmode=disable')
      ? false
      : { rejectUnauthorized: false };
    _pool = new Pool({ connectionString, ssl });

    _pool.on('error', (err) => {
      console.error('[db] Unexpected pool error:', err.message);
    });
  }
  return _pool;
}

/**
 * Gracefully terminates the PostgreSQL connection pool.
 * Idempotent: safe to call multiple times.
 */
export async function closePool(): Promise<void> {
  if (_pool) {
    const poolToClose = _pool;
    _pool = null;
    try {
      await poolToClose.end();
      console.log('[db] PostgreSQL connection pool closed cleanly.');
    } catch (err: any) {
      console.error('[db] Error closing PostgreSQL connection pool:', err?.message || err);
      throw err;
    }
  }
}

