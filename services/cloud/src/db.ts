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

export async function createDatabase(databaseUrl?: string): Promise<DbAdapter> {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const migrationSql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '001_init.sql'), 'utf8');

  if (databaseUrl && databaseUrl.trim().length > 0) {
    const pool = new pg.Pool({ connectionString: databaseUrl });
    await pool.query(migrationSql);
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
  mem.public.none(migrationSql);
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
