import { acceptSheet } from '@sapientum/game-rules';
import { REVIEW_TEAM_SHEETS_LIMIT } from '@sapientum/contracts/reviews';
import type { RepresentativeSheetList, UploadTicketResponse } from '@sapientum/contracts/sheets';
import {
  AnswerSheet,
  MAX_CLOCK_SKEW_MS,
  requireInstant,
  requireSheetId,
  type AnswerSheetSnapshot,
} from '../domain/answer-sheet.js';
import { SubmissionError } from '../domain/submission-error.js';
import type { SubmissionRuntime, SubmissionTransaction, UploadTickets } from './ports.js';

export const MAX_TEAM_SHEETS = REVIEW_TEAM_SHEETS_LIMIT;

export class SubmissionService {
  constructor(
    private readonly transactions: SubmissionTransaction,
    private readonly tickets: UploadTickets,
    private readonly runtime: SubmissionRuntime,
  ) {}

  requestTicket(input: {
    actorId: string;
    tournamentId: string;
    activityId: unknown;
    teamId: unknown;
    blankCode: unknown;
    taskCode: unknown;
  }): Promise<UploadTicketResponse> {
    return this.transactions.run(async (context) => {
      requireSheetId(input.tournamentId, 'tournamentId');
      requireSheetId(input.actorId, 'actorId');
      await context.requireRepresentative(input.tournamentId, input.actorId);
      const now = this.runtime.now();
      const sheet = AnswerSheet.reserve({ ...input, id: this.runtime.newId(), requestedBy: input.actorId, at: now });
      const s = sheet.snapshot();
      if ((await context.tournaments.status(s.tournamentId)) !== 'started') {
        throw new SubmissionError('TOURNAMENT_NOT_STARTED', 'The tournament is not in progress.');
      }
      if (!(await context.teams.canPlay(s.tournamentId, s.teamId))) {
        throw new SubmissionError('TEAM_NOT_ELIGIBLE', 'Team is not confirmed or is blocked.');
      }
      const activity = await context.activities.running(s.tournamentId, s.activityId);
      if (!activity) throw new SubmissionError('ACTIVITY_NOT_RUNNING', 'Activity is not running.');
      await context.sheets.lockTeam(s.tournamentId, s.activityId, s.teamId);
      const live = await context.sheets.findLive(s.tournamentId, s.activityId, s.teamId, s.taskCode, s.blankCode);
      const held = live?.heldBy(s.requestedBy, now);
      if (held) {
        if (held !== live) await context.sheets.update(held);
        const view = held.representativeView();
        return { sheet: view, ticket: await this.tickets.issue(view.id, now, new Date(view.expiresAt)) };
      }
      if (live) await context.sheets.update(live.release(now));
      const previous = await context.history.list(s.tournamentId, s.activityId, s.teamId, MAX_TEAM_SHEETS);
      if (previous.length >= MAX_TEAM_SHEETS) {
        throw new SubmissionError('SHEET_LIMIT_REACHED', `A team may hold at most ${MAX_TEAM_SHEETS} sheets.`);
      }
      const next = { blankCode: s.blankCode, taskCode: s.taskCode };
      const acceptance = acceptSheet(activity.game, activity.config, previous, next);
      if (!acceptance.ok) throw new SubmissionError('RULES_REJECTED', acceptance.reason);
      await context.sheets.insert(sheet);
      const ticket = await this.tickets.issue(s.id, now, new Date(s.expiresAt));
      return { sheet: sheet.representativeView(), ticket };
    });
  }

  async photoReady(input: {
    sheetId: unknown;
    photoId: unknown;
    uploadedAt: unknown;
    sentAt: unknown;
  }): Promise<AnswerSheetSnapshot> {
    const { sheetId, photoId } = input;
    requireSheetId(sheetId, 'sheetId');
    requireSheetId(photoId, 'photoId');
    const uploadedAt = requireInstant(input.uploadedAt, 'uploadedAt');
    const sentAt = requireInstant(input.sentAt, 'sentAt');
    if (Math.abs(sentAt.getTime() - this.runtime.now().getTime()) > MAX_CLOCK_SKEW_MS) {
      throw new SubmissionError('CLOCK_SKEW', `Intake clock differs by more than ${MAX_CLOCK_SKEW_MS} ms.`);
    }
    return this.transactions.run(async (context) => {
      const found = await context.sheets.find(sheetId);
      if (!found) throw new SubmissionError('SHEET_NOT_FOUND', 'Sheet does not exist.');
      const seen = found.snapshot();
      const pending = seen.state === 'awaiting-photo' || found.releasedWithTimelyPhoto(uploadedAt);
      const canPlay = pending && (await context.teams.canPlay(seen.tournamentId, seen.teamId));
      const activityFinishedAt = pending
        ? await context.activities.finishedAt(seen.tournamentId, seen.activityId)
        : null;
      await context.sheets.lockTeam(seen.tournamentId, seen.activityId, seen.teamId);
      let current = (await context.sheets.find(sheetId))!;
      const decidedAt = this.runtime.now();
      let replacement: AnswerSheet | null = null;
      if (current.releasedWithTimelyPhoto(uploadedAt)) {
        const r = current.snapshot();
        replacement = await context.sheets.findLive(r.tournamentId, r.activityId, r.teamId, r.taskCode, r.blankCode);
        if (replacement?.snapshot().state === 'submitted') {
          const conflict = current.conflict(decidedAt, photoId);
          await context.sheets.update(conflict);
          return conflict.snapshot();
        }
        current = current.reopen();
      }
      const { sheet, changed } = current.receivePhoto({
        photoId,
        uploadedAt,
        decidedAt,
        teamCanPlay: canPlay,
        activityFinishedAt,
      });
      const s = sheet.snapshot();
      if (!changed) return s;
      if (replacement && s.state === 'submitted') await context.sheets.update(replacement.conflict(decidedAt, null));
      await context.sheets.update(sheet);
      if (s.state === 'submitted') {
        await context.reviewQueue.enqueue({
          sheetId: s.id,
          tournamentId: s.tournamentId,
          activityId: s.activityId,
          teamId: s.teamId,
          blankCode: s.blankCode,
          taskCode: s.taskCode,
          photoId,
          submittedAt: s.submittedAt!,
        });
      }
      return s;
    });
  }

  async listMine(input: {
    actorId: string;
    tournamentId: string;
    limit: string | null;
  }): Promise<RepresentativeSheetList> {
    const limit = input.limit === null ? 20 : Number(input.limit);
    if ((input.limit !== null && !/^[1-9]\d{0,2}$/.test(input.limit)) || limit > 100) {
      throw new SubmissionError('INVALID_INPUT', 'limit must be an integer from 1 to 100.');
    }
    return this.transactions.run(async (context) => {
      requireSheetId(input.tournamentId, 'tournamentId');
      requireSheetId(input.actorId, 'actorId');
      await context.requireRepresentative(input.tournamentId, input.actorId);
      const sheets = await context.sheets.listRequestedBy(input.tournamentId, input.actorId, limit);
      return { items: sheets.map((sheet) => sheet.representativeView()) };
    });
  }
}
