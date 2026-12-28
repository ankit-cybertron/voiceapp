<script lang="ts">
  import { onMount, tick } from 'svelte';
  import {
    GapShapClient,
    type ReportReason,
    type ServerMessage,
    type SignalData,
    type SocketState,
  } from './lib/client';
  import { PeerSession, type ConnectionKind } from './lib/rtc';

  type Stage = 'home' | 'matching' | 'call' | 'report' | 'mic-error';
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
  // In-app browsers (WhatsApp, Instagram, etc.) often block the mic
  // permission popup entirely, so warn before the user taps Start.
  const inAppBrowser =
    typeof navigator !== 'undefined' &&
    /FBAN|FBAV|Instagram|WhatsApp|Line\/|Telegram|MicroMessenger/i.test(
      navigator.userAgent,
    );

  const RECONNECT_GRACE_MS = 20_000;
  const CALL_FAIL_GRACE_MS = 8_000;

  let stage = $state<Stage>('home');
  let ageChecked = $state(false);
  let starting = $state(false);
  let online = $state<number | null>(null);
  let wsState = $state<SocketState>('connecting');
  let muted = $state(false);
  let speaking = $state(false);
  let peopleMet = $state(0);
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

  const onlineLabel = $derived.by(() => {
    if (online === null) return 'Connecting…';
    if (online <= 1) return 'Quiet right now';
    if (online < 10) return 'A few people online';
    if (online < 50) return '10+ online';
    if (online < 200) return '50+ online';
    if (online < 1000) return '200+ online';
    return '1000+ online';
  });

  const pillLabel = $derived(
    wsState === 'open'
      ? onlineLabel
      : wsState === 'closed'
        ? 'Offline'
        : 'Reconnecting…',
  );

  const statusText = $derived.by(() => {
    switch (stage) {
      case 'matching':
        return wsState === 'open' ? 'Searching' : 'Reconnecting';
      case 'call':
        return connState === 'connected' ? 'In call' : 'Connecting';
      case 'report':
        return 'Disconnected';
      case 'mic-error':
        return 'Mic blocked';
      default:
        return 'Idle';
    }
  });

  const micText = $derived.by(() => {
    if (muted && (stage === 'call' || stage === 'matching')) return 'Muted';
    switch (micState) {
      case 'requesting':
        return 'Asking…';
      case 'on':
        return 'On';
      case 'off':
        return 'Off';
      case 'blocked':
        return 'Blocked';
      default:
        return 'Not asked yet';
    }
  });

  const micClass = $derived(
    micText === 'On'
      ? 'good'
      : micText === 'Muted' || micText === 'Asking…'
        ? 'warn'
        : micText === 'Blocked'
          ? 'bad'
          : '',
  );

  const connectionText = $derived.by(() => {
    if (stage === 'call') {
      if (connState === 'connected') {
        if (connKind === 'direct') return 'Direct';
        if (connKind === 'relay') return 'Relay';
        return 'Connected';
      }
      if (connState === 'disconnected') return 'Reconnecting…';
      if (connState === 'failed') return 'Failed';
      return 'Connecting…';
    }
    if (stage === 'matching') return wsState === 'open' ? 'Waiting' : 'Reconnecting…';
    return '—';
  });

  const connectionClass = $derived(
    connectionText === 'Direct' || connectionText === 'Connected'
      ? 'good'
      : connectionText === 'Failed'
        ? 'bad'
        : connectionText === '—'
          ? ''
          : 'warn',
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

  const stageTimerText = $derived(stage === 'call' ? formatPadded(callSec) : 'GapShap');

  const speakingTagText = $derived.by(() => {
    if (muted) return 'You are muted';
    if (connState !== 'connected') return 'Connecting…';
    if (speaking) return "They're speaking";
    return 'Connected — say hello';
  });

  const speakingTagClass = $derived(
    muted ? 'muted' : speaking && connState === 'connected' ? '' : 'idle',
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
          title: 'Mic permission is blocked',
          body: 'You (or the browser) said no to the microphone, so we cannot start a voice call. Nothing was recorded — we never got access.',
          steps: [
            'If no popup appeared, the browser saved an earlier "no" for this site and will not ask again until you reset it below.',
            'Android Chrome: tap the tune/lock icon in the address bar, open Permissions, set Microphone to Allow, then reload this page.',
            'iPhone Safari: tap the aA icon in the address bar, open Website Settings, set Microphone to Allow, then reload. Also check Settings > Safari > Microphone is Ask or Allow.',
            'Opened this link inside WhatsApp or Instagram? Open it in Chrome or Safari instead - in-app browsers block the mic popup.',
            'Come back here and tap Try again.',
          ],
        };
      }
      return false;
    }
  }

  // ---------- flow ----------

  async function start(): Promise<void> {
    if (starting || !ageChecked) return;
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

  function submitReport(): void {
    if (!selectedReason) return;
    suppressErrorsUntil = Date.now() + 3000;
    const sent = client?.send({ type: 'report', reason: selectedReason }) ?? false;
    if (sent) {
      goHome('Blocked & reported — thank you');
    } else {
      goHome("Disconnected. The report couldn't be sent — you appear to be offline.");
    }
  }

  function skipReport(): void {
    suppressErrorsUntil = Date.now() + 3000;
    goHome('Ready when you are');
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

  // ---------- server messages ----------

  function handleServerMessage(message: ServerMessage): void {
    switch (message.type) {
      case 'welcome':
      case 'queued':
      case 'pong':
        online = message.online;
        break;
      case 'matched':
        if (stage !== 'matching') {
          // Stale match (for example we cancelled just as it landed):
          // free the room instead of joining a call nobody asked for.
          client?.send({ type: 'end' });
          return;
        }
        void handleMatched(message);
        break;
      case 'signal':
        if (peer) {
          void peer.handleSignal(message.data);
        } else if (stage === 'call') {
          pendingSignals.push(message.data);
        }
        break;
      case 'peer-left':
        if (stage === 'call') {
          closePeer();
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
            armReconnectDeadline();
          }
          announce('Stranger disconnected. Finding someone else.');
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
    stage = 'call';
    peopleMet += 1;
    callStartedAt = Date.now();
    callSec = 0;
    connState = 'connecting';
    setMuted(false);
    announce('Matched. Connecting your call.');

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
            announce('Connected — say hello.');
          } else if (state === 'failed') {
            if (callFailTimer !== null) clearTimeout(callFailTimer);
            callFailTimer = setTimeout(() => {
              if (peer !== session || stage !== 'call') return;
              if (connState !== 'failed') return;
              client?.send({ type: 'end' });
              stopMic();
              goHome("That call couldn't connect — tap Start to try again");
            }, CALL_FAIL_GRACE_MS);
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
      if (stage === 'call') {
        // The server ends the room when a socket drops, so the call is
        // over either way. Search again once we are back, briefly.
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
    client = new GapShapClient({
      onMessage: handleServerMessage,
      onStateChange: handleSocketState,
    });
    client.connect();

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
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === 'm' && stage === 'call') {
        toggleMute();
      } else if (key === 'n' && stage === 'call') {
        nextCall();
      } else if (key === 'escape') {
        if (stage === 'report') skipReport();
        else if (stage === 'matching') cancelSearch();
        else if (stage === 'call') endCall();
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

<div class="app">
  <header class="topbar">
    <div class="brand">
      <span class="dot" aria-hidden="true"></span>
      <span>GapShap<small>Voice only · No signup</small></span>
    </div>
    <span class="pill" class:reconnecting={wsState !== 'open'}>
      <span class="live-dot" aria-hidden="true">●</span>
      {pillLabel}
    </span>
  </header>

  <main class="dash">
    <!-- Left: how it works and house rules -->
    <aside class="panel" aria-label="How GapShap works">
      <h3>How it works</h3>
      <ol class="steps">
        <li>
          <span class="n">1</span>
          <span><b>Tap Start</b>We ask for mic permission, only for the call.</span>
        </li>
        <li>
          <span class="n">2</span>
          <span><b>Get matched</b>One stranger, voice only. No name, no photo.</span>
        </li>
        <li>
          <span class="n">3</span>
          <span><b>Talk or skip</b>Next is instant. End anytime. Nothing is recorded.</span>
        </li>
      </ol>
      <h3 class="spaced">House rules</h3>
      <div class="rule"><i></i><span><b>18+ only.</b> No exceptions.</span></div>
      <div class="rule">
        <i></i><span>No abuse, no recording others, no asking for numbers or money.</span>
      </div>
      <div class="rule">
        <i></i><span><b>Report disconnects first</b>, then asks why.</span>
      </div>
      <h3 class="spaced">Keyboard</h3>
      <p class="keys">
        <kbd>M</kbd> mute · <kbd>N</kbd> next · <kbd>Esc</kbd> end / cancel
      </p>
    </aside>

    <!-- Centre: single-page stage, every state swaps here -->
    <section class="stage" aria-label="GapShap call stage">
      <div class="stage-top">
        <div>
          <div class="timer">{stageTimerText}</div>
          <div class="quality">
            <span class="bars" data-level={qualityLevel} aria-hidden="true">
              <i></i><i></i><i></i><i></i>
            </span>
            <span>{qualityText}</span>
          </div>
        </div>
        {#if stage === 'call'}
          <button class="report-btn" type="button" onclick={openReport}>
            Report / Block
          </button>
        {/if}
      </div>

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
          <div class="wave" aria-hidden="true">
            <i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i>
          </div>
          <h1>Baat karo,<br /><em>bina naam ke.</em></h1>
          <p class="sub">
            One stranger. Voice only. <b>No signup, no profile, no video.</b>
            Skip anytime — the next person is one tap away.
          </p>
          {#if inAppBrowser}
            <div class="banner" role="alert">
              <p>
                You opened GapShap inside another app, which usually blocks the
                microphone popup. Tap the menu (⋯) and choose
                <b>Open in Chrome</b> or <b>Open in Safari</b>, then start there.
              </p>
            </div>
          {/if}
          <label class="check">
            <input type="checkbox" bind:checked={ageChecked} />
            <span>
              <b>I'm 18 or older</b> and I agree to the house rules. Harassment or
              recording others gets you blocked.
            </span>
          </label>
          <button
            class="cta"
            type="button"
            disabled={!ageChecked || starting}
            onclick={start}
          >
            {starting ? 'Asking for mic…' : 'Start talking'}
            <small>Mic permission is asked next — only for this call</small>
          </button>
          <p class="fineprint">
            Keep this page open during your call — calling pauses if you switch apps.
            Headphones stop echo and keep it private.
          </p>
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
      {:else if stage === 'call'}
        <div class="view">
          <div class="avatar-ring" class:speaking aria-hidden="true">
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
          <p class="who">Stranger</p>
          <p class="who-sub">Anonymous · voice only · not recorded</p>
          <span class="speaking-tag {speakingTagClass}">
            <i aria-hidden="true"></i>{speakingTagText}
          </span>
          {#if audioBlocked}
            <button class="audio-tap" type="button" onclick={tapToHear}>
              Tap to hear them
            </button>
          {/if}
          <div class="spacer"></div>
          <div class="controls">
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
            Next and End are instant. <b>Report disconnects first</b>, then asks why.
          </p>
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
          {#if micError}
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
        <div class="view" aria-hidden="true">
          <div class="wave still">
            <i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i>
          </div>
          <h1 class="small">Disconnected.</h1>
          <p class="sub">That call is over and your mic is off.</p>
        </div>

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
            <button
              class="danger-cta"
              type="button"
              disabled={!selectedReason}
              onclick={submitReport}
            >
              Block &amp; report
            </button>
            {#if !selectedReason}
              <p class="hint">Pick a reason to send the report.</p>
            {/if}
            <button class="ghost" type="button" onclick={skipReport}>
              Skip — back to start
            </button>
          </div>
        </div>
      {/if}
    </section>

    <!-- Right: session status -->
    <aside class="panel" aria-label="Session status">
      <h3>Your session</h3>
      <div class="stat"><span>Status</span><b>{statusText}</b></div>
      <div class="stat"><span>Call time</span><b>{formatPadded(callSec)}</b></div>
      <div class="stat"><span>People met</span><b>{peopleMet}</b></div>
      <div class="stat"><span>Mic</span><b class={micClass}>{micText}</b></div>
      <div class="stat">
        <span>Connection</span><b class={connectionClass}>{connectionText}</b>
      </div>
      <div class="stat"><span>Online</span><b>{onlineLabel}</b></div>
      <h3 class="spaced">Good to know</h3>
      <p><b>Voice only.</b> No camera ever turns on here.</p>
      <p><b>Nothing is recorded</b> and no account is created.</p>
      <p>
        Quiet hours can mean a longer wait. We would rather be honest than fake a
        match.
      </p>
    </aside>
  </main>

  <footer>
    <b>GapShap</b> · 18+ · Voice only · No signup · Report disconnects first
  </footer>
</div>

<!-- Remote voice. Autoplay is attempted on match; if the browser blocks
     it, the call view offers a "Tap to hear them" button. -->
<audio bind:this={remoteAudio} autoplay class="sr-only" aria-hidden="true"></audio>

<div class="sr-only" role="status" aria-live="polite">{liveMessage}</div>
