import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { handPaths, renderBridgeConfig } from '../src/handfiles.js';
import { testConfig, tmp } from './helpers.js';

// …/plugins/mcpl-bridge of an installed mcpl-cc-bridge (bun runs it).
const BRIDGE = process.env.MCPL_BRIDGE_DIR ?? '';
const skip = existsSync(join(BRIDGE, 'src/mcpl-host.ts')) ? false : 'set MCPL_BRIDGE_DIR to run against the real bridge';
const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

async function delivered(expected: number, change: (matrix: Record<string, unknown>) => void = () => {}, homeThread?: string) {
  const dir = tmp();
  const cfg = testConfig(dir, { matrixMcpBin: join(fixtures, 'thread-server.mjs') });
  const bridge = renderBridgeConfig(cfg, '!home:test', handPaths(cfg.handsDir, 'cc-scout'), homeThread) as { servers: { matrix: Record<string, unknown> } };
  change(bridge.servers.matrix);
  const file = join(dir, 'bridge.json');
  writeFileSync(file, JSON.stringify(bridge));
  const { stdout } = await promisify(execFile)('bun', ['run', join(fixtures, 'bridge-run.ts'), BRIDGE, file, String(expected)]);
  return JSON.parse(stdout) as { text: string; channel_id: string; channel: string }[];
}

test('the bridge, configured by the spawner, delivers the home room and a thread registered later', { skip }, async () => {
  assert.deepEqual(await delivered(3), [
    { text: 'main', channel_id: 'matrix:!home:test', channel: 'Team' },
    { text: 'threaded', channel_id: 'matrix:!home:test/thread:$root', channel: 'Team › Deploy?' },
    { text: 'chatter', channel_id: 'matrix:!home:test/thread:$root', channel: 'Team › Deploy?' },
  ]);
});

test('with openChannelsOnly the bridge would drop the thread: why the spawner does not set it for a home room', { skip }, async () => {
  const got = await delivered(1, (matrix) => { matrix.openChannelsOnly = true; });
  assert.deepEqual(got.map((m) => m.text), ['main']);
});

const withOther = (matrix: Record<string, unknown>) => { (matrix.transport as { env: Record<string, string> }).env.OTHER_THREAD = '1'; };

test('a home thread: only its messages are delivered, not the main timeline or another thread, mentions included', { skip }, async () => {
  assert.deepEqual((await delivered(3, withOther, '$root')).map((m) => [m.text, m.channel_id]), [
    ['threaded', 'matrix:!home:test/thread:$root'], ['chatter', 'matrix:!home:test/thread:$root'], ['last', 'matrix:!home:test/thread:$root'],
  ]);
  assert.deepEqual((await delivered(6, withOther)).map((m) => m.text), ['main', 'threaded', 'chatter', 'elsewhere', 'main again', 'last'], 'a home room: all of it');
});
