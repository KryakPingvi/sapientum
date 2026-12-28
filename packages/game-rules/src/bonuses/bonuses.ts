import { accepted, rejected, type BonusSet, type GameConfig, type GameRules, type Sheet } from '../types.js';

export const DEFAULT_BONUSES: readonly BonusSet[] = Object.freeze(
  (
    [
      { operation: 'add', value: 2, count: 6 },
      { operation: 'add', value: 3, count: 4 },
      { operation: 'add', value: 4, count: 2 },
      { operation: 'multiply', value: 2, count: 6 },
      { operation: 'multiply', value: 3, count: 4 },
      { operation: 'multiply', value: 4, count: 2 },
    ] satisfies BonusSet[]
  ).map((bonus) => Object.freeze(bonus)),
);

const MAX_BONUS_KINDS = 20;
const MAX_BONUS_NUMBER = 100;
const TASKS = Object.freeze(
  [3, 4, 5].flatMap((cost) => Array.from({ length: 8 }, (_, index) => `${cost}-${index + 1}`)),
);

export interface BonusBalance {
  readonly bonus: string;
  readonly left: number;
  readonly total: number;
}

export function bonusLabel(bonus: Pick<BonusSet, 'operation' | 'value'>): string {
  return `${bonus.operation === 'add' ? '+' : 'x'}${bonus.value}`;
}

export function isBonusSet(value: unknown): value is readonly BonusSet[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_BONUS_KINDS || !value.every(isBonus)) {
    return false;
  }
  return new Set(value.map(bonusLabel)).size === value.length;
}

export function bonusBalance(config: GameConfig, sheets: readonly Sheet[]): BonusBalance[] {
  return bonusesOf(config).map((bonus) => {
    const prefix = `${bonusLabel(bonus)}/`;
    const used = sheets.filter((sheet) => sheet.blankCode.startsWith(prefix)).length;
    return { bonus: bonusLabel(bonus), left: bonus.count - used, total: bonus.count };
  });
}

export const bonuses: GameRules = {
  taskCodes: () => TASKS,

  blankCodes: bonusCards,

  printedBlanks: (config) => bonusCards(config).map((blankCode) => ({ blankCode, taskCode: null })),

  accept(previous, next) {
    if (previous.some((sheet) => sheet.taskCode === next.taskCode)) return rejected('task_already_submitted');
    if (previous.some((sheet) => sheet.blankCode === next.blankCode)) return rejected('blank_already_used');
    return accepted;
  },

  score(_config, sheets) {
    const tasks = new Set<string>();
    const cards = new Set<string>();
    return sheets.flatMap((sheet) => {
      if (tasks.has(sheet.taskCode)) return [];
      tasks.add(sheet.taskCode);
      const cardFree = !cards.has(sheet.blankCode);
      cards.add(sheet.blankCode);
      const cost = Number(sheet.taskCode.slice(0, 1));
      return [
        {
          taskCode: sheet.taskCode,
          points: sheet.verdict === 'correct' && cardFree ? withBonus(cost, sheet.blankCode) : 0,
        },
      ];
    });
  },
};

function bonusCards(config: GameConfig): string[] {
  return bonusesOf(config).flatMap((bonus) =>
    Array.from({ length: bonus.count }, (_, index) => `${bonusLabel(bonus)}/${index + 1}`),
  );
}

function bonusesOf(config: GameConfig): readonly BonusSet[] {
  return config.bonuses ?? DEFAULT_BONUSES;
}

function withBonus(cost: number, blankCode: string): number {
  const value = Number(blankCode.slice(1, blankCode.indexOf('/')));
  return blankCode.startsWith('+') ? cost + value : cost * value;
}

function isBonus(value: unknown): value is BonusSet {
  if (typeof value !== 'object' || value === null) return false;
  const { operation, value: amount, count } = value as Record<string, unknown>;
  return (operation === 'add' || operation === 'multiply') && isSmallNumber(amount) && isSmallNumber(count);
}

function isSmallNumber(value: unknown): boolean {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_BONUS_NUMBER;
}
