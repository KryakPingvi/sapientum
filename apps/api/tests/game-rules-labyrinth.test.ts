import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptSheet, blankCodes, score, taskCodes, type Sheet } from '@sapientum/game-rules';

const none = {};
const sheet = (taskCode: string, verdict: Sheet['verdict']): Sheet => ({ blankCode: 'answer', taskCode, verdict });
const column = (letter: string, verdict: Sheet['verdict'] = 'correct') =>
  ['1', '2', '3', '4', '5'].map((number) => sheet(letter + number, verdict));
const row = (number: string, verdict: Sheet['verdict'] = 'correct') =>
  [...'ABCDE'].map((letter) => sheet(letter + number, verdict));

test('labyrinth offers the crosses board: 25 cells A1 to E5, one answer blank, each cell accepted once', () => {
  assert.deepEqual(taskCodes('labyrinth'), taskCodes('crosses'));
  assert.deepEqual(blankCodes('labyrinth', none), ['answer']);
  assert.deepEqual(acceptSheet('labyrinth', none, [], { blankCode: 'answer', taskCode: 'F1' }), {
    ok: false,
    reason: 'unknown_task',
  });
  assert.deepEqual(acceptSheet('labyrinth', none, [sheet('C3', 'wrong')], { blankCode: 'answer', taskCode: 'C3' }), {
    ok: false,
    reason: 'task_already_submitted',
  });
  assert.deepEqual(acceptSheet('labyrinth', none, [sheet('C3', 'wrong')], { blankCode: 'answer', taskCode: 'C4' }), {
    ok: true,
  });
});

test('labyrinth cells score like crosses and a fully correct column or row adds 10 once', () => {
  const crossesScore = score('crosses', none, column('A'));
  assert.deepEqual(score('labyrinth', none, column('A')), { ...crossesScore, extra: 10, total: 13 + 10 });
  assert.equal(score('labyrinth', none, row('3')).total, 13 + 10);
  assert.equal(score('labyrinth', none, [...column('A'), ...column('A')]).total, 23);
  const cross = [...column('C'), ...row('3').filter((item) => item.taskCode !== 'C3')];
  assert.deepEqual(score('labyrinth', none, cross).extra, 20);
});

test('a labyrinth line gives nothing while one of its cells is wrong, unchecked or missing, and a wrong answer is 0', () => {
  for (const last of [sheet('A5', 'wrong'), sheet('A5', null)]) {
    const scored = score('labyrinth', none, [...column('A').slice(0, 4), last]);
    assert.equal(scored.extra, 0);
    assert.equal(scored.total, 2 + 3 + 3 + 2);
  }
  assert.equal(score('labyrinth', none, column('A').slice(0, 4)).extra, 0);
  assert.deepEqual(score('labyrinth', none, [sheet('C3', 'wrong')]), {
    tasks: [{ taskCode: 'C3', points: 0 }],
    extra: 0,
    total: 0,
  });
});

test('a fully solved labyrinth adds 10 for each of 5 columns and 5 rows to the crosses board total', () => {
  const board = taskCodes('labyrinth').map((cell) => sheet(cell, 'correct'));
  assert.equal(score('crosses', none, board).total, 105);
  assert.deepEqual([score('labyrinth', none, board).extra, score('labyrinth', none, board).total], [100, 205]);
  assert.equal(score('labyrinth', none, [...board].reverse()).total, 205);
});
