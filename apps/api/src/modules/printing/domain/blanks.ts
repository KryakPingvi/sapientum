import type { PublicActivityDto } from '@sapientum/contracts/activities';
import type { PrintedBlankDto } from '@sapientum/contracts/printing';
import type { PlayingTeamDto } from '@sapientum/contracts/teams';
import type { PrintedBlank } from '@sapientum/game-rules';

export function teamBlanks(
  tournamentId: string,
  activity: PublicActivityDto,
  set: readonly PrintedBlank[],
  teams: readonly PlayingTeamDto[],
): PrintedBlankDto[] {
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
