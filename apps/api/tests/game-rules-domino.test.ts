import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BONUSES,
  DOMINO_ORDER,
  acceptSheet,
  blankCodes,
  score,
  taskCodes,
  tournamentRating,
  type Sheet,
} from '@sapientum/game-rules';

const none = {};
const sheet = (taskCode: string, attempt: 1 | 2, verdict: Sheet['verdict']): Sheet => ({
  blankCode: `attempt-${attempt}`,
  taskCode,
  verdict,
});
const accept = (previous: Sheet[], taskCode: string, attempt: 1 | 2) =>
  acceptSheet('domino', none, previous, { blankCode: `attempt-${attempt}`, taskCode });
const refused = (reason: string) => ({ ok: false, reason });

test('domino has 28 tiles in the tie-break order and two attempt blanks', () => {
  const tiles = taskCodes('domino');
  assert.equal(tiles, DOMINO_ORDER);
  assert.equal(tiles.length, 28);
  assert.equal(new Set(tiles).size, 28);
  assert.deepEqual(tiles.slice(0, 9), ['0-0', '6-6', '6-5', '6-4', '6-3', '6-2', '6-1', '6-0', '5-5']);
  assert.deepEqual(tiles.slice(-3), ['2-0', '1-1', '1-0']);
  assert.deepEqual(blankCodes('domino', none), ['attempt-1', 'attempt-2']);
  for (const taskCode of ['7-0', '4-5', '0-1', '00', ''])
    assert.deepEqual(accept([], taskCode, 1), refused('unknown_task'));
  assert.deepEqual(
    acceptSheet('domino', none, [], { blankCode: 'attempt-3', taskCode: '6-6' }),
    refused('unknown_blank'),
  );
});

test('domino points: sum on the first attempt, larger number on the second, minus smaller after two misses', () => {
  const sheets: Sheet[] = [
    sheet('6-4', 1, 'correct'),
    sheet('5-3', 1, 'wrong'),
    sheet('4-2', 1, 'wrong'),
    sheet('5-3', 2, 'correct'),
    sheet('4-2', 2, 'wrong'),
    sheet('3-0', 1, 'wrong'),
    sheet('2-0', 1, 'wrong'),
    sheet('3-0', 2, 'wrong'),
    sheet('2-0', 2, 'correct'),
    sheet('0-0', 1, 'correct'),
    sheet('1-1', 1, 'wrong'),
  ];
  assert.deepEqual(score('domino', none, sheets), {
    tasks: [
      { taskCode: '0-0', points: 10 },
      { taskCode: '6-4', points: 10 },
      { taskCode: '5-3', points: 5 },
      { taskCode: '4-2', points: -2 },
      { taskCode: '3-0', points: 0 },
      { taskCode: '2-0', points: 2 },
      { taskCode: '1-1', points: 0 },
    ],
    total: 25,
  });
  assert.deepEqual(score('domino', none, [sheet('0-0', 1, 'wrong')]).total, 0);
});

test('domino refuses a third attempt, a second attempt in a row and any attempt after a correct one', () => {
  const missed = [sheet('5-3', 1, 'wrong')];
  assert.deepEqual(accept(missed, '5-3', 2), refused('consecutive_attempt'));
  const between = [...missed, sheet('6-1', 1, null)];
  assert.deepEqual(accept(between, '5-3', 2), { ok: true });
  assert.deepEqual(accept(between, '5-3', 1), refused('wrong_attempt_blank'));
  assert.deepEqual(accept([], '5-3', 2), refused('wrong_attempt_blank'));

  const twice = [...between, sheet('5-3', 2, 'wrong'), sheet('4-4', 1, null)];
  assert.deepEqual(accept(twice, '5-3', 2), refused('no_attempts_left'));

  const solved = [sheet('6-6', 1, 'correct'), sheet('1-0', 1, null)];
  assert.deepEqual(accept(solved, '6-6', 2), refused('task_already_solved'));
  const solvedLate = [
    sheet('6-6', 1, 'wrong'),
    sheet('1-0', 1, null),
    sheet('6-6', 2, 'correct'),
    sheet('2-1', 1, null),
  ];
  assert.deepEqual(accept(solvedLate, '6-6', 2), refused('task_already_solved'));

  const doubleBlank = [sheet('0-0', 1, 'wrong'), sheet('1-0', 1, null)];
  assert.deepEqual(accept(doubleBlank, '0-0', 2), refused('no_attempts_left'));
});

test('a second domino attempt while the first is unchecked is accepted and counts only after a wrong first', () => {
  const pending = [sheet('6-5', 1, null), sheet('2-2', 1, null)];
  assert.deepEqual(accept(pending, '6-5', 2), { ok: true });

  const withSecond = (first: Sheet['verdict'], second: Sheet['verdict']) =>
    score('domino', none, [sheet('6-5', 1, first), sheet('2-2', 1, null), sheet('6-5', 2, second)]).tasks[0];
  assert.deepEqual(withSecond(null, 'correct'), { taskCode: '6-5', points: 0 });
  assert.deepEqual(withSecond(null, 'wrong'), { taskCode: '6-5', points: 0 });
  assert.deepEqual(withSecond('correct', 'wrong'), { taskCode: '6-5', points: 11 });
  assert.deepEqual(withSecond('correct', 'correct'), { taskCode: '6-5', points: 11 });
  assert.deepEqual(withSecond('wrong', 'correct'), { taskCode: '6-5', points: 6 });
  assert.deepEqual(withSecond('wrong', 'wrong'), { taskCode: '6-5', points: -5 });
  assert.deepEqual(withSecond('wrong', null), { taskCode: '6-5', points: 0 });
});

test('domino points follow the attempt blanks, not the order or gaps of the history the jury sees', () => {
  const first = sheet('6-5', 1, 'wrong');
  const second = sheet('6-5', 2, 'correct');
  const between = sheet('6-4', 1, 'correct');
  const sixFive = { taskCode: '6-5', points: 6 };
  assert.deepEqual(score('domino', none, [first, second]), { tasks: [sixFive], total: 6 });
  assert.deepEqual(score('domino', none, [second, between, first]), {
    tasks: [sixFive, { taskCode: '6-4', points: 10 }],
    total: 16,
  });
  assert.deepEqual(score('domino', none, [second]), { tasks: [{ taskCode: '6-5', points: 0 }], total: 0 });
  assert.deepEqual(score('domino', none, [sheet('6-5', 1, 'wrong'), sheet('6-5', 1, 'correct'), second]).total, 11);

  const history = [
    first,
    between,
    second,
    sheet('3-0', 1, 'wrong'),
    sheet('2-2', 1, null),
    sheet('3-0', 2, 'wrong'),
    sheet('0-0', 1, 'correct'),
  ];
  const expected = score('domino', none, history);
  assert.equal(expected.total, 26);
  for (const order of permutations(history)) assert.deepEqual(score('domino', none, order), expected);
});

test('the domino tie-break compares tiles in order, not the sum of domino points', () => {
  const places = tournamentRating([
    {
      teamId: 'sixes',
      ratings: [98],
      domino: [
        { taskCode: '6-6', points: 12 },
        { taskCode: '6-5', points: 11 },
      ],
    },
    { teamId: 'double-blank', ratings: [98], domino: [{ taskCode: '0-0', points: 10 }] },
  ]);
  assert.deepEqual(
    places.map(({ teamId, place }) => [teamId, place]),
    [
      ['double-blank', 1],
      ['sixes', 2],
    ],
  );
});

test('rule tables handed to callers are frozen, so no caller changes them for the whole process', () => {
  const tables = [
    DOMINO_ORDER,
    DEFAULT_BONUSES,
    ...DEFAULT_BONUSES,
    taskCodes('bonuses'),
    taskCodes('domino'),
    taskCodes('crosses'),
    blankCodes('domino', none),
  ];
  for (const table of tables) assert.ok(Object.isFrozen(table));
  assert.throws(() => (taskCodes('domino') as string[]).reverse(), TypeError);
  assert.throws(() => (taskCodes('crosses') as string[]).push('F1'), TypeError);
  assert.equal(taskCodes('domino')[0], '0-0');
});

test('equal tournament ratings are split by domino points from 0-0 down to 1-0', () => {
  const domino = (points: Record<string, number>) =>
    Object.entries(points).map(([taskCode, value]) => ({ taskCode, points: value }));
  const places = tournamentRating([
    { teamId: 'sum-wins', ratings: [100, 98], domino: domino({ '0-0': 0 }) },
    { teamId: 'late-tile', ratings: [98, 98], domino: domino({ '0-0': 10, '6-6': 12, '6-5': 6, '1-0': 1 }) },
    { teamId: 'double-blank', ratings: [96, 100], domino: domino({ '0-0': 10 }) },
    { teamId: 'six-five', ratings: [100, 96], domino: domino({ '0-0': 10, '6-6': 12, '6-5': 11 }) },
    { teamId: 'same', ratings: [98, 98], domino: domino({ '6-5': 6, '0-0': 10, '6-6': 12, '1-0': 1 }) },
    { teamId: 'no-domino', ratings: [196] },
    { teamId: 'penalty', ratings: [98, 98], domino: domino({ '1-0': 0, '2-1': -1 }) },
  ]);
  assert.deepEqual(
    places.map(({ teamId, rating, place }) => [teamId, rating, place]),
    [
      ['sum-wins', 198, 1],
      ['six-five', 196, 2],
      ['late-tile', 196, 3],
      ['same', 196, 3],
      ['double-blank', 196, 5],
      ['no-domino', 196, 6],
      ['penalty', 196, 7],
    ],
  );
  assert.deepEqual(
    tournamentRating([
      { teamId: 'a', ratings: [98] },
      { teamId: 'b', ratings: [98] },
    ]).map(({ place }) => place),
    [1, 1],
  );
});

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length === 0) return [[]];
  return permutations(items.slice(1)).flatMap((rest) =>
    Array.from({ length: rest.length + 1 }, (_, position) => [
      ...rest.slice(0, position),
      items[0] as T,
      ...rest.slice(position),
    ]),
  );
}
