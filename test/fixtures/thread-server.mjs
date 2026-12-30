#!/usr/bin/env node
/** A minimal MCPL server over stdio that presents a room and, later, a thread in it, as matrix-mcp does. */
import { createInterface } from 'node:readline';

const ROOM = 'matrix:!home:test';
const THREAD = `${ROOM}/thread:$root`;
const OTHER = `${ROOM}/thread:$other`;
let next = 100;
const waiting = new Map();
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const request = (method, params) => new Promise((resolve) => {
  waiting.set(++next, resolve);
  send({ id: next, method, params });
});
const channel = (id, label, extra = {}) => ({ id, type: 'matrix', label, direction: 'bidirectional', address: { roomId: '!home:test' }, ...extra });
const message = (channelId, text, tags) => ({
  channelId, messageId: `$${text}`, author: { id: '@mk:test', name: 'Misha' }, timestamp: new Date().toISOString(),
  content: [{ type: 'text', text }], tags,
});
const uses = ['channels.register', 'channels.lifecycle', 'channels.incoming', 'channels.publish'];
const mcpl = {
  version: '0.5',
  channels: { register: true, lifecycle: true, incoming: true, publish: true },
  featureSets: { 'matrix.messaging': { description: 'rooms and threads', uses } },
};

async function play() {
  await request('channels/register', { channels: [channel(ROOM, 'Team')] });
  await request('channels/changed', { added: [channel(THREAD, 'Team › Deploy?', { initiallyOpen: true })] });
  await request('channels/incoming', {
    messages: [
      message(ROOM, 'main', ['chat:addressed', 'chat:mention']),
      message(THREAD, 'threaded', ['chat:addressed', 'chat:mention', 'chat:thread']),
      message(THREAD, 'chatter', ['chat:ambient', 'chat:thread']),
    ],
  });
  if (!process.env.OTHER_THREAD) return;
  await request('channels/changed', { added: [channel(OTHER, 'Team › Lunch?', { initiallyOpen: true })] });
  await request('channels/incoming', {
    messages: [
      message(OTHER, 'elsewhere', ['chat:addressed', 'chat:mention', 'chat:thread']),
      message(ROOM, 'main again', ['chat:ambient']),
      message(THREAD, 'last', ['chat:ambient', 'chat:thread']),
    ],
  });
}

const answers = {
  initialize: () => ({ protocolVersion: '2024-11-05', capabilities: { tools: {}, experimental: { mcpl } }, serverInfo: { name: 'threads', version: '0' } }),
  'featureSets/update': () => ({ accepted: true }),
  'tools/list': () => ({ tools: [] }),
  'mcpl/manifest': () => mcpl,
  'channels/open': (params) => ({ channel: channel(params.channelId, params.channelId) }),
};

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, method, params, result, error } = JSON.parse(line);
  if (method === undefined) {
    waiting.get(id)?.({ result, error });
  } else if (id !== undefined) {
    const answer = answers[method];
    send(answer ? { id, result: answer(params) } : { id, error: { code: -32601, message: method } });
    if (method === 'featureSets/update') void play();
  }
}
