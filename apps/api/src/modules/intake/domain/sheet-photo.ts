import { MAX_SHEET_PHOTO_BYTES } from '@sapientum/contracts/sheets';
import { IntakeError } from './intake-error.js';

export function requirePhotoId(value: unknown, field = 'id'): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200) {
    throw new IntakeError('INVALID_INPUT', `${field} must be a nonempty string of at most 200 characters.`);
  }
}

export function requireJpeg(bytes: Uint8Array): void {
  if (bytes.byteLength > MAX_SHEET_PHOTO_BYTES) {
    throw new IntakeError('TOO_LARGE', `Photo must not exceed ${MAX_SHEET_PHOTO_BYTES} bytes.`);
  }
  if (bytes.byteLength < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    throw new IntakeError('NOT_JPEG', 'Photo must be a JPEG image.');
  }
}
