export interface ActivityResult {
  readonly teamId: string;
  readonly points: number;
}

export interface ActivityPlace extends ActivityResult {
  readonly place: number;
  readonly rating: number;
}

export interface TournamentEntry {
  readonly teamId: string;
  readonly ratings: readonly number[];
}

export interface TournamentPlace {
  readonly teamId: string;
  readonly rating: number;
  readonly place: number;
}

const FIRST_PLACE_RATING = 100;
const RATING_STEP = 2;

export function activityRating(results: readonly ActivityResult[]): ActivityPlace[] {
  return ranked(results, (a, b) => b.points - a.points).map(({ item, place }) => ({
    ...item,
    place,
    rating: Math.max(0, FIRST_PLACE_RATING - RATING_STEP * (place - 1)),
  }));
}

export function tournamentRating(entries: readonly TournamentEntry[]): TournamentPlace[] {
  const totals = entries.map((entry) => ({ teamId: entry.teamId, rating: sum(entry.ratings) }));
  return ranked(totals, (a, b) => b.rating - a.rating).map(({ item, place }) => ({ ...item, place }));
}

function ranked<T>(items: readonly T[], compare: (a: T, b: T) => number): { item: T; place: number }[] {
  const sorted = [...items].sort(compare);
  const places: { item: T; place: number }[] = [];
  sorted.forEach((item, index) => {
    const above = places[index - 1];
    places.push({ item, place: above && compare(above.item, item) === 0 ? above.place : index + 1 });
  });
  return places;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}
