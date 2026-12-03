import { bonuses } from './bonuses/bonuses.js';
import { crosses } from './crosses/crosses.js';
import { domino } from './domino/domino.js';
import {
  rejected,
  type Acceptance,
  type GameConfig,
  type GameRules,
  type Score,
  type Sheet,
  type SheetDraft,
} from './types.js';

export type {
  Acceptance,
  BonusSet,
  GameConfig,
  RejectReason,
  Score,
  Sheet,
  SheetDraft,
  TaskScore,
  Verdict,
} from './types.js';
export { DEFAULT_BONUSES, bonusBalance, bonusLabel, isBonusSet, type BonusBalance } from './bonuses/bonuses.js';
export {
  activityRating,
  tournamentRating,
  type ActivityPlace,
  type ActivityResult,
  type TournamentEntry,
  type TournamentPlace,
} from './rating/rating.js';
export { DOMINO_ORDER } from './domino/domino.js';

export const GAME_TYPES = ['bonuses', 'domino', 'crosses'] as const;
export type GameType = (typeof GAME_TYPES)[number];

const games: Record<GameType, GameRules> = { bonuses, domino, crosses };

export function taskCodes(game: GameType): readonly string[] {
  return games[game].taskCodes();
}

export function blankCodes(game: GameType, config: GameConfig): readonly string[] {
  return games[game].blankCodes(config);
}

export function acceptSheet(
  game: GameType,
  config: GameConfig,
  previous: readonly Sheet[],
  next: SheetDraft,
): Acceptance {
  const rules = games[game];
  if (!rules.taskCodes().includes(next.taskCode)) return rejected('unknown_task');
  if (!rules.blankCodes(config).includes(next.blankCode)) return rejected('unknown_blank');
  return rules.accept(previous, next);
}

export function score(game: GameType, config: GameConfig, sheets: readonly Sheet[]): Score {
  sheets.forEach((sheet, index) => {
    const previous = sheets.slice(0, index).map((earlier) => ({ ...earlier, verdict: null }));
    const acceptance = acceptSheet(game, config, previous, sheet);
    if (!acceptance.ok) throw new RangeError(`Sheet ${index} was not acceptable: ${acceptance.reason}.`);
  });
  const tasks = games[game].score(config, sheets);
  return { tasks, total: tasks.reduce((total, task) => total + task.points, 0) };
}
