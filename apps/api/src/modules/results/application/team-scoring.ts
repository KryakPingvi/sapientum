import { score } from '@sapientum/game-rules';
import { ResultsError } from '../domain/results-error.js';
import type { ResultsContext } from './ports.js';

export class TeamScoring {
  constructor(private readonly context: Pick<ResultsContext, 'activities' | 'scores' | 'sheets'>) {}

  async sheetChecked(sheet: { tournamentId: string; activityId: string; teamId: string }): Promise<void> {
    const activity = await this.context.activities.hold(sheet.tournamentId, sheet.activityId);
    if (!activity) throw new ResultsError('NOT_FOUND', 'Activity does not exist in this tournament.');
    await this.context.scores.lock(sheet);
    const sheets = await this.context.sheets.forTeam(sheet);
    await this.context.scores.save(sheet, score(activity.type, activity.config, sheets));
  }
}
