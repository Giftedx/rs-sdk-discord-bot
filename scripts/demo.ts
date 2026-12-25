// Shows how the bot checks its own AI. Three invented requests go through the check that the live bot uses.
// It needs Bun only: no packages, no game, no Discord and no model call.
import type { InstructionResult } from '../src/agent/loop';
import type { RunningInstruction } from '../src/bot/guild-context';
import { judgeRequest } from '../src/bot/request-outcome';
import type { QuestState } from '../src/shared/quest-log';

const LOGS = 'Chop 20 oak logs near Draynor, then stop.';
const cases = [
  { request: LOGS, says: 'Done. I chopped 20 oak logs.', gained: { 'Oak logs': 20 } },
  { request: LOGS, says: 'Done. I chopped 20 oak logs.', gained: { 'Oak logs': 12 } },
  { request: 'Finish the Demon Slayer quest.', says: 'Done. The quest is finished.', gained: {} },
];
/** The quest list of the invented game: started, not finished. */
const quests = { count: () => 0, state: (): QuestState => 'started' };
const MARK = { yes: '✓', no: '✗', unknown: '–' };
const RESULT: Partial<Record<string, string>> = { unverified: 'Unverified', unsuccessful: 'Unsuccessful' };

for (const c of cases) {
  const said = { finishStatus: 'done', summary: c.says } as InstructionResult;
  const seen = { gainedItems: c.gained, bank: {} } as unknown as RunningInstruction;
  const { correction, proof } = judgeRequest(c.request, seen, null, null, quests, said);
  console.log([
    `Player  ${c.request}`,
    `AI      ${c.says}`,
    ...proof.map((p, i) => `${i ? '    ' : 'Game'}    ${MARK[p.state]} ${p.text}`),
    `Result  ${correction ? RESULT[correction.finishStatus ?? ''] : proof.every(p => p.state === 'yes') ? 'Proven' : 'Done'}`,
    '',
  ].join('\n'));
}
