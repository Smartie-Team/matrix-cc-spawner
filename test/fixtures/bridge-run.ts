/** Run with bun: a hand's own bridge config on the real mcpl-cc-bridge; prints what the hand would be given. */
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const [bridgeDir, config, expected] = process.argv.slice(2);
const { McplServerHandle } = await import(`${bridgeDir}/src/mcpl-host.ts`);
const server = JSON.parse(readFileSync(config, 'utf8')).servers.matrix;
const got: { text: string; channel_id: string; channel: string }[] = [];
const handle = new McplServerHandle('matrix', server, {
  deliver: (m: { text: string; meta: Record<string, string> }) => got.push({ text: m.text, channel_id: m.meta.channel_id, channel: m.meta.channel }),
  toolsChanged() {},
  log: (line: string) => console.error(line),
});
handle.start();
for (let i = 0; i < 100 && got.length < Number(expected); i++) await sleep(50);
await sleep(300); // Anything more than expected would arrive now.
console.log(JSON.stringify(got));
process.exit(0);
