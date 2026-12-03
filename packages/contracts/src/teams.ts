export const TEAM_STATUSES = ['pending', 'confirmed'] as const;
export type TeamStatus = (typeof TEAM_STATUSES)[number];
export const TEAM_FILTERS = ['all', ...TEAM_STATUSES] as const;
export type TeamFilter = (typeof TEAM_FILTERS)[number];
export const TEAM_BLOCK_REASONS = ['violation', 'gadget'] as const;
export type TeamBlockReason = (typeof TEAM_BLOCK_REASONS)[number];

export interface PublicTeamDto {
  readonly id: string;
  readonly name: string;
  readonly organization: string;
  readonly status: TeamStatus;
  readonly blocked: boolean;
}

export interface PublicTeamPage {
  readonly items: readonly PublicTeamDto[];
  readonly nextCursor: string | null;
}

export interface TeamDto {
  readonly id: string;
  readonly tournamentId: string;
  readonly leaderId: string;
  readonly name: string;
  readonly organization: string;
  readonly leaderName: string;
  readonly status: TeamStatus;
  readonly submittedAt: string;
  readonly confirmedAt: string | null;
  readonly confirmedBy: string | null;
  readonly block: TeamBlockDto | null;
}

export interface TeamBlockDto {
  readonly id: string;
  readonly reason: TeamBlockReason;
  readonly blockedAt: string;
  readonly blockedBy: string;
}

export interface ActiveTeamBlockDto {
  readonly teamId: string;
  readonly teamName: string;
  readonly reason: TeamBlockReason;
  readonly blockedAt: string;
  readonly blockedBy: string;
}

export interface ActiveTeamBlockPage {
  readonly items: readonly ActiveTeamBlockDto[];
  readonly nextCursor: string | null;
}

export interface PlayingTeamDto {
  readonly id: string;
  readonly name: string;
  readonly organization: string;
}

export interface SubmitTeamRequest {
  name: string;
  organization: string;
  leaderName: string;
}

export interface BlockTeamRequest {
  reason: TeamBlockReason;
}
