import {
  REVIEW_FILTER_LIMITS,
  REVIEW_TEAM_SHEETS_LIMIT,
  REVIEW_VERDICTS,
  type ReviewVerdict,
} from '@sapientum/contracts/reviews';
import { ReviewError } from './review-error.js';
import { requireReviewId } from './review-item.js';

export interface ReviewFilter {
  readonly activityId: string | null;
  readonly teamIds: readonly string[];
  readonly taskCodes: readonly string[];
}

function list(value: unknown, field: keyof typeof REVIEW_FILTER_LIMITS): readonly string[] {
  if (value === undefined || value === null) return [];
  const limit = REVIEW_FILTER_LIMITS[field];
  if (!Array.isArray(value) || value.length > limit) {
    throw new ReviewError('INVALID_INPUT', `${field} must be an array of at most ${limit} identifiers.`);
  }
  for (const item of value) requireReviewId(item);
  return Object.freeze([...new Set(value as string[])]);
}

export function parseReviewFilter(input: { activityId: unknown; teamIds: unknown; taskCodes: unknown }): ReviewFilter {
  const activityId = input.activityId ?? null;
  if (activityId !== null) requireReviewId(activityId);
  return Object.freeze({
    activityId,
    teamIds: list(input.teamIds, 'teamIds'),
    taskCodes: list(input.taskCodes, 'taskCodes'),
  });
}

export function parseReviewVerdict(value: unknown): ReviewVerdict {
  const verdict = REVIEW_VERDICTS.find((known) => known === value);
  if (!verdict) throw new ReviewError('INVALID_INPUT', 'verdict must be correct or wrong.');
  return verdict;
}

export function parseReviewPage(input: { limit: string | null; after: string | null }) {
  const limit = input.limit === null ? 50 : Number(input.limit);
  if ((input.limit !== null && !/^[1-9]\d{0,2}$/.test(input.limit)) || limit > 100) {
    throw new ReviewError('INVALID_INPUT', 'limit must be an integer from 1 to 100.');
  }
  if (input.after !== null) requireReviewId(input.after);
  return { limit, after: input.after };
}

export function requireTeamSheetsLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > REVIEW_TEAM_SHEETS_LIMIT) {
    throw new ReviewError('INVALID_INPUT', `limit must be an integer from 1 to ${REVIEW_TEAM_SHEETS_LIMIT}.`);
  }
  return limit;
}
