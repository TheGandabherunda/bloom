/* eslint-disable react-hooks/exhaustive-deps, no-empty, no-unused-vars */  
import React, { useEffect, useState, useCallback, useRef } from 'react';
import { useOrbit } from '../context/OrbitContext';
import { usePlayback } from '../context/PlaybackContext';
import Search from './Search';
import Player from './Player';
import Sidebar from './Sidebar';
import { getRecommendations, getTopVideos, getTrendingByLocation } from '../services/musicApi';
import { extractDominantColors, extractPrimaryColor } from '../utils/colorExtractor';
import TrackCard from './TrackCard';
import { AppInitSkeleton, TrackGridSkeleton } from './Skeleton';
import EditPartyNameModal from './EditPartyNameModal';

const copyToClipboard = async (text) => {
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {}
  try {
    const textArea = document.createElement("textarea");
    textArea.value = text;
    textArea.style.position = "fixed";
    textArea.style.left = "-999999px";
    textArea.style.top = "-999999px";
    textArea.setAttribute("readonly", "");
    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();
    const successful = document.execCommand("copy");
    document.body.removeChild(textArea);
    if (successful) return true;
  } catch (err) {
    console.error("Fallback clipboard copy failed:", err);
  }
  return false;
};
const Layout = ({ config, onLeave, onMinimize }) => {
  const { initP2P, stopP2P, status, peerId, peerRoles, isHost, hostId, getConnectedRelays, deleteRoom } = useOrbit();
  const { isPlaying, currentTrack, setIsExpanded, loadTrack, addToQueue, stopPlayback, error, togglePlay, networkIsPlaying, isLoading, playerRef, canControl, hasTrackEnded } = usePlayback();
  const [showSearch, setShowSearch] = useState(false);
  const [overlayDismissed, setOverlayDismissed] = useState(false);
  const isHostUser = Boolean(config?.isHost || isHost || (peerId && peerRoles?.[peerId] === 'owner'));
  const [searchQuery, setSearchQuery] = useState('');
  const [activeMobileView, setActiveMobileView] = useState('home');
  const [activeSidebarTab, setActiveSidebarTab] = useState('queue');
  const [showSkeleton, setShowSkeleton] = useState(true);
  const [showEndConfirm, setShowEndConfirm] = useState(false);
  const [showEditPartyName, setShowEditPartyName] = useState(false);
  const [trendingTracks, setTrendingTracks] = useState([]);
  const [loadingTrending, setLoadingTrending] = useState(true);

  useEffect(() => {
    let isMounted = true;
    getTrendingByLocation().then(tracks => {
      if (isMounted) {
        setTrendingTracks(tracks);
        setLoadingTrending(false);
      }
    });
    return () => { isMounted = false; };
  }, []);

  useEffect(() => {
    if (status === 'connected') {
      const timer = setTimeout(() => {
        setShowSkeleton(false);
      }, 1500);
      return () => clearTimeout(timer);
    } else {
      setShowSkeleton(true);
    }
  }, [status]);

  useEffect(() => {
    if (!config) return;
    initP2P(config.roomId, config.displayName, config.isHost, config.hostId, config.nostrPk, config.nostrSk, config.isPublic, config.relays, config.roomName);
  }, [config, initP2P]);

  // Clean up and halt audio playback when Layout unmounts
  useEffect(() => {
    return () => {
      stopPlayback();
      window.dispatchEvent(new CustomEvent('bloom:stop-playback'));
    };
  }, [stopPlayback]);

  useEffect(() => {
    const actualHost = isHostUser ? peerId : (hostId || config?.hostId);
    if (actualHost && config?.roomId) {
      const existingQuery = window.location.hash.split('?')[1] || '';
      const params = new URLSearchParams(existingQuery);
      params.set('host', actualHost);
      if (config?.invitedRelays?.length > 0 && !params.has('r')) {
        params.set('r', config.invitedRelays.map(r => r.replace('wss://', '').replace('ws://', '')).join(','));
      }
      const nextHash = `#${config.roomId}?${params.toString()}`;
      if (window.location.hash !== nextHash) {
        window.history.replaceState(null, '', nextHash);
      }
    }
  }, [config, peerId, isHostUser, hostId]);

  // Auto-hide search and extract colors when a track is played
  useEffect(() => {
    if (currentTrack) {
      setShowSearch(false);
      
      const root = document.documentElement;
      // Clear old colors immediately for a smooth transition to neutral before the new colors load
      root.style.setProperty('--color-1', 'rgb(30, 30, 30)');
      root.style.setProperty('--color-2', 'rgb(40, 40, 40)');
      root.style.setProperty('--color-3', 'rgb(20, 20, 20)');
      root.style.setProperty('--color-4', 'rgb(50, 50, 50)');
      root.style.setProperty('--color-primary', 'rgb(100, 100, 100)');
      root.style.setProperty('--color-primary-rgb', '100 100 100');
      
      // Extract and apply colors
      if (currentTrack.thumbnail) {
        // Ambient background blobs
        extractDominantColors(currentTrack.thumbnail)
          .then(colors => {
            if (colors && colors.rawRgbStrings && colors.rawRgbStrings.length >= 4) {
               root.style.setProperty('--color-1', `rgb(${colors.rawRgbStrings[0].split(' ').join(', ')})`);
               root.style.setProperty('--color-2', `rgb(${colors.rawRgbStrings[1].split(' ').join(', ')})`);
               root.style.setProperty('--color-3', `rgb(${colors.rawRgbStrings[2].split(' ').join(', ')})`);
               root.style.setProperty('--color-4', `rgb(${colors.rawRgbStrings[3].split(' ').join(', ')})`);
            }
          })
          .catch(e => console.error('Dominant color extraction failed:', e));

        // Vibrant UI primary color
        extractPrimaryColor(currentTrack.thumbnail)
          .then(color => {
            if (color) {
              // Extract just the RGB numbers from "rgb(R, G, B)"
              const m = color.match(/\d+/g);
              if (m && m.length >= 3) {
                 const rgbStr = `${m[0]} ${m[1]} ${m[2]}`;
                 root.style.setProperty('--color-primary-rgb', rgbStr);
                 root.style.setProperty('--color-primary-light-rgb', rgbStr);
                 root.style.setProperty('--color-primary-dark-rgb', rgbStr);
              }
              root.style.setProperty('--color-primary', color);
            }
          })
          .catch(e => console.error('Primary color extraction failed:', e));
      }
    }
  }, [currentTrack]);

  useEffect(() => {
    if (isPlaying) {
      setOverlayDismissed(false);
    }
  }, [isPlaying]);

  useEffect(() => {
    setOverlayDismissed(false);
  }, [currentTrack?.id, config?.roomId]);


  const [roomName, setRoomName] = useState(
    config.roomName && !config.roomName.startsWith('bloom-')
      ? config.roomName
      : (config.roomId && !config.roomId.startsWith('bloom-') ? config.roomId : 'Bloom Party')
  );
  const { stateDb } = useOrbit();

  useEffect(() => {
    if (config.roomName && !config.roomName.startsWith('bloom-')) {
      setRoomName(config.roomName);
    }
  }, [config.roomName]);

  useEffect(() => {
    if (!stateDb) return;

    if (config.isHost && config.roomName) {
      stateDb.put('roomName', config.roomName);
    }

    const handleUpdate = (e) => {
      const payload = e.detail || e.payload;
      if (payload && payload.key === 'roomName' && payload.value && !payload.value.startsWith('bloom-')) {
        setRoomName(payload.value);
      }
    };

    if (stateDb.events?.on) {
      stateDb.events.on('update', handleUpdate);
    }
    window.addEventListener('orbit:state:update', handleUpdate);

    stateDb.get('roomName').then(val => {
      if (val && typeof val === 'string' && !val.startsWith('bloom-')) {
        setRoomName(val);
      }
    });

    return () => {
      if (stateDb.events?.off) {
        stateDb.events.off('update', handleUpdate);
      }
      window.removeEventListener('orbit:state:update', handleUpdate);
    };
  }, [stateDb, config.isHost, config.roomName]);

  return (
    <div className={`h-[100dvh] w-screen overflow-hidden flex flex-col antialiased ${isPlaying ? 'ambient-playing' : ''} relative`}>
      {showSkeleton && (
        <AppInitSkeleton status={status} />
      )}

      {/* Ambient Background — hidden until a track plays */}
      <div id="ambient-layer" className="fixed inset-0 z-0 pointer-events-none overflow-hidden bg-black">
        <div
          id="ambient-blobs"
          className="absolute inset-0 w-full h-full mix-blend-screen transition-opacity duration-[2000ms]"
          style={{
            opacity: currentTrack ? 0.55 : 0,
            filter: typeof window !== 'undefined' && window.innerWidth < 768 ? 'saturate(150%)' : 'blur(40px) saturate(150%)',
            transform: 'translateZ(0)',
          }}
        >
          <div className="blob blob-1"></div>
          <div className="blob blob-2"></div>
          <div className="blob blob-3"></div>
          <div className="blob blob-4"></div>
        </div>
      </div>

      <div className={`flex-1 flex flex-col lg:flex-row overflow-hidden relative w-full h-full lg:pb-0 z-10 ${activeMobileView === 'chat' ? 'pb-[calc(60px+env(safe-area-inset-bottom,0px))]' : 'pb-[calc(137px+env(safe-area-inset-bottom,0px))]'}`}>
        <main className={`w-full h-full flex-1 flex flex-col bg-transparent min-w-0 relative overflow-hidden ${activeMobileView !== 'home' ? 'hidden lg:flex' : 'flex'}`}>
          {/* Header */}
          <header className="bg-black/40 backdrop-blur-xl p-3 lg:p-4 pt-[calc(0.75rem+env(safe-area-inset-top,0px))] shadow-sm flex items-center justify-between border-b border-white/10 shrink-0 z-40 relative">
            <div className="flex items-center gap-3 min-w-0">
              <button
                onClick={onMinimize}
                title="Back to Lobby"
                className="text-white/40 hover:text-white transition-colors flex items-center justify-center p-1 -ml-1 rounded-sm hover:bg-white/10 focus:outline-none shrink-0"
              >
                <span className="material-symbols-rounded text-[26px]">keyboard_arrow_down</span>
              </button>

              <div className="flex items-center gap-2.5 min-w-0">
                <h2 className="font-bold text-white tracking-wide text-lg lg:text-xl shrink-0">
                  Bloom
                </h2>
                <span className="text-white/30 font-bold select-none leading-none shrink-0">•</span>
                {canControl ? (
                  <button
                    type="button"
                    onClick={() => setShowEditPartyName(true)}
                    title="Click to change party name"
                    className="font-bold tracking-wide text-white/70 hover:text-white text-lg lg:text-xl truncate max-w-[130px] sm:max-w-[220px] lg:max-w-[320px] px-1.5 py-0.5 -mx-1.5 -my-0.5 rounded-sm hover:bg-white/10 transition-colors cursor-pointer text-left focus:outline-none"
                  >
                    {roomName && !roomName.startsWith('bloom-') ? roomName : 'Bloom Party'}
                  </button>
                ) : (
                  <span
                    title={roomName && !roomName.startsWith('bloom-') ? roomName : 'Bloom Party'}
                    className="font-bold tracking-wide text-white/70 text-lg lg:text-xl truncate max-w-[130px] sm:max-w-[220px] lg:max-w-[320px] px-1.5 py-0.5 -mx-1.5 -my-0.5 text-left select-none"
                  >
                    {roomName && !roomName.startsWith('bloom-') ? roomName : 'Bloom Party'}
                  </span>
                )}
              </div>

              <button
                title="Copy invite link"
                onClick={async () => {
                  let inviteLink = window.location.href;
                  try {
                    const connectedRelays = getConnectedRelays?.() || [];
                    const activeRelays = connectedRelays.length > 0
                      ? connectedRelays
                      : (config?.relays?.length > 0 ? config.relays : ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net']);
                    
                    const url = new URL(window.location.href);
                    const [hashPath] = url.hash.substring(1).split('?');
                    const targetRoom = config?.roomId || hashPath || 'bloom';
                    const params = new URLSearchParams();
                    
                    if (activeRelays.length > 0) {
                      const rString = activeRelays.map(r => r.replace('wss://', '').replace('ws://', '')).join(',');
                      params.set('r', rString);
                    }
                    const actualHost = isHostUser ? peerId : (hostId || config?.hostId || '');
                    if (actualHost) params.set('host', actualHost);
                    const activePartyName = roomName && !roomName.startsWith('bloom-') ? roomName : (config?.roomName && !config.roomName.startsWith('bloom-') ? config.roomName : '');
                    if (activePartyName) params.set('name', activePartyName);
                    
                    inviteLink = `${url.origin}${url.pathname}#${targetRoom}?${params.toString()}`;
                  } catch (e) {
                    console.warn('[InviteLink] Error building link:', e);
                  }
                  
                  const copied = await copyToClipboard(inviteLink);
                  if (copied) {
                    window.dispatchEvent(new CustomEvent('bloom:notify', {
                      detail: { text: 'Invite link copied to clipboard', type: 'system', sender: 'System' }
                    }));
                  } else {
                    window.dispatchEvent(new CustomEvent('bloom:notify', {
                      detail: { text: 'Failed to copy invite link', type: 'system', sender: 'System' }
                    }));
                  }
                }}
                className="text-white/30 hover:text-[var(--color-primary)] transition-colors flex items-center justify-center p-1 rounded-sm hover:bg-white/10 focus:outline-none shrink-0"
              >
                <span className="material-symbols-rounded text-[22px] leading-none">link</span>
              </button>
            </div>

            <div className="flex-1 max-w-xl mx-8 hidden lg:block">
              <div className="w-full max-w-md relative group z-[50]">
                <span className="material-symbols-rounded absolute left-4 top-1/2 -translate-y-1/2 text-white/30 group-focus-within:text-[var(--color-primary)] transition-colors">search</span>
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setIsExpanded(false);
                  }}
                  onFocus={() => {
                    setShowSearch(true);
                    setIsExpanded(false);
                  }}
                  placeholder="Search tracks, albums, videos..."
                  className="w-full h-11 bg-white/[0.06] border border-white/10 rounded-full pl-12 pr-10 text-white focus:outline-none focus:border-[var(--color-primary)] focus:ring-1 focus:ring-[var(--color-primary)]/40 transition-all shadow-inner"
                />
                {showSearch && (
                  <button 
                    onClick={() => { setShowSearch(false); setSearchQuery(''); }}
                    className="absolute right-3 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center rounded-full hover:bg-white/10 text-white/40 transition-colors"
                  >
                    <span className="material-symbols-rounded text-sm">close</span>
                  </button>
                )}
              </div>
            </div>

            <div className="flex items-center justify-end min-w-[120px]">
              <button
                title={isHostUser ? "End Party" : "Leave Party"}
                onClick={() => setShowEndConfirm(true)}
                className="text-white/30 hover:text-red-500 transition-colors flex items-center justify-center"
              >
                <span className="material-symbols-rounded text-[26px] leading-none">logout</span>
              </button>
            </div>
          </header>

          {/* Mobile Search Bar (Below Header) */}
          <div className="lg:hidden p-3 bg-black/20 border-b border-white/5 relative z-30 shrink-0">
            <div className="w-full relative group">
              <span className="material-symbols-rounded absolute left-4 top-1/2 -translate-y-1/2 text-white/30 group-focus-within:text-[var(--color-primary)] transition-colors">search</span>
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setIsExpanded(false);
                }}
                onFocus={() => {
                  setShowSearch(true);
                  setIsExpanded(false);
                }}
                placeholder="Search tracks, albums, videos..."
                className="w-full h-11 bg-white/[0.06] border border-white/10 rounded-full pl-12 pr-10 text-white focus:outline-none focus:border-[var(--color-primary)] focus:ring-1 focus:ring-[var(--color-primary)]/40 transition-all shadow-inner"
              />
              {showSearch && (
                <button 
                  onClick={() => { setShowSearch(false); setSearchQuery(''); }}
                  className="absolute right-3 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center rounded-full hover:bg-white/10 text-white/40 transition-colors"
                >
                  <span className="material-symbols-rounded text-sm">close</span>
                </button>
              )}
            </div>
          </div>

          <div className="flex-1 relative w-full flex flex-col min-h-0">
             {showSearch ? (
               <Search query={searchQuery} onClose={() => { setShowSearch(false); setSearchQuery(''); }} />
             ) : (
               <div className="flex-1 overflow-y-auto p-6 pb-12 flex flex-col gap-8">
                  {!currentTrack ? (
                    <div className="w-full flex flex-col animate-in fade-in slide-in-from-bottom-4 duration-700">
                      {loadingTrending ? (
                        <div className="w-full">
                          <div className="h-4 w-40 shimmer rounded-lg mb-6" />
                          <TrackGridSkeleton count={5} />
                        </div>
                      ) : (
                        <div>
                          <HomeSection 
                            title="Discover Top Hits" 
                            items={trendingTracks} 
                            onItemClick={canControl ? (track) => loadTrack(track, -1) : undefined} 
                            addToQueue={canControl ? addToQueue : undefined} 
                          />
                        </div>
                      )}
                    </div>
                  ) : (
                    <>
                      <RecommendationsFeed track={currentTrack} />
                      <div>
                        {loadingTrending ? (
                          <div className="w-full">
                            <div className="h-4 w-40 shimmer rounded-lg mb-6" />
                            <TrackGridSkeleton count={5} />
                          </div>
                        ) : (
                          <div>
                            <HomeSection 
                              title="Discover Top Hits" 
                              items={trendingTracks} 
                              onItemClick={canControl ? (track) => loadTrack(track, -1) : undefined} 
                              addToQueue={canControl ? addToQueue : undefined} 
                            />
                          </div>
                        )}
                      </div>
                    </>
                  )}
               </div>
             )}

           </div>
        </main>
        
        <Player activeMobileView={activeMobileView} />

        <Sidebar 
          activeTab={activeSidebarTab} 
          setActiveTab={setActiveSidebarTab} 
          className={activeMobileView !== 'home' ? 'flex' : 'hidden lg:flex'} 
        />
        
        {/* Bottom Navigation for Mobile */}
        <div className="lg:hidden fixed bottom-0 left-0 right-0 h-[calc(60px+env(safe-area-inset-bottom,0px))] pb-[env(safe-area-inset-bottom,0px))] bg-black/80 backdrop-blur-3xl border-t border-white/10 z-[100] flex items-center justify-around px-2">
          <button 
            onClick={() => { setActiveMobileView('home'); setIsExpanded(false); }} 
            className={`flex flex-col items-center justify-center w-16 h-full transition-colors ${activeMobileView === 'home' ? 'text-[var(--color-primary)]' : 'text-white/40 hover:text-white/70'}`}
          >
            <span className="material-symbols-rounded text-[24px]">home</span>
            <span className="text-[9px] font-bold tracking-widest mt-1">HOME</span>
          </button>
          <button 
            onClick={() => { setActiveMobileView('queue'); setActiveSidebarTab('queue'); setIsExpanded(false); }} 
            className={`flex flex-col items-center justify-center w-16 h-full transition-colors ${activeMobileView === 'queue' ? 'text-[var(--color-primary)]' : 'text-white/40 hover:text-white/70'}`}
          >
            <span className="material-symbols-rounded text-[24px]">queue_music</span>
            <span className="text-[9px] font-bold tracking-widest mt-1">QUEUE</span>
          </button>
          <button 
            onClick={() => { setActiveMobileView('chat'); setActiveSidebarTab('chat'); setIsExpanded(false); }} 
            className={`flex flex-col items-center justify-center w-16 h-full transition-colors ${activeMobileView === 'chat' ? 'text-[var(--color-primary)]' : 'text-white/40 hover:text-white/70'}`}
          >
            <span className="material-symbols-rounded text-[24px]">chat</span>
            <span className="text-[9px] font-bold tracking-widest mt-1">CHAT</span>
          </button>
          <button 
            onClick={() => { setActiveMobileView('peers'); setActiveSidebarTab('peers'); setIsExpanded(false); }} 
            className={`flex flex-col items-center justify-center w-16 h-full transition-colors ${activeMobileView === 'peers' ? 'text-[var(--color-primary)]' : 'text-white/40 hover:text-white/70'}`}
          >
            <span className="material-symbols-rounded text-[24px]">people</span>
            <span className="text-[9px] font-bold tracking-widest mt-1">PEERS</span>
          </button>
        </div>
      </div>
      
      {/* End/Leave Party Confirmation Modal */}
      {showEndConfirm && (
        <div 
          className="fixed inset-0 bg-black/30 backdrop-blur-sm z-[300] flex flex-col justify-end md:justify-center items-center p-4 sm:p-6 pb-6 md:pb-6"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowEndConfirm(false);
          }}
        >
          <div 
            className="w-full max-w-[420px] bg-[#0a0a0a] rounded-[32px] p-8 shadow-2xl relative"
            style={{ animation: 'slideUpModal 0.4s cubic-bezier(0.16, 1, 0.3, 1) forwards' }}
          >
            <div className="absolute top-3 left-1/2 -translate-x-1/2 w-12 h-1.5 bg-white/10 rounded-full md:hidden"></div>
            
            <button 
              type="button"
              onClick={() => setShowEndConfirm(false)}
              className="absolute top-4 right-4 w-8 h-8 flex items-center justify-center rounded-full bg-white/5 hover:bg-white/10 text-white/50 hover:text-white transition-colors z-10"
            >
              <span className="material-symbols-rounded text-[20px]">close</span>
            </button>

            <div className="mt-2 mb-8 text-center px-4">
              <h3 className="text-3xl text-white font-serif" style={{ fontFamily: '"Gloock", serif', fontWeight: 400 }}>{isHostUser ? 'End Party?' : 'Leave Party?'}</h3>
              <p className="text-white/40 text-sm mt-3 leading-relaxed">
                Are you sure you want to {isHostUser ? 'end' : 'leave'} the <strong className="text-white/80">{roomName}</strong> party?
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <button 
                onClick={() => setShowEndConfirm(false)}
                className="flex items-center justify-center p-4 bg-white/[0.03] hover:bg-white/[0.06] rounded-full text-white font-bold transition-colors h-[48px]"
              >
                Cancel
              </button>
              <button 
                onClick={async () => {
                  setShowEndConfirm(false);
                  stopPlayback();
                  window.dispatchEvent(new CustomEvent('bloom:stop-playback'));
                  if (isHostUser) {
                    await deleteRoom();
                  }
                  await stopP2P();
                  if (onLeave) onLeave();
                }}
                className="flex items-center justify-center p-4 bg-red-500 hover:bg-red-600 text-white font-bold rounded-full transition-colors h-[48px]"
              >
                {isHostUser ? 'End Party' : 'Leave'}
              </button>
            </div>
          </div>
          <style>{`
            @keyframes slideUpModal {
              0% { opacity: 0; transform: translateY(40px) scale(0.96); }
              100% { opacity: 1; transform: translateY(0) scale(1); }
            }
          `}</style>
        </div>
      )}

      {/* Autoplay Blocked Overlay */}
      {(error === 'autoplay-interact-blocked' || (networkIsPlaying && !isPlaying && !isLoading && currentTrack && !overlayDismissed && !hasTrackEnded)) && (
        <div 
          className="fixed inset-0 bg-black/70 backdrop-blur-2xl z-[9999] flex flex-col items-center justify-center p-6 animate-in fade-in duration-300 cursor-pointer"
          onClick={() => {
            setOverlayDismissed(true);
            togglePlay(true);
          }}
        >
          <div className="flex flex-col items-center text-center max-w-sm w-full">
            <p className="text-white/70 text-sm mb-8 leading-relaxed">
              The party is already playing. Tap anywhere to sync audio.
            </p>
            <button className="bg-white hover:bg-white/90 text-black px-8 py-3.5 rounded-full font-semibold text-base transition-all hover:scale-105 active:scale-95 shadow-xl">
              Start listening
            </button>
          </div>
        </div>
      )}

      <EditPartyNameModal
        isOpen={showEditPartyName}
        onClose={() => setShowEditPartyName(false)}
        currentPartyName={roomName && !roomName.startsWith('bloom-') ? roomName : 'Bloom Party'}
        onSave={(newName) => setRoomName(newName)}
      />
    </div>
  );
};


const RecommendationsFeed = ({ track }) => {
  const [recs, setRecs] = useState([]);
  const [loading, setLoading] = useState(true);
  const { loadTrack, addToQueue, canControl } = usePlayback();

  useEffect(() => {
    setLoading(true);
    setRecs([]);
    const fetch = async () => {
      try {
        const data = await getRecommendations(track);
        setRecs(data);
      } catch (e) {
        // Fallback or silent fail
      } finally {
        setLoading(false);
      }
    };
    fetch();
  }, [track.id]);

  if (loading) return (
    <div className="space-y-6 animate-in fade-in duration-300">
      <div className="h-4 w-56 shimmer rounded-lg" />
      <TrackGridSkeleton count={10} />
    </div>
  );

  if (recs.length === 0) return null;

  return (
    <div className="w-full">
      <HomeSection 
        title={`More like ${track.title}`} 
        items={recs} 
        onItemClick={canControl ? loadTrack : undefined} 
        addToQueue={canControl ? addToQueue : undefined} 
      />
    </div>
  );
};

const HomeSection = ({ title, icon, items, onItemClick, addToQueue }) => {
  const scrollRef = useRef(null);
  const [showLeft, setShowLeft] = useState(false);
  const [showRight, setShowRight] = useState(true);
  const [selectedLanguage, setSelectedLanguage] = useState('All');

  // Compute unique languages (capitalize first letter)
  const languages = Array.from(new Set(items.map(item => item.language).filter(l => l && l !== 'unknown')))
    .map(l => l.charAt(0).toUpperCase() + l.slice(1));
  
  const showFilters = languages.length > 1;

  const filteredItems = selectedLanguage === 'All' 
    ? items 
    : items.filter(item => item.language?.toLowerCase() === selectedLanguage.toLowerCase());

  const handleScroll = () => {
    if (!scrollRef.current) return;
    const { scrollLeft, scrollWidth, clientWidth } = scrollRef.current;
    setShowLeft(scrollLeft > 0);
    setShowRight(Math.ceil(scrollLeft + clientWidth) < scrollWidth);
  };

  useEffect(() => {
    handleScroll();
  }, [filteredItems]);

  const scrollLeft = () => {
    if (scrollRef.current) scrollRef.current.scrollBy({ left: -(scrollRef.current.clientWidth + 24), behavior: 'smooth' });
  };

  const scrollRight = () => {
    if (scrollRef.current) scrollRef.current.scrollBy({ left: (scrollRef.current.clientWidth + 24), behavior: 'smooth' });
  };

  return (
    <section className="relative w-full animate-in fade-in slide-in-from-bottom-4 duration-700">
      <div className="flex items-center justify-between mb-6 pr-2">
        <h3 className="text-3xl text-white/90 flex items-center gap-3 font-serif" style={{ fontFamily: '"Gloock", serif', fontWeight: 400 }}>
          {icon && <span className="material-symbols-rounded text-[var(--color-primary)] text-[28px]">{icon}</span>}
          {title}
        </h3>
        
        {/* Navigation Arrows in Heading Row */}
        {filteredItems.length > 5 && (
          <div className="flex items-center gap-2">
            <button 
              onClick={scrollLeft}
              disabled={!showLeft}
              className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 flex items-center justify-center text-white/50 hover:text-white disabled:opacity-30 disabled:hover:bg-white/5 transition-colors"
            >
              <span className="material-symbols-rounded text-[20px]">chevron_left</span>
            </button>
            <button 
              onClick={scrollRight}
              disabled={!showRight}
              className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 flex items-center justify-center text-white/50 hover:text-white disabled:opacity-30 disabled:hover:bg-white/5 transition-colors"
            >
              <span className="material-symbols-rounded text-[20px]">chevron_right</span>
            </button>
          </div>
        )}
      </div>

      {showFilters && (
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar mb-6 pb-2 -mt-2">
          <button
            onClick={() => setSelectedLanguage('All')}
            className={`px-4 py-1.5 rounded-full text-sm font-medium whitespace-nowrap transition-colors ${
              selectedLanguage === 'All' 
                ? 'bg-white text-black' 
                : 'bg-white/10 text-white hover:bg-white/20'
            }`}
          >
            All
          </button>
          {languages.map(lang => (
            <button
              key={lang}
              onClick={() => setSelectedLanguage(lang)}
              className={`px-4 py-1.5 rounded-full text-sm font-medium whitespace-nowrap transition-colors ${
                selectedLanguage === lang 
                  ? 'bg-white text-black' 
                  : 'bg-white/10 text-white hover:bg-white/20'
              }`}
            >
              {lang}
            </button>
          ))}
        </div>
      )}

      <div className="relative w-full">
        <div 
          ref={scrollRef}
          onScroll={handleScroll}
          className="grid grid-rows-2 grid-flow-col gap-6 overflow-x-auto no-scrollbar snap-x snap-proximity pb-4
                     auto-cols-[calc(50%-0.75rem)] 
                     sm:auto-cols-[calc(33.333333%-1rem)] 
                     xl:auto-cols-[calc(25%-1.125rem)] 
                     2xl:auto-cols-[calc(20%-1.2rem)]"
        >
          {filteredItems.map(track => (
            <div key={track.id} className="snap-start h-full">
              <TrackCard track={track} addToQueue={addToQueue} onClick={onItemClick ? () => onItemClick(track) : undefined} />
            </div>
          ))}
        </div>
        
      </div>
    </section>
  );
};

export default Layout;
