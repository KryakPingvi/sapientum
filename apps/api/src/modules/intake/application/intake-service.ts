import { IntakeError } from '../domain/intake-error.js';
import { requireJpeg, requirePhotoId } from '../domain/sheet-photo.js';
import type { UploadedPhotoDto } from '@sapientum/contracts/sheets';
import type { IntakeRuntime, IntakeTokens, PhotoRepository, SavedPhoto, UploadClock } from './ports.js';

export class IntakeService {
  constructor(
    private readonly photos: PhotoRepository,
    private readonly tokens: IntakeTokens,
    private readonly runtime: IntakeRuntime,
    private readonly uploadClock: UploadClock,
  ) {}

  async upload(input: {
    ticket: string | null;
    sheetId: string;
    body: () => Promise<Uint8Array>;
  }): Promise<SavedPhoto> {
    const arrival = this.runtime.now();
    // A skewed replica must return a retryable 503 before it can misclassify a valid ticket as expired.
    this.uploadClock.earliest(arrival);
    await this.requireTicket(input, arrival);
    const id = this.runtime.newId();
    const existing = await this.photos.beginUpload(id, input.sheetId);
    if (existing) return { ...existing, created: false };
    try {
      // Only a registered PUT is visible to dispatchers on all replicas.
      // The ticket may have expired while waiting for admission.
      const now = this.runtime.now();
      const earliestAt = this.uploadClock.earliest(now);
      await this.requireTicket(input, now);
      const bytes = await input.body();
      requireJpeg(bytes);
      return await this.photos.save({ id, sheetId: input.sheetId, bytes, at: now, earliestAt });
    } catch (error) {
      await this.photos.cancelUpload(id);
      throw error;
    }
  }

  async state(input: { ticket: string | null; sheetId: string }): Promise<UploadedPhotoDto> {
    await this.requireTicket(input, this.runtime.now());
    const photo = await this.photos.findBySheet(input.sheetId);
    if (!photo) throw new IntakeError('NOT_FOUND', 'No photo is stored for this sheet.');
    return photo;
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

  private async requireTicket(input: { ticket: string | null; sheetId: string }, now: Date): Promise<void> {
    requirePhotoId(input.sheetId, 'sheetId');
    if (input.ticket === null || (await this.tokens.verifyUpload(input.ticket, now)) !== input.sheetId) {
      throw new IntakeError('INVALID_TICKET', 'Upload ticket is missing or belongs to another sheet.');
    }
  }
}
