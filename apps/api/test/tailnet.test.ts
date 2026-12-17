// runner: unit
/**
 * tailnet.ts: the `tailscale status --json` parser. no daemon, no
 * network -- the fixtures are the shapes tailscaled actually
 * prints. what is pinned here:
 *  - a Running node with an ip is up, with its peers parsed.
 *  - anything else (NeedsLogin, a missing ip, unparseable json)
 *    is down, with a detail that names the fix.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTailnetStatusJson } from '../src/tailnet.js';

test('a Running node with peers is up', () => {
  const status = parseTailnetStatusJson(
    JSON.stringify({
      Version: '1.106.4',
      BackendState: 'Running',
      TailscaleIPs: ['100.64.0.99'],
      Self: { HostName: 'wopr', TailscaleIPs: ['100.64.0.99'], Online: true },
      Peer: {
        'node-laptop': {
          HostName: 'laptop-main',
          TailscaleIPs: ['100.64.0.50'],
          Online: true,
          LastSeen: '2026-12-07T03:00:00Z',
        },
        'node-desktop': {
          HostName: 'desktop-main',
          TailscaleIPs: ['100.64.0.15'],
          Online: false,
          LastSeen: '2026-12-06T10:00:00Z',
        },
      },
    }),
  );
  assert.equal(status.up, true);
  assert.equal(status.selfIp, '100.64.0.99');
  assert.equal(status.peers.length, 2);
  const laptop = status.peers.find((p) => p.hostname === 'laptop-main');
  assert.equal(laptop?.tailnetIp, '100.64.0.50');
  assert.equal(laptop?.online, true);
  assert.equal(laptop?.lastSeenMs, Date.parse('2026-12-07T03:00:00Z'));
  assert.equal(status.peers.find((p) => p.hostname === 'desktop-main')?.online, false);
});

test('a node that is not logged in is down with the fix named', () => {
  const status = parseTailnetStatusJson(
    JSON.stringify({ Version: '1.106.4', BackendState: 'NeedsLogin', TailscaleIPs: [], Peer: {} }),
  );
  assert.equal(status.up, false);
  assert.equal(status.selfIp, null);
  assert.match(status.detail, /TAILSCALE_AUTHKEY/);
});

test('unparseable json is down, never a throw', () => {
  const status = parseTailnetStatusJson('not json at all');
  assert.equal(status.up, false);
  assert.match(status.detail, /unparseable/);
});
