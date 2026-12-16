/**
 * Niazi Mobile Mart — Shared Fail-Closed Database Test Preload
 *
 * Loaded via Node `--require ./dist/__tests__/test-db-preload.js` before any
 * test module or database pool is imported. Enforces the shared test-db-guard
 * fail-closed boundary without creating any database connection or logging
 * credentials.
 */

import { assertSafeTestDatabase } from './test-db-guard';

assertSafeTestDatabase(process.env.DATABASE_URL);

if (process.env.TEST_DATABASE_URL !== undefined) {
  assertSafeTestDatabase(process.env.TEST_DATABASE_URL);
}
