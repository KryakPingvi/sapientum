import type { PublicTournamentDto, TournamentDto } from '@sapientum/contracts/tournaments';
import { TournamentError } from '../domain/tournament-error.js';
import { Tournament, requireTournamentId } from '../domain/tournament.js';
import type { TournamentRuntime, TournamentTransaction } from './ports.js';

export class TournamentService {
  constructor(
    private readonly transactions: TournamentTransaction,
    private readonly runtime: TournamentRuntime,
  ) {}

  createDraft(input: { id: unknown; name: unknown }): Promise<TournamentDto> {
    return this.transactions.run(async ({ tournaments }) => {
      const tournament = Tournament.draft({ ...input, at: this.runtime.now() });
      await tournaments.insert(tournament);
      return tournament.snapshot();
    });
  }

  changeStatus(input: {
    actorId: string;
    tournamentId: string;
    status: unknown;
    expectedVersion: unknown;
  }): Promise<TournamentDto> {
    return this.transactions.run(async ({ tournaments, journal, activities, requireOrganizer }) => {
      requireTournamentId(input.tournamentId);
      requireTournamentId(input.actorId);
      await requireOrganizer(input.tournamentId, input.actorId);
      const before = await tournaments.findForUpdate(input.tournamentId);
      if (!before) throw new TournamentError('NOT_FOUND', 'Tournament does not exist.');
      const { tournament, transition } = before.moveTo(
        input.status,
        input.expectedVersion,
        input.actorId,
        this.runtime.now(),
      );
      if (tournament.snapshot().status === 'finished' && (await activities.runningCount(input.tournamentId)) > 0) {
        throw new TournamentError(
          'ACTIVITIES_RUNNING',
          'Finish every running activity before finishing the tournament.',
        );
      }
      await tournaments.update(tournament, before.snapshot().version);
      await journal.append(transition);
      return tournament.snapshot();
    });
  }

  getPublic(tournamentId: string, viewerId: string | null = null): Promise<PublicTournamentDto> {
    return this.transactions.run(async ({ tournaments, visible }) => {
      requireTournamentId(tournamentId);
      if (viewerId !== null) requireTournamentId(viewerId);
      const tournament = (await visible(tournamentId, viewerId)) ? await tournaments.find(tournamentId) : null;
      if (!tournament) throw new TournamentError('NOT_FOUND', 'Tournament does not exist.');
      const { id, name, status, version } = tournament.snapshot();
      return { id, name, status, version };
    });
  }
}
