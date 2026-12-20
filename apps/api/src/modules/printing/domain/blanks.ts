import type { ActivityType, PublicActivityDto } from '@sapientum/contracts/activities';
import type { PrintedBlankDto } from '@sapientum/contracts/printing';
import type { PlayingTeamDto } from '@sapientum/contracts/teams';
import { blankCodes, dominoAttempts, taskCodes, type GameConfig } from '@sapientum/game-rules';

function blankSet(type: ActivityType, config: GameConfig) {
  const codes = blankCodes(type, config);
  if (type === 'bonuses') return codes.map((blankCode) => ({ blankCode, taskCode: null }));
  return taskCodes(type).flatMap((taskCode) => {
    const attempts = type === 'domino' ? dominoAttempts(taskCode) : codes;
    return attempts.map((blankCode) => ({ blankCode, taskCode }));
  });
}

export function teamBlanks(
  tournamentId: string,
  activity: PublicActivityDto,
  config: GameConfig,
  teams: readonly PlayingTeamDto[],
): PrintedBlankDto[] {
  const set = blankSet(activity.type, config);
  return teams.flatMap(({ id: teamId, name: teamName }) =>
    set.map(({ blankCode, taskCode }, index) => {
      const number = index + 1;
      const qr = JSON.stringify(['sap1', tournamentId, activity.id, teamId, blankCode, taskCode, number]).replace(
        /[^\x20-\x7e]/g,
        (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
      );
      return { teamId, teamName, number, blankCode, taskCode, qr };
    }),
  );
}
