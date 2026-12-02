/* eslint-disable react-hooks/exhaustive-deps, no-empty */
import React, { createContext, useContext, useEffect, useState, useRef, useCallback } from 'react';
import { useOrbit } from './OrbitContext';
import { CustomAudioPlayer } from '../services/CustomAudioPlayer';
import { decodeHtml, resolveTrackStream, getRecommendations, getLyrics } from '../services/musicApi';
import { ROLES, canControlPlayback, computeSyncedStartTime } from '../utils/p2pProtocol';

const PlaybackContext = createContext(null);

const normalizeTrack = (track) => {
  const rawDur = track?.duration || 0;
  const normalizedDuration = rawDur > 10000 ? Math.round(rawDur / 1000) : (parseInt(rawDur, 10) || 0);
  return {
    ...track,
    title: decodeHtml(track?.title || ''),
    author: decodeHtml(track?.author || ''),
    duration: normalizedDuration,
    audioQuality: track?.audioQuality || 'AUDIO',
  };
};

export const PlaybackProvider = ({ children }) => {
  const { stateDb, peerId, peerRoles, status, isHost, hostId } = useOrbit();
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTrack, setCurrentTrack] = useState(null);
  const [queue, setQueueState] = useState([]);
  const [originalQueue, setOriginalQueue] = useState([]);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const [duration, setDuration] = useState(0);
  const [isShuffled, setIsShuffledState] = useState(false);
  const [volume, setVolumeState] = useState(1);
  const [isRepeat, setIsRepeatState] = useState(false);
  const [error, setError] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [hasTrackEnded, setHasTrackEnded] = useState(false);
  const [networkIsPlaying, setNetworkIsPlaying] = useState(false);
  const [soundMode, setSoundModeState] = useState(() => {
    return localStorage.getItem('bloom_sound_mode') || 'enhanced';
  });

  const playerRef = useRef(null);
  const loadingTrackId = useRef(null);
  const playNextRef = useRef(null);
  const loadTrackRef = useRef(null);
  const queueRef = useRef([]);
  const originalQueueRef = useRef([]);
  const currentIndexRef = useRef(-1);
  const currentTrackRef = useRef(null);
  const isPlayingRef = useRef(false);
  const intendedPlayingRef = useRef(false);
  const isRepeatRef = useRef(false);
  const isShuffledRef = useRef(false);
  const networkIsPlayingRef = useRef(false);
  const peerRolesRef = useRef({});
  const peerIdRef = useRef(peerId);
  const hostIdRef = useRef(hostId);
  const isHostRef = useRef(isHost);
  const statusRef = useRef(status);
  const stateDbRef = useRef(stateDb);
  const errorRef = useRef(error);
  const endedTrackIdRef = useRef(null);
  const fallbackAdvanceTimeoutRef = useRef(null);
  const streamRecoveryTrackIdRef = useRef(null);
  const lastTrackRequestIdRef = useRef(null);
  const pendingAdminPlayRef = useRef(false);
  const pendingLoadSeekRef = useRef(null);
  const isFetchingRecsRef = useRef(false);
  const mediaSessionSyncRef = useRef({ time: 0, isPlaying: false, duration: 0 });

  // Keep context-driven refs synchronized immediately during render (for render-time checks like canControl)
  isHostRef.current = isHost;
  statusRef.current = status;
  hostIdRef.current = hostId;
  peerIdRef.current = peerId;
  stateDbRef.current = stateDb;
  peerRolesRef.current = peerRoles;

  useEffect(() => { queueRef.current = queue; }, [queue]);
  useEffect(() => { originalQueueRef.current = originalQueue; }, [originalQueue]);
  useEffect(() => { currentIndexRef.current = currentIndex; }, [currentIndex]);
  useEffect(() => { currentTrackRef.current = currentTrack; }, [currentTrack]);
  useEffect(() => { isPlayingRef.current = isPlaying; }, [isPlaying]);
  useEffect(() => { isRepeatRef.current = isRepeat; }, [isRepeat]);
  useEffect(() => { isShuffledRef.current = isShuffled; }, [isShuffled]);
  useEffect(() => { errorRef.current = error; }, [error]);

  const checkIsOwner = useCallback(() => {
    const s = statusRef.current;
    if (s === 'disconnected') return true;
    return Boolean(isHostRef.current || (peerIdRef.current && peerRolesRef.current[peerIdRef.current] === ROLES.OWNER));
  }, []);

  const canControl = useCallback(() => {
    return canControlPlayback(peerRolesRef.current[peerIdRef.current], {
      isHost: isHostRef.current,
      status: statusRef.current,
    });
  }, [peerId, isHost, peerRoles, status]);

  useEffect(() => {
    const player = new CustomAudioPlayer();
    playerRef.current = player;
    player.setVolume(volume);
    player.setSoundEngineMode(soundMode);

    player.onDurationChange = (dur) => setDuration(dur);

    player.onError = async (e) => {
      console.error('[CustomPlayer] Error:', e);
      const errMsg = e?.message || '';
      const isInteractError = errMsg.toLowerCase().includes('interact') || e?.name === 'NotAllowedError';

      if (isInteractError) {
        setError('autoplay-interact-blocked');
        setIsPlaying(false);
        isPlayingRef.current = false;
        // Preserve intendedPlayingRef.current so global user interaction resumes audio
        return;
      }

      // Attempt automatic stream URL re-resolution once per track on mid-song CDN failure
      const activeTrack = currentTrackRef.current;
      if (
        activeTrack?.id &&
        streamRecoveryTrackIdRef.current !== activeTrack.id &&
        intendedPlayingRef.current &&
        !loadingTrackId.current
      ) {
        streamRecoveryTrackIdRef.current = activeTrack.id;
        const resumePos = player.getCurrentTime() || 0;
        try {
          const freshUrl = await resolveTrackStream(activeTrack.id);
          if (freshUrl && currentTrackRef.current?.id === activeTrack.id && loadTrackRef.current) {
            const recoveredTrack = { ...activeTrack, downloadUrl: freshUrl, _resolved: true };
            loadTrackRef.current(recoveredTrack, currentIndexRef.current, resumePos, intendedPlayingRef.current, 'stream-recovery', { _isRecovery: true });
            return;
          }
        } catch (recErr) {}
      }

      setError(errMsg || 'Playback failed');
      setIsPlaying(false);
      isPlayingRef.current = false;
      intendedPlayingRef.current = false;
    };

    player.onEnded = () => {
      const s = statusRef.current;
      const canAdvance = s !== 'connected' || isHostRef.current || peerRolesRef.current[peerIdRef.current] === ROLES.OWNER;
      if (canAdvance) {
        if (playNextRef.current) playNextRef.current(true);
      } else {
        const activeId = currentTrackRef.current?.id || null;
        endedTrackIdRef.current = activeId;
        setHasTrackEnded(true);
        setIsPlaying(false);
        isPlayingRef.current = false;

        if (fallbackAdvanceTimeoutRef.current) clearTimeout(fallbackAdvanceTimeoutRef.current);
        fallbackAdvanceTimeoutRef.current = setTimeout(() => {
          const db = stateDbRef.current;
          if (endedTrackIdRef.current && db) {
            const syncedTrack = db.getSync ? db.getSync('currentTrack') : db.store?.['currentTrack'];
            const t = syncedTrack?.track || syncedTrack;
            const isPlayingState = db.getSync ? db.getSync('isPlaying') : db.store?.['isPlaying'];
            const shouldPlay = typeof isPlayingState === 'object' ? Boolean(isPlayingState?.status) : Boolean(isPlayingState);
            if (t && t.id !== endedTrackIdRef.current && loadTrackRef.current) {
              loadTrackRef.current(t, syncedTrack.index !== undefined ? syncedTrack.index : -1, syncedTrack.startTime || 0, shouldPlay, 'fallback-sync');
            }
          }
        }, 10000);
      }
    };

    player.onBuffering = (isBuffering) => {
      setIsLoading(isBuffering);
    };

    player.onPlayStateChange = (playing) => {
      setIsPlaying(playing);
      isPlayingRef.current = playing;
    };

    return () => {
      if (fallbackAdvanceTimeoutRef.current) clearTimeout(fallbackAdvanceTimeoutRef.current);
      player.destroy();
    };
  }, []);

  const setVolume = useCallback((val) => {
    setVolumeState(val);
    if (playerRef.current) playerRef.current.setVolume(val);
  }, []);

  const setSoundMode = useCallback((mode) => {
    setSoundModeState(mode);
    localStorage.setItem('bloom_sound_mode', mode);
    if (playerRef.current) {
      playerRef.current.setSoundEngineMode(mode);
    }
  }, []);

  const loadTrack = useCallback(async (track, targetIndex = -1, startTime = 0, autoPlay = true, originator = null, options = {}) => {
    if (!playerRef.current || !track) return;

    const myPeerId = peerIdRef.current;
    const db = stateDbRef.current;
    const isLocal = !originator || originator === myPeerId;

    if (isLocal && !canControl()) {
      console.warn('Only owners and admins can play tracks in this room.');
      return;
    }

    const isOwner = checkIsOwner();

    // Non-owner admin dispatches playback intent to Host
    if (isLocal && !isOwner) {
      if (db) {
        const updatedTrack = normalizeTrack(track);
        const resolvedIndex = targetIndex !== -1
          ? targetIndex
          : (queueRef.current ? queueRef.current.findIndex(t => t.id === track.id) : -1);
        const requestId = options.requestId || `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

        pendingAdminPlayRef.current = true;
        intendedPlayingRef.current = Boolean(autoPlay);
        setIsLoading(true);

        try {
          db.put('currentTrack', {
            track: updatedTrack,
            index: resolvedIndex,
            originator: myPeerId,
            startTime: startTime || 0,
            timestamp: Date.now(),
            autoPlay: Boolean(autoPlay),
            action: options.action || 'play',
            requestId,
          });
          if (autoPlay) {
            db.put('isPlaying', { status: true, originator: myPeerId });
          }
        } catch (err) {
          console.error('Failed to sync admin playback intent:', err);
          pendingAdminPlayRef.current = false;
          setIsLoading(false);
        }
      }
      return;
    }

    setError(null);
    setIsLoading(true);
    intendedPlayingRef.current = Boolean(autoPlay);
    if (!autoPlay) {
      setIsPlaying(false);
      isPlayingRef.current = false;
    }

    const currentLoadId = Symbol();
    loadingTrackId.current = currentLoadId;

    try {
      const streamUrl = track.downloadUrl;
      if (!streamUrl) {
        throw new Error('No audio stream URL found for this track');
      }

      const updatedTrack = normalizeTrack(track);
      let resolvedIndex = targetIndex !== -1
        ? targetIndex
        : (queueRef.current ? queueRef.current.findIndex(t => t.id === track.id) : -1);

      if (resolvedIndex === -1) {
        const newQ = [...queueRef.current, updatedTrack];
        const newOrig = originalQueueRef.current.some(t => t.id === track.id)
          ? originalQueueRef.current
          : [...originalQueueRef.current, updatedTrack];

        queueRef.current = newQ;
        setQueueState(newQ);
        originalQueueRef.current = newOrig;
        setOriginalQueue(newOrig);
        resolvedIndex = newQ.length - 1;

        if (db && (isOwner || statusRef.current !== 'connected')) {
          db.put('queue', newQ).catch(e => console.warn(e));
          db.put('originalQueue', newOrig).catch(e => console.warn(e));
        }
      }

      if (!options._isRecovery) {
        streamRecoveryTrackIdRef.current = null;
      }

      currentTrackRef.current = updatedTrack;
      endedTrackIdRef.current = null;
      pendingLoadSeekRef.current = null;
      setHasTrackEnded(false);
      if (fallbackAdvanceTimeoutRef.current) {
        clearTimeout(fallbackAdvanceTimeoutRef.current);
        fallbackAdvanceTimeoutRef.current = null;
      }
      setCurrentTrack(updatedTrack);
      setCurrentIndex(resolvedIndex);
      currentIndexRef.current = resolvedIndex;

      if (!playerRef.current) throw new Error('Player not initialized');

      await playerRef.current.load(streamUrl, Boolean(intendedPlayingRef.current), startTime);

      if (loadingTrackId.current !== currentLoadId) {
        return;
      }

      // Apply any live currentTime update that arrived while this track was buffering
      if (!isLocal && playerRef.current) {
        const pendingSeek = pendingLoadSeekRef.current;
        pendingLoadSeekRef.current = null;
        let freshPos = null;
        if (pendingSeek && pendingSeek.trackId === updatedTrack.id) {
          freshPos = pendingSeek.time;
        } else if (db) {
          const ct = db.getSync ? db.getSync('currentTime') : db.store?.['currentTime'];
          if (ct && typeof ct === 'object' && ct.trackId === updatedTrack.id) {
            freshPos = computeSyncedStartTime({
              track: updatedTrack,
              startTime,
              currentTimeState: ct,
              isPlaying: Boolean(intendedPlayingRef.current),
              trackEventTimestamp: options.timestamp || 0,
              action: options.action || null,
            });
          }
        }
        if (freshPos !== null && Math.abs((playerRef.current.getCurrentTime() || 0) - freshPos) > 1.5) {
          playerRef.current.seek(freshPos);
        }
      }

      const shouldPlayNow = Boolean(intendedPlayingRef.current);

      if (isLocal && isOwner && db) {
        const requestId = options.requestId || `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        lastTrackRequestIdRef.current = requestId;
        const nowTs = Date.now();

        networkIsPlayingRef.current = shouldPlayNow;
        setNetworkIsPlaying(shouldPlayNow);

        // Put currentTrack, currentTime, and isPlaying synchronously together so OrbitContext
        // emits ONE atomic bundle without ever splitting track change & pause state.
        db.put('currentTrack', {
          track: updatedTrack,
          index: resolvedIndex,
          originator: myPeerId,
          startTime: startTime || 0,
          timestamp: nowTs,
          autoPlay: shouldPlayNow,
          action: options.action || 'play',
          requestId,
        }).catch(err => console.error('Failed to sync currentTrack:', err));

        db.put('currentTime', {
          time: startTime || 0,
          trackId: updatedTrack.id,
          originator: myPeerId,
          timestamp: nowTs,
          forceSeek: true,
        }).catch(() => {});

        db.put('isPlaying', {
          status: shouldPlayNow,
          originator: myPeerId,
        }).catch(() => {});
      } else if (!isLocal && isOwner && db && targetIndex === -1 && resolvedIndex !== -1) {
        // Host resolved queue index for an Admin's search/discover track selection
        const existingCt = db.getSync ? db.getSync('currentTrack') : null;
        if (existingCt && existingCt.track?.id === updatedTrack.id && existingCt.index !== resolvedIndex) {
          db.put('currentTrack', {
            ...existingCt,
            track: updatedTrack,
            index: resolvedIndex,
          }).catch(() => {});
        }
      }

      if (db && isOwner) {
        getLyrics(updatedTrack.title, updatedTrack.author, updatedTrack.duration, updatedTrack.id)
          .then(res => {
            if (currentTrackRef.current?.id === updatedTrack.id) {
              db.put('currentLyrics', {
                trackId: updatedTrack.id,
                lyrics: res?.lyrics || null,
                isSynced: !!res?.isSynced,
              }).catch(() => {});
            }
          })
          .catch(() => {});
      }

      if (shouldPlayNow) {
        await playerRef.current.play();
        if (loadingTrackId.current === currentLoadId) {
          setIsLoading(false);
        }
      } else {
        playerRef.current.pause();
        setIsPlaying(false);
        isPlayingRef.current = false;
        if (loadingTrackId.current === currentLoadId) {
          setIsLoading(false);
        }
      }
    } catch (err) {
      if (loadingTrackId.current !== currentLoadId) {
        return;
      }
      if (err.name === 'AbortError' || err.message?.includes('aborted')) {
        return;
      }

      console.error('[Playback] Load Track Error:', err);
      const errMsg = err?.message || '';
      const isInteractError = errMsg.toLowerCase().includes('interact') || err.name === 'NotAllowedError';

      if (!isInteractError && !track._resolved) {
        const freshUrl = await resolveTrackStream(track.id);
        if (freshUrl && loadingTrackId.current === currentLoadId) {
          const freshTrack = { ...track, downloadUrl: freshUrl, _resolved: true };
          return loadTrack(freshTrack, targetIndex, startTime, intendedPlayingRef.current, originator, options);
        }
      }

      setError(isInteractError ? 'autoplay-interact-blocked' : (errMsg || 'Failed to load track'));
      setIsLoading(false);
      setIsPlaying(false);
      isPlayingRef.current = false;

      if (isInteractError) {
        // Keep intendedPlayingRef.current intact so user tap resumes immediately
        if (autoPlay) intendedPlayingRef.current = true;
      } else {
        intendedPlayingRef.current = false;
        if (isLocal && isOwner && db) {
          db.put('isPlaying', { status: false, originator: myPeerId }).catch(() => {});
        }
      }
    } finally {
      if (loadingTrackId.current === currentLoadId) {
        loadingTrackId.current = null;
      }
    }
  }, [canControl, checkIsOwner]);

  useEffect(() => {
    loadTrackRef.current = loadTrack;
  }, [loadTrack]);

  // Global Interaction Listener for Autoplay & Suspended AudioContext Recovery
  useEffect(() => {
    const handleGlobalInteract = async () => {
      const player = playerRef.current;
      if (!player) return;

      if (player.isContextSuspended()) {
        player.resumeContext();
      }

      if (intendedPlayingRef.current && player.audio?.paused && currentTrackRef.current && !endedTrackIdRef.current) {
        try {
          await player.play();
          if (errorRef.current && (errorRef.current.toLowerCase().includes('interact') || errorRef.current.includes('NotAllowedError'))) {
            setError(null);
          }
        } catch (e) {}
      }
    };

    window.addEventListener('click', handleGlobalInteract, { capture: true });
    window.addEventListener('touchstart', handleGlobalInteract, { capture: true });
    window.addEventListener('keydown', handleGlobalInteract, { capture: true });

    return () => {
      window.removeEventListener('click', handleGlobalInteract, { capture: true });
      window.removeEventListener('touchstart', handleGlobalInteract, { capture: true });
      window.removeEventListener('keydown', handleGlobalInteract, { capture: true });
    };
  }, []);

  // Resume AudioContext & resync playhead when returning from background tab
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      const player = playerRef.current;
      const db = stateDbRef.current;
      if (!player) return;

      if (intendedPlayingRef.current) {
        player.resumeContext();
      }

      if (!checkIsOwner() && networkIsPlayingRef.current && currentTrackRef.current && !endedTrackIdRef.current && !loadingTrackId.current) {
        const ct = db?.getSync ? db.getSync('currentTime') : db?.store?.['currentTime'];
        if (ct && typeof ct === 'object' && ct.trackId === currentTrackRef.current.id) {
          const targetTime = computeSyncedStartTime({
            track: currentTrackRef.current,
            currentTimeState: ct,
            isPlaying: true,
          });
          if (Math.abs((player.getCurrentTime() || 0) - targetTime) > 3) {
            player.seek(targetTime);
          }
        }
        if (player.audio?.paused && intendedPlayingRef.current) {
          player.play().catch(() => {});
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [checkIsOwner]);

  // Host responds immediately to newly joined peer time-sync requests
  useEffect(() => {
    const handleTimeSyncRequest = () => {
      const db = stateDbRef.current;
      if (!db || !checkIsOwner() || statusRef.current !== 'connected') return;
      const activeTrack = currentTrackRef.current;
      if (!activeTrack?.id || !playerRef.current) return;
      const curTime = playerRef.current.getCurrentTime() || 0;
      db.put('currentTime', {
        time: curTime,
        trackId: activeTrack.id,
        originator: peerIdRef.current,
        timestamp: Date.now(),
      }).catch(() => {});
    };

    window.addEventListener('bloom:request-time-sync', handleTimeSyncRequest);
    return () => window.removeEventListener('bloom:request-time-sync', handleTimeSyncRequest);
  }, [checkIsOwner]);

  // ONLY Host (Room Owner) periodically syncs real audio playhead position to stateDb
  useEffect(() => {
    const isOwner = checkIsOwner();
    if (!isPlaying || !isOwner || !stateDb || status !== 'connected') return;

    const interval = setInterval(() => {
      if (loadingTrackId.current) return;
      const activeTrack = currentTrackRef.current;
      if (!activeTrack?.id) return;

      if (playerRef.current && isPlayingRef.current && !playerRef.current.audio?.paused && !playerRef.current.audio?.ended) {
        const curTime = playerRef.current.getCurrentTime();
        const dur = playerRef.current.audio?.duration || activeTrack.duration || 0;
        if (curTime > 0 && (dur === 0 || curTime < dur - 1.5)) {
          stateDb.put('currentTime', {
            time: curTime,
            trackId: activeTrack.id,
            originator: peerIdRef.current,
            timestamp: Date.now(),
          }).catch(() => {});
        }
      }
    }, 4000);

    return () => clearInterval(interval);
  }, [isPlaying, stateDb, peerId, peerRoles, status, isHost, checkIsOwner]);

  const stopPlayback = useCallback(() => {
    loadingTrackId.current = null;
    pendingAdminPlayRef.current = false;
    pendingLoadSeekRef.current = null;
    intendedPlayingRef.current = false;
    endedTrackIdRef.current = null;
    streamRecoveryTrackIdRef.current = null;
    lastTrackRequestIdRef.current = null;
    if (fallbackAdvanceTimeoutRef.current) {
      clearTimeout(fallbackAdvanceTimeoutRef.current);
      fallbackAdvanceTimeoutRef.current = null;
    }

    if (playerRef.current) {
      playerRef.current.stop();
    }

    setError(null);
    setHasTrackEnded(false);
    setIsPlaying(false);
    isPlayingRef.current = false;
    setCurrentTrack(null);
    currentTrackRef.current = null;
    setCurrentIndex(-1);
    currentIndexRef.current = -1;
    setDuration(0);
    setIsLoading(false);
    setNetworkIsPlaying(false);
    networkIsPlayingRef.current = false;

    setQueueState([]);
    queueRef.current = [];
    setOriginalQueue([]);
    originalQueueRef.current = [];

    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'none';
      if (navigator.mediaSession.metadata) {
        navigator.mediaSession.metadata = null;
      }
    }
  }, []);

  const clearQueue = useCallback(() => {
    if (!canControl()) return;
    stopPlayback();

    const db = stateDbRef.current;
    const myPeerId = peerIdRef.current;
    if (db) {
      db.put('currentTrack', null).catch(e => console.warn('Sync Failed', e));
      db.put('isPlaying', { status: false, originator: myPeerId }).catch(e => console.warn('Sync Failed', e));
      db.put('currentTime', { time: 0, trackId: null, originator: myPeerId, timestamp: Date.now(), forceSeek: true }).catch(e => console.warn('Sync Failed', e));
      db.put('queue', []).catch(e => console.warn('Sync Failed', e));
      db.put('originalQueue', []).catch(e => console.warn('Sync Failed', e));
    }
  }, [canControl, stopPlayback]);

  useEffect(() => {
    const handleForceStop = () => {
      stopPlayback();
    };
    window.addEventListener('bloom:stop-playback', handleForceStop);
    return () => window.removeEventListener('bloom:stop-playback', handleForceStop);
  }, [stopPlayback]);

  useEffect(() => {
    if (status === 'disconnected') {
      stopPlayback();
    }
  }, [status, stopPlayback]);

  // Synchronous stateDb update listener (eliminates async microtask race between currentTrack & isPlaying)
  useEffect(() => {
    if (!stateDb) return;

    const getStoreVal = (k) => (stateDb.getSync ? stateDb.getSync(k) : stateDb.store?.[k]);

    const handleUpdate = (entry) => {
      try {
        const { key, value } = entry.payload;
        const originator = value?.originator || null;
        const myPeerId = peerIdRef.current;

        const role = originator
          ? (peerRolesRef.current[originator] || getStoreVal(`peer_role_${originator}`))
          : null;
        const isHostOriginator = Boolean(
          (hostIdRef.current && originator === hostIdRef.current) ||
          (isHostRef.current && originator === myPeerId)
        );
        const isAuthorized = !originator || isHostOriginator || role === ROLES.OWNER || role === ROLES.ADMIN;

        if (!isAuthorized && originator) return;

        if (key === 'currentTrack') {
          pendingAdminPlayRef.current = false;

          if (!value) {
            loadingTrackId.current = null;
            intendedPlayingRef.current = false;
            endedTrackIdRef.current = null;
            setHasTrackEnded(false);
            if (playerRef.current) {
              playerRef.current.stop();
            }
            setCurrentTrack(null);
            currentTrackRef.current = null;
            setCurrentIndex(-1);
            currentIndexRef.current = -1;
            setIsPlaying(false);
            isPlayingRef.current = false;
            setDuration(0);
            setIsLoading(false);
            return;
          }

          const track = value.track || value;
          let index = value.index !== undefined ? value.index : -1;

          if (track?.id && queueRef.current?.length > 0) {
            const actualQueueIdx = queueRef.current.findIndex(t => t.id === track.id);
            if (actualQueueIdx !== -1) {
              index = actualQueueIdx;
            }
          }

          // Determine authoritative room play state synchronously from store
          // Note: If an Admin just initiated a new track play while Host was paused,
          // honor the Admin's autoPlay:true intent immediately even if intent-isPlaying arrives second.
          const isPlayingState = getStoreVal('isPlaying');
          const hasStorePlaying = isPlayingState !== undefined && isPlayingState !== null;
          const storePlaying = typeof isPlayingState === 'object' ? Boolean(isPlayingState.status) : Boolean(isPlayingState);
          const isAdminStartIntent = Boolean(
            checkIsOwner() &&
            originator &&
            originator !== myPeerId &&
            value.autoPlay === true &&
            value.action === 'play'
          );
          const shouldPlay = isAdminStartIntent
            ? true
            : hasStorePlaying
              ? storePlaying
              : (value.autoPlay !== undefined ? Boolean(value.autoPlay) : networkIsPlayingRef.current);

          if (isAdminStartIntent && !storePlaying && stateDb) {
            stateDb.put('isPlaying', { status: true, originator }).catch(() => {});
          }

          networkIsPlayingRef.current = shouldPlay;
          setNetworkIsPlaying(shouldPlay);

          const ct = getStoreVal('currentTime');
          const computedLiveTime = computeSyncedStartTime({
            track,
            startTime: value.startTime || 0,
            currentTimeState: ct,
            isPlaying: shouldPlay,
            trackEventTimestamp: value.timestamp || 0,
            action: value.action || null,
          });

          const isNewTrack = track?.id !== currentTrackRef.current?.id;
          const isExplicitReplay =
            (value.action === 'play' || value.action === 'restart') &&
            Boolean(value.requestId) &&
            value.requestId !== lastTrackRequestIdRef.current;

          if (isNewTrack || isExplicitReplay) {
            lastTrackRequestIdRef.current = value.requestId || null;
            endedTrackIdRef.current = null;
            setHasTrackEnded(false);
            loadTrack(track, index, computedLiveTime, shouldPlay, 'network-sync', {
              action: value.action,
              requestId: value.requestId,
              timestamp: value.timestamp,
            });
          } else {
            if (index !== -1) {
              setCurrentIndex(index);
              currentIndexRef.current = index;
            }
            if (!loadingTrackId.current) {
              setIsLoading(false);
            }
          }
        } else if (key === 'isPlaying') {
          const playStatus = Boolean(typeof value === 'object' ? value?.status : value);
          networkIsPlayingRef.current = playStatus;
          setNetworkIsPlaying(playStatus);
          intendedPlayingRef.current = playStatus;

          // If a track load is currently in flight, let loadTrack apply intendedPlayingRef when ready
          if (loadingTrackId.current) {
            if (!playStatus) {
              playerRef.current?.pause();
              setIsPlaying(false);
              isPlayingRef.current = false;
            }
            return;
          }

          if (playStatus) {
            if (!currentTrackRef.current) return;
            if (endedTrackIdRef.current && endedTrackIdRef.current === currentTrackRef.current.id) {
              return;
            }
            const ct = getStoreVal('currentTime');
            if (ct && typeof ct === 'object' && ct.trackId === currentTrackRef.current.id && playerRef.current) {
              const targetTime = computeSyncedStartTime({
                track: currentTrackRef.current,
                currentTimeState: ct,
                isPlaying: true,
              });
              if (Math.abs((playerRef.current.getCurrentTime() || 0) - targetTime) > 3) {
                playerRef.current.seek(targetTime);
              }
            }
            playerRef.current?.play().catch(() => {});
          } else {
            playerRef.current?.pause();
          }
        } else if (key === 'currentTime') {
          // Host ignores self-echoed periodic time updates, but honors Admin seeks (different originator)
          if (originator === myPeerId) return;

          const time = typeof value === 'object' ? value?.time : value;
          const timestamp = typeof value === 'object' ? value?.timestamp : null;
          const trackId = typeof value === 'object' ? value?.trackId : null;
          const forceSeek = Boolean(typeof value === 'object' && value?.forceSeek);

          if (typeof time !== 'number' || isNaN(time)) return;
          if (trackId && currentTrackRef.current?.id !== trackId) return;

          let targetTime = Math.max(0, time);
          if (networkIsPlayingRef.current && timestamp && typeof timestamp === 'number') {
            const transitLatency = Math.max(0, Math.min(5, (Date.now() - timestamp) / 1000));
            targetTime += transitLatency;
          }

          if (loadingTrackId.current) {
            pendingLoadSeekRef.current = {
              time: targetTime,
              trackId: currentTrackRef.current?.id || trackId,
              forceSeek,
            };
            return;
          }

          if (forceSeek) {
            endedTrackIdRef.current = null;
            setHasTrackEnded(false);
          } else if (endedTrackIdRef.current && endedTrackIdRef.current === trackId) {
            return;
          }

          const curPos = playerRef.current?.getCurrentTime() || 0;
          const dur = playerRef.current?.audio?.duration || currentTrackRef.current?.duration || 0;

          if (!forceSeek && dur > 20 && curPos > dur * 0.9 && targetTime < 10) {
            return;
          }

          if (forceSeek || Math.abs(curPos - targetTime) > 3) {
            playerRef.current?.seek(targetTime);
            if (forceSeek && networkIsPlayingRef.current && playerRef.current) {
              if (playerRef.current.audio?.paused || playerRef.current.audio?.ended || !isPlayingRef.current) {
                intendedPlayingRef.current = true;
                playerRef.current.play().catch(() => {});
              }
            }
          }
        } else if (key === 'queue') {
          const newQueue = Array.isArray(value) ? value : [];
          setQueueState(newQueue);
          queueRef.current = newQueue;

          if (newQueue.length === 0) {
            loadingTrackId.current = null;
            intendedPlayingRef.current = false;
            endedTrackIdRef.current = null;
            setHasTrackEnded(false);
            if (playerRef.current) {
              playerRef.current.stop();
            }
            setCurrentTrack(null);
            currentTrackRef.current = null;
            setCurrentIndex(-1);
            currentIndexRef.current = -1;
            setIsPlaying(false);
            isPlayingRef.current = false;
            setDuration(0);
            setIsLoading(false);
          } else if (currentTrackRef.current) {
            const newIndex = newQueue.findIndex(t => t.id === currentTrackRef.current.id);
            if (newIndex !== -1) {
              setCurrentIndex(newIndex);
              currentIndexRef.current = newIndex;
            }
          }
        } else if (key === 'originalQueue') {
          const nextOrig = Array.isArray(value) ? value : [];
          originalQueueRef.current = nextOrig;
          setOriginalQueue(nextOrig);
        } else if (key === 'isShuffled') {
          const nextShuf = Boolean(value);
          isShuffledRef.current = nextShuf;
          setIsShuffledState(nextShuf);
        } else if (key === 'isRepeat') {
          const nextRep = Boolean(value);
          isRepeatRef.current = nextRep;
          setIsRepeatState(nextRep);
        }
      } catch (e) {
        console.error('State Sync Error:', e);
      }
    };

    stateDb.events.on('update', handleUpdate);
    return () => stateDb.events.off('update', handleUpdate);
  }, [stateDb, loadTrack]);

  const seek = useCallback((time) => {
    if (!canControl()) return;
    const clamped = Math.max(0, Number(time) || 0);
    if (playerRef.current) {
      playerRef.current.seek(clamped);
    }

    const db = stateDbRef.current;
    if (db) {
      db.put('currentTime', {
        time: clamped,
        trackId: currentTrackRef.current?.id || null,
        originator: peerIdRef.current,
        timestamp: Date.now(),
        forceSeek: true,
      }).catch(e => console.warn('Sync Failed:', e.message));
    }
  }, [canControl]);

  const togglePlay = useCallback(async (forceLocal = false) => {
    if (!forceLocal && !canControl()) return;

    const db = stateDbRef.current;

    if (forceLocal) {
      setError(null);
      if (endedTrackIdRef.current && endedTrackIdRef.current === currentTrackRef.current?.id) {
        return;
      }

      // Synchronously compute & seek to live playhead BEFORE calling play() inside user gesture
      if (db && playerRef.current) {
        const isPlayingState = db.getSync ? db.getSync('isPlaying') : db.store?.['isPlaying'];
        const roomPlaying = isPlayingState ? (typeof isPlayingState === 'object' ? Boolean(isPlayingState.status) : Boolean(isPlayingState)) : false;
        if (roomPlaying) {
          const ct = db.getSync ? db.getSync('currentTime') : db.store?.['currentTime'];
          const syncedTrack = db.getSync ? db.getSync('currentTrack') : db.store?.['currentTrack'];
          const currentPos = computeSyncedStartTime({
            track: currentTrackRef.current,
            startTime: syncedTrack?.startTime || 0,
            currentTimeState: ct,
            isPlaying: true,
          });
          if (currentPos > 0) {
            playerRef.current.seek(currentPos);
          }
        }
      }

      intendedPlayingRef.current = true;
      try {
        await playerRef.current?.play();
      } catch (e) {
        console.warn('Still blocked:', e);
      }
      return;
    }

    if (!currentTrackRef.current) {
      const activeQ = queueRef.current;
      if (activeQ.length > 0) {
        setCurrentIndex(0);
        currentIndexRef.current = 0;
        loadTrack(activeQ[0], 0, 0, true, peerIdRef.current);
      }
      return;
    }

    const newState = !intendedPlayingRef.current;
    intendedPlayingRef.current = newState;

    const isOwner = checkIsOwner();
    if (isOwner) {
      if (newState) {
        setError(null);
        try {
          await playerRef.current?.play();
        } catch (e) {}
      } else {
        playerRef.current?.pause();
      }
    } else {
      // Optimistic UI update for Admin while Host processes intent
      setIsPlaying(newState);
      isPlayingRef.current = newState;
    }

    if (db) {
      db.put('isPlaying', { status: newState, originator: peerIdRef.current }).catch(e => console.warn('Sync Failed', e));
    }
  }, [canControl, checkIsOwner, loadTrack]);

  const setIsRepeat = useCallback((repeat) => {
    if (!canControl()) return;
    const nextRep = Boolean(repeat);
    isRepeatRef.current = nextRep;
    setIsRepeatState(nextRep);
    if (stateDbRef.current) {
      stateDbRef.current.put('isRepeat', nextRep).catch(() => {});
    }
  }, [canControl]);

  const playNext = useCallback((autoPlay = true) => {
    if (!canControl()) return;

    const db = stateDbRef.current;
    const myPeerId = peerIdRef.current;
    const isOwner = checkIsOwner();

    if (isRepeatRef.current && currentTrackRef.current) {
      endedTrackIdRef.current = null;
      setHasTrackEnded(false);
      intendedPlayingRef.current = Boolean(autoPlay);
      if (playerRef.current) {
        playerRef.current.seek(0);
        if (autoPlay) {
          playerRef.current.play().catch(() => {});
        }
      }
      if (db) {
        db.put('currentTime', {
          time: 0,
          trackId: currentTrackRef.current.id,
          originator: myPeerId,
          timestamp: Date.now(),
          forceSeek: true,
        }).catch(() => {});
        if (autoPlay) {
          db.put('isPlaying', { status: true, originator: myPeerId }).catch(() => {});
        }
      }
      return;
    }

    const activeQueue = queueRef.current;
    if (activeQueue.length === 0) {
      intendedPlayingRef.current = false;
      setIsPlaying(false);
      isPlayingRef.current = false;
      return;
    }

    let activeIdx = currentIndexRef.current;
    if (currentTrackRef.current && !loadingTrackId.current && !pendingAdminPlayRef.current) {
      const actualIdx = activeQueue.findIndex(t => t.id === currentTrackRef.current.id);
      if (actualIdx !== -1) activeIdx = actualIdx;
    }

    const nextIndex = activeIdx + 1;
    if (nextIndex >= activeQueue.length) {
      const current = currentTrackRef.current;
      if (current && !isFetchingRecsRef.current) {
        isFetchingRecsRef.current = true;
        setIsLoading(true);
        getRecommendations(current)
          .then(recs => {
            if (currentTrackRef.current?.id !== current.id) return;
            if (recs && recs.length > 0) {
              const currentQ = queueRef.current;
              const existingIds = new Set(currentQ.map(t => t.id));
              const newRecs = recs.filter(t => !existingIds.has(t.id)).slice(0, 10);
              if (newRecs.length > 0) {
                const updatedQ = [...currentQ, ...newRecs];
                const updatedOrig = [...originalQueueRef.current, ...newRecs];
                queueRef.current = updatedQ;
                setQueueState(updatedQ);
                originalQueueRef.current = updatedOrig;
                setOriginalQueue(updatedOrig);
                if (db) {
                  db.put('queue', updatedQ).catch(() => {});
                  db.put('originalQueue', updatedOrig).catch(() => {});
                }
                const targetIdx = currentQ.length;
                setCurrentIndex(targetIdx);
                currentIndexRef.current = targetIdx;
                loadTrack(updatedQ[targetIdx], targetIdx, 0, autoPlay, myPeerId);
                return;
              }
            }

            setIsLoading(false);
            intendedPlayingRef.current = false;
            setIsPlaying(false);
            isPlayingRef.current = false;
            if (isOwner) playerRef.current?.pause();
            if (db) db.put('isPlaying', { status: false, originator: myPeerId }).catch(() => {});
          })
          .catch(() => {
            setIsLoading(false);
            intendedPlayingRef.current = false;
            setIsPlaying(false);
            isPlayingRef.current = false;
            if (isOwner) playerRef.current?.pause();
            if (db) db.put('isPlaying', { status: false, originator: myPeerId }).catch(() => {});
          })
          .finally(() => {
            isFetchingRecsRef.current = false;
          });
        return;
      }

      intendedPlayingRef.current = false;
      setIsPlaying(false);
      isPlayingRef.current = false;
      if (isOwner) playerRef.current?.pause();
      if (db) db.put('isPlaying', { status: false, originator: myPeerId }).catch(() => {});
      return;
    }

    setCurrentIndex(nextIndex);
    currentIndexRef.current = nextIndex;
    loadTrack(activeQueue[nextIndex], nextIndex, 0, autoPlay, myPeerId);
  }, [canControl, checkIsOwner, loadTrack]);

  useEffect(() => {
    playNextRef.current = playNext;
  }, [playNext]);

  const playPrev = useCallback(() => {
    if (!canControl()) return;
    const cTime = playerRef.current?.getCurrentTime() || 0;
    if (cTime > 3) {
      seek(0);
      return;
    }
    const activeQueue = queueRef.current;
    if (activeQueue.length === 0) return;

    let activeIdx = currentIndexRef.current;
    if (currentTrackRef.current && !loadingTrackId.current && !pendingAdminPlayRef.current) {
      const actualIdx = activeQueue.findIndex(t => t.id === currentTrackRef.current.id);
      if (actualIdx !== -1) activeIdx = actualIdx;
    }

    const prevIndex = Math.max(0, activeIdx - 1);
    setCurrentIndex(prevIndex);
    currentIndexRef.current = prevIndex;
    loadTrack(activeQueue[prevIndex], prevIndex, 0, true, peerIdRef.current);
  }, [canControl, loadTrack, seek]);

  const addToQueue = useCallback((track) => {
    if (!canControl() || !track?.id) return false;
    if (queueRef.current.some(t => t.id === track.id)) return false;

    const normalized = normalizeTrack(track);
    const newOrig = originalQueueRef.current.some(t => t.id === normalized.id)
      ? originalQueueRef.current
      : [...originalQueueRef.current, normalized];
    const newQ = [...queueRef.current, normalized];

    originalQueueRef.current = newOrig;
    setOriginalQueue(newOrig);
    queueRef.current = newQ;
    setQueueState(newQ);

    const db = stateDbRef.current;
    if (db) {
      db.put('originalQueue', newOrig).catch(e => console.warn(e));
      db.put('queue', newQ).catch(e => console.warn(e));
    }

    if (!currentTrackRef.current && queueRef.current.length === 1) {
      loadTrack(normalized, 0, 0, true, peerIdRef.current);
    }
    return true;
  }, [canControl, loadTrack]);

  const addMultipleToQueue = useCallback((tracks) => {
    if (!canControl() || !tracks || tracks.length === 0) return;

    const currentIds = new Set(queueRef.current.map(t => t.id));
    const uniqueTracks = [];
    for (const track of tracks) {
      if (track && track.id && !currentIds.has(track.id)) {
        currentIds.add(track.id);
        uniqueTracks.push(normalizeTrack(track));
      }
    }
    if (uniqueTracks.length === 0) return;

    const newOrig = [...originalQueueRef.current, ...uniqueTracks];
    const newQ = [...queueRef.current, ...uniqueTracks];

    originalQueueRef.current = newOrig;
    setOriginalQueue(newOrig);
    queueRef.current = newQ;
    setQueueState(newQ);

    const db = stateDbRef.current;
    if (db) {
      db.put('originalQueue', newOrig).catch(e => console.warn(e));
      db.put('queue', newQ).catch(e => console.warn(e));
    }

    if (!currentTrackRef.current && queueRef.current.length === uniqueTracks.length) {
      loadTrack(uniqueTracks[0], 0, 0, true, peerIdRef.current);
    }
  }, [canControl, loadTrack]);

  const removeFromQueue = useCallback((indexToRemove) => {
    if (!canControl()) return;

    const trackToRemove = queueRef.current[indexToRemove];
    const newQ = queueRef.current.filter((_, idx) => idx !== indexToRemove);
    queueRef.current = newQ;
    setQueueState(newQ);

    const db = stateDbRef.current;
    const myPeerId = peerIdRef.current;

    if (db) db.put('queue', newQ).catch(e => console.warn(e));

    if (trackToRemove) {
      const idx = originalQueueRef.current.findIndex(t => t.id === trackToRemove.id);
      if (idx !== -1) {
        const newOrigQ = originalQueueRef.current.filter((_, i) => i !== idx);
        originalQueueRef.current = newOrigQ;
        setOriginalQueue(newOrigQ);
        if (db) db.put('originalQueue', newOrigQ).catch(e => console.warn(e));
      }
    }

    if (indexToRemove < currentIndexRef.current) {
      const newIndex = currentIndexRef.current - 1;
      currentIndexRef.current = newIndex;
      setCurrentIndex(newIndex);
    } else if (indexToRemove === currentIndexRef.current) {
      if (newQ.length === 0) {
        stopPlayback();
        if (db) {
          db.put('currentTrack', null).catch(() => {});
          db.put('isPlaying', { status: false, originator: myPeerId }).catch(() => {});
          db.put('currentTime', { time: 0, trackId: null, originator: myPeerId, timestamp: Date.now(), forceSeek: true }).catch(() => {});
        }
      } else {
        const nextIdx = indexToRemove < newQ.length ? indexToRemove : newQ.length - 1;
        setCurrentIndex(nextIdx);
        currentIndexRef.current = nextIdx;
        const shouldPlayNext = intendedPlayingRef.current || isPlayingRef.current || networkIsPlayingRef.current;
        loadTrack(newQ[nextIdx], nextIdx, 0, shouldPlayNext, myPeerId);
      }
    }
  }, [canControl, loadTrack, stopPlayback]);

  const reorderQueue = useCallback((fromIndex, toIndex) => {
    if (!canControl()) return;
    const prev = queueRef.current;

    if (fromIndex < 0 || fromIndex >= prev.length || toIndex < 0 || toIndex >= prev.length || fromIndex === toIndex) {
      return;
    }

    const newQ = [...prev];
    const [movedItem] = newQ.splice(fromIndex, 1);
    newQ.splice(toIndex, 0, movedItem);

    queueRef.current = newQ;
    setQueueState(newQ);

    const db = stateDbRef.current;
    const myPeerId = peerIdRef.current;

    if (!isShuffledRef.current) {
      const orig = [...originalQueueRef.current];
      const fromOrigIdx = orig.findIndex(t => t.id === movedItem.id);
      if (fromOrigIdx !== -1) {
        orig.splice(fromOrigIdx, 1);
        const toOrigIdx = Math.min(toIndex, orig.length);
        orig.splice(toOrigIdx, 0, movedItem);
        originalQueueRef.current = orig;
        setOriginalQueue(orig);
        if (db) db.put('originalQueue', orig).catch(e => console.warn(e));
      }
    }

    let newCurrentIndex = currentIndexRef.current;
    if (currentTrackRef.current) {
      const foundIdx = newQ.findIndex(t => t.id === currentTrackRef.current.id);
      if (foundIdx !== -1) {
        newCurrentIndex = foundIdx;
      }
    } else if (currentIndexRef.current === fromIndex) {
      newCurrentIndex = toIndex;
    } else if (fromIndex < currentIndexRef.current && toIndex >= currentIndexRef.current) {
      newCurrentIndex = currentIndexRef.current - 1;
    } else if (fromIndex > currentIndexRef.current && toIndex <= currentIndexRef.current) {
      newCurrentIndex = currentIndexRef.current + 1;
    }

    setCurrentIndex(newCurrentIndex);
    currentIndexRef.current = newCurrentIndex;

    if (db) {
      db.put('queue', newQ).catch(e => console.warn('Failed to sync reordered queue:', e));
      if (currentTrackRef.current && newCurrentIndex !== -1) {
        db.put('currentTrack', {
          track: currentTrackRef.current,
          index: newCurrentIndex,
          originator: myPeerId,
          timestamp: Date.now(),
          action: 'reindex',
          autoPlay: networkIsPlayingRef.current,
        }).catch(e => console.warn(e));
      }
    }
  }, [canControl]);

  const moveQueueItem = useCallback((index, direction) => {
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    reorderQueue(index, targetIndex);
  }, [reorderQueue]);

  const setIsShuffled = useCallback((shuffle) => {
    if (!canControl()) return;
    const nextShuf = Boolean(shuffle);
    isShuffledRef.current = nextShuf;
    setIsShuffledState(nextShuf);

    const db = stateDbRef.current;
    if (db) db.put('isShuffled', nextShuf).catch(e => console.warn(e));

    if (nextShuf) {
      const prevQueue = queueRef.current;
      if (prevQueue.length <= 1) return;

      let currentIdx = currentIndexRef.current;
      if (currentTrackRef.current) {
        const actualIdx = prevQueue.findIndex(t => t.id === currentTrackRef.current.id);
        if (actualIdx !== -1) currentIdx = actualIdx;
      }

      const current = currentIdx !== -1 ? prevQueue[currentIdx] : null;
      const rest = prevQueue.filter((_, idx) => idx !== currentIdx);
      for (let i = rest.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [rest[i], rest[j]] = [rest[j], rest[i]];
      }

      const newQ = current ? [current, ...rest] : rest;
      const newIdx = current ? 0 : -1;

      setCurrentIndex(newIdx);
      currentIndexRef.current = newIdx;
      setQueueState(newQ);
      queueRef.current = newQ;

      if (db) db.put('queue', newQ).catch(e => console.warn(e));
    } else {
      const orig = originalQueueRef.current;
      setQueueState(orig);
      queueRef.current = orig;

      if (db) db.put('queue', orig).catch(e => console.warn(e));
      if (currentTrackRef.current) {
        const idx = orig.findIndex(t => t.id === currentTrackRef.current.id);
        setCurrentIndex(idx !== -1 ? idx : -1);
        currentIndexRef.current = idx !== -1 ? idx : -1;
      } else {
        setCurrentIndex(-1);
        currentIndexRef.current = -1;
      }
    }
  }, [canControl]);

  // Media Session API
  useEffect(() => {
    if ('mediaSession' in navigator && currentTrack) {
      const thumb = currentTrack.thumbnail || '/assets/Bloom.svg';
      const hdThumbnail = thumb.replace('w120-h120', 'w1080-h1080').replace('hqdefault', 'maxresdefault');

      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: currentTrack.title || 'Unknown Title',
        artist: currentTrack.author || 'Unknown Artist',
        album: 'Bloom',
        artwork: [
          { src: thumb, sizes: '96x96', type: 'image/jpeg' },
          { src: thumb, sizes: '128x128', type: 'image/jpeg' },
          { src: thumb, sizes: '192x192', type: 'image/jpeg' },
          { src: hdThumbnail, sizes: '256x256', type: 'image/jpeg' },
          { src: hdThumbnail, sizes: '384x384', type: 'image/jpeg' },
          { src: hdThumbnail, sizes: '512x512', type: 'image/jpeg' },
        ],
      });
    }
  }, [currentTrack]);

  useEffect(() => {
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
    }
  }, [isPlaying]);

  useEffect(() => {
    if ('mediaSession' in navigator) {
      const setHandler = (action, handler) => {
        try {
          navigator.mediaSession.setActionHandler(action, handler);
        } catch (e) {}
      };

      setHandler('play', () => {
        if (!isPlayingRef.current) {
          if (canControl()) togglePlay();
          else togglePlay(true);
        }
      });
      setHandler('pause', () => {
        if (isPlayingRef.current && canControl()) {
          togglePlay();
        }
      });
      setHandler('previoustrack', () => playPrev());
      setHandler('nexttrack', () => playNext(true));
      setHandler('seekbackward', (details) => {
        if (!canControl()) return;
        const offset = details?.seekOffset || 10;
        const cur = playerRef.current ? playerRef.current.getCurrentTime() : 0;
        seek(Math.max(0, cur - offset));
      });
      setHandler('seekforward', (details) => {
        if (!canControl()) return;
        const offset = details?.seekOffset || 10;
        const cur = playerRef.current ? playerRef.current.getCurrentTime() : 0;
        seek(Math.min(duration || 0, cur + offset));
      });
      setHandler('seekto', (details) => {
        if (canControl() && details.seekTime !== undefined) {
          seek(details.seekTime);
        }
      });
      setHandler('stop', () => {
        if (canControl()) {
          stopPlayback();
        }
      });
    }
  }, [togglePlay, playPrev, playNext, seek, stopPlayback, duration, canControl]);

  useEffect(() => {
    if ('mediaSession' in navigator && duration > 0) {
      const syncMediaSession = (cTime) => {
        const lastSync = mediaSessionSyncRef.current;
        const isSignificantJump = Math.abs(cTime - lastSync.time) > 5;
        const stateChanged = lastSync.isPlaying !== isPlaying || lastSync.duration !== duration;

        if (isSignificantJump || stateChanged) {
          try {
            navigator.mediaSession.setPositionState({
              duration: Math.max(0, duration),
              playbackRate: 1,
              position: Math.max(0, Math.min(cTime, duration)),
            });
          } catch (e) {}
          mediaSessionSyncRef.current = { time: cTime, isPlaying, duration };
        }
      };

      if (playerRef.current) {
        playerRef.current.addTimeListener(syncMediaSession);
        syncMediaSession(playerRef.current.getCurrentTime());
        return () => {
          if (playerRef.current) playerRef.current.removeTimeListener(syncMediaSession);
        };
      }
    }
  }, [isPlaying, duration]);

  const playNotification = useCallback((url) => {
    if (playerRef.current?.playNotification) {
      playerRef.current.playNotification(url);
    }
  }, []);

  const canControlVal = canControlPlayback(peerRoles?.[peerId], { isHost, status });

  const value = React.useMemo(() => ({
    isPlaying,
    isLoading,
    currentTrack,
    queue,
    originalQueue,
    addToQueue,
    addMultipleToQueue,
    removeFromQueue,
    clearQueue,
    reorderQueue,
    moveQueueItem,
    currentIndex,
    setCurrentIndex,
    duration,
    loadTrack,
    togglePlay,
    stopPlayback,
    seek,
    volume,
    setVolume,
    isShuffled,
    setIsShuffled,
    isRepeat,
    setIsRepeat,
    playNext,
    playPrev,
    error,
    setError,
    isExpanded,
    setIsExpanded,
    playerRef,
    networkIsPlaying,
    soundMode,
    setSoundMode,
    canControl: canControlVal,
    playNotification,
    hasTrackEnded,
  }), [
    isPlaying, isLoading, currentTrack, queue, originalQueue,
    addToQueue, addMultipleToQueue, removeFromQueue, clearQueue, reorderQueue, moveQueueItem,
    currentIndex, duration, loadTrack, togglePlay, stopPlayback, seek,
    volume, setVolume, isShuffled, setIsShuffled, isRepeat, setIsRepeat,
    playNext, playPrev, error, isExpanded, networkIsPlaying, soundMode, setSoundMode,
    canControlVal, playNotification, hasTrackEnded,
  ]);

  return (
    <PlaybackContext.Provider value={value}>
      {children}
    </PlaybackContext.Provider>
  );
};

export const usePlayback = () => useContext(PlaybackContext);
