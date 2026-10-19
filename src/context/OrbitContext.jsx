/* eslint-disable no-empty, no-unused-vars */  
import React, { createContext, useContext, useState, useCallback, useRef, useEffect } from 'react';
import { pool, signEvent, hexToBytes, DEFAULT_RELAYS } from '../services/nostr';
import { getSavedDeletedRecs, saveDeletedRec } from '../utils/chatStorage';

const OrbitContext = createContext(null);

class MiniEmitter {
  constructor() { this.listeners = {}; }
  on(event, cb) { 
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(cb);
  }
  off(event, cb) {
    if (!this.listeners[event]) return;
    this.listeners[event] = this.listeners[event].filter(l => l !== cb);
  }
  emit(event, data) {
    if (!this.listeners[event]) return;
    this.listeners[event].forEach(cb => cb(data));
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

export const OrbitProvider = ({ children }) => {
  const [status, setStatus] = useState('disconnected');
  const [peerId, setPeerId] = useState(null); // This is the nostr pubkey
  const [peers, setPeers] = useState([]);
  const [peerNames, setPeerNames] = useState({});
  const [peerRoles, setPeerRoles] = useState({});
  const [isHost, setIsHost] = useState(false);
  const [roomId, setRoomId] = useState(null);
  const [hostId, setHostId] = useState(null);
  
  const deletedRecsRef = useRef(new Set());
  const peerRolesRef = useRef({});
  const peerNamesRef = useRef({});
  const statusRef = useRef('disconnected');
  const roomRef = useRef(null);
  
  const skRef = useRef(null);
  const relaysRef = useRef([]);
  const hostIdRef = useRef(null);
  const isHostRef = useRef(false);
  const isPublicRef = useRef(false);
  const subRef = useRef(null);
  const beaconIntervalRef = useRef(null);
  const joinIntervalRef = useRef(null);
  const statePublishTimeoutRef = useRef(null);
  const beaconPublishTimeoutRef = useRef(null);

  useEffect(() => { peerRolesRef.current = peerRoles; }, [peerRoles]);
  useEffect(() => { peerNamesRef.current = peerNames; }, [peerNames]);

  const [stateDbReady, setStateDbReady] = useState(null);
  const [chatDbReady, setChatDbReady] = useState(null);

  const setStatusWrapped = (newStatus) => {
    statusRef.current = newStatus;
    setStatus(newStatus);
  };

  const publishSigned = async (eventTemplate) => {
    try {
      console.log(`[Nostr] Attempting to sign and publish event kind: ${eventTemplate.kind}`, eventTemplate);
      let signedEvent;
      if (skRef.current === 'extension') {
        signedEvent = await window.nostr.signEvent(eventTemplate);
      } else {
        if (!skRef.current) {
          console.error('[Nostr] FATAL: skRef.current is null or undefined! Cannot sign event.');
        }
        signedEvent = signEvent(eventTemplate, skRef.current);
      }
      console.log(`[Nostr] Successfully signed event, publishing to pool...`, signedEvent);
      try {
        const results = pool.publish(relaysRef.current, signedEvent);
        if (Array.isArray(results)) {
          Promise.allSettled(results).then(() => {});
        } else if (results && typeof results.catch === 'function') {
          results.catch(() => {});
        }
      } catch (err) {
        console.warn('[Nostr] pool.publish error:', err);
      }
    } catch (e) {
      console.error("[Nostr] Failed to publish event", e);
    }
  };

  const deleteRoom = useCallback(async () => {
    if (isHostRef.current && roomRef.current && skRef.current) {
      console.log(`[Nostr] Deleting room ${roomRef.current} from network...`);
      const beaconEvent = {
        kind: 30311,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['d', `bloom-${roomRef.current}`],
          ['status', 'ended'],
          ['p', peerId, 'host']
        ],
        content: JSON.stringify({ roomId: roomRef.current, activePeerIds: [], hostPk: peerId })
      };
      try {
        await publishSigned(beaconEvent);
        
        // Broadcast room_ended to connected peers so they are kicked
        const endStateEvent = {
          kind: 30000,
          created_at: Math.floor(Date.now() / 1000),
          tags: [['d', roomRef.current]],
          content: JSON.stringify({ room_ended: true })
        };
        await publishSigned(endStateEvent);
        
        console.log(`[Nostr] Room marked as ended on relays.`);
      } catch (err) {
        console.error('[Nostr] Error deleting room:', err);
      }
    }
  }, [peerId]);

  const stopP2P = useCallback(async () => {
    if (roomRef.current && !isHostRef.current && skRef.current) {
      const myName = peerNamesRef.current[peerId] || localStorage.getItem('bloom_name') || 'A user';
      console.log(`[Nostr] Sending leave intent for room ${roomRef.current}`);
      try {
        const leaveTags = [['d', `leave-${roomRef.current}`]];
        if (hostIdRef.current) {
          leaveTags.push(['p', hostIdRef.current]);
        }
        await publishSigned({
          kind: 30000,
          created_at: Math.floor(Date.now() / 1000),
          tags: leaveTags,
          content: JSON.stringify({ displayName: myName })
        });
      } catch (e) {}
    }
    if (subRef.current) {
      try { subRef.current.close(); } catch (e) {}
      subRef.current = null;
    }
    if (beaconIntervalRef.current) clearInterval(beaconIntervalRef.current);
    if (joinIntervalRef.current) clearInterval(joinIntervalRef.current);
    if (statePublishTimeoutRef.current) clearTimeout(statePublishTimeoutRef.current);
    if (beaconPublishTimeoutRef.current) clearTimeout(beaconPublishTimeoutRef.current);

    window.dispatchEvent(new CustomEvent('bloom:stop-playback'));

    roomRef.current = null;
    setStateDbReady(null);
    setChatDbReady(null);
    setPeers([]);
    setPeerNames({});
    setPeerRoles({});
    peerRolesRef.current = {};
    peerNamesRef.current = {};
    deletedRecsRef.current = new Set();
    isHostRef.current = false;
    setIsHost(false);
    hostIdRef.current = null;
    setHostId(null);
    setRoomId(null);
    setStatusWrapped('disconnected');
  }, [peerId]);

  const initP2P = useCallback(async (roomId, displayName, isHost = false, hostId = null, nostrPk = null, nostrSk = null, isPublic = false, relays = [], roomName = null) => {
    if (roomRef.current === roomId && (statusRef.current === 'connected' || statusRef.current === 'initializing')) return;
    
    // If switching to a different room, clean up previous room session first
    if (roomRef.current && roomRef.current !== roomId) {
      await stopP2P();
    }
    
    try {
      setStatusWrapped('initializing');
      console.log(`[Nostr] initP2P called with: roomId=${roomId}, isHost=${isHost}, hostId=${hostId}, nostrPk=${nostrPk}, hasNostrSk=${!!nostrSk}, isPublic=${isPublic}, roomName=${roomName}`);
      console.log('Connecting to Nostr Relays...');

      roomRef.current = roomId;
      setRoomId(roomId);
      setPeerId(nostrPk);
      skRef.current = nostrSk;
      const initialHostId = isHost ? nostrPk : (hostId || null);
      hostIdRef.current = initialHostId;
      setHostId(initialHostId);
      isHostRef.current = isHost;
      setIsHost(isHost);
      isPublicRef.current = isPublic;
      relaysRef.current = relays;

      deletedRecsRef.current = getSavedDeletedRecs(roomId);

      const stateProxy = {
        events: new MiniEmitter(),
        store: {},
        dirtyKeys: new Set(),
        put: async (key, value) => {
          if (isHostRef.current) {
            // Host updates local state
            stateProxy.store[key] = value;
            stateProxy.dirtyKeys.add(key);
            stateProxy.events.emit('update', { payload: { key, value } });
            window.dispatchEvent(new CustomEvent('orbit:state:update', { detail: { key, value }, payload: { key, value } }));
            
            // Check for names/roles/banned directly
            if (key === 'banned') {
              const bannedList = Array.isArray(value) ? value : (value ? [value] : []);
              bannedList.forEach(bannedPk => {
                delete stateProxy.store[`peer_name_${bannedPk}`];
                delete stateProxy.store[`peer_role_${bannedPk}`];
              });
              setPeers(prev => prev.filter(p => !bannedList.includes(p)));
              setPeerNames(prev => {
                const next = { ...prev };
                bannedList.forEach(bannedPk => delete next[bannedPk]);
                return next;
              });
              setPeerRoles(prev => {
                const next = { ...prev };
                bannedList.forEach(bannedPk => delete next[bannedPk]);
                return next;
              });
            } else if (key.startsWith('peer_name_')) {
              const pubkey = key.replace('peer_name_', '');
              if (!value) {
                delete stateProxy.store[key];
                delete peerNamesRef.current[pubkey];
                setPeers(prev => prev.filter(p => p !== pubkey));
                setPeerNames(prev => {
                  const next = { ...prev };
                  delete next[pubkey];
                  return next;
                });
              } else {
                peerNamesRef.current[pubkey] = value;
                setPeerNames(prev => ({...prev, [pubkey]: value}));
                setPeers(prev => [...new Set([...prev, pubkey])]);
              }
            } else if (key.startsWith('peer_role_')) {
              const pubkey = key.replace('peer_role_', '');
              if (!value) {
                delete stateProxy.store[key];
                delete peerRolesRef.current[pubkey];
                setPeerRoles(prev => {
                  const next = { ...prev };
                  delete next[pubkey];
                  return next;
                });
              } else {
                peerRolesRef.current[pubkey] = value;
                setPeerRoles(prev => ({...prev, [pubkey]: value}));
              }
            }
            
            // Debounce state publish
            if (statePublishTimeoutRef.current) clearTimeout(statePublishTimeoutRef.current);
            statePublishTimeoutRef.current = setTimeout(async () => {
              const currentDirty = Array.from(stateProxy.dirtyKeys);
              stateProxy.dirtyKeys.clear();
              
              const needsMain = currentDirty.some(k => k !== 'queue' && k !== 'originalQueue' && k !== 'chat_history' && k !== 'currentTime' && k !== 'currentLyrics');
              const needsQueue = currentDirty.includes('queue');
              const needsOriginalQueue = currentDirty.includes('originalQueue');
              const needsChat = currentDirty.includes('chat_history');
              const needsTime = currentDirty.includes('currentTime');
              const needsLyrics = currentDirty.includes('currentLyrics');
              
              const publishBundle = async (suffix, keysFilter) => {
                 const data = {};
                 let hasData = false;
                 Object.entries(stateProxy.store).forEach(([k, v]) => {
                    if (keysFilter(k)) {
                       data[k] = v;
                       hasData = true;
                    }
                 });
                 if (!hasData) return;
                 await publishSigned({
                   kind: 30000,
                   created_at: Math.floor(Date.now() / 1000),
                   tags: [['d', `${roomId}${suffix}`]],
                   content: JSON.stringify(data)
                 });
              };

              if (needsMain) await publishBundle('', k => k !== 'queue' && k !== 'originalQueue' && k !== 'chat_history' && k !== 'currentTime' && k !== 'currentLyrics');
              if (needsQueue) await publishBundle('-queue', k => k === 'queue');
              if (needsOriginalQueue) await publishBundle('-originalQueue', k => k === 'originalQueue');
              if (needsChat) await publishBundle('-chat', k => k === 'chat_history');
              if (needsTime) await publishBundle('-time', k => k === 'currentTime');
              if (needsLyrics) await publishBundle('-lyrics', k => k === 'currentLyrics');
            }, 500);

            // Debounce beacon publish if public
            if (isPublicRef.current && (key === 'currentTrack' || key === 'roomName' || key.startsWith('peer_name_'))) {
               if (beaconPublishTimeoutRef.current) clearTimeout(beaconPublishTimeoutRef.current);
               beaconPublishTimeoutRef.current = setTimeout(() => {
                  const activeRoomName = stateProxy.store['roomName'] || roomName || 'Bloom Party';
                  const dVal = roomId.startsWith('bloom-') ? roomId : `bloom-${roomId}`;
                  const hostPkVal = hostIdRef.current || nostrPk;
                  const beaconEvent = {
                    kind: 30311,
                    created_at: Math.floor(Date.now() / 1000),
                    tags: [
                      ['d', dVal],
                      ['title', `Bloom Room: ${activeRoomName}`],
                      ['status', 'live'],
                      ['t', 'music'],
                      ...(hostPkVal ? [['p', hostPkVal, 'host']] : [])
                    ],
                    content: JSON.stringify({ 
                      roomId, 
                      roomName: activeRoomName,
                      hostName: (hostPkVal ? peerNamesRef.current[hostPkVal] : null) || displayName, 
                      currentTrack: stateProxy.store['currentTrack'],
                      activePeers: Object.keys(peerNamesRef.current).length,
                      hostPk: hostPkVal
                    })
                  };
                  publishSigned(beaconEvent);
               }, 1000);
            }
          } else {
            // Peer sends intent to host (using Replaceable event 30000 to prevent ephemeral drops and spam)
            const intentTags = [['d', `intent-${roomId}-${key}`]];
            if (hostIdRef.current) {
              intentTags.push(['p', hostIdRef.current]);
            }
            await publishSigned({
              kind: 30000,
              created_at: Math.floor(Date.now() / 1000),
              tags: intentTags,
              content: JSON.stringify({ key, value, ts: Date.now() }) // ts ensures content changes
            });
          }
        },
        get: async (key) => stateProxy.store[key],
        all: async () => Object.entries(stateProxy.store).map(([key, value]) => ({ key, value }))
      };

      setStateDbReady(stateProxy);

      const chatProxy = {
        events: new MiniEmitter(),
        arr: [],
        add: async (msg) => {
          if (!msg) return;
          if (!chatProxy.arr) chatProxy.arr = [];

          if (msg.type === 'recommendation') {
            const deletedSet = new Set([...deletedRecsRef.current, ...getSavedDeletedRecs(roomRef.current)]);
            if (deletedSet.has(msg.id)) {
              console.log(`[OrbitContext] Dropping locally added deleted recommendation ${msg.id}`);
              return;
            }
          }

          if (msg.type === 'recommendation_vote') {
            const rec = chatProxy.arr.find(m => m.id === msg.recommendationId);
            if (rec) {
              if (!rec.votes) rec.votes = {};
              if (msg.vote === null) {
                delete rec.votes[msg.peerId];
              } else {
                rec.votes[msg.peerId] = msg.vote;
              }
              chatProxy.events.emit('update', { payload: { value: { ...rec } } });
            }
          } else if (msg.type === 'recommendation_status') {
            const rec = chatProxy.arr.find(m => m.id === msg.recommendationId);
            if (rec) {
              rec.status = msg.status;
              chatProxy.events.emit('update', { payload: { value: { ...rec } } });
            }
          } else if (msg.type === 'recommendation_delete') {
            deletedRecsRef.current.add(msg.recommendationId);
            saveDeletedRec(msg.recommendationId, roomRef.current);
            chatProxy.arr = (chatProxy.arr || []).filter(
              m => m.id !== msg.recommendationId && m.recommendationId !== msg.recommendationId
            );
            chatProxy.events.emit('update', { payload: { value: msg } });
          } else {
            const isDuplicate = chatProxy.arr.some(m => isMessageDuplicate(m, msg));
            if (!isDuplicate) {
              chatProxy.arr.push(msg);
              if (chatProxy.arr.length > 200) chatProxy.arr.shift();
              chatProxy.events.emit('update', { payload: { value: msg } });
            }
          }

          if (isHostRef.current) {
            const currentHistory = stateProxy.store['chat_history'] || [];
            if (msg.type === 'recommendation_delete') {
              const updatedHistory = currentHistory.filter(
                m => m.id !== msg.recommendationId && m.recommendationId !== msg.recommendationId
              );
              stateProxy.put('chat_history', updatedHistory);
            } else if (msg.type === 'recommendation_vote' || msg.type === 'recommendation_status') {
              const histIdx = currentHistory.findIndex(m => m.id === msg.recommendationId);
              if (histIdx !== -1) {
                const target = { ...currentHistory[histIdx] };
                if (msg.type === 'recommendation_vote') {
                  if (!target.votes) target.votes = {};
                  if (msg.vote === null) delete target.votes[msg.peerId];
                  else target.votes[msg.peerId] = msg.vote;
                } else {
                  target.status = msg.status;
                }
                currentHistory[histIdx] = target;
                stateProxy.put('chat_history', [...currentHistory]);
              }
            } else {
              if (!currentHistory.some(m => isMessageDuplicate(m, msg))) {
                const updatedHistory = [...currentHistory, msg].slice(-100);
                stateProxy.put('chat_history', updatedHistory);
              }
            }
          }
          await publishSigned({
            kind: 9,
            created_at: Math.floor(Date.now() / 1000),
            tags: [['h', roomId]],
            content: JSON.stringify(msg)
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
        }
      };

      setChatDbReady(chatProxy);

      // Set up subscriptions
      const hostPubKey = isHost ? nostrPk : hostIdRef.current;
      const stateFilter = {
        kinds: [30000],
        '#d': [roomId, `${roomId}-queue`, `${roomId}-originalQueue`, `${roomId}-chat`, `${roomId}-time`, `${roomId}-lyrics`]
      };
      if (hostPubKey) {
        stateFilter.authors = [hostPubKey];
      }
      const filters = [
        stateFilter,
        { kinds: [9], '#h': [roomId] }, // Chat
      ];
      
      if (isHost) {
        filters.push({ kinds: [30000], '#p': [nostrPk] }); // State intents & Join intents directly tagged to host
        filters.push({ kinds: [30000], '#d': [`join-${roomId}`, `leave-${roomId}`] }); // Discovery join/leave intents
      }

      console.log(`[Nostr] Subscribing with filters:`, filters);

      subRef.current = pool.subscribeMany(relays, filters, {
        onevent(event) {
          console.log(`[Nostr] Received event id=${event.id} kind=${event.kind} from pubkey=${event.pubkey}`);
          if (event.kind === 30000) {
            const dTag = event.tags.find(t => t[0] === 'd')?.[1];
            
            if (dTag === roomId || dTag === `${roomId}-queue` || dTag === `${roomId}-originalQueue` || dTag === `${roomId}-chat` || dTag === `${roomId}-time` || dTag === `${roomId}-lyrics`) {
              // Host skips its own echoed events AFTER initial recovery is done.
              // During 'initializing', the host needs to process stored events from the relay to recover state.
              if (isHostRef.current && event.pubkey === nostrPk && statusRef.current === 'connected') {
                return;
              }
              if (!isHostRef.current && !hostIdRef.current && event.pubkey) {
                hostIdRef.current = event.pubkey;
                setHostId(event.pubkey);
              }
              // Host state update (received by peers)
              try {
                const data = JSON.parse(event.content);
                console.log(`[OrbitContext] Parsed state update from relay:`, data);

                const newPeerNames = {};
                const newPeerRoles = {};
                const peerList = [];
                const rawBanned = data['banned'] || stateProxy.store['banned'];
                const bannedList = Array.isArray(rawBanned) ? rawBanned : (rawBanned ? [rawBanned] : []);

                // Handle deletions from main bundle: if a peer_name_ is in our store but missing in the main bundle, delete it
                const isMainBundle = dTag === roomId;
                if (isMainBundle) {
                  Object.keys(stateProxy.store).forEach(key => {
                    if ((key.startsWith('peer_name_') || key.startsWith('peer_role_')) && !(key in data)) {
                      delete stateProxy.store[key];
                      stateProxy.events.emit('update', { payload: { key, value: null } });
                    }
                  });
                }

                // Phase 1: Update the store so all gets are consistent
                const changes = [];
                Object.keys(data).forEach(key => {
                  if (JSON.stringify(stateProxy.store[key]) !== JSON.stringify(data[key])) {
                    changes.push({ key, value: data[key] });
                    stateProxy.store[key] = data[key];
                  }
                  
                  // Always accumulate peer information
                  if (key.startsWith('peer_name_') && data[key]) {
                    const pk = key.replace('peer_name_', '');
                    if (!bannedList.includes(pk)) {
                      newPeerNames[pk] = data[key];
                      peerList.push(pk);
                    }
                  } else if (key.startsWith('peer_role_') && data[key]) {
                    const pk = key.replace('peer_role_', '');
                    if (!bannedList.includes(pk)) {
                      newPeerRoles[pk] = data[key];
                      peerList.push(pk);
                    }
                  } else if (key === 'chat_history' && Array.isArray(data[key])) {
                    const deletedSet = new Set([...deletedRecsRef.current, ...getSavedDeletedRecs(roomRef.current)]);
                    data[key].forEach(msg => {
                      if (!msg) return;
                      if (msg.type === 'recommendation_vote' || msg.type === 'recommendation_status' || msg.type === 'recommendation_delete') return;
                      if (msg.type === 'recommendation' && (!msg.id || deletedSet.has(msg.id))) return;
                      const isDup = chatProxy.arr.some(m => isMessageDuplicate(m, msg));
                      if (!isDup) {
                        chatProxy.arr.push(msg);
                        if (chatProxy.arr.length > 200) chatProxy.arr.shift();
                        chatProxy.events.emit('update', { payload: { value: msg } });
                      }
                    });
                  }
                });

                // Phase 2: Emit updates
                changes.forEach(({ key, value }) => {
                  console.log(`[OrbitContext] Emitting update for key: ${key}`, value);
                  stateProxy.events.emit('update', { payload: { key, value } });
                  window.dispatchEvent(new CustomEvent('orbit:state:update', { detail: { key, value }, payload: { key, value } }));

                  const isBanned = (key === 'banned' && (value === nostrPk || (Array.isArray(value) && value.includes(nostrPk))));
                  if (isBanned) {
                    window.dispatchEvent(new CustomEvent('bloom:stop-playback'));
                    window.location.href = window.location.pathname;
                  } else if (key === 'room_ended' && value === true) {
                    window.dispatchEvent(new CustomEvent('bloom:stop-playback'));
                    window.location.href = window.location.pathname;
                  }
                });

                if (bannedList.length > 0) {
                  bannedList.forEach(bpk => {
                    delete stateProxy.store[`peer_name_${bpk}`];
                    delete stateProxy.store[`peer_role_${bpk}`];
                    delete newPeerNames[bpk];
                    delete newPeerRoles[bpk];
                  });
                  setPeers(prev => prev.filter(p => !bannedList.includes(p)));
                  setPeerNames(prev => {
                    const copy = { ...prev };
                    bannedList.forEach(bpk => delete copy[bpk]);
                    return copy;
                  });
                  setPeerRoles(prev => {
                    const copy = { ...prev };
                    bannedList.forEach(bpk => delete copy[bpk]);
                    return copy;
                  });
                } else {
                  if (isMainBundle) {
                    // Full reset of peers if it's the main bundle
                    if (hostIdRef.current) {
                      newPeerRoles[hostIdRef.current] = 'owner';
                    }
                    setPeerNames(newPeerNames);
                    setPeerRoles(newPeerRoles);
                    setPeers([...new Set([...peerList, hostIdRef.current].filter(Boolean))]); // Always include host
                  } else {
                    if (hostIdRef.current) {
                      newPeerRoles[hostIdRef.current] = 'owner';
                    }
                    if (Object.keys(newPeerNames).length > 0) {
                      setPeerNames(prev => ({ ...prev, ...newPeerNames }));
                    }
                    if (Object.keys(newPeerRoles).length > 0) {
                      setPeerRoles(prev => ({ ...prev, ...newPeerRoles }));
                    }
                    if (peerList.length > 0) {
                      setPeers(prev => [...new Set([...prev, ...peerList].filter(Boolean))]);
                    }
                  }
                }

                if (!isHostRef.current && statusRef.current !== 'connected') {
                  setStatusWrapped('connected');
                }
              } catch (e) {
                console.error('[OrbitContext] Failed to parse state event from relay:', e);
              }
            } else if (dTag?.startsWith(`intent-${roomId}-`) && (isHost || isHostRef.current)) {
              // Peer intent to host
              try {
                const intent = JSON.parse(event.content);
                console.log(`[OrbitContext] Host received state intent from peer ${event.pubkey}:`, intent);
                
                // Validate peer has permission (check both ref and store to avoid stale lookups)
                const role = peerRolesRef.current[event.pubkey]
                  || stateProxy.store[`peer_role_${event.pubkey}`]
                  || 'peer';
                const isSelfUpdate = intent.key === `peer_name_${event.pubkey}`;
                
                if (role === 'owner' || role === 'admin' || isSelfUpdate) {
                  stateProxy.put(intent.key, intent.value);
                } else {
                  console.warn(`[OrbitContext] Peer ${event.pubkey} (role=${role}) denied intent for key ${intent.key}`);
                }
              } catch (e) {
                console.error('[OrbitContext] Failed to parse intent from peer:', e);
              }
            } else if (dTag === `join-${roomId}` && (isHost || isHostRef.current)) {
              // Peer join intent to host
              try {
                let peerName = null;
                try {
                  const parsed = JSON.parse(event.content);
                  if (typeof parsed === 'string') peerName = parsed;
                  else if (parsed && parsed.displayName) peerName = parsed.displayName;
                } catch (e) {
                  peerName = event.content;
                }

                console.log(`[OrbitContext] Host received join intent from peer ${event.pubkey}: name=${peerName}`);
                
                const isNewPeer = !peerRolesRef.current[event.pubkey];
                const existingRole = stateProxy.store[`peer_role_${event.pubkey}`] || peerRolesRef.current[event.pubkey];
                if (!existingRole) {
                  stateProxy.put(`peer_role_${event.pubkey}`, 'peer');
                }
                if (peerName) {
                  stateProxy.put(`peer_name_${event.pubkey}`, peerName);
                }

                // Force full state sync so the new peer gets the queue, current track, time, and lyrics
                stateProxy.dirtyKeys.add('queue');
                stateProxy.dirtyKeys.add('originalQueue');
                stateProxy.dirtyKeys.add('chat_history');
                stateProxy.dirtyKeys.add('currentTime');
                stateProxy.dirtyKeys.add('currentTrack');
                if (stateProxy.store['currentLyrics']) {
                  stateProxy.dirtyKeys.add('currentLyrics');
                }
                
                // Trigger the debounce explicitly in case put() wasn't called (if role/name was same)
                stateProxy.put('force_sync_trigger', Date.now());

                if (isNewPeer && peerName) {
                  const joinMsg = {
                    text: `${peerName} joined the party`,
                    type: 'system',
                    sender: 'System',
                    timestamp: Date.now(),
                    peerId: event.pubkey
                  };
                  if (chatProxy?.add) {
                    chatProxy.add(joinMsg);
                  }
                }
              } catch (e) {
                console.error('[OrbitContext] Failed to parse join intent:', e);
              }
            } else if (dTag === `leave-${roomId}` && (isHost || isHostRef.current)) {
              // Peer leave intent to host
              try {
                const leavingPk = event.pubkey;
                let leavingName = peerNamesRef.current[leavingPk];
                try {
                  const parsed = JSON.parse(event.content);
                  if (parsed && parsed.displayName) leavingName = parsed.displayName;
                } catch (e) {}

                if (!leavingName) leavingName = 'A user';

                console.log(`[OrbitContext] Host received leave intent from peer ${leavingPk} (${leavingName})`);

                stateProxy.put(`peer_name_${leavingPk}`, null);
                stateProxy.put(`peer_role_${leavingPk}`, null);

                const leaveMsg = {
                  text: `${leavingName} left the party`,
                  type: 'system',
                  sender: 'System',
                  timestamp: Date.now(),
                  peerId: event.pubkey
                };

                if (chatProxy?.add) {
                  chatProxy.add(leaveMsg);
                }
              } catch (e) {
                console.error('[OrbitContext] Failed to parse leave intent:', e);
              }
            }
          } else if (event.kind === 9) {
            // Chat event
            try {
              const msg = JSON.parse(event.content);
              console.log('[OrbitContext] Received chat message from relay:', msg);
              if (msg.type === 'recommendation_vote') {
                const rec = chatProxy.arr.find(m => m.id === msg.recommendationId);
                if (rec) {
                  if (!rec.votes) rec.votes = {};
                  if (msg.vote === null) {
                    delete rec.votes[msg.peerId];
                  } else {
                    rec.votes[msg.peerId] = msg.vote;
                  }
                  chatProxy.events.emit('update', { payload: { value: { ...rec } } });
                }
                if (isHostRef.current) {
                  const currentHistory = stateProxy.store['chat_history'] || [];
                  const histIdx = currentHistory.findIndex(m => m.id === msg.recommendationId);
                  if (histIdx !== -1) {
                    const target = { ...currentHistory[histIdx] };
                    if (!target.votes) target.votes = {};
                    if (msg.vote === null) delete target.votes[msg.peerId];
                    else target.votes[msg.peerId] = msg.vote;
                    currentHistory[histIdx] = target;
                    stateProxy.put('chat_history', [...currentHistory]);
                  }
                }
                return;
              }

              if (msg.type === 'recommendation_status') {
                const rec = chatProxy.arr.find(m => m.id === msg.recommendationId);
                if (rec) {
                  rec.status = msg.status;
                  chatProxy.events.emit('update', { payload: { value: { ...rec } } });
                }
                if (isHostRef.current) {
                  const currentHistory = stateProxy.store['chat_history'] || [];
                  const histIdx = currentHistory.findIndex(m => m.id === msg.recommendationId);
                  if (histIdx !== -1) {
                    currentHistory[histIdx] = { ...currentHistory[histIdx], status: msg.status };
                    stateProxy.put('chat_history', [...currentHistory]);
                  }
                }
                return;
              }

              if (msg.type === 'recommendation') {
                const deletedSet = new Set([...deletedRecsRef.current, ...getSavedDeletedRecs(roomRef.current)]);
                if (!msg.id || deletedSet.has(msg.id)) {
                  console.log(`[OrbitContext] Dropping deleted recommendation from relay: ${msg.id}`);
                  return;
                }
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
                chatProxy.events.emit('update', { payload: { value: msg } });
                return;
              }

              const isDuplicate = chatProxy.arr.some(m => isMessageDuplicate(m, msg));
              if (!isDuplicate) {
                chatProxy.arr.push(msg);
                if (chatProxy.arr.length > 200) chatProxy.arr.shift();
                chatProxy.events.emit('update', { payload: { value: msg } });
              }
              if (isHostRef.current) {
                const currentHistory = stateProxy.store['chat_history'] || [];
                if (!currentHistory.some(m => isMessageDuplicate(m, msg))) {
                  const updatedHistory = [...currentHistory, msg].slice(-100);
                  stateProxy.put('chat_history', updatedHistory);
                }
              }
              window.dispatchEvent(new CustomEvent('bloom:chat-message', { detail: msg }));
            } catch (e) {
              console.error('[OrbitContext] Failed to parse chat event:', e);
            }
          }
        }
      });

      // Initial Local State Setup
      if (isHost) {
        setPeerNames(prev => ({ ...prev, [nostrPk]: displayName }));
        setPeerRoles(prev => ({ ...prev, [nostrPk]: 'owner' }));
        peerRolesRef.current = { ...peerRolesRef.current, [nostrPk]: 'owner' };
        peerNamesRef.current = { ...peerNamesRef.current, [nostrPk]: displayName };
        setPeers(prev => [...new Set([...prev, nostrPk])]);
        
        // Wait briefly for WebSockets to open before slamming them with the initial state
        setTimeout(() => {
          if (roomRef.current !== roomId) return;
          stateProxy.put(`peer_name_${nostrPk}`, displayName);
          stateProxy.put(`peer_role_${nostrPk}`, 'owner');
          if (roomName) {
            stateProxy.put('roomName', roomName);
          }
          setStatusWrapped('connected');
        }, 1500);

        // Heartbeat beacon every 30s to ensure Lobby visibility without spamming
        beaconIntervalRef.current = setInterval(() => {
          if (roomRef.current !== roomId) {
            clearInterval(beaconIntervalRef.current);
            return;
          }
          if (isPublicRef.current) {
             const activePeerIds = Object.keys(peerNamesRef.current);
             const activeRoomName = stateProxy.store['roomName'] || roomName || 'Bloom Party';
              const dVal = roomId.startsWith('bloom-') ? roomId : `bloom-${roomId}`;
              const beaconEvent = {
                kind: 30311,
                created_at: Math.floor(Date.now() / 1000),
                tags: [
                  ['d', dVal],
                  ['title', `Bloom Room: ${activeRoomName}`],
                  ['status', 'live'],
                  ['t', 'music'],
                  ['p', nostrPk, 'host']
                ],
                content: JSON.stringify({ 
                  roomId, 
                  roomName: activeRoomName,
                  hostName: peerNamesRef.current[nostrPk] || displayName,
                  currentTrack: stateProxy.store['currentTrack'],
                  activePeers: activePeerIds.length, 
                  hostPk: nostrPk 
                })
              };
              publishSigned(beaconEvent);
              console.log(`[Nostr] Heartbeat beacon (NIP-53) published to pool.`);
          }
        }, 30000);

      } else {
        // Send join intent in a loop until we get connected (Host acks by setting our peer_name)
        const sendJoin = () => {
          console.log(`[Nostr] Sending Join Intent (30000) to host PK: ${hostIdRef.current}`);
          const joinTags = [['d', `join-${roomId}`]];
          if (hostIdRef.current) {
            joinTags.push(['p', hostIdRef.current]);
          }
          publishSigned({
            kind: 30000,
            created_at: Math.floor(Date.now() / 1000),
            tags: joinTags,
            content: JSON.stringify({ displayName })
          });
        };

        sendJoin(); // Try immediately
        
        joinIntervalRef.current = setInterval(() => {
          if (roomRef.current !== roomId) {
            clearInterval(joinIntervalRef.current);
            return;
          }
          if (statusRef.current === 'initializing') {
            console.log(`[Nostr] Re-sending join intent... (Retry #, Still initializing)`);
            sendJoin();
          } else {
            console.log(`[Nostr] Peer connected or failed! Stopping join intent loop.`);
            clearInterval(joinIntervalRef.current);
          }
        }, 8000);
        
        // Fallback timeout
        setTimeout(() => {
          if (joinIntervalRef.current) clearInterval(joinIntervalRef.current);
          if (statusRef.current === 'initializing') {
            setStatusWrapped('failed');
          }
        }, 30000);
      }

    } catch (err) {
      console.error('Nostr Init Error:', err);
      setStatusWrapped('failed');
    }
  }, [stopP2P]);

  const getConnectedRelays = useCallback(() => relaysRef.current, []);

  const isHostActive = Boolean(isHost || isHostRef.current || (peerId && peerRoles[peerId] === 'owner'));

  const contextValue = React.useMemo(() => ({
    helia: null, orbitdb: null, stateDb: stateDbReady, chatDb: chatDbReady, 
    status, peerId, hostId: hostIdRef.current || hostId, peers, peerNames, peerRoles, isHost: isHostActive, roomId, initP2P, stopP2P, getConnectedRelays, deleteRoom
  }), [stateDbReady, chatDbReady, status, peerId, hostId, peers, peerNames, peerRoles, isHostActive, roomId, initP2P, stopP2P, getConnectedRelays, deleteRoom]);

  return (
    <OrbitContext.Provider value={contextValue}>
      {children}
    </OrbitContext.Provider>
  );
};

export const useOrbit = () => useContext(OrbitContext);
