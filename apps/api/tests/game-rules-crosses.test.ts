import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptSheet, blankCodes, score, taskCodes, type Sheet } from '@sapientum/game-rules';

const none = {};
const sheet = (taskCode: string, verdict: Sheet['verdict']): Sheet => ({ blankCode: 'answer', taskCode, verdict });
const pointsOf = (sheets: Sheet[]) =>
  Object.fromEntries(score('crosses', none, sheets).tasks.map(({ taskCode, points }) => [taskCode, points]));

test('crosses offer 25 cells from A1 to E5 and one answer blank', () => {
  const cells = taskCodes('crosses');
  assert.equal(cells.length, 25);
  assert.deepEqual([cells[0], cells[4], cells[5], cells[24]], ['A1', 'A5', 'B1', 'E5']);
  assert.deepEqual(blankCodes('crosses', none), ['answer']);
  for (const taskCode of ['F1', 'A6', 'A0', 'a1', 'A10', '']) {
    assert.deepEqual(acceptSheet('crosses', none, [], { blankCode: 'answer', taskCode }), {
      ok: false,
      reason: 'unknown_task',
    });
  }
  assert.deepEqual(acceptSheet('crosses', none, [], { blankCode: 'attempt-1', taskCode: 'C3' }), {
    ok: false,
    reason: 'unknown_blank',
  });
});

test('a crosses cell is accepted once whatever its verdict', () => {
  for (const verdict of ['correct', 'wrong', null] as const) {
    assert.deepEqual(acceptSheet('crosses', none, [sheet('C5', verdict)], { blankCode: 'answer', taskCode: 'C5' }), {
      ok: false,
      reason: 'task_already_submitted',
    });
  }
  assert.deepEqual(acceptSheet('crosses', none, [sheet('C5', 'wrong')], { blankCode: 'answer', taskCode: 'C4' }), {
    ok: true,
  });
});

test('a correct cell earns one plus its correct side neighbours and raises their points retroactively', () => {
  const before = [
    sheet('B2', 'wrong'),
    sheet('B3', 'correct'),
    sheet('B4', 'correct'),
    sheet('C2', 'correct'),
    sheet('D1', 'correct'),
    sheet('C3', null),
  ];
  assert.deepEqual(pointsOf(before), { B2: 0, B3: 2, B4: 2, C2: 1, D1: 1, C3: 0 });
  assert.equal(score('crosses', none, before).total, 6);

  const after = before.map((item) => (item.taskCode === 'C3' ? { ...item, verdict: 'correct' as const } : item));
  assert.deepEqual(pointsOf(after), { B2: 0, B3: 3, B4: 2, C2: 2, D1: 1, C3: 3 });
  assert.equal(score('crosses', none, after).total, 11);

  const wrongCenter = before.map((item) => (item.taskCode === 'C3' ? { ...item, verdict: 'wrong' as const } : item));
  assert.deepEqual(pointsOf(wrongCenter), { B2: 0, B3: 2, B4: 2, C2: 1, D1: 1, C3: 0 });
});

test('a fully solved crosses board scores corners 3, edges 4 and inner cells 5', () => {
  const board = pointsOf(taskCodes('crosses').map((cell) => sheet(cell, 'correct')));
  assert.deepEqual([board.A1, board.A5, board.E1, board.E5], [3, 3, 3, 3]);
  assert.deepEqual([board.A3, board.C1, board.C5, board.E2], [4, 4, 4, 4]);
  assert.deepEqual([board.B2, board.C3, board.D4], [5, 5, 5]);
  assert.equal(
    score(
      'crosses',
      none,
      taskCodes('crosses').map((cell) => sheet(cell, 'correct')),
    ).total,
    105,
  );
});

test('crosses score never throws on a repeated or unknown cell and counts a repeated cell once', () => {
  const sheets: Sheet[] = [
    sheet('C3', 'wrong'),
    sheet('C3', 'correct'),
    sheet('C4', 'correct'),
    sheet('F1', 'correct'),
  ];
  for (const order of [sheets, [...sheets].reverse()]) {
    assert.deepEqual(score('crosses', none, order), {
      tasks: [
        { taskCode: 'C3', points: 2 },
        { taskCode: 'C4', points: 2 },
      ],
      total: 4,
    });
  }
});

test('crosses points do not depend on the order of submissions or verdicts', () => {
  const final: Sheet[] = [
    sheet('A1', 'correct'),
    sheet('A2', 'correct'),
    sheet('B2', 'wrong'),
    sheet('B1', 'correct'),
    sheet('C1', 'correct'),
    sheet('C2', 'correct'),
  ];
  const expected = pointsOf(final);
  assert.deepEqual(expected, { A1: 3, A2: 2, B2: 0, B1: 3, C1: 3, C2: 2 });

  for (const order of permutations(final.length)) {
    const submitted = order.map((index) => final[index] as Sheet);
    assert.deepEqual(pointsOf(submitted), expected);

    let checked = final.map((item) => ({ ...item, verdict: null as Sheet['verdict'] }));
    for (const index of order) {
      checked = checked.map((item, position) => (position === index ? (final[index] as Sheet) : item));
      assert.deepEqual(pointsOf(checked), byDistance(checked));
    }
  }
});

function byDistance(sheets: readonly Sheet[]): Record<string, number> {
  const position = (cell: string): [number, number] => ['ABCDE'.indexOf(cell.slice(0, 1)), Number(cell.slice(1))];
  const correct = sheets.filter((item) => item.verdict === 'correct').map((item) => position(item.taskCode));
  return Object.fromEntries(
    sheets.map((item) => {
      if (item.verdict !== 'correct') return [item.taskCode, 0];
      const [row, column] = position(item.taskCode);
      const touching = correct.filter(([r, c]) => Math.abs(r - row) + Math.abs(c - column) === 1);
      return [item.taskCode, 1 + touching.length];
    }),
  );
}

function permutations(size: number): number[][] {
  if (size === 0) return [[]];
  return permutations(size - 1).flatMap((rest) =>
    Array.from({ length: size }, (_, position) => [...rest.slice(0, position), size - 1, ...rest.slice(position)]),
  );
}
