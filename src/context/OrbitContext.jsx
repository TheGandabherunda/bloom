/* eslint-disable no-empty */
import React, { createContext, useContext, useState, useCallback, useRef, useEffect } from 'react';
import { pool, signEvent, DEFAULT_RELAYS } from '../services/nostr';
import { getSavedDeletedRecs, saveDeletedRec } from '../utils/chatStorage';
import {
  ROLES,
  BUNDLE_SUFFIX_KEYS,
  normalizeBannedList,
  validateHostIntent,
  validateChatEvent,
  nextMonotonicCreatedAt,
  acceptIfFresherEvent,
} from '../utils/p2pProtocol';

const OrbitContext = createContext(null);

const STATE_PUBLISH_DEBOUNCE_MS = 120;
const BEACON_PUBLISH_DEBOUNCE_MS = 1000;
const HOST_RECOVERY_MAX_WAIT_MS = 1500;
const HOST_EOSE_SETTLE_MS = 150;
const JOIN_RETRY_INTERVAL_MS = 6000;
const JOIN_TIMEOUT_MS = 30000;

class MiniEmitter {
  constructor() { this.listeners = {}; }
  on(event, cb) {
    if (!this.listeners[event]) this.listeners[event] = [];
    if (!this.listeners[event].includes(cb)) {
      this.listeners[event].push(cb);
    }
  }
  off(event, cb) {
    if (!this.listeners[event]) return;
    this.listeners[event] = this.listeners[event].filter(l => l !== cb);
  }
  emit(event, data) {
    if (!this.listeners[event]) return;
    [...this.listeners[event]].forEach(cb => {
      try { cb(data); } catch (e) {}
    });
  }
}

const isMessageDuplicate = (m, msg) => {
  if (!m || !msg) return false;
  if (m.id && msg.id && m.id === msg.id) return true;
  if (m.timestamp === msg.timestamp && m.sender === msg.sender) {
    if (m.text && msg.text && m.text === msg.text) return true;
    if (m.image && msg.image && m.image === msg.image) return true;
    if (m.track?.id && msg.track?.id && m.track.id === msg.track.id) return true;
    if (!m.text && !msg.text && !m.image && !msg.image && m.type === msg.type) return true;
  }
  return false;
};

const isInternalMetaKey = (k) => k === '_seq' || k === '_ts' || k === 'force_sync_trigger';

export const OrbitProvider = ({ children }) => {
  const [status, setStatus] = useState('disconnected');
  const [peerId, setPeerId] = useState(null);
  const [peers, setPeers] = useState([]);
  const [peerNames, setPeerNames] = useState({});
  const [peerRoles, setPeerRoles] = useState({});
  const [isHost, setIsHost] = useState(false);
  const [roomId, setRoomId] = useState(null);
  const [hostId, setHostId] = useState(null);

  const deletedRecsRef = useRef(new Set());
  const peerRolesRef = useRef({});
  const peerNamesRef = useRef({});
  const bannedRef = useRef([]);
  const statusRef = useRef('disconnected');
  const roomRef = useRef(null);
  const peerIdRef = useRef(null);
  const sessionGenRef = useRef(0);

  const skRef = useRef(null);
  const relaysRef = useRef([]);
  const hostIdRef = useRef(null);
  const isHostRef = useRef(false);
  const isPublicRef = useRef(false);
  const subRef = useRef(null);
  const beaconIntervalRef = useRef(null);
  const joinIntervalRef = useRef(null);
  const joinTimeoutRef = useRef(null);
  const hostReadyTimeoutRef = useRef(null);
  const statePublishTimeoutRef = useRef(null);
  const beaconPublishTimeoutRef = useRef(null);
  const unloadCleanupRef = useRef(null);

  const lastCreatedAtRef = useRef(new Map());
  const seenEventMetaRef = useRef(new Map());
  const seqCounterRef = useRef(0);
  const initialEoseDoneRef = useRef(false);
  const joinedAtSecRef = useRef(0);
  const recoveredStateSecRef = useRef(0);

  useEffect(() => { peerRolesRef.current = peerRoles; }, [peerRoles]);
  useEffect(() => { peerNamesRef.current = peerNames; }, [peerNames]);
  useEffect(() => { peerIdRef.current = peerId; }, [peerId]);

  const [stateDbReady, setStateDbReady] = useState(null);
  const [chatDbReady, setChatDbReady] = useState(null);

  const setStatusWrapped = useCallback((newStatus) => {
    statusRef.current = newStatus;
    setStatus(newStatus);
  }, []);

  const publishSigned = useCallback(async (eventTemplate, { awaitPublish = false, timeoutMs = 800 } = {}) => {
    try {
      let signedEvent;
      if (skRef.current === 'extension') {
        if (!window.nostr?.signEvent) {
          console.error('[Nostr] window.nostr extension is unavailable for signing.');
          return null;
        }
        signedEvent = await window.nostr.signEvent(eventTemplate);
      } else {
        if (!skRef.current) {
          console.error('[Nostr] Missing signing key.');
          return null;
        }
        signedEvent = signEvent(eventTemplate, skRef.current);
      }

      const targetRelays = relaysRef.current?.length > 0 ? relaysRef.current : DEFAULT_RELAYS;
      const results = pool.publish(targetRelays, signedEvent);
      if (awaitPublish) {
        const settlePromise = Array.isArray(results)
          ? Promise.allSettled(results)
          : (results && typeof results.then === 'function' ? results.catch(() => {}) : Promise.resolve());
        await Promise.race([
          settlePromise,
          new Promise(resolve => setTimeout(resolve, timeoutMs)),
        ]);
      } else {
        if (Array.isArray(results)) {
          Promise.allSettled(results).then(() => {});
        } else if (results && typeof results.catch === 'function') {
          results.catch(() => {});
        }
      }
      return signedEvent;
    } catch (e) {
      console.error('[Nostr] Failed to publish event:', e);
      return null;
    }
  }, []);

  const deleteRoom = useCallback(async () => {
    const activeRoom = roomRef.current;
    const myPk = peerIdRef.current;
    if (isHostRef.current && activeRoom && skRef.current && myPk) {
      console.log(`[Nostr] Deleting room ${activeRoom} from network...`);
      const dVal = activeRoom.startsWith('bloom-') ? activeRoom : `bloom-${activeRoom}`;
      const beaconEvent = {
        kind: 30311,
        created_at: nextMonotonicCreatedAt(lastCreatedAtRef.current, `beacon:${dVal}`),
        tags: [
          ['d', dVal],
          ['status', 'ended'],
          ['p', myPk, 'host'],
        ],
        content: JSON.stringify({ roomId: activeRoom, activePeerIds: [], hostPk: myPk }),
      };

      const endStateEvent = {
        kind: 30000,
        created_at: nextMonotonicCreatedAt(lastCreatedAtRef.current, activeRoom),
        tags: [['d', activeRoom]],
        content: JSON.stringify({ room_ended: true, _seq: ++seqCounterRef.current, _ts: Date.now() }),
      };

      try {
        await Promise.all([
          publishSigned(beaconEvent, { awaitPublish: true }),
          publishSigned(endStateEvent, { awaitPublish: true }),
        ]);
        console.log('[Nostr] Room marked as ended on relays.');
      } catch (err) {
        console.error('[Nostr] Error deleting room:', err);
      }
    }
  }, [publishSigned]);

  const clearAllTimers = useCallback(() => {
    if (beaconIntervalRef.current) { clearInterval(beaconIntervalRef.current); beaconIntervalRef.current = null; }
    if (joinIntervalRef.current) { clearInterval(joinIntervalRef.current); joinIntervalRef.current = null; }
    if (joinTimeoutRef.current) { clearTimeout(joinTimeoutRef.current); joinTimeoutRef.current = null; }
    if (hostReadyTimeoutRef.current) { clearTimeout(hostReadyTimeoutRef.current); hostReadyTimeoutRef.current = null; }
    if (statePublishTimeoutRef.current) { clearTimeout(statePublishTimeoutRef.current); statePublishTimeoutRef.current = null; }
    if (beaconPublishTimeoutRef.current) { clearTimeout(beaconPublishTimeoutRef.current); beaconPublishTimeoutRef.current = null; }
  }, []);

  const stopP2P = useCallback(async () => {
    sessionGenRef.current += 1;
    const activeRoom = roomRef.current;
    const myPk = peerIdRef.current;

    if (unloadCleanupRef.current) {
      try { unloadCleanupRef.current(); } catch (e) {}
      unloadCleanupRef.current = null;
    }

    clearAllTimers();

    if (activeRoom && !isHostRef.current && skRef.current && myPk) {
      const myName = peerNamesRef.current[myPk] || localStorage.getItem('bloom_name') || 'A user';
      try {
        const leaveTags = [['d', `leave-${activeRoom}`]];
        if (hostIdRef.current) {
          leaveTags.push(['p', hostIdRef.current]);
        }
        await publishSigned({
          kind: 30000,
          created_at: nextMonotonicCreatedAt(lastCreatedAtRef.current, `leave-${activeRoom}`),
          tags: leaveTags,
          content: JSON.stringify({ displayName: myName, ts: Date.now() }),
        }, { awaitPublish: true, timeoutMs: 600 });
      } catch (e) {}
    }

    if (subRef.current) {
      try { subRef.current.close(); } catch (e) {}
      subRef.current = null;
    }

    window.dispatchEvent(new CustomEvent('bloom:stop-playback'));

    roomRef.current = null;
    peerRolesRef.current = {};
    peerNamesRef.current = {};
    bannedRef.current = [];
    deletedRecsRef.current = new Set();
    lastCreatedAtRef.current = new Map();
    seenEventMetaRef.current = new Map();
    seqCounterRef.current = 0;
    initialEoseDoneRef.current = false;
    recoveredStateSecRef.current = 0;
    isHostRef.current = false;
    hostIdRef.current = null;

    setStateDbReady(null);
    setChatDbReady(null);
    setPeers([]);
    setPeerNames({});
    setPeerRoles({});
    setIsHost(false);
    setHostId(null);
    setRoomId(null);
    setStatusWrapped('disconnected');
  }, [clearAllTimers, publishSigned, setStatusWrapped]);

  const initP2P = useCallback(async (
    nextRoomId,
    displayName,
    hostFlag = false,
    initialHostParam = null,
    nostrPk = null,
    nostrSk = null,
    isPublic = false,
    relays = [],
    roomName = null
  ) => {
    if (!nextRoomId || !nostrPk) return;
    if (roomRef.current === nextRoomId && (statusRef.current === 'connected' || statusRef.current === 'initializing')) {
      return;
    }

    // If switching to a different room or re-initializing from failed/other state, clean up first
    if (roomRef.current) {
      await stopP2P();
    }

    const mySessionGen = ++sessionGenRef.current;

    try {
      setStatusWrapped('initializing');
      const activeRelays = relays && relays.length > 0 ? relays : DEFAULT_RELAYS;

      roomRef.current = nextRoomId;
      peerIdRef.current = nostrPk;
      skRef.current = nostrSk;
      const initialHostId = hostFlag ? nostrPk : (initialHostParam || null);
      hostIdRef.current = initialHostId;
      isHostRef.current = Boolean(hostFlag);
      isPublicRef.current = Boolean(isPublic);
      relaysRef.current = activeRelays;
      joinedAtSecRef.current = Math.floor(Date.now() / 1000);
      initialEoseDoneRef.current = false;
      recoveredStateSecRef.current = 0;
      bannedRef.current = [];
      lastCreatedAtRef.current = new Map();
      seenEventMetaRef.current = new Map();
      seqCounterRef.current = 0;

      setRoomId(nextRoomId);
      setPeerId(nostrPk);
      setHostId(initialHostId);
      setIsHost(Boolean(hostFlag));

      deletedRecsRef.current = getSavedDeletedRecs(nextRoomId);

      const syncPeerStateToReact = (storeObj, includeHost = true) => {
        const currentBanned = normalizeBannedList(storeObj['banned']);
        bannedRef.current = currentBanned;

        const nextNames = {};
        const nextRoles = {};
        const nextPeersSet = new Set();

        Object.keys(storeObj).forEach((k) => {
          if (k.startsWith('peer_name_') && storeObj[k]) {
            const pk = k.slice('peer_name_'.length);
            if (!currentBanned.includes(pk)) {
              nextNames[pk] = storeObj[k];
              nextPeersSet.add(pk);
            }
          } else if (k.startsWith('peer_role_') && storeObj[k]) {
            const pk = k.slice('peer_role_'.length);
            if (!currentBanned.includes(pk)) {
              nextRoles[pk] = storeObj[k];
              nextPeersSet.add(pk);
            }
          }
        });

        if (includeHost && hostIdRef.current && !currentBanned.includes(hostIdRef.current)) {
          nextRoles[hostIdRef.current] = ROLES.OWNER;
          nextPeersSet.add(hostIdRef.current);
        }

        peerNamesRef.current = nextNames;
        peerRolesRef.current = nextRoles;
        setPeerNames(nextNames);
        setPeerRoles(nextRoles);
        setPeers(Array.from(nextPeersSet));
      };

      const scheduleBeaconPublish = () => {
        if (!isHostRef.current || !isPublicRef.current) return;
        if (beaconPublishTimeoutRef.current) clearTimeout(beaconPublishTimeoutRef.current);
        beaconPublishTimeoutRef.current = setTimeout(() => {
          if (sessionGenRef.current !== mySessionGen || roomRef.current !== nextRoomId) return;
          const activeRoomName = stateProxy.store['roomName'] || roomName || 'Bloom Party';
          const dVal = nextRoomId.startsWith('bloom-') ? nextRoomId : `bloom-${nextRoomId}`;
          const hostPkVal = hostIdRef.current || nostrPk;
          const beaconEvent = {
            kind: 30311,
            created_at: nextMonotonicCreatedAt(lastCreatedAtRef.current, `beacon:${dVal}`),
            tags: [
              ['d', dVal],
              ['title', `Bloom Room: ${activeRoomName}`],
              ['status', 'live'],
              ['t', 'music'],
              ...(hostPkVal ? [['p', hostPkVal, 'host']] : []),
            ],
            content: JSON.stringify({
              roomId: nextRoomId,
              roomName: activeRoomName,
              hostName: (hostPkVal ? peerNamesRef.current[hostPkVal] : null) || displayName,
              currentTrack: stateProxy.store['currentTrack'],
              activePeers: Object.keys(peerNamesRef.current).length || 1,
              hostPk: hostPkVal,
            }),
          };
          publishSigned(beaconEvent);
        }, BEACON_PUBLISH_DEBOUNCE_MS);
      };

      const flushDirtyState = async () => {
        if (sessionGenRef.current !== mySessionGen || !isHostRef.current || roomRef.current !== nextRoomId) return;

        const currentDirty = Array.from(stateProxy.dirtyKeys);
        stateProxy.dirtyKeys.clear();
        if (currentDirty.length === 0) return;

        const specialKeys = new Set(Object.keys(BUNDLE_SUFFIX_KEYS));
        const needsMain = currentDirty.some((k) => !specialKeys.has(k));

        const publishBundle = async (suffix, keysFilter) => {
          const data = {};
          let hasData = false;
          Object.entries(stateProxy.store).forEach(([k, v]) => {
            if (!isInternalMetaKey(k) && keysFilter(k)) {
              data[k] = v;
              hasData = true;
            }
          });
          if (!hasData && suffix === '') {
            // Even if empty, ensure main bundle has room marker if needed
            return;
          }
          if (!hasData) return;

          const dTag = `${nextRoomId}${suffix}`;
          data._seq = ++seqCounterRef.current;
          data._ts = Date.now();

          await publishSigned({
            kind: 30000,
            created_at: nextMonotonicCreatedAt(lastCreatedAtRef.current, dTag),
            tags: [['d', dTag]],
            content: JSON.stringify(data),
          });
        };

        const tasks = [];
        // Publish -time and queue bundles before main bundle so joining peers have live playhead & queue ready
        for (const key of ['currentTime', 'queue', 'originalQueue', 'chat_history', 'currentLyrics']) {
          if (currentDirty.includes(key)) {
            tasks.push(publishBundle(BUNDLE_SUFFIX_KEYS[key], (k) => k === key));
          }
        }
        if (needsMain) tasks.push(publishBundle('', (k) => !specialKeys.has(k)));
        await Promise.allSettled(tasks);
      };

      const scheduleStatePublish = () => {
        if (statePublishTimeoutRef.current) clearTimeout(statePublishTimeoutRef.current);
        statePublishTimeoutRef.current = setTimeout(() => {
          flushDirtyState();
        }, STATE_PUBLISH_DEBOUNCE_MS);
      };

      const stateProxy = {
        events: new MiniEmitter(),
        store: {},
        dirtyKeys: new Set(),
        getSync: (key) => stateProxy.store[key],
        put: async (key, value) => {
          if (sessionGenRef.current !== mySessionGen || roomRef.current !== nextRoomId) return;
          if (!key || isInternalMetaKey(key)) return;

          if (isHostRef.current) {
            if (key === 'banned') {
              const bannedList = normalizeBannedList(value);
              bannedRef.current = bannedList;
              stateProxy.store[key] = bannedList;
              bannedList.forEach((bannedPk) => {
                delete stateProxy.store[`peer_name_${bannedPk}`];
                delete stateProxy.store[`peer_role_${bannedPk}`];
              });
              syncPeerStateToReact(stateProxy.store);
            } else if (key.startsWith('peer_name_')) {
              const pubkey = key.slice('peer_name_'.length);
              if (!value) {
                delete stateProxy.store[key];
              } else if (!bannedRef.current.includes(pubkey)) {
                stateProxy.store[key] = value;
              }
              syncPeerStateToReact(stateProxy.store);
            } else if (key.startsWith('peer_role_')) {
              const pubkey = key.slice('peer_role_'.length);
              if (!value) {
                delete stateProxy.store[key];
              } else if (!bannedRef.current.includes(pubkey)) {
                stateProxy.store[key] = value;
              }
              syncPeerStateToReact(stateProxy.store);
            } else {
              stateProxy.store[key] = value;
            }

            stateProxy.dirtyKeys.add(key);
            stateProxy.events.emit('update', { payload: { key, value: stateProxy.store[key] ?? null } });
            window.dispatchEvent(
              new CustomEvent('orbit:state:update', {
                detail: { key, value: stateProxy.store[key] ?? null },
              })
            );

            scheduleStatePublish();

            if (isPublicRef.current && (key === 'currentTrack' || key === 'roomName' || key.startsWith('peer_name_'))) {
              scheduleBeaconPublish();
            }
          } else {
            // Non-host peer sends state intent to Host
            const intentDTag = `intent-${nextRoomId}-${key}`;
            const intentTags = [['d', intentDTag]];
            if (hostIdRef.current) {
              intentTags.push(['p', hostIdRef.current]);
            }
            await publishSigned({
              kind: 30000,
              created_at: nextMonotonicCreatedAt(lastCreatedAtRef.current, intentDTag),
              tags: intentTags,
              content: JSON.stringify({
                key,
                value,
                _seq: ++seqCounterRef.current,
                ts: Date.now(),
              }),
            });
          }
        },
        get: async (key) => stateProxy.store[key],
        all: async () => Object.entries(stateProxy.store).map(([key, value]) => ({ key, value })),
      };

      setStateDbReady(stateProxy);

      const chatProxy = {
        events: new MiniEmitter(),
        arr: [],
        add: async (msg) => {
          if (!msg || sessionGenRef.current !== mySessionGen) return;
          if (!chatProxy.arr) chatProxy.arr = [];

          const msgWithMeta = {
            ...msg,
            id: msg.id || `${msg.type || 'msg'}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          };

          if (msgWithMeta.type === 'recommendation') {
            const deletedSet = new Set([...deletedRecsRef.current, ...getSavedDeletedRecs(roomRef.current)]);
            if (deletedSet.has(msgWithMeta.id)) return;
          }

          if (msgWithMeta.type === 'recommendation_vote') {
            const rec = chatProxy.arr.find(m => m.id === msgWithMeta.recommendationId);
            if (rec) {
              if (!rec.votes) rec.votes = {};
              if (msgWithMeta.vote === null) {
                delete rec.votes[msgWithMeta.peerId];
              } else {
                rec.votes[msgWithMeta.peerId] = msgWithMeta.vote;
              }
              chatProxy.events.emit('update', { payload: { value: { ...rec } } });
            }
          } else if (msgWithMeta.type === 'recommendation_status') {
            const rec = chatProxy.arr.find(m => m.id === msgWithMeta.recommendationId);
            if (rec) {
              rec.status = msgWithMeta.status;
              chatProxy.events.emit('update', { payload: { value: { ...rec } } });
            }
          } else if (msgWithMeta.type === 'recommendation_delete') {
            deletedRecsRef.current.add(msgWithMeta.recommendationId);
            saveDeletedRec(msgWithMeta.recommendationId, roomRef.current);
            chatProxy.arr = (chatProxy.arr || []).filter(
              m => m.id !== msgWithMeta.recommendationId && m.recommendationId !== msgWithMeta.recommendationId
            );
            chatProxy.events.emit('update', { payload: { value: msgWithMeta } });
          } else {
            const isDuplicate = chatProxy.arr.some(m => isMessageDuplicate(m, msgWithMeta));
            if (!isDuplicate) {
              chatProxy.arr.push(msgWithMeta);
              if (chatProxy.arr.length > 200) chatProxy.arr.shift();
              chatProxy.events.emit('update', { payload: { value: msgWithMeta } });
            }
          }

          if (isHostRef.current) {
            const currentHistory = stateProxy.store['chat_history'] || [];
            if (msgWithMeta.type === 'recommendation_delete') {
              const updatedHistory = currentHistory.filter(
                m => m.id !== msgWithMeta.recommendationId && m.recommendationId !== msgWithMeta.recommendationId
              );
              stateProxy.put('chat_history', updatedHistory);
            } else if (msgWithMeta.type === 'recommendation_vote' || msgWithMeta.type === 'recommendation_status') {
              const histIdx = currentHistory.findIndex(m => m.id === msgWithMeta.recommendationId);
              if (histIdx !== -1) {
                const target = { ...currentHistory[histIdx] };
                if (msgWithMeta.type === 'recommendation_vote') {
                  if (!target.votes) target.votes = {};
                  if (msgWithMeta.vote === null) delete target.votes[msgWithMeta.peerId];
                  else target.votes[msgWithMeta.peerId] = msgWithMeta.vote;
                } else {
                  target.status = msgWithMeta.status;
                }
                const nextHistory = [...currentHistory];
                nextHistory[histIdx] = target;
                stateProxy.put('chat_history', nextHistory);
              }
            } else if (!currentHistory.some(m => isMessageDuplicate(m, msgWithMeta))) {
              const updatedHistory = [...currentHistory, msgWithMeta].slice(-100);
              stateProxy.put('chat_history', updatedHistory);
            }
          }

          await publishSigned({
            kind: 9,
            created_at: Math.floor(Date.now() / 1000),
            tags: [['h', nextRoomId]],
            content: JSON.stringify(msgWithMeta),
          });
        },
        all: async () => {
          const deletedSet = new Set([...deletedRecsRef.current, ...getSavedDeletedRecs(roomRef.current)]);
          return (chatProxy.arr || [])
            .filter(m => {
              if (!m) return false;
              if (m.type === 'recommendation_vote' || m.type === 'recommendation_status' || m.type === 'recommendation_delete') return false;
              if (m.type === 'recommendation' && (!m.id || deletedSet.has(m.id))) return false;
              return true;
            })
            .map(value => ({ payload: { value } }));
        },
      };

      setChatDbReady(chatProxy);

      // Set up Nostr subscriptions
      const hostPubKey = hostFlag ? nostrPk : hostIdRef.current;
      const stateFilter = {
        kinds: [30000],
        '#d': [
          nextRoomId,
          `${nextRoomId}-queue`,
          `${nextRoomId}-originalQueue`,
          `${nextRoomId}-chat`,
          `${nextRoomId}-time`,
          `${nextRoomId}-lyrics`,
        ],
      };
      if (hostPubKey) {
        stateFilter.authors = [hostPubKey];
      }

      const filters = [
        stateFilter,
        { kinds: [9], '#h': [nextRoomId], limit: 100 },
      ];

      if (hostFlag) {
        filters.push({ kinds: [30000], '#p': [nostrPk] });
        filters.push({ kinds: [30000], '#d': [`join-${nextRoomId}`, `leave-${nextRoomId}`] });
      }

      const completeHostRecovery = () => {
        if (sessionGenRef.current !== mySessionGen || roomRef.current !== nextRoomId) return;
        if (!isHostRef.current || statusRef.current === 'connected') return;
        stateProxy.put(`peer_name_${nostrPk}`, displayName);
        stateProxy.put(`peer_role_${nostrPk}`, ROLES.OWNER);
        if (roomName) {
          stateProxy.put('roomName', roomName);
        }
        setStatusWrapped('connected');
      };

      subRef.current = pool.subscribeMany(activeRelays, filters, {
        oneose() {
          if (sessionGenRef.current !== mySessionGen) return;
          initialEoseDoneRef.current = true;
          if (isHostRef.current && statusRef.current === 'initializing') {
            if (hostReadyTimeoutRef.current) clearTimeout(hostReadyTimeoutRef.current);
            hostReadyTimeoutRef.current = setTimeout(completeHostRecovery, HOST_EOSE_SETTLE_MS);
          }
        },
        onevent(event) {
          if (sessionGenRef.current !== mySessionGen || roomRef.current !== nextRoomId) return;

          if (event.kind === 30000) {
            const dTag = event.tags.find(t => t[0] === 'd')?.[1];
            const isStateBundle =
              dTag === nextRoomId ||
              dTag === `${nextRoomId}-queue` ||
              dTag === `${nextRoomId}-originalQueue` ||
              dTag === `${nextRoomId}-chat` ||
              dTag === `${nextRoomId}-time` ||
              dTag === `${nextRoomId}-lyrics`;

            if (isStateBundle) {
              // Host skips its own echoed events AFTER initial recovery completes
              if (isHostRef.current && event.pubkey === nostrPk && statusRef.current === 'connected') {
                return;
              }
              // Non-host rejects state bundles not authored by the room's host
              if (!isHostRef.current) {
                if (hostIdRef.current && event.pubkey !== hostIdRef.current) {
                  return;
                }
                if (!hostIdRef.current && dTag === nextRoomId && event.pubkey) {
                  hostIdRef.current = event.pubkey;
                  setHostId(event.pubkey);
                }
              }

              try {
                const data = JSON.parse(event.content);
                if (!data || typeof data !== 'object') return;

                // Reject older state snapshots delivered out-of-order by slower relays
                if (!acceptIfFresherEvent(seenEventMetaRef.current, `state:${dTag}`, event, data)) {
                  return;
                }

                if (isHostRef.current && typeof event.created_at === 'number') {
                  recoveredStateSecRef.current = Math.max(recoveredStateSecRef.current, event.created_at);
                  const prevPub = lastCreatedAtRef.current.get(dTag) || 0;
                  if (event.created_at > prevPub) {
                    lastCreatedAtRef.current.set(dTag, event.created_at);
                  }
                }

                const rawBanned = 'banned' in data ? data['banned'] : stateProxy.store['banned'];
                const bannedList = normalizeBannedList(rawBanned);
                bannedRef.current = bannedList;

                const isMainBundle = dTag === nextRoomId;
                const removedPeerKeys = [];
                if (isMainBundle) {
                  Object.keys(stateProxy.store).forEach(key => {
                    if ((key.startsWith('peer_name_') || key.startsWith('peer_role_')) && !(key in data)) {
                      delete stateProxy.store[key];
                      removedPeerKeys.push(key);
                    }
                  });
                }

                // Phase 1: Update store atomically before emitting updates so synchronous reads are consistent
                const changes = [];
                Object.keys(data).forEach(key => {
                  if (isInternalMetaKey(key)) return;

                  if (JSON.stringify(stateProxy.store[key]) !== JSON.stringify(data[key])) {
                    changes.push({ key, value: data[key] });
                    stateProxy.store[key] = data[key];
                  }

                  if (key === 'chat_history' && Array.isArray(data[key])) {
                    const deletedSet = new Set([...deletedRecsRef.current, ...getSavedDeletedRecs(roomRef.current)]);
                    data[key].forEach(msg => {
                      if (!msg) return;
                      if (msg.type === 'recommendation_vote' || msg.type === 'recommendation_status' || msg.type === 'recommendation_delete') return;
                      if (msg.type === 'recommendation' && (!msg.id || deletedSet.has(msg.id))) return;
                      if (!chatProxy.arr.some(m => isMessageDuplicate(m, msg))) {
                        chatProxy.arr.push(msg);
                        if (chatProxy.arr.length > 200) chatProxy.arr.shift();
                        chatProxy.events.emit('update', { payload: { value: msg, isHistorical: true } });
                      }
                    });
                  }
                });

                // Strip banned peers from store & update peer React state + refs cleanly
                bannedList.forEach((bpk) => {
                  delete stateProxy.store[`peer_name_${bpk}`];
                  delete stateProxy.store[`peer_role_${bpk}`];
                });
                syncPeerStateToReact(stateProxy.store);

                // Phase 2: Emit state updates in deterministic order (queue & playback flags before track load)
                const emitOrder = {
                  banned: 0,
                  room_ended: 0,
                  roomName: 1,
                  isShuffled: 2,
                  isRepeat: 2,
                  originalQueue: 3,
                  queue: 4,
                  isPlaying: 5,
                  currentTime: 6,
                  currentTrack: 7,
                  currentLyrics: 8,
                };
                changes.sort((a, b) => (emitOrder[a.key] ?? 10) - (emitOrder[b.key] ?? 10));

                removedPeerKeys.forEach((key) => {
                  stateProxy.events.emit('update', { payload: { key, value: null } });
                  window.dispatchEvent(new CustomEvent('orbit:state:update', { detail: { key, value: null } }));
                });

                for (const { key, value } of changes) {
                  stateProxy.events.emit('update', { payload: { key, value } });
                  window.dispatchEvent(new CustomEvent('orbit:state:update', { detail: { key, value } }));

                  const isBanned = key === 'banned' && normalizeBannedList(value).includes(nostrPk);
                  if (isBanned || (key === 'room_ended' && value === true)) {
                    window.dispatchEvent(new CustomEvent('bloom:stop-playback'));
                    window.location.href = window.location.pathname;
                    return;
                  }
                }

                if (!isHostRef.current && statusRef.current !== 'connected') {
                  setStatusWrapped('connected');
                }
              } catch (e) {
                console.error('[OrbitContext] Failed to parse state event from relay:', e);
              }
            } else if (dTag?.startsWith(`intent-${nextRoomId}-`) && isHostRef.current) {
              try {
                if (event.pubkey === nostrPk) return;
                // Ignore stale intents authored before the host's recovered state snapshot
                if (recoveredStateSecRef.current > 0 && event.created_at < recoveredStateSecRef.current) {
                  return;
                }

                const intent = JSON.parse(event.content);
                if (!intent || typeof intent.key !== 'string') return;

                if (!acceptIfFresherEvent(seenEventMetaRef.current, `intent:${event.pubkey}:${intent.key}`, event, intent)) {
                  return;
                }

                const senderRole =
                  peerRolesRef.current[event.pubkey] ||
                  stateProxy.store[`peer_role_${event.pubkey}`] ||
                  ROLES.PEER;

                const validation = validateHostIntent({
                  key: intent.key,
                  value: intent.value,
                  senderPubkey: event.pubkey,
                  senderRole,
                  bannedList: bannedRef.current,
                  peerRoles: peerRolesRef.current,
                  hostPubkey: nostrPk,
                });

                if (validation.allowed) {
                  stateProxy.put(intent.key, intent.value);
                } else {
                  console.warn(`[OrbitContext] Denied intent from ${event.pubkey} (${senderRole}) for ${intent.key}: ${validation.reason}`);
                }
              } catch (e) {
                console.error('[OrbitContext] Failed to parse intent from peer:', e);
              }
            } else if (dTag === `join-${nextRoomId}` && isHostRef.current) {
              try {
                if (event.pubkey === nostrPk) return;
                if (bannedRef.current.includes(event.pubkey)) return;

                let peerName = null;
                let parsedJoin = {};
                try {
                  parsedJoin = JSON.parse(event.content);
                  if (typeof parsedJoin === 'string') peerName = parsedJoin;
                  else if (parsedJoin && parsedJoin.displayName) peerName = parsedJoin.displayName;
                } catch (e) {
                  peerName = event.content;
                }

                if (!acceptIfFresherEvent(seenEventMetaRef.current, `join:${event.pubkey}`, event, typeof parsedJoin === 'object' ? parsedJoin : null)) {
                  return;
                }

                // Ignore stale join events that predate a newer leave event for the same peer
                const leaveMeta = seenEventMetaRef.current.get(`leave:${event.pubkey}`);
                if (leaveMeta && event.created_at < leaveMeta.createdAt) {
                  return;
                }

                const existingRole = stateProxy.store[`peer_role_${event.pubkey}`] || peerRolesRef.current[event.pubkey];
                const isNewPeer = !existingRole;
                if (!existingRole) {
                  stateProxy.put(`peer_role_${event.pubkey}`, ROLES.PEER);
                }
                if (peerName) {
                  stateProxy.put(`peer_name_${event.pubkey}`, peerName);
                }

                // Request fresh live playhead from PlaybackContext before syncing
                window.dispatchEvent(new CustomEvent('bloom:request-time-sync'));

                stateProxy.dirtyKeys.add('queue');
                stateProxy.dirtyKeys.add('originalQueue');
                stateProxy.dirtyKeys.add('chat_history');
                stateProxy.dirtyKeys.add('currentTime');
                stateProxy.dirtyKeys.add('currentTrack');
                stateProxy.dirtyKeys.add('isPlaying');
                stateProxy.dirtyKeys.add('isRepeat');
                stateProxy.dirtyKeys.add('isShuffled');
                if (stateProxy.store['currentLyrics']) {
                  stateProxy.dirtyKeys.add('currentLyrics');
                }
                scheduleStatePublish();

                if (isNewPeer && peerName) {
                  const joinMsg = {
                    id: `sys-join-${event.pubkey}-${event.created_at}`,
                    text: `${peerName} joined the party`,
                    type: 'system',
                    sender: 'System',
                    timestamp: Date.now(),
                    peerId: event.pubkey,
                  };
                  chatProxy.add(joinMsg);
                }
              } catch (e) {
                console.error('[OrbitContext] Failed to parse join intent:', e);
              }
            } else if (dTag === `leave-${nextRoomId}` && isHostRef.current) {
              try {
                const leavingPk = event.pubkey;
                if (!leavingPk || leavingPk === nostrPk) return;

                let parsedLeave = {};
                let leavingName = peerNamesRef.current[leavingPk];
                try {
                  parsedLeave = JSON.parse(event.content);
                  if (parsedLeave && parsedLeave.displayName) leavingName = parsedLeave.displayName;
                } catch (e) {}

                if (!acceptIfFresherEvent(seenEventMetaRef.current, `leave:${leavingPk}`, event, typeof parsedLeave === 'object' ? parsedLeave : null)) {
                  return;
                }

                // Ignore stale leave events older than the peer's latest join
                const joinMeta = seenEventMetaRef.current.get(`join:${leavingPk}`);
                if (joinMeta && event.created_at < joinMeta.createdAt) {
                  return;
                }

                const wasPresent = Boolean(peerNamesRef.current[leavingPk] || peerRolesRef.current[leavingPk]);
                if (!wasPresent) return;

                if (!leavingName) leavingName = 'A user';

                stateProxy.put(`peer_name_${leavingPk}`, null);
                stateProxy.put(`peer_role_${leavingPk}`, null);

                const leaveMsg = {
                  id: `sys-leave-${leavingPk}-${event.created_at}`,
                  text: `${leavingName} left the party`,
                  type: 'system',
                  sender: 'System',
                  timestamp: Date.now(),
                  peerId: leavingPk,
                };
                chatProxy.add(leaveMsg);
              } catch (e) {
                console.error('[OrbitContext] Failed to parse leave intent:', e);
              }
            }
          } else if (event.kind === 9) {
            try {
              const rawMsg = JSON.parse(event.content);
              const senderRole =
                peerRolesRef.current[event.pubkey] ||
                stateProxy.store[`peer_role_${event.pubkey}`] ||
                ROLES.PEER;
              const existingRec = rawMsg?.recommendationId
                ? chatProxy.arr.find(m => m.id === rawMsg.recommendationId)
                : null;

              const chatCheck = validateChatEvent({
                msg: rawMsg,
                senderPubkey: event.pubkey,
                senderRole,
                bannedList: bannedRef.current,
                existingRec,
                hostPubkey: hostIdRef.current,
              });
              if (!chatCheck.allowed) return;

              const msg = chatCheck.sanitizedMsg;
              const isHistorical = !initialEoseDoneRef.current && event.created_at < joinedAtSecRef.current - 3;

              if (msg.type === 'recommendation_vote') {
                const rec = chatProxy.arr.find(m => m.id === msg.recommendationId);
                if (rec) {
                  if (!rec.votes) rec.votes = {};
                  if (msg.vote === null) delete rec.votes[msg.peerId];
                  else rec.votes[msg.peerId] = msg.vote;
                  chatProxy.events.emit('update', { payload: { value: { ...rec }, isHistorical } });
                }
                if (isHostRef.current) {
                  const currentHistory = stateProxy.store['chat_history'] || [];
                  const histIdx = currentHistory.findIndex(m => m.id === msg.recommendationId);
                  if (histIdx !== -1) {
                    const target = { ...currentHistory[histIdx] };
                    if (!target.votes) target.votes = {};
                    if (msg.vote === null) delete target.votes[msg.peerId];
                    else target.votes[msg.peerId] = msg.vote;
                    const nextHistory = [...currentHistory];
                    nextHistory[histIdx] = target;
                    stateProxy.put('chat_history', nextHistory);
                  }
                }
                return;
              }

              if (msg.type === 'recommendation_status') {
                const rec = chatProxy.arr.find(m => m.id === msg.recommendationId);
                if (rec) {
                  rec.status = msg.status;
                  chatProxy.events.emit('update', { payload: { value: { ...rec }, isHistorical } });
                }
                if (isHostRef.current) {
                  const currentHistory = stateProxy.store['chat_history'] || [];
                  const histIdx = currentHistory.findIndex(m => m.id === msg.recommendationId);
                  if (histIdx !== -1) {
                    const nextHistory = [...currentHistory];
                    nextHistory[histIdx] = { ...currentHistory[histIdx], status: msg.status };
                    stateProxy.put('chat_history', nextHistory);
                  }
                }
                return;
              }

              if (msg.type === 'recommendation') {
                const deletedSet = new Set([...deletedRecsRef.current, ...getSavedDeletedRecs(roomRef.current)]);
                if (!msg.id || deletedSet.has(msg.id)) return;
              }

              if (msg.type === 'recommendation_delete') {
                deletedRecsRef.current.add(msg.recommendationId);
                saveDeletedRec(msg.recommendationId, roomRef.current);
                chatProxy.arr = (chatProxy.arr || []).filter(
                  m => m.id !== msg.recommendationId && m.recommendationId !== msg.recommendationId
                );
                if (isHostRef.current) {
                  const currentHistory = stateProxy.store['chat_history'] || [];
                  const updatedHistory = currentHistory.filter(
                    m => m.id !== msg.recommendationId && m.recommendationId !== msg.recommendationId
                  );
                  stateProxy.put('chat_history', updatedHistory);
                }
                chatProxy.events.emit('update', { payload: { value: msg, isHistorical } });
                return;
              }

              const isDuplicate = chatProxy.arr.some(m => isMessageDuplicate(m, msg));
              if (!isDuplicate) {
                chatProxy.arr.push(msg);
                if (chatProxy.arr.length > 200) chatProxy.arr.shift();
                chatProxy.events.emit('update', { payload: { value: msg, isHistorical } });
              }
              if (isHostRef.current) {
                const currentHistory = stateProxy.store['chat_history'] || [];
                if (!currentHistory.some(m => isMessageDuplicate(m, msg))) {
                  const updatedHistory = [...currentHistory, msg].slice(-100);
                  stateProxy.put('chat_history', updatedHistory);
                }
              }

              if (!isHistorical && !isDuplicate) {
                window.dispatchEvent(new CustomEvent('bloom:chat-message', { detail: msg }));
              }
            } catch (e) {
              console.error('[OrbitContext] Failed to parse chat event:', e);
            }
          }
        },
      });

      if (hostFlag) {
        peerNamesRef.current = { [nostrPk]: displayName };
        peerRolesRef.current = { [nostrPk]: ROLES.OWNER };
        setPeerNames({ [nostrPk]: displayName });
        setPeerRoles({ [nostrPk]: ROLES.OWNER });
        setPeers([nostrPk]);

        hostReadyTimeoutRef.current = setTimeout(completeHostRecovery, HOST_RECOVERY_MAX_WAIT_MS);

        beaconIntervalRef.current = setInterval(() => {
          if (sessionGenRef.current !== mySessionGen || roomRef.current !== nextRoomId) {
            clearInterval(beaconIntervalRef.current);
            beaconIntervalRef.current = null;
            return;
          }
          if (isPublicRef.current) {
            const activePeerIds = Object.keys(peerNamesRef.current);
            const activeRoomName = stateProxy.store['roomName'] || roomName || 'Bloom Party';
            const dVal = nextRoomId.startsWith('bloom-') ? nextRoomId : `bloom-${nextRoomId}`;
            const beaconEvent = {
              kind: 30311,
              created_at: nextMonotonicCreatedAt(lastCreatedAtRef.current, `beacon:${dVal}`),
              tags: [
                ['d', dVal],
                ['title', `Bloom Room: ${activeRoomName}`],
                ['status', 'live'],
                ['t', 'music'],
                ['p', nostrPk, 'host'],
              ],
              content: JSON.stringify({
                roomId: nextRoomId,
                roomName: activeRoomName,
                hostName: peerNamesRef.current[nostrPk] || displayName,
                currentTrack: stateProxy.store['currentTrack'],
                activePeers: activePeerIds.length || 1,
                hostPk: nostrPk,
              }),
            };
            publishSigned(beaconEvent);
          }
        }, 30000);
      } else {
        const sendJoin = () => {
          if (sessionGenRef.current !== mySessionGen || roomRef.current !== nextRoomId) return;
          const joinDTag = `join-${nextRoomId}`;
          const joinTags = [['d', joinDTag]];
          if (hostIdRef.current) {
            joinTags.push(['p', hostIdRef.current]);
          }
          publishSigned({
            kind: 30000,
            created_at: nextMonotonicCreatedAt(lastCreatedAtRef.current, joinDTag),
            tags: joinTags,
            content: JSON.stringify({ displayName, ts: Date.now() }),
          });
        };

        sendJoin();

        joinIntervalRef.current = setInterval(() => {
          if (sessionGenRef.current !== mySessionGen || roomRef.current !== nextRoomId) {
            clearInterval(joinIntervalRef.current);
            joinIntervalRef.current = null;
            return;
          }
          if (statusRef.current === 'initializing') {
            sendJoin();
          } else {
            clearInterval(joinIntervalRef.current);
            joinIntervalRef.current = null;
          }
        }, JOIN_RETRY_INTERVAL_MS);

        joinTimeoutRef.current = setTimeout(() => {
          if (joinIntervalRef.current) {
            clearInterval(joinIntervalRef.current);
            joinIntervalRef.current = null;
          }
          if (sessionGenRef.current === mySessionGen && roomRef.current === nextRoomId && statusRef.current === 'initializing') {
            setStatusWrapped('failed');
          }
        }, JOIN_TIMEOUT_MS);

        // Best-effort leave intent if non-host listener closes tab without clicking Leave
        const handleUnload = () => {
          if (roomRef.current === nextRoomId && !isHostRef.current && skRef.current && skRef.current !== 'extension') {
            try {
              const myName = peerNamesRef.current[nostrPk] || localStorage.getItem('bloom_name') || 'A user';
              const leaveTags = [['d', `leave-${nextRoomId}`]];
              if (hostIdRef.current) leaveTags.push(['p', hostIdRef.current]);
              const ev = signEvent({
                kind: 30000,
                created_at: nextMonotonicCreatedAt(lastCreatedAtRef.current, `leave-${nextRoomId}`),
                tags: leaveTags,
                content: JSON.stringify({ displayName: myName, ts: Date.now() }),
              }, skRef.current);
              pool.publish(relaysRef.current, ev);
            } catch (e) {}
          }
        };
        window.addEventListener('pagehide', handleUnload);
        window.addEventListener('beforeunload', handleUnload);
        unloadCleanupRef.current = () => {
          window.removeEventListener('pagehide', handleUnload);
          window.removeEventListener('beforeunload', handleUnload);
        };
      }
    } catch (err) {
      console.error('Nostr Init Error:', err);
      setStatusWrapped('failed');
    }
  }, [publishSigned, setStatusWrapped, stopP2P]);

  // Clean up on provider unmount
  useEffect(() => {
    return () => {
      clearAllTimers();
      if (unloadCleanupRef.current) {
        try { unloadCleanupRef.current(); } catch (e) {}
      }
      if (subRef.current) {
        try { subRef.current.close(); } catch (e) {}
      }
    };
  }, [clearAllTimers]);

  const getConnectedRelays = useCallback(() => relaysRef.current, []);

  const isHostActive = Boolean(isHost || isHostRef.current || (peerId && peerRoles[peerId] === ROLES.OWNER));

  const contextValue = React.useMemo(() => ({
    helia: null,
    orbitdb: null,
    stateDb: stateDbReady,
    chatDb: chatDbReady,
    status,
    peerId,
    hostId: hostIdRef.current || hostId,
    peers,
    peerNames,
    peerRoles,
    isHost: isHostActive,
    roomId,
    initP2P,
    stopP2P,
    getConnectedRelays,
    deleteRoom,
  }), [stateDbReady, chatDbReady, status, peerId, hostId, peers, peerNames, peerRoles, isHostActive, roomId, initP2P, stopP2P, getConnectedRelays, deleteRoom]);

  return (
    <OrbitContext.Provider value={contextValue}>
      {children}
    </OrbitContext.Provider>
  );
};

export const useOrbit = () => useContext(OrbitContext);
