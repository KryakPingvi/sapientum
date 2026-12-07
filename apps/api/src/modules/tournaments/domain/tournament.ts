import { TOURNAMENT_STATUSES, type TournamentDto, type TournamentStatus } from '@sapientum/contracts/tournaments';
import { TournamentError } from './tournament-error.js';

const NEXT_STATUSES: Record<TournamentStatus, readonly TournamentStatus[]> = {
  draft: ['registration-opened'],
  'registration-opened': ['registration-closed'],
  'registration-closed': ['registration-opened', 'started'],
  started: ['finished'],
  finished: [],
};

export interface TournamentTransition {
  readonly tournamentId: string;
  readonly version: number;
  readonly from: TournamentStatus;
  readonly to: TournamentStatus;
  readonly actorId: string;
  readonly at: string;
}

export function requireTournamentId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200 || value.includes('\0')) {
    throw new TournamentError('INVALID_INPUT', 'Identifier must be a nonempty string of at most 200 characters.');
  }
}

function requireStatus(value: unknown): TournamentStatus {
  const status = TOURNAMENT_STATUSES.find((candidate) => candidate === value);
  if (!status) throw new TournamentError('INVALID_INPUT', 'Unknown tournament status.');
  return status;
}

function requireName(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > 200 || value.includes('\0')) {
    throw new TournamentError('INVALID_INPUT', 'name must be a nonempty string of at most 200 characters.');
  }
  return value.trim();
}

export class Tournament {
  private readonly state: TournamentDto;

  private constructor(state: TournamentDto) {
    this.state = Object.freeze({ ...state });
  }

  static draft(input: { id: unknown; name: unknown; at: string }): Tournament {
    requireTournamentId(input.id);
    return new Tournament({
      id: input.id,
      name: requireName(input.name),
      status: 'draft',
      version: 1,
      createdAt: input.at,
      statusChangedAt: input.at,
    });
  }

  static restore(snapshot: TournamentDto): Tournament {
    return new Tournament(snapshot);
  }

  snapshot(): TournamentDto {
    return this.state;
  }

  moveTo(
    status: unknown,
    expectedVersion: unknown,
    actorId: string,
    at: string,
  ): { tournament: Tournament; transition: TournamentTransition } {
    requireTournamentId(actorId);
    const to = requireStatus(status);
    if (!Number.isSafeInteger(expectedVersion) || (expectedVersion as number) < 1) {
      throw new TournamentError('INVALID_INPUT', 'expectedVersion must be a positive integer.');
    }
    if (expectedVersion !== this.state.version) {
      throw new TournamentError('VERSION_CONFLICT', 'Tournament has changed since it was shown.');
    }
    const from = this.state.status;
    if (!NEXT_STATUSES[from].includes(to)) {
      throw new TournamentError('INVALID_TRANSITION', `Tournament cannot move from ${from} to ${to}.`);
    }
    const version = this.state.version + 1;
    return {
      tournament: new Tournament({ ...this.state, status: to, version, statusChangedAt: at }),
      transition: Object.freeze({ tournamentId: this.state.id, version, from, to, actorId, at }),
    };
  }
}
