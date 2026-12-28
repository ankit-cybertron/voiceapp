<script lang="ts">
  import { onMount, tick } from 'svelte';
  import {
    GapShapClient,
    type ReportReason,
    type ServerMessage,
    type SignalData,
    type SocketState,
    type FriendInfo,
    type PendingRequest,
  } from './lib/client';
  import { PeerSession, type ConnectionKind } from './lib/rtc';
  import { getIdentity, type Identity } from './lib/identity';

  type Stage = 'home' | 'matching' | 'call' | 'calling' | 'report' | 'mic-error';
  type MicState = 'not-asked' | 'requesting' | 'on' | 'off' | 'blocked';

  interface MicErrorInfo {
    title: string;
    body: string;
    steps: string[];
  }

  const REASONS: { value: ReportReason; label: string; hint: string }[] = [
    { value: 'abuse', label: 'Abuse or harassment', hint: 'Gaali, threats, hate speech' },
    { value: 'sexual', label: 'Sexual content', hint: 'Unwanted explicit talk' },
    {
      value: 'personal-details',
      label: 'Asked for personal details',
      hint: 'Number, social handle, address, money',
    },
    { value: 'under-18', label: 'Seemed under 18', hint: 'Instant review' },
  ];

  // How long a dropped socket gets to come back before we stop searching
  // and switch the mic off, so nobody is matched while away from the page.
  const appVersion = __APP_VERSION__;
  const RECONNECT_GRACE_MS = 20_000;
  const CALL_FAIL_GRACE_MS = 8_000;
  const CONNECT_DEADLINE_MS = 25_000;

  let stage = $state<Stage>('home');
  // Returning users who already confirmed 18+ skip the checkbox; the
  // confirmation is stored only in this browser's local storage.
  let ageRemembered = $state(
    typeof localStorage !== 'undefined' &&
      localStorage.getItem('gapshap:age-confirmed') === '1',
  );
  let ageChecked = $state(ageRemembered);
  let starting = $state(false);
  let duplicateTab = $state(false);
  let online = $state<number | null>(null);
  let wsState = $state<SocketState>('connecting');
  let muted = $state(false);
  let speaking = $state(false);
  let peerMuted = $state(false);
  // In-call side chat: page memory only, never stored anywhere.
  let chatMessages = $state<{ from: 'me' | 'them'; text: string }[]>([]);
  let chatDraft = $state('');
  let chatBox = $state<HTMLDivElement | null>(null);
  let lastChatAt = 0;
  let waitSec = $state(0);
  let callSec = $state(0);
  let micState = $state<MicState>('not-asked');
  let micError = $state<MicErrorInfo | null>(null);
  let connState = $state<RTCPeerConnectionState>('new');
  let connKind = $state<ConnectionKind>('unknown');
  let homeNote = $state('Ready when you are');
  let errorNote = $state('');
  let liveMessage = $state('');
  let audioBlocked = $state(false);
  let selectedReason = $state<ReportReason | null>(null);
  let reportSendFailed = $state(false);
  let reportAcked = $state(false);
  let identity = $state<Identity | null>(null);
  let friends = $state<FriendInfo[]>([]);
  let pendingReqs = $state<PendingRequest[]>([]);
  let nicknames = $state<Record<string, string>>((() => {
    try { return JSON.parse(localStorage.getItem('gapshap:nicknames') ?? '{}'); }
    catch { return {}; }
  })());
  let addCode = $state(new URLSearchParams(location.search).get('add') ?? '');
  // Friends live in a popup, not always on the home screen. An invite
  // link (?add=CODE) opens it straight away with the code prefilled.
  let friendsOpen = $state(addCode.trim() !== '');
  let codeResult = $state('');
  let friendReqFrom = $state<string | null>(null);
  let friendReqSent = $state(false);
  let friendReqDeclined = $state(false);
  let confirmRemove = $state<string | null>(null);
  let incomingCall = $state<{ fromUserId: string; fromCode: string } | null>(null);
  let isFriendCall = $state(false);
  let peerCode = $state('');
  let friendReqTimer: ReturnType<typeof setTimeout> | null = null;
  const onlineFriends = $derived(friends.filter((f) => f.online).length);
  const alreadyFriendsWithPeer = $derived(
    peerCode !== '' && friends.some((f) => f.code === peerCode),
  );
  let remoteAudio = $state<HTMLAudioElement | null>(null);
  let reportHeading = $state<HTMLHeadingElement | null>(null);

  // Non-reactive session machinery.
  let client: GapShapClient | null = null;
  let peer: PeerSession | null = null;
  let localStream: MediaStream | null = null;
  let pendingJoin = false;
  let pendingSignals: SignalData[] = [];
  let matchToken = 0;
  let waitStartedAt: number | null = null;
  let callStartedAt: number | null = null;
  let reconnectDeadline: ReturnType<typeof setTimeout> | null = null;
  let callFailTimer: ReturnType<typeof setTimeout> | null = null;
  let audioContext: AudioContext | null = null;
  let analyserSource: MediaStreamAudioSourceNode | null = null;
  let levelTimer: ReturnType<typeof setInterval> | null = null;
  let lastLoudAt = 0;
  let suppressErrorsUntil = 0;

  // ---------- derived display state ----------

  const onlineLabel = $derived(
    online === null ? 'Connecting…' : `${online} online`,
  );

  const pillLabel = $derived(
    duplicateTab
      ? 'Open in another tab'
      : wsState === 'open'
      ? onlineLabel
      : wsState === 'closed'
        ? 'Offline'
        : 'Reconnecting…',
  );



  const qualityText = $derived.by(() => {
    switch (stage) {
      case 'matching':
        return wsState === 'open' ? 'Finding someone for you' : 'Reconnecting…';
      case 'call':
        if (connState === 'disconnected') return 'Connection wobbling…';
        if (connState === 'failed') return 'Connection failed';
        if (connState !== 'connected') return 'Connecting your call…';
        return connKind === 'relay' ? 'Connected via relay' : 'Good connection';
      case 'report':
        return 'Disconnected';
      case 'mic-error':
        return 'Mic needed to talk';
      default:
        return homeNote;
    }
  });

  const qualityLevel = $derived.by(() => {
    if (stage === 'call') {
      if (connState === 'connected') return connKind === 'direct' ? 4 : 3;
      if (connState === 'disconnected' || connState === 'failed') return 1;
      return 2;
    }
    if (stage === 'matching') return wsState === 'open' ? 2 : 1;
    if (stage === 'home') return 3;
    return 0;
  });


  const speakingTagText = $derived.by(() => {
    if (peerMuted) return 'They are muted';
    if (muted) return 'You are muted';
    if (connState === 'failed') return 'Connection failed';
    if (connState !== 'connected') return 'Connecting…';
    if (speaking) return "They're speaking";
    return 'Connected — say hello';
  });

  const speakingTagClass = $derived(
    peerMuted ? 'peer-muted' : muted ? 'muted' : speaking && connState === 'connected' ? '' : 'idle',
  );

  const matchingSub = $derived.by(() => {
    if (wsState !== 'open') {
      return 'Connection dropped — reconnecting. Stay on this page and we will keep searching, or cancel below.';
    }
    if (online !== null && online <= 1) {
      return "You're the only person here right now. Stay on this page — we'll connect you the moment someone joins. We never connect you to a bot or a fake user.";
    }
    if (waitSec >= 60) {
      return "Still searching — it's quiet right now. Quiet hours can mean a longer wait; we'd rather be honest than fake a match.";
    }
    if (waitSec >= 25) {
      return 'Taking a little longer than usual. If nobody is free, we will say so plainly — no bots, no fake users.';
    }
    return "If nobody is free, we'll say so plainly. We never connect you to a bot or a fake user.";
  });

  // ---------- helpers ----------

  function formatPadded(totalSec: number): string {
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  function formatWait(totalSec: number): string {
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
  }

  function announce(message: string): void {
    liveMessage = message;
  }

  function hasLiveMic(): boolean {
    return (
      localStream !== null &&
      localStream.getAudioTracks().some((track) => track.readyState === 'live')
    );
  }

  function setMuted(next: boolean): void {
    muted = next;
    // Tell the other person, so their waves freeze red while we are muted.
    if (peer && stage === 'call') {
      client?.send({ type: 'signal', data: { mute: next } });
    }
    if (peer) {
      peer.setMuted(next);
    } else if (localStream) {
      for (const track of localStream.getAudioTracks()) track.enabled = !next;
    }
  }

  function stopMic(): void {
    if (localStream) {
      for (const track of localStream.getTracks()) track.stop();
      localStream = null;
    }
    if (micState !== 'blocked') micState = 'off';
  }

  function closePeer(): void {
    matchToken += 1;
    pendingSignals = [];
    if (callFailTimer !== null) {
      clearTimeout(callFailTimer);
      callFailTimer = null;
    }
    peer?.close();
    peer = null;
    stopLevelMeter();
    speaking = false;
    peerMuted = false;
    chatMessages = [];
    chatDraft = '';
    friendReqFrom = null;
    friendReqSent = false;
    friendReqDeclined = false;
    if (friendReqTimer !== null) { clearTimeout(friendReqTimer); friendReqTimer = null; }
    audioBlocked = false;
    connState = 'new';
    connKind = 'unknown';
    callStartedAt = null;
    if (remoteAudio) remoteAudio.srcObject = null;
  }

  function clearReconnectDeadline(): void {
    if (reconnectDeadline !== null) {
      clearTimeout(reconnectDeadline);
      reconnectDeadline = null;
    }
  }

  function armReconnectDeadline(): void {
    clearReconnectDeadline();
    reconnectDeadline = setTimeout(() => {
      reconnectDeadline = null;
      if (wsState === 'open') return;
      if (stage !== 'matching' && stage !== 'call') return;
      pendingJoin = false;
      closePeer();
      stopMic();
      stage = 'home';
      homeNote = 'Connection lost — tap Start to try again';
      announce('Connection lost. Search stopped and your mic is off.');
    }, RECONNECT_GRACE_MS);
  }

  function goHome(note: string): void {
    closePeer();
    isFriendCall = false;
    pendingJoin = false;
    clearReconnectDeadline();
    stage = 'home';
    homeNote = note;
    announce(note);
  }

  // ---------- mic ----------

  async function acquireMic(): Promise<boolean> {
    if (hasLiveMic()) {
      micState = 'on';
      return true;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      micState = 'blocked';
      micError = {
        title: 'Mic is not available here',
        body: 'This browser or page cannot use a microphone. GapShap needs a secure (https) page in a browser with mic support.',
        steps: [
          'Open GapShap over https, not a plain http address.',
          'Try a current version of Chrome, Edge, Firefox or Safari.',
          'Then tap Try again below.',
        ],
      };
      return false;
    }
    micState = 'requesting';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      localStream = stream;
      micState = 'on';
      micError = null;
      for (const track of stream.getAudioTracks()) {
        track.enabled = !muted;
        track.addEventListener('ended', () => {
          if (localStream !== stream) return;
          micState = 'off';
          if (stage === 'call' || stage === 'matching') {
            errorNote = 'Your mic stopped — check it is still plugged in and allowed.';
            announce('Your microphone stopped.');
          }
        });
      }
      return true;
    } catch (error) {
      const name = error instanceof DOMException ? error.name : '';
      if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        micState = 'blocked';
        micError = {
          title: 'No microphone found',
          body: 'We could not find a mic on this device. GapShap is voice only, so there is no text mode to fall back to.',
          steps: [
            'Plug in a headset or check your built-in mic is enabled.',
            'Make sure no other app has claimed the mic exclusively.',
            'Then tap Try again below.',
          ],
        };
      } else if (name === 'NotReadableError' || name === 'AbortError') {
        micState = 'blocked';
        micError = {
          title: 'Mic is busy or unreadable',
          body: 'Another app may be using your microphone, or the system could not start it. GapShap is voice only, so there is no text mode to fall back to.',
          steps: [
            'Close other calling or recording apps.',
            'Unplug and reconnect your headset if you use one.',
            'Then tap Try again below.',
          ],
        };
      } else {
        micState = 'blocked';
        micError = {
          title: 'Mic permission needed',
          body: 'Tap Try again and allow the microphone in the popup. Nothing was recorded - we never got access.',
          steps: [],
        };
      }
      return false;
    }
  }

  // ---------- flow ----------

  async function start(): Promise<void> {
    if (starting || !ageChecked || duplicateTab) return;
    if (stage !== 'home' && stage !== 'mic-error') return;
    starting = true;
    errorNote = '';
    setMuted(false);
    const ok = await acquireMic();
    starting = false;
    if (!ok) {
      stage = 'mic-error';
      announce(micError?.title ?? 'Microphone unavailable.');
      return;
    }
    joinQueue();
  }

  function joinQueue(): void {
    isFriendCall = false;
    errorNote = '';
    setMuted(false);
    stage = 'matching';
    waitStartedAt = Date.now();
    waitSec = 0;
    callSec = 0;
    if (client?.isOpen) {
      pendingJoin = false;
      client.send({ type: 'join' });
    } else {
      pendingJoin = true;
      client?.connect();
      armReconnectDeadline();
    }
    announce('Searching for someone to talk to.');
  }

  function cancelSearch(): void {
    suppressErrorsUntil = Date.now() + 3000;
    pendingJoin = false;
    client?.send({ type: 'leave' });
    stopMic();
    goHome('Search cancelled');
  }

  function nextCall(): void {
    if (stage !== 'call') return;
    closePeer();
    setMuted(false);
    errorNote = '';
    stage = 'matching';
    waitStartedAt = Date.now();
    waitSec = 0;
    callSec = 0;
    if (client?.isOpen) {
      pendingJoin = false;
      client.send({ type: 'next' });
    } else {
      // After a reconnect the server sees a fresh, idle session, so a
      // plain join is the right way back into the queue.
      pendingJoin = true;
      armReconnectDeadline();
    }
    announce('Finding someone else.');
  }

  function endCall(): void {
    if (stage !== 'call') return;
    suppressErrorsUntil = Date.now() + 3000;
    client?.send({ type: 'end' });
    stopMic();
    goHome('Call ended — ready again');
  }

  function sendChat(): void {
    const text = chatDraft.trim().slice(0, 500);
    if (!text || stage !== 'call') return;
    const now = Date.now();
    if (now - lastChatAt < 400) return;
    lastChatAt = now;
    if (client?.send({ type: 'signal', data: { chat: text } })) {
      chatMessages = [...chatMessages.slice(-99), { from: 'me', text }];
      chatDraft = '';
      void tick().then(() => chatBox?.scrollTo({ top: chatBox.scrollHeight }));
    }
  }

  function toggleMute(): void {
    if (stage !== 'call') return;
    setMuted(!muted);
    announce(muted ? 'You are muted.' : 'Mic on.');
  }

  // Report disconnects first: the report goes out and the peer closes
  // immediately, before any reason is picked.
  function openReport(): void {
    if (stage !== 'call') return;
    selectedReason = null;
    reportAcked = false;
    reportSendFailed = !(client?.send({ type: 'report', reason: 'unspecified' }) ?? false);
    closePeer();
    stopMic();
    stage = 'report';
    announce("You're disconnected. That person can't reach you again from this session.");
    void tick().then(() => reportHeading?.focus());
  }

  // After reporting (or skipping the form), go straight back to searching
  // for the next person instead of landing on the home page. The mic was
  // stopped when the report opened, so ask for it again first; the browser
  // remembers the earlier allow, so normally no popup appears.
  async function resumeSearching(note: string): Promise<void> {
    const ok = await acquireMic();
    if (!ok) {
      stage = 'mic-error';
      announce(micError?.title ?? 'Microphone unavailable.');
      return;
    }
    joinQueue();
    errorNote = note;
    announce(note);
  }

  function submitReport(): void {
    if (!selectedReason) return;
    suppressErrorsUntil = Date.now() + 3000;
    const sent = client?.send({ type: 'report', reason: selectedReason }) ?? false;
    void resumeSearching(
      sent
        ? 'Blocked & reported — thank you. Finding someone else.'
        : "Disconnected. The report couldn't be sent — you appear to be offline. Finding someone else.",
    );
  }

  function skipReport(): void {
    suppressErrorsUntil = Date.now() + 3000;
    void resumeSearching('Finding someone else.');
  }

  function backFromMicError(): void {
    stage = 'home';
    homeNote = 'Ready when you are';
  }

  async function tapToHear(): Promise<void> {
    if (peer && (await peer.playAudio())) {
      audioBlocked = false;
    }
  }

  // ---------- friends ----------
  function sendFriendRequestInCall(): void {
    if (friendReqSent) return;
    if (client?.send({ type: 'friend-request-call' })) {
      friendReqSent = true;
      announce('Friend request sent.');
    }
  }
  function respondFriendRequest(accept: boolean): void {
    if (friendReqTimer !== null) { clearTimeout(friendReqTimer); friendReqTimer = null; }
    client?.send({ type: 'friend-request-respond', accept });
    friendReqFrom = null;
    announce(accept ? 'You are now friends.' : 'Friend request declined.');
  }
  function requestByCode(): void {
    const code = addCode.trim().toUpperCase();
    if (!code) return;
    codeResult = '';
    client?.send({ type: 'friend-code-request', code });
  }
  async function callFriend(f: FriendInfo): Promise<void> {
    if (!f.online || stage !== 'home') return;
    friendsOpen = false;
    errorNote = '';
    const ok = await acquireMic();
    if (!ok) { stage = 'mic-error'; return; }
    peerCode = f.code;
    stage = 'calling';
    client?.send({ type: 'friend-call', toUserId: f.userId });
    announce(`Calling ${nicknames[f.userId] || f.code}.`);
    setTimeout(() => {
      if (stage === 'calling') {
        client?.send({ type: 'friend-call-cancel' });
        stopMic();
        goHome('No answer — try again later.');
      }
    }, 30_000);
  }
  function cancelFriendCall(): void {
    client?.send({ type: 'friend-call-cancel' });
    stopMic();
    goHome('Call cancelled');
  }
  async function respondIncomingCall(accept: boolean): Promise<void> {
    const call = incomingCall;
    incomingCall = null;
    if (!call) return;
    if (!accept) {
      client?.send({ type: 'friend-call-respond', accept: false });
      return;
    }
    const ok = await acquireMic();
    if (!ok) {
      client?.send({ type: 'friend-call-respond', accept: false });
      stage = 'mic-error';
      return;
    }
    client?.send({ type: 'friend-call-respond', accept: true });
  }
  function setNickname(userId: string, name: string): void {
    nicknames = { ...nicknames, [userId]: name.slice(0, 24) };
    try { localStorage.setItem('gapshap:nicknames', JSON.stringify(nicknames)); } catch { /* noop */ }
  }
  function copyInvite(): void {
    if (!identity) return;
    const link = `${location.origin}${location.pathname}?add=${identity.code}`;
    void navigator.clipboard?.writeText(link).catch(() => undefined);
    codeResult = 'Your invite link is copied. Send it to a friend.';
  }

  // ---------- server messages ----------

  function handleServerMessage(message: ServerMessage): void {
    switch (message.type) {
      case 'welcome':
      case 'queued':
      case 'pong':
        online = message.online;
        break;
      case 'matched':
        if (stage !== 'matching' && stage !== 'calling' && stage !== 'home') {
          // Stale match (for example we cancelled just as it landed):
          // free the room instead of joining a call nobody asked for.
          client?.send({ type: 'end' });
          return;
        }
        void handleMatched(message);
        break;
      case 'signal':
        if ('chat' in message.data) {
          const text = String(message.data.chat).slice(0, 500);
          if (text) {
            chatMessages = [...chatMessages.slice(-99), { from: 'them', text }];
            void tick().then(() => chatBox?.scrollTo({ top: chatBox.scrollHeight }));
          }
        } else if ('mute' in message.data) {
          peerMuted = message.data.mute;
          if (peerMuted) speaking = false;
        } else if (peer) {
          void peer.handleSignal(message.data);
        } else if (stage === 'call') {
          pendingSignals.push(message.data);
        }
        break;
      case 'peer-left':
        if (stage === 'call') {
          const wasFriend = isFriendCall;
          closePeer();
          setMuted(false);
          if (wasFriend) {
            stopMic();
            goHome('Call ended — ready again');
            break;
          }
          stage = 'matching';
          waitStartedAt = Date.now();
          waitSec = 0;
          callSec = 0;
          if (client?.isOpen) {
            pendingJoin = false;
            client.send({ type: 'join' });
          } else {
            pendingJoin = true;
            armReconnectDeadline();
          }
          announce('Stranger disconnected. Finding someone else.');
        }
        break;
      case 'friends':
        friends = message.friends;
        pendingReqs = message.pending;
        break;
      case 'friend-presence':
        friends = friends.map((f) =>
          f.userId === message.userId ? { ...f, online: message.online } : f);
        break;
      case 'friend-request-incoming':
        friendReqFrom = message.fromCode;
        announce('They want to add you as a friend.');
        if (friendReqTimer !== null) clearTimeout(friendReqTimer);
        friendReqTimer = setTimeout(() => {
          friendReqFrom = null;
          client?.send({ type: 'friend-request-respond', accept: false });
        }, 15_000);
        break;
      case 'friend-request-result':
        announce(message.accepted ? 'You are now friends.' : 'They declined the friend request.');
        if (!message.accepted) {
          errorNote = 'They declined the friend request.';
          friendReqDeclined = true;
        }
        break;
      case 'friend-code-result':
        codeResult = message.message;
        if (message.ok) addCode = '';
        break;
      case 'friend-added':
        if (!friends.some((f) => f.userId === message.friend.userId)) {
          friends = [...friends, message.friend];
        }
        friendReqSent = true;
        announce('You are now friends.');
        break;
      case 'friend-removed':
        friends = friends.filter((f) => f.userId !== message.userId);
        break;
      case 'incoming-call':
        if (stage === 'home') {
          incomingCall = { fromUserId: message.fromUserId, fromCode: message.fromCode };
          announce('Your friend is calling.');
          const fromId = message.fromUserId;
          setTimeout(() => {
            if (incomingCall?.fromUserId === fromId) incomingCall = null;
          }, 30_000);
        } else {
          client?.send({ type: 'friend-call-respond', accept: false });
        }
        break;
      case 'friend-call-result':
        if (stage === 'calling') {
          stopMic();
          goHome(
            message.status === 'busy' ? 'They are busy right now.'
            : message.status === 'offline' ? 'They are offline.'
            : message.status === 'declined' ? 'They declined the call.'
            : 'Call cancelled.');
        }
        break;
      case 'reported':
        reportAcked = true;
        if (stage === 'home') {
          homeNote = 'Blocked & reported — thank you';
          announce('Report received. Thank you.');
        }
        break;
      case 'error':
        // Errors during/just after a report or teardown are stale and
        // not actionable: we are already disconnected, which is the
        // part that matters.
        if (stage !== 'report' && Date.now() > suppressErrorsUntil) {
          errorNote = message.message;
          announce(message.message);
        }
        break;
    }
  }

  async function handleMatched(
    message: Extract<ServerMessage, { type: 'matched' }>,
  ): Promise<void> {
    const token = matchToken + 1;
    matchToken = token;
    isFriendCall = !!message.friend;
    peerCode = message.peerCode ?? '';
    stage = 'call';
    callStartedAt = null;
    callSec = 0;
    connState = 'connecting';
    setMuted(false);
    announce('Matched. Connecting your call.');
    if (callFailTimer !== null) clearTimeout(callFailTimer);
    callFailTimer = setTimeout(() => {
      if (stage !== 'call' || connState === 'connected') return;
      client?.send({ type: 'end' });
      closePeer();
      if (isFriendCall) {
        stopMic();
        goHome("That call couldn't connect — try again.");
      } else {
        void resumeSearching("That call couldn't connect. Finding someone else.");
      }
    }, CONNECT_DEADLINE_MS);

    if (!hasLiveMic()) {
      const ok = await acquireMic();
      if (token !== matchToken || stage !== 'call') return;
      if (!ok) {
        client?.send({ type: 'end' });
        stage = 'mic-error';
        announce(micError?.title ?? 'Microphone unavailable.');
        return;
      }
    }
    if (!localStream) return;

    const session = new PeerSession({
      polite: message.polite,
      iceServers: message.iceServers,
      localStream,
      remoteAudio,
      callbacks: {
        onSignal: (data) => {
          client?.send({ type: 'signal', data });
        },
        onRemoteStream: (stream) => {
          startLevelMeter(stream);
        },
        onConnectionState: (state) => {
          if (peer !== session) return;
          connState = state;
          if (state === 'connected') {
            if (callFailTimer !== null) {
              clearTimeout(callFailTimer);
              callFailTimer = null;
            }
            if (callStartedAt === null) callStartedAt = Date.now();
            announce('Connected — say hello.');
          }
        },
        onAudioBlocked: () => {
          if (peer === session) audioBlocked = true;
        },
      },
    });
    peer = session;

    const buffered = pendingSignals;
    pendingSignals = [];
    for (const data of buffered) {
      void session.handleSignal(data);
    }
  }

  function handleSocketState(state: SocketState): void {
    wsState = state;
    if (state === 'open') {
      clearReconnectDeadline();
      if (pendingJoin && stage === 'matching') {
        pendingJoin = false;
        client?.send({ type: 'join' });
      }
      return;
    }
    if (state === 'reconnecting' || state === 'connecting') {
      if (stage === 'call' && isFriendCall) {
        closePeer();
        stopMic();
        goHome('Connection dropped — call ended.');
      } else if (stage === 'call') {
        closePeer();
        setMuted(false);
        stage = 'matching';
        waitStartedAt = Date.now();
        waitSec = 0;
        callSec = 0;
        pendingJoin = true;
        armReconnectDeadline();
        announce('Connection dropped. Reconnecting and searching again.');
      } else if (stage === 'matching') {
        pendingJoin = true;
        armReconnectDeadline();
      }
    }
  }

  // ---------- remote speaking meter ----------

  function startLevelMeter(stream: MediaStream): void {
    stopLevelMeter();
    try {
      const AudioContextCtor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioContextCtor) return;
      audioContext ??= new AudioContextCtor();
      void audioContext.resume().catch(() => undefined);
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 512;
      analyserSource = audioContext.createMediaStreamSource(stream);
      analyserSource.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      levelTimer = setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const sample of samples) sum += sample * sample;
        const rms = Math.sqrt(sum / samples.length);
        if (rms > 0.02) lastLoudAt = Date.now();
        speaking = Date.now() - lastLoudAt < 450;
      }, 120);
    } catch {
      speaking = false;
    }
  }

  function stopLevelMeter(): void {
    if (levelTimer !== null) {
      clearInterval(levelTimer);
      levelTimer = null;
    }
    try {
      analyserSource?.disconnect();
    } catch {
      /* already disconnected */
    }
    analyserSource = null;
  }

  // ---------- lifecycle ----------

  onMount(() => {
    // One active session per browser: a second tab/window is blocked so
    // the same person cannot queue twice or match themselves. The owning
    // tab heartbeats a localStorage lock; a stale lock (closed tab) frees
    // the slot within a few seconds.
    const tabId =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : String(Math.random());
    const LOCK_KEY = 'gapshap:active-tab';
    const readLock = (): { id: string; ts: number } | null => {
      try {
        const raw = localStorage.getItem(LOCK_KEY);
        return raw ? (JSON.parse(raw) as { id: string; ts: number }) : null;
      } catch {
        return null;
      }
    };
    const claimLock = () => {
      try {
        localStorage.setItem(LOCK_KEY, JSON.stringify({ id: tabId, ts: Date.now() }));
      } catch {
        /* storage unavailable: allow the session */
      }
    };
    const existing = readLock();
    if (existing && existing.id !== tabId && Date.now() - existing.ts < 3500) {
      duplicateTab = true;
    } else {
      claimLock();
    }
    const lockTimer = setInterval(() => {
      const lock = readLock();
      if (!duplicateTab) {
        if (lock && lock.id !== tabId && Date.now() - lock.ts < 3500) {
          // Another tab took over: end anything here and block this tab.
          duplicateTab = true;
          closePeer();
          stopMic();
          client?.close();
          stage = 'home';
        } else {
          claimLock();
        }
      } else if (!lock || Date.now() - lock.ts >= 3500) {
        // Owning tab closed: take over cleanly.
        claimLock();
        location.reload();
      }
    }, 1000);
    const releaseLock = () => {
      const lock = readLock();
      if (lock?.id === tabId) {
        try {
          localStorage.removeItem(LOCK_KEY);
        } catch {
          /* ignore */
        }
      }
    };
    window.addEventListener('pagehide', releaseLock);

    client = new GapShapClient({
      onMessage: handleServerMessage,
      onStateChange: handleSocketState,
      onOpen: () => {
        void (async () => {
          const id = identity ?? (await getIdentity().catch(() => null));
          if (!id || !client) return;
          identity = id;
          const { ts, sig } = await id.signHello();
          client.send({
            type: 'hello', userId: id.userId, code: id.code,
            pubKey: id.pubKeyB64, ts, sig,
          });
        })();
      },
    });
    void getIdentity().then((id) => { identity = id; }).catch(() => undefined);
    if (!duplicateTab) client.connect();

    const tickTimer = setInterval(() => {
      if (stage === 'matching' && waitStartedAt !== null) {
        waitSec = Math.floor((Date.now() - waitStartedAt) / 1000);
      }
      if (stage === 'call' && callStartedAt !== null) {
        callSec = Math.floor((Date.now() - callStartedAt) / 1000);
      }
    }, 500);

    const statsTimer = setInterval(() => {
      const session = peer;
      if (!session || stage !== 'call' || connState !== 'connected') return;
      void session.getConnectionKind().then((kind) => {
        if (peer === session) connKind = kind;
      });
    }, 3000);

    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && friendsOpen) {
        friendsOpen = false;
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === 'm' && stage === 'call') {
        toggleMute();
      } else if (key === 'n' && stage === 'call' && !isFriendCall) {
        nextCall();
      } else if (key === 'escape') {
        if (stage === 'report') skipReport();
        else if (stage === 'matching') cancelSearch();
        else if (stage === 'call') endCall();
        else if (stage === 'calling') cancelFriendCall();
        else if (stage === 'mic-error') backFromMicError();
      }
    };
    window.addEventListener('keydown', onKeydown);

    const onPageHide = () => {
      if (stage === 'call') client?.send({ type: 'end' });
      else if (stage === 'matching') client?.send({ type: 'leave' });
    };
    window.addEventListener('pagehide', onPageHide);

    return () => {
      clearInterval(lockTimer);
      window.removeEventListener('pagehide', releaseLock);
      releaseLock();
      clearInterval(tickTimer);
      clearInterval(statsTimer);
      window.removeEventListener('keydown', onKeydown);
      window.removeEventListener('pagehide', onPageHide);
      clearReconnectDeadline();
      closePeer();
      stopMic();
      client?.close();
      client = null;
      void audioContext?.close().catch(() => undefined);
      audioContext = null;
    };
  });
</script>

<div class="app" class:in-call={stage === 'call'}>
  <header class="topbar">
    <div class="brand">
      <img class="brand-icon" src="/icon.svg" alt="" aria-hidden="true" />
      <span class="brand-name">GapShap</span>
      <span class="brand-version" aria-label="App version">v{appVersion}</span>
    </div>
    <div class="top-meta">
      <span class="pill" class:reconnecting={wsState !== 'open'}>
        <span class="live-dot" aria-hidden="true">●</span>
        {pillLabel}
      </span>
    </div>
  </header>

  <main class="dash">
    <!-- Centre: single-page stage, every state swaps here -->
    <section class="stage" aria-label="GapShap call stage">
      {#if stage === 'call'}
      <div class="stage-top">
        <div>
          <div class="timer">{formatPadded(callSec)}</div>
          <div class="quality">
            <span class="bars" data-level={qualityLevel} aria-hidden="true">
              <i></i><i></i><i></i><i></i>
            </span>
            <span>{qualityText}</span>
          </div>
        </div>
        <button class="report-btn" type="button" onclick={openReport}>
          Report / Block
        </button>
      </div>
      {/if}

      {#if errorNote && stage !== 'report'}
        <div class="banner" role="alert">
          <p>{errorNote}</p>
          <button type="button" aria-label="Dismiss" onclick={() => (errorNote = '')}>
            ×
          </button>
        </div>
      {/if}

      {#if stage === 'home'}
        <div class="view">
          {#if homeNote !== 'Ready when you are'}
            <p class="home-note" role="status">{homeNote}</p>
          {/if}
          <div class="wave" aria-hidden="true">
            <i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i>
          </div>
          <h1>Baat karo,<br /><em>bina naam ke.</em></h1>
          <p class="sub">
            One stranger. Voice only. <b>No signup, no profile, no video.</b>
            Skip anytime — the next person is one tap away.
          </p>
          {#if !ageRemembered}
            <label class="check">
              <input
                type="checkbox"
                bind:checked={ageChecked}
                onchange={() => {
                  if (ageChecked) {
                    ageRemembered = true;
                    localStorage.setItem('gapshap:age-confirmed', '1');
                  }
                }}
              />
            <span>
              <b>I'm 18 or older</b> and I agree to the house rules: no abuse, no
              recording others, no asking for numbers or money.
              </span>
            </label>
          {/if}
          <button
            class="cta"
            type="button"
            disabled={!ageChecked || starting}
            onclick={start}
          >
            {starting ? 'Asking for mic…' : 'Start talking'}
            <small>Mic permission is asked next — only for this call</small>
          </button>
          {#if ageRemembered}
            <p class="fineprint">18+ · No abuse, recording, or asking for numbers or money.</p>
          {/if}
          <p class="fineprint">
            Keep this page open during your call — calling pauses if you switch apps.
            Headphones stop echo and keep it private.
          </p>
          <button
            class="friends-btn"
            type="button"
            aria-haspopup="dialog"
            onclick={() => (friendsOpen = true)}
          >
            <span>Friends</span>
            {#if pendingReqs.length > 0}
              <span class="friends-badge" aria-label={`${pendingReqs.length} pending friend requests`}>{pendingReqs.length}</span>
            {/if}
            {#if onlineFriends > 0}
              <span class="friends-online">{onlineFriends} online</span>
            {/if}
          </button>
        </div>
      {:else if stage === 'matching'}
        <div class="view">
          <div class="ring-wrap" aria-hidden="true">
            <div class="ring">
              <div class="core">
                <div><b>{formatWait(waitSec)}</b><span>searching</span></div>
              </div>
            </div>
          </div>
          <h1 class="small">Finding someone…</h1>
          <p class="sub">{matchingSub}</p>
          <div class="spacer"></div>
          <button class="ghost" type="button" onclick={cancelSearch}>
            Cancel search
          </button>
          <p class="fineprint">
            Your mic stays on this device until you're matched. Nothing is sent yet.
          </p>
        </div>
      {:else if stage === 'calling'}
        <div class="view">
          <div class="ring-wrap" aria-hidden="true">
            <div class="ring"><div class="core"><div><span>calling</span></div></div></div>
          </div>
          <h1 class="small">Calling {friends.find((f) => f.code === peerCode && nicknames[f.userId]) ? nicknames[friends.find((f) => f.code === peerCode)!.userId] : peerCode}…</h1>
          <p class="sub">Waiting for them to accept. Voice and chat start when they pick up.</p>
          <div class="spacer"></div>
          <button class="ghost" type="button" onclick={cancelFriendCall}>Cancel call</button>
        </div>
      {:else if stage === 'call'}
        <div class="view call-layout">
          <div class="call-main">
          <div class="avatar-ring" class:speaking={speaking && !peerMuted} class:peer-muted={peerMuted} aria-hidden="true">
            <div class="avatar">
              <svg
                width="60"
                height="60"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
              >
                <path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4" />
              </svg>
            </div>
          </div>
          <p class="who">{isFriendCall ? (friends.find((f) => f.code === peerCode && nicknames[f.userId]) ? nicknames[friends.find((f) => f.code === peerCode)!.userId] : peerCode || 'Friend') : 'Stranger'}</p>
          <span class="speaking-tag {speakingTagClass}">
            <i aria-hidden="true"></i>{speakingTagText}
          </span>
          <div
            class="wave call-wave"
            class:peer-muted={peerMuted}
            class:still={!speaking && !peerMuted}
            aria-hidden="true"
          >
            <i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i>
          </div>
          {#if audioBlocked}
            <button class="audio-tap" type="button" onclick={tapToHear}>
              Tap to hear them
            </button>
          {/if}
          <div class="spacer"></div>
          <div class="controls" class:two={isFriendCall}>
            <button
              class="ctl"
              class:muted
              type="button"
              aria-pressed={muted}
              onclick={toggleMute}
            >
              <svg
                width="25"
                height="25"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
              >
                <rect x="9" y="3" width="6" height="11" rx="3" />
                <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
                {#if muted}
                  <path d="M4 4l16 16" />
                {/if}
              </svg>
              <span>{muted ? 'Unmute' : 'Mute'}</span>
              <small>{muted ? 'Mic off' : 'Mic on'} · M</small>
            </button>
            {#if !isFriendCall}
            <button class="ctl next" type="button" onclick={nextCall}>
              <svg
                width="25"
                height="25"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.4"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M5 5l8 7-8 7zM15 5v14" />
              </svg>
              Next<small>New stranger · N</small>
            </button>
            {/if}
            <button class="ctl end" type="button" onclick={endCall}>
              <svg
                width="25"
                height="25"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M4 14c5-4 11-4 16 0l-2 4h-4l-2-3-2 3H6z" />
              </svg>
              End<small>Hang up · Esc</small>
            </button>
          </div>
          <p class="fineprint">
            {isFriendCall ? 'End is instant.' : 'Next and End are instant.'}
            <b>Report disconnects first</b>, then asks why.
          </p>
          </div>
          <aside class="chat" aria-label="In-call chat">
            <div class="chat-head">
              <p class="chat-title">Chat</p>
              {#if !isFriendCall && !alreadyFriendsWithPeer}
                <button type="button" class="mini-btn accept" disabled={friendReqSent} onclick={sendFriendRequestInCall}>
                  {friendReqDeclined ? 'Request declined' : friendReqSent ? 'Request sent' : 'Add friend'}
                </button>
              {/if}
            </div>
            <div class="chat-log" bind:this={chatBox} aria-live="polite">
              {#if chatMessages.length === 0}
                <p class="chat-empty">Chat here during the call. Messages are not stored and disappear when the call ends.</p>
              {/if}
              {#each chatMessages as msg, i (i)}
                <p class="chat-msg" class:me={msg.from === 'me'}>{msg.text}</p>
              {/each}
            </div>
            <div class="chat-row">
              <input
                type="text"
                maxlength="500"
                placeholder="Type a message…"
                aria-label="Chat message"
                bind:value={chatDraft}
                onkeydown={(e) => {
                  if (e.key === 'Enter') sendChat();
                }}
              />
              <button type="button" onclick={sendChat} disabled={!chatDraft.trim()}>
                Send
              </button>
            </div>
          </aside>
        </div>
      {:else if stage === 'mic-error'}
        <div class="view">
          <div class="mic-icon" aria-hidden="true">
            <svg
              width="40"
              height="40"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
            >
              <rect x="9" y="3" width="6" height="11" rx="3" />
              <path d="M5 11a7 7 0 0 0 14 0M12 18v3M4 4l16 16" />
            </svg>
          </div>
          <h1 class="small">{micError?.title ?? 'Microphone unavailable'}</h1>
          <p class="sub">{micError?.body}</p>
          {#if micError && micError.steps.length > 0}
            {@const err = micError}
            <div class="howto">
              <b>To fix it:</b>
              <ol>
                {#each err.steps as step (step)}
                  <li>{step}</li>
                {/each}
              </ol>
            </div>
          {/if}
          <button class="cta" type="button" disabled={starting} onclick={start}>
            {starting ? 'Asking for mic…' : 'Try again'}
            <small>We ask for mic permission again — only for the call</small>
          </button>
          <div class="spacer"></div>
          <button class="ghost" type="button" onclick={backFromMicError}>
            Back to start
          </button>
          <p class="fineprint">
            GapShap is voice only, so there is no text mode to fall back to.
          </p>
        </div>
      {:else if stage === 'report'}

        <div
          class="overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="report-title"
        >
          <div class="sheet">
            <div class="grab" aria-hidden="true"></div>
            <h2 id="report-title" tabindex="-1" bind:this={reportHeading}>
              You're disconnected.
            </h2>
            <p>That person can't reach you again from this session. What happened?</p>
            {#if reportSendFailed}
              <p class="offline-note">
                You're offline, so the disconnect report may not have reached us.
                You're still disconnected here and your mic is off.
              </p>
            {:else if reportAcked}
              <p>We've logged the disconnect. Adding a reason helps us act on it.</p>
            {/if}
            {#each REASONS as reason (reason.value)}
              <button
                class="reason"
                type="button"
                aria-pressed={selectedReason === reason.value}
                onclick={() => (selectedReason = reason.value)}
              >
                {reason.label}<small>{reason.hint}</small>
              </button>
            {/each}
            <div class="sheet-actions">
            <button
              class="danger-cta"
              type="button"
              disabled={!selectedReason}
              onclick={submitReport}
            >
              Block &amp; report
            </button>
            <button class="ghost" type="button" onclick={skipReport}>
              Skip — keep searching
            </button>
            </div>
          </div>
        </div>
      {/if}
    </section>

  </main>

  {#if friendsOpen}
    <div
      class="overlay friends-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="friends-title"
      onclick={(e) => { if (e.target === e.currentTarget) friendsOpen = false; }}
    >
      <div class="sheet friends-sheet">
        <div class="friends-popup-head">
          <h2 id="friends-title">Friends</h2>
          <button type="button" class="friends-close" aria-label="Close friends" onclick={() => (friendsOpen = false)}>×</button>
        </div>
        <div class="friends" aria-label="Friends">
          <div class="friends-head">
              {#if identity}
              <button type="button" class="my-code" title="Copy your friend code" onclick={() => {
                if (identity) void navigator.clipboard?.writeText(identity.code).catch(() => undefined);
                codeResult = 'Your friend code is copied.';
              }}>Your code: {identity.code}</button>
            {/if}
          </div>
          <p class="friends-sub">
            Your code lives in this browser. Share it or your link; friends
            can call you directly here.
          </p>
          <div class="friend-add">
            <input
              type="text"
              placeholder="Enter friend code"
              aria-label="Friend code"
              bind:value={addCode}
              oninput={() => (addCode = addCode.toUpperCase())}
              onkeydown={(e) => { if (e.key === 'Enter') requestByCode(); }}
            />
            <button type="button" onclick={requestByCode} disabled={!addCode.trim()}>Add</button>
            <button type="button" onclick={copyInvite}>Copy invite link</button>
          </div>
          {#if codeResult}<p class="friends-note" role="status">{codeResult}</p>{/if}
          {#each pendingReqs as req (req.fromUserId)}
            <div class="friend-row">
              <span class="friend-name">{req.fromCode} wants to be friends</span>
              <button type="button" class="mini-btn accept" onclick={() =>
                client?.send({ type: 'friend-request-decide', fromUserId: req.fromUserId, accept: true })}>Accept</button>
              <button type="button" class="mini-btn" onclick={() =>
                client?.send({ type: 'friend-request-decide', fromUserId: req.fromUserId, accept: false })}>Decline</button>
            </div>
          {/each}
          {#if friends.length === 0 && pendingReqs.length === 0}
            <p class="friends-empty">No friends yet. Add one during a call, or share your code above.</p>
          {/if}
          {#each friends as f (f.userId)}
            <div class="friend-row">
              <span class="presence" class:on={f.online} aria-hidden="true"></span>
              <input
                class="friend-nick"
                aria-label={`Nickname for ${f.code}`}
                placeholder="Nickname (optional)" maxlength="24"
                value={nicknames[f.userId] ?? ''}
                oninput={(e) => setNickname(f.userId, e.currentTarget.value)}
              />
              <span class="friend-code">{f.code}</span>
              <button type="button" class="mini-btn accept" disabled={!f.online} onclick={() => void callFriend(f)}>
                {f.online ? 'Call' : 'Offline'}
              </button>
              <button type="button" class="mini-btn" aria-label={`Remove ${f.code}`} onclick={() => {
                if (confirmRemove === f.userId) {
                  confirmRemove = null;
                  client?.send({ type: 'unfriend', userId: f.userId });
                } else confirmRemove = f.userId;
              }}>{confirmRemove === f.userId ? 'Confirm remove?' : 'Remove'}</button>
            </div>
          {/each}
        </div>
      </div>
    </div>
  {/if}

  {#if friendReqFrom !== null && stage === 'call'}
    <div class="overlay popup-overlay" role="dialog" aria-modal="true" aria-labelledby="freq-title">
      <div class="sheet popup-sheet">
        <h2 id="freq-title">They want to add you as a friend</h2>
        <p>{friendReqFrom} can then call you directly on GapShap. No name or number is shared. The call keeps running either way. This request expires in 15 seconds.</p>
        <div class="popup-actions">
          <button class="cta popup-accept" type="button" autofocus onclick={() => respondFriendRequest(true)}>Accept</button>
          <button class="ghost" type="button" onclick={() => respondFriendRequest(false)}>Decline</button>
        </div>
      </div>
    </div>
  {/if}

  {#if incomingCall}
    <div class="overlay popup-overlay" role="dialog" aria-modal="true" aria-labelledby="incall-title">
      <div class="sheet popup-sheet">
        <h2 id="incall-title">Your friend is calling</h2>
        <p>{incomingCall.fromCode} wants to talk. Voice and chat, nothing stored.</p>
        <div class="popup-actions">
          <button class="cta popup-accept" type="button" autofocus onclick={() => void respondIncomingCall(true)}>Accept</button>
          <button class="ghost" type="button" onclick={() => void respondIncomingCall(false)}>Decline</button>
        </div>
      </div>
    </div>
  {/if}

  {#if duplicateTab}
    <div class="overlay" role="dialog" aria-modal="true" aria-labelledby="dup-title">
      <div class="sheet">
        <h2 id="dup-title">GapShap is already open</h2>
        <p>
          Only one GapShap session can run in this browser at a time. Close
          this tab, or take over here and the other tab will be blocked.
        </p>
        <button
          class="cta"
          type="button"
          autofocus
          onclick={() => {
            try {
              localStorage.removeItem('gapshap:active-tab');
            } catch {
              /* ignore */
            }
            location.reload();
          }}
        >
          Use this tab instead
        </button>
      </div>
    </div>
  {/if}
</div>

<!-- Remote voice. Autoplay is attempted on match; if the browser blocks
     it, the call view offers a "Tap to hear them" button. -->
<audio bind:this={remoteAudio} autoplay class="sr-only" aria-hidden="true"></audio>

<div class="sr-only" role="status" aria-live="polite">{liveMessage}</div>
