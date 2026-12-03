import type { Tournament, TournamentTransition } from '../domain/tournament.js';

export interface TournamentRepository {
  insert(tournament: Tournament): Promise<void>;
  find(tournamentId: string): Promise<Tournament | null>;
  findForUpdate(tournamentId: string): Promise<Tournament | null>;
  update(tournament: Tournament, expectedVersion: number): Promise<void>;
}

export interface TournamentJournal {
  append(transition: TournamentTransition): Promise<void>;
}

export interface TournamentActivities {
  runningCount(tournamentId: string): Promise<number>;
}

export interface TournamentContext {
  tournaments: TournamentRepository;
  journal: TournamentJournal;
  activities: TournamentActivities;
  requireOrganizer(tournamentId: string, actorId: string): Promise<void>;
  /** Public visibility: a draft is visible only to an organizer of this tournament. */
  visible(tournamentId: string, viewerId: string | null): Promise<boolean>;
}

export interface TournamentTransaction {
  run<T>(operation: (context: TournamentContext) => Promise<T>): Promise<T>;
}

export interface TournamentRuntime {
  now(): string;
}
