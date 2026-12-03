export const TOURNAMENT_STATUSES = [
  'draft',
  'registration-opened',
  'registration-closed',
  'started',
  'finished',
] as const;
export type TournamentStatus = (typeof TOURNAMENT_STATUSES)[number];

export interface PublicTournamentDto {
  readonly id: string;
  readonly name: string;
  readonly status: TournamentStatus;
}

export interface TournamentDto extends PublicTournamentDto {
  readonly version: number;
  readonly createdAt: string;
  readonly statusChangedAt: string;
}

export interface ChangeTournamentStatusRequest {
  status: TournamentStatus;
}
