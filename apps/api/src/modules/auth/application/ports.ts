import type { SessionPrincipal } from '@sapientum/contracts/sessions';
import type { SessionRecord } from '../domain/session.js';

export interface AccountCredentials {
  /** Verify credentials of a pre-created account. Must not create accounts. */
  verify(login: string, password: string): Promise<string | null>;
}

export interface SessionAccounts {
  isEnabled(userId: string): Promise<boolean>;
}

export interface RefreshRecord {
  digest: string;
  sessionId: string;
  expiresAt: string;
  usedAt: string | null;
}

export interface SessionRepository {
  lockUser(userId: string): Promise<void>;
  lockUserShared(userId: string): Promise<void>;
  insert(session: SessionRecord): Promise<void>;
  /** Holds the session row lock until transaction completion. */
  find(id: string, userId: string): Promise<SessionRecord | null>;
  list(userId: string, limit?: number, after?: string | null): Promise<readonly SessionRecord[]>;
  countActive(userId: string, now: string): Promise<number>;
  countRefresh(sessionId: string): Promise<number>;
  purgeEnded(cutoff: string, limit: number): Promise<number>;
  touch(session: SessionRecord): Promise<void>;
  revoke(id: string, at: string): Promise<void>;
  revokeAll(userId: string, at: string): Promise<void>;
  insertRefresh(token: RefreshRecord): Promise<void>;
  refreshOwner(digest: string): Promise<{ sessionId: string; userId: string } | null>;
  refreshToken(digest: string): Promise<RefreshRecord | null>;
  consumeRefresh(digest: string, at: string): Promise<void>;
}

export interface SessionTransaction {
  run<T>(operation: (context: { sessions: SessionRepository; accounts: SessionAccounts }) => Promise<T>): Promise<T>;
}

export interface AccessTokens {
  issue(principal: SessionPrincipal, now: Date, expiresAt: Date): Promise<string>;
  verify(token: string, now: Date): Promise<SessionPrincipal>;
}

export interface SessionRuntime {
  now(): Date;
  newId(): string;
  newRefreshToken(): string;
  digest(token: string): string;
}
