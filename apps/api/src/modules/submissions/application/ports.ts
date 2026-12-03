import type { AnswerSheet } from '../domain/answer-sheet.js';

export type SheetVerdict = 'correct' | 'wrong';

export interface SheetDraft {
  readonly blankCode: string;
  readonly taskCode: string;
}

export interface PreviousSheet extends SheetDraft {
  readonly verdict: SheetVerdict | null;
}

export interface AnswerSheetRepository {
  lockTeam(tournamentId: string, activityId: string, teamId: string): Promise<void>;
  find(sheetId: string): Promise<AnswerSheet | null>;
  findLive(
    tournamentId: string,
    activityId: string,
    teamId: string,
    taskCode: string,
    blankCode: string,
  ): Promise<AnswerSheet | null>;
  insert(sheet: AnswerSheet): Promise<void>;
  update(sheet: AnswerSheet): Promise<void>;
  listRequestedBy(tournamentId: string, userId: string, limit: number): Promise<readonly AnswerSheet[]>;
}

export interface SheetHistory {
  list(tournamentId: string, activityId: string, teamId: string, limit: number): Promise<readonly PreviousSheet[]>;
}

export interface PlayingTeams {
  canPlay(tournamentId: string, teamId: string): Promise<boolean>;
}

export interface RunningActivity {
  readonly game: string;
  readonly config: unknown;
}

export interface RunningActivities {
  running(tournamentId: string, activityId: string): Promise<RunningActivity | null>;
}

export type SheetAcceptance = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export interface SheetRules {
  accept(game: string, config: unknown, previous: readonly PreviousSheet[], next: SheetDraft): SheetAcceptance;
}

export interface ReviewQueue {
  enqueue(sheet: {
    sheetId: string;
    tournamentId: string;
    activityId: string;
    teamId: string;
    blankCode: string;
    taskCode: string;
    photoId: string;
    submittedAt: string;
  }): Promise<void>;
}

export interface SubmissionContext {
  sheets: AnswerSheetRepository;
  history: SheetHistory;
  teams: PlayingTeams;
  activities: RunningActivities;
  rules: SheetRules;
  reviewQueue: ReviewQueue;
  requireRepresentative(tournamentId: string, actorId: string): Promise<void>;
}

export interface SubmissionTransaction {
  run<T>(operation: (context: SubmissionContext) => Promise<T>): Promise<T>;
}

export interface SubmissionRuntime {
  newId(): string;
  now(): Date;
}

export interface UploadTickets {
  issue(sheetId: string, issuedAt: Date, expiresAt: Date): Promise<string>;
}
