import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { newDb } from 'pg-mem';

export interface DbAdapter {
  query<T = any>(sql: string, params?: any[]): Promise<{ rows: T[]; rowCount: number | null }>;
  withTransaction<T>(fn: (tx: DbAdapter) => Promise<T>): Promise<T>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export function shouldUsePostgresSsl(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const normalized = databaseUrl.trim().toLowerCase();
  if (!normalized || normalized.includes('sslmode=disable') || normalized.includes('ssl=false')) {
    return false;
  }
  return (
    normalized.includes('.render.com') ||
    normalized.includes('sslmode=require') ||
    normalized.includes('sslmode=no-verify') ||
    normalized.includes('sslmode=verify-') ||
    normalized.includes('ssl=true') ||
    env.RENDER === 'true'
  );
}

const TRACE_COLUMN_MIGRATIONS = [
  'ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS trace_id TEXT',
  'ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS resolved_provider TEXT',
  'ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS resolved_model TEXT',
  'ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS failover_count INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS ttft_ms INTEGER',
  'ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS routing_ms INTEGER',
  'ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS total_ms INTEGER',
  'ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS error_code TEXT',
  'CREATE INDEX IF NOT EXISTS idx_cloud_chat_audit_trace_id ON cloud_chat_audit(trace_id)',
] as const;

export async function ensureCloudChatAuditTraceColumns(db: DbAdapter): Promise<void> {
  for (const stmt of TRACE_COLUMN_MIGRATIONS) {
    await db.query(stmt);
  }
}

export function loadSortedMigrations(migrationsDir: string): Array<{ file: string; sql: string }> {
  const files = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));
  return files.map((file) => ({
    file,
    sql: fs.readFileSync(path.join(migrationsDir, file), 'utf8'),
  }));
}

export async function createDatabase(databaseUrl?: string): Promise<DbAdapter> {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const migrations = loadSortedMigrations(path.join(__dirname, '..', 'migrations'));

  if (databaseUrl && databaseUrl.trim().length > 0) {
    const useSsl = shouldUsePostgresSsl(databaseUrl);
    const pool = new pg.Pool({
      connectionString: databaseUrl,
      max: Number(process.env.PG_POOL_MAX || 12),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    });
    pool.on('error', (err) => {
      console.error('[db] PostgreSQL idle pool error (recovered):', err?.message || err);
    });
    const migClient = await pool.connect().catch(async (err) => {
      await pool.end().catch(() => {});
      throw err;
    });
    try {
      await migClient.query('SELECT pg_advisory_lock(84291042)');
      await migClient.query(
        'CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
      );
      const existing = await migClient.query<{ id: string }>('SELECT id FROM schema_migrations');
      const applied = new Set(existing.rows.map((r) => r.id));
      for (const migration of migrations) {
        const migId = migration.file;
        if (applied.has(migId)) continue;
        await migClient.query('BEGIN');
        try {
          await migClient.query(migration.sql);
          await migClient.query('INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT DO NOTHING', [migId]);
          await migClient.query('COMMIT');
        } catch (err) {
          await migClient.query('ROLLBACK').catch(() => {});
          throw err;
        }
      }
    } catch (err) {
      await pool.end().catch(() => {});
      throw err;
    } finally {
      await migClient.query('SELECT pg_advisory_unlock(84291042)').catch(() => {});
      migClient.release();
    }
    const adapter: DbAdapter = {
      query: (sql, params = []) => pool.query(sql, params) as any,
      withTransaction: async (fn) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const txAdapter: DbAdapter = {
            query: (sql, params = []) => client.query(sql, params) as any,
            withTransaction: async (nested) => nested(txAdapter),
            ping: async () => true,
            close: async () => {},
          };
          const out = await fn(txAdapter);
          await client.query('COMMIT');
          return out;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      },
      ping: async () => {
        await pool.query('SELECT 1');
        return true;
      },
      close: () => pool.end(),
    };
    await ensureCloudChatAuditTraceColumns(adapter);
    return adapter;
  }

  // In-memory PostgreSQL fallback for local tests without external PG server.
  const mem = newDb({ autoCreateForeignKeyIndices: true });
  // pg-mem strips unsupported NOW() defaults slightly only if custom, standard PG DDL works cleanly:
  for (const migration of migrations) {
    mem.public.none(migration.sql);
  }
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  let lockChain = Promise.resolve();

  const adapter: DbAdapter = {
    query: (sql, params = []) => pool.query(sql, params),
    withTransaction: async (fn) => {
      const run = async () => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const tx: DbAdapter = {
            query: (sql, params = []) => client.query(sql, params),
            withTransaction: async (n) => n(tx),
            ping: async () => true,
            close: async () => {},
          };
          const out = await fn(tx);
          await client.query('COMMIT');
          return out;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      };
      const prev = lockChain;
      let release!: () => void;
      lockChain = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        return await run();
      } finally {
        release();
      }
    },
    ping: async () => {
      await pool.query('SELECT 1');
      return true;
    },
    close: () => pool.end(),
  };
  await ensureCloudChatAuditTraceColumns(adapter);
  return adapter;
}
