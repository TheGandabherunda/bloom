/* eslint-disable no-empty */
import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useOrbit } from '../context/OrbitContext';
import { getPeerColor } from '../utils/peerColors';
import { ROLES, getPeerManagementPermissions, normalizeBannedList } from '../utils/p2pProtocol';
import EditNameModal from './EditNameModal';

const PeersList = () => {
  const { peers, peerId, peerNames, peerRoles, stateDb, chatDb, status, isHost } = useOrbit();
  const [loading, setLoading] = useState(true);
  const [kickConfirmPeer, setKickConfirmPeer] = useState(null);
  const [showEditName, setShowEditName] = useState(false);
  const [openMenuPeerId, setOpenMenuPeerId] = useState(null);
  const menuContainerRef = useRef(null);

  useEffect(() => {
    const timer = setTimeout(() => setLoading(false), 800);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!openMenuPeerId) return;
    const handleOutsideClick = (e) => {
      if (menuContainerRef.current && !menuContainerRef.current.contains(e.target)) {
        setOpenMenuPeerId(null);
      }
    };
    const handleEsc = (e) => {
      if (e.key === 'Escape') setOpenMenuPeerId(null);
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('touchstart', handleOutsideClick);
    window.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('touchstart', handleOutsideClick);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [openMenuPeerId]);

  const handleMakeAdmin = async (targetId) => {
    setOpenMenuPeerId(null);
    if (!stateDb) return;
    await stateDb.put(`peer_role_${targetId}`, ROLES.ADMIN);
  };

  const handleRemoveAdmin = async (targetId) => {
    setOpenMenuPeerId(null);
    if (!stateDb) return;
    await stateDb.put(`peer_role_${targetId}`, ROLES.PEER);
  };

  const handleKick = async (targetId) => {
    setOpenMenuPeerId(null);
    if (!stateDb) return;
    const targetName = peerNames?.[targetId] || 'User';

    // Update banned list cleanly; Host automatically clears peer_name_* and peer_role_*
    const prevBanned = stateDb.getSync ? stateDb.getSync('banned') : stateDb.store?.['banned'];
    const currentBannedList = normalizeBannedList(prevBanned);
    const updatedBanned = [...new Set([...currentBannedList, targetId])];

    await stateDb.put('banned', updatedBanned);

    const systemMsg = {
      id: `sys-kick-${targetId}-${Date.now()}`,
      text: `${targetName} was kicked from the party`,
      type: 'system',
      sender: 'System',
      timestamp: Date.now(),
      peerId: targetId,
    };

    window.dispatchEvent(new CustomEvent('bloom:chat-message', { detail: systemMsg }));
    if (chatDb?.add) {
      try {
        await chatDb.add(systemMsg);
      } catch (e) {}
    }
  };

  const rawBanned = stateDb?.getSync ? stateDb.getSync('banned') : stateDb?.store?.['banned'];
  const bannedList = normalizeBannedList(rawBanned);
  const allPeers = [...new Set([peerId, ...peers])]
    .filter(Boolean)
    .filter(p => !bannedList.includes(p) && (peerNames?.[p] || p === peerId));

  const isOwner = Boolean(isHost || peerRoles?.[peerId] === ROLES.OWNER);
  const actorRole = isOwner ? ROLES.OWNER : (peerRoles?.[peerId] || ROLES.PEER);

  if (loading || status === 'initializing') {
    return (
      <div className="flex-1 p-4 space-y-4">
        {[...Array(5)].map((_, i) => (
          <div key={i} className="h-6 bg-white/5 rounded-md w-full animate-pulse"></div>
        ))}
      </div>
    );
  }

  return (
    <>
      <div className="flex-1 overflow-y-auto p-4 pb-12 space-y-2 no-scrollbar">
        {allPeers.map(p => {
          const name = peerNames?.[p] || (p === peerId ? localStorage.getItem('bloom_name') : 'Unknown');
          const role = (p === peerId && isHost) ? ROLES.OWNER : (peerRoles?.[p] || ROLES.PEER);
          const color = getPeerColor(p);
          const perms = getPeerManagementPermissions(actorRole, role, peerId, p);
          const isMenuOpen = openMenuPeerId === p;

          return (
            <div key={p} className="flex items-center justify-between group h-8">
              <div className="flex items-center gap-2 min-w-0">
                {p === peerId ? (
                  <button
                    type="button"
                    onClick={() => setShowEditName(true)}
                    title="Click to change name"
                    className="font-medium px-1.5 py-0.5 -mx-1.5 -my-0.5 rounded-sm hover:bg-white/10 transition-colors cursor-pointer text-left focus:outline-none truncate"
                    style={{ color }}
                  >
                    {name}
                  </button>
                ) : (
                  <span className="font-medium truncate" style={{ color }}>{name}</span>
                )}
                {role === ROLES.OWNER && (
                  <div className="bg-purple-600 px-2 py-0.5 rounded-full flex items-center justify-center shrink-0" title="Owner">
                    <span className="material-symbols-rounded text-[14px] text-white" style={{ fontVariationSettings: "'FILL' 1" }}>crown</span>
                  </div>
                )}
                {role === ROLES.ADMIN && (
                  <div className="bg-yellow-500 px-2 py-0.5 rounded-full flex items-center justify-center shrink-0" title="Admin">
                    <span className="material-symbols-rounded text-[14px] text-white" style={{ fontVariationSettings: "'FILL' 1" }}>award_star</span>
                  </div>
                )}
                {p === peerId && <span className="text-[10px] text-white/30 uppercase tracking-widest shrink-0">(You)</span>}
              </div>

              {perms.canManage && peers.includes(p) && (
                <div
                  ref={isMenuOpen ? menuContainerRef : null}
                  className={`relative transition-opacity ${isMenuOpen ? 'opacity-100' : 'opacity-100 lg:opacity-0 lg:group-hover:opacity-100'}`}
                >
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpenMenuPeerId(isMenuOpen ? null : p);
                    }}
                    className="text-white/40 hover:text-white flex items-center justify-center p-1 rounded-full"
                    aria-expanded={isMenuOpen}
                    aria-label={`Manage ${name}`}
                  >
                    <span className="material-symbols-rounded text-[26px] leading-none">more_vert</span>
                  </button>
                  {isMenuOpen && (
                    <div className="absolute right-0 top-full mt-1 w-36 bg-slate-900 border border-white/10 rounded-lg shadow-xl z-50 overflow-hidden">
                      {perms.canPromote && (
                        <button
                          type="button"
                          onClick={() => handleMakeAdmin(p)}
                          className="w-full text-left px-3 py-2 text-xs text-white/80 hover:bg-white/10 hover:text-white transition-colors"
                        >
                          Make Admin
                        </button>
                      )}
                      {perms.canDemote && (
                        <button
                          type="button"
                          onClick={() => handleRemoveAdmin(p)}
                          className="w-full text-left px-3 py-2 text-xs text-white/80 hover:bg-white/10 hover:text-white transition-colors"
                        >
                          Remove Admin
                        </button>
                      )}
                      {perms.canKick && (
                        <button
                          type="button"
                          onClick={() => {
                            setOpenMenuPeerId(null);
                            setKickConfirmPeer(p);
                          }}
                          className="w-full text-left px-3 py-2 text-xs text-red-400 hover:bg-red-500/20 hover:text-red-300 transition-colors"
                        >
                          Kick
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Kick Confirmation Modal via Portal */}
      {kickConfirmPeer && createPortal(
        <div
          className="fixed inset-0 bg-black/30 backdrop-blur-sm z-[200] flex flex-col justify-end md:justify-center items-center p-4 sm:p-6 pb-6 md:pb-6"
          onClick={(e) => {
            if (e.target === e.currentTarget) setKickConfirmPeer(null);
          }}
        >
          <div
            className="w-full max-w-[420px] bg-[#0a0a0a] rounded-[32px] p-8 shadow-2xl relative"
            style={{ animation: 'slideUpModal 0.4s cubic-bezier(0.16, 1, 0.3, 1) forwards' }}
          >
            <div className="absolute top-3 left-1/2 -translate-x-1/2 w-12 h-1.5 bg-white/10 rounded-full md:hidden"></div>

            <button
              type="button"
              onClick={() => setKickConfirmPeer(null)}
              className="absolute top-4 right-4 w-8 h-8 flex items-center justify-center rounded-full bg-white/5 hover:bg-white/10 text-white/50 hover:text-white transition-colors z-10"
            >
              <span className="material-symbols-rounded text-[20px]">close</span>
            </button>

            <div className="mt-2 mb-8 text-center px-4">
              <h3 className="text-2xl font-bold text-white tracking-tight truncate">Kick {peerNames?.[kickConfirmPeer] || 'Unknown'}?</h3>
              <p className="text-white/40 text-sm mt-3 leading-relaxed">
                Are you sure you want to kick <strong className="text-white/80">{peerNames?.[kickConfirmPeer] || 'Unknown'}</strong>? They will be banned from this party.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <button
                onClick={() => setKickConfirmPeer(null)}
                className="flex items-center justify-center bg-white/[0.03] hover:bg-white/[0.06] rounded-full text-white font-bold transition-colors h-[48px]"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  handleKick(kickConfirmPeer);
                  setKickConfirmPeer(null);
                }}
                className="flex items-center justify-center bg-red-500 hover:bg-red-600 text-white font-bold rounded-full transition-colors h-[48px]"
              >
                Kick
              </button>
            </div>
          </div>
          <style>{`
            @keyframes slideUpModal {
              0% { opacity: 0; transform: translateY(40px) scale(0.96); }
              100% { opacity: 1; transform: translateY(0) scale(1); }
            }
          `}</style>
        </div>,
        document.body
      )}

      <EditNameModal
        isOpen={showEditName}
        onClose={() => setShowEditName(false)}
        currentName={peerNames?.[peerId] || localStorage.getItem('bloom_name') || ''}
      />
    </>
  );
};

export default PeersList;
