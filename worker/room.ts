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
  friend: { capacity: 10, refillPerSecond: 0.2 },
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
    case 'friend-request-call':
    case 'friend-call-cancel':
      return { type: value.type };
    case 'hello': {
      const { userId, code, pubKey, ts, sig } = value;
      if (
        typeof userId !== 'string' || !/^[0-9a-f]{64}$/.test(userId) ||
        typeof code !== 'string' || !/^GAP-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code) ||
        typeof pubKey !== 'string' || pubKey.length > 200 ||
        typeof ts !== 'number' || typeof sig !== 'string' || sig.length > 200
      ) return null;
      return { type: 'hello', userId, code, pubKey, ts, sig };
    }
    case 'friend-request-respond':
    case 'friend-call-respond':
      return typeof value.accept === 'boolean'
        ? { type: value.type, accept: value.accept }
        : null;
    case 'friend-code-request':
      return typeof value.code === 'string'
        ? { type: 'friend-code-request', code: value.code.trim().toUpperCase().slice(0, 16) }
        : null;
    case 'friend-request-decide':
      return typeof value.fromUserId === 'string' && typeof value.accept === 'boolean'
        ? { type: 'friend-request-decide', fromUserId: value.fromUserId, accept: value.accept }
        : null;
    case 'friend-call':
      return typeof value.toUserId === 'string'
        ? { type: 'friend-call', toUserId: value.toUserId }
        : null;
    case 'unfriend':
      return typeof value.userId === 'string'
        ? { type: 'unfriend', userId: value.userId }
        : null;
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
  /** userId -> sessionId for verified identities currently connected. */
  private readonly userSessions = new Map<string, string>();
  /** callee sessionId -> caller sessionId for ringing friend calls. */
  private readonly pendingCalls = new Map<string, string>();
  private friendsSchemaReady = false;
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
      if (attachment.userId) this.userSessions.set(attachment.userId, attachment.sessionId);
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
      case 'hello': {
        await this.handleHello(ws, attachment, message);
        return;
      }
      case 'friend-request-call':
      case 'friend-request-respond':
      case 'friend-code-request':
      case 'friend-request-decide':
      case 'friend-call':
      case 'friend-call-respond':
      case 'friend-call-cancel':
      case 'unfriend': {
        if (!this.allow(attachment, 'friend', now)) {
          this.send(ws, { type: 'error', message: 'slow down' });
          break;
        }
        await this.handleFriendMessage(ws, attachment, message);
        return;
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
    const peerUserId = peerId ? this.attachmentOf(this.sockets.get(peerId) ?? ws)?.userId : null;
    if (attachment.userId && peerUserId) {
      await this.deleteEdge(attachment.userId, peerUserId);
      const peerSession = this.userSessions.get(peerUserId);
      if (peerSession) this.sendTo(peerSession, { type: 'friend-removed', userId: attachment.userId });
    }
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
    this.pendingCalls.delete(attachment.sessionId);
    for (const [callee, caller] of this.pendingCalls) {
      if (caller === attachment.sessionId) {
        this.pendingCalls.delete(callee);
        this.sendTo(callee, { type: 'friend-call-result', status: 'cancelled' });
      }
    }
    if (attachment.userId && this.userSessions.get(attachment.userId) === attachment.sessionId) {
      this.userSessions.delete(attachment.userId);
      void this.notifyPresence(attachment.userId, false);
    }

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


  // --- friends ---------------------------------------------------------------

  private async ensureFriendsSchema(): Promise<boolean> {
    if (!this.env.DB) return false;
    if (this.friendsSchemaReady) return true;
    try {
      await this.env.DB.batch([
        this.env.DB.prepare('CREATE TABLE IF NOT EXISTS identities (user_id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, pubkey TEXT NOT NULL, created_at INTEGER NOT NULL)'),
        this.env.DB.prepare('CREATE TABLE IF NOT EXISTS friend_edges (a TEXT NOT NULL, b TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (a, b))'),
        this.env.DB.prepare('CREATE TABLE IF NOT EXISTS friend_requests (id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE (from_id, to_id))'),
        this.env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests (to_id)'),
      ]);
      this.friendsSchemaReady = true;
      return true;
    } catch {
      return false;
    }
  }

  private b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
    const bin = atob(b64);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0)) as Uint8Array<ArrayBuffer>;
  }

  private codeFromHash(hash: Uint8Array): string {
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    let out = '';
    for (let i = 0; i < 8; i += 1) out += alphabet[hash[i] % alphabet.length];
    return `GAP-${out.slice(0, 4)}-${out.slice(4)}`;
  }

  private async verifyHello(m: Extract<ClientMessage, { type: 'hello' }>): Promise<boolean> {
    if (Math.abs(Date.now() - m.ts) > 5 * 60 * 1000) return false;
    try {
      const pubRaw = this.b64ToBytes(m.pubKey);
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', pubRaw));
      const userId = [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
      if (userId !== m.userId || this.codeFromHash(hash) !== m.code) return false;
      const key = await crypto.subtle.importKey('raw', pubRaw, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      return await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' }, key, this.b64ToBytes(m.sig),
        new TextEncoder().encode(`${m.userId}.${m.ts}`),
      );
    } catch {
      return false;
    }
  }

  private async friendRows(userId: string): Promise<Array<{ userId: string; code: string }>> {
    if (!(await this.ensureFriendsSchema()) || !this.env.DB) return [];
    try {
      const res = await this.env.DB.prepare(
        `SELECT i.user_id AS userId, i.code AS code FROM friend_edges e
         JOIN identities i ON i.user_id = CASE WHEN e.a = ? THEN e.b ELSE e.a END
         WHERE e.a = ? OR e.b = ?`,
      ).bind(userId, userId, userId).all<{ userId: string; code: string }>();
      return res.results ?? [];
    } catch { return []; }
  }

  private async sendFriends(ws: WebSocket, userId: string): Promise<void> {
    const rows = await this.friendRows(userId);
    let pending: Array<{ fromUserId: string; fromCode: string }> = [];
    if (this.env.DB && (await this.ensureFriendsSchema())) {
      try {
        const res = await this.env.DB.prepare(
          `SELECT r.from_id AS fromUserId, i.code AS fromCode FROM friend_requests r
           JOIN identities i ON i.user_id = r.from_id WHERE r.to_id = ? ORDER BY r.created_at`,
        ).bind(userId).all<{ fromUserId: string; fromCode: string }>();
        pending = res.results ?? [];
      } catch { /* degrade */ }
    }
    this.send(ws, {
      type: 'friends',
      friends: rows.map((r) => ({ ...r, online: this.userSessions.has(r.userId) })),
      pending,
    });
  }

  private async notifyPresence(userId: string, online: boolean): Promise<void> {
    for (const f of await this.friendRows(userId)) {
      const sid = this.userSessions.get(f.userId);
      if (sid) this.sendTo(sid, { type: 'friend-presence', userId, online });
    }
  }

  private async addEdge(a: string, b: string): Promise<void> {
    if (!this.env.DB || !(await this.ensureFriendsSchema())) return;
    const [x, y] = a < b ? [a, b] : [b, a];
    try {
      await this.env.DB.prepare('INSERT OR IGNORE INTO friend_edges (a, b, created_at) VALUES (?, ?, ?)')
        .bind(x, y, Date.now()).run();
    } catch { /* degrade */ }
  }

  private async deleteEdge(a: string, b: string): Promise<void> {
    if (!this.env.DB || !(await this.ensureFriendsSchema())) return;
    const [x, y] = a < b ? [a, b] : [b, a];
    try {
      await this.env.DB.prepare('DELETE FROM friend_edges WHERE a = ? AND b = ?').bind(x, y).run();
    } catch { /* degrade */ }
  }

  private async areFriends(a: string, b: string): Promise<boolean> {
    if (!this.env.DB || !(await this.ensureFriendsSchema())) return false;
    const [x, y] = a < b ? [a, b] : [b, a];
    try {
      const row = await this.env.DB.prepare('SELECT a FROM friend_edges WHERE a = ? AND b = ?')
        .bind(x, y).first();
      return !!row;
    } catch { return false; }
  }

  private async handleHello(
    ws: WebSocket,
    attachment: SessionAttachment,
    m: Extract<ClientMessage, { type: 'hello' }>,
  ): Promise<void> {
    if (!(await this.verifyHello(m))) {
      this.send(ws, { type: 'error', message: 'identity check failed' });
      this.save(ws, attachment);
      return;
    }
    attachment.userId = m.userId;
    attachment.code = m.code;
    this.save(ws, attachment);
    this.userSessions.set(m.userId, attachment.sessionId);
    if (this.env.DB && (await this.ensureFriendsSchema())) {
      try {
        await this.env.DB.prepare(
          'INSERT INTO identities (user_id, code, pubkey, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET code = excluded.code, pubkey = excluded.pubkey',
        ).bind(m.userId, m.code, m.pubKey, Date.now()).run();
      } catch { /* degrade: presence still works in-memory */ }
    }
    await this.sendFriends(ws, m.userId);
    void this.notifyPresence(m.userId, true);
  }

  private async handleFriendMessage(
    ws: WebSocket,
    attachment: SessionAttachment,
    m: ClientMessage,
  ): Promise<void> {
    const me = attachment.userId;
    if (!me) {
      this.send(ws, { type: 'error', message: 'identity not ready' });
      this.save(ws, attachment);
      return;
    }
    switch (m.type) {
      case 'friend-request-call': {
        if (attachment.state !== 'matched' || !attachment.peerId) break;
        if (attachment.friendReqRoomId === attachment.roomId) break;
        attachment.friendReqRoomId = attachment.roomId;
        this.sendTo(attachment.peerId, { type: 'friend-request-incoming', fromCode: attachment.code ?? '' });
        break;
      }
      case 'friend-request-respond': {
        if (attachment.state !== 'matched' || !attachment.peerId) break;
        const peerWs = this.sockets.get(attachment.peerId);
        const peerAtt = peerWs ? this.attachmentOf(peerWs) : null;
        if (!peerAtt?.userId) break;
        if (m.accept) {
          await this.addEdge(me, peerAtt.userId);
          this.send(ws, { type: 'friend-added', friend: { userId: peerAtt.userId, code: peerAtt.code ?? '', online: true } });
          this.send(peerWs!, { type: 'friend-added', friend: { userId: me, code: attachment.code ?? '', online: true } });
        }
        this.sendTo(attachment.peerId, { type: 'friend-request-result', accepted: m.accept });
        break;
      }
      case 'friend-code-request': {
        if (!this.env.DB || !(await this.ensureFriendsSchema())) {
          this.send(ws, { type: 'friend-code-result', ok: false, message: 'Friends storage is unavailable right now.' });
          break;
        }
        if (m.code === attachment.code) {
          this.send(ws, { type: 'friend-code-result', ok: false, message: 'That is your own code.' });
          break;
        }
        try {
          const target = await this.env.DB.prepare('SELECT user_id AS userId FROM identities WHERE code = ?')
            .bind(m.code).first<{ userId: string }>();
          if (!target) {
            this.send(ws, { type: 'friend-code-result', ok: false, message: 'No one found with that code yet. They need to open GapShap once first.' });
            break;
          }
          if (await this.areFriends(me, target.userId)) {
            this.send(ws, { type: 'friend-code-result', ok: false, message: 'You are already friends.' });
            break;
          }
          await this.env.DB.prepare('INSERT OR IGNORE INTO friend_requests (id, from_id, to_id, created_at) VALUES (?, ?, ?, ?)')
            .bind(crypto.randomUUID(), me, target.userId, Date.now()).run();
          const sid = this.userSessions.get(target.userId);
          if (sid) {
            const tws = this.sockets.get(sid);
            if (tws) await this.sendFriends(tws, target.userId);
          }
          this.send(ws, { type: 'friend-code-result', ok: true, message: 'Request sent.' });
        } catch {
          this.send(ws, { type: 'friend-code-result', ok: false, message: 'Could not send that request. Try again.' });
        }
        break;
      }
      case 'friend-request-decide': {
        if (this.env.DB && (await this.ensureFriendsSchema())) {
          try {
            await this.env.DB.prepare('DELETE FROM friend_requests WHERE from_id = ? AND to_id = ?')
              .bind(m.fromUserId, me).run();
          } catch { /* degrade */ }
        }
        if (m.accept) {
          await this.addEdge(me, m.fromUserId);
          const sid = this.userSessions.get(m.fromUserId);
          if (sid) {
            const fws = this.sockets.get(sid);
            if (fws) await this.sendFriends(fws, m.fromUserId);
          }
        }
        await this.sendFriends(ws, me);
        break;
      }
      case 'friend-call': {
        if (attachment.state !== 'idle') {
          this.send(ws, { type: 'friend-call-result', status: 'busy' });
          break;
        }
        if (!(await this.areFriends(me, m.toUserId))) {
          this.send(ws, { type: 'friend-call-result', status: 'offline' });
          break;
        }
        const sid = this.userSessions.get(m.toUserId);
        const tws = sid ? this.sockets.get(sid) : undefined;
        const tatt = tws ? this.attachmentOf(tws) : null;
        if (!sid || !tws || !tatt) {
          this.send(ws, { type: 'friend-call-result', status: 'offline' });
          break;
        }
        if (tatt.state !== 'idle' || this.pendingCalls.has(sid)) {
          this.send(ws, { type: 'friend-call-result', status: 'busy' });
          break;
        }
        this.pendingCalls.set(sid, attachment.sessionId);
        this.send(tws, { type: 'incoming-call', fromUserId: me, fromCode: attachment.code ?? '' });
        break;
      }
      case 'friend-call-cancel': {
        for (const [callee, caller] of this.pendingCalls) {
          if (caller === attachment.sessionId) {
            this.pendingCalls.delete(callee);
            this.sendTo(callee, { type: 'friend-call-result', status: 'cancelled' });
          }
        }
        break;
      }
      case 'friend-call-respond': {
        const callerSid = this.pendingCalls.get(attachment.sessionId);
        this.pendingCalls.delete(attachment.sessionId);
        if (!callerSid) break;
        const callerWs = this.sockets.get(callerSid);
        const callerAtt = callerWs ? this.attachmentOf(callerWs) : null;
        if (!callerWs || !callerAtt || callerAtt.state !== 'idle' || attachment.state !== 'idle') {
          if (callerWs) this.send(callerWs, { type: 'friend-call-result', status: 'busy' });
          break;
        }
        if (!m.accept) {
          this.send(callerWs, { type: 'friend-call-result', status: 'declined' });
          break;
        }
        const roomId = crypto.randomUUID();
        const iceServers = await this.iceServers();
        for (const [att, peerId, polite] of [
          [callerAtt, attachment.sessionId, false],
          [attachment, callerSid, true],
        ] as const) {
          att.state = 'matched';
          att.peerId = peerId;
          att.roomId = roomId;
          att.polite = polite;
          att.enqueuedAt = null;
          att.priority = false;
        }
        this.save(callerWs, callerAtt);
        this.save(ws, attachment);
        this.send(callerWs, { type: 'matched', roomId, polite: false, iceServers, friend: true, peerCode: attachment.code ?? '' });
        this.send(ws, { type: 'matched', roomId, polite: true, iceServers, friend: true, peerCode: callerAtt.code ?? '' });
        this.save(ws, attachment);
        return;
      }
      case 'unfriend': {
        await this.deleteEdge(me, m.userId);
        const sid = this.userSessions.get(m.userId);
        if (sid) this.sendTo(sid, { type: 'friend-removed', userId: me });
        await this.sendFriends(ws, me);
        break;
      }
      default:
        break;
    }
    this.save(ws, attachment);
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
