import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

import {
  ROLES,
  normalizeBannedList,
  canControlPlayback,
  getPeerManagementPermissions,
  validateHostIntent,
  validateChatEvent,
  nextMonotonicCreatedAt,
  acceptIfFresherEvent,
  computeSyncedStartTime,
} from '../src/utils/p2pProtocol.js';
import { CustomAudioPlayer } from '../src/services/CustomAudioPlayer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

// ─────────────────────────────────────────────────────────────────────────────
// Minimal Browser / Audio / WebAudio / DOM Mocks
// ─────────────────────────────────────────────────────────────────────────────

function createAudioHarness() {
  const createdAudios = [];
  const createdContexts = [];

  class MockAudioElement {
    constructor() {
      this._src = '';
      this.preload = 'auto';
      this.crossOrigin = null;
      this.volume = 1;
      this.muted = false;
      this.paused = true;
      this.ended = false;
      this.currentTime = 0;
      this.duration = 200;
      this.error = null;
      this.buffered = { length: 0, end: () => 0 };
      this._listeners = new Map();
      this.playCalls = 0;
      this.pauseCalls = 0;
      this.blockNextPlay = false;
      createdAudios.push(this);
    }

    get src() { return this._src; }
    set src(val) {
      const wasPlaying = !this.paused;
      this._src = val || '';
      this.ended = false;
      if (wasPlaying) {
        this.paused = true;
        this.dispatchEvent('pause');
      }
    }

    getAttribute(name) {
      if (name === 'src') return this._src || null;
      return null;
    }

    removeAttribute(name) {
      if (name === 'src') this._src = '';
    }

    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }

    removeEventListener(type, fn) {
      if (!this._listeners.has(type)) return;
      this._listeners.set(type, this._listeners.get(type).filter((f) => f !== fn));
    }

    dispatchEvent(type, payload = {}) {
      const list = [...(this._listeners.get(type) || [])];
      for (const fn of list) fn(payload);
    }

    load() {
      if (!this._src) {
        this.error = { code: 4, message: 'Empty src' };
        this.dispatchEvent('error');
      }
    }

    play() {
      this.playCalls += 1;
      if (!this._src) {
        const err = new Error('The element has no supported sources.');
        err.name = 'NotSupportedError';
        return Promise.reject(err);
      }
      if (this.blockNextPlay) {
        const err = new Error('play() failed because the user didn\'t interact with the document first.');
        err.name = 'NotAllowedError';
        return Promise.reject(err);
      }
      this.paused = false;
      this.ended = false;
      this.dispatchEvent('play');
      this.dispatchEvent('playing');
      return Promise.resolve();
    }

    pause() {
      this.pauseCalls += 1;
      if (!this.paused) {
        this.paused = true;
        this.dispatchEvent('pause');
      }
    }

    triggerMetadataAndCanPlay(duration = 200) {
      this.duration = duration;
      this.dispatchEvent('durationchange');
      this.dispatchEvent('loadedmetadata');
      this.dispatchEvent('canplay');
    }

    triggerEnded() {
      this.ended = true;
      this.paused = true;
      this.dispatchEvent('ended');
    }
  }

  class MockAudioParam {
    constructor(val = 0) {
      this.value = val;
      this.scheduled = [];
    }
    cancelScheduledValues(t) { this.scheduled.push(['cancel', t]); }
    setValueAtTime(v, t) { this.value = v; this.scheduled.push(['set', v, t]); }
    linearRampToValueAtTime(v, t) { this.value = v; this.scheduled.push(['ramp', v, t]); }
  }

  class MockAudioNode {
    connect(dest) { return dest; }
  }

  class MockAudioContext {
    constructor() {
      this.state = 'suspended';
      this.currentTime = 0;
      this.destination = new MockAudioNode();
      this.resumeCalls = 0;
      createdContexts.push(this);
    }
    addEventListener() {}
    resume() {
      this.resumeCalls += 1;
      if (this.state !== 'closed') this.state = 'running';
      return Promise.resolve();
    }
    close() {
      this.state = 'closed';
      return Promise.resolve();
    }
    createAnalyser() {
      const node = new MockAudioNode();
      node.fftSize = 256;
      node.smoothingTimeConstant = 0.8;
      node.frequencyBinCount = 128;
      node.getByteFrequencyData = (arr) => arr.fill(42);
      return node;
    }
    createMediaElementSource() { return new MockAudioNode(); }
    createGain() {
      const node = new MockAudioNode();
      node.gain = new MockAudioParam(1);
      return node;
    }
    createBiquadFilter() {
      const node = new MockAudioNode();
      node.type = 'peaking';
      node.frequency = new MockAudioParam(1000);
      node.gain = new MockAudioParam(0);
      node.Q = new MockAudioParam(1);
      return node;
    }
    createDynamicsCompressor() {
      const node = new MockAudioNode();
      node.threshold = new MockAudioParam(-24);
      node.knee = new MockAudioParam(30);
      node.ratio = new MockAudioParam(1);
      node.attack = new MockAudioParam(0.03);
      node.release = new MockAudioParam(0.1);
      return node;
    }
    createBufferSource() {
      const node = new MockAudioNode();
      node.buffer = null;
      node.start = () => {};
      return node;
    }
    decodeAudioData() { return Promise.resolve({}); }
  }

  return { MockAudioElement, MockAudioContext, createdAudios, createdContexts };
}

function installGlobalBrowserShims(audioHarness) {
  const storage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
      clear: () => map.clear(),
    };
  };

  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  class MockEventTarget {
    constructor() {
      this._listeners = new Map();
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    dispatchEvent(evt) {
      const set = this._listeners.get(evt.type);
      if (!set) return true;
      for (const fn of [...set]) {
        try { fn(evt); } catch (e) {}
      }
      return true;
    }
  }

  const winTarget = new MockEventTarget();
  const docTarget = new MockEventTarget();

  class MockElement extends MockEventTarget {
    constructor(tagName = 'div') {
      super();
      this.nodeType = 1;
      this.nodeName = tagName.toUpperCase();
      this.tagName = this.nodeName;
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.style = {};
      this._textContent = '';
      this.ownerDocument = null;
    }
    get firstChild() { return this.children[0] || null; }
    get lastChild() { return this.children[this.children.length - 1] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? this.parentNode.children[idx + 1] || null : null;
    }
    get textContent() { return this._textContent; }
    set textContent(v) { this._textContent = String(v ?? ''); }
    set innerHTML(v) { this.value = String(v ?? ''); }
    get innerHTML() { return this.value || ''; }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      child.parentNode = this;
      if (!ref) return this.appendChild(child);
      const idx = this.children.indexOf(ref);
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    setAttribute() {}
    removeAttribute() {}
  }

  class MockTextNode {
    constructor(text) {
      this.nodeType = 3;
      this.nodeValue = String(text ?? '');
      this.parentNode = null;
    }
  }

  const mockDocument = {
    nodeType: 9,
    visibilityState: 'visible',
    activeElement: null,
    createElement: (tag) => {
      const el = new MockElement(tag);
      el.ownerDocument = mockDocument;
      return el;
    },
    createTextNode: (text) => new MockTextNode(text),
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
  };

  class MockHTMLIFrameElement {}

  const mockWindow = {
    AudioContext: audioHarness.MockAudioContext,
    webkitAudioContext: audioHarness.MockAudioContext,
    CustomEvent: MockCustomEvent,
    HTMLElement: MockElement,
    Element: MockElement,
    HTMLIFrameElement: MockHTMLIFrameElement,
    location: { pathname: '/', hash: '', href: 'http://localhost/' },
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    document: mockDocument,
  };

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Audio: globalThis.Audio,
    CustomEvent: globalThis.CustomEvent,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };

  globalThis.window = mockWindow;
  globalThis.document = mockDocument;
  globalThis.Audio = audioHarness.MockAudioElement;
  globalThis.CustomEvent = MockCustomEvent;
  globalThis.HTMLElement = MockElement;
  globalThis.Element = MockElement;
  globalThis.localStorage = storage();
  globalThis.sessionStorage = storage();
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

  return {
    mockWindow,
    mockDocument,
    restore() {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 1: P2P Protocol, Roles, Permissions & Event Ordering Tests
// ─────────────────────────────────────────────────────────────────────────────

test('p2pProtocol: role playback control permissions across all states', () => {
  assert.equal(canControlPlayback(ROLES.PEER, { isHost: false, status: 'disconnected' }), true);
  assert.equal(canControlPlayback(ROLES.PEER, { isHost: false, status: 'initializing' }), false);
  assert.equal(canControlPlayback(ROLES.OWNER, { isHost: true, status: 'initializing' }), true);
  assert.equal(canControlPlayback(ROLES.OWNER, { isHost: true, status: 'connected' }), true);
  assert.equal(canControlPlayback(ROLES.ADMIN, { isHost: false, status: 'connected' }), true);
  assert.equal(canControlPlayback(ROLES.PEER, { isHost: false, status: 'connected' }), false);
  assert.equal(canControlPlayback(null, { isHost: false, status: 'connected' }), false);
});

test('p2pProtocol: peer management matrix enforces owner > admin > peer boundaries', () => {
  // Owner cannot manage self
  assert.deepEqual(getPeerManagementPermissions(ROLES.OWNER, ROLES.OWNER, 'host', 'host'), {
    canPromote: false, canDemote: false, canKick: false, canManage: false,
  });
  // Owner vs peer
  assert.deepEqual(getPeerManagementPermissions(ROLES.OWNER, ROLES.PEER, 'host', 'p1'), {
    canPromote: true, canDemote: false, canKick: true, canManage: true,
  });
  // Owner vs admin
  assert.deepEqual(getPeerManagementPermissions(ROLES.OWNER, ROLES.ADMIN, 'host', 'a1'), {
    canPromote: false, canDemote: true, canKick: true, canManage: true,
  });
  // Admin vs peer: kick only
  assert.deepEqual(getPeerManagementPermissions(ROLES.ADMIN, ROLES.PEER, 'a1', 'p1'), {
    canPromote: false, canDemote: false, canKick: true, canManage: true,
  });
  // Admin CANNOT kick or manage Owner or another Admin
  assert.deepEqual(getPeerManagementPermissions(ROLES.ADMIN, ROLES.OWNER, 'a1', 'host'), {
    canPromote: false, canDemote: false, canKick: false, canManage: false,
  });
  assert.deepEqual(getPeerManagementPermissions(ROLES.ADMIN, ROLES.ADMIN, 'a1', 'a2'), {
    canPromote: false, canDemote: false, canKick: false, canManage: false,
  });
  // Regular peer cannot manage anyone
  assert.deepEqual(getPeerManagementPermissions(ROLES.PEER, ROLES.PEER, 'p1', 'p2'), {
    canPromote: false, canDemote: false, canKick: false, canManage: false,
  });
});

test('p2pProtocol: validateHostIntent enforces strict key & role authorization', () => {
  const hostPk = 'host-pk';
  const adminPk = 'admin-pk';
  const peerPk = 'peer-pk';
  const peer2Pk = 'peer2-pk';
  const bannedPk = 'banned-pk';
  const roles = { [hostPk]: ROLES.OWNER, [adminPk]: ROLES.ADMIN, [peerPk]: ROLES.PEER, [peer2Pk]: ROLES.PEER };

  // Self display name update allowed for non-banned peer; blocked for other peer or banned user
  assert.equal(validateHostIntent({ key: `peer_name_${peerPk}`, value: 'Alice', senderPubkey: peerPk, senderRole: ROLES.PEER }).allowed, true);
  assert.equal(validateHostIntent({ key: `peer_name_${peer2Pk}`, value: 'Evil', senderPubkey: peerPk, senderRole: ROLES.PEER }).allowed, false);
  assert.equal(validateHostIntent({ key: `peer_name_${bannedPk}`, value: 'Ban', senderPubkey: bannedPk, senderRole: ROLES.PEER, bannedList: [bannedPk] }).allowed, false);

  // Regular peer cannot control playback or promote self
  assert.equal(validateHostIntent({ key: 'isPlaying', value: { status: false }, senderPubkey: peerPk, senderRole: ROLES.PEER }).allowed, false);
  assert.equal(validateHostIntent({ key: 'currentTrack', value: {}, senderPubkey: peerPk, senderRole: ROLES.PEER }).allowed, false);
  assert.equal(validateHostIntent({ key: `peer_role_${peerPk}`, value: ROLES.ADMIN, senderPubkey: peerPk, senderRole: ROLES.PEER }).allowed, false);

  // Admin CAN control playback, queue, repeat, shuffle, lyrics, roomName
  for (const k of ['currentTrack', 'isPlaying', 'currentTime', 'queue', 'originalQueue', 'isShuffled', 'isRepeat', 'roomName', 'currentLyrics']) {
    assert.equal(validateHostIntent({ key: k, value: {}, senderPubkey: adminPk, senderRole: ROLES.ADMIN }).allowed, true, `Admin should be allowed ${k}`);
  }

  // Admin CANNOT change roles, end room, or ban owner/admin or unban
  assert.equal(validateHostIntent({ key: `peer_role_${peerPk}`, value: ROLES.ADMIN, senderPubkey: adminPk, senderRole: ROLES.ADMIN }).allowed, false);
  assert.equal(validateHostIntent({ key: 'room_ended', value: true, senderPubkey: adminPk, senderRole: ROLES.ADMIN }).allowed, false);
  assert.equal(validateHostIntent({ key: 'banned', value: [hostPk], senderPubkey: adminPk, senderRole: ROLES.ADMIN, peerRoles: roles, hostPubkey: hostPk }).allowed, false);
  assert.equal(validateHostIntent({ key: 'banned', value: [adminPk], senderPubkey: adminPk, senderRole: ROLES.ADMIN, peerRoles: roles, hostPubkey: hostPk }).allowed, false);
  assert.equal(validateHostIntent({ key: 'banned', value: [], senderPubkey: adminPk, senderRole: ROLES.ADMIN, bannedList: [bannedPk], peerRoles: roles, hostPubkey: hostPk }).allowed, false);

  // Admin CAN kick a regular peer
  assert.equal(validateHostIntent({ key: 'banned', value: [bannedPk, peerPk], senderPubkey: adminPk, senderRole: ROLES.ADMIN, bannedList: [bannedPk], peerRoles: roles, hostPubkey: hostPk }).allowed, true);

  // Disallowed arbitrary keys rejected even from admin
  assert.equal(validateHostIntent({ key: 'force_sync_trigger', value: 123, senderPubkey: adminPk, senderRole: ROLES.ADMIN }).allowed, false);
});

test('p2pProtocol: validateChatEvent stops vote spoofing, unauthorized status updates, and banned senders', () => {
  const rec = { id: 'rec-1', peerId: 'peer-1', type: 'recommendation' };

  assert.equal(validateChatEvent({ msg: { type: 'text', text: 'hi' }, senderPubkey: 'ban', senderRole: ROLES.PEER, bannedList: ['ban'] }).allowed, false);
  assert.equal(validateChatEvent({ msg: { type: 'recommendation_status', recommendationId: 'rec-1', status: 'added' }, senderPubkey: 'peer-1', senderRole: ROLES.PEER }).allowed, false);
  assert.equal(validateChatEvent({ msg: { type: 'recommendation_status', recommendationId: 'rec-1', status: 'added' }, senderPubkey: 'admin-1', senderRole: ROLES.ADMIN }).allowed, true);
  assert.equal(validateChatEvent({ msg: { type: 'recommendation_vote', recommendationId: 'rec-1', peerId: 'other-peer', vote: 'agree' }, senderPubkey: 'peer-1', senderRole: ROLES.PEER }).allowed, false);
  assert.equal(validateChatEvent({ msg: { type: 'recommendation_delete', recommendationId: 'rec-1' }, senderPubkey: 'peer-2', senderRole: ROLES.PEER, existingRec: rec }).allowed, false);
  assert.equal(validateChatEvent({ msg: { type: 'recommendation_delete', recommendationId: 'rec-1' }, senderPubkey: 'peer-1', senderRole: ROLES.PEER, existingRec: rec }).allowed, true);
});

test('p2pProtocol: monotonic created_at and out-of-order multi-relay freshness checks', () => {
  const map = new Map();
  const baseMs = 1_700_000_000_200; // sec 1700000000
  const t1 = nextMonotonicCreatedAt(map, 'room-1', baseMs);
  const t2 = nextMonotonicCreatedAt(map, 'room-1', baseMs + 50);
  const t3 = nextMonotonicCreatedAt(map, 'room-1', baseMs + 100);
  assert.equal(t1, 1700000000);
  assert.equal(t2, 1700000001);
  assert.equal(t3, 1700000002);

  // Freshness across slow/fast relays
  const seen = new Map();
  assert.equal(acceptIfFresherEvent(seen, 'state:r1', { id: 'ev2', created_at: 1005 }, { _seq: 2, _ts: 5000 }), true);
  // Stale replay from slower relay must be rejected!
  assert.equal(acceptIfFresherEvent(seen, 'state:r1', { id: 'ev1', created_at: 1000 }, { _seq: 1, _ts: 4000 }), false);
  // Same second, smaller seq rejected; higher seq accepted
  assert.equal(acceptIfFresherEvent(seen, 'state:r1', { id: 'ev1b', created_at: 1005 }, { _seq: 1, _ts: 4900 }), false);
  assert.equal(acceptIfFresherEvent(seen, 'state:r1', { id: 'ev3', created_at: 1005 }, { _seq: 3, _ts: 5100 }), true);
  // Duplicate event id rejected
  assert.equal(acceptIfFresherEvent(seen, 'state:r1', { id: 'ev3', created_at: 1005 }, { _seq: 3, _ts: 5100 }), false);
});

test('p2pProtocol: computeSyncedStartTime handles live latency, pause state, and fresh restarts', () => {
  const track = { id: 'trk-1', duration: 200 };
  const now = 100_000;

  // Playing: compensates 2s transit latency
  assert.equal(computeSyncedStartTime({
    track,
    startTime: 0,
    currentTimeState: { trackId: 'trk-1', time: 45, timestamp: now - 2000 },
    isPlaying: true,
    trackEventTimestamp: 50_000,
    nowMs: now,
  }), 47);

  // Paused: NO transit latency added
  assert.equal(computeSyncedStartTime({
    track,
    startTime: 0,
    currentTimeState: { trackId: 'trk-1', time: 45, timestamp: now - 4000 },
    isPlaying: false,
    trackEventTimestamp: 50_000,
    nowMs: now,
  }), 45);

  // Fresh explicit replay of same track ignores old currentTime from earlier play
  assert.equal(computeSyncedStartTime({
    track,
    startTime: 0,
    currentTimeState: { trackId: 'trk-1', time: 180, timestamp: 50_000 },
    isPlaying: true,
    trackEventTimestamp: 99_500,
    action: 'play',
    nowMs: now,
  }), 0);

  // Normalize banned helper
  assert.deepEqual(normalizeBannedList('pk1'), ['pk1']);
  assert.deepEqual(normalizeBannedList(['pk1', '', null, 'pk2']), ['pk1', 'pk2']);
});

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 2: CustomAudioPlayer Lifecycle, Leak & Glitch Prevention Tests
// ─────────────────────────────────────────────────────────────────────────────

test('CustomAudioPlayer: superseded load() cleans up listeners & avoids stale seek or false pause', async () => {
  const harness = createAudioHarness();
  const shims = installGlobalBrowserShims(harness);
  try {
    const player = new CustomAudioPlayer();
    const audio = harness.createdAudios[0];
    const playChanges = [];
    const errors = [];
    player.onPlayStateChange = (p) => playChanges.push(p);
    player.onError = (e) => errors.push(e);

    // Load track 1 starting at 120s (autoPlay=true) -> muted unlock while seeking
    const load1 = player.load('https://cdn.example.com/1.mp4', true, 120);
    assert.equal(audio.muted, true);

    // Immediately supersede with track 2 starting at 0s (simulates rapid skip)
    const load2 = player.load('https://cdn.example.com/2.mp4', true, 0);
    assert.equal(audio.muted, false);

    // load1 MUST reject with AbortError
    await assert.rejects(load1, (err) => err.name === 'AbortError');

    // Trigger metadata & canplay for track 2 — leaked load1 listener MUST NOT jump currentTime to 120!
    audio.triggerMetadataAndCanPlay(180);
    await load2;
    assert.equal(audio.currentTime, 0);
    assert.equal(errors.length, 0);

    // Verify swapping src during autoPlay transition never emitted a false `false` pause event
    assert.equal(playChanges.includes(false), false);

    player.destroy();
  } finally {
    shims.restore();
  }
});

test('CustomAudioPlayer: stop() aborts pending load cleanly without triggering onError', async () => {
  const harness = createAudioHarness();
  const shims = installGlobalBrowserShims(harness);
  try {
    const player = new CustomAudioPlayer();
    const errors = [];
    player.onError = (e) => errors.push(e);

    const pendingLoad = player.load('https://cdn.example.com/slow.mp4', true, 30);
    player.stop();

    await assert.rejects(pendingLoad, (err) => err.name === 'AbortError');
    assert.equal(errors.length, 0);
    assert.equal(harness.createdAudios[0].muted, false);

    player.destroy();
  } finally {
    shims.restore();
  }
});

test('CustomAudioPlayer: play() resumes suspended AudioContext even when audio is already unpaused & EQ ramps smoothly', async () => {
  const harness = createAudioHarness();
  const shims = installGlobalBrowserShims(harness);
  try {
    const player = new CustomAudioPlayer();
    const audio = harness.createdAudios[0];
    const ctx = harness.createdContexts[0];

    audio.src = 'https://cdn.example.com/track.mp4';
    audio.paused = false;
    ctx.state = 'suspended';

    await player.play();
    assert.equal(ctx.state, 'running');
    assert.ok(ctx.resumeCalls >= 1);

    for (const mode of ['off', 'natural', 'enhanced', 'bassboosted']) {
      player.setSoundEngineMode(mode);
    }
    assert.equal(player.soundMode, 'bassboosted');
    assert.ok(player.headroomGain.gain.scheduled.some(([op]) => op === 'ramp'));

    player.destroy();
  } finally {
    shims.restore();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// SUITE 3: End-to-End Multi-Peer Nostr Room Integration (Host, Admin, Listeners)
// ─────────────────────────────────────────────────────────────────────────────

async function loadBundledContexts() {
  // Mock nostr service with a shared in-memory multi-relay hub controllable by tests
  const virtualPlugin = {
    name: 'mock-services',
    setup(build) {
      build.onResolve({ filter: /services\/nostr$/ }, () => ({
        path: 'mock-nostr',
        namespace: 'mock-ns',
      }));
      build.onResolve({ filter: /services\/musicApi$/ }, () => ({
        path: 'mock-music-api',
        namespace: 'mock-ns',
      }));
      build.onLoad({ filter: /^mock-nostr$/, namespace: 'mock-ns' }, () => ({
        contents: `
          export const DEFAULT_RELAYS = ['wss://relay1.test', 'wss://relay2.test'];
          export const pool = globalThis.__TEST_NOSTR_POOL__;
          export const signEvent = (tpl, sk) => {
            const pk = typeof sk === 'string' ? sk : 'pk-unknown';
            const id = 'ev-' + (++globalThis.__TEST_EV_ID__);
            return { ...tpl, pubkey: pk, id, sig: 'sig-' + id };
          };
          export const bytesToHex = (b) => String(b);
          export const hexToBytes = (h) => h;
          export const getOrCreateKeys = () => ({ pk: 'pk', sk: 'sk' });
          export const getUserRelays = async () => DEFAULT_RELAYS;
        `,
        loader: 'js',
      }));
      build.onLoad({ filter: /^mock-music-api$/, namespace: 'mock-ns' }, () => ({
        contents: `
          export const decodeHtml = (s) => s || '';
          export const resolveTrackStream = async (id) => 'https://cdn.test/' + id + '.mp4';
          export const getRecommendations = async (track) => ([
            { id: 'rec-after-' + track.id, title: 'Radio Next', author: 'AutoDJ', thumbnail: 'img', duration: 180, downloadUrl: 'https://cdn.test/rec.mp4' }
          ]);
          export const getLyrics = async () => ({ lyrics: null, isSynced: false });
        `,
        loader: 'js',
      }));
    },
  };

  const entrySource = `
    import React, { useEffect } from 'react';
    import { createRoot } from 'react-dom/client';
    import { OrbitProvider, useOrbit } from './src/context/OrbitContext.jsx';
    import { PlaybackProvider, usePlayback } from './src/context/PlaybackContext.jsx';

    function PeerHarness({ onReady }) {
      const orbit = useOrbit();
      const playback = usePlayback();
      useEffect(() => {
        onReady({ orbit, playback });
      });
      return null;
    }

    export function mountPeer(container, onReady) {
      const root = createRoot(container);
      root.render(
        React.createElement(
          OrbitProvider,
          null,
          React.createElement(
            PlaybackProvider,
            null,
            React.createElement(PeerHarness, { onReady })
          )
        )
      );
      return () => root.unmount();
    }
  `;

  const result = await esbuild.build({
    stdin: {
      contents: entrySource,
      resolveDir: ROOT_DIR,
      loader: 'jsx',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    plugins: [virtualPlugin],
    jsx: 'automatic',
  });

  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

function createInMemoryRelayPool() {
  const subscribers = [];
  const storedEvents = [];
  let delayPublish = false;
  const delayedQueue = [];

  const matchesFilter = (filter, ev) => {
    if (filter.kinds && !filter.kinds.includes(ev.kind)) return false;
    if (filter.authors && !filter.authors.includes(ev.pubkey)) return false;
    for (const k of Object.keys(filter)) {
      if (k.startsWith('#')) {
        const tagName = k.slice(1);
        const wanted = filter[k];
        if (!ev.tags.some(([t, v]) => t === tagName && wanted.includes(v))) return false;
      }
    }
    return true;
  };

  return {
    storedEvents,
    setDelayMode(v) { delayPublish = v; },
    flushDelayed() {
      const batch = delayedQueue.splice(0);
      for (const ev of batch) this._deliver(ev);
    },
    injectRawEvent(ev) {
      this._deliver(ev);
    },
    _deliver(ev) {
      for (const sub of [...subscribers]) {
        if (sub.closed) continue;
        if (sub.filters.some((f) => matchesFilter(f, ev))) {
          sub.cbs.onevent?.(ev);
        }
      }
    },
    subscribeMany(_relays, filters, cbs) {
      const sub = { filters, cbs, closed: false };
      subscribers.push(sub);
      // Replay matching stored events asynchronously, then fire oneose
      setTimeout(() => {
        if (sub.closed) return;
        for (const ev of storedEvents) {
          if (sub.filters.some((f) => matchesFilter(f, ev))) {
            sub.cbs.onevent?.(ev);
          }
        }
        sub.cbs.oneose?.();
      }, 10);
      return {
        close() { sub.closed = true; },
      };
    },
    publish(relays, ev) {
      if (ev.kind === 30000) {
        const dTag = ev.tags.find(t => t[0] === 'd')?.[1];
        const idx = storedEvents.findIndex(e => e.kind === 30000 && e.pubkey === ev.pubkey && e.tags.find(t => t[0] === 'd')?.[1] === dTag);
        if (idx !== -1) {
          const prev = storedEvents[idx];
          if (ev.created_at > prev.created_at || (ev.created_at === prev.created_at && ev.id < prev.id)) {
            storedEvents[idx] = ev;
          }
        } else {
          storedEvents.push(ev);
        }
      } else {
        storedEvents.push(ev);
      }

      if (delayPublish) {
        delayedQueue.push(ev);
      } else {
        setTimeout(() => this._deliver(ev), 5);
      }
      return relays.map(() => Promise.resolve('ok'));
    },
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs = 4000, msg = 'condition timed out') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await wait(20);
  }
  const text = typeof msg === 'function' ? msg() : msg;
  throw new Error(`Timeout waiting for: ${text}`);
}

test('Integration: Host, Admin, and Listener multi-peer sync, stale relay rejection, role enforcement & repeat', async () => {
  const audioHarness = createAudioHarness();
  const shims = installGlobalBrowserShims(audioHarness);
  globalThis.__TEST_EV_ID__ = 0;
  const relayPool = createInMemoryRelayPool();
  globalThis.__TEST_NOSTR_POOL__ = relayPool;

  let unmountHost = null;
  let unmountAdmin = null;
  let unmountListener = null;

  try {
    const { mountPeer } = await loadBundledContexts();

    const peers = {
      host: { latest: null, audio: null },
      admin: { latest: null, audio: null },
      listener: { latest: null, audio: null },
    };

    const cHost = shims.mockDocument.createElement('div');
    const cAdmin = shims.mockDocument.createElement('div');
    const cListener = shims.mockDocument.createElement('div');

    unmountHost = mountPeer(cHost, (api) => { peers.host.latest = api; });
    unmountAdmin = mountPeer(cAdmin, (api) => { peers.admin.latest = api; });
    unmountListener = mountPeer(cListener, (api) => { peers.listener.latest = api; });

    await waitFor(() => peers.host.latest && peers.admin.latest && peers.listener.latest, 2000, 'contexts mounted');

    peers.host.audio = audioHarness.createdAudios[0];
    peers.admin.audio = audioHarness.createdAudios[1];
    peers.listener.audio = audioHarness.createdAudios[2];

    const roomId = 'bloom-test-room';
    const hostPk = 'host-pk-0001';
    const adminPk = 'admin-pk-0002';
    const listenerPk = 'listener-pk-0003';

    try {
      // 1. Host initializes room
      await peers.host.latest.orbit.initP2P(roomId, 'HostUser', true, null, hostPk, hostPk, false, ['wss://relay1.test'], 'Chill Party');
      await waitFor(() => peers.host.latest.orbit.status === 'connected', 2500, 'host connected');

      // 2. Admin-to-be and Listener join room
      await peers.admin.latest.orbit.initP2P(roomId, 'AdminUser', false, hostPk, adminPk, adminPk, false, ['wss://relay1.test']);
      await peers.listener.latest.orbit.initP2P(roomId, 'ListenerUser', false, hostPk, listenerPk, listenerPk, false, ['wss://relay1.test']);
      await waitFor(
        () => peers.admin.latest.orbit.status === 'connected' && peers.listener.latest.orbit.status === 'connected',
        3000,
        () => `listeners connected (admin=${peers.admin.latest.orbit.status}, listener=${peers.listener.latest.orbit.status}, stored=${relayPool.storedEvents.length})`
      );

    // 3. Host plays Track 1 while previously never having played (isPlaying was initially undefined/false!)
    const track1 = {
      id: 'track-1',
      title: 'Song One',
      author: 'Artist A',
      thumbnail: 'https://img.test/1.jpg',
      duration: 180,
      downloadUrl: 'https://cdn.test/track-1.mp4',
    };
    const track2 = {
      id: 'track-2',
      title: 'Song Two',
      author: 'Artist B',
      thumbnail: 'https://img.test/2.jpg',
      duration: 210,
      downloadUrl: 'https://cdn.test/track-2.mp4',
    };
    const track3 = {
      id: 'track-3',
      title: 'Song Three',
      author: 'Artist C',
      thumbnail: 'https://img.test/3.jpg',
      duration: 190,
      downloadUrl: 'https://cdn.test/track-3.mp4',
    };

    const hostLoadPromise = peers.host.latest.playback.loadTrack(track1, -1, 0, true, hostPk);
    await wait(20);
    peers.host.audio.triggerMetadataAndCanPlay(180);
    await hostLoadPromise;

    await waitFor(
      () =>
        peers.listener.latest.playback.currentTrack?.id === 'track-1' &&
        peers.admin.latest.playback.currentTrack?.id === 'track-1',
      2500,
      'track 1 propagated to peers'
    );

    peers.listener.audio.triggerMetadataAndCanPlay(180);
    peers.admin.audio.triggerMetadataAndCanPlay(180);

    await waitFor(
      () => peers.listener.latest.playback.isPlaying === true && peers.admin.latest.playback.isPlaying === true,
      2000,
      'listeners playing track 1 without being paused'
    );
    assert.equal(peers.host.latest.playback.isPlaying, true);
    assert.equal(peers.listener.latest.playback.networkIsPlaying, true);

    // 4. Inject a STALE out-of-order event from a slow relay saying isPlaying: false (older created_at)
    relayPool.injectRawEvent({
      id: 'ev-stale-pause',
      kind: 30000,
      pubkey: hostPk,
      created_at: 100, // much older than current!
      tags: [['d', roomId]],
      content: JSON.stringify({ currentTrack: { track: track1 }, isPlaying: { status: false, originator: hostPk }, _seq: 1, _ts: 100 }),
    });
    await wait(50);
    // Listener MUST NOT get paused by stale relay replay!
    assert.equal(peers.listener.latest.playback.isPlaying, true);

    // 5. Host pauses -> Listener pauses cleanly
    await peers.host.latest.playback.togglePlay();
    await waitFor(() => peers.listener.latest.playback.isPlaying === false, 2000, 'listener paused when host paused');

    // 6. Host promotes AdminUser -> Admin plays track2 from Search (index = -1) while Host was PAUSED!
    await peers.host.latest.orbit.stateDb.put(`peer_role_${adminPk}`, ROLES.ADMIN);
    await waitFor(() => peers.admin.latest.playback.canControl === true, 2000, 'admin got control');
    assert.equal(peers.listener.latest.playback.canControl, false);

    // Regular peer tries to pause/play or hijack track -> ignored!
    peers.listener.latest.playback.loadTrack(track3, -1, 0, true, listenerPk);
    await wait(200);
    assert.equal(peers.host.latest.playback.currentTrack?.id, 'track-1');

    // Admin plays track2 while paused
    await peers.admin.latest.playback.loadTrack(track2, -1, 0, true, adminPk);
    await waitFor(() => peers.host.latest.playback.currentTrack?.id === 'track-2', 2000, 'host received admin track 2');
    peers.host.audio.triggerMetadataAndCanPlay(210);

    await waitFor(() => peers.listener.latest.playback.currentTrack?.id === 'track-2', 2000, 'listener received track 2');
    peers.listener.audio.triggerMetadataAndCanPlay(210);
    peers.admin.audio.triggerMetadataAndCanPlay(210);

    await waitFor(
      () =>
        peers.host.latest.playback.isPlaying === true &&
        peers.admin.latest.playback.isPlaying === true &&
        peers.listener.latest.playback.isPlaying === true,
      2000,
      'all peers playing admin-selected track 2'
    );

    // 7. Listener finishes track2 slightly BEFORE Host, then Host enables Repeat and finishes track2
    await peers.host.latest.playback.setIsRepeat(true);
    await waitFor(() => peers.listener.latest.playback.isRepeat === true, 2000, 'repeat synced to listener');

    peers.listener.audio.triggerEnded();
    await waitFor(() => peers.listener.latest.playback.hasTrackEnded === true, 1000, 'listener reached track end');

    // Host hits end -> repeat restarts track2 from 0 and clears listener hasTrackEnded!
    peers.host.audio.triggerEnded();
    await waitFor(
      () => peers.listener.latest.playback.hasTrackEnded === false && peers.listener.latest.playback.isPlaying === true,
      2000,
      'listener cleared ended state and repeated with host'
    );

    // 8. Regression test for bannedList.length > 0 bug:
    // Kick a dummy peer, then promote ListenerUser to Admin -> Admin & Listener MUST still see updated roles!
    await peers.host.latest.orbit.stateDb.put('banned', ['kicked-pk-999']);
    await wait(200);
    await peers.host.latest.orbit.stateDb.put(`peer_role_${listenerPk}`, ROLES.ADMIN);
    await waitFor(
      () => peers.listener.latest.orbit.peerRoles[listenerPk] === ROLES.ADMIN && peers.listener.latest.playback.canControl === true,
      2000,
      'role promotion still propagates after banned list is non-empty'
    );

    // 9. Admin tries to kick Host (Owner) via direct intent -> Host MUST reject!
    await peers.admin.latest.orbit.stateDb.put('banned', ['kicked-pk-999', hostPk]);
    await wait(200);
    assert.equal(peers.host.latest.orbit.peerRoles[hostPk], ROLES.OWNER);
    assert.equal(peers.host.latest.orbit.stateDb.getSync('banned').includes(hostPk), false);

    // 10. Clear queue -> everyone stops cleanly
    peers.host.latest.playback.clearQueue();
    await waitFor(
      () =>
        peers.host.latest.playback.currentTrack === null &&
        peers.listener.latest.playback.currentTrack === null &&
        peers.listener.latest.playback.isPlaying === false,
      2000,
      'clearQueue stopped playback across room'
    );
    } finally {
      await peers.listener.latest?.orbit?.stopP2P?.();
      await peers.admin.latest?.orbit?.stopP2P?.();
      await peers.host.latest?.orbit?.stopP2P?.();
      unmountListener?.();
      unmountAdmin?.();
      unmountHost?.();
    }
  } finally {
    delete globalThis.__TEST_NOSTR_POOL__;
    delete globalThis.__TEST_EV_ID__;
    shims.restore();
  }
});

test('Integration: late joiner live/paused sync, autoplay-block recovery, radio autoplay, stale leave guard & banned rejection', async () => {
  const audioHarness = createAudioHarness();
  const shims = installGlobalBrowserShims(audioHarness);
  globalThis.__TEST_EV_ID__ = 0;
  const relayPool = createInMemoryRelayPool();
  globalThis.__TEST_NOSTR_POOL__ = relayPool;

  let unmountHost = null;
  let unmountLate = null;
  let unmountPaused = null;

  try {
    const { mountPeer } = await loadBundledContexts();
    const peers = {
      host: { latest: null, audio: null },
      late: { latest: null, audio: null },
      pausedJoiner: { latest: null, audio: null },
    };

    unmountHost = mountPeer(shims.mockDocument.createElement('div'), (api) => { peers.host.latest = api; });
    unmountLate = mountPeer(shims.mockDocument.createElement('div'), (api) => { peers.late.latest = api; });
    unmountPaused = mountPeer(shims.mockDocument.createElement('div'), (api) => { peers.pausedJoiner.latest = api; });

    await waitFor(() => peers.host.latest && peers.late.latest && peers.pausedJoiner.latest, 2000, 'all peers mounted');
    peers.host.audio = audioHarness.createdAudios[0];
    peers.late.audio = audioHarness.createdAudios[1];
    peers.pausedJoiner.audio = audioHarness.createdAudios[2];

    const roomId = 'bloom-late-join-room';
    const hostPk = 'host-pk-100';
    const latePk = 'late-pk-200';
    const pausedJoinerPk = 'paused-pk-300';

    try {
      await peers.host.latest.orbit.initP2P(roomId, 'Host', true, null, hostPk, hostPk, false, ['wss://relay1.test'], 'Late Sync');
      await waitFor(() => peers.host.latest.orbit.status === 'connected', 2500, 'host connected');

      const track1 = {
        id: 't-main',
        title: 'Main Track',
        author: 'Band',
        thumbnail: 'https://img.test/m.jpg',
        duration: 240,
        downloadUrl: 'https://cdn.test/t-main.mp4',
      };

      const pLoad = peers.host.latest.playback.loadTrack(track1, -1, 0, true, hostPk);
      await wait(15);
      peers.host.audio.triggerMetadataAndCanPlay(240);
      await pLoad;

      // Advance Host playhead to 85s
      peers.host.audio.currentTime = 85;
      await wait(100);

      // Late listener joins with autoplay blocked by browser initially!
      peers.late.audio.blockNextPlay = true;
      await peers.late.latest.orbit.initP2P(roomId, 'LateListener', false, hostPk, latePk, latePk, false, ['wss://relay1.test']);
      await waitFor(() => peers.late.latest.orbit.status === 'connected' && peers.late.latest.playback.currentTrack?.id === 't-main', 2500, 'late listener synced');
      peers.late.audio.triggerMetadataAndCanPlay(240);

      await waitFor(() => peers.late.latest.playback.error === 'autoplay-interact-blocked', 2000, 'late listener flagged autoplay-interact-blocked');
      assert.equal(peers.late.latest.playback.isPlaying, false);
      assert.equal(peers.late.latest.playback.networkIsPlaying, true);
      // Verify late listener seeked near Host's 85s live time (not 0s!)
      await waitFor(() => peers.late.audio.currentTime >= 84, 2000, () => `late listener synced to ~85s (got ${peers.late.audio.currentTime})`);

      // Simulate user tapping anywhere (global interact listener unblocks & resumes!)
      peers.late.audio.blockNextPlay = false;
      shims.mockWindow.dispatchEvent(new shims.mockWindow.CustomEvent('click'));
      await waitFor(() => peers.late.latest.playback.isPlaying === true && peers.late.latest.playback.error === null, 2000, 'global interact unblocked playback');

      // Stale leave event from earlier timestamp MUST NOT remove LateListener
      relayPool.injectRawEvent({
        id: 'ev-stale-leave',
        kind: 30000,
        pubkey: latePk,
        created_at: 100, // older than LateListener's join
        tags: [['d', `leave-${roomId}`], ['p', hostPk]],
        content: JSON.stringify({ displayName: 'LateListener', ts: 100 }),
      });
      await wait(150);
      assert.ok(peers.host.latest.orbit.peers.includes(latePk), 'stale leave must not drop active peer');

      // Host pauses at 90s -> LateListener pauses; then PausedJoiner joins and MUST stay paused!
      peers.host.audio.currentTime = 90;
      await peers.host.latest.playback.togglePlay();
      await waitFor(() => peers.late.latest.playback.isPlaying === false, 2000, 'late listener paused');

      await peers.pausedJoiner.latest.orbit.initP2P(roomId, 'PausedJoiner', false, hostPk, pausedJoinerPk, pausedJoinerPk, false, ['wss://relay1.test']);
      await waitFor(() => peers.pausedJoiner.latest.orbit.status === 'connected' && peers.pausedJoiner.latest.playback.currentTrack?.id === 't-main', 2500, 'paused joiner synced');
      peers.pausedJoiner.audio.triggerMetadataAndCanPlay(240);
      await wait(150);
      assert.equal(peers.pausedJoiner.latest.playback.isPlaying, false);
      assert.equal(peers.pausedJoiner.latest.playback.networkIsPlaying, false);

      // Host resumes and hits end of queue -> auto-fetches recommendation & advances all listeners!
      await peers.host.latest.playback.togglePlay();
      await waitFor(() => peers.host.latest.playback.isPlaying === true, 1500, 'host resumed');
      peers.host.audio.triggerEnded();

      await waitFor(
        () => peers.host.latest.playback.currentTrack?.id === 'rec-after-t-main',
        2000,
        'host started loading radio recommendation'
      );
      peers.host.audio.triggerMetadataAndCanPlay(180);

      await waitFor(
        () =>
          peers.late.latest.playback.currentTrack?.id === 'rec-after-t-main' &&
          peers.pausedJoiner.latest.playback.currentTrack?.id === 'rec-after-t-main',
        2500,
        'radio recommendation synced to listeners'
      );
      peers.late.audio.triggerMetadataAndCanPlay(180);
      peers.pausedJoiner.audio.triggerMetadataAndCanPlay(180);

      await waitFor(
        () =>
          peers.host.latest.playback.isPlaying === true &&
          peers.late.latest.playback.isPlaying === true &&
          peers.pausedJoiner.latest.playback.isPlaying === true,
        2000,
        'all peers playing recommended track'
      );

      // Banned peer trying to join via join-${roomId} is rejected by Host
      await peers.host.latest.orbit.stateDb.put('banned', ['evil-banned-pk']);
      await wait(200);
      relayPool.injectRawEvent({
        id: 'ev-banned-join',
        kind: 30000,
        pubkey: 'evil-banned-pk',
        created_at: Math.floor(Date.now() / 1000) + 2,
        tags: [['d', `join-${roomId}`], ['p', hostPk]],
        content: JSON.stringify({ displayName: 'EvilBanned', ts: Date.now() }),
      });
      await wait(200);
      assert.equal(peers.host.latest.orbit.peers.includes('evil-banned-pk'), false);

      // Removing last item from queue stops playback across room
      peers.host.latest.playback.removeFromQueue(1);
      peers.host.latest.playback.removeFromQueue(0);
      await waitFor(
        () =>
          peers.host.latest.playback.currentTrack === null &&
          peers.late.latest.playback.currentTrack === null,
        2000,
        'removing last track stops room playback'
      );
    } finally {
      await peers.pausedJoiner.latest?.orbit?.stopP2P?.();
      await peers.late.latest?.orbit?.stopP2P?.();
      await peers.host.latest?.orbit?.stopP2P?.();
      unmountPaused?.();
      unmountLate?.();
      unmountHost?.();
    }
  } finally {
    delete globalThis.__TEST_NOSTR_POOL__;
    delete globalThis.__TEST_EV_ID__;
    shims.restore();
  }
});

test('Integration: chat security, mid-song stream recovery, rapid admin skip & admin seek', async () => {
  const audioHarness = createAudioHarness();
  const shims = installGlobalBrowserShims(audioHarness);
  globalThis.__TEST_EV_ID__ = 0;
  const relayPool = createInMemoryRelayPool();
  globalThis.__TEST_NOSTR_POOL__ = relayPool;

  let unmountHost = null;
  let unmountAdmin = null;

  try {
    const { mountPeer } = await loadBundledContexts();
    const peers = {
      host: { latest: null, audio: null },
      admin: { latest: null, audio: null },
    };

    unmountHost = mountPeer(shims.mockDocument.createElement('div'), (api) => { peers.host.latest = api; });
    unmountAdmin = mountPeer(shims.mockDocument.createElement('div'), (api) => { peers.admin.latest = api; });
    await waitFor(() => peers.host.latest && peers.admin.latest, 2000, 'peers mounted');

    peers.host.audio = audioHarness.createdAudios[0];
    peers.admin.audio = audioHarness.createdAudios[1];

    const roomId = 'bloom-chat-rec-room';
    const hostPk = 'host-pk-chat';
    const adminPk = 'admin-pk-chat';
    const peerPk = 'peer-pk-chat';

    try {
      await peers.host.latest.orbit.initP2P(roomId, 'Host', true, null, hostPk, hostPk, false, ['wss://relay1.test']);
      await waitFor(() => peers.host.latest.orbit.status === 'connected', 2000, 'host connected');

      await peers.admin.latest.orbit.initP2P(roomId, 'Admin', false, hostPk, adminPk, adminPk, false, ['wss://relay1.test']);
      await waitFor(() => peers.admin.latest.orbit.status === 'connected', 2000, 'admin connected');

      await peers.host.latest.orbit.stateDb.put(`peer_role_${adminPk}`, ROLES.ADMIN);
      await waitFor(() => peers.admin.latest.playback.canControl === true, 2000, 'admin promoted');

      // Populate 3-track queue and start track 0
      const qTracks = [
        { id: 'q0', title: 'Q0', author: 'A', thumbnail: 't', duration: 200, downloadUrl: 'https://cdn.test/q0.mp4' },
        { id: 'q1', title: 'Q1', author: 'B', thumbnail: 't', duration: 200, downloadUrl: 'https://cdn.test/q1.mp4' },
        { id: 'q2', title: 'Q2', author: 'C', thumbnail: 't', duration: 200, downloadUrl: 'https://cdn.test/q2.mp4' },
      ];
      peers.host.latest.playback.addMultipleToQueue(qTracks);
      await wait(10);
      peers.host.audio.triggerMetadataAndCanPlay(200);
      await waitFor(() => peers.admin.latest.playback.queue.length === 3 && peers.admin.latest.playback.currentTrack?.id === 'q0', 2000, 'queue synced');
      peers.admin.audio.triggerMetadataAndCanPlay(200);

      // Admin skips rapidly twice (q0 -> q1 -> q2) before Host echoes q1!
      peers.admin.latest.playback.playNext(true);
      peers.admin.latest.playback.playNext(true);
      await waitFor(() => peers.host.latest.playback.currentTrack?.id === 'q2', 2000, 'rapid double-skip reached q2 on host');
      peers.host.audio.triggerMetadataAndCanPlay(200);
      await waitFor(() => peers.admin.latest.playback.currentTrack?.id === 'q2', 2000, 'q2 synced back to admin');
      peers.admin.audio.triggerMetadataAndCanPlay(200);

      // Admin seeks to 42s -> Host seeks to 42s cleanly
      peers.admin.latest.playback.seek(42);
      await waitFor(() => Math.abs(peers.host.audio.currentTime - 42) < 1, 2000, 'host honored admin seek to 42s');

      // Mid-song stream error recovery on Host: simulates transient CDN drop at 42s -> auto-resolves & reloads
      peers.host.audio.currentTime = 42;
      peers.host.audio.error = { code: 2, message: 'Network drop' };
      peers.host.audio.dispatchEvent('error');
      await waitFor(() => peers.host.audio.src.includes('https://cdn.test/q2.mp4'), 2000, 'host attempted stream recovery');
      peers.host.audio.error = null;
      peers.host.audio.triggerMetadataAndCanPlay(200);
      await waitFor(() => peers.host.latest.playback.isPlaying === true, 2000, 'host recovered playback after stream error');

      // Chat security: peer cannot forge recommendation_status; banned peer messages are dropped
      await peers.host.latest.orbit.chatDb.add({
        id: 'rec-sec-1',
        type: 'recommendation',
        sender: 'Peer',
        peerId: peerPk,
        timestamp: Date.now(),
        track: qTracks[1],
        votes: {},
        status: 'pending',
      });
      await wait(150);

      // Forged recommendation_status from regular peer must be ignored
      relayPool.injectRawEvent({
        id: 'ev-forged-status',
        kind: 9,
        pubkey: peerPk,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['h', roomId]],
        content: JSON.stringify({ type: 'recommendation_status', recommendationId: 'rec-sec-1', status: 'added' }),
      });
      await wait(100);
      const recsAfterForge = await peers.host.latest.orbit.chatDb.all();
      const targetRec = recsAfterForge.find((e) => e.payload.value.id === 'rec-sec-1')?.payload?.value;
      assert.equal(targetRec?.status, 'pending');

      // Banned user's chat message must be dropped
      await peers.host.latest.orbit.stateDb.put('banned', ['banned-chatter']);
      await wait(150);
      relayPool.injectRawEvent({
        id: 'ev-banned-chat',
        kind: 9,
        pubkey: 'banned-chatter',
        created_at: Math.floor(Date.now() / 1000),
        tags: [['h', roomId]],
        content: JSON.stringify({ id: 'msg-ban', type: 'text', text: 'spam', sender: 'Spammer', timestamp: Date.now() }),
      });
      await wait(100);
      const msgsAfterBan = await peers.host.latest.orbit.chatDb.all();
      assert.equal(msgsAfterBan.some((e) => e.payload.value.id === 'msg-ban'), false);
    } finally {
      await peers.admin.latest?.orbit?.stopP2P?.();
      await peers.host.latest?.orbit?.stopP2P?.();
      unmountAdmin?.();
      unmountHost?.();
    }
  } finally {
    delete globalThis.__TEST_NOSTR_POOL__;
    delete globalThis.__TEST_EV_ID__;
    shims.restore();
  }
});
