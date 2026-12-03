import type { ActivityStandingDto, TournamentStandingDto } from '@sapientum/contracts/results';
import { activityRating, tournamentRating, type GameType, type TaskScore } from '@sapientum/game-rules';

export interface PlayingTeam {
  readonly id: string;
  readonly name: string;
  readonly organization: string;
}

export interface StoredScore {
  readonly activityId: string;
  readonly teamId: string;
  readonly points: number;
  readonly tasks: readonly TaskScore[];
}

export interface ScoredActivity {
  readonly id: string;
  readonly type: GameType;
  readonly finished: boolean;
  readonly scores: readonly StoredScore[];
}

export function activityStandings(teams: readonly PlayingTeam[], activity: ScoredActivity): ActivityStandingDto[] {
  const scores = new Map(activity.scores.map((score) => [score.teamId, score]));
  const byId = new Map(teams.map((team) => [team.id, team]));
  const places = activityRating(teams.map((team) => ({ teamId: team.id, points: scores.get(team.id)?.points ?? 0 })));
  return places.map(({ teamId, points, place, rating }) => ({
    place,
    teamId,
    name: byId.get(teamId)!.name,
    organization: byId.get(teamId)!.organization,
    points,
    rating: activity.finished ? rating : null,
    tasks: scores.get(teamId)?.tasks ?? [],
  }));
}

export function tournamentStandings(
  teams: readonly PlayingTeam[],
  finished: readonly ScoredActivity[],
): TournamentStandingDto[] {
  const ratings = finished.map(
    (activity) => new Map(activityStandings(teams, activity).map((standing) => [standing.teamId, standing.rating!])),
  );
  const byId = new Map(teams.map((team) => [team.id, team]));
  const domino = dominoTasks(finished);
  const entries = teams.map((team) => ({
    teamId: team.id,
    ratings: ratings.map((activity) => activity.get(team.id)!),
    domino: [...(domino.get(team.id) ?? [])].map(([taskCode, points]) => ({ taskCode, points })),
  }));
  return tournamentRating(entries).map(({ teamId, rating, place }) => ({
    place,
    teamId,
    name: byId.get(teamId)!.name,
    organization: byId.get(teamId)!.organization,
    rating,
    activities: finished.map((activity, index) => ({ activityId: activity.id, rating: ratings[index]!.get(teamId)! })),
  }));
}

function dominoTasks(activities: readonly ScoredActivity[]): Map<string, Map<string, number>> {
  const byTeam = new Map<string, Map<string, number>>();
  for (const activity of activities) {
    if (activity.type !== 'domino') continue;
    for (const score of activity.scores) {
      const points = byTeam.get(score.teamId) ?? new Map<string, number>();
      byTeam.set(score.teamId, points);
      for (const task of score.tasks) points.set(task.taskCode, (points.get(task.taskCode) ?? 0) + task.points);
    }
  }
  return byTeam;
}
