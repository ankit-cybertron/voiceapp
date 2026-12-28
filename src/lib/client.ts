// GapShap signalling client.
//
// One WebSocket to /api/ws on the same origin (the Vite dev proxy forwards
// it to the Worker locally, so the browser only ever talks to one origin).
// The socket carries matchmaking and WebRTC signalling only — voice itself
// flows peer to peer and never touches this connection.
//
// The client reconnects with exponential backoff and sends a heartbeat
// ping every 20 seconds. If nothing at all arrives for 55 seconds the
// socket is treated as dead and recycled, which catches half-open
// connections that would otherwise hang silently.

/** WebRTC signalling payload, relayed verbatim to the other peer. */
export type SignalData =
  | { description: RTCSessionDescriptionInit }
  | { candidate: RTCIceCandidateInit | null }
  | { mute: boolean }
  | { chat: string };

/** Reason slugs sent with a report. 'unspecified' is the disconnect-first
 *  report sent the moment Report is tapped, before a reason is picked. */
export type ReportReason =
  | 'unspecified'
  | 'abuse'
  | 'sexual'
  | 'personal-details'
  | 'under-18';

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
  | { type: 'signal'; data: SignalData }
  | { type: 'report'; reason: ReportReason }
  | { type: 'ping' };

export type ServerMessage =
  | { type: 'welcome'; online: number }
  | { type: 'queued'; online: number }
  | { type: 'matched'; roomId: string; polite: boolean; iceServers: RTCIceServer[]; friend?: boolean; peerCode?: string }
  | { type: 'friends'; friends: FriendInfo[]; pending: PendingRequest[] }
  | { type: 'friend-presence'; userId: string; online: boolean }
  | { type: 'friend-request-incoming'; fromCode: string }
  | { type: 'friend-request-result'; accepted: boolean }
  | { type: 'friend-code-result'; ok: boolean; message: string }
  | { type: 'friend-added'; friend: FriendInfo }
  | { type: 'friend-removed'; userId: string }
  | { type: 'incoming-call'; fromUserId: string; fromCode: string }
  | { type: 'friend-call-result'; status: 'declined' | 'busy' | 'offline' | 'cancelled' }
  | { type: 'signal'; data: SignalData }
  | { type: 'peer-left'; reason: string }
  | { type: 'reported' }
  | { type: 'error'; message: string }
  | { type: 'pong'; online: number };

export type SocketState = 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface ClientHandlers {
  onMessage: (message: ServerMessage) => void;
  onStateChange: (state: SocketState) => void;
  onOpen?: () => void;
}

const HEARTBEAT_MS = 20_000;
const DEAD_AFTER_MS = 55_000;
const MAX_BACKOFF_MS = 15_000;

export class GapShapClient {
  private readonly handlers: ClientHandlers;
  private socket: WebSocket | null = null;
  private state: SocketState = 'closed';
  private attempt = 0;
  private intentionalClose = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastSeenAt = 0;

  constructor(handlers: ClientHandlers) {
    this.handlers = handlers;
  }

  get isOpen(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  get socketState(): SocketState {
    return this.state;
  }

  connect(): void {
    if (
      this.socket &&
      (this.socket.readyState === WebSocket.OPEN ||
        this.socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.intentionalClose = false;
    this.openSocket();
  }

  /** Intentional shutdown (page teardown). No reconnect after this. */
  close(): void {
    this.intentionalClose = true;
    this.clearTimers();
    this.socket?.close();
    this.socket = null;
    this.setState('closed');
  }

  /** Returns false when the socket is not open; nothing is queued. */
  send(message: ClientMessage): boolean {
    if (!this.isOpen || !this.socket) return false;
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private openSocket(): void {
    this.clearReconnectTimer();
    this.setState(this.attempt > 0 ? 'reconnecting' : 'connecting');

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${window.location.host}/api/ws`);
    this.socket = socket;

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.attempt = 0;
      this.lastSeenAt = Date.now();
      this.setState('open');
      this.startHeartbeat();
      this.handlers.onOpen?.();
    };

    socket.onmessage = (event: MessageEvent) => {
      if (this.socket !== socket) return;
      this.lastSeenAt = Date.now();
      const message = parseServerMessage(event.data);
      if (message) this.handlers.onMessage(message);
    };

    socket.onerror = () => {
      // Let onclose drive reconnect; closing here makes sure it fires.
      try {
        socket.close();
      } catch {
        /* already closing */
      }
    };

    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.stopHeartbeat();
      if (this.intentionalClose) {
        this.setState('closed');
        return;
      }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    this.setState('reconnecting');
    const backoff = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** this.attempt);
    const jitter = Math.random() * 250;
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => this.openSocket(), backoff + jitter);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.isOpen) return;
      if (Date.now() - this.lastSeenAt > DEAD_AFTER_MS) {
        // No pong (or anything else) for a long while: recycle the socket
        // so the normal reconnect path takes over.
        this.socket?.close();
        return;
      }
      this.send({ type: 'ping' });
    }, HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearTimers(): void {
    this.stopHeartbeat();
    this.clearReconnectTimer();
  }

  private setState(state: SocketState): void {
    if (this.state === state) return;
    this.state = state;
    this.handlers.onStateChange(state);
  }
}

function parseServerMessage(raw: unknown): ServerMessage | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      typeof (parsed as { type?: unknown }).type === 'string'
    ) {
      return parsed as ServerMessage;
    }
  } catch {
    /* malformed frame: ignore */
  }
  return null;
}
