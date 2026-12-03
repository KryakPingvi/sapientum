import { errors, jwtVerify } from 'jose';
import { PHOTO_LINK_TYPE, SHEET_TOKEN_AUDIENCE, UPLOAD_TICKET_TYPE } from '@sapientum/contracts/sheets';
import type { IntakeTokens } from '../application/ports.js';
import { IntakeError } from '../domain/intake-error.js';

export class JoseIntakeTokens implements IntakeTokens {
  private readonly key: Uint8Array;

  constructor(
    key: Uint8Array,
    private readonly issuer: string,
  ) {
    if (key.length < 32 || !issuer.trim()) {
      throw new IntakeError('INVALID_INPUT', 'Sheet signing key must have at least 32 bytes; issuer is required.');
    }
    this.key = new Uint8Array(key);
  }

  verifyUpload(token: string, now: Date): Promise<string> {
    return this.subject(token, UPLOAD_TICKET_TYPE, now);
  }

  verifyRead(token: string, now: Date): Promise<string> {
    return this.subject(token, PHOTO_LINK_TYPE, now);
  }

  private async subject(token: string, type: string, now: Date): Promise<string> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ['HS256'],
        typ: type,
        issuer: this.issuer,
        audience: SHEET_TOKEN_AUDIENCE,
        requiredClaims: ['sub', 'iat', 'exp', 'jti'],
        currentDate: now,
      });
      if (typeof payload.sub !== 'string' || !payload.sub) {
        throw new IntakeError('INVALID_TICKET', 'Token subject is missing.');
      }
      return payload.sub;
    } catch (error) {
      if (error instanceof errors.JOSEError) throw new IntakeError('INVALID_TICKET', 'Invalid or expired token.');
      throw error;
    }
  }
}
