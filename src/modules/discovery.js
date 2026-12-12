// Fresh-song discovery pool (2026-12): real, currently-charting songs pulled
// from NCM's live charts/playlists, so djDecision isn't limited to the LLM's
// own memory + the static songbook (which kept surfacing the same ~380 hits).
// Everything here comes from a real catalog, so existence is not in doubt;
// YouTube resolution still runs per pick as usual.

const NCM_BASE = process.env.NCM_API_URL || 'http://localhost:3002';
const TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const PER_SOURCE = 40;
const SAMPLE_COUNT = 25;

// NCM toplist ids (from /toplist, 2026-12-13)
const SOURCES = {
  zh: [
    { type: 'playlist', id: 3779629, label: '新歌榜' },
    { type: 'playlist', id: 19723756, label: '飙升榜' },
    { type: 'playlist', id: 3778678, label: '热歌榜' },
  ],
  en: [
    { type: 'playlist', id: 2809577409, label: '欧美新歌榜' },
    { type: 'playlist', id: 2809513713, label: '欧美热歌榜' },
    { type: 'playlist', id: 60198, label: 'Billboard' },
  ],
  // No Cantonese chart on NCM: use the currently hot 粤语 playlists instead.
  yue: [{ type: 'hotPlaylists', cat: '粤语', count: 6, label: '粤语热门歌单' }],
};

const HAN = /\p{Script=Han}/u;
const BLOCKED = /\b(live|remix|dj|伴奏|instrumental|tiny desk|sped up|slowed|翻自|cover)\b|现场|live版|伴奏|铃声|片段/i;

const cache = new Map(); // lang -> { at, songs }

async function getJson(path) {
  const res = await fetch(`${NCM_BASE}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  return res.json();
}

async function playlistTracks(id, limit = PER_SOURCE) {
  const data = await getJson(`/playlist/track/all?id=${id}&limit=${limit}`);
  return (data.songs || []).map(s => ({
    name: s.name,
    artist: (s.ar || []).map(a => a.name).join('、'),
    year: s.publishTime ? new Date(s.publishTime).getFullYear() : '',
  }));
}

async function fetchSource(src) {
  if (src.type === 'playlist') return (await playlistTracks(src.id)).map(s => ({ ...s, from: src.label }));
  const data = await getJson(`/top/playlist?cat=${encodeURIComponent(src.cat)}&limit=${src.count}`);
  const lists = (data.playlists || []).slice(0, src.count);
  const per = await Promise.all(lists.map(p => playlistTracks(p.id, 20).catch(() => [])));
  return per.flat().map(s => ({ ...s, from: src.label }));
}

function keep(song, lang) {
  if (!song.name || !song.artist || BLOCKED.test(song.name)) return false;
  // zh/yue pools: Chinese-script titles only (the zh charts also carry
  // J-pop/K-pop/English entries); en pool: no Han-script titles.
  return lang === 'en' ? !HAN.test(song.name) : HAN.test(song.name);
}

async function loadPool(lang) {
  const hit = cache.get(lang);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.songs;
  const results = await Promise.all((SOURCES[lang] || []).map(s => fetchSource(s).catch(e => {
    console.warn(`[discovery] ${s.label} failed: ${e.message}`);
    return [];
  })));
  const seen = new Set();
  const songs = [];
  for (const s of results.flat()) {
    const k = songKey(s.name, s.artist);
    if (seen.has(k) || !keep(s, lang)) continue;
    seen.add(k);
    songs.push(s);
  }
  // Keep a stale pool rather than an empty one if NCM is down this time.
  if (songs.length || !hit) cache.set(lang, { at: Date.now(), songs });
  console.log(`[discovery] pool lang=${lang} size=${songs.length}`);
  return songs.length ? songs : hit?.songs || [];
}

// Same title normalization as plays cleanup, so "稻香 (Live)" / "稻香" match.
export function songKey(name, artist = '') {
  const t = String(name || '').toLowerCase()
    .replace(/[（(\[【].*?[)）\]】]/g, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
  const a = String(artist || '').toLowerCase().split(/[、,&/]|feat\.?/)[0].replace(/[\s\p{P}\p{S}]+/gu, '');
  return `${t}|${a}`;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Returns { text, count } or null. `excludeKeys` = songKey()s already played.
export async function pickDiscoverySample(lang, excludeKeys = new Set()) {
  const langs = lang === 'en' ? ['en'] : lang === 'yue' ? ['yue'] : ['zh'];
  try {
    const pool = (await Promise.all(langs.map(loadPool))).flat()
      .filter(s => !excludeKeys.has(songKey(s.name, s.artist)));
    if (!pool.length) return null;
    const picked = shuffle(pool).slice(0, SAMPLE_COUNT);
    return { text: picked.map(s => `${s.name}|${s.artist}|${s.year}|${s.from}`).join('\n'), count: picked.length };
  } catch (e) {
    console.warn(`[discovery] sample failed: ${e.message}`);
    return null;
  }
}
