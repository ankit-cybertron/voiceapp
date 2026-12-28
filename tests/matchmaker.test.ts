import { describe, expect, it } from 'vitest';
import { Matchmaker, bucketOnline } from '../worker/matchmaker';

const T0 = 1_700_000_000_000;

describe('FIFO pairing', () => {
  it('pairs the two longest-waiting sessions first', () => {
    const mm = new Matchmaker();
    mm.enqueue('a', T0);
    mm.enqueue('b', T0 + 1);
    mm.enqueue('c', T0 + 2);
    mm.enqueue('d', T0 + 3);

    expect(mm.tryMatch(T0 + 4)).toEqual({ a: 'a', b: 'b' });
    expect(mm.tryMatch(T0 + 5)).toEqual({ a: 'c', b: 'd' });
    expect(mm.tryMatch(T0 + 6)).toBeNull();
    expect(mm.queueSize()).toBe(0);
  });

  it('returns null when fewer than two are waiting', () => {
    const mm = new Matchmaker();
    expect(mm.tryMatch(T0)).toBeNull();
    mm.enqueue('a', T0);
    expect(mm.tryMatch(T0 + 1)).toBeNull();
    expect(mm.isQueued('a')).toBe(true);
  });

  it('never matches a session with itself', () => {
    const mm = new Matchmaker();
    expect(mm.enqueue('a', T0)).toBe(true);
    // Duplicate joins are refused, so "a" can never occupy two slots.
    expect(mm.enqueue('a', T0 + 1)).toBe(false);
    expect(mm.queueSize()).toBe(1);
    expect(mm.tryMatch(T0 + 2)).toBeNull();
  });
});

describe('anti-rematch', () => {
  it('keeps a just-matched pair apart while a third person is available', () => {
    const mm = new Matchmaker({ recentPeerTtlMs: 60_000 });
    mm.enqueue('a', T0);
    mm.enqueue('b', T0 + 1);
    expect(mm.tryMatch(T0 + 2)).toEqual({ a: 'a', b: 'b' });

    // a presses next; c arrives. a must get c, not b again.
    mm.requeueAfterNext('a', 'b', T0 + 3);
    mm.enqueue('c', T0 + 4);
    const match = mm.tryMatch(T0 + 5);
    expect(match).not.toBeNull();
    expect([match?.a, match?.b].sort()).not.toEqual(['a', 'b']);
    expect([match?.a, match?.b]).toContain('c');
  });

  it('leaves an excluded pair waiting instead of rematching immediately', () => {
    const mm = new Matchmaker({ recentPeerTtlMs: 60_000 });
    mm.enqueue('a', T0);
    mm.enqueue('b', T0 + 1);
    mm.tryMatch(T0 + 2);
    mm.requeueAfterNext('a', 'b', T0 + 3);
    expect(mm.tryMatch(T0 + 4)).toBeNull();
    expect(mm.queueSize()).toBe(2);
  });

  it('allows the pair again after the recent-peer TTL expires', () => {
    const mm = new Matchmaker({ recentPeerTtlMs: 60_000 });
    mm.enqueue('a', T0);
    mm.enqueue('b', T0 + 1);
    mm.tryMatch(T0 + 2);
    mm.requeueAfterNext('a', 'b', T0 + 3);
    expect(mm.areRecent('a', 'b', T0 + 3)).toBe(true);
    expect(mm.tryMatch(T0 + 3 + 60_001)).toEqual({ a: 'b', b: 'a' });
    expect(mm.areRecent('a', 'b', T0 + 3 + 60_001)).toBe(true); // re-recorded
  });

  it('does not let an excluded head of queue block everyone else', () => {
    const mm = new Matchmaker({ recentPeerTtlMs: 60_000 });
    mm.recordRecent('a', 'b', T0);
    mm.enqueue('a', T0 + 1);
    mm.enqueue('b', T0 + 2);
    mm.enqueue('c', T0 + 3);
    // a cannot take b, so a takes c; b keeps waiting.
    expect(mm.tryMatch(T0 + 4)).toEqual({ a: 'a', b: 'c' });
    expect(mm.queueSnapshot().map((e) => e.id)).toEqual(['b']);
  });
});

describe('next / requeue priority', () => {
  it('puts the skipped peer ahead of normal waiters, requester at the back', () => {
    const mm = new Matchmaker({ recentPeerTtlMs: 60_000 });
    mm.enqueue('waiting', T0);
    mm.requeueAfterNext('requester', 'skipped', T0 + 1);
    expect(mm.queueSnapshot().map((e) => e.id)).toEqual(['skipped', 'waiting', 'requester']);
    expect(mm.queueSnapshot()[0].priority).toBe(true);
  });

  it('matches the skipped peer first when someone new arrives', () => {
    const mm = new Matchmaker({ recentPeerTtlMs: 60_000 });
    mm.enqueue('a', T0);
    mm.enqueue('b', T0 + 1);
    mm.tryMatch(T0 + 2);
    mm.requeueAfterNext('a', 'b', T0 + 3); // a skipped b
    mm.enqueue('c', T0 + 4);
    // b (priority) gets c; a keeps waiting rather than rematching b.
    expect(mm.tryMatch(T0 + 5)).toEqual({ a: 'b', b: 'c' });
    expect(mm.queueSnapshot().map((e) => e.id)).toEqual(['a']);
  });

  it('keeps FIFO order inside the priority lane', () => {
    const mm = new Matchmaker();
    mm.enqueue('normal', T0);
    mm.requeueAfterPeerLoss('first', T0 + 1);
    mm.requeueAfterPeerLoss('second', T0 + 2);
    expect(mm.queueSnapshot().map((e) => e.id)).toEqual(['first', 'second', 'normal']);
  });
});

describe('leave and disconnect', () => {
  it('leave removes only that session from the queue', () => {
    const mm = new Matchmaker();
    mm.enqueue('a', T0);
    mm.enqueue('b', T0 + 1);
    mm.enqueue('c', T0 + 2);
    expect(mm.leave('b')).toBe(true);
    expect(mm.leave('b')).toBe(false);
    expect(mm.tryMatch(T0 + 3)).toEqual({ a: 'a', b: 'c' });
  });

  it('disconnect removes presence and queue entry', () => {
    const mm = new Matchmaker();
    mm.connect('a');
    mm.connect('b');
    mm.enqueue('a', T0);
    mm.disconnect('a');
    expect(mm.onlineCount()).toBe(1);
    expect(mm.isQueued('a')).toBe(false);
    expect(mm.tryMatch(T0 + 1)).toBeNull();
  });
});

describe('report / block exclusion', () => {
  it('never rematches a blocked pair, even after the recent TTL', () => {
    const mm = new Matchmaker({ recentPeerTtlMs: 1_000 });
    mm.enqueue('a', T0);
    mm.enqueue('b', T0 + 1);
    mm.tryMatch(T0 + 2);
    mm.blockPair('a', 'b');
    mm.enqueue('a', T0 + 3);
    mm.enqueue('b', T0 + 4);
    expect(mm.isBlocked('a', 'b')).toBe(true);
    expect(mm.isBlocked('b', 'a')).toBe(true);
    expect(mm.tryMatch(T0 + 100_000)).toBeNull();
  });

  it('blockPair dequeues both sessions', () => {
    const mm = new Matchmaker();
    mm.enqueue('a', T0);
    mm.enqueue('b', T0 + 1);
    mm.enqueue('c', T0 + 2);
    mm.blockPair('a', 'b');
    expect(mm.queueSnapshot().map((e) => e.id)).toEqual(['c']);
  });

  it('a blocked pair does not stop either side matching other people', () => {
    const mm = new Matchmaker();
    mm.blockPair('a', 'b');
    mm.enqueue('a', T0);
    mm.enqueue('b', T0 + 1);
    mm.enqueue('c', T0 + 2);
    mm.enqueue('d', T0 + 3);
    expect(mm.tryMatch(T0 + 4)).toEqual({ a: 'a', b: 'c' });
    expect(mm.tryMatch(T0 + 5)).toEqual({ a: 'b', b: 'd' });
  });
});

describe('online count', () => {
  it('tracks connected sessions independently of the queue', () => {
    const mm = new Matchmaker();
    mm.connect('a');
    mm.connect('b');
    mm.connect('c');
    mm.enqueue('a', T0);
    expect(mm.onlineCount()).toBe(3);
    mm.disconnect('b');
    expect(mm.onlineCount()).toBe(2);
  });

  it('buckets counts coarsely as the pool grows', () => {
    expect(bucketOnline(0)).toBe(0);
    expect(bucketOnline(3)).toBe(3);
    expect(bucketOnline(9)).toBe(9);
    expect(bucketOnline(13)).toBe(10);
    expect(bucketOnline(49)).toBe(45);
    expect(bucketOnline(137)).toBe(130);
    expect(bucketOnline(999)).toBe(950);
    expect(bucketOnline(12_345)).toBe(12_300);
  });
});

describe('exclusion persistence snapshot', () => {
  it('round-trips recent and blocked pairs, dropping expired recents', () => {
    const mm = new Matchmaker({ recentPeerTtlMs: 60_000 });
    mm.recordRecent('a', 'b', T0);
    mm.blockPair('c', 'd');
    const snapshot = mm.snapshotExclusions(T0 + 1);

    const restored = new Matchmaker({ recentPeerTtlMs: 60_000 });
    restored.restoreExclusions(snapshot, T0 + 2);
    expect(restored.areRecent('a', 'b', T0 + 2)).toBe(true);
    expect(restored.isBlocked('c', 'd')).toBe(true);

    const late = new Matchmaker({ recentPeerTtlMs: 60_000 });
    late.restoreExclusions(snapshot, T0 + 120_000);
    expect(late.areRecent('a', 'b', T0 + 120_000)).toBe(false);
    expect(late.isBlocked('c', 'd')).toBe(true);
  });
});
