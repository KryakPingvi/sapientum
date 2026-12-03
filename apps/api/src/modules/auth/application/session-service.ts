import type { AccessGrant, SessionDto, SessionPrincipal, SessionPage } from '@sapientum/contracts/sessions';
import { SESSION_STATES } from '@sapientum/contracts/sessions';
import {
  active,
  DEFAULT_SESSION_POLICY,
  SessionError,
  sessionPolicy,
  sessionText,
  type SessionPolicy,
  type SessionRecord,
} from '../domain/session.js';
import type {
  AccountCredentials,
  AccessTokens,
  SessionRepository,
  SessionRuntime,
  SessionTransaction,
  SessionAccounts,
} from './ports.js';

export interface SessionGrant extends AccessGrant {
  /** Secret; HTTP host writes it to a Secure HttpOnly cookie, never JSON/logs. */
  refreshToken: string;
  refreshExpiresAt: string;
}

export interface SessionLimits {
  maxActive: number;
  maxRefresh: number;
  retentionSeconds: number;
}
export const DEFAULT_SESSION_LIMITS: Readonly<SessionLimits> = Object.freeze({
  maxActive: 10,
  maxRefresh: 2048,
  retentionSeconds: 7 * 86400,
});

type AccountLock = 'shared' | 'exclusive';

export class SessionService {
  private readonly policy: Readonly<SessionPolicy>;
  private readonly limits: Readonly<SessionLimits>;

  constructor(
    private readonly transactions: SessionTransaction,
    private readonly credentials: AccountCredentials,
    private readonly tokens: AccessTokens,
    private readonly runtime: SessionRuntime,
    policy: SessionPolicy = DEFAULT_SESSION_POLICY,
    limits: SessionLimits = DEFAULT_SESSION_LIMITS,
  ) {
    this.policy = sessionPolicy(policy);
    if (
      !Object.values(limits).every((value) => Number.isSafeInteger(value) && value > 0) ||
      limits.maxActive > 100 ||
      limits.maxRefresh > 10000 ||
      limits.retentionSeconds > 366 * 86400
    )
      throw new SessionError('INVALID_INPUT', 'Invalid session limits.');
    this.limits = Object.freeze({ ...limits });
  }

  async login(input: {
    login: unknown;
    password: unknown;
    deviceLabel: unknown;
    userAgent: unknown;
    ip: unknown;
  }): Promise<SessionGrant> {
    const login = sessionText(input.login, 200);
    // Password bytes are preserved, including whitespace; no normalization.
    if (typeof input.password !== 'string' || input.password.length === 0 || input.password.length > 1024) {
      throw new SessionError('INVALID_INPUT', 'Invalid credentials input.');
    }
    const deviceLabel = sessionText(input.deviceLabel, 120);
    const userAgent = sessionText(input.userAgent, 512);
    const ip = sessionText(input.ip, 128);
    const userId = await this.credentials.verify(login, input.password);
    if (!userId) throw this.denied();
    return this.transactions.run(async ({ sessions, accounts }) => {
      await sessions.lockUser(userId);
      if (!(await accounts.isEnabled(userId))) throw this.denied();
      const now = this.runtime.now();
      if ((await sessions.countActive(userId, now.toISOString())) >= this.limits.maxActive)
        throw new SessionError('SESSION_LIMIT', 'Close an existing session before signing in again.');
      const session: SessionRecord = {
        id: this.runtime.newId(),
        userId,
        deviceLabel,
        userAgent,
        ip,
        createdAt: now.toISOString(),
        lastSeenAt: now.toISOString(),
        expiresAt: this.after(now, this.policy.absoluteSeconds),
        idleExpiresAt: this.after(now, this.policy.idleSeconds),
        revokedAt: null,
      };
      await sessions.insert(session);
      return this.grant(sessions, session, now);
    });
  }

  async authenticate(accessToken: string): Promise<SessionPrincipal> {
    const now = this.runtime.now();
    const principal = await this.tokens.verify(accessToken, now);
    return this.transactions.run(async ({ sessions, accounts }) => {
      await this.authorizeAndTouchSession(sessions, accounts, principal, 'shared');
      return principal;
    });
  }

  async refresh(refreshToken: unknown): Promise<SessionGrant> {
    if (typeof refreshToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(refreshToken)) throw this.denied();
    const digest = this.runtime.digest(refreshToken);
    // Reuse revocation must COMMIT before the error is returned to the caller.
    const grant = await this.transactions.run(async ({ sessions, accounts }) => {
      const owner = await sessions.refreshOwner(digest);
      if (!owner) return null;
      const session = await this.lockAccountThenSession(sessions, owner.userId, owner.sessionId, 'shared');
      const token = session ? await sessions.refreshToken(digest) : null;
      if (!session || !token) return null;
      const now = this.runtime.now();
      if (token.usedAt !== null) {
        await sessions.revoke(session.id, now.toISOString());
        return null;
      }
      if (
        !active(session, now) ||
        Date.parse(token.expiresAt) <= now.getTime() ||
        !(await accounts.isEnabled(session.userId))
      )
        return null;
      if ((await sessions.countRefresh(session.id)) >= this.limits.maxRefresh) {
        await sessions.revoke(session.id, now.toISOString());
        return null;
      }
      await sessions.consumeRefresh(digest, now.toISOString());
      return this.grant(sessions, session, now);
    });
    if (!grant) throw this.denied();
    return grant;
  }

  async listPublic(accessToken: string, limit: string | null, after: string | null): Promise<SessionPage> {
    const size = limit === null ? 20 : Number(limit);
    if ((limit !== null && !/^[1-9]\d{0,2}$/.test(limit)) || size > 100)
      throw new SessionError('INVALID_INPUT', 'limit must be 1..100');
    if (after !== null) sessionText(after, 200);
    const rows = await this.list(accessToken, size + 1, after);
    const items = rows.slice(0, size);
    return { items, nextCursor: rows.length > size ? items[items.length - 1]!.id : null };
  }

  /** Internal maintenance only: never expose an unauthenticated cleanup route. */
  purgeEnded(limit = 100): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new SessionError('INVALID_INPUT', 'Invalid cleanup batch size.');
    const cutoff = new Date(this.runtime.now().getTime() - this.limits.retentionSeconds * 1000).toISOString();
    return this.transactions.run(({ sessions }) => sessions.purgeEnded(cutoff, limit));
  }

  async list(accessToken: string, limit = 100, after: string | null = null): Promise<readonly SessionDto[]> {
    const now = this.runtime.now();
    const principal = await this.tokens.verify(accessToken, now);
    return this.transactions.run(async ({ sessions, accounts }) => {
      const checkedAt = await this.authorizeAndTouchSession(sessions, accounts, principal, 'shared');
      return (await sessions.list(principal.userId, limit, after)).map((session) => ({
        id: session.id,
        deviceLabel: session.deviceLabel,
        userAgent: session.userAgent,
        ip: session.ip,
        createdAt: session.createdAt,
        lastSeenAt: session.lastSeenAt,
        expiresAt: session.expiresAt,
        idleExpiresAt: session.idleExpiresAt,
        revokedAt: session.revokedAt,
        state:
          session.revokedAt !== null
            ? SESSION_STATES[2]
            : active(session, checkedAt)
              ? SESSION_STATES[0]
              : SESSION_STATES[1],
        current: session.id === principal.sessionId,
      }));
    });
  }

  /** null means all own sessions, including the current one. Never accepts a caller-supplied user ID. */
  async revoke(accessToken: string, sessionId: string | null): Promise<boolean> {
    const principal = await this.tokens.verify(accessToken, this.runtime.now());
    if (sessionId !== null) sessionText(sessionId, 200);
    return this.transactions.run(async ({ sessions, accounts }) => {
      const now = await this.authorizeAndTouchSession(sessions, accounts, principal, 'exclusive');
      if (sessionId === null) {
        await sessions.revokeAll(principal.userId, now.toISOString());
        return true;
      }
      const target = await sessions.find(sessionId, principal.userId);
      if (!target) throw new SessionError('NOT_FOUND', 'Session not found.');
      await sessions.revoke(sessionId, now.toISOString());
      return sessionId === principal.sessionId;
    });
  }

  private async authorizeAndTouchSession(
    sessions: SessionRepository,
    accounts: SessionAccounts,
    principal: SessionPrincipal,
    accountLock: AccountLock,
  ) {
    const session = await this.lockAccountThenSession(sessions, principal.userId, principal.sessionId, accountLock);
    const now = this.runtime.now();
    if (!session || !active(session, now) || !(await accounts.isEnabled(principal.userId))) throw this.denied();
    session.lastSeenAt = now.toISOString();
    session.idleExpiresAt = this.after(now, this.policy.idleSeconds, session.expiresAt);
    await sessions.touch(session);
    return now;
  }

  private async lockAccountThenSession(
    sessions: SessionRepository,
    userId: string,
    sessionId: string,
    accountLock: AccountLock,
  ) {
    await (accountLock === 'exclusive' ? sessions.lockUser(userId) : sessions.lockUserShared(userId));
    return sessions.find(sessionId, userId);
  }

  private async grant(sessions: SessionRepository, session: SessionRecord, now: Date): Promise<SessionGrant> {
    const refreshToken = this.runtime.newRefreshToken();
    session.lastSeenAt = now.toISOString();
    session.idleExpiresAt = this.after(now, this.policy.idleSeconds, session.expiresAt);
    const expiresAt = this.after(now, this.policy.accessSeconds, session.expiresAt);
    const accessToken = await this.tokens.issue(
      { userId: session.userId, sessionId: session.id },
      now,
      new Date(expiresAt),
    );
    await sessions.insertRefresh({
      digest: this.runtime.digest(refreshToken),
      sessionId: session.id,
      expiresAt: session.idleExpiresAt,
      usedAt: null,
    });
    await sessions.touch(session);
    return { accessToken, refreshToken, sessionId: session.id, expiresAt, refreshExpiresAt: session.idleExpiresAt };
  }

  private after(now: Date, seconds: number, limit = '9999-12-31T23:59:59.000Z'): string {
    return new Date(Math.min(now.getTime() + seconds * 1000, Date.parse(limit))).toISOString();
  }

  private denied() {
    return new SessionError('UNAUTHENTICATED', 'Invalid credentials or inactive session.');
  }
}
