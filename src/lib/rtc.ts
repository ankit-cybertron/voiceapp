// GapShap peer connection: one anonymous voice call.
//
// Perfect negotiation: both sides run this same code, and the `polite`
// flag assigned by the server at match time decides who rolls back when
// offers collide. Opus is preferred where the browser lets us reorder
// codecs, and the sender is capped at 32 kbit/s — plenty for one voice,
// kind to slow connections. A failed or long-disconnected ICE state
// triggers a bounded number of ICE restarts before giving up.

import type { SignalData } from './client';

export type ConnectionKind = 'direct' | 'relay' | 'unknown';

export interface PeerCallbacks {
  /** Send this to the other peer over the signalling socket. */
  onSignal: (data: SignalData) => void;
  /** The remote voice stream, for level metering. */
  onRemoteStream: (stream: MediaStream) => void;
  onConnectionState: (state: RTCPeerConnectionState) => void;
  /** The browser refused to start remote audio without a tap. */
  onAudioBlocked: () => void;
}

export interface PeerOptions {
  polite: boolean;
  iceServers: RTCIceServer[];
  localStream: MediaStream;
  remoteAudio: HTMLAudioElement | null;
  callbacks: PeerCallbacks;
}

const MAX_BITRATE = 32_000;
const MAX_ICE_RESTARTS = 3;
const DISCONNECTED_GRACE_MS = 5_000;

export class PeerSession {
  private readonly pc: RTCPeerConnection;
  private readonly polite: boolean;
  private readonly localStream: MediaStream;
  private readonly remoteAudio: HTMLAudioElement | null;
  private readonly callbacks: PeerCallbacks;
  private readonly remoteStream = new MediaStream();
  private attachedStream: MediaStream | null = null;

  private closed = false;
  private makingOffer = false;
  private ignoreOffer = false;
  private settingRemoteAnswer = false;
  private iceRestarts = 0;
  private lastRestartAt = 0;
  private disconnectedTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: PeerOptions) {
    this.polite = options.polite;
    this.localStream = options.localStream;
    this.remoteAudio = options.remoteAudio;
    this.callbacks = options.callbacks;

    this.pc = new RTCPeerConnection({ iceServers: options.iceServers });

    for (const track of this.localStream.getAudioTracks()) {
      const sender = this.pc.addTrack(track, this.localStream);
      this.preferOpus(sender);
      void this.capBitrate(sender);
    }

    this.pc.onnegotiationneeded = () => {
      void this.negotiate();
    };

    this.pc.onicecandidate = (event) => {
      if (this.closed) return;
      this.callbacks.onSignal({
        candidate: event.candidate ? event.candidate.toJSON() : null,
      });
    };

    this.pc.ontrack = (event) => {
      if (this.closed) return;
      const stream = event.streams[0] ?? this.remoteStream;
      if (!event.streams[0]) {
        this.remoteStream.addTrack(event.track);
      }
      if (this.remoteAudio && this.remoteAudio.srcObject !== stream) {
        this.remoteAudio.srcObject = stream;
        this.attachedStream = stream;
      }
      this.callbacks.onRemoteStream(stream);
      void this.playAudio();
    };

    this.pc.onconnectionstatechange = () => {
      if (this.closed) return;
      const state = this.pc.connectionState;
      if (state === 'connected') {
        // setParameters can fail before negotiation in some browsers;
        // re-apply the cap now that media is flowing.
        for (const sender of this.pc.getSenders()) {
          void this.capBitrate(sender);
        }
      }
      this.callbacks.onConnectionState(state);
    };

    this.pc.oniceconnectionstatechange = () => {
      if (this.closed) return;
      const state = this.pc.iceConnectionState;
      if (state === 'connected' || state === 'completed') {
        this.iceRestarts = 0;
        this.clearDisconnectedTimer();
      } else if (state === 'failed') {
        this.restartIce();
      } else if (state === 'disconnected') {
        this.clearDisconnectedTimer();
        this.disconnectedTimer = setTimeout(() => {
          if (
            !this.closed &&
            (this.pc.iceConnectionState === 'disconnected' ||
              this.pc.iceConnectionState === 'failed')
          ) {
            this.restartIce();
          }
        }, DISCONNECTED_GRACE_MS);
      }
    };
  }

  /** Feed a signalling payload received from the other peer. */
  async handleSignal(data: SignalData): Promise<void> {
    if (this.closed) return;
    try {
      if ('description' in data) {
        const { description } = data;
        const readyForOffer =
          !this.makingOffer &&
          (this.pc.signalingState === 'stable' || this.settingRemoteAnswer);
        const offerCollision = description.type === 'offer' && !readyForOffer;
        this.ignoreOffer = !this.polite && offerCollision;
        if (this.ignoreOffer) return;

        this.settingRemoteAnswer = description.type === 'answer';
        await this.pc.setRemoteDescription(description);
        this.settingRemoteAnswer = false;

        if (description.type === 'offer') {
          await this.pc.setLocalDescription();
          this.sendLocalDescription();
        }
      } else if ('candidate' in data) {
        try {
          await this.pc.addIceCandidate(data.candidate ?? undefined);
        } catch (error) {
          // Candidates for an ignored offer are expected to fail.
          if (!this.ignoreOffer) throw error;
        }
      }
    } catch {
      // A single bad signalling message should not kill the call UI;
      // connection state changes surface real failures to the caller.
      this.settingRemoteAnswer = false;
    }
  }

  setMuted(muted: boolean): void {
    for (const track of this.localStream.getAudioTracks()) {
      track.enabled = !muted;
    }
  }

  /** Start (or retry) remote audio playback. False means a tap is needed. */
  async playAudio(): Promise<boolean> {
    if (!this.remoteAudio) return true;
    try {
      await this.remoteAudio.play();
      return true;
    } catch {
      if (!this.closed) this.callbacks.onAudioBlocked();
      return false;
    }
  }

  /** Whether media flows directly or through a relay, once connected. */
  async getConnectionKind(): Promise<ConnectionKind> {
    if (this.closed) return 'unknown';
    try {
      const stats = await this.pc.getStats();
      let kind: ConnectionKind = 'unknown';
      stats.forEach((report) => {
        if (report.type !== 'candidate-pair') return;
        const pair = report as RTCIceCandidatePairStats;
        if (pair.state !== 'succeeded' && !pair.nominated) return;
        const local = stats.get(pair.localCandidateId) as
          | (RTCStats & { candidateType?: string })
          | undefined;
        if (local) {
          kind = local.candidateType === 'relay' ? 'relay' : 'direct';
        }
      });
      return kind;
    } catch {
      return 'unknown';
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearDisconnectedTimer();
    this.pc.onnegotiationneeded = null;
    this.pc.onicecandidate = null;
    this.pc.ontrack = null;
    this.pc.onconnectionstatechange = null;
    this.pc.oniceconnectionstatechange = null;
    this.pc.close();
    if (this.remoteAudio && this.remoteAudio.srcObject === this.attachedStream) {
      this.remoteAudio.srcObject = null;
    }
    this.attachedStream = null;
  }

  private async negotiate(): Promise<void> {
    if (this.closed) return;
    try {
      this.makingOffer = true;
      await this.pc.setLocalDescription();
      this.sendLocalDescription();
    } catch {
      /* connection state will report a genuine failure */
    } finally {
      this.makingOffer = false;
    }
  }

  private sendLocalDescription(): void {
    const description = this.pc.localDescription;
    if (this.closed || !description) return;
    this.callbacks.onSignal({
      description: { type: description.type, sdp: description.sdp },
    });
  }

  private restartIce(): void {
    if (this.closed || this.iceRestarts >= MAX_ICE_RESTARTS) return;
    const now = Date.now();
    if (now - this.lastRestartAt < 3_000) return;
    this.lastRestartAt = now;
    this.iceRestarts += 1;
    try {
      this.pc.restartIce();
    } catch {
      /* older browser without restart support: connection state reports it */
    }
  }

  private preferOpus(sender: RTCRtpSender): void {
    try {
      const transceiver = this.pc
        .getTransceivers()
        .find((entry) => entry.sender === sender);
      if (!transceiver || typeof transceiver.setCodecPreferences !== 'function') {
        return;
      }
      const capabilities = RTCRtpReceiver.getCapabilities?.('audio');
      if (!capabilities) return;
      const codecs = [...capabilities.codecs].sort((a, b) => {
        const rank = (codec: RTCRtpCodec) =>
          codec.mimeType.toLowerCase() === 'audio/opus' ? 0 : 1;
        return rank(a) - rank(b);
      });
      transceiver.setCodecPreferences(codecs);
    } catch {
      /* codec ordering is a preference, never a requirement */
    }
  }

  private async capBitrate(sender: RTCRtpSender): Promise<void> {
    try {
      const parameters = sender.getParameters();
      if (!parameters.encodings || parameters.encodings.length === 0) {
        parameters.encodings = [{}];
      }
      if (parameters.encodings[0].maxBitrate === MAX_BITRATE) return;
      parameters.encodings[0].maxBitrate = MAX_BITRATE;
      await sender.setParameters(parameters);
    } catch {
      /* retried once connected; an uncapped voice stream still works */
    }
  }

  private clearDisconnectedTimer(): void {
    if (this.disconnectedTimer !== null) {
      clearTimeout(this.disconnectedTimer);
      this.disconnectedTimer = null;
    }
  }
}
