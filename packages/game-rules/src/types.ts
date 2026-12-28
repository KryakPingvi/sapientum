export type Verdict = 'correct' | 'wrong';

export interface SheetDraft {
  readonly blankCode: string;
  readonly taskCode: string;
}

export interface Sheet extends SheetDraft {
  readonly verdict: Verdict | null;
}

export type RejectReason =
  | 'unknown_task'
  | 'unknown_blank'
  | 'task_already_submitted'
  | 'blank_already_used'
  | 'task_already_solved'
  | 'no_attempts_left'
  | 'consecutive_attempt'
  | 'wrong_attempt_blank';

export interface PrintedBlank {
  readonly blankCode: string;
  readonly taskCode: string | null;
}

export type Acceptance = { readonly ok: true } | { readonly ok: false; readonly reason: RejectReason };

export interface TaskScore {
  readonly taskCode: string;
  readonly points: number;
}

export interface Score {
  readonly tasks: readonly TaskScore[];
  readonly extra?: number;
  readonly total: number;
}

export interface BonusSet {
  readonly operation: 'add' | 'multiply';
  readonly value: number;
  readonly count: number;
}

export interface GameConfig {
  readonly bonuses?: readonly BonusSet[];
}

export interface GameRules {
  taskCodes(): readonly string[];
  blankCodes(config: GameConfig): readonly string[];
  printedBlanks(config: GameConfig): readonly PrintedBlank[];
  accept(previous: readonly Sheet[], next: SheetDraft): Acceptance;
  score(config: GameConfig, sheets: readonly Sheet[]): readonly TaskScore[];
  extra?(sheets: readonly Sheet[]): number;
}

export const accepted: Acceptance = { ok: true };

export function rejected(reason: RejectReason): Acceptance {
  return { ok: false, reason };
}
