/* eslint-disable no-empty */
const dominantColorsCache = new Map();
const primaryColorCache = new Map();

let worker = null;
let msgId = 0;
const pending = new Map();

const getWorker = () => {
  if (!worker && typeof window !== 'undefined') {
    try {
      worker = new Worker(new URL('../workers/colorWorker.js', import.meta.url), { type: 'module' });
      worker.onmessage = (e) => {
        const { id, result, error, success } = e.data;
        if (pending.has(id)) {
          const { resolve, reject } = pending.get(id);
          pending.delete(id);
          if (success) resolve(result);
          else reject(error);
        }
      };
      worker.onerror = (err) => {
        console.warn('[colorWorker] Worker error occurred:', err);
        for (const [id, { reject }] of pending.entries()) {
          pending.delete(id);
          try { reject(err); } catch (e) {}
        }
      };
    } catch (e) {
      console.warn('[colorWorker] Failed to initialize worker:', e);
      worker = null;
    }
  }
  return worker;
};

export const extractDominantColors = (imageUrl) => {
  const fallback = ['#808080', '#808080', '#808080', '#808080'];
  fallback.rawRgbStrings = ['128 128 128', '128 128 128', '128 128 128', '128 128 128'];

  if (!imageUrl || typeof imageUrl !== 'string') {
    return Promise.resolve(fallback);
  }

  if (dominantColorsCache.has(imageUrl)) {
    return Promise.resolve(dominantColorsCache.get(imageUrl));
  }

  const w = getWorker();
  if (!w) {
    return Promise.resolve(fallback);
  }

  return new Promise((resolve) => {
    const id = msgId++;
    pending.set(id, {
      resolve: (res) => {
        // Worker returns "R G B" strings, we need "#RRGGBB" format for the dominant palette
        const hexPalettes = res.map(c => {
            const parts = c.split(' ').map(Number);
            return '#' + parts.map(x => x.toString(16).padStart(2, '0')).join('');
        });
        dominantColorsCache.set(imageUrl, hexPalettes);
        // Also attach the raw rgb strings for CSS variables
        hexPalettes.rawRgbStrings = res;
        if (dominantColorsCache.size >= 100) {
          const firstKey = dominantColorsCache.keys().next().value;
          dominantColorsCache.delete(firstKey);
        }
        resolve(hexPalettes);
      },
      reject: () => {
        resolve(fallback);
      }
    });
    
    try {
      w.postMessage({ id, url: imageUrl, type: 'dominant' });
    } catch (e) {
      pending.delete(id);
      resolve(fallback);
    }
  });
};

export const extractPrimaryColor = (imageUrl) => {
  const fallback = 'rgb(255, 255, 255)';

  if (!imageUrl || typeof imageUrl !== 'string') {
    return Promise.resolve(fallback);
  }

  if (primaryColorCache.has(imageUrl)) {
    return Promise.resolve(primaryColorCache.get(imageUrl));
  }

  const w = getWorker();
  if (!w) {
    return Promise.resolve(fallback);
  }

  return new Promise((resolve) => {
    const id = msgId++;
    pending.set(id, {
      resolve: (res) => {
        if (primaryColorCache.size >= 100) {
          const firstKey = primaryColorCache.keys().next().value;
          primaryColorCache.delete(firstKey);
        }
        primaryColorCache.set(imageUrl, res);
        resolve(res);
      },
      reject: () => resolve(fallback)
    });
    
    try {
      w.postMessage({ id, url: imageUrl, type: 'primary' });
    } catch (e) {
      pending.delete(id);
      resolve(fallback);
    }
  });
};
