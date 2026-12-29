import type { DeliverySummary, PhotoState, SettledPhotoState, UploadedPhotoDto } from '@sapientum/contracts/sheets';
import type { PostgresDatabase, SqlClient } from '../../../infrastructure/postgres.js';
import type {
  OutboxClaim,
  OutboxEntry,
  PhotoDeliveries,
  PhotoOutbox,
  PhotoRepository,
  SavedPhoto,
} from '../application/ports.js';

const PHOTO_BY_SHEET = `SELECT p.id, CASE WHEN o.stalled_at IS NULL THEN p.state ELSE 'stalled' END AS state
  FROM intake_photos p LEFT JOIN intake_outbox o ON o.photo_id = p.id WHERE p.sheet_id = $1`;

async function databaseClock(sql: SqlClient): Promise<Date> {
  const { rows } = await sql.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return rows[0]!.now;
}

export class PostgresIntakeStore implements PhotoRepository, PhotoOutbox, PhotoDeliveries {
  constructor(
    private readonly database: PostgresDatabase,
    private readonly clock: (sql: SqlClient) => Promise<Date> = databaseClock,
  ) {}

  findBySheet(sheetId: string): Promise<UploadedPhotoDto | null> {
    return this.database.transaction(async (sql) => {
      const { rows } = await sql.query<{ id: string; state: PhotoState }>(PHOTO_BY_SHEET, [sheetId]);
      return rows[0] ? { photoId: rows[0].id, sheetId, state: rows[0].state } : null;
    });
  }

  save(photo: { id: string; sheetId: string; bytes: Uint8Array; at: Date; earliestAt: Date }): Promise<SavedPhoto> {
    return this.database.transaction(async (sql) => {
      const inserted = await sql.query(
        `INSERT INTO intake_photos (id, sheet_id, bytes, state, uploaded_at) VALUES ($1, $2, $3, 'pending', $4)
         ON CONFLICT (sheet_id) DO NOTHING`,
        [photo.id, photo.sheetId, Buffer.from(photo.bytes), photo.at],
      );
      if (inserted.rowCount === 1) {
        await sql.query(
          `INSERT INTO intake_outbox (photo_id, sheet_id, uploaded_at, next_attempt_at, earliest_uploaded_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [photo.id, photo.sheetId, photo.at, await this.clock(sql), photo.earliestAt],
        );
        return { photoId: photo.id, sheetId: photo.sheetId, state: 'pending', created: true };
      }
      const { rows } = await sql.query<{ id: string; state: PhotoState }>(PHOTO_BY_SHEET, [photo.sheetId]);
      return { photoId: rows[0]!.id, sheetId: photo.sheetId, state: rows[0]!.state, created: false };
    });
  }

  read(photoId: string): Promise<Uint8Array | null> {
    return this.database.transaction(async (sql) => {
      const { rows } = await sql.query<{ bytes: Buffer }>('SELECT bytes FROM intake_photos WHERE id = $1', [photoId]);
      return rows[0]?.bytes ?? null;
    });
  }

  claim(limit: number, leaseMs: number): Promise<readonly OutboxEntry[]> {
    return this.database.transaction(async (sql) => {
      const now = await this.clock(sql);
      const { rows } = await sql.query<{
        photo_id: string;
        sheet_id: string;
        uploaded_at: Date;
        earliest_uploaded_at: Date | null;
        claim_id: string;
        attempts: number;
      }>(
        `UPDATE intake_outbox o SET attempts = o.attempts + 1, claim_id = gen_random_uuid(), next_attempt_at = $2
         FROM (SELECT photo_id FROM intake_outbox WHERE stalled_at IS NULL AND next_attempt_at <= $1
               ORDER BY next_attempt_at, photo_id LIMIT $3 FOR UPDATE SKIP LOCKED) due
         WHERE o.photo_id = due.photo_id
         RETURNING o.photo_id, o.sheet_id, o.uploaded_at, o.earliest_uploaded_at, o.claim_id, o.attempts`,
        [now, new Date(now.getTime() + leaseMs), limit],
      );
      return rows.map((row) => ({
        photoId: row.photo_id,
        sheetId: row.sheet_id,
        uploadedAt: row.uploaded_at,
        earliestUploadedAt: row.earliest_uploaded_at,
        claimId: row.claim_id,
        attempts: row.attempts,
      }));
    });
  }

  settle(claim: OutboxClaim, outcome: SettledPhotoState): Promise<boolean> {
    return this.closeClaim(
      `WITH done AS (DELETE FROM intake_outbox WHERE photo_id = $1 AND claim_id = $2 RETURNING photo_id)
       UPDATE intake_photos p SET state = $4, settled_at = $3 FROM done WHERE p.id = done.photo_id`,
      claim,
      [outcome],
    );
  }

  postpone(claim: OutboxClaim, error: string, pauseMs: number): Promise<boolean> {
    return this.closeClaim(
      `UPDATE intake_outbox SET claim_id = NULL, last_error = left($4, 500), next_attempt_at = $3
       WHERE photo_id = $1 AND claim_id = $2`,
      claim,
      [error],
      pauseMs,
    );
  }

  stall(claim: OutboxClaim, error: string): Promise<boolean> {
    return this.closeClaim(
      `UPDATE intake_outbox SET claim_id = NULL, last_error = left($4, 500), stalled_at = $3
       WHERE photo_id = $1 AND claim_id = $2`,
      claim,
      [error],
    );
  }

  private closeClaim(statement: string, claim: OutboxClaim, values: unknown[], afterMs = 0): Promise<boolean> {
    return this.database.transaction(async (sql) => {
      const at = new Date((await this.clock(sql)).getTime() + afterMs);
      const { rowCount } = await sql.query(statement, [claim.photoId, claim.claimId, at, ...values]);
      return rowCount === 1;
    });
  }

  summary(limit: number): Promise<DeliverySummary> {
    return this.database.transaction(async (sql) => {
      const counts = await sql.query<{ waiting: number; stalled: number }>(
        `SELECT count(*) FILTER (WHERE stalled_at IS NULL)::int AS waiting, count(stalled_at)::int AS stalled
         FROM intake_outbox`,
      );
      const { rows } = await sql.query<{
        photo_id: string;
        sheet_id: string;
        uploaded_at: Date;
        stalled_at: Date;
        last_error: string;
      }>(
        `SELECT photo_id, sheet_id, uploaded_at, stalled_at, last_error FROM intake_outbox
         WHERE stalled_at IS NOT NULL ORDER BY stalled_at, photo_id LIMIT $1`,
        [limit],
      );
      return {
        ...counts.rows[0]!,
        items: rows.map((row) => ({
          photoId: row.photo_id,
          sheetId: row.sheet_id,
          uploadedAt: row.uploaded_at.toISOString(),
          stalledAt: row.stalled_at.toISOString(),
          error: row.last_error,
        })),
      };
    });
  }

  resume(): Promise<number> {
    return this.database.transaction(async (sql) => {
      const { rowCount } = await sql.query(
        'UPDATE intake_outbox SET stalled_at = NULL, attempts = 0, next_attempt_at = $1 WHERE stalled_at IS NOT NULL',
        [await this.clock(sql)],
      );
      return rowCount!;
    });
  }
}
