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
      ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    });
    try {
      for (const migration of migrations) {
        await pool.query(migration.sql);
      }
    } catch (err) {
      await pool.end().catch(() => {});
      throw err;
    }
    return {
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
  return adapter;
}
