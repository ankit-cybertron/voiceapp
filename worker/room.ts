// MatchmakerRoom: the single global Durable Object behind GapShap.
//
// One instance (idFromName('global')) holds every live WebSocket, the
// waiting queue and the matched pairs. Pairing decisions live in the pure
// Matchmaker module; this shell owns sockets, hibernation, rate limits,
// signalling relay, ghost reaping and optional D1 writes.
//
// Voice never passes through here: only WebRTC signalling (SDP/ICE) is
// relayed, and only between the two peers of a matched room.
//
// Session semantics (client contract):
//   join    enter the queue from idle; idempotent while queued
//   next    end the current match, requeue self (normal lane) and the
//           skipped peer (priority lane); both then get queued/matched
//   end     end the current match; both go idle, peer gets peer-left/ended
//   leave   leave the queue or current match; both go idle, peer gets
//           peer-left/left; the socket stays open
//   signal  relayed verbatim to the matched peer only
//   report  records the report, blocks the pair, closes both sockets
//   ping    answered with pong; clients should ping about every 25s
//
// When a peer socket drops unexpectedly, the survivor is requeued with
// priority automatically (peer-left/disconnected, then queued/matched),
// so they do not have to press anything to find the next person.

import { Matchmaker } from './matchmaker';
import type {
  ClientMessage,
  Env,
  IceServer,
  PeerLeftReason,
  RateLimitedAction,
  ServerMessage,
  SessionAttachment,
} from './types';

const STUN_ONLY: IceServer[] = [{ urls: 'stun:stun.cloudflare.com:3478' }];
const TURN_CREDENTIALS_URL =
  'https://rtc.live.cloudflare.com/v1/turn/keys/{id}/credentials/generate-ice-servers';
const TURN_TTL_SECONDS = 3600;

/** Hard cap on one inbound frame. SDP offers are a few KB; 32 KiB is roomy. */
const MAX_MESSAGE_BYTES = 32 * 1024;
const MAX_REPORT_REASON_CHARS = 500;
/** Reap sockets with no inbound message for this long (ping cadence ~25s). */
const GHOST_AFTER_MS = 75 * 1000;
const ALARM_INTERVAL_MS = 30 * 1000;
const EXCLUSIONS_STORAGE_KEY = 'exclusions';

/** Token buckets: burst capacity and steady refill per second. */
const RATE_LIMITS: Record<RateLimitedAction, { capacity: number; refillPerSecond: number }> = {
  join: { capacity: 5, refillPerSecond: 0.5 },
  next: { capacity: 5, refillPerSecond: 0.5 },
  report: { capacity: 3, refillPerSecond: 1 / 60 },
  signal: { capacity: 120, refillPerSecond: 60 },
  ping: { capacity: 10, refillPerSecond: 1 },
};

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate an untrusted parsed frame against the client protocol. */
function parseClientMessage(value: unknown): ClientMessage | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null;
  switch (value.type) {
    case 'join':
    case 'leave':
    case 'next':
    case 'end':
    case 'ping':
      return { type: value.type };
    case 'signal':
      if (!('data' in value) || value.data === undefined) return null;
      return { type: 'signal', data: value.data };
    case 'report': {
      if (value.reason !== undefined && typeof value.reason !== 'string') return null;
      const reason =
        typeof value.reason === 'string'
          ? value.reason.slice(0, MAX_REPORT_REASON_CHARS)
          : undefined;
      return reason ? { type: 'report', reason } : { type: 'report' };
    }
    default:
      return null;
  }
}

export class MatchmakerRoom implements DurableObject {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;
  private readonly matchmaker = new Matchmaker();
  /** sessionId -> socket, rebuilt from attachments after hibernation. */
  private readonly sockets = new Map<string, WebSocket>();
  private hydrated = false;
  private iceCache: { servers: IceServer[]; expiresAt: number } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    // Restore recent-peer / blocked pairs persisted before hibernation.
    // Queue and presence are rebuilt lazily from socket attachments.
    this.ctx.blockConcurrencyWhile(async () => {
      try {
        const snapshot = await this.ctx.storage.get<{
          recent: Array<[string, string, number]>;
          blocked: Array<[string, string]>;
        }>(EXCLUSIONS_STORAGE_KEY);
        if (snapshot) this.matchmaker.restoreExclusions(snapshot, Date.now());
      } catch {
        // Exclusions are best-effort; losing them only risks one rematch.
      }
    });
  }

  // --- HTTP entry (called by the Worker) ----------------------------------

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/stats') {
      return Response.json({ online: this.online() });
    }
    if (url.pathname !== '/api/ws') {
      return Response.json({ error: 'not found' }, { status: 404 });
    }
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'websocket upgrade required' }, { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const sessionId = crypto.randomUUID();
    const attachment: SessionAttachment = {
      sessionId,
      sessionHash: await sha256Hex(sessionId),
      state: 'idle',
      peerId: null,
      roomId: null,
      polite: false,
      enqueuedAt: null,
      priority: false,
      lastSeen: Date.now(),
      buckets: {},
    };
    this.hydrate();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);
    this.sockets.set(sessionId, server);
    this.matchmaker.connect(sessionId);
    this.send(server, { type: 'welcome', online: this.online() });
    this.broadcastOnline();
    this.scheduleAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  // --- hibernation plumbing ------------------------------------------------

  /**
   * Rebuild in-memory indexes from live socket attachments. Runs once per
   * wake; attachments are the source of truth across hibernation.
   */
  private hydrate(): void {
    if (this.hydrated) return;
    this.hydrated = true;
    const queued: SessionAttachment[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = this.attachmentOf(ws);
      if (!attachment) continue;
      this.sockets.set(attachment.sessionId, ws);
      this.matchmaker.connect(attachment.sessionId);
      if (attachment.state === 'queued') queued.push(attachment);
    }
    // Restore FIFO order: priority lane first, then original enqueue time.
    queued.sort((x, y) => {
      if (x.priority !== y.priority) return x.priority ? -1 : 1;
      return (x.enqueuedAt ?? 0) - (y.enqueuedAt ?? 0);
    });
    for (const attachment of queued) {
      this.matchmaker.enqueue(attachment.sessionId, attachment.enqueuedAt ?? Date.now(), {
        priority: attachment.priority,
      });
    }
  }

  private attachmentOf(ws: WebSocket): SessionAttachment | null {
    try {
      const value = ws.deserializeAttachment() as SessionAttachment | null;
      return value && typeof value.sessionId === 'string' ? value : null;
    } catch {
      return null;
    }
  }

  private save(ws: WebSocket, attachment: SessionAttachment): void {
    try {
      ws.serializeAttachment(attachment);
    } catch {
      // Socket is closing; the close handler will clean up.
    }
  }

  /** Push the exact online count to everyone when it changes. */
  private broadcastOnline(): void {
    const online = this.online();
    for (const ws of this.ctx.getWebSockets()) {
      this.send(ws, { type: 'pong', online });
    }
  }

  private online(): number {
    this.hydrate();
    // Live sockets are authoritative; the matchmaker set mirrors them.
    return this.ctx.getWebSockets().length;
  }

  private send(ws: WebSocket, message: ServerMessage): boolean {
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private sendTo(sessionId: string, message: ServerMessage): boolean {
    const ws = this.sockets.get(sessionId);
    return ws ? this.send(ws, message) : false;
  }

  private persistExclusions(): void {
    const snapshot = this.matchmaker.snapshotExclusions(Date.now());
    this.ctx.waitUntil(
      this.ctx.storage.put(EXCLUSIONS_STORAGE_KEY, snapshot).catch(() => undefined),
    );
  }

  private scheduleAlarm(): void {
    this.ctx.waitUntil(
      (async () => {
        const existing = await this.ctx.storage.getAlarm();
        if (existing === null) {
          await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
        }
      })().catch(() => undefined),
    );
  }

  // --- rate limiting -------------------------------------------------------

  private allow(attachment: SessionAttachment, action: RateLimitedAction, now: number): boolean {
    const limit = RATE_LIMITS[action];
    const bucket = attachment.buckets[action] ?? { tokens: limit.capacity, updatedAt: now };
    const elapsedSeconds = Math.max(0, now - bucket.updatedAt) / 1000;
    bucket.tokens = Math.min(limit.capacity, bucket.tokens + elapsedSeconds * limit.refillPerSecond);
    bucket.updatedAt = now;
    attachment.buckets[action] = bucket;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  // --- ICE servers -----------------------------------------------------------

  /**
   * STUN always; TURN credentials too when both secrets are configured.
   * Any failure (unconfigured, network, bad response) falls back to STUN
   * only, so calls still work for peers whose NAT allows a direct path.
   */
  private async iceServers(): Promise<IceServer[]> {
    const keyId = this.env.TURN_KEY_ID;
    const token = this.env.TURN_API_TOKEN;
    if (!keyId || !token) return STUN_ONLY;
    const now = Date.now();
    if (this.iceCache && this.iceCache.expiresAt > now) return this.iceCache.servers;
    try {
      const response = await fetch(TURN_CREDENTIALS_URL.replace('{id}', encodeURIComponent(keyId)), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) return STUN_ONLY;
      const body: unknown = await response.json();
      if (!isRecord(body) || !Array.isArray(body.iceServers)) return STUN_ONLY;
      const servers = body.iceServers.filter(
        (entry): entry is IceServer =>
          isRecord(entry) &&
          (typeof entry.urls === 'string' ||
            (Array.isArray(entry.urls) && entry.urls.every((u) => typeof u === 'string'))),
      );
      if (servers.length === 0) return STUN_ONLY;
      // Refresh a minute before the credentials expire.
      this.iceCache = { servers, expiresAt: now + (TURN_TTL_SECONDS - 60) * 1000 };
      return servers;
    } catch {
      return STUN_ONLY;
    }
  }

  // --- matching --------------------------------------------------------------

  /**
   * Pair up everyone who can be paired. ICE servers are fetched before the
   * synchronous loop so no session can change state mid-pairing.
   */
  private async matchWaiting(): Promise<void> {
    const iceServers = await this.iceServers();
    const now = Date.now();
    let match = this.matchmaker.tryMatch(now);
    while (match) {
      const roomId = crypto.randomUUID();
      const a = this.prepareMatch(match.a, match.b, roomId, true);
      const b = this.prepareMatch(match.b, match.a, roomId, false);
      if (a && b) {
        const sentA = this.send(a.ws, { type: 'matched', roomId, polite: true, iceServers });
        const sentB = this.send(b.ws, { type: 'matched', roomId, polite: false, iceServers });
        if (!sentA || !sentB) {
          // A socket died between queueing and matching: drop the dead
          // side, priority-requeue the survivor, keep pairing the rest.
          if (!sentA) this.dropSession(match.a);
          if (!sentB) this.dropSession(match.b);
          const survivor = sentA ? match.a : sentB ? match.b : null;
          if (survivor) this.requeueSurvivor(survivor);
        }
      } else {
        // One side vanished before pairing; requeue whoever is still here.
        if (a) this.requeueSurvivor(match.a);
        if (b) this.requeueSurvivor(match.b);
        if (!a) this.dropSession(match.a);
        if (!b) this.dropSession(match.b);
      }
      this.persistExclusions();
      match = this.matchmaker.tryMatch(Date.now());
    }
  }

  private prepareMatch(
    sessionId: string,
    peerId: string,
    roomId: string,
    polite: boolean,
  ): { ws: WebSocket; attachment: SessionAttachment } | null {
    const ws = this.sockets.get(sessionId);
    if (!ws) return null;
    const attachment = this.attachmentOf(ws);
    if (!attachment || attachment.state !== 'queued') return null;
    attachment.state = 'matched';
    attachment.peerId = peerId;
    attachment.roomId = roomId;
    attachment.polite = polite;
    attachment.enqueuedAt = null;
    attachment.priority = false;
    this.save(ws, attachment);
    return { ws, attachment };
  }

  /** Put a session back in the queue with priority and tell it so. */
  private requeueSurvivor(sessionId: string): void {
    const ws = this.sockets.get(sessionId);
    if (!ws) return;
    const attachment = this.attachmentOf(ws);
    if (!attachment) return;
    const now = Date.now();
    attachment.state = 'queued';
    attachment.peerId = null;
    attachment.roomId = null;
    attachment.enqueuedAt = now;
    attachment.priority = true;
    this.save(ws, attachment);
    this.matchmaker.requeueAfterPeerLoss(sessionId, now);
    this.send(ws, { type: 'queued', online: this.online() });
  }

  private setIdle(attachment: SessionAttachment): void {
    attachment.state = 'idle';
    attachment.peerId = null;
    attachment.roomId = null;
    attachment.enqueuedAt = null;
    attachment.priority = false;
    this.matchmaker.dequeue(attachment.sessionId);
  }

  private setQueued(attachment: SessionAttachment, priority: boolean, now: number): void {
    attachment.state = 'queued';
    attachment.peerId = null;
    attachment.roomId = null;
    attachment.enqueuedAt = now;
    attachment.priority = priority;
    this.matchmaker.enqueue(attachment.sessionId, now, { priority });
  }

  /**
   * Detach a matched pair. Returns the peer's socket/attachment when the
   * session was matched. Caller decides what happens to each side.
   */
  private detachPeer(
    attachment: SessionAttachment,
  ): { ws: WebSocket; attachment: SessionAttachment } | null {
    const peerId = attachment.peerId;
    attachment.peerId = null;
    attachment.roomId = null;
    if (!peerId) return null;
    const peerWs = this.sockets.get(peerId);
    if (!peerWs) return null;
    const peerAttachment = this.attachmentOf(peerWs);
    if (!peerAttachment) return null;
    // Only honour the pairing if it is mutual (guards against stale state).
    if (peerAttachment.peerId !== attachment.sessionId) return null;
    peerAttachment.peerId = null;
    peerAttachment.roomId = null;
    return { ws: peerWs, attachment: peerAttachment };
  }

  /** Forget a session completely and close its socket if still around. */
  private dropSession(sessionId: string): void {
    const ws = this.sockets.get(sessionId);
    this.sockets.delete(sessionId);
    this.matchmaker.disconnect(sessionId);
    if (ws) {
      try {
        ws.close(1001, 'gone');
      } catch {
        // Already closed.
      }
    }
  }

  // --- WebSocket handlers ------------------------------------------------------

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    this.hydrate();
    const attachment = this.attachmentOf(ws);
    if (!attachment) {
      try {
        ws.close(1008, 'unknown session');
      } catch {
        // Already closed.
      }
      return;
    }
    const now = Date.now();
    attachment.lastSeen = now;

    const byteLength =
      typeof raw === 'string' ? new TextEncoder().encode(raw).byteLength : raw.byteLength;
    if (byteLength > MAX_MESSAGE_BYTES || typeof raw !== 'string') {
      this.save(ws, attachment);
      this.send(ws, { type: 'error', message: 'message too large or not text' });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.save(ws, attachment);
      this.send(ws, { type: 'error', message: 'invalid JSON' });
      return;
    }
    const message = parseClientMessage(parsed);
    if (!message) {
      this.save(ws, attachment);
      this.send(ws, { type: 'error', message: 'unknown or malformed message' });
      return;
    }

    switch (message.type) {
      case 'ping': {
        if (!this.allow(attachment, 'ping', now)) break;
        this.send(ws, { type: 'pong', online: this.online() });
        break;
      }
      case 'join': {
        if (attachment.state === 'matched') {
          this.send(ws, { type: 'error', message: 'already in a call' });
          break;
        }
        if (attachment.state === 'queued') {
          this.send(ws, { type: 'queued', online: this.online() });
          break;
        }
        if (!this.allow(attachment, 'join', now)) {
          this.send(ws, { type: 'error', message: 'slow down' });
          break;
        }
        this.setQueued(attachment, false, now);
        this.save(ws, attachment);
        this.send(ws, { type: 'queued', online: this.online() });
        await this.matchWaiting();
        return; // matchWaiting saved fresh attachments; do not overwrite
      }
      case 'next': {
        if (!this.allow(attachment, 'next', now)) {
          this.send(ws, { type: 'error', message: 'slow down' });
          break;
        }
        const peer = attachment.state === 'matched' ? this.detachPeer(attachment) : null;
        if (peer) {
          // Skipped peer: priority lane. Requester: back of the normal lane.
          this.matchmaker.requeueAfterNext(attachment.sessionId, peer.attachment.sessionId, now);
          peer.attachment.state = 'queued';
          peer.attachment.enqueuedAt = now;
          peer.attachment.priority = true;
          this.save(peer.ws, peer.attachment);
          this.send(peer.ws, { type: 'peer-left', reason: 'next' });
          this.send(peer.ws, { type: 'queued', online: this.online() });
          attachment.state = 'queued';
          attachment.enqueuedAt = now;
          attachment.priority = false;
          this.persistExclusions();
        } else if (attachment.state !== 'queued') {
          // Not in a call: "next" behaves like joining the queue. Already
          // queued sessions keep their place and priority.
          this.setQueued(attachment, false, now);
        }
        this.save(ws, attachment);
        this.send(ws, { type: 'queued', online: this.online() });
        await this.matchWaiting();
        return;
      }
      case 'end':
      case 'leave': {
        const reason: PeerLeftReason = message.type === 'end' ? 'ended' : 'left';
        const peer = attachment.state === 'matched' ? this.detachPeer(attachment) : null;
        this.setIdle(attachment);
        this.save(ws, attachment);
        if (peer) {
          this.setIdle(peer.attachment);
          this.save(peer.ws, peer.attachment);
          this.send(peer.ws, { type: 'peer-left', reason });
        }
        // Ack the requester with the same signal so its UI resets uniformly.
        this.send(ws, { type: 'peer-left', reason });
        break;
      }
      case 'signal': {
        if (!this.allow(attachment, 'signal', now)) break; // drop silently
        if (attachment.state !== 'matched' || !attachment.peerId) {
          this.send(ws, { type: 'error', message: 'no peer to signal' });
          break;
        }
        // Relay only to the matched peer, and only if the pairing is mutual.
        const peerWs = this.sockets.get(attachment.peerId);
        const peerAttachment = peerWs ? this.attachmentOf(peerWs) : null;
        if (!peerWs || peerAttachment?.peerId !== attachment.sessionId) {
          this.send(ws, { type: 'error', message: 'peer unavailable' });
          break;
        }
        this.send(peerWs, { type: 'signal', data: message.data });
        break;
      }
      case 'report': {
        if (!this.allow(attachment, 'report', now)) {
          this.send(ws, { type: 'error', message: 'slow down' });
          break;
        }
        if (attachment.state !== 'matched' && !attachment.pendingReport) {
          this.send(ws, { type: 'error', message: 'no peer to report' });
          break;
        }
        await this.handleReport(ws, attachment, message.reason);
        return; // handleReport saves attachments itself
      }
    }
    this.save(ws, attachment);
  }

  /**
   * Two-step report: the first message (reason "unspecified") disconnects
   * and blocks the pair immediately; a follow-up with a reason slug records
   * the report. Sockets stay open so either side can search again.
   */
  private async handleReport(
    ws: WebSocket,
    attachment: SessionAttachment,
    reason: string | undefined,
  ): Promise<void> {
    const hasReason = !!reason && reason !== 'unspecified';

    if (attachment.state !== 'matched' && attachment.pendingReport) {
      const pending = attachment.pendingReport;
      attachment.pendingReport = null;
      if (hasReason) await this.recordReport(attachment, pending.peerHash, pending.roomId, reason);
      this.save(ws, attachment);
      this.send(ws, { type: 'reported' });
      return;
    }

    const roomId = attachment.roomId;
    const peerId = attachment.peerId;
    const peer = this.detachPeer(attachment);
    this.setIdle(attachment);
    if (peerId) {
      this.matchmaker.blockPair(attachment.sessionId, peerId);
      this.persistExclusions();
    }
    if (peer) {
      this.setIdle(peer.attachment);
      this.save(peer.ws, peer.attachment);
      this.send(peer.ws, { type: 'peer-left', reason: 'reported' });
      if (hasReason) {
        await this.recordReport(attachment, peer.attachment.sessionHash, roomId, reason);
      } else {
        attachment.pendingReport = { peerHash: peer.attachment.sessionHash, roomId };
      }
    }
    this.save(ws, attachment);
    this.send(ws, { type: 'reported' });
  }

  private async recordReport(
    attachment: SessionAttachment,
    reportedHash: string,
    roomId: string | null,
    reason: string,
  ): Promise<void> {
    if (!this.env.DB) return;
    try {
      const now = Date.now();
      await this.env.DB.batch([
        this.env.DB.prepare(
          'INSERT INTO reports (id, reporter_hash, reported_hash, room_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).bind(crypto.randomUUID(), attachment.sessionHash, reportedHash, roomId, reason, now),
        this.env.DB.prepare(
          'INSERT OR IGNORE INTO blocks (id, blocker_hash, blocked_hash, created_at) VALUES (?, ?, ?, ?)',
        ).bind(crypto.randomUUID(), attachment.sessionHash, reportedHash, now),
      ]);
    } catch {
      // D1 is optional and may be unconfigured; the in-memory block and
      // disconnect still protect both users in this session.
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.hydrate();
    await this.handleGone(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.hydrate();
    await this.handleGone(ws);
  }

  /** A socket closed or errored: free its peer back into the pool. */
  private async handleGone(ws: WebSocket): Promise<void> {
    const attachment = this.attachmentOf(ws);
    if (!attachment) return;
    if (!this.sockets.has(attachment.sessionId)) return; // already handled
    this.sockets.delete(attachment.sessionId);
    this.matchmaker.disconnect(attachment.sessionId);

    if (attachment.state === 'matched') {
      const peer = this.detachPeer(attachment);
      if (peer) {
        this.send(peer.ws, { type: 'peer-left', reason: 'disconnected' });
        this.requeueSurvivor(peer.attachment.sessionId);
        await this.matchWaiting();
      }
    }
    this.broadcastOnline();
  }

  // --- alarm: ghost reaping ------------------------------------------------------

  async alarm(): Promise<void> {
    this.hydrate();
    const now = Date.now();
    let reapedAny = false;
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = this.attachmentOf(ws);
      if (!attachment) continue;
      if (now - attachment.lastSeen > GHOST_AFTER_MS) {
        reapedAny = true;
        await this.handleGone(ws);
        try {
          ws.close(1001, 'idle timeout');
        } catch {
          // Already closed.
        }
      }
    }
    // A recent-peer exclusion may have expired while people waited.
    this.matchmaker.prune(now);
    if (!reapedAny) await this.matchWaiting();
    if (this.ctx.getWebSockets().length > 0) {
      await this.ctx.storage.setAlarm(now + ALARM_INTERVAL_MS);
    }
  }
}
