/**
 * Pure protocol, role-permission, and event-ordering helpers for Bloom's
 * Nostr-backed P2P room synchronization.
 */

export const ROLES = Object.freeze({
  OWNER: 'owner',
  ADMIN: 'admin',
  PEER: 'peer',
});

export const PLAYBACK_CONTROL_KEYS = new Set([
  'currentTrack',
  'isPlaying',
  'currentTime',
  'queue',
  'originalQueue',
  'isShuffled',
  'isRepeat',
  'roomName',
  'currentLyrics',
]);

export const BUNDLE_SUFFIX_KEYS = Object.freeze({
  queue: '-queue',
  originalQueue: '-originalQueue',
  chat_history: '-chat',
  currentTime: '-time',
  currentLyrics: '-lyrics',
});

/**
 * Normalize a raw `banned` store entry into an array of pubkeys.
 * @param {unknown} rawBanned
 * @returns {string[]}
 */
export function normalizeBannedList(rawBanned) {
  if (Array.isArray(rawBanned)) {
    return rawBanned.filter((pk) => typeof pk === 'string' && pk.length > 0);
  }
  if (typeof rawBanned === 'string' && rawBanned.length > 0) {
    return [rawBanned];
  }
  return [];
}

/**
 * Determine whether a user can control room playback & queue.
 * While disconnected (solo/local), playback controls are allowed locally.
 * While initializing as a guest, controls remain locked until host confirms role.
 *
 * @param {string|null|undefined} role
 * @param {{ isHost?: boolean, status?: string }} [opts]
 * @returns {boolean}
 */
export function canControlPlayback(role, { isHost = false, status = 'connected' } = {}) {
  if (status === 'disconnected') return true;
  if (status === 'initializing') return Boolean(isHost || role === ROLES.OWNER);
  if (isHost) return true;
  return role === ROLES.OWNER || role === ROLES.ADMIN;
}

/**
 * Determine which management actions `actorRole` can take on `targetRole`.
 *
 * @param {string|null|undefined} actorRole
 * @param {string|null|undefined} targetRole
 * @param {string|null|undefined} actorId
 * @param {string|null|undefined} targetId
 * @returns {{ canPromote: boolean, canDemote: boolean, canKick: boolean, canManage: boolean }}
 */
export function getPeerManagementPermissions(actorRole, targetRole, actorId, targetId) {
  if (!actorId || !targetId || actorId === targetId) {
    return { canPromote: false, canDemote: false, canKick: false, canManage: false };
  }

  const normalizedActor = actorRole || ROLES.PEER;
  const normalizedTarget = targetRole || ROLES.PEER;

  if (normalizedActor === ROLES.OWNER) {
    const canPromote = normalizedTarget !== ROLES.OWNER && normalizedTarget !== ROLES.ADMIN;
    const canDemote = normalizedTarget === ROLES.ADMIN;
    const canKick = normalizedTarget !== ROLES.OWNER;
    return {
      canPromote,
      canDemote,
      canKick,
      canManage: canPromote || canDemote || canKick,
    };
  }

  if (normalizedActor === ROLES.ADMIN) {
    // Admins can only kick regular peers, never the owner or fellow admins.
    const canKick = normalizedTarget === ROLES.PEER;
    return {
      canPromote: false,
      canDemote: false,
      canKick,
      canManage: canKick,
    };
  }

  return { canPromote: false, canDemote: false, canKick: false, canManage: false };
}

/**
 * Validate a state-mutation intent sent by a peer to the Host.
 * Enforces strict role boundaries so peers/admins cannot escalate privileges,
 * kick the owner/admins, end the room, or overwrite another user's display name.
 *
 * @param {object} params
 * @param {string} params.key
 * @param {unknown} params.value
 * @param {string} params.senderPubkey
 * @param {string} params.senderRole
 * @param {string[]} [params.bannedList]
 * @param {Record<string, string>} [params.peerRoles]
 * @param {string|null} [params.hostPubkey]
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function validateHostIntent({
  key,
  value,
  senderPubkey,
  senderRole,
  bannedList = [],
  peerRoles = {},
  hostPubkey = null,
}) {
  if (!key || typeof key !== 'string' || !senderPubkey) {
    return { allowed: false, reason: 'missing_key_or_sender' };
  }

  if (bannedList.includes(senderPubkey)) {
    return { allowed: false, reason: 'sender_banned' };
  }

  const isOwner = senderRole === ROLES.OWNER || (hostPubkey && senderPubkey === hostPubkey);
  const isAdmin = senderRole === ROLES.ADMIN;

  if (key.startsWith('peer_name_')) {
    const targetPk = key.slice('peer_name_'.length);
    if (!targetPk) return { allowed: false, reason: 'invalid_peer_name_key' };
    if (targetPk === senderPubkey || isOwner) {
      return { allowed: true };
    }
    return { allowed: false, reason: 'cannot_rename_other_peer' };
  }

  if (key.startsWith('peer_role_')) {
    const targetPk = key.slice('peer_role_'.length);
    if (!isOwner) {
      return { allowed: false, reason: 'only_owner_can_change_roles' };
    }
    if (targetPk === hostPubkey && value !== ROLES.OWNER) {
      return { allowed: false, reason: 'cannot_demote_owner' };
    }
    if (value !== null && value !== ROLES.ADMIN && value !== ROLES.PEER && !(targetPk === hostPubkey && value === ROLES.OWNER)) {
      return { allowed: false, reason: 'invalid_role_value' };
    }
    return { allowed: true };
  }

  if (key === 'banned') {
    if (!isOwner && !isAdmin) {
      return { allowed: false, reason: 'insufficient_role_for_ban' };
    }
    const nextBanned = normalizeBannedList(value);
    // Neither owner nor admin can ban the room owner
    if (hostPubkey && nextBanned.includes(hostPubkey)) {
      return { allowed: false, reason: 'cannot_ban_owner' };
    }
    if (isAdmin && !isOwner) {
      // Admin cannot unban existing banned peers or ban other admins
      const missingExisting = bannedList.some((pk) => !nextBanned.includes(pk));
      if (missingExisting) {
        return { allowed: false, reason: 'admin_cannot_unban' };
      }
      const newlyBanned = nextBanned.filter((pk) => !bannedList.includes(pk));
      for (const pk of newlyBanned) {
        const targetRole = peerRoles[pk] || ROLES.PEER;
        if (targetRole !== ROLES.PEER) {
          return { allowed: false, reason: 'admin_can_only_kick_peers' };
        }
      }
    }
    return { allowed: true };
  }

  if (key === 'room_ended') {
    return isOwner ? { allowed: true } : { allowed: false, reason: 'only_owner_can_end_room' };
  }

  if (PLAYBACK_CONTROL_KEYS.has(key)) {
    if (isOwner || isAdmin) {
      return { allowed: true };
    }
    return { allowed: false, reason: 'peer_cannot_control_playback' };
  }

  return { allowed: false, reason: 'disallowed_key' };
}

/**
 * Validate a Nostr kind-9 chat event before mutating local chat/recommendation state.
 *
 * @param {object} params
 * @param {object} params.msg
 * @param {string} params.senderPubkey
 * @param {string} params.senderRole
 * @param {string[]} [params.bannedList]
 * @param {object|null} [params.existingRec]
 * @param {string|null} [params.hostPubkey]
 * @returns {{ allowed: boolean, sanitizedMsg?: object, reason?: string }}
 */
export function validateChatEvent({
  msg,
  senderPubkey,
  senderRole,
  bannedList = [],
  existingRec = null,
  hostPubkey = null,
}) {
  if (!msg || typeof msg !== 'object' || !senderPubkey) {
    return { allowed: false, reason: 'invalid_message' };
  }

  if (bannedList.includes(senderPubkey)) {
    return { allowed: false, reason: 'sender_banned' };
  }

  const isOwner = senderRole === ROLES.OWNER || (hostPubkey && senderPubkey === hostPubkey);
  const isPrivileged = isOwner || senderRole === ROLES.ADMIN;

  if (msg.type === 'recommendation_status') {
    if (!isPrivileged) {
      return { allowed: false, reason: 'only_owner_or_admin_can_resolve_recommendations' };
    }
    return { allowed: true, sanitizedMsg: msg };
  }

  if (msg.type === 'recommendation_vote') {
    if (msg.peerId && msg.peerId !== senderPubkey) {
      return { allowed: false, reason: 'cannot_spoof_vote_peerId' };
    }
    return { allowed: true, sanitizedMsg: { ...msg, peerId: senderPubkey } };
  }

  if (msg.type === 'recommendation_delete') {
    const isOriginalRecommender = existingRec && existingRec.peerId === senderPubkey;
    if (!isPrivileged && !isOriginalRecommender) {
      return { allowed: false, reason: 'not_authorized_to_delete_recommendation' };
    }
    return { allowed: true, sanitizedMsg: { ...msg, deletedBy: senderPubkey } };
  }

  if (msg.type === 'system') {
    // Allow system events from owner/admin (or authenticated join/leave notifications)
    if (!isPrivileged && msg.peerId && msg.peerId !== senderPubkey) {
      return { allowed: false, reason: 'spoofed_system_message' };
    }
    return { allowed: true, sanitizedMsg: msg };
  }

  // Standard messages (text, gif, recommendation): bind peerId to cryptographic pubkey
  return {
    allowed: true,
    sanitizedMsg: { ...msg, peerId: senderPubkey },
  };
}

/**
 * Compute a monotonically increasing integer-second `created_at` for Nostr
 * replaceable events (`kind: 30000`) within safe relay clock-skew bounds.
 * Avoids NIP-01 same-second tie-breaking drops by relays when updates happen
 * rapidly in the same second.
 *
 * @param {Map<string, number>} lastCreatedAtByKey
 * @param {string} key
 * @param {number} [nowMs]
 * @returns {number}
 */
export function nextMonotonicCreatedAt(lastCreatedAtByKey, key, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  const prevSec = lastCreatedAtByKey.get(key) || 0;
  const maxAllowed = nowSec + 15;
  const candidate = Math.max(nowSec, prevSec + 1);
  const nextSec = Math.min(maxAllowed, candidate);
  lastCreatedAtByKey.set(key, nextSec);
  return nextSec;
}

/**
 * Determine whether an incoming Nostr event is fresher than the last processed
 * event for the same logical stream key (`dTag` or `intent:pubkey:key`).
 * Guards against multi-relay out-of-order delivery and stale replaceable replay.
 *
 * @param {Map<string, { createdAt: number, seq: number, ts: number, id: string }>} seenMetaMap
 * @param {string} streamKey
 * @param {{ id?: string, created_at?: number }} event
 * @param {object} [payload]
 * @returns {boolean}
 */
export function acceptIfFresherEvent(seenMetaMap, streamKey, event, payload = null) {
  const createdAt = typeof event?.created_at === 'number' ? event.created_at : 0;
  const seq = typeof payload?._seq === 'number' ? payload._seq : 0;
  const ts =
    typeof payload?._ts === 'number'
      ? payload._ts
      : typeof payload?.ts === 'number'
        ? payload.ts
        : typeof payload?.timestamp === 'number'
          ? payload.timestamp
          : 0;
  const id = event?.id || '';

  const prev = seenMetaMap.get(streamKey);
  if (prev) {
    if (createdAt < prev.createdAt) return false;
    if (createdAt === prev.createdAt) {
      if (seq && prev.seq && seq < prev.seq) return false;
      if (seq === prev.seq) {
        if (ts && prev.ts && ts < prev.ts) return false;
        if (id && prev.id && id === prev.id) return false;
      }
    }
  }

  seenMetaMap.set(streamKey, { createdAt, seq, ts, id });
  return true;
}

/**
 * Compute live playback start time for a track, accounting for relay transit
 * latency only when playback is actually running.
 *
 * @param {object} params
 * @param {object|null} params.track
 * @param {number} [params.startTime]
 * @param {object|null} [params.currentTimeState]
 * @param {boolean} params.isPlaying
 * @param {number} [params.trackEventTimestamp]
 * @param {string|null} [params.action]
 * @param {number} [params.nowMs]
 * @returns {number}
 */
export function computeSyncedStartTime({
  track,
  startTime = 0,
  currentTimeState = null,
  isPlaying = false,
  trackEventTimestamp = 0,
  action = null,
  nowMs = Date.now(),
}) {
  let target = typeof startTime === 'number' && !isNaN(startTime) ? Math.max(0, startTime) : 0;

  if (
    currentTimeState &&
    typeof currentTimeState === 'object' &&
    track?.id &&
    currentTimeState.trackId === track.id
  ) {
    const ctTimestamp = typeof currentTimeState.timestamp === 'number' ? currentTimeState.timestamp : 0;
    // If this currentTrack event is an explicit 'play'/'restart' whose timestamp is strictly
    // newer than the stored currentTime entry, honor startTime (typically 0) instead of stale position.
    const isFreshStartCommand =
      (action === 'play' || action === 'restart') &&
      trackEventTimestamp > 0 &&
      ctTimestamp > 0 &&
      trackEventTimestamp > ctTimestamp + 500;

    if (!isFreshStartCommand && typeof currentTimeState.time === 'number' && !isNaN(currentTimeState.time)) {
      target = Math.max(0, currentTimeState.time);
      if (isPlaying && ctTimestamp > 0) {
        const transitSec = Math.max(0, Math.min(5, (nowMs - ctTimestamp) / 1000));
        target += transitSec;
      }
    }
  }

  const dur = Number(track?.duration) || 0;
  if (dur > 1) {
    target = Math.min(target, Math.max(0, dur - 1));
  }

  return target;
}
