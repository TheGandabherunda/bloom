import { SimplePool, generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools';

export const bytesToHex = (bytes) => bytes.reduce((str, byte) => str + byte.toString(16).padStart(2, '0'), '');
export const hexToBytes = (hex) => {
  if (typeof hex !== 'string' || !hex) return new Uint8Array();
  const matches = hex.match(/.{1,2}/g);
  return matches ? new Uint8Array(matches.map(byte => parseInt(byte, 16))) : new Uint8Array();
};

export const pool = new SimplePool();

export const DEFAULT_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net'
];

export const getOrCreateKeys = () => {
  let privKeyHex = localStorage.getItem('bloom_nsec_hex');
  const isValidHex = typeof privKeyHex === 'string' && privKeyHex.length === 64 && /^[0-9a-fA-F]{64}$/.test(privKeyHex);
  if (!isValidHex) {
    const sk = generateSecretKey();
    privKeyHex = bytesToHex(sk);
    localStorage.setItem('bloom_nsec_hex', privKeyHex);
  }
  let sk = hexToBytes(privKeyHex);
  let pk;
  try {
    pk = getPublicKey(sk);
  } catch (err) {
    console.warn('[Nostr] getPublicKey failed with stored key, regenerating:', err);
    const newSk = generateSecretKey();
    privKeyHex = bytesToHex(newSk);
    localStorage.setItem('bloom_nsec_hex', privKeyHex);
    sk = newSk;
    pk = getPublicKey(sk);
  }
  return { sk, pk, privKeyHex };
};

export const getUserRelays = async () => {
  let userRelays = [...DEFAULT_RELAYS];
  const isExtension = !!localStorage.getItem('bloom_nip07');
  
  if (isExtension && window.nostr && window.nostr.getRelays) {
    try {
      const extRelays = await window.nostr.getRelays();
      if (extRelays && Object.keys(extRelays).length > 0) {
        const activeExtRelays = Object.keys(extRelays).filter(r => extRelays[r].read || extRelays[r].write);
        if (activeExtRelays.length > 0) {
          userRelays = activeExtRelays;
        }
      }
    } catch(e) {
      console.warn('[Nostr] Failed to fetch relays from extension:', e);
    }
  }
  return userRelays;
};

export const signEvent = (eventTemplate, sk) => {
  return finalizeEvent(eventTemplate, sk);
};
