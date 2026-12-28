import type { DeliverySummary, PhotoState, SettledPhotoState, UploadedPhotoDto } from '@sapientum/contracts/sheets';
import type { PostgresDatabase } from '../../../infrastructure/postgres.js';
import type {
  DeliveryPolicy,
  OutboxEntry,
  PhotoDeliveries,
  PhotoOutbox,
  PhotoRepository,
  SavedPhoto,
} from '../application/ports.js';

const PHOTO_BY_SHEET = `SELECT p.id, CASE WHEN o.stalled_at IS NULL THEN p.state ELSE 'stalled' END AS state
  FROM intake_photos p LEFT JOIN intake_outbox o ON o.photo_id = p.id WHERE p.sheet_id = $1`;

export class PostgresIntakeStore implements PhotoRepository, PhotoOutbox, PhotoDeliveries {
  constructor(private readonly database: PostgresDatabase) {}

  findBySheet(sheetId: string): Promise<UploadedPhotoDto | null> {
    return this.database.transaction(async (sql) => {
      const { rows } = await sql.query<{ id: string; state: PhotoState }>(PHOTO_BY_SHEET, [sheetId]);
      return rows[0] ? { photoId: rows[0].id, sheetId, state: rows[0].state } : null;
    });
  }

  save(photo: { id: string; sheetId: string; bytes: Uint8Array; at: Date }): Promise<SavedPhoto> {
    return this.database.transaction(async (sql) => {
      const inserted = await sql.query(
        `INSERT INTO intake_photos (id, sheet_id, bytes, state, uploaded_at) VALUES ($1, $2, $3, 'pending', $4)
         ON CONFLICT (sheet_id) DO NOTHING`,
        [photo.id, photo.sheetId, Buffer.from(photo.bytes), photo.at],
      );
      if (inserted.rowCount === 1) {
        await sql.query(
          'INSERT INTO intake_outbox (photo_id, sheet_id, uploaded_at, next_attempt_at) VALUES ($1, $2, $3, $3)',
          [photo.id, photo.sheetId, photo.at],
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

  claim(now: Date, policy: DeliveryPolicy): Promise<readonly OutboxEntry[]> {
    return this.database.transaction(async (sql) => {
      const { rows } = await sql.query<{ photo_id: string; sheet_id: string; uploaded_at: Date; attempts: number }>(
        `UPDATE intake_outbox o SET attempts = o.attempts + 1,
           next_attempt_at = $1::timestamptz
             + least($3::float8, $4::float8 * power(2, least(o.attempts, 20)))
               * (1 - $5::float8 * random()) * interval '1 millisecond'
         FROM (SELECT photo_id FROM intake_outbox WHERE stalled_at IS NULL AND next_attempt_at <= $1
               ORDER BY next_attempt_at, photo_id LIMIT $2 FOR UPDATE SKIP LOCKED) due
         WHERE o.photo_id = due.photo_id
         RETURNING o.photo_id, o.sheet_id, o.uploaded_at, o.attempts`,
        [now, policy.batch, policy.maxRetryMs, policy.firstRetryMs, policy.jitter],
      );
      return rows.map((row) => ({
        photoId: row.photo_id,
        sheetId: row.sheet_id,
        uploadedAt: row.uploaded_at,
        attempts: row.attempts,
      }));
    });
  }

  settle(photoId: string, outcome: SettledPhotoState, at: Date): Promise<void> {
    return this.database.transaction(async (sql) => {
      await sql.query("UPDATE intake_photos SET state = $2, settled_at = $3 WHERE id = $1 AND state = 'pending'", [
        photoId,
        outcome,
        at,
      ]);
      await sql.query('DELETE FROM intake_outbox WHERE photo_id = $1', [photoId]);
    });
  }

  async postpone(photoId: string, error: string): Promise<void> {
    await this.database.transaction((sql) =>
      sql.query('UPDATE intake_outbox SET last_error = left($2, 500) WHERE photo_id = $1', [photoId, error]),
    );
  }

  async stall(photoId: string, error: string, at: Date): Promise<void> {
    await this.database.transaction((sql) =>
      sql.query('UPDATE intake_outbox SET stalled_at = $3, last_error = left($2, 500) WHERE photo_id = $1', [
        photoId,
        error,
        at,
      ]),
    );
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

  async resume(at: Date): Promise<number> {
    const { rowCount } = await this.database.transaction((sql) =>
      sql.query(
        'UPDATE intake_outbox SET stalled_at = NULL, attempts = 0, next_attempt_at = $1 WHERE stalled_at IS NOT NULL',
        [at],
      ),
    );
    return rowCount!;
  }
}
