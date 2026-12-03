import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityRating, tournamentRating } from '@sapientum/game-rules';

test('activity rating follows the tournament regulations example with a shared second place', () => {
  const results = [
    { teamId: 'D', points: 97 },
    { teamId: 'B', points: 105 },
    { teamId: 'A', points: 120 },
    { teamId: 'C', points: 105 },
  ];
  assert.deepEqual(activityRating(results), [
    { teamId: 'A', points: 120, place: 1, rating: 100 },
    { teamId: 'B', points: 105, place: 2, rating: 98 },
    { teamId: 'C', points: 105, place: 2, rating: 98 },
    { teamId: 'D', points: 97, place: 4, rating: 94 },
  ]);
  assert.deepEqual(activityRating([]), []);
});

test('activity rating drops by two per place and never goes below zero, negative points included', () => {
  const results = Array.from({ length: 53 }, (_, index) => ({ teamId: `t${index + 1}`, points: 60 - index }));
  const rating = activityRating(results);
  assert.deepEqual(
    [0, 49, 50, 51, 52].map((index) => [rating[index]?.place, rating[index]?.rating]),
    [
      [1, 100],
      [50, 2],
      [51, 0],
      [52, 0],
      [53, 0],
    ],
  );
  assert.equal(rating[52]?.points, 8);
  const all = activityRating([
    { teamId: 'x', points: -3 },
    { teamId: 'y', points: 0 },
    { teamId: 'z', points: 0 },
  ]);
  assert.deepEqual(
    all.map(({ teamId, place, rating }) => [teamId, place, rating]),
    [
      ['y', 1, 100],
      ['z', 1, 100],
      ['x', 3, 96],
    ],
  );
});

test('three teams sharing a place keep it and the next team takes the place after all of them', () => {
  assert.deepEqual(
    activityRating([
      { teamId: 'A', points: 90 },
      { teamId: 'B', points: 90 },
      { teamId: 'C', points: 90 },
      { teamId: 'D', points: 80 },
    ]).map(({ teamId, place, rating }) => [teamId, place, rating]),
    [
      ['A', 1, 100],
      ['B', 1, 100],
      ['C', 1, 100],
      ['D', 4, 94],
    ],
  );
  assert.deepEqual(
    tournamentRating([
      { teamId: 'A', ratings: [98] },
      { teamId: 'B', ratings: [98] },
      { teamId: 'C', ratings: [98] },
      { teamId: 'D', ratings: [90] },
    ]).map(({ teamId, place }) => [teamId, place]),
    [
      ['A', 1],
      ['B', 1],
      ['C', 1],
      ['D', 4],
    ],
  );
});

test('tournament rating is the sum of activity ratings and equal sums share the upper place', () => {
  assert.deepEqual(
    tournamentRating([
      { teamId: 'A', ratings: [100, 94] },
      { teamId: 'B', ratings: [98, 98] },
      { teamId: 'C', ratings: [94, 100] },
      { teamId: 'D', ratings: [] },
    ]),
    [
      { teamId: 'B', rating: 196, place: 1 },
      { teamId: 'A', rating: 194, place: 2 },
      { teamId: 'C', rating: 194, place: 2 },
      { teamId: 'D', rating: 0, place: 4 },
    ],
  );
});
