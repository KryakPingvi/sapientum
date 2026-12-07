import type { PostgresDatabase, SqlClient } from '../../../infrastructure/postgres.js';
import type { SessionRecord } from '../domain/session.js';
import type { SessionRepository, SessionTransaction, SessionAccounts, RefreshRecord } from '../application/ports.js';

interface SessionRow {
  id: string;
  user_id: string;
  device_label: string;
  user_agent: string;
  ip: string;
  created_at: Date;
  last_seen_at: Date;
  expires_at: Date;
  idle_expires_at: Date;
  revoked_at: Date | null;
}

function restore(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    deviceLabel: row.device_label,
    userAgent: row.user_agent,
    ip: row.ip,
    createdAt: row.created_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    idleExpiresAt: row.idle_expires_at.toISOString(),
    revokedAt: row.revoked_at?.toISOString() ?? null,
  };
}

class PostgresSessionRepository implements SessionRepository {
  constructor(private readonly sql: SqlClient) {}

  async lockUser(userId: string): Promise<void> {
    await this.sql.query("SELECT pg_advisory_xact_lock(hashtext('auth'), hashtext($1))", [userId]);
  }

  async lockUserShared(userId: string): Promise<void> {
    await this.sql.query("SELECT pg_advisory_xact_lock_shared(hashtext('auth'), hashtext($1))", [userId]);
  }

  async insert(s: SessionRecord): Promise<void> {
    await this.sql.query(
      `INSERT INTO auth_sessions
      (id, user_id, device_label, user_agent, ip, created_at, last_seen_at, expires_at, idle_expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [s.id, s.userId, s.deviceLabel, s.userAgent, s.ip, s.createdAt, s.lastSeenAt, s.expiresAt, s.idleExpiresAt],
    );
  }

  async find(id: string, userId: string): Promise<SessionRecord | null> {
    const { rows } = await this.sql.query<SessionRow>(
      'SELECT * FROM auth_sessions WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [id, userId],
    );
    return rows[0] ? restore(rows[0]) : null;
  }

  async list(userId: string, limit = 100, after: string | null = null): Promise<readonly SessionRecord[]> {
    const { rows } = await this.sql.query<SessionRow>(
      'SELECT * FROM auth_sessions WHERE user_id = $1 AND ($3::text IS NULL OR id > $3) ORDER BY id LIMIT $2',
      [userId, limit, after],
    );
    return rows.map(restore);
  }

  async countActive(userId: string, now: string): Promise<number> {
    const { rows } = await this.sql.query<{ count: string }>(
      'SELECT count(*) FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>$2 AND idle_expires_at>$2',
      [userId, now],
    );
    return Number(rows[0]!.count);
  }

  async countRefresh(sessionId: string): Promise<number> {
    const { rows } = await this.sql.query<{ count: string }>(
      'SELECT count(*) FROM auth_refresh_tokens WHERE session_id=$1',
      [sessionId],
    );
    return Number(rows[0]!.count);
  }

  async purgeEnded(cutoff: string, limit: number): Promise<number> {
    const { rows } = await this.sql.query<{ id: string }>(
      `SELECT id FROM auth_sessions WHERE revoked_at < $1 OR LEAST(expires_at,idle_expires_at) < $1 ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED`,
      [cutoff, limit],
    );
    const ids = rows.map((row) => row.id);
    await this.sql.query('DELETE FROM auth_refresh_tokens WHERE session_id=ANY($1::text[])', [ids]);
    const result = await this.sql.query('DELETE FROM auth_sessions WHERE id=ANY($1::text[])', [ids]);
    return result.rowCount!;
  }

  async touch(s: SessionRecord): Promise<void> {
    await this.sql.query('UPDATE auth_sessions SET last_seen_at = $2, idle_expires_at = $3 WHERE id = $1', [
      s.id,
      s.lastSeenAt,
      s.idleExpiresAt,
    ]);
  }

  async revoke(id: string, at: string): Promise<void> {
    await this.sql.query('UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, $2) WHERE id = $1', [id, at]);
  }

  async revokeAll(userId: string, at: string): Promise<void> {
    await this.sql.query('UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, $2) WHERE user_id = $1', [
      userId,
      at,
    ]);
  }

  async insertRefresh(token: RefreshRecord): Promise<void> {
    await this.sql.query('INSERT INTO auth_refresh_tokens (digest, session_id, expires_at) VALUES ($1,$2,$3)', [
      token.digest,
      token.sessionId,
      token.expiresAt,
    ]);
  }

  async refreshOwner(digest: string): Promise<{ sessionId: string; userId: string } | null> {
    const { rows } = await this.sql.query<{ session_id: string; user_id: string }>(
      'SELECT t.session_id, s.user_id FROM auth_refresh_tokens t JOIN auth_sessions s ON s.id = t.session_id WHERE t.digest = $1',
      [digest],
    );
    return rows[0] ? { sessionId: rows[0].session_id, userId: rows[0].user_id } : null;
  }

  async refreshToken(digest: string): Promise<RefreshRecord | null> {
    const { rows } = await this.sql.query<{ session_id: string; expires_at: Date; used_at: Date | null }>(
      'SELECT session_id, expires_at, used_at FROM auth_refresh_tokens WHERE digest = $1',
      [digest],
    );
    const token = rows[0];
    if (!token) return null;
    return {
      digest,
      sessionId: token.session_id,
      expiresAt: token.expires_at.toISOString(),
      usedAt: token.used_at?.toISOString() ?? null,
    };
  }

  async consumeRefresh(digest: string, at: string): Promise<void> {
    await this.sql.query('UPDATE auth_refresh_tokens SET used_at = $2 WHERE digest = $1', [digest, at]);
  }
}

export class PostgresSessionStore implements SessionTransaction {
  constructor(
    private readonly database: PostgresDatabase,
    private readonly accounts: (sql: SqlClient) => SessionAccounts,
  ) {}

  run<T>(operation: (context: { sessions: SessionRepository; accounts: SessionAccounts }) => Promise<T>): Promise<T> {
    return this.database.transaction((sql) =>
      operation({ sessions: new PostgresSessionRepository(sql), accounts: this.accounts(sql) }),
    );
  }
}
