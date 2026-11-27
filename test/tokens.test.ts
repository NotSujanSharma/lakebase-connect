import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LakebaseCredentials, REFRESH_MARGIN_MS } from '../src/lakebase';
import { CachedToken, jwtExpiry, parseTimestamp, refreshTime } from '../src/tokenCache';
import { fakeJwt } from './helpers';

const MIN = 60_000;

test('refreshTime is 10 minutes before expiry for a one-hour token', () => {
  assert.equal(refreshTime(0, 60 * MIN, REFRESH_MARGIN_MS), 50 * MIN);
});

test('refreshTime never refreshes later than halfway for short-lived tokens', () => {
  assert.equal(refreshTime(0, 8 * MIN, REFRESH_MARGIN_MS), 4 * MIN);
});

test('CachedToken reuses a token until its refresh time, then fetches again', async () => {
  let now = 0;
  let calls = 0;
  const cache = new CachedToken(async () => ({ token: `t${++calls}`, expiresAt: now + 60 * MIN }), 5 * MIN, () => now);
  assert.equal(await cache.get(), 't1');
  now = 54 * MIN;
  assert.equal(await cache.get(), 't1');
  now = 55 * MIN;
  assert.equal(await cache.get(), 't2');
  assert.equal(await cache.get(true), 't3');
});

test('CachedToken shares one fetch between concurrent callers', async () => {
  let calls = 0;
  const cache = new CachedToken(async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 5));
    return { token: 'x', expiresAt: Date.now() + 60 * MIN };
  });
  await Promise.all([cache.get(), cache.get(), cache.get()]);
  assert.equal(calls, 1);
});

test('jwtExpiry and parseTimestamp', () => {
  assert.equal(jwtExpiry(fakeJwt(1_700_000_000)), 1_700_000_000_000);
  assert.equal(jwtExpiry('not-a-jwt'), undefined);
  assert.equal(parseTimestamp('2026-01-02T03:04:05.123456789Z'), Date.UTC(2026, 0, 2, 3, 4, 5, 123));
  assert.equal(parseTimestamp('2026-01-02T03:04:05Z'), Date.UTC(2026, 0, 2, 3, 4, 5));
  assert.equal(parseTimestamp(''), undefined);
});

/** Fake clock and timers for the credential manager. */
function fakeTimers() {
  let now = 0;
  const timers: Array<{ at: number; fn: () => void; disposed: boolean }> = [];
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      const t = { at: now + ms, fn, disposed: false };
      timers.push(t);
      return { dispose: () => (t.disposed = true) };
    },
    pending: () => timers.filter((t) => !t.disposed),
    async advance(to: number) {
      now = to;
      for (const t of timers) {
        if (!t.disposed && t.at <= now) {
          t.disposed = true;
          t.fn();
        }
      }
      await new Promise((r) => setImmediate(r));
    },
  };
}

test('LakebaseCredentials caches in memory and refreshes 10 minutes before expiry', async () => {
  const clock = fakeTimers();
  let n = 0;
  const source = { connectionId: 'c1', generate: async () => ({ token: `tok${++n}`, expiresAt: clock.now() + 60 * MIN }) };
  const creds = new LakebaseCredentials({ now: clock.now, setTimer: clock.setTimer });

  const first = await creds.get(source);
  assert.equal(first.token, 'tok1');
  assert.equal(first.refreshAt, 50 * MIN);
  await clock.advance(49 * MIN);
  assert.equal((await creds.get(source)).token, 'tok1');
  await clock.advance(50 * MIN);
  assert.equal((await creds.get(source)).token, 'tok2');
});

test('keepFresh refreshes in the background without anyone asking', async () => {
  const clock = fakeTimers();
  let n = 0;
  const refreshed: string[] = [];
  const source = { connectionId: 'c1', generate: async () => ({ token: `tok${++n}`, expiresAt: clock.now() + 60 * MIN }) };
  const creds = new LakebaseCredentials({ now: clock.now, setTimer: clock.setTimer, onRefreshed: (_id, c) => refreshed.push(c.token) });

  await creds.get(source);
  creds.keepFresh(source);
  assert.equal(clock.pending().length, 1);
  assert.equal(clock.pending()[0].at, 50 * MIN);

  await clock.advance(50 * MIN);
  assert.deepEqual(refreshed, ['tok2']);
  assert.equal(creds.peek('c1')?.token, 'tok2');
  // The next refresh is scheduled 50 minutes after the second token was issued.
  assert.equal(clock.pending()[0].at, 100 * MIN);

  // A long session: several hours of refreshes with no gaps.
  for (let hour = 1; hour <= 5; hour++) {
    await clock.advance((50 + hour * 50) * MIN);
  }
  assert.equal(refreshed.length, 6);

  creds.stopKeepingFresh('c1');
  assert.equal(clock.pending().length, 0);
});

test('a failed background refresh is retried while the old credential is still valid', async () => {
  const clock = fakeTimers();
  let fail = false;
  let n = 0;
  const failures: unknown[] = [];
  const source = {
    connectionId: 'c1',
    generate: async () => {
      if (fail) {
        throw new Error('network down');
      }
      return { token: `tok${++n}`, expiresAt: clock.now() + 60 * MIN };
    },
  };
  const creds = new LakebaseCredentials({ now: clock.now, setTimer: clock.setTimer, onRefreshFailed: (_id, e) => failures.push(e) });
  await creds.get(source);
  creds.keepFresh(source);
  fail = true;
  await clock.advance(50 * MIN);
  assert.equal(failures.length, 1);
  assert.equal(clock.pending()[0].at, 51 * MIN);
  fail = false;
  await clock.advance(51 * MIN);
  assert.equal(creds.peek('c1')?.token, 'tok2');
});

test('forget drops the credential so the next use fetches a new one', async () => {
  let n = 0;
  const source = { connectionId: 'c1', generate: async () => ({ token: `tok${++n}`, expiresAt: Date.now() + 60 * MIN }) };
  const creds = new LakebaseCredentials();
  await creds.get(source);
  creds.invalidate('c1');
  assert.equal((await creds.get(source)).token, 'tok2');
  creds.dispose();
});
