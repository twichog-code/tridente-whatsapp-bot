import { transcodeToWhatsAppMusicMp3 } from './audioTranscodeService.js';

const SEARCH_TIMEOUT_MS = 8000;
const DOWNLOAD_TIMEOUT_MS = 12_000;
const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;
const USER_AGENT =
  'TridenteWhatsAppBot/1.0 (https://github.com/twichog-code/tridente-whatsapp-bot)';

const COVER_OR_KARAOKE_REGEX = /\b(karaoke|instrumental|tribute|cover|lullaby|ringtone|8-bit|piano version)\b/i;

/**
 * Construye un nombre de archivo seguro para WhatsApp a partir del título y artista.
 * @param {string} title
 * @param {string} artist
 * @param {string} ext
 * @returns {string}
 */
function buildSafeFileName(title, artist, ext) {
  const base = `${artist ? `${artist} - ` : ''}${title || 'musica'}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9 _-]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
  return `${base || 'musica'}.${ext}`;
}

/**
 * Descarga un preview oficial de audio validando tamaño y estado HTTP.
 * @param {string} url
 * @returns {Promise<Buffer | null>}
 */
async function downloadPreviewBuffer(url) {
  if (!url) return null;
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok) return null;

  const arrayBuf = await res.arrayBuffer();
  const buf = Buffer.from(arrayBuf);
  if (buf.length < 4096 || buf.length > MAX_PREVIEW_BYTES) {
    return null;
  }
  return buf;
}

/**
 * Busca y descarga un preview oficial de 30s desde iTunes / Apple Music (normalmente el coro/hook).
 * @param {string} query
 */
async function searchItunesPreview(query) {
  const url =
    `https://itunes.apple.com/search?term=${encodeURIComponent(query)}` +
    '&media=music&entity=song&limit=6';

  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!res.ok) return null;

  const json = await res.json();
  const tracks = (Array.isArray(json?.results) ? json.results : []).filter(
    (t) => typeof t?.previewUrl === 'string' && t.previewUrl.startsWith('http')
  );
  if (tracks.length === 0) return null;

  // Preferir la versión original frente a covers/karaoke salvo que el usuario haya pedido karaoke/cover
  const userAskedCover = COVER_OR_KARAOKE_REGEX.test(query);
  const picked =
    (!userAskedCover &&
      tracks.find(
        (t) =>
          !COVER_OR_KARAOKE_REGEX.test(`${t.trackName || ''} ${t.artistName || ''} ${t.collectionName || ''}`)
      )) ||
    tracks[0];

  const buffer = await downloadPreviewBuffer(picked.previewUrl);
  if (!buffer) return null;

  const isMp3 = picked.previewUrl.toLowerCase().includes('.mp3');
  const title = picked.trackName || query;
  const artist = picked.artistName || 'Artista desconocido';

  return {
    title,
    artist,
    album: picked.collectionName || '',
    link: picked.trackViewUrl || '',
    source: 'Apple Music / iTunes',
    buffer,
    mimeType: isMp3 ? 'audio/mpeg' : 'audio/mp4',
    fileName: buildSafeFileName(title, artist, isMp3 ? 'mp3' : 'm4a'),
  };
}

/**
 * Respaldo oficial en Deezer (preview de 30s en MP3 puro).
 * @param {string} query
 */
async function searchDeezerPreview(query) {
  const url = `https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=6`;

  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!res.ok) return null;

  const json = await res.json();
  const tracks = (Array.isArray(json?.data) ? json.data : []).filter(
    (t) => typeof t?.preview === 'string' && t.preview.startsWith('http')
  );
  if (tracks.length === 0) return null;

  const userAskedCover = COVER_OR_KARAOKE_REGEX.test(query);
  const picked =
    (!userAskedCover &&
      tracks.find(
        (t) =>
          !COVER_OR_KARAOKE_REGEX.test(`${t.title || ''} ${t.artist?.name || ''} ${t.album?.title || ''}`)
      )) ||
    tracks[0];

  const buffer = await downloadPreviewBuffer(picked.preview);
  if (!buffer) return null;

  const title = picked.title || query;
  const artist = picked.artist?.name || 'Artista desconocido';

  return {
    title,
    artist,
    album: picked.album?.title || '',
    link: picked.link || '',
    source: 'Deezer',
    buffer,
    mimeType: 'audio/mpeg',
    fileName: buildSafeFileName(title, artist, 'mp3'),
  };
}

/**
 * Busca una canción oficial y descarga su preview de 30 segundos listo para enviar por WhatsApp.
 * Prioriza iTunes (suele traer el coro/parte más conocida) y cae automáticamente a Deezer (MP3).
 *
 * @param {string} rawQuery
 * @returns {Promise<{
 *   title: string,
 *   artist: string,
 *   album: string,
 *   link: string,
 *   source: string,
 *   buffer: Buffer,
 *   mimeType: string,
 *   fileName: string,
 * } | null>}
 */
export async function searchAndDownloadMusicPreview(rawQuery) {
  let query = String(rawQuery || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!query) return null;

  // Permite elegir proveedor para probar otro recorte de 30s: ej. `!musica deezer Despacito`
  let preferDeezer = false;
  if (/^deezer\s+/i.test(query)) {
    preferDeezer = true;
    query = query.replace(/^deezer\s+/i, '').trim();
  } else if (/^(itunes|apple)\s+/i.test(query)) {
    query = query.replace(/^(itunes|apple)\s+/i, '').trim();
  }
  if (!query) return null;

  const providers = preferDeezer
    ? [
        { name: 'Deezer', fn: searchDeezerPreview },
        { name: 'iTunes', fn: searchItunesPreview },
      ]
    : [
        { name: 'iTunes', fn: searchItunesPreview },
        { name: 'Deezer', fn: searchDeezerPreview },
      ];

  for (const provider of providers) {
    try {
      const track = await provider.fn(query);
      if (track) {
        try {
          const ext = track.mimeType === 'audio/mp4' ? 'm4a' : 'mp3';
          const normalized = await transcodeToWhatsAppMusicMp3(track.buffer, ext);
          return {
            ...track,
            buffer: normalized.buffer,
            mimeType: normalized.mimeType,
            seconds: normalized.seconds,
            fileName: buildSafeFileName(track.title, track.artist, 'mp3'),
          };
        } catch (transcodeErr) {
          console.warn(`[Music] No se pudo normalizar MP3 (${transcodeErr.message}); enviando original.`);
          return { ...track, seconds: 30 };
        }
      }
    } catch (err) {
      console.warn(`[Music] Error consultando ${provider.name} (${err.message}).`);
    }
  }

  return null;
}
