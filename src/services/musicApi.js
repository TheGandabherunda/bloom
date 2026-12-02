/* eslint-disable no-empty, no-unused-vars */  
// The backend proxy now handles all high-res streams natively via Jiosaavn CDN.
// External monochrome mirrors are permanently stripped.

// Decode HTML entities robustly
export const decodeHtml = (str) => {
  if (!str || typeof str !== 'string') return str || '';
  let decoded = str;
  if (typeof document !== 'undefined') {
    try {
      const txt = document.createElement('textarea');
      txt.innerHTML = str;
      decoded = txt.value;
      if (decoded.includes('&')) {
        txt.innerHTML = decoded;
        decoded = txt.value;
      }
      return decoded;
    } catch (e) {}
  }

  return decoded
    .replace(/&quot;/g, '"')
    .replace(/&#034;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#039;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#38;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&#60;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#62;/g, '>');
};

const fetchJSONP = (url) => new Promise((resolve, reject) => {
  const callbackName = 'jsonp_callback_' + Math.round(100000 * Math.random());
  window[callbackName] = (data) => {
    delete window[callbackName];
    document.body.removeChild(script);
    resolve(data);
  };
  const script = document.createElement('script');
  script.src = url + (url.indexOf('?') >= 0 ? '&' : '?') + 'callback=' + callbackName;
  script.onerror = () => {
    delete window[callbackName];
    document.body.removeChild(script);
    reject(new Error('JSONP failed'));
  };
  document.body.appendChild(script);
});

export const findBestMirror = async () => {
  return "proxy"; 
};

export const getApiBase = () => "proxy";
export const getMirrorStatus = () => ({ "proxy": "healthy" });

const JIOSAAVN_INSTANCES = [
  'https://jiosaavn-api-one-rho.vercel.app',
  'https://bloom-music-api-eta.vercel.app'
];

const fetchWithTimeout = async (url, timeoutMs = 8000) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
};

const fetchWithSaavnFallback = async (endpointPath) => {
  let lastError;
  for (const baseUrl of JIOSAAVN_INSTANCES) {
    try {
      const res = await fetchWithTimeout(`${baseUrl}${endpointPath}`, 8000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data && data.success) return data;
    } catch (e) {
      console.warn(`Saavn instance ${baseUrl} failed, trying next...`);
      lastError = e;
    }
  }
  throw lastError || new Error('All JioSaavn instances failed');
};

export const searchTracks = async (query) => {
  try {
    let q = query.replace(/\baudio\b/ig, '').trim();

    // Check if the query is a direct JioSaavn link
    if (q.includes('jiosaavn.com/song/')) {
      try {
        const res = await fetchWithSaavnFallback(`/api/songs?link=${encodeURIComponent(q)}`);
        if (res && res.data) {
          const songs = Array.isArray(res.data) ? res.data : [res.data];
          return songs.map(song => {
            const thumbnail = song.image?.find(img => img.quality === '500x500')?.url || song.image?.[song.image?.length - 1]?.url;
            const downloadUrl = song.downloadUrl?.find(d => d.quality === '320kbps')?.url || song.downloadUrl?.[song.downloadUrl?.length - 1]?.url;
            const author = song.artists?.primary?.map(a => a.name).join(', ') || 'Unknown Artist';
            return {
              id: song.id,
              title: decodeHtml(song.name || song.title),
              author: decodeHtml(author),
              thumbnail: thumbnail,
              duration: parseInt(song.duration || 0),
              isMusic: true,
              audioQuality: 'HD',
              downloadUrl: downloadUrl
            };
          });
        }
      } catch (e) {
        console.warn('Failed to fetch direct JioSaavn link:', e);
      }
      return [];
    }

    // Check if the query contains a YouTube link
    const ytMatch = q.match(/(?:https?:\/\/)?(?:www\.|music\.)?(?:youtube\.com\/(?:[^/\n\s]+\/\S+\/|(?:v|e(?:mbed)?)\/|\S*?[?&]v=)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i);
    
    if (ytMatch && ytMatch[1]) {
      try {
        const videoId = ytMatch[1];
        const res = await fetch(`https://noembed.com/embed?url=https://www.youtube.com/watch?v=${videoId}`);
        if (res.ok) {
          const data = await res.json();
          if (data && data.title) {
            // Clean up title (remove bracketed text like "Official Video", "Lyrics", etc.)
            let title = data.title.replace(/\[.*?\]|\(.*?\)|\{.*?\}/g, '').trim();
            // Append author for better JioSaavn matching, removing common suffixes
            let author = data.author_name ? data.author_name.replace(/VEVO| - Topic/ig, '').trim() : '';
            q = `${title} ${author}`.trim();
          }
        }
      } catch (e) {
        console.warn('Failed to resolve YouTube link via noembed:', e);
      }
    }

    const data = await fetchWithSaavnFallback(`/api/search/songs?query=${encodeURIComponent(q)}&limit=40`);
    if (!data.data || !data.data.results || data.data.results.length === 0) return [];
    
    return data.data.results.map(song => {
      const thumbnail = song.image?.find(img => img.quality === '500x500')?.url || song.image?.[song.image?.length - 1]?.url || '/assets/Bloom.svg';
      const downloadUrl = song.downloadUrl?.find(d => d.quality === '320kbps')?.url || song.downloadUrl?.[song.downloadUrl?.length - 1]?.url || '';
      const author = song.artists?.primary?.map(a => a.name).join(', ') || 'Unknown Artist';
      
      const title = decodeHtml(song.name);

      return {
        id: song.id,
        title: title,
        author: decodeHtml(author),
        thumbnail: thumbnail,
        duration: parseInt(song.duration || 0),
        isMusic: true,
        audioQuality: 'HD',
        downloadUrl: downloadUrl
      };
    });
  } catch (e) {
    console.error('Search failed:', e);
    return [];
  }
};

// Cache recommendations per track ID — avoid re-fetching on re-selection
const recsCache = new Map();

export const getRecommendations = async (track) => {
  if (!track || !track.id) return [];
  if (recsCache.has(track.id)) return recsCache.get(track.id);
  try {
    const data = await fetchWithSaavnFallback(`/api/songs/${track.id}/suggestions?limit=40`);
    if (!data.data || data.data.length === 0) return [];
    
    const results = data.data.map(song => {
      const thumbnail = song.image?.find?.(img => img.quality === '500x500')?.url || song.image?.[song.image?.length - 1]?.url || song.image?.[0]?.url || song.image || '/assets/Bloom.svg';
      const downloadUrl = song.downloadUrl?.find?.(d => d.quality === '320kbps')?.url || song.downloadUrl?.[song.downloadUrl?.length - 1]?.url || song.downloadUrl?.[0]?.url || (typeof song.downloadUrl === 'string' ? song.downloadUrl : '');
      const author = song.artists?.primary?.map?.(a => a.name)?.join(', ') || song.primaryArtists || 'Unknown Artist';
      
      const title = decodeHtml(song.name || song.title || '');

      return {
        id: song.id,
        title: title,
        author: decodeHtml(author),
        thumbnail: thumbnail,
        duration: parseInt(song.duration || 0),
        isMusic: true,
        audioQuality: 'HD',
        downloadUrl: downloadUrl
      };
    });
    if (recsCache.size >= 50) {
      const firstKey = recsCache.keys().next().value;
      recsCache.delete(firstKey);
    }
    recsCache.set(track.id, results);
    return results;
  } catch (e) {
    console.error('Recommendations failed:', e);
    return [];
  }
};

export const resolveTrackStream = async (trackId) => {
  if (!trackId) return null;
  try {
    const data = await fetchWithSaavnFallback(`/api/songs/${trackId}`);
    if (data && data.data && data.data[0]) {
      const song = data.data[0];
      return song.downloadUrl?.find(d => d.quality === '320kbps')?.url || song.downloadUrl?.[song.downloadUrl?.length - 1]?.url || null;
    }
  } catch (e) {
    console.error(`Failed to resolve fresh stream URL for track ${trackId}:`, e);
  }
  return null;
};

export const getMix = async () => {
  return searchTracks("top hits today");
};

export const getTopVideos = async () => {
  return searchTracks("top music");
};

export const getTrendingByLocation = async () => {
  try {
    const res = await fetchWithTimeout('https://ipwho.is/', 3000).catch(() => ({ ok: false }));
    const locationData = res.ok ? await res.json() : {};
    const country = locationData.country || 'Global';
    const isIndia = country === 'India';

    const normalizeSong = (song, forceLanguage = null) => {
      const rawAuthor = song.primaryArtists || (song.artists && song.artists.primary && song.artists.primary[0]?.name) || 'Unknown Artist';
      return {
        id: song.id,
        title: decodeHtml(song.name || song.title || ''),
        author: decodeHtml(rawAuthor),
        thumbnail: song.image?.[song.image?.length - 1]?.url || song.image?.[0]?.url || '/assets/Bloom.svg',
        duration: parseInt(song.duration || 0),
        downloadUrl: song.downloadUrl?.[song.downloadUrl?.length - 1]?.url || '',
        language: forceLanguage || song.language || 'unknown'
      };
    };

    let arraysToInterleave = [];

    if (isIndia) {
      // 1. India specific logic (hardcoded diverse regional hits)
      const playlistIds = [
        '1081991857', // Weekly Top Songs English
        '1134543272', // India Superhits Top 50 (Hindi)
        '1170578779', // Top Hits Tamil
        '1266643840', // Trending Telugu Songs
        '592722547',  // Malayalam Viral Hits
        '85728084'    // Kannada Viral Hits
      ];
      const fetches = playlistIds.map(id => fetchWithSaavnFallback(`/api/playlists?id=${id}&limit=15`).catch(() => null));
      const results = await Promise.all(fetches);
      
      arraysToInterleave = results.filter(r => r && r.data?.songs).map(r => r.data.songs.map(s => normalizeSong(s)));
    } else {
      // 2. Global/International logic
      // Always include top English hits as base
      const engRes = await fetchWithSaavnFallback(`/api/playlists?id=1081991857&limit=20`).catch(() => null);
      if (engRes && engRes.data?.songs) {
        arraysToInterleave.push(engRes.data.songs.map(s => normalizeSong(s)));
      }

      // Fallback: search tracks directly for `top hits {country}` to get local flavor
      if (country !== 'Global' && country !== 'United States') {
        try {
          const localSearch = await searchTracks(`top hits ${country} trending`);
          if (localSearch && localSearch.length > 0) {
            // Assign the country name as the 'language' so it shows up beautifully in the chips! e.g., "Spain"
            const localNormalized = localSearch.map(t => ({ 
              ...t, 
              language: country.toLowerCase() 
            }));
            arraysToInterleave.push(localNormalized);
          }
        } catch (e) {}
      }
    }

    // Interleave them to create a diverse mix
    const interleaved = [];
    const maxLength = Math.max(...arraysToInterleave.map(arr => arr.length), 0);
    const seenIds = new Set();
    
    for (let i = 0; i < maxLength; i++) {
      for (const songArray of arraysToInterleave) {
        const song = songArray[i];
        if (song && !seenIds.has(song.id)) {
          interleaved.push(song);
          seenIds.add(song.id);
        }
      }
    }

    if (interleaved.length > 0) {
      return interleaved;
    }
    
    return await searchTracks("global top hits trending");
  } catch (e) {
    console.warn('Could not fetch curated trending playlists, falling back to basic search:', e);
    return await searchTracks("global top hits trending");
  }
};

const GIPHY_API_KEY = 'Gc7131jiJuvI7IdN0HZ1D7nh0ow5BU6g';
export const getTenorGifs = async (query = 'trending') => {
  try {
    const endpoint = query === 'trending'
      ? `https://api.giphy.com/v1/gifs/trending?api_key=${GIPHY_API_KEY}&limit=24&rating=pg`
      : `https://api.giphy.com/v1/gifs/search?api_key=${GIPHY_API_KEY}&q=${encodeURIComponent(query)}&limit=24&rating=pg`;
    const res = await fetch(endpoint);
    const data = await res.json();
    return (data.data || []).map(gif => ({ 
      id: gif.id, 
      preview: gif.images?.fixed_width_small?.url || '', 
      url: gif.images?.original?.url || '' 
    })).filter(g => g.url);
  } catch (err) { return []; }
};

export const importPlaylist = async (url) => {
  try {
    // JioSaavn Playlist Support (Unlimited songs natively via Vercel API)
    if (url.includes('jiosaavn.com/')) {
      const data = await fetchWithSaavnFallback(`/api/playlists?link=${encodeURIComponent(url)}`);
      if (!data.data || !data.data.songs) return [];
      
      return data.data.songs.map(song => ({
        title: song.name,
        author: song.artists?.primary?.map(a => a.name).join(', ') || 'Unknown Artist'
      }));
    }

    // Spotify Playlist Support (via audio proxy)
    if (url.includes('spotify.com/playlist/') || url.includes('open.spotify.com/')) {
      try {
        const res = await fetch(`/api/audio/playlist?url=${encodeURIComponent(url)}`);
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data) && data.length > 0) {
            return data.map(song => ({
              title: decodeHtml(song.title || 'Unknown Title'),
              author: decodeHtml(song.author || 'Unknown Artist')
            }));
          }
        }
      } catch (spotifyErr) {
        console.warn('Failed to import Spotify playlist via proxy:', spotifyErr);
      }
    }

    // YouTube Playlist Support (via Public APIs, no backend required)
    const match = url.match(/[?&]list=([^&]+)/);
    if (match && match[1]) {
      const playlistId = match[1];
      const instances = [
        'inv.nadeko.net',
        'invidious.nerdvpn.de',
        'invidious.slipfox.xyz',
        'yewtu.be',
        'invidious.private.coffee',
        'vid.puffyan.us'
      ];
      
      for (const instance of instances) {
        try {
          let allTracks = [];
          let page = 1;
          let hasMore = true;

          while (hasMore) {
            const res = await fetch(`https://${instance}/api/v1/playlists/${playlistId}?page=${page}`);
            if (!res.ok) throw new Error('Bad response');
            
            const data = await res.json();
            if (data && data.videos && data.videos.length > 0) {
              const tracks = data.videos.map(song => ({
                title: decodeHtml(song.title || 'Unknown Title'),
                author: decodeHtml(song.author || 'Unknown Artist')
              }));
              allTracks = allTracks.concat(tracks);
              
              // Invidious typically returns 100 items per page
              if (data.videos.length < 100) {
                hasMore = false;
              } else {
                page++;
              }
            } else {
              hasMore = false; // No videos on this page
            }
          }
          
          if (allTracks.length > 0) {
            return allTracks;
          }
        } catch (e) {
          console.warn(`Invidious instance ${instance} failed, trying next...`);
        }
      }
      
      throw new Error('Failed to fetch YouTube playlist from all public APIs');
    }

    throw new Error('Unsupported playlist URL format');
  } catch (e) {
    console.error('[importPlaylist Error]', e);
    return [];
  }
};

// Cache resolved lyrics in memory to prevent redundant fetches and rate limits
const lyricsCache = new Map();
const setLyricsCache = (key, value) => {
  if (lyricsCache.size >= 100) {
    const firstKey = lyricsCache.keys().next().value;
    lyricsCache.delete(firstKey);
  }
  lyricsCache.set(key, value);
};

export const getLyrics = async (track, artist, duration, trackId = null) => {
  try {
    if (!track) return null;

    // Check memory cache first
    const cacheKey = trackId || `${track}__${artist}`;
    if (lyricsCache.has(cacheKey)) {
      return lyricsCache.get(cacheKey);
    }

    // Normalize duration in seconds
    const durSec = duration > 10000 ? Math.round(duration / 1000) : Math.round(duration || 0);

    // Clean track title:
    // 1. Remove bracketed noise: (From "Movie"), (feat. Daft Punk), [OST], (Remastered 2021), etc.
    // 2. Remove dash noise: - From Movie, - Official Video, - Lyric Video, etc.
    // 3. Remove quotes
    const cleanTrack = track
      .replace(/\s*[([](?:from|feat\.?|ft\.?|with|ost|official|video|audio|lyric|remastered|version|bonus|deluxe|soundtrack).*?[)\]]/gi, '')
      .replace(/\s*-\s*(?:from|feat\.?|ft\.?|with|ost|official|video|audio|lyric|remastered|version|bonus|deluxe|soundtrack).*?$/gi, '')
      .replace(/["']/g, '')
      .trim() || track;

    // Extract individual artists
    const artists = (artist || '')
      .split(/[,&/;]|\bfeat\.?\b|\bft\.?\b/i)
      .map(a => a.trim())
      .filter(Boolean);

    const primaryArtist = artists[0] || '';
    const secondaryArtist = artists[1] || '';

    // 1. First attempt exact LRCLIB /api/get with primary artist and duration
    if (durSec > 0 && primaryArtist) {
      try {
        const params = new URLSearchParams({
          track_name: cleanTrack,
          artist_name: primaryArtist,
          duration: durSec
        });
        const res = await fetch(`https://lrclib.net/api/get?${params.toString()}`);
        if (res.ok) {
          const d = await res.json();
          if (d.syncedLyrics || d.plainLyrics) {
            const result = { lyrics: d.syncedLyrics || d.plainLyrics, isSynced: !!d.syncedLyrics, id: d.id };
            setLyricsCache(cacheKey, result);
            return result;
          }
        }
      } catch (e) {}
    }

    // 2. If multi-artist, attempt exact /api/get with secondary artist
    if (durSec > 0 && secondaryArtist) {
      try {
        const params = new URLSearchParams({
          track_name: cleanTrack,
          artist_name: secondaryArtist,
          duration: durSec
        });
        const res = await fetch(`https://lrclib.net/api/get?${params.toString()}`);
        if (res.ok) {
          const d = await res.json();
          if (d.syncedLyrics || d.plainLyrics) {
            const result = { lyrics: d.syncedLyrics || d.plainLyrics, isSynced: !!d.syncedLyrics, id: d.id };
            setLyricsCache(cacheKey, result);
            return result;
          }
        }
      } catch (e) {}
    }

    // 3. Fallback search with scoring algorithm
    const searchAttempts = [
      { track_name: cleanTrack, ...(primaryArtist ? { artist_name: primaryArtist } : {}) },
      ...(secondaryArtist ? [{ track_name: cleanTrack, artist_name: secondaryArtist }] : []),
      { q: `${cleanTrack} ${primaryArtist}`.trim() },
      { track_name: cleanTrack }
    ];

    for (const params of searchAttempts) {
      try {
        const qStr = new URLSearchParams(params).toString();
        const res = await fetch(`https://lrclib.net/api/search?${qStr}`);
        if (!res.ok) continue;

        const list = await res.json();
        if (!Array.isArray(list) || list.length === 0) continue;

        let best = null;
        let bestScore = -1;

        for (const item of list) {
          const hasSynced = !!item.syncedLyrics;
          const hasPlain = !!item.plainLyrics;
          if (!hasSynced && !hasPlain) continue;

          let score = 0;
          if (hasSynced) score += 100;
          if (durSec > 0 && item.duration) {
            const diff = Math.abs(item.duration - durSec);
            if (diff <= 2) score += 50;
            else if (diff <= 5) score += 30;
            else if (diff <= 10) score += 10;
          }

          if (score > bestScore) {
            bestScore = score;
            best = item;
          }
        }

        if (best) {
          const result = { lyrics: best.syncedLyrics || best.plainLyrics, isSynced: !!best.syncedLyrics, id: best.id };
          setLyricsCache(cacheKey, result);
          return result;
        }
      } catch (e) {}
    }

    // 4. If clean title was different, try original track title as final fallback
    if (cleanTrack !== track) {
      try {
        const qStr = new URLSearchParams({ track_name: track }).toString();
        const res = await fetch(`https://lrclib.net/api/search?${qStr}`);
        if (res.ok) {
          const list = await res.json();
          if (Array.isArray(list) && list.length > 0) {
            const best = list.find(m => m.syncedLyrics) || list[0];
            if (best && (best.syncedLyrics || best.plainLyrics)) {
              const result = { lyrics: best.syncedLyrics || best.plainLyrics, isSynced: !!best.syncedLyrics, id: best.id };
              setLyricsCache(cacheKey, result);
              return result;
            }
          }
        }
      } catch (e) {}
    }

    return null;
  } catch (error) {
    return null;
  }
};
