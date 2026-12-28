import { bonuses } from './bonuses/bonuses.js';
import { crosses } from './crosses/crosses.js';
import { domino } from './domino/domino.js';
import { labyrinth } from './labyrinth/labyrinth.js';
import {
  rejected,
  type Acceptance,
  type GameConfig,
  type GameRules,
  type PrintedBlank,
  type Score,
  type Sheet,
  type SheetDraft,
} from './types.js';

export type {
  Acceptance,
  BonusSet,
  GameConfig,
  PrintedBlank,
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

export const GAME_TYPES = ['bonuses', 'domino', 'crosses', 'labyrinth'] as const;
export type GameType = (typeof GAME_TYPES)[number];

const games: Record<GameType, GameRules> = { bonuses, domino, crosses, labyrinth };

export function taskCodes(game: GameType): readonly string[] {
  return games[game].taskCodes();
}

export function blankCodes(game: GameType, config: GameConfig): readonly string[] {
  return games[game].blankCodes(config);
}

export function printedBlanks(game: GameType, config: GameConfig): readonly PrintedBlank[] {
  return games[game].printedBlanks(config);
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

const VERDICT_RANK = { correct: 0, wrong: 1, none: 2 } as const;

export function score(game: GameType, config: GameConfig, sheets: readonly Sheet[]): Score {
  const rules = games[game];
  const tasks = rules.taskCodes();
  const blanks = rules.blankCodes(config);
  const rank = (sheet: Sheet) => VERDICT_RANK[sheet.verdict ?? 'none'];
  const canonical = sheets
    .filter((sheet) => tasks.includes(sheet.taskCode) && blanks.includes(sheet.blankCode))
    .sort(
      (a, b) =>
        tasks.indexOf(a.taskCode) - tasks.indexOf(b.taskCode) ||
        compareText(a.blankCode, b.blankCode) ||
        rank(a) - rank(b),
    );
  const scored = rules.score(config, canonical);
  const sum = scored.reduce((total, task) => total + task.points, 0);
  if (!rules.extra) return { tasks: scored, total: sum };
  const extra = rules.extra(canonical);
  return { tasks: scored, extra, total: sum + extra };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
