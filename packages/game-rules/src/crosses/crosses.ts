import { accepted, rejected, type GameRules } from '../types.js';

const ANSWER_BLANK = 'answer';
const CELLS = Object.freeze(
  [...'ABCDE'].flatMap((row) => Array.from({ length: 5 }, (_, index) => `${row}${index + 1}`)),
);

export const crosses: GameRules = {
  taskCodes: () => CELLS,

  blankCodes: () => [ANSWER_BLANK],

  printedBlanks: () => CELLS.map((taskCode) => ({ blankCode: ANSWER_BLANK, taskCode })),

  accept(previous, next) {
    if (previous.some((sheet) => sheet.taskCode === next.taskCode)) return rejected('task_already_submitted');
    return accepted;
  },

  score(_config, sheets) {
    const crossed = new Set(sheets.filter((sheet) => sheet.verdict === 'correct').map((sheet) => sheet.taskCode));
    return [...new Set(sheets.map((sheet) => sheet.taskCode))].map((taskCode) => ({
      taskCode,
      points: crossed.has(taskCode) ? 1 + neighbours(taskCode).filter((cell) => crossed.has(cell)).length : 0,
    }));
  },
};

function neighbours(cell: string): string[] {
  const row = cell.slice(0, 1);
  const column = Number(cell.slice(1));
  const shiftedRow = (by: number) => String.fromCharCode(row.charCodeAt(0) + by);
  return [
    `${shiftedRow(-1)}${column}`,
    `${shiftedRow(1)}${column}`,
    `${row}${column - 1}`,
    `${row}${column + 1}`,
  ].filter((neighbour) => CELLS.includes(neighbour));
}
