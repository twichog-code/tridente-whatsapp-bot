import { GoogleGenAI } from '@google/genai';
import QRCode from 'qrcode';
import sharp from 'sharp';
import { transcodeToWhatsAppVoiceNote } from './audioTranscodeService.js';

const TTS_MODELS = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'];
const GEMINI_IMAGE_MODELS = ['gemini-3.1-flash-lite-image', 'gemini-3.1-flash-image'];

const TTS_TIMEOUT_MS = 30_000;
const IMAGE_TIMEOUT_MS = 35_000;
const COOLDOWN_429_MS = 30 * 60 * 1000; // 30 min si el tier actual tiene cuota 0 o rate limit
const COOLDOWN_503_MS = 60 * 1000;

const USER_AGENT =
  'TridenteWhatsAppBot/1.0 (https://github.com/twichog-code/tridente-whatsapp-bot)';

const modelCooldownUntil = new Map();
let aiClient = null;

function getClient() {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error('Falta GEMINI_API_KEY para usar funciones de voz/imagen de Gemini.');
    }
    aiClient = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' });
  }
  return aiClient;
}

function isCoolingDown(model) {
  return (modelCooldownUntil.get(model) || 0) > Date.now();
}

function markFailure(model, err) {
  const status = err?.status || err?.statusCode || err?.rawResponse?.status;
  const msg = String(err?.message || '').toLowerCase();
  if (status === 429 || status === 404 || msg.includes('rate limit') || msg.includes('quota')) {
    modelCooldownUntil.set(model, Date.now() + COOLDOWN_429_MS);
  } else if (status === 503 || status === 504 || msg.includes('timeout') || msg.includes('high demand')) {
    modelCooldownUntil.set(model, Date.now() + COOLDOWN_503_MS);
  }
}

/**
 * Limpia formato Markdown, enlaces largos y caracteres de código para que la voz suene 100% natural.
 * @param {string} rawText
 * @returns {string}
 */
export function cleanTextForSpeech(rawText) {
  return String(rawText || '')
    .replace(/```[\s\S]*?```/g, ' (bloque de código) ')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[*_~`#>]+/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 750);
}

/**
 * Genera una nota de voz hablada en español latinoamericano vía Gemini 3.8 TTS (MP3 reproducible como PTT en WhatsApp).
 * @param {string} rawText
 * @returns {Promise<{ buffer: Buffer, mimeType: string, model: string }>}
 */
export async function generateVoiceNote(rawText) {
  const spokenText = cleanTextForSpeech(rawText);
  if (!spokenText) {
    throw new Error('No hay texto válido para convertir en nota de voz.');
  }

  const client = getClient();
  const ordered = [
    ...TTS_MODELS.filter((m) => !isCoolingDown(m)),
    ...TTS_MODELS.filter((m) => isCoolingDown(m)),
  ];

  let lastError = null;
  for (const model of ordered) {
    try {
      const res = await client.interactions.create(
        {
          model,
          store: false,
          input: spokenText,
          response_format: { type: 'audio', mime_type: 'audio/mp3' },
          generation_config: {
            speech_config: [{ language: 'es-419', voice: 'Puck' }],
          },
        },
        { retries: { strategy: 'none' }, timeout_ms: TTS_TIMEOUT_MS }
      );

      const audio = res?.output_audio;
      if (!audio?.data) {
        throw new Error(`El modelo ${model} no devolvió datos de audio.`);
      }

      const mp3Buffer = Buffer.from(audio.data, 'base64');
      if (mp3Buffer.length < 1024) {
        throw new Error(`Audio vacío devuelto por ${model}.`);
      }

      // WhatsApp exige OGG/Opus (audio/ogg; codecs=opus) + duración + waveform para reproducir notas de voz (ptt: true)
      const pttAudio = await transcodeToWhatsAppVoiceNote(mp3Buffer, 'mp3');

      modelCooldownUntil.delete(model);
      console.log(
        `[Voice] Nota de voz OGG/Opus generada con ${model} (${(pttAudio.buffer.length / 1024).toFixed(1)} KB, ${pttAudio.seconds}s).`
      );
      return {
        buffer: pttAudio.buffer,
        mimeType: pttAudio.mimeType,
        seconds: pttAudio.seconds,
        waveform: pttAudio.waveform,
        model,
      };
    } catch (err) {
      lastError = err;
      markFailure(model, err);
      console.warn(`[Voice] Falló ${model}: ${err?.message || err}`);
    }
  }

  throw lastError || new Error('No se pudo generar la nota de voz en este momento.');
}

/**
 * Intenta generar una imagen usando Gemini Image (Nano Banana 2) si la API key tiene cuota activa.
 * @param {string} prompt
 * @returns {Promise<{ buffer: Buffer, mimeType: string, provider: string } | null>}
 */
async function tryGeminiImageGeneration(prompt) {
  if (!process.env.GEMINI_API_KEY) return null;

  const readyModels = GEMINI_IMAGE_MODELS.filter((m) => !isCoolingDown(m));
  if (readyModels.length === 0) return null;

  const client = getClient();
  for (const model of readyModels) {
    try {
      const res = await client.interactions.create(
        {
          model,
          store: false,
          input: prompt,
          response_format: { type: 'image', aspect_ratio: '1:1' },
        },
        { retries: { strategy: 'none' }, timeout_ms: IMAGE_TIMEOUT_MS }
      );

      const img = res?.output_image;
      if (img?.data) {
        const buffer = Buffer.from(img.data, 'base64');
        const meta = await sharp(buffer).metadata();
        if (meta.width >= 200 && meta.height >= 200) {
          modelCooldownUntil.delete(model);
          return {
            buffer,
            mimeType: img.mime_type || 'image/png',
            provider: model,
          };
        }
      }
    } catch (err) {
      markFailure(model, err);
      console.warn(`[ImageGen] ${model} no disponible (${err?.status || err?.message?.slice(0, 80)}); usando respaldo gratuito.`);
    }
  }

  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Respaldo gratuito automático con Pollinations Flux (con reintento ante 503 o espera corta de rate limit).
 * @param {string} prompt
 * @returns {Promise<{ buffer: Buffer, mimeType: string, provider: string }>}
 */
async function generateWithPollinationsFlux(prompt) {
  const maxAttempts = 2;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const seed = Math.floor(Math.random() * 1_000_000_000);
    const url =
      `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}` +
      `?width=768&height=768&nologo=true&model=flux&seed=${seed}`;

    const headers = { 'User-Agent': USER_AGENT };
    if (process.env.POLLINATIONS_API_KEY) {
      headers.Authorization = `Bearer ${process.env.POLLINATIONS_API_KEY}`;
    }

    try {
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
      });

      if (res.ok) {
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (!contentType.startsWith('image/')) {
          throw new Error(`Respuesta no válida del generador de imágenes (${contentType || 'desconocido'}).`);
        }

        const buffer = Buffer.from(await res.arrayBuffer());
        const meta = await sharp(buffer).metadata();
        if (!meta.width || meta.width < 200 || !meta.height || meta.height < 200) {
          throw new Error('La imagen generada llegó dañada o demasiado pequeña.');
        }

        return {
          buffer,
          mimeType: contentType.split(';')[0] || 'image/jpeg',
          provider: 'Flux (Pollinations)',
        };
      }

      const errText = await res.text().catch(() => '');
      if (res.status === 402 || res.status === 429) {
        const retryMatch = errText.match(/retry after\s+(\d+)\s*s/i);
        const retrySec = retryMatch ? Number(retryMatch[1]) : 45;
        if (attempt < maxAttempts && retrySec > 0 && retrySec <= 12) {
          console.warn(`[ImageGen] Pollinations pidió esperar ${retrySec}s; reintentando...`);
          await sleep((retrySec + 1) * 1000);
          continue;
        }
        const friendly = new Error(
          `El generador gratuito de imágenes está enfriando un momento. Inténtalo de nuevo en unos ${Math.min(Math.max(retrySec, 15), 60)} segundos.`
        );
        friendly.isUserFriendly = true;
        throw friendly;
      }

      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < maxAttempts) {
        console.warn(`[ImageGen] Pollinations Flux HTTP ${res.status}; reintentando en 2.5s...`);
        await sleep(2500);
        continue;
      }

      throw new Error(`Pollinations Flux HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
      if (err?.isUserFriendly) throw err;
      if (attempt < maxAttempts) {
        console.warn(`[ImageGen] Error en intento ${attempt} (${err?.message || err}); reintentando...`);
        await sleep(2500);
      }
    }
  }

  throw lastError || new Error('No se pudo generar la imagen en este momento.');
}

/**
 * Genera una imagen a partir de una descripción en español o inglés.
 * Prioriza Gemini Image si tiene cuota y cae automáticamente a Pollinations Flux gratuito.
 * @param {string} rawPrompt
 * @returns {Promise<{ buffer: Buffer, mimeType: string, provider: string }>}
 */
export async function generateImageFromPrompt(rawPrompt) {
  const prompt = String(rawPrompt || '').replace(/\s+/g, ' ').trim().slice(0, 350);
  if (!prompt) {
    throw new Error('Describe la imagen que quieres crear después de !imagina.');
  }

  const geminiResult = await tryGeminiImageGeneration(prompt);
  if (geminiResult) {
    console.log(`[ImageGen] Imagen generada con ${geminiResult.provider}.`);
    return geminiResult;
  }

  const fluxResult = await generateWithPollinationsFlux(prompt);
  console.log(
    `[ImageGen] Imagen generada con ${fluxResult.provider} (${(fluxResult.buffer.length / 1024).toFixed(1)} KB).`
  );
  return fluxResult;
}

const IMAGE_DOWNLOAD_TIMEOUT_MS = 9000;
const MAX_WEB_IMAGE_BYTES = 8 * 1024 * 1024;
const BLOCKED_IMAGE_URL_REGEX = /(\.svg(\?|$)|\.gif(\?|$)|\/favicon|logo-small|sprite|1x1|pixel\.|doubleclick|googlesyndication)/i;

/**
 * Descarga una imagen desde una URL y la normaliza a JPEG limpio (>= 200x200) para WhatsApp.
 * @param {string} url
 * @returns {Promise<Buffer | null>}
 */
async function downloadAndValidateWebImage(url) {
  if (!url || !/^https?:\/\//i.test(url) || BLOCKED_IMAGE_URL_REGEX.test(url)) {
    return null;
  }

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        Accept: 'image/jpeg,image/png,image/webp,image/*,*/*;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT_MS),
    });

    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct && !ct.startsWith('image/') && !ct.includes('octet-stream')) return null;
    if (ct.includes('svg') || ct.includes('gif')) return null;

    const raw = Buffer.from(await res.arrayBuffer());
    if (raw.length < 4096 || raw.length > MAX_WEB_IMAGE_BYTES) return null;

    const meta = await sharp(raw).metadata();
    if (!meta.width || !meta.height || meta.width < 200 || meta.height < 200) {
      return null;
    }

    // Normalizar a JPEG (máx 1280px) para compatibilidad total y carga rápida en WhatsApp
    const jpegBuffer = await sharp(raw)
      .rotate()
      .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 88 })
      .toBuffer();

    return jpegBuffer;
  } catch {
    return null;
  }
}

/**
 * Busca fotos reales en internet vía Tavily (`include_images: true`).
 * @param {string} query
 * @returns {Promise<Buffer | null>}
 */
async function searchImageWithTavily(query) {
  const apiKey = process.env.TAVILY_API_KEY?.trim();
  if (!apiKey) return null;

  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      search_depth: 'basic',
      max_results: 5,
      include_images: true,
      include_answer: false,
    }),
    signal: AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT_MS),
  });

  if (!res.ok) return null;
  const data = await res.json();
  const candidates = (Array.isArray(data?.images) ? data.images : [])
    .map((item) => (typeof item === 'string' ? item : item?.url))
    .filter(Boolean)
    .slice(0, 6);

  for (const imgUrl of candidates) {
    const buf = await downloadAndValidateWebImage(imgUrl);
    if (buf) return buf;
  }

  return null;
}

/**
 * Respaldo gratuito en Wikimedia Commons para fotos reales de lugares, personas, animales, comida, etc.
 * @param {string} query
 * @returns {Promise<Buffer | null>}
 */
async function searchImageWithWikimedia(query) {
  const url =
    'https://commons.wikimedia.org/w/api.php' +
    `?action=query&generator=search&gsrnamespace=6&gsrlimit=6&gsrsearch=${encodeURIComponent(query)}` +
    '&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=1024&format=json';

  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT_MS),
  });

  if (!res.ok) return null;
  const data = await res.json();
  const pages = Object.values(data?.query?.pages || {});

  for (const page of pages) {
    const info = page?.imageinfo?.[0];
    const mime = (info?.mime || '').toLowerCase();
    if (!info || (!mime.includes('jpeg') && !mime.includes('png'))) continue;
    if ((info.width || 0) < 250 || (info.height || 0) < 250) continue;

    const imgUrl = info.thumburl || info.url;
    const buf = await downloadAndValidateWebImage(imgUrl);
    if (buf) return buf;
  }

  return null;
}

/**
 * Busca una foto real en internet (Tavily -> Wikimedia Commons) y, si no encuentra una escena real,
 * genera la imagen automáticamente con IA.
 * @param {string} rawQuery
 * @returns {Promise<{ buffer: Buffer, mimeType: string, provider: string, isGenerated: boolean }>}
 */
export async function searchWebImage(rawQuery) {
  const query = String(rawQuery || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  if (!query) {
    throw new Error('Escribe qué foto o imagen quieres buscar, pana.');
  }

  try {
    const tavilyBuf = await searchImageWithTavily(query);
    if (tavilyBuf) {
      console.log(`[ImageSearch] Foto real encontrada vía Tavily (${(tavilyBuf.length / 1024).toFixed(1)} KB).`);
      return { buffer: tavilyBuf, mimeType: 'image/jpeg', provider: 'Web (Tavily)', isGenerated: false };
    }
  } catch (err) {
    console.warn(`[ImageSearch] Falló Tavily (${err?.message || err}); probando Wikimedia.`);
  }

  try {
    const wikiBuf = await searchImageWithWikimedia(query);
    if (wikiBuf) {
      console.log(`[ImageSearch] Foto real encontrada vía Wikimedia (${(wikiBuf.length / 1024).toFixed(1)} KB).`);
      return { buffer: wikiBuf, mimeType: 'image/jpeg', provider: 'Wikimedia Commons', isGenerated: false };
    }
  } catch (err) {
    console.warn(`[ImageSearch] Falló Wikimedia (${err?.message || err}); usando generación IA.`);
  }

  const aiResult = await generateImageFromPrompt(query);
  return { ...aiResult, isGenerated: true };
}

/**
 * Escapa caracteres especiales para el estándar oficial de QR de redes Wi-Fi (`WIFI:T:WPA;S:...;P:...;;`).
 */
function escapeWifiField(str) {
  return String(str || '').replace(/([\\;,:"])/g, '\\$1');
}

/**
 * Genera un código QR nítido en PNG (512x512) para texto, enlaces, Pago Móvil o Wi-Fi (`wifi Nombre | Clave`).
 * @param {string} rawInput
 * @returns {Promise<{ buffer: Buffer, payload: string, isWifi: boolean, label: string }>}
 */
export async function generateQrCodePng(rawInput) {
  const clean = String(rawInput || '').trim().slice(0, 900);
  if (!clean) {
    throw new Error('Escribe el texto, enlace o datos después de !qr.');
  }

  let payload = clean;
  let isWifi = false;
  let label = clean.slice(0, 100);

  const wifiMatch = clean.match(/^wifi\s+([^|]+)\|(.+)$/i);
  if (wifiMatch) {
    const ssid = wifiMatch[1].trim();
    const password = wifiMatch[2].trim();
    if (ssid) {
      isWifi = true;
      payload = `WIFI:T:WPA;S:${escapeWifiField(ssid)};P:${escapeWifiField(password)};;`;
      label = `Wi-Fi: ${ssid}`;
    }
  }

  const buffer = await QRCode.toBuffer(payload, {
    type: 'png',
    width: 512,
    margin: 3,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#111111',
      light: '#FFFFFF',
    },
  });

  return { buffer, payload, isWifi, label };
}
