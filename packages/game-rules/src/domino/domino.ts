import { accepted, rejected, type GameRules, type Sheet, type Verdict } from '../types.js';

const DOUBLE_BLANK = '0-0';
const DOUBLE_BLANK_POINTS = 10;
const ATTEMPT_BLANKS = Object.freeze(['attempt-1', 'attempt-2']);

function dominoAttempts(taskCode: string): readonly string[] {
  return taskCode === DOUBLE_BLANK ? ATTEMPT_BLANKS.slice(0, 1) : ATTEMPT_BLANKS;
}

export const DOMINO_ORDER: readonly string[] = Object.freeze([
  DOUBLE_BLANK,
  ...[6, 5, 4, 3, 2, 1].flatMap((high) => Array.from({ length: high + 1 }, (_, index) => `${high}-${high - index}`)),
]);

export const domino: GameRules = {
  taskCodes: () => DOMINO_ORDER,

  blankCodes: () => ATTEMPT_BLANKS,

  printedBlanks: () =>
    DOMINO_ORDER.flatMap((taskCode) => dominoAttempts(taskCode).map((blankCode) => ({ blankCode, taskCode }))),

  accept(previous, next) {
    const attempts = previous.filter((sheet) => sheet.taskCode === next.taskCode);
    if (attempts.some((sheet) => sheet.verdict === 'correct')) return rejected('task_already_solved');
    const blanks = dominoAttempts(next.taskCode);
    if (attempts.length >= blanks.length) return rejected('no_attempts_left');
    if (attempts.length > 0 && previous.at(-1)?.taskCode === next.taskCode) return rejected('consecutive_attempt');
    if (next.blankCode !== blanks[attempts.length]) return rejected('wrong_attempt_blank');
    return accepted;
  },

  score: (_config, sheets) =>
    [...new Set(sheets.map((sheet) => sheet.taskCode))].map((taskCode) => ({
      taskCode,
      points: tilePoints(taskCode, [attemptVerdict(taskCode, 0, sheets), attemptVerdict(taskCode, 1, sheets)]),
    })),
};

function attemptVerdict(taskCode: string, attempt: number, sheets: readonly Sheet[]): Verdict | null {
  const blankCode = ATTEMPT_BLANKS[attempt];
  return sheets.find((sheet) => sheet.taskCode === taskCode && sheet.blankCode === blankCode)?.verdict ?? null;
}

function tilePoints(taskCode: string, [first, second]: (Verdict | null)[]): number {
  const high = Number(taskCode.slice(0, 1));
  const low = Number(taskCode.slice(2));
  if (first === 'correct') return taskCode === DOUBLE_BLANK ? DOUBLE_BLANK_POINTS : high + low;
  if (first !== 'wrong') return 0;
  if (second === 'correct') return high;
  if (second === 'wrong') return 0 - low;
  return 0;
}
