import type { TournamentStatus } from '@sapientum/contracts/tournaments';
import type { GameConfig, GameType, Sheet } from '@sapientum/game-rules';
import type { ReviewQueue } from '../../reviews/index.js';
import type { AnswerSheet } from '../domain/answer-sheet.js';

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
  list(tournamentId: string, activityId: string, teamId: string, limit: number): Promise<readonly Sheet[]>;
}

export interface SubmissionTournaments {
  status(tournamentId: string): Promise<TournamentStatus | null>;
}

export interface PlayingTeams {
  canPlay(tournamentId: string, teamId: string): Promise<boolean>;
}

export interface RunningActivity {
  readonly game: GameType;
  readonly config: GameConfig;
}

export interface RunningActivities {
  running(tournamentId: string, activityId: string): Promise<RunningActivity | null>;
  finishedAt(tournamentId: string, activityId: string): Promise<Date | null>;
}

export interface SubmissionContext {
  sheets: AnswerSheetRepository;
  history: SheetHistory;
  tournaments: SubmissionTournaments;
  teams: PlayingTeams;
  activities: RunningActivities;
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
