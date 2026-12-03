export const REVIEW_VERDICTS = ['correct', 'wrong'] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export const REVIEW_FILTER_LIMITS = { teamIds: 200, taskCodes: 100 } as const;
export const REVIEW_LEASE_MINUTES = 5;

export interface ReviewFilterRequest {
  teamIds?: readonly string[];
  taskCodes?: readonly string[];
}

export interface ReviewVerdictRequest extends ReviewFilterRequest {
  verdict: ReviewVerdict;
}

export interface ReviewRevokeRequest {
  reviewerId: string;
}

export interface ReviewCardDto {
  readonly sheetId: string;
  readonly blankCode: string;
  readonly taskCode: string;
  readonly statement: string;
  readonly answer: string;
  readonly photoUrl: string;
  readonly leaseExpiresAt: string;
}

export interface ReviewNextResponse {
  readonly card: ReviewCardDto | null;
}

export interface ReviewRevocationDto {
  readonly sheetId: string;
  readonly reviewerId: string;
  readonly revokedBy: string;
  readonly revokedAt: string;
}

export interface CheckedReviewDto {
  readonly sheetId: string;
  readonly blankCode: string;
  readonly taskCode: string;
  readonly reviewerId: string;
  readonly verdict: ReviewVerdict;
  readonly checkedAt: string;
}

export interface StalledReviewDto {
  readonly sheetId: string;
  readonly blankCode: string;
  readonly taskCode: string;
  readonly reviewerId: string;
  readonly leaseExpiresAt: string;
}

export interface ReviewPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export interface TeamSheetVerdictDto {
  readonly blankCode: string;
  readonly taskCode: string;
  readonly verdict: ReviewVerdict | null;
}
