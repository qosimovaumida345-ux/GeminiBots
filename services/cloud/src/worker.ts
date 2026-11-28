import crypto from 'node:crypto';
import { createDatabase, type DbAdapter } from './db.js';

/**
 * Claims a single due schedule slot across potentially multiple concurrent workers
 * using PostgreSQL UNIQUE(schedule_id, slot_time_utc).
 */
export async function claimScheduleSlot(
  db: DbAdapter,
  scheduleId: string,
  userId: string,
  slotUtcIso: string,
  workerId: string,
  requiresApproval: boolean,
): Promise<{ claimed: boolean; attemptId?: string }> {
  const id = `att_${crypto.randomUUID()}`;
  const leaseUntil = new Date(Date.now() + 60_000).toISOString();
  const status = requiresApproval ? 'waiting_approval' : 'leased';
  const approvalExp = requiresApproval ? new Date(Date.now() + 4 * 3600_000).toISOString() : null;

  return db.withTransaction(async (tx) => {
    const existing = await tx.query<{ id: string }>(
      'SELECT id FROM job_attempts WHERE schedule_id = $1 AND slot_time_utc = $2',
      [scheduleId, slotUtcIso],
    );
    if (existing.rows.length > 0) {
      return { claimed: false };
    }
    try {
      const res = await tx.query<{ id: string }>(
        `INSERT INTO job_attempts(id, schedule_id, user_id, slot_time_utc, worker_id, lease_expires_at, attempts, status, approval_expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8)
         RETURNING id`,
        [id, scheduleId, userId, slotUtcIso, workerId, leaseUntil, status, approvalExp],
      );
      return { claimed: res.rows.length > 0, attemptId: res.rows[0]?.id };
    } catch {
      return { claimed: false };
    }
  });
}

export async function runWorkerTick(db: DbAdapter, workerId: string): Promise<number> {
  const due = await db.query<{
    id: string;
    user_id: string;
    next_slot_utc: string;
    requires_approval: boolean;
  }>(
    `SELECT id, user_id, next_slot_utc, requires_approval FROM schedules WHERE status = 'active' AND next_slot_utc <= NOW()`,
  );

  let claimedCount = 0;
  for (const s of due.rows) {
    const res = await claimScheduleSlot(
      db,
      s.id,
      s.user_id,
      new Date(s.next_slot_utc).toISOString(),
      workerId,
      s.requires_approval,
    );
    if (res.claimed) claimedCount++;
  }

  // Expire unapproved waiting_approval jobs (never carry stale session consent into next day)
  await db.query(
    `UPDATE job_attempts SET status = 'dead_letter' WHERE status = 'waiting_approval' AND approval_expires_at < NOW()`,
  );
  return claimedCount;
}

if (process.argv[1]?.endsWith('worker.ts') || process.argv[1]?.endsWith('worker.js')) {
  (async () => {
    const db = await createDatabase(process.env.DATABASE_URL);
    const wid = `wrk_${crypto.randomUUID().slice(0, 8)}`;
    console.log(`Gemini Bots Cloud Worker ${wid} started`);
    setInterval(() => {
      runWorkerTick(db, wid).catch((e) => console.error('worker tick error:', e));
    }, 10_000);
  })();
}
