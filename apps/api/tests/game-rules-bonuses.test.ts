import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BONUSES,
  acceptSheet,
  blankCodes,
  bonusBalance,
  isBonusSet,
  score,
  taskCodes,
  type BonusSet,
  type Sheet,
} from '@sapientum/game-rules';

const defaults = {};

test('bonuses offer 24 tasks and one blank per printed bonus card', () => {
  const tasks = taskCodes('bonuses');
  assert.equal(tasks.length, 24);
  assert.deepEqual([tasks[0], tasks[7], tasks[8], tasks[23]], ['3-1', '3-8', '4-1', '5-8']);

  const blanks = blankCodes('bonuses', defaults);
  assert.equal(blanks.length, 24);
  assert.deepEqual(blanks.slice(0, 7), ['+2/1', '+2/2', '+2/3', '+2/4', '+2/5', '+2/6', '+3/1']);
  assert.ok(blanks.includes('x4/2'));
  assert.ok(!blanks.includes('x4/3'));
  assert.deepEqual(blankCodes('bonuses', { bonuses: DEFAULT_BONUSES }), blanks);

  const pageSet: BonusSet[] = [
    { operation: 'add', value: 1, count: 6 },
    { operation: 'multiply', value: 2, count: 1 },
  ];
  assert.deepEqual(blankCodes('bonuses', { bonuses: pageSet }), [
    '+1/1',
    '+1/2',
    '+1/3',
    '+1/4',
    '+1/5',
    '+1/6',
    'x2/1',
  ]);
});

test('a correct bonus sheet earns the task cost with its bonus, a wrong or unchecked one earns nothing', () => {
  const sheets: Sheet[] = [
    { blankCode: 'x4/1', taskCode: '5-1', verdict: 'correct' },
    { blankCode: '+4/1', taskCode: '3-2', verdict: 'correct' },
    { blankCode: 'x3/1', taskCode: '4-1', verdict: 'wrong' },
    { blankCode: '+2/1', taskCode: '4-2', verdict: null },
    { blankCode: 'x2/1', taskCode: '3-1', verdict: 'correct' },
  ];
  assert.deepEqual(score('bonuses', defaults, sheets), {
    tasks: [
      { taskCode: '3-1', points: 6 },
      { taskCode: '3-2', points: 7 },
      { taskCode: '4-1', points: 0 },
      { taskCode: '4-2', points: 0 },
      { taskCode: '5-1', points: 20 },
    ],
    total: 33,
  });
  assert.deepEqual(score('bonuses', defaults, []), { tasks: [], total: 0 });
});

test('a bonus of two digits is read whole from the blank code', () => {
  const twoDigits = {
    bonuses: [
      { operation: 'add', value: 12, count: 1 },
      { operation: 'multiply', value: 10, count: 1 },
    ],
  } as const;
  assert.deepEqual(blankCodes('bonuses', twoDigits), ['+12/1', 'x10/1']);
  assert.deepEqual(
    score('bonuses', twoDigits, [
      { blankCode: '+12/1', taskCode: '3-1', verdict: 'correct' },
      { blankCode: 'x10/1', taskCode: '4-1', verdict: 'correct' },
    ]),
    {
      tasks: [
        { taskCode: '3-1', points: 15 },
        { taskCode: '4-1', points: 40 },
      ],
      total: 55,
    },
  );
});

test('every bonus card and every bonus task is accepted once', () => {
  const previous: Sheet[] = [{ blankCode: '+2/1', taskCode: '3-1', verdict: null }];
  assert.deepEqual(acceptSheet('bonuses', defaults, previous, { blankCode: '+2/2', taskCode: '3-2' }), { ok: true });
  assert.deepEqual(acceptSheet('bonuses', defaults, previous, { blankCode: '+2/2', taskCode: '3-1' }), {
    ok: false,
    reason: 'task_already_submitted',
  });
  assert.deepEqual(acceptSheet('bonuses', defaults, previous, { blankCode: '+2/1', taskCode: '3-2' }), {
    ok: false,
    reason: 'blank_already_used',
  });
  for (const taskCode of ['6-1', '3-9', '3-0', '', '3-1 ']) {
    assert.deepEqual(acceptSheet('bonuses', defaults, [], { blankCode: '+2/1', taskCode }), {
      ok: false,
      reason: 'unknown_task',
    });
  }
  for (const blankCode of ['+2/7', '+5/1', 'x4/3', '+2', '']) {
    assert.deepEqual(acceptSheet('bonuses', defaults, [], { blankCode, taskCode: '3-1' }), {
      ok: false,
      reason: 'unknown_blank',
    });
  }
});

test('an empty bonus sheet spends its card and closes its task without points', () => {
  const sheets: Sheet[] = [{ blankCode: '+2/1', taskCode: '5-3', verdict: 'wrong' }];
  assert.deepEqual(score('bonuses', defaults, sheets), { tasks: [{ taskCode: '5-3', points: 0 }], total: 0 });
  assert.deepEqual(acceptSheet('bonuses', defaults, sheets, { blankCode: '+2/2', taskCode: '5-3' }), {
    ok: false,
    reason: 'task_already_submitted',
  });
  assert.deepEqual(acceptSheet('bonuses', defaults, sheets, { blankCode: '+2/1', taskCode: '5-4' }), {
    ok: false,
    reason: 'blank_already_used',
  });
});

test('jury sees how many cards of each bonus are left, unchecked sheets included', () => {
  const sheets: Sheet[] = [
    { blankCode: '+2/1', taskCode: '3-1', verdict: 'correct' },
    { blankCode: '+2/4', taskCode: '3-2', verdict: null },
    { blankCode: 'x4/2', taskCode: '5-1', verdict: 'wrong' },
  ];
  assert.deepEqual(bonusBalance(defaults, sheets), [
    { bonus: '+2', left: 4, total: 6 },
    { bonus: '+3', left: 4, total: 4 },
    { bonus: '+4', left: 2, total: 2 },
    { bonus: 'x2', left: 6, total: 6 },
    { bonus: 'x3', left: 4, total: 4 },
    { bonus: 'x4', left: 1, total: 2 },
  ]);
  const own = { bonuses: [{ operation: 'add', value: 1, count: 3 }] } as const;
  assert.deepEqual(bonusBalance(own, [{ blankCode: '+1/3', taskCode: '4-4', verdict: null }]), [
    { bonus: '+1', left: 2, total: 3 },
  ]);
});

test('an author bonus set needs known operations, small positive integers and distinct kinds', () => {
  assert.equal(isBonusSet(DEFAULT_BONUSES), true);
  assert.equal(isBonusSet([{ operation: 'multiply', value: 100, count: 100 }]), true);
  const add = (value: unknown, count: unknown) => ({ operation: 'add', value, count });
  const invalid: unknown[] = [
    undefined,
    'x2',
    [],
    Array.from({ length: 21 }, (_, index) => add(index + 1, 1)),
    [add(2, 6), add(2, 1)],
    [null],
    ['+2'],
    [{ operation: 'subtract', value: 2, count: 1 }],
    [add(0, 1)],
    [add(101, 1)],
    [add(1.5, 1)],
    [add(2, '6')],
    [add(2, 0)],
  ];
  for (const value of invalid) assert.equal(isBonusSet(value), false, JSON.stringify(value));
  assert.equal(isBonusSet(Array.from({ length: 20 }, (_, index) => add(index + 1, 1))), true);
});

test('bonus score never throws: unknown codes are skipped, a repeated task or card counts once in any order', () => {
  const sheets: Sheet[] = [
    { blankCode: '+2/2', taskCode: '3-1', verdict: 'correct' },
    { blankCode: '+2/1', taskCode: '3-1', verdict: 'correct' },
    { blankCode: '+2/1', taskCode: '3-1', verdict: null },
    { blankCode: 'x4/1', taskCode: '5-1', verdict: 'correct' },
    { blankCode: 'x4/1', taskCode: '5-2', verdict: 'correct' },
    { blankCode: '+9/1', taskCode: '4-1', verdict: 'correct' },
    { blankCode: '+2/3', taskCode: '6-1', verdict: 'correct' },
  ];
  const expected = {
    tasks: [
      { taskCode: '3-1', points: 5 },
      { taskCode: '5-1', points: 20 },
      { taskCode: '5-2', points: 0 },
    ],
    total: 25,
  };
  for (const order of permutations(sheets)) assert.deepEqual(score('bonuses', defaults, order), expected);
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
