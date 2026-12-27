import { createDirectScreen, type ScreenDirectSignal, type ScreenEvidence, type ScreenFallbackReason, type ScreenProfile } from './screen_direct';

type Publisher = 'teacher' | 'student';
export interface ScreenBandwidth {
  mode: 'off' | 'pending' | 'preview' | 'detail' | 'trtc' | 'snapshot';
  kbps?: number;
}
interface Route {
  id: string;
  profile: ScreenProfile;
  mode: 'pending' | 'direct' | 'trtc' | 'snapshot';
  waitUntil?: number;
  earlySignals?: ScreenDirectSignal[];
  connection?: ReturnType<typeof createDirectScreen>;
  video?: HTMLVideoElement;
  ready?: boolean;
  failure?: { reason: ScreenFallbackReason, evidence?: ScreenEvidence };
  reportedAt?: number;
}

interface Options {
  doc: Document;
  factory?: typeof createDirectScreen;
  onSlowSetup?: () => void;
  publishing(publisher: Publisher): boolean;
  host(publisher: Publisher): HTMLElement;
  send(message: any): boolean;
  change(publisher: Publisher): void;
  blocked(publisher: Publisher, blocked: boolean): void;
}

/**
 * A teacher action identifies one desktop at one quality until it stops or changes quality.
 * Replaced sockets, withdrawn grants, and the other desktop cannot reuse that route.
 */
export function createScreenRoutes(options: Options) {
  const routes = new Map<Publisher, Route>();
  let lease = '';
  let peer = '';
  let supported = false;
  let peerSupports = false;
  let peerSupportsPreview = false;
  let pathDiagnostics = false;
  let setupCheckDiagnostics = false;
  let setupCheckIncoming = false;
  let ice: RTCIceServer[] = [];
  let pressureUntil = 0;
  function removeVideo(route: Route) {
    if (!route.video) return;
    route.video.srcObject = null;
    route.video.remove();
    route.video = undefined;
  }
  function retire(publisher: Publisher) {
    const route = routes.get(publisher);
    if (!route) return;
    routes.delete(publisher);
    route.connection?.dispose();
    removeVideo(route);
    options.blocked(publisher, false);
  }
  function reset() {
    retire('teacher'); retire('student');
    peer = '';
    peerSupports = false;
    peerSupportsPreview = false;
    pressureUntil = 0;
  }
  function session(publisher: Publisher, id: string, profile: ScreenProfile) {
    const existing = routes.get(publisher);
    if (existing?.id !== id || existing.profile !== profile) {
      retire(publisher);
      const capable = profile === 'preview' ? peerSupportsPreview : peerSupports;
      const fallback = profile === 'preview' ? 'snapshot' : 'trtc';
      routes.set(publisher, { id, profile, mode: supported && id ? (capable ? 'direct' : 'pending') : fallback });
    }
    return routes.get(publisher)!;
  }
  function report(publisher: Publisher, route: Route) {
    if (!route.failure || !peer || !route.id) return;
    if (route.reportedAt !== undefined && Date.now() - route.reportedAt < 1500) return;
    const sent = options.send({ type: 'screen-fallback', publisher, screenId: route.id, targetStreamId: peer,
      reason: route.failure.reason, ...route.failure.evidence });
    if (sent) route.reportedAt = Date.now();
  }
  function play(publisher: Publisher, route: Route) {
    const video = route.video;
    if (!video || !video.srcObject) return;
    void video.play()?.then(() => {
      if (route.video === video && routes.get(publisher) === route) options.blocked(publisher, false);
    }).catch((err) => {
      if (route.video === video && routes.get(publisher) === route && err?.name === 'NotAllowedError') options.blocked(publisher, true);
    });
  }
  function stopPreview(publisher: Publisher, route: Route) {
    route.mode = 'snapshot';
    route.ready = false;
    route.connection?.dispose();
    route.connection = undefined;
    route.earlySignals = undefined;
    removeVideo(route);
    options.blocked(publisher, false);
    options.change(publisher);
  }
  function start(publisher: Publisher, track: MediaStreamTrack | null) {
    const route = routes.get(publisher);
    if (!route || !peer) return;
    if (route.mode === 'pending') {
      route.waitUntil ??= Date.now() + 3000;
      return;
    }
    if (route.mode === 'snapshot') return;
    if (route.mode === 'trtc') {
      if (supported && !peerSupports && route.id && !route.failure && route.reportedAt === undefined) {
        route.failure = { reason: 'unsupported' }; report(publisher, route);
      }
      return;
    }
    if (!route.connection) {
      const current = () => routes.get(publisher) === route && route.mode === 'direct';
      const connection = (options.factory || createDirectScreen)({
        publisher: options.publishing(publisher), profile: route.profile, iceServers: ice, pathDiagnostics, setupCheckDiagnostics, setupCheckIncoming,
        onSlowSetup: options.onSlowSetup,
        send: (signal) => current() && options.send({ ...signal, type: 'screen-signal', publisher, screenId: route.id }),
        onRemoteTrack(incoming) {
          if (!current()) return;
          removeVideo(route);
          if (!incoming) return;
          const video = options.doc.createElement('video');
          route.video = video; video.dataset.lessonDirectScreen = publisher;
          video.defaultMuted = true;
          video.muted = true;
          video.autoplay = true;
          video.playsInline = true;
          video.style.cssText = 'display:block;width:100%;height:100%;object-fit:contain';
          video.addEventListener('loadeddata', () => {
            if (current() && route.video === video && video.readyState >= 2) route.connection?.confirmFrame();
          });
          video.srcObject = new MediaStream([incoming]);
          options.host(publisher).append(video);
          play(publisher, route);
        },
        onReady() {
          if (!current() || route.ready) return;
          route.ready = true;
          options.change(publisher);
        },
        onFallback(reason, evidence) {
          if (!current() || route.failure) return;
          route.failure = { reason, evidence };
          report(publisher, route);
          // Resume the slow snapshot immediately even if signaling the other
          // endpoint takes another retry. A docked screen never enters TRTC.
          if (route.profile === 'preview') stopPreview(publisher, route);
        },
      });
      route.connection = connection;
      void connection.setTrack(track);
      connection.setAudioPressure(Date.now() < pressureUntil);
      connection.setPeer(peer);
      for (const signal of route.earlySignals || []) connection.receive(signal);
      route.earlySignals = undefined;
    } else void route.connection.setTrack(track);
  }
  return {
    canDirect() { return supported && !!peer && peerSupports; },
    configure(enabled: boolean, ownLease: string, servers: RTCIceServer[], diagnosePath = false, diagnoseChecks = false, diagnoseIncoming = false) {
      if (ownLease !== lease || enabled !== supported) reset();
      lease = ownLease;
      supported = enabled && !!lease;
      ice = servers;
      pathDiagnostics = diagnosePath;
      setupCheckDiagnostics = diagnoseChecks;
      setupCheckIncoming = diagnoseIncoming;
    },
    peer(id: string, capable?: boolean, previewCapable?: boolean) {
      if (id !== peer) {
        reset();
        peer = id;
      }
      if (typeof capable === 'boolean') peerSupports = capable;
      if (typeof previewCapable === 'boolean') peerSupportsPreview = previewCapable;
      if (peerSupports) {
        for (const [publisher, route] of routes) {
          if (route.mode === 'pending' && (route.profile === 'detail' || peerSupportsPreview)) {
            route.mode = 'direct';
            if (route.waitUntil !== undefined) options.change(publisher);
          }
        }
      }
    },
    teacherAction(publisher: Publisher, active: boolean, profile: ScreenProfile = 'detail') {
      if (!active) {
        retire(publisher);
        return undefined;
      }
      if (!supported || !peer || (profile === 'preview' && !peerSupportsPreview)) {
        session(publisher, '', profile);
        return undefined;
      }
      const existing = routes.get(publisher);
      if (existing?.profile === profile && existing.id) return existing.id;
      const random = options.doc.defaultView!.crypto.getRandomValues(new Uint32Array(4));
      return session(publisher, Array.from(random, (n) => n.toString(16).padStart(8, '0')).join(''), profile).id;
    },
    teacherNotice(publisher: Publisher, active: boolean, id?: string, profile: ScreenProfile = 'detail') {
      if (!active) retire(publisher);
      else session(publisher, supported && typeof id === 'string' ? id : '', profile);
    },
    start, reset,
    bandwidth(publisher: Publisher, cloud?: (direction: 'send' | 'receive') => number | undefined | null,
      snapshot?: () => number | undefined | null): ScreenBandwidth {
      const route = routes.get(publisher);
      if (route?.mode === 'direct') {
        const kbps = route.connection?.bandwidth();
        return route.ready || kbps !== undefined ? { mode: route.profile, kbps } : { mode: 'pending' };
      }
      if (route?.mode === 'pending') return { mode: 'pending' };
      // Older clients may have a functioning cloud or snapshot stream without a
      // negotiated route. A null accessor result means inactive, undefined means
      // active with no fresh measurement. Never turn the latter into zero.
      if (publisher === 'student' && snapshot && (!route || route.mode === 'snapshot')) {
        const kbps = snapshot();
        if (kbps !== null) return { mode: 'snapshot', kbps };
      }
      if (cloud && (!route || route.mode === 'trtc')) {
        const kbps = cloud(options.publishing(publisher) ? 'send' : 'receive');
        if (kbps !== null) return { mode: 'trtc', kbps };
      }
      return { mode: route ? 'pending' : 'off' };
    },
    unpublish(publisher: Publisher) {
      const route = routes.get(publisher);
      if (route?.connection) {
        route.ready = false;
        void route.connection.setTrack(null);
      }
    },
    wantsCloud(publisher: Publisher) { const route = routes.get(publisher); return !route || route.mode === 'trtc'; },
    wantsPreview(publisher: Publisher) { const route = routes.get(publisher); return route?.profile === 'preview' && route.mode === 'direct'; },
    ready(publisher: Publisher) { return routes.get(publisher)?.ready === true; },
    retry(publisher: Publisher) { const route = routes.get(publisher); if (route) play(publisher, route); },
    receive(message: any) {
      const publisher: Publisher = message.publisher;
      if (!supported || !peer || peer !== message.streamId || message.targetStreamId !== lease) return;
      const route = routes.get(publisher);
      if (!route?.id || route.id !== message.screenId) return;
      if (message.type === 'screen-signal') {
        if (route.connection) route.connection.receive(message);
        else if (route.mode === 'direct' || route.mode === 'pending') {
          const queue = route.earlySignals ??= [];
          if (queue.length < 32 && (message.kind === 'offer' || message.kind === 'ice')) queue.push(message);
        }
        return;
      }
      if (message.type !== 'screen-transport' || message.transport !== (route.profile === 'preview' ? 'snapshot' : 'trtc')) return;
      route.failure = undefined; route.reportedAt = Date.now();
      if (route.profile === 'preview') {
        if (route.mode !== 'snapshot') stopPreview(publisher, route);
        return;
      }
      if (route.mode === 'trtc') return;
      route.mode = 'trtc'; route.ready = false;
      route.connection?.dispose(); route.connection = undefined;
      // Keep the last received picture until the cloud player has a replacement.
      options.blocked(publisher, false); options.change(publisher);
    },
    cloudFrame(publisher: Publisher) {
      const route = routes.get(publisher);
      if (route?.mode === 'trtc') removeVideo(route);
    },
    protectAudio() {
      pressureUntil = Date.now() + 10000;
      for (const route of routes.values()) route.connection?.setAudioPressure(true);
    },
    tick() {
      for (const [publisher, route] of routes) {
        if (route.mode === 'pending' && route.waitUntil !== undefined && Date.now() >= route.waitUntil) {
          route.mode = route.profile === 'preview' ? 'snapshot' : 'trtc'; route.failure = { reason: 'unsupported' };
          route.earlySignals = undefined; options.change(publisher);
        }
        if (route.failure) report(publisher, route);
        if (pressureUntil && Date.now() >= pressureUntil) route.connection?.setAudioPressure(false);
      }
      if (pressureUntil && Date.now() >= pressureUntil) pressureUntil = 0;
    },
  };
}
