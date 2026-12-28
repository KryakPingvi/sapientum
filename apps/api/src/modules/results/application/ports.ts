import type { ActivityStatus } from '@sapientum/contracts/activities';
import type { GameConfig, GameType, Score, Sheet } from '@sapientum/game-rules';
import type { PlayingTeam, StoredScore } from '../domain/standings.js';

export interface ActivityGame {
  readonly id: string;
  readonly type: GameType;
  readonly status: ActivityStatus;
  readonly config: GameConfig;
}

export interface ResultsActivityDirectory {
  find(tournamentId: string, activityId: string): Promise<ActivityGame | null>;
  list(tournamentId: string, limit: number, after: string | null): Promise<readonly ActivityGame[]>;
}

export interface ResultsTeamDirectory {
  playing(tournamentId: string, limit: number, after: string | null): Promise<readonly PlayingTeam[]>;
}

export interface SheetLease {
  readonly activityId: string;
  readonly teamId: string;
  readonly reviewerId: string | null;
  readonly leaseExpiresAt: string | null;
}

export interface ResultsSheetReader {
  forTeam(input: { tournamentId: string; activityId: string; teamId: string }): Promise<readonly Sheet[]>;
  lease(tournamentId: string, sheetId: string): Promise<SheetLease | null>;
  reserved(input: { tournamentId: string; activityId: string; teamId: string }): Promise<readonly Sheet[]>;
}

export interface ScoreRepository {
  lock(input: { tournamentId: string; activityId: string; teamId: string }): Promise<void>;
  save(input: { activityId: string; teamId: string }, score: Score): Promise<void>;
  forActivities(activityIds: readonly string[], teamIds: readonly string[]): Promise<readonly StoredScore[]>;
}

export interface ResultsContext {
  scores: ScoreRepository;
  activities: ResultsActivityDirectory;
  teams: ResultsTeamDirectory;
  sheets: ResultsSheetReader;
  version(tournamentId: string): Promise<number>;
  requireJury(tournamentId: string, actorId: string): Promise<void>;
}

export interface ResultsTransaction {
  run<T>(operation: (context: ResultsContext) => Promise<T>): Promise<T>;
}

export interface ResultsVersions {
  visibleVersion(tournamentId: string, viewerId: string | null): Promise<number | null>;
}
