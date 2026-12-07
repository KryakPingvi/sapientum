import { crosses } from '../crosses/crosses.js';
import type { GameRules } from '../types.js';

const LINE_POINTS = 10;
const CELLS = crosses.taskCodes();
const LINES = Object.freeze([
  ...[...'ABCDE'].map((letter) => CELLS.filter((cell) => cell.startsWith(letter))),
  ...['1', '2', '3', '4', '5'].map((number) => CELLS.filter((cell) => cell.endsWith(number))),
]);

export const labyrinth: GameRules = {
  ...crosses,

  extra(sheets) {
    const solved = new Set(sheets.filter((sheet) => sheet.verdict === 'correct').map((sheet) => sheet.taskCode));
    return LINES.filter((line) => line.every((cell) => solved.has(cell))).length * LINE_POINTS;
  },
};
