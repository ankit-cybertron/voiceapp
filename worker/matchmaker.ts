// Pure single-pool FIFO matchmaking logic.
//
// This module has no Cloudflare dependencies: the Durable Object shell in
// room.ts owns sockets, timers and storage, and delegates every pairing
// decision here. All times are epoch milliseconds passed in by the caller,
// which keeps the logic deterministic and unit-testable.

export interface QueueEntry {
  id: string;
  enqueuedAt: number;
  /**
   * Priority entries are matched ahead of normal entries. Granted to a peer
   * who was skipped ("next" pressed on them) or whose peer disconnected, so
   * they are not sent to the back of the line through no fault of their own.
   */
  priority: boolean;
}

export interface Match {
  /** The earlier / higher-priority waiter. Treated as the polite peer. */
  a: string;
  b: string;
}

export interface MatchmakerOptions {
  /** How long a pair is kept apart after matching. Default 5 minutes. */
  recentPeerTtlMs?: number;
}

export const DEFAULT_RECENT_PEER_TTL_MS = 5 * 60 * 1000;

/** Serialisable snapshot of the exclusion sets, for Durable Object storage. */
export interface ExclusionSnapshot {
  /** [idA, idB, expiresAt] triples, idA < idB. */
  recent: Array<[string, string, number]>;
  /** [idA, idB] pairs, idA < idB. Blocks do not expire. */
  blocked: Array<[string, string]>;
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

/**
 * Bucket an online count for display. Exact at small scale (where "3 online"
 * is useful and harmless), progressively coarser as the pool grows so the
 * number cannot be used to track individual arrivals/departures.
 */
export function bucketOnline(count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0;
  const n = Math.floor(count);
  if (n < 10) return n;
  if (n < 50) return Math.floor(n / 5) * 5;
  if (n < 200) return Math.floor(n / 10) * 10;
  if (n < 1000) return Math.floor(n / 50) * 50;
  return Math.floor(n / 100) * 100;
}

export class Matchmaker {
  private readonly recentPeerTtlMs: number;
  /** Connected session ids (queued, matched or idle). */
  private readonly connected = new Set<string>();
  /** Waiting sessions, kept in match order: priority first, then FIFO. */
  private queue: QueueEntry[] = [];
  /** pairKey -> epoch ms when the pair may be matched again. */
  private readonly recent = new Map<string, number>();
  /** pairKeys that must never be matched again (report/block). */
  private readonly blocked = new Set<string>();

  constructor(options: MatchmakerOptions = {}) {
    this.recentPeerTtlMs = options.recentPeerTtlMs ?? DEFAULT_RECENT_PEER_TTL_MS;
  }

  // --- presence -----------------------------------------------------------

  connect(id: string): void {
    this.connected.add(id);
  }

  /** Remove a session entirely: presence, queue entry. Exclusions are kept. */
  disconnect(id: string): void {
    this.connected.delete(id);
    this.dequeue(id);
  }

  isConnected(id: string): boolean {
    return this.connected.has(id);
  }

  onlineCount(): number {
    return this.connected.size;
  }

  bucketedOnline(): number {
    return bucketOnline(this.connected.size);
  }

  // --- queue --------------------------------------------------------------

  /**
   * Add a session to the waiting queue. Returns false when the session is
   * already queued (join is idempotent). A session can never be queued
   * twice, which is also what makes self-matching impossible.
   */
  enqueue(id: string, now: number, options: { priority?: boolean } = {}): boolean {
    if (this.isQueued(id)) return false;
    const entry: QueueEntry = { id, enqueuedAt: now, priority: options.priority ?? false };
    if (entry.priority) {
      // Behind existing priority entries (FIFO within the priority lane),
      // ahead of every normal entry.
      const firstNormal = this.queue.findIndex((e) => !e.priority);
      if (firstNormal === -1) this.queue.push(entry);
      else this.queue.splice(firstNormal, 0, entry);
    } else {
      this.queue.push(entry);
    }
    return true;
  }

  /** Remove a session from the queue. Returns true when it was queued. */
  dequeue(id: string): boolean {
    const index = this.queue.findIndex((e) => e.id === id);
    if (index === -1) return false;
    this.queue.splice(index, 1);
    return true;
  }

  /** Leave the queue without disconnecting. Alias of dequeue. */
  leave(id: string): boolean {
    return this.dequeue(id);
  }

  isQueued(id: string): boolean {
    return this.queue.some((e) => e.id === id);
  }

  queueSize(): number {
    return this.queue.length;
  }

  /** Copy of the queue in match order, for inspection and tests. */
  queueSnapshot(): QueueEntry[] {
    return this.queue.map((e) => ({ ...e }));
  }

  // --- exclusions ---------------------------------------------------------

  /** Record that two sessions just matched; keep them apart for the TTL. */
  recordRecent(a: string, b: string, now: number): void {
    if (a === b) return;
    this.recent.set(pairKey(a, b), now + this.recentPeerTtlMs);
  }

  areRecent(a: string, b: string, now: number): boolean {
    if (a === b) return true;
    const expiresAt = this.recent.get(pairKey(a, b));
    return expiresAt !== undefined && expiresAt > now;
  }

  /** Permanently exclude a pair (report/block). Also dequeues both. */
  blockPair(a: string, b: string): void {
    if (a === b) return;
    this.blocked.add(pairKey(a, b));
    this.dequeue(a);
    this.dequeue(b);
  }

  isBlocked(a: string, b: string): boolean {
    if (a === b) return true;
    return this.blocked.has(pairKey(a, b));
  }

  private canMatch(a: string, b: string, now: number): boolean {
    return a !== b && !this.isBlocked(a, b) && !this.areRecent(a, b, now);
  }

  /** Drop expired recent-peer entries. Returns how many were removed. */
  prune(now: number): number {
    let removed = 0;
    for (const [key, expiresAt] of this.recent) {
      if (expiresAt <= now) {
        this.recent.delete(key);
        removed++;
      }
    }
    return removed;
  }

  snapshotExclusions(now: number): ExclusionSnapshot {
    this.prune(now);
    const recent: ExclusionSnapshot['recent'] = [];
    for (const [key, expiresAt] of this.recent) {
      const [a, b] = key.split('\u0000');
      recent.push([a, b, expiresAt]);
    }
    const blocked: ExclusionSnapshot['blocked'] = [];
    for (const key of this.blocked) {
      const [a, b] = key.split('\u0000');
      blocked.push([a, b]);
    }
    return { recent, blocked };
  }

  restoreExclusions(snapshot: ExclusionSnapshot, now: number): void {
    for (const [a, b, expiresAt] of snapshot.recent ?? []) {
      if (expiresAt > now && a !== b) this.recent.set(pairKey(a, b), expiresAt);
    }
    for (const [a, b] of snapshot.blocked ?? []) {
      if (a !== b) this.blocked.add(pairKey(a, b));
    }
  }

  // --- matching -----------------------------------------------------------

  /**
   * Pair up the two longest-waiting compatible sessions, if any.
   *
   * Scans in queue order and takes the first entry that has any compatible
   * partner, paired with its earliest compatible partner. A head of queue
   * who is temporarily excluded from everyone behind them (recent peer /
   * blocked) does not block the rest of the pool from matching.
   *
   * On success both entries leave the queue and the pair is recorded as
   * recent peers, so an immediate "next" cannot bounce them back together.
   */
  tryMatch(now: number): Match | null {
    this.prune(now);
    for (let i = 0; i < this.queue.length; i++) {
      for (let j = i + 1; j < this.queue.length; j++) {
        const a = this.queue[i];
        const b = this.queue[j];
        if (!this.canMatch(a.id, b.id, now)) continue;
        this.queue.splice(j, 1);
        this.queue.splice(i, 1);
        this.recordRecent(a.id, b.id, now);
        return { a: a.id, b: b.id };
      }
    }
    return null;
  }

  /**
   * Handle "next": the requester rejoins the back of the normal lane and
   * the skipped peer rejoins with priority. The recent-peer record from
   * their match keeps them from being re-paired with each other until the
   * TTL expires or a third person arrives.
   */
  requeueAfterNext(requesterId: string, skippedId: string, now: number): void {
    this.recordRecent(requesterId, skippedId, now);
    this.enqueue(skippedId, now, { priority: true });
    this.enqueue(requesterId, now);
  }

  /** Requeue a peer whose partner vanished (disconnect/ghost reap). */
  requeueAfterPeerLoss(peerId: string, now: number): void {
    this.enqueue(peerId, now, { priority: true });
  }
}
