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

  changeStatus(input: { actorId: string; tournamentId: string; status: unknown }): Promise<TournamentDto> {
    return this.transactions.run(async ({ tournaments, journal, requireOrganizer }) => {
      requireTournamentId(input.tournamentId);
      requireTournamentId(input.actorId);
      await requireOrganizer(input.tournamentId, input.actorId);
      const before = await tournaments.findForUpdate(input.tournamentId);
      if (!before) throw new TournamentError('NOT_FOUND', 'Tournament does not exist.');
      const { tournament, transition } = before.moveTo(input.status, input.actorId, this.runtime.now());
      await tournaments.update(tournament, before.snapshot().version);
      await journal.append(transition);
      return tournament.snapshot();
    });
  }

  getPublic(tournamentId: string): Promise<PublicTournamentDto> {
    return this.transactions.run(async ({ tournaments }) => {
      requireTournamentId(tournamentId);
      const tournament = await tournaments.find(tournamentId);
      if (!tournament) throw new TournamentError('NOT_FOUND', 'Tournament does not exist.');
      const { id, name, status } = tournament.snapshot();
      return { id, name, status };
    });
  }
}
