import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { PHOTO_LINK_TYPE, SHEET_TOKEN_AUDIENCE, UPLOAD_TICKET_TYPE } from '@sapientum/contracts/sheets';
import type { ReviewPhotoLinks } from '../../reviews/index.js';
import type { UploadTickets } from '../application/ports.js';
import { requireSheetId } from '../domain/answer-sheet.js';
import { SubmissionError } from '../domain/submission-error.js';

export const PHOTO_LINK_MS = 5 * 60 * 1000;

class SheetTokenSigner {
  private readonly key: Uint8Array;

  constructor(
    key: Uint8Array,
    private readonly issuer: string,
  ) {
    if (key.length < 32 || !issuer.trim()) {
      throw new SubmissionError('INVALID_INPUT', 'Sheet signing key must have at least 32 bytes; issuer is required.');
    }
    this.key = new Uint8Array(key);
  }

  sign(type: string, subject: string, issuedAt: Date, expiresAt: Date): Promise<string> {
    return new SignJWT({})
      .setProtectedHeader({ alg: 'HS256', typ: type })
      .setSubject(subject)
      .setIssuer(this.issuer)
      .setAudience(SHEET_TOKEN_AUDIENCE)
      .setJti(randomUUID())
      .setIssuedAt(Math.floor(issuedAt.getTime() / 1000))
      .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
      .sign(this.key);
  }
}

export class JoseUploadTickets implements UploadTickets {
  private readonly signer: SheetTokenSigner;

  constructor(key: Uint8Array, issuer: string) {
    this.signer = new SheetTokenSigner(key, issuer);
  }

  issue(sheetId: string, issuedAt: Date, expiresAt: Date): Promise<string> {
    return this.signer.sign(UPLOAD_TICKET_TYPE, sheetId, issuedAt, expiresAt);
  }
}

export class PhotoReadLinks implements ReviewPhotoLinks {
  private readonly signer: SheetTokenSigner;
  private readonly intakeUrl: string;

  constructor(
    key: Uint8Array,
    issuer: string,
    intakeUrl: string,
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.signer = new SheetTokenSigner(key, issuer);
    this.intakeUrl = new URL(intakeUrl).href.replace(/\/+$/, '');
  }

  async issuePhotoReadLink(photoId: string): Promise<string> {
    requireSheetId(photoId, 'photoId');
    const now = this.clock();
    const token = await this.signer.sign(PHOTO_LINK_TYPE, photoId, now, new Date(now.getTime() + PHOTO_LINK_MS));
    return `${this.intakeUrl}/photos/${encodeURIComponent(photoId)}?access=${token}`;
  }
}
