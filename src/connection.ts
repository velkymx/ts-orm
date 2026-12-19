/**
 * Single shared connection pool. Created lazily on first use (never at import
 * time) so configuration problems surface at a predictable point, and closable
 * so scripts and tests can let the process exit cleanly.
 */

import type * as mysql from 'mysql2/promise';
import { createRequire } from 'node:module';
import { resolveConfig, type DbConfig } from './config.js';
import { logError } from './errors.js';

let pool: mysql.Pool | null = null;
let overrides: Partial<DbConfig> | null = null;
let mysqlLib: typeof mysql | null = null;

/** Load the optional MySQL peer only when a MySQL pool is requested. */
export function loadMysqlPeer(
  requirePeer: (id: string) => unknown = createRequire(import.meta.url),
): typeof mysql {
  try {
    return requirePeer('mysql2/promise') as typeof mysql;
  } catch {
    throw new Error("MySQL support needs the optional 'mysql2' package: npm install mysql2");
  }
}

function peer(): typeof mysql {
  if (!mysqlLib) mysqlLib = loadMysqlPeer();
  return mysqlLib;
}

/**
 * Supply explicit configuration, overriding the environment. Resets any
 * existing pool so the next `getPool` picks up the new settings. The old
 * pool drains in the background with failures logged, never unobserved;
 * reconfigure only when quiescent, since in-flight work keeps its pool.
 */
export function configure(config: Partial<DbConfig>): void {
  overrides = config;
  if (pool) {
    const old = pool;
    pool = null;
    old.end().catch((error: unknown) => logError('mysql pool shutdown failed', error));
  }
}

/** Return the shared pool, creating it from the resolved config on first call. */
export function getPool(): mysql.Pool {
  if (!pool) {
    const cfg = resolveConfig(overrides ?? {});
    pool = peer().createPool({
      host: cfg.host,
      user: cfg.user,
      password: cfg.password,
      database: cfg.database,
      ...(cfg.port === undefined ? {} : { port: cfg.port }),
      // BIGINT and DECIMAL arrive as exact-digit strings, matching pg.
      supportBigNumbers: true,
      bigNumberStrings: true,
      // Keep JSON columns consistent with the ORM's string-backed field type.
      jsonStrings: true,
    });
  }
  return pool;
}

/** Close the shared pool so the process can exit. Safe to call when idle. */
export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
