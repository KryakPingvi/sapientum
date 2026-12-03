import { IntakeError } from '../domain/intake-error.js';
import { requireJpeg, requirePhotoId } from '../domain/sheet-photo.js';
import type { IntakeRuntime, IntakeTokens, PhotoRepository, SavedPhoto } from './ports.js';

export class IntakeService {
  constructor(
    private readonly photos: PhotoRepository,
    private readonly tokens: IntakeTokens,
    private readonly runtime: IntakeRuntime,
  ) {}

  async upload(input: {
    ticket: string | null;
    sheetId: string;
    body: () => Promise<Uint8Array>;
  }): Promise<SavedPhoto> {
    requirePhotoId(input.sheetId, 'sheetId');
    const now = this.runtime.now();
    if (input.ticket === null || (await this.tokens.verifyUpload(input.ticket, now)) !== input.sheetId) {
      throw new IntakeError('INVALID_TICKET', 'Upload ticket is missing or belongs to another sheet.');
    }
    const existing = await this.photos.findBySheet(input.sheetId);
    if (existing) return { ...existing, created: false };
    const bytes = await input.body();
    requireJpeg(bytes);
    return this.photos.save({ id: this.runtime.newId(), sheetId: input.sheetId, bytes, at: now });
  }

  async read(input: { photoId: string; access: string | null }): Promise<Uint8Array> {
    requirePhotoId(input.photoId, 'photoId');
    if (input.access === null || (await this.tokens.verifyRead(input.access, this.runtime.now())) !== input.photoId) {
      throw new IntakeError('INVALID_TICKET', 'Photo link is missing or belongs to another photo.');
    }
    const bytes = await this.photos.read(input.photoId);
    if (!bytes) throw new IntakeError('NOT_FOUND', 'Photo does not exist.');
    return bytes;
  }
}
