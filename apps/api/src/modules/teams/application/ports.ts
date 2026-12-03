import type { ActiveTeamBlockDto, TeamBlockDto, TeamFilter } from '@sapientum/contracts/teams';
import type { Team, TeamBlockRelease } from '../domain/team.js';

export interface TeamRepository {
  insert(team: Team): Promise<void>;
  findById(tournamentId: string, teamId: string): Promise<Team | null>;
  findForUpdate(tournamentId: string, teamId: string): Promise<Team | null>;
  confirm(team: Team): Promise<void>;
  insertBlock(team: Team, block: TeamBlockDto): Promise<void>;
  closeBlock(team: Team, release: TeamBlockRelease): Promise<void>;
  list(tournamentId: string, status: TeamFilter, limit: number, after: string | null): Promise<readonly Team[]>;
  activeBlocks(tournamentId: string, limit: number, after: string | null): Promise<readonly ActiveTeamBlockDto[]>;
}

export interface TeamAccountDirectory {
  exists(userId: string): Promise<boolean>;
}

export interface TournamentDirectory {
  /** null means missing tournament. Holds a shared lock on the tournament state until commit. */
  registration(tournamentId: string): Promise<{ open: boolean; finished: boolean } | null>;
  /** Public visibility: false for a missing tournament and for a draft unless the viewer organizes it. Takes no lock. */
  visible(tournamentId: string, viewerId: string | null): Promise<boolean>;
}

export interface TeamContext {
  teams: TeamRepository;
  accounts: TeamAccountDirectory;
  tournaments: TournamentDirectory;
  requireOrganizer(tournamentId: string, actorId: string): Promise<void>;
}

export interface TeamTransaction {
  run<T>(operation: (context: TeamContext) => Promise<T>): Promise<T>;
}

export interface TeamRuntime {
  newId(): string;
  now(): string;
}
