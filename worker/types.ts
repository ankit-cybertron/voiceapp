// Shared types for the GapShap Worker, Durable Object and client protocol.

/** Bindings and secrets available to the Worker and the Durable Object. */
export interface Env {
  /** Single global MatchmakerRoom instance (idFromName('global')). */
  MATCHMAKER: DurableObjectNamespace;
  /** Workers Static Assets binding serving the built single-page app. */
  ASSETS: Fetcher;
  /**
   * Optional D1 database for reports/blocks/bans. The app must keep working
   * when this is undefined, so every use is guarded.
   */
  DB?: D1Database;
  /** Optional Cloudflare Realtime TURN key id (secret). */
  TURN_KEY_ID?: string;
  /** Optional Cloudflare Realtime TURN API token (secret). */
  TURN_API_TOKEN?: string;
}

/** One ICE server entry, as accepted by RTCPeerConnection. */
export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** Messages the browser client sends over the WebSocket. */
export interface FriendInfo { userId: string; code: string; online: boolean }
export interface PendingRequest { fromUserId: string; fromCode: string }

export type ClientMessage =
  | { type: 'hello'; userId: string; code: string; pubKey: string; ts: number; sig: string }
  | { type: 'friend-request-call' }
  | { type: 'friend-request-respond'; accept: boolean }
  | { type: 'friend-code-request'; code: string }
  | { type: 'friend-request-decide'; fromUserId: string; accept: boolean }
  | { type: 'friend-call'; toUserId: string }
  | { type: 'friend-call-respond'; accept: boolean }
  | { type: 'friend-call-cancel' }
  | { type: 'unfriend'; userId: string }
  | { type: 'join' }
  | { type: 'leave' }
  | { type: 'next' }
  | { type: 'end' }
  | { type: 'signal'; data: unknown }
  | { type: 'report'; reason?: string }
  | { type: 'ping' };

export type ClientMessageType = ClientMessage['type'];

/**
 * Messages the server sends over the WebSocket.
 *
 * `online` is the exact connected count,
 * never an exact head-count at larger scales.
 *
 * `polite` follows the WebRTC "perfect negotiation" pattern: the peer that
 * waited longer (or holds queue priority) is polite and rolls back on an
 * offer collision; the other peer is impolite.
 */
export type ServerMessage =
  | { type: 'welcome'; online: number }
  | { type: 'queued'; online: number }
  | { type: 'matched'; roomId: string; polite: boolean; iceServers: IceServer[]; friend?: boolean; peerCode?: string }
  | { type: 'friends'; friends: FriendInfo[]; pending: PendingRequest[] }
  | { type: 'friend-presence'; userId: string; online: boolean }
  | { type: 'friend-request-incoming'; fromCode: string }
  | { type: 'friend-request-result'; accepted: boolean }
  | { type: 'friend-code-result'; ok: boolean; message: string }
  | { type: 'friend-added'; friend: FriendInfo }
  | { type: 'friend-removed'; userId: string }
  | { type: 'incoming-call'; fromUserId: string; fromCode: string }
  | { type: 'friend-call-result'; status: 'declined' | 'busy' | 'offline' | 'cancelled' }
  | { type: 'signal'; data: unknown }
  | { type: 'peer-left'; reason: PeerLeftReason }
  | { type: 'reported' }
  | { type: 'error'; message: string }
  | { type: 'pong'; online: number };

export type PeerLeftReason =
  | 'next' // peer pressed next and moved on
  | 'ended' // peer ended the call and went idle
  | 'left' // peer left the queue/call and went idle
  | 'disconnected' // peer socket closed or was reaped as a ghost
  | 'reported'; // this connection was reported; it is about to be closed

/** Lifecycle state of one connected session. */
export type SessionState = 'idle' | 'queued' | 'matched';

/** Token-bucket state for one rate-limited action. */
export interface TokenBucket {
  tokens: number;
  /** Epoch ms of the last refill calculation. */
  updatedAt: number;
}

export type RateLimitedAction = 'join' | 'next' | 'report' | 'signal' | 'ping' | 'friend';

/**
 * Per-connection state stored in the WebSocket attachment so it survives
 * Durable Object hibernation. Keep this small and JSON-serialisable.
 */
export interface SessionAttachment {
  /** Anonymous per-connection session id (never sent to any client). */
  sessionId: string;
  /** SHA-256 hex of sessionId; the only form ever written to D1. */
  sessionHash: string;
  state: SessionState;
  /** Session id of the matched peer, when state === 'matched'. */
  peerId: string | null;
  /** Room id of the current match, when state === 'matched'. */
  roomId: string | null;
  /** Perfect-negotiation role for the current match. */
  polite: boolean;
  /** When the session entered the queue (epoch ms), for FIFO restore. */
  enqueuedAt: number | null;
  /** True when queued with priority (skipped/disconnected peer). */
  priority: boolean;
  /** Epoch ms of the last inbound message; drives ghost reaping. */
  lastSeen: number;
  buckets: Partial<Record<RateLimitedAction, TokenBucket>>;
  /** Peer of a disconnect-first report awaiting its reason slug. */
  pendingReport?: { peerHash: string; roomId: string | null } | null;
  /** Verified browser identity (friends), set by the hello handshake. */
  userId?: string | null;
  code?: string | null;
  /** Room id for which a friend request was already sent this call. */
  friendReqRoomId?: string | null;
}
