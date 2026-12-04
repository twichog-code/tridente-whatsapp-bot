import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import {
  MAX_DOCUMENT_BYTES,
  MAX_VIDEO_BYTES,
  UnsupportedDocumentError,
  prepareDocumentForGemini,
} from './documentService.js';
import {
  generateImageFromPrompt,
  generateQrCodePng,
  generateVoiceNote,
  searchWebImage,
} from './creativeService.js';
import {
  clearConversationHistory,
  generateReply,
} from './geminiService.js';
import { searchAndDownloadMusicPreview } from './musicService.js';
import {
  convertStickerToImage,
  createMemeStickerFromImage,
  createStickerFromImage,
  createStickerFromText,
} from './stickerService.js';
import { useSupabaseAuthState } from './supabaseAuthState.js';

const AUTH_DIR = 'auth_info';
const INITIAL_RECONNECT_DELAY_MS = 3000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const COMMAND_PREFIX = '!';
const STICKER_CMD_REGEX = /^(sticker|s)(?:\s+([\s\S]+))?$/i;
const MUSIC_CMD_REGEX = /^(m[uú]sica|canci[oó]n|mp3|song)(?:\s+([\s\S]+))?$/i;
const VOICE_CMD_REGEX = /^(voz|lee|habla)(?:\s+([\s\S]+))?$/i;
const IMAGINE_CMD_REGEX = /^(imagina|dibuja|dib[uú]jame|genera|gen[eé]rame)(?:\s+([\s\S]+))?$/i;
const NATURAL_IMAGINE_REGEX =
  /^(?:por\s+favor\s+)?(?:crea|cr[eé]ame|haz|hazme|dis[eñ]a|dis[eñ]ame|pinta|p[ií]ntame|genera|gen[eé]rame)\s+(?:un[ao]?\s+)?(?:imagen|foto|dibujo|ilustraci[oó]n|logo|meme|arte)\s+(?:de|del|sobre|con)?\s*([\s\S]+)$/i;
const EXPLICIT_IMAGE_SEARCH_REGEX = /^(?:buscar?foto|buscar?imagen|fotoweb|imgweb)(?:\s+([\s\S]+))?$/i;
const DIRECT_PHOTO_OF_REGEX = /^(?:foto|imagen|img)\s+(?:de|del)\s+([\s\S]+)$/i;
const NATURAL_IMAGE_SEARCH_REGEX =
  /^(?:por\s+favor\s+)?(?:m[aá]ndame|manda|env[ií]ame|env[ií]a|dame|b[uú]scame|busca|mu[eé]strame|muestra|p[aá]same|pasa|quiero|tr[aá]eme)\s+(?:un[ao]?\s+)?(?:foto|imagen|fotograf[ií]a|pic)\s+(?:de|del|sobre)\s+([\s\S]+)$/i;
const QR_CMD_REGEX = /^qr(?:\s+([\s\S]+))?$/i;
const HELP_CMD_REGEX = /^(ayuda|help|menu|menú|comandos)$/i;
const TO_PHOTO_CMD_REGEX = /^(foto|img|imagen)$/i;
const MIN_USER_INTERVAL_MS = 3000;
const MAX_REPLIES_PER_MINUTE = 15;
const MAX_WA_MESSAGE_CHARS = 3500;
const MAX_PASSIVE_GROUP_MESSAGES = 8;
const PASSIVE_GROUP_TTL_MS = 15 * 60 * 1000; // 15 min para no mezclar charlas viejas con temas nuevos
const MAX_GROUPS_TRACKED = 100;

let activeSocket = null;
let reconnectTimer = null;
let offlineDrainTimer = null;
let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
let isShuttingDown = false;
let connectionStatus = 'disconnected';
let authStorageMode = 'local';
let lastWhatsAppError = null;
let lastOpenAt = null;
let lastUpsertAt = null;
let lastEventSummary = null;
let lastBaileysError = null;
let recentBaileysWarns = [];
let rawMessageCount = 0;
let lastRawMessageAt = null;
let lastRawMessageInfo = null;
let recentIbEvents = [];
let activeIqStatus = null;
let receivedPendingNotifications = null;
let offlineBatchesRequested = 0;

const sentByBotIds = new Set();
const recentBotReplies = new Map();
const lastReplyBySender = new Map();
const recentGlobalReplyTimestamps = [];
// Caché pasivo de nombres visibles de participantes en grupos: Map<participantUser, pushName>
const participantNames = new Map();
// Mapa LID <-> PN en Baileys v7 para no dividir el historial de un chat privado en dos sesiones
const canonicalChatIds = new Map();
// Buffer pasivo acotado de los últimos mensajes normales por grupo (solo RAM, expira en 15 min)
const groupPassiveBuffer = new Map();
// Cola secuencial por chat para evitar choques de historial cuando 2 personas escriben `!` a la vez
const chatExecutionQueues = new Map();

/**
 * Logger mínimo compatible con ILogger de Baileys v7:
 * silencia trazas ruidosas, pero muestra errores reales en consola.
 */
const baileysLogger = {
  level: 'error',
  child() {
    return baileysLogger;
  },
  trace() {},
  debug() {},
  info() {},
  warn(obj, msg) {
    const text =
      typeof obj === 'string'
        ? obj
        : `${msg || ''} ${obj instanceof Error ? obj.message : obj?.err?.message || obj?.error?.message || ''}`.trim();
    const entry = `${new Date().toISOString()} ${text || 'warn'}`.slice(0, 180);
    recentBaileysWarns = [...recentBaileysWarns.slice(-4), entry];
    console.warn('[Baileys Warn]', text || obj || '');
  },
  error(obj, msg) {
    const text =
      typeof obj === 'string'
        ? obj
        : `${msg || ''} ${obj instanceof Error ? obj.message : obj?.err?.message || obj?.error?.message || ''}`.trim();
    lastBaileysError = `${new Date().toISOString()} ${text || 'error'}`.slice(0, 180);
    console.error('[Baileys Error]', msg || '', obj instanceof Error ? obj.message : obj || '');
  },
};

/**
 * Devuelve el estado actual de la conexión de WhatsApp.
 * @returns {'disconnected' | 'connecting' | 'qr' | 'pairing' | 'open' | 'logged_out'}
 */
export function getConnectionStatus() {
  return connectionStatus;
}

/**
 * Devuelve el modo de almacenamiento de sesión activo ('supabase' o 'local').
 * @returns {'supabase' | 'local'}
 */
export function getAuthStorageMode() {
  return authStorageMode;
}

/**
 * Devuelve el último error de conexión/arranque de WhatsApp (o null si está limpio), útil para `/health`.
 * @returns {string | null}
 */
export function getLastWhatsAppError() {
  return lastWhatsAppError;
}

/**
 * Devuelve telemetría segura (sin contenido privado) del socket y último evento para `/health`.
 */
export function getWhatsAppDiagnostics() {
  return {
    wsOpen: Boolean(activeSocket?.ws?.isOpen),
    me: activeSocket?.user?.id ? maskJid(activeSocket.user.id) : null,
    lastOpenAt,
    activeIqStatus,
    receivedPendingNotifications,
    offlineBatchesRequested,
    rawMessageCount,
    lastRawMessageAt,
    lastRawMessageInfo,
    recentIbEvents,
    lastUpsertAt,
    lastEvent: lastEventSummary,
    recentBaileysWarns,
    lastBaileysError,
  };
}

/**
 * Inicializa el estado de autenticación usando Supabase si SUPABASE_URL y SUPABASE_KEY están definidos;
 * de lo contrario usa useMultiFileAuthState('auth_info') como respaldo local.
 */
async function resolveAuthState() {
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const supabaseKey = process.env.SUPABASE_KEY?.trim();

  if (supabaseUrl && supabaseKey) {
    authStorageMode = 'supabase';
    console.log('[WhatsApp] Usando sesión persistente en Supabase (tabla: whatsapp_auth).');
    return useSupabaseAuthState(supabaseUrl, supabaseKey);
  }

  authStorageMode = 'local';
  console.log(
    `[WhatsApp] SUPABASE_URL/SUPABASE_KEY no configuradas; usando sesión local en "${AUTH_DIR}".`
  );
  return useMultiFileAuthState(AUTH_DIR);
}

const MIN_KNOWN_WA_VERSION = [2, 3000, 1056633114];
let cachedLatestWaVersion = null;

/**
 * Obtiene la versión real más reciente de WhatsApp Web directamente desde web.whatsapp.com/sw.js.
 * Cachea la última versión válida en RAM y nunca retrocede a revisiones viejas que WhatsApp rechaza con 405.
 * @returns {Promise<[number, number, number]>}
 */
async function resolveLatestWaVersion() {
  try {
    const waWeb = await fetchLatestWaWebVersion();
    if (waWeb?.isLatest && Array.isArray(waWeb.version) && waWeb.version[2] >= MIN_KNOWN_WA_VERSION[2]) {
      cachedLatestWaVersion = waWeb.version;
      return waWeb.version;
    }
  } catch (err) {
    console.warn(`[WhatsApp] Falló fetchLatestWaWebVersion (${err?.message || err}); usando respaldo.`);
  }

  if (cachedLatestWaVersion) {
    return cachedLatestWaVersion;
  }

  try {
    const fallback = await fetchLatestBaileysVersion();
    if (Array.isArray(fallback?.version) && fallback.version[2] >= MIN_KNOWN_WA_VERSION[2]) {
      return fallback.version;
    }
  } catch (err) {
    console.warn(`[WhatsApp] Falló fetchLatestBaileysVersion (${err?.message || err}); usando versión reciente.`);
  }

  return MIN_KNOWN_WA_VERSION;
}

/**
 * Desenvuelve recursivamente wrappers de mensajes efímeros, visualización única o documentos con caption.
 * @param {object} rawContent
 * @returns {object | null}
 */
function unwrapMessageContent(rawContent) {
  let content = rawContent;
  if (!content) return null;

  for (let depth = 0; depth < 6; depth++) {
    if (content.deviceSentMessage?.message) {
      content = content.deviceSentMessage.message;
    } else if (content.ephemeralMessage?.message) {
      content = content.ephemeralMessage.message;
    } else if (content.viewOnceMessage?.message) {
      content = content.viewOnceMessage.message;
    } else if (content.viewOnceMessageV2?.message) {
      content = content.viewOnceMessageV2.message;
    } else if (content.viewOnceMessageV2Extension?.message) {
      content = content.viewOnceMessageV2Extension.message;
    } else if (content.documentWithCaptionMessage?.message) {
      content = content.documentWithCaptionMessage.message;
    } else if (content.editedMessage?.message) {
      content = content.editedMessage.message;
    } else if (content.associatedChildMessage?.message) {
      content = content.associatedChildMessage.message;
    } else if (content.botInvokeMessage?.message) {
      content = content.botInvokeMessage.message;
    } else {
      break;
    }
  }

  return content;
}

/**
 * Extrae el texto plano (o caption de foto/video/documento) de un mensaje de Baileys.
 * @param {object} msg
 * @returns {string | null}
 */
export function extractMessageText(msg) {
  const content = unwrapMessageContent(msg?.message);
  if (!content) return null;

  const text =
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.ptvMessage?.caption ||
    content.documentMessage?.caption ||
    null;

  return typeof text === 'string' && text.trim().length > 0 ? text.trim() : null;
}

/**
 * Extrae metadatos unificados de un documento, foto, video, nota de video (`ptvMessage`) o audio/nota de voz (`audioMessage`).
 * @param {object} unwrappedContent
 * @returns {{ mediaKind: 'document' | 'image' | 'video' | 'audio', mimetype: string, fileName: string, fileLength: number } | null}
 */
function pickMediaMetadata(unwrappedContent) {
  if (unwrappedContent?.documentMessage) {
    const doc = unwrappedContent.documentMessage;
    return {
      mediaKind: 'document',
      mimetype: doc.mimetype || '',
      fileName: doc.fileName || 'documento',
      fileLength: Number(doc.fileLength || 0),
    };
  }
  if (unwrappedContent?.imageMessage) {
    const img = unwrappedContent.imageMessage;
    return {
      mediaKind: 'image',
      mimetype: img.mimetype || 'image/jpeg',
      fileName: 'foto.jpg',
      fileLength: Number(img.fileLength || 0),
    };
  }
  const vid = unwrappedContent?.videoMessage || unwrappedContent?.ptvMessage;
  if (vid) {
    return {
      mediaKind: 'video',
      mimetype: vid.mimetype || 'video/mp4',
      fileName: unwrappedContent?.ptvMessage ? 'nota_de_video.mp4' : 'video.mp4',
      fileLength: Number(vid.fileLength || 0),
    };
  }
  if (unwrappedContent?.audioMessage) {
    const aud = unwrappedContent.audioMessage;
    const isVoiceNote = Boolean(aud.ptt);
    const mime = String(aud.mimetype || 'audio/ogg; codecs=opus').toLowerCase();
    let ext = 'ogg';
    if (!isVoiceNote) {
      if (mime.includes('mpeg') || mime.includes('mp3')) ext = 'mp3';
      else if (mime.includes('mp4') || mime.includes('m4a')) ext = 'm4a';
      else if (mime.includes('wav')) ext = 'wav';
      else if (mime.includes('aac')) ext = 'aac';
      else if (mime.includes('flac')) ext = 'flac';
    }
    return {
      mediaKind: 'audio',
      mimetype: aud.mimetype || 'audio/ogg; codecs=opus',
      fileName: isVoiceNote ? 'nota_de_voz.ogg' : `audio.${ext}`,
      fileLength: Number(aud.fileLength || 0),
    };
  }
  if (unwrappedContent?.stickerMessage) {
    const st = unwrappedContent.stickerMessage;
    return {
      mediaKind: 'sticker',
      mimetype: st.mimetype || 'image/webp',
      fileName: st.isAnimated ? 'sticker_animado.webp' : 'sticker.webp',
      fileLength: Number(st.fileLength || 0),
    };
  }
  return null;
}

/**
 * Resuelve una clave canónica única por chat (unifica `@lid` y `@s.whatsapp.net` de Baileys v7 en chats privados)
 * para que la memoria y la cola del chat nunca se partan en dos historiales separados.
 * @param {object} msg
 * @returns {string}
 */
export function resolveCanonicalChatId(msg) {
  const remoteJid = msg?.key?.remoteJid || '';
  if (!remoteJid || remoteJid.endsWith('@g.us')) {
    return remoteJid;
  }

  const altJid = msg?.key?.remoteJidAlt || '';
  if (remoteJid.endsWith('@lid') && altJid.endsWith('@s.whatsapp.net')) {
    setBoundedMap(canonicalChatIds, remoteJid, altJid, 1000);
    return altJid;
  }
  if (remoteJid.endsWith('@s.whatsapp.net') && altJid.endsWith('@lid')) {
    setBoundedMap(canonicalChatIds, altJid, remoteJid, 1000);
    return remoteJid;
  }

  return canonicalChatIds.get(remoteJid) || remoteJid;
}

/**
 * Busca si el mensaje actual adjunta una foto/sticker/video/audio/documento o responde/cita uno previo.
 * Cuando es una cita, también conserva quién envió ese archivo/audio original y su texto/caption si tenía,
 * evitando que el bot confunda quién mandó una nota de voz o foto en grupos y chats privados.
 * @param {object} msg
 * @returns {{
 *   targetMsg: object,
 *   docMsg: { mediaKind: string, mimetype: string, fileName: string, fileLength: number },
 *   isQuoted: boolean,
 *   quotedAuthor: string,
 *   quotedCaption: string,
 * } | null}
 */
export function extractDocumentSource(msg) {
  const content = unwrapMessageContent(msg?.message);
  if (!content) return null;

  // Caso 1: foto, video, audio o documento enviado directamente (con caption iniciando en `!`)
  const directMeta = pickMediaMetadata(content);
  if (directMeta) {
    return {
      targetMsg: msg,
      docMsg: directMeta,
      isQuoted: false,
      quotedAuthor: '',
      quotedCaption: '',
    };
  }

  // Caso 2: respuesta/cita a un mensaje previo que contenía foto, sticker, video, audio o documento
  const contextInfo = content.extendedTextMessage?.contextInfo;
  if (contextInfo?.quotedMessage) {
    const quotedContent = unwrapMessageContent(contextInfo.quotedMessage);
    const quotedMeta = pickMediaMetadata(quotedContent);
    if (quotedMeta) {
      const quotedUserId = normalizeJidUser(contextInfo.participant);
      const quotedAuthor =
        (quotedUserId && participantNames.get(quotedUserId)) ||
        (quotedUserId ? `Participante ${quotedUserId.slice(-4)}` : '');
      const quotedCaption = extractMessageText({ message: quotedContent }) || '';

      return {
        targetMsg: {
          key: {
            remoteJid: msg.key?.remoteJid,
            id: contextInfo.stanzaId,
            participant: contextInfo.participant,
          },
          // Usar el contenido ya desenvuelto garantiza que downloadMediaMessage funcione incluso con wrappers anidados
          message: quotedContent,
        },
        docMsg: quotedMeta,
        isQuoted: true,
        quotedAuthor,
        quotedCaption,
      };
    }
  }

  return null;
}

/**
 * Extrae el identificador base de un JID (sin sufijo `:XX` ni dominio `@...`).
 * @param {string} jid
 * @returns {string}
 */
function normalizeJidUser(jid) {
  if (!jid || typeof jid !== 'string') return '';
  return jid.split('@')[0].split(':')[0];
}

/**
 * Guarda un valor en un Map acotado para evitar crecimiento ilimitado de RAM en Render.
 */
function setBoundedMap(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

/**
 * Registra pasivamente el nombre visible (`pushName`) de cada participante en grupos
 * (tanto su JID principal como su JID alternativo LID/PN en Baileys v7)
 * para reconocer siempre a varias personas incluso al responder/citar mensajes anteriores.
 * @param {object} msg
 */
function rememberGroupParticipant(msg) {
  const name = msg?.pushName?.trim();
  if (!name) return;

  const candidateJids = [msg?.key?.participant, msg?.key?.participantAlt].filter(Boolean);
  for (const jid of candidateJids) {
    const userId = normalizeJidUser(jid);
    if (userId) {
      setBoundedMap(participantNames, userId, name, 2000);
    }
  }
}

/**
 * Resuelve el ID y nombre legible de quien habla (clave para distinguir múltiples personas en grupos).
 * @param {object} sock
 * @param {object} msg
 * @param {boolean} isGroup
 * @returns {{ senderId: string, senderName: string }}
 */
export function resolveSenderInfo(sock, msg, isGroup) {
  if (msg?.key?.fromMe) {
    const ownId =
      normalizeJidUser(sock?.user?.id) ||
      normalizeJidUser(sock?.authState?.creds?.me?.id) ||
      'owner';
    const ownLid =
      normalizeJidUser(sock?.user?.lid) ||
      normalizeJidUser(sock?.authState?.creds?.me?.lid);
    const ownName =
      msg?.pushName?.trim() ||
      sock?.user?.name?.trim() ||
      sock?.authState?.creds?.me?.name?.trim() ||
      'Dueño';
    if (ownName && ownName !== 'Dueño') {
      if (ownId && ownId !== 'owner') setBoundedMap(participantNames, ownId, ownName, 2000);
      if (ownLid) setBoundedMap(participantNames, ownLid, ownName, 2000);
    }
    return { senderId: ownId, senderName: ownName };
  }

  const rawSenderJid = isGroup
    ? msg?.key?.participant || msg?.key?.participantAlt || msg?.key?.remoteJid
    : msg?.key?.remoteJid;

  const senderId = normalizeJidUser(rawSenderJid) || 'desconocido';
  const altSenderId = isGroup ? normalizeJidUser(msg?.key?.participantAlt) : '';
  const pushName = msg?.pushName?.trim();

  if (pushName) {
    setBoundedMap(participantNames, senderId, pushName, 2000);
    if (altSenderId) setBoundedMap(participantNames, altSenderId, pushName, 2000);
    return { senderId, senderName: pushName };
  }

  const cachedName = participantNames.get(senderId) || (altSenderId && participantNames.get(altSenderId));
  if (cachedName) {
    return { senderId, senderName: cachedName };
  }

  return {
    senderId,
    senderName: `Participante ${senderId.slice(-4) || 'anónimo'}`,
  };
}

/**
 * Si el mensaje cita un mensaje de texto previo en un grupo, extrae quién lo dijo y qué decía.
 * @param {object} msg
 * @returns {string}
 */
export function extractQuotedTextContext(msg) {
  const content = unwrapMessageContent(msg?.message);
  const contextInfo = content?.extendedTextMessage?.contextInfo;
  if (!contextInfo?.quotedMessage) return '';

  const quotedText = extractMessageText({ message: contextInfo.quotedMessage });
  if (!quotedText) return '';

  const quotedUserId = normalizeJidUser(contextInfo.participant);
  const quotedAuthor =
    (quotedUserId && participantNames.get(quotedUserId)) ||
    (quotedUserId ? `Participante ${quotedUserId.slice(-4)}` : 'otro mensaje');

  return `[Citando a ${quotedAuthor}: "${quotedText.slice(0, 300)}"]`;
}

/**
 * Determina si un JID debe ignorarse (estados/difusiones o canales).
 * @param {string} jid
 * @returns {boolean}
 */
function shouldIgnoreJid(jid) {
  return (
    !jid ||
    jid === 'status@broadcast' ||
    jid.endsWith('@broadcast') ||
    jid.endsWith('@newsletter')
  );
}

/**
 * Activa el bot ESTRICTA Y ÚNICAMENTE cuando el mensaje comienza con `!`.
 * Decir "tridente" o "@tridente" sin `!` al inicio NO activa el bot.
 * @param {string} rawText
 * @returns {string | null}
 */
export function extractTriggeredPrompt(rawText) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed.startsWith(COMMAND_PREFIX)) return null;

  const prompt = trimmed.slice(COMMAND_PREFIX.length).trim();
  return prompt || null;
}

/**
 * Analiza si un prompt es un comando de sticker (`!sticker`, `!s`, `!sticker <texto>`).
 * @param {string} prompt
 * @returns {{ isSticker: boolean, text: string }}
 */
export function parseStickerCommand(prompt) {
  const match = String(prompt || '').trim().match(STICKER_CMD_REGEX);
  if (!match) return { isSticker: false, text: '' };
  return {
    isSticker: true,
    text: (match[2] || '').trim(),
  };
}

/**
 * Analiza si un prompt es un comando para enviar audio musical (`!musica <canción>`, `!mp3 <canción>`).
 * @param {string} prompt
 * @returns {{ isMusic: boolean, query: string }}
 */
export function parseMusicCommand(prompt) {
  const match = String(prompt || '').trim().match(MUSIC_CMD_REGEX);
  if (!match) return { isMusic: false, query: '' };
  return {
    isMusic: true,
    query: (match[2] || '').trim(),
  };
}

/**
 * Analiza si un prompt es un comando de nota de voz (`!voz <pregunta>`, `!voz lee: <texto>`, `!lee <texto>`).
 */
export function parseVoiceCommand(prompt) {
  const match = String(prompt || '').trim().match(VOICE_CMD_REGEX);
  if (!match) return { isVoice: false, literal: false, text: '' };

  const cmd = match[1].toLowerCase();
  let text = (match[2] || '').trim();
  let literal = cmd === 'lee';

  const literalPrefix = text.match(/^(lee|di|repite)\s*:\s*([\s\S]+)$/i);
  if (literalPrefix) {
    literal = true;
    text = literalPrefix[2].trim();
  }

  return { isVoice: true, literal, text };
}

/**
 * Analiza si un prompt pide generar una imagen con IA (`!imagina <idea>`, `!imagina sticker <idea>`,
 * `!dibuja ...`, `!créame una imagen de ...`, `!hazme un logo de ...`).
 */
export function parseImagineCommand(prompt) {
  const clean = String(prompt || '').trim();
  const direct = clean.match(IMAGINE_CMD_REGEX);
  if (direct) {
    let text = (direct[2] || '').trim();
    let asSticker = false;
    if (/^sticker\s+/i.test(text)) {
      asSticker = true;
      text = text.replace(/^sticker\s+/i, '').trim();
    } else if (/^(?:un[ao]?\s+)?(?:imagen|foto|dibujo)\s+(?:de|del)\s+/i.test(text)) {
      text = text.replace(/^(?:un[ao]?\s+)?(?:imagen|foto|dibujo)\s+(?:de|del)\s+/i, '').trim();
    }
    return { isImagine: true, asSticker, prompt: text };
  }

  const natural = clean.match(NATURAL_IMAGINE_REGEX);
  if (natural) {
    return { isImagine: true, asSticker: false, prompt: natural[1].trim() };
  }

  return { isImagine: false, asSticker: false, prompt: '' };
}

/**
 * Analiza si un prompt pide buscar/enviar una foto real de internet (`!foto de Messi`,
 * `!mándame una imagen de Caracas`, `!busca una foto de una arepa`, `!buscarfoto ...`).
 */
export function parseImageSearchCommand(prompt) {
  const clean = String(prompt || '').trim();

  const explicit = clean.match(EXPLICIT_IMAGE_SEARCH_REGEX);
  if (explicit) {
    return { isImageSearch: true, query: (explicit[1] || '').trim() };
  }

  const directOf = clean.match(DIRECT_PHOTO_OF_REGEX);
  if (directOf) {
    return { isImageSearch: true, query: directOf[1].trim() };
  }

  const natural = clean.match(NATURAL_IMAGE_SEARCH_REGEX);
  if (natural) {
    return { isImageSearch: true, query: natural[1].trim() };
  }

  return { isImageSearch: false, query: '' };
}

/**
 * Analiza si un prompt es un comando de código QR (`!qr <texto o enlace>`, `!qr wifi Red | Clave`).
 */
export function parseQrCommand(prompt) {
  const match = String(prompt || '').trim().match(QR_CMD_REGEX);
  if (!match) return { isQr: false, content: '' };
  return {
    isQr: true,
    content: (match[1] || '').trim(),
  };
}

/**
 * Enmascara un número de teléfono para no exponerlo en los logs (ej. 584127828100 -> ********8100).
 * @param {string} phone
 * @returns {string}
 */
function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length <= 4) return '****';
  return `${'*'.repeat(digits.length - 4)}${digits.slice(-4)}`;
}

/**
 * Enmascara un JID en logs para proteger números de teléfono en Render/consola.
 * @param {string} jid
 * @returns {string}
 */
function maskJid(jid) {
  if (!jid || typeof jid !== 'string') return 'desconocido';
  const [userPart, domain] = jid.split('@');
  const baseUser = userPart.split(':')[0];
  if (!domain) return maskPhone(baseUser);
  if (domain === 'g.us') return `grupo:***${baseUser.slice(-4)}`;
  return `${maskPhone(baseUser)}@${domain}`;
}

function registerBotReplySignature(remoteJid, text) {
  const sig = `${remoteJid}::${String(text || '').trim()}`;
  recentBotReplies.set(sig, Date.now() + 20_000);
  setTimeout(() => recentBotReplies.delete(sig), 20_000).unref?.();
}

function trackSentMessage(sent) {
  const id = sent?.key?.id;
  if (!id) return;
  sentByBotIds.add(id);
  setTimeout(() => sentByBotIds.delete(id), 60_000).unref?.();
}

function isEchoOfBotReply(msg, remoteJid, rawText) {
  if (msg?.key?.id && sentByBotIds.has(msg.key.id)) return true;
  if (!msg?.key?.fromMe) return false;
  const sig = `${remoteJid}::${String(rawText || '').trim()}`;
  const expiresAt = recentBotReplies.get(sig);
  return Boolean(expiresAt && expiresAt > Date.now());
}

/**
 * Limpia sintaxis Markdown que WhatsApp no soporta (`**negrita**`, `### Títulos`)
 * preservando intactos los bloques de código con triple backtick.
 * @param {string} rawText
 * @returns {string}
 */
export function formatForWhatsApp(rawText) {
  const text = String(rawText || '');
  if (!text) return '';

  const parts = text.split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part; // Bloque de código: no tocar
      return part
        .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
        .replace(/\*\*([^*\n]+?)\*\*/g, '*$1*')
        .replace(/__([^_\n]+?)__/g, '_$1_')
        .replace(/\n{3,}/g, '\n\n');
    })
    .join('')
    .trim();
}

/**
 * Divide mensajes muy largos (>3500 caracteres) por saltos de párrafo/línea para que WhatsApp
 * no los trunque ni los corte a mitad de palabra.
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string[]}
 */
export function splitWhatsAppMessage(text, maxChars = MAX_WA_MESSAGE_CHARS) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const chunks = [];
  let remaining = clean;

  while (remaining.length > maxChars) {
    let splitAt = remaining.lastIndexOf('\n\n', maxChars);
    if (splitAt < maxChars * 0.4) {
      splitAt = remaining.lastIndexOf('\n', maxChars);
    }
    if (splitAt < maxChars * 0.4) {
      splitAt = remaining.lastIndexOf(' ', maxChars);
    }
    if (splitAt <= 0) {
      splitAt = maxChars;
    }

    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }

  if (remaining) {
    chunks.push(remaining);
  }
  return chunks.filter(Boolean);
}

/**
 * Registra un mensaje normal (sin `!`) en el buffer pasivo reciente del grupo (máx 8, expira en 15 min).
 */
export function recordGroupContext(groupJid, senderName, text) {
  if (!groupJid || !senderName || !text) return;
  const clean = String(text).replace(/\s+/g, ' ').trim().slice(0, 220);
  if (!clean) return;

  const now = Date.now();
  const prev = (groupPassiveBuffer.get(groupJid) || []).filter(
    (entry) => now - entry.ts <= PASSIVE_GROUP_TTL_MS
  );
  prev.push({ senderName, text: clean, ts: now });
  const trimmed = prev.slice(-MAX_PASSIVE_GROUP_MESSAGES);
  setBoundedMap(groupPassiveBuffer, groupJid, trimmed, MAX_GROUPS_TRACKED);
}

/**
 * Construye el bloque de referencia pasiva reciente del grupo (solo mensajes de los últimos 15 min).
 * @param {string} groupJid
 * @returns {string}
 */
export function getRecentGroupContext(groupJid) {
  const now = Date.now();
  const entries = (groupPassiveBuffer.get(groupJid) || []).filter(
    (entry) => now - entry.ts <= PASSIVE_GROUP_TTL_MS
  );

  if (entries.length === 0) {
    groupPassiveBuffer.delete(groupJid);
    return '';
  }

  const lines = entries.map((e) => {
    const secs = Math.max(1, Math.round((now - e.ts) / 1000));
    const ago = secs < 60 ? `hace ${secs}s` : `hace ${Math.round(secs / 60)}m`;
    return `- ${e.senderName} (${ago}): "${e.text}"`;
  });

  return (
    '[Contexto reciente del grupo (mensajes normales previos sin `!`, SOLO referencia por si la pregunta actual alude a esto; si preguntan por otro tema, ignóralo):\n' +
    `${lines.join('\n')}]`
  );
}

/**
 * Borra el buffer pasivo de un grupo (usado en `!reset`).
 * @param {string} groupJid
 */
export function clearGroupContext(groupJid) {
  groupPassiveBuffer.delete(groupJid);
}

/**
 * Serializa tareas por chat para que dos `!` simultáneos en el mismo grupo no se pisen la memoria.
 * @param {string} chatJid
 * @param {() => Promise<void>} task
 */
function enqueueForChat(chatJid, task) {
  const prev = chatExecutionQueues.get(chatJid) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(task)
    .finally(() => {
      if (chatExecutionQueues.get(chatJid) === next) {
        chatExecutionQueues.delete(chatJid);
      }
    });
  chatExecutionQueues.set(chatJid, next);
  return next;
}

/**
 * Envía una respuesta de texto formateada para WhatsApp (dividiéndola si excede 3500 caracteres)
 * y guarda su huella/ID antes y después para evitar cualquier bucle.
 */
async function sendBotReply(sock, remoteJid, text, quotedMsg = undefined) {
  const formatted = formatForWhatsApp(text);
  const chunks = splitWhatsAppMessage(formatted);
  let lastSent = null;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    registerBotReplySignature(remoteJid, chunk);
    const options = i === 0 && quotedMsg ? { quoted: quotedMsg } : undefined;
    lastSent = await sock.sendMessage(remoteJid, { text: chunk }, options);
    trackSentMessage(lastSent);
  }

  return lastSent;
}

/**
 * Envía una imagen PNG/JPG (ej. resultado de `!foto` sobre un sticker) y registra su ID.
 */
async function sendBotImage(sock, remoteJid, imageBuffer, caption = '', quotedMsg = undefined) {
  if (caption) registerBotReplySignature(remoteJid, caption);
  const options = quotedMsg ? { quoted: quotedMsg } : undefined;
  const payload = caption ? { image: imageBuffer, caption } : { image: imageBuffer };
  const sent = await sock.sendMessage(remoteJid, payload, options);
  trackSentMessage(sent);
  return sent;
}

/**
 * Envía un audio musical (preview oficial de 30s) como archivo MP3 reproducible en WhatsApp.
 */
async function sendBotAudio(sock, remoteJid, audioBuffer, { mimeType, seconds }, quotedMsg = undefined) {
  const options = quotedMsg ? { quoted: quotedMsg } : undefined;
  const sent = await sock.sendMessage(
    remoteJid,
    {
      audio: audioBuffer,
      mimetype: mimeType || 'audio/mpeg',
      ptt: false,
      ...(seconds ? { seconds } : {}),
    },
    options
  );
  trackSentMessage(sent);
  return sent;
}

/**
 * Envía una nota de voz hablada nativa (`ptt: true`, OGG/Opus + duración + waveform) generada por Tridente.
 */
async function sendBotVoiceNote(
  sock,
  remoteJid,
  { buffer, mimeType, seconds, waveform },
  quotedMsg = undefined
) {
  const options = quotedMsg ? { quoted: quotedMsg } : undefined;
  const sent = await sock.sendMessage(
    remoteJid,
    {
      audio: buffer,
      mimetype: mimeType || 'audio/ogg; codecs=opus',
      ptt: true,
      ...(seconds ? { seconds } : {}),
      ...(waveform ? { waveform } : {}),
    },
    options
  );
  trackSentMessage(sent);
  return sent;
}

/**
 * Envía un sticker WebP y registra su ID para evitar bucles.
 */
async function sendBotSticker(sock, remoteJid, webpBuffer, quotedMsg = undefined) {
  const options = quotedMsg ? { quoted: quotedMsg } : undefined;
  const sent = await sock.sendMessage(remoteJid, { sticker: webpBuffer }, options);
  trackSentMessage(sent);
  return sent;
}

/**
 * Protección anti-spam por usuario dentro de cada chat + límite global por minuto.
 * Permite que varias personas en un grupo hablen al mismo tiempo sin bloquearse entre sí.
 * @param {string} remoteJid
 * @param {string} senderId
 * @returns {boolean}
 */
function checkRateLimit(remoteJid, senderId) {
  const now = Date.now();
  const senderKey = `${remoteJid}::${senderId}`;
  const lastReply = lastReplyBySender.get(senderKey) || 0;
  if (now - lastReply < MIN_USER_INTERVAL_MS) {
    return false;
  }

  while (
    recentGlobalReplyTimestamps.length > 0 &&
    now - recentGlobalReplyTimestamps[0] > 60_000
  ) {
    recentGlobalReplyTimestamps.shift();
  }

  if (recentGlobalReplyTimestamps.length >= MAX_REPLIES_PER_MINUTE) {
    console.warn(
      '[WhatsApp] Límite anti-spam alcanzado temporalmente; mensaje omitido para proteger el número.'
    );
    return false;
  }

  setBoundedMap(lastReplyBySender, senderKey, now, 1000);
  recentGlobalReplyTimestamps.push(now);
  return true;
}

const HELP_MESSAGE = [
  '*Tridente — Comandos y funciones*',
  'Actívame siempre empezando con `!`:',
  '',
  '• `!pregunta` — Chat inteligente, lógica y búsqueda en vivo (BCV, noticias, finanzas globales).',
  '• `!voz <pregunta>` — Responde con una *nota de voz hablada* (usa `!lee <texto>` para leer un texto literal).',
  '• `!imagina <idea>` — Genera una *imagen con IA* (o `!imagina sticker <idea>` directo en sticker).',
  '• `!foto de <algo>` (o `!mándame una imagen de <algo>`) — Busca y envía una *foto real* de internet.',
  '• `!qr <texto o link>` — Crea un *código QR* en PNG (para Wi-Fi usa `!qr wifi Red | Clave`).',
  '• `!musica <canción>` (o `!musica deezer <canción>`) — Envía el audio oficial de 30s + enlace completo.',
  '• `!canta <canción>` (o `!canta <canción> la parte de <artista>`) — Busca la letra real completa y canta el coro o verso pedido.',
  '• `!sticker` o `!s` — Sobre una *foto* crea sticker; con `!sticker arriba | abajo` hace sticker meme; con `!sticker texto 😂` hace sticker con emojis HD.',
  '• `!foto` o `!img` — Respondiendo a un *sticker*, lo convierte a imagen PNG.',
  '• *Multimedia y archivos:* envía o cita *fotos, stickers, videos, notas de video, notas de voz/audios, PDF, Word (.docx), Excel (.xlsx) o PowerPoint (.pptx)* con `!tu pregunta`.',
  '• `!reset` — Borra la memoria de este chat.',
  '• `!ayuda` — Muestra este menú.',
].join('\n');

/**
 * Procesa `!voz <pregunta>` (responde como Tridente en nota de voz real `ptt: true`)
 * o `!lee <texto>` / `!voz lee: <texto>` (lee el texto literal).
 */
async function handleVoiceCommand(
  sock,
  { remoteJid, chatId, voiceCmd, isGroup, senderName, quotedContext, quotedTarget }
) {
  if (!voiceCmd.text) {
    await sendBotReply(
      sock,
      remoteJid,
      'Para que te responda por nota de voz escribe `!voz <tu pregunta>` (o `!lee <texto>` si quieres que lea una frase exacta).',
      quotedTarget
    );
    return;
  }

  await sock.sendPresenceUpdate('recording', remoteJid).catch(() => {});

  let textToSpeak = voiceCmd.text;
  if (!voiceCmd.literal) {
    const spokenPrompt =
      `${voiceCmd.text}\n` +
      '[Instrucción de formato para nota de voz: responde natural como si estuvieras grabando una nota de voz de WhatsApp de 10 a 25 segundos (máximo 3-4 frases claras, sin asteriscos, sin viñetas ni enlaces).]' ;
    textToSpeak = await generateReply(chatId, spokenPrompt, {
      isGroup,
      senderName,
      quotedContext,
    });
  }

  try {
    const voiceNote = await generateVoiceNote(textToSpeak);
    await sendBotVoiceNote(sock, remoteJid, voiceNote, quotedTarget);
    console.log(`[WhatsApp] Nota de voz enviada a ${maskJid(remoteJid)} (${voiceNote.seconds}s).`);
  } catch (err) {
    console.warn(`[Voice] Fallback a texto en ${maskJid(remoteJid)}: ${err?.message || err}`);
    await sendBotReply(sock, remoteJid, textToSpeak, quotedTarget);
  }
}

/**
 * Procesa `!imagina <idea>` (o `!imagina sticker <idea>`) generando una imagen con IA.
 */
async function handleImagineCommand(sock, { remoteJid, imagineCmd, quotedTarget }) {
  if (!imagineCmd.prompt) {
    await sendBotReply(
      sock,
      remoteJid,
      'Escribe lo que quieres que dibuje después del comando, pana.\nEjemplos:\n• `!imagina un perro con gorra de Venezuela comiendo arepa`\n• `!imagina sticker un gato astronauta`',
      quotedTarget
    );
    return;
  }

  await sock.sendPresenceUpdate('composing', remoteJid).catch(() => {});

  let result;
  try {
    result = await generateImageFromPrompt(imagineCmd.prompt);
  } catch (err) {
    if (err?.isUserFriendly) {
      await sendBotReply(sock, remoteJid, err.message, quotedTarget);
      return;
    }
    throw err;
  }

  if (imagineCmd.asSticker) {
    const webpBuffer = await createStickerFromImage(result.buffer);
    await sendBotSticker(sock, remoteJid, webpBuffer, quotedTarget);
    console.log(`[WhatsApp] Sticker generado por IA (${result.provider}) enviado a ${maskJid(remoteJid)}.`);
    return;
  }

  const caption = `🎨 *${imagineCmd.prompt.slice(0, 120)}*`;
  await sendBotImage(sock, remoteJid, result.buffer, caption, quotedTarget);
  console.log(`[WhatsApp] Imagen generada por IA (${result.provider}) enviada a ${maskJid(remoteJid)}.`);
}

/**
 * Procesa `!foto de <algo>` / `!mándame una imagen de <algo>` enviando una foto real de internet
 * (o generada por IA si no existe foto real para esa escena).
 */
async function handleImageSearchCommand(sock, { remoteJid, imageSearchCmd, quotedTarget }) {
  if (!imageSearchCmd.query) {
    await sendBotReply(
      sock,
      remoteJid,
      'Dime de qué quieres la foto, pana.\nEjemplos:\n• `!foto de Caracas`\n• `!mándame una imagen de Messi`\n• `!imagina un perro astronauta`',
      quotedTarget
    );
    return;
  }

  await sock.sendPresenceUpdate('composing', remoteJid).catch(() => {});

  let result;
  try {
    result = await searchWebImage(imageSearchCmd.query);
  } catch (err) {
    if (err?.isUserFriendly) {
      await sendBotReply(sock, remoteJid, err.message, quotedTarget);
      return;
    }
    throw err;
  }

  const icon = result.isGenerated ? '🎨' : '📸';
  const caption = `${icon} *${imageSearchCmd.query.slice(0, 120)}*`;
  await sendBotImage(sock, remoteJid, result.buffer, caption, quotedTarget);
  console.log(`[WhatsApp] Imagen (${result.provider}) enviada a ${maskJid(remoteJid)}.`);
}

/**
 * Procesa `!qr <texto o enlace>` (o `!qr wifi Nombre | Clave`) enviando un QR PNG limpio.
 */
async function handleQrCommand(sock, { remoteJid, qrCmd, quotedTarget }) {
  if (!qrCmd.content) {
    await sendBotReply(
      sock,
      remoteJid,
      'Escribe el enlace o texto después de `!qr`.\nEjemplos:\n• `!qr https://instagram.com/tu_cuenta`\n• `!qr wifi MiCasa | Clave123`',
      quotedTarget
    );
    return;
  }

  const { buffer, label, isWifi } = await generateQrCodePng(qrCmd.content);
  const caption = isWifi ? `📶 QR de *${label}* (escanéalo para conectarte)` : `🔳 QR: ${label}`;
  await sendBotImage(sock, remoteJid, buffer, caption, quotedTarget);
  console.log(`[WhatsApp] QR generado (${isWifi ? 'wifi' : 'texto'}) enviado a ${maskJid(remoteJid)}.`);
}

/**
 * Procesa el comando `!musica` / `!mp3` / `!cancion`: busca el preview oficial de 30s (iTunes -> Deezer)
 * y envía la ficha + el audio reproducible directo al chat.
 */
async function handleMusicCommand(sock, { remoteJid, query, quotedTarget }) {
  if (!query) {
    await sendBotReply(
      sock,
      remoteJid,
      'Escribe el nombre de la canción o artista después del comando, pana. Ejemplo: `!musica Me Rehúso Danny Ocean`',
      quotedTarget
    );
    return;
  }

  await sock.sendPresenceUpdate('composing', remoteJid).catch(() => {});

  const track = await searchAndDownloadMusicPreview(query);
  if (!track) {
    await sendBotReply(
      sock,
      remoteJid,
      `Busqué *"${query}"* en Apple Music y Deezer pero no conseguí un preview de audio disponible. Prueba poniendo canción + artista.`,
      quotedTarget
    );
    return;
  }

  const infoLines = [
    `🎵 *${track.title}* — ${track.artist}`,
    track.album ? `💿 Álbum: ${track.album}` : '',
    `🎧 Preview oficial (30s vía ${track.source})`,
    track.link ? `🔗 Completa: ${track.link}` : '',
  ].filter(Boolean);

  await sendBotReply(sock, remoteJid, infoLines.join('\n'), quotedTarget);
  await sendBotAudio(
    sock,
    remoteJid,
    track.buffer,
    { mimeType: track.mimeType, seconds: track.seconds },
    quotedTarget
  );
  console.log(`[WhatsApp] Preview musical "${track.title}" (${track.source}) enviado a ${maskJid(remoteJid)}.`);
}

/**
 * Procesa el comando `!sticker` / `!s` (foto limpia, foto estilo meme `arriba | abajo`, o texto/emojis).
 */
async function handleStickerCommand(sock, { remoteJid, stickerText, docSource, quotedTarget }) {
  // Caso 1: Foto adjunta o citada (o imagen/sticker) -> convertir a sticker WebP 512x512 (o meme si trae texto)
  if (docSource) {
    const isImage =
      docSource.docMsg.mediaKind === 'image' ||
      docSource.docMsg.mediaKind === 'sticker' ||
      String(docSource.docMsg.mimetype || '').toLowerCase().startsWith('image/');

    if (!isImage) {
      await sendBotReply(
        sock,
        remoteJid,
        'Pana, para crear stickers envíame o cita una *foto* con `!sticker` (o escribe `!sticker tu texto` para hacer uno de texto).',
        quotedTarget
      );
      return;
    }

    if (docSource.docMsg.fileLength > MAX_DOCUMENT_BYTES) {
      await sendBotReply(
        sock,
        remoteJid,
        'Esa imagen es muy pesada para convertirla a sticker. Mándame una más liviana.',
        quotedTarget
      );
      return;
    }

    const buffer = await downloadMediaMessage(
      docSource.targetMsg,
      'buffer',
      {},
      {
        logger: baileysLogger,
        reuploadRequest: sock.updateMediaMessage,
      }
    );

    const webpBuffer = stickerText
      ? await createMemeStickerFromImage(buffer, stickerText)
      : await createStickerFromImage(buffer);
    await sendBotSticker(sock, remoteJid, webpBuffer, quotedTarget);
    console.log(
      `[WhatsApp] Sticker ${stickerText ? 'meme' : 'de imagen'} enviado a ${maskJid(remoteJid)}.`
    );
    return;
  }

  // Caso 2: Texto y/o emojis -> generar sticker 512x512 con emojis HD
  if (stickerText) {
    const webpBuffer = await createStickerFromText(stickerText);
    await sendBotSticker(sock, remoteJid, webpBuffer, quotedTarget);
    console.log(`[WhatsApp] Sticker de texto enviado a ${maskJid(remoteJid)}.`);
    return;
  }

  // Sin foto ni texto -> mostrar ayuda breve
  await sendBotReply(
    sock,
    remoteJid,
    'Para mandar un sticker:\n• Envía o responde a una *foto* con `!sticker` (o `!s`)\n• Sobre una *foto* escribe `!sticker arriba | abajo` para hacerlo meme\n• O escribe `!sticker tu frase 😂` para hacerlo de texto/emojis.',
    quotedTarget
  );
}

/**
 * Procesa el comando `!foto` / `!img` sobre un sticker citado para devolverlo como imagen PNG.
 */
async function handlePhotoFromStickerCommand(sock, { remoteJid, docSource, quotedTarget }) {
  if (!docSource || docSource.docMsg.mediaKind !== 'sticker') {
    await sendBotReply(
      sock,
      remoteJid,
      'Cita un *sticker* y escribe `!foto` (o `!img`) para pasártelo como imagen.',
      quotedTarget
    );
    return;
  }

  const buffer = await downloadMediaMessage(
    docSource.targetMsg,
    'buffer',
    {},
    {
      logger: baileysLogger,
      reuploadRequest: sock.updateMediaMessage,
    }
  );

  const pngBuffer = await convertStickerToImage(buffer);
  await sendBotImage(sock, remoteJid, pngBuffer, '', quotedTarget);
  console.log(`[WhatsApp] Sticker convertido a imagen enviado a ${maskJid(remoteJid)}.`);
}

/**
 * Construye una etiqueta clara cuando el usuario cita una nota de voz, audio, foto, video, sticker o documento,
 * indicando quién lo envió originalmente (y su caption si tenía) para nunca confundir autores ni archivos.
 */
function formatQuotedMediaContext(docSource) {
  if (!docSource?.isQuoted) return '';

  const labels = {
    audio: 'un audio/nota de voz',
    image: 'una foto',
    sticker: 'un sticker',
    video: 'un video',
    document: 'un archivo',
  };
  const label = labels[docSource.docMsg?.mediaKind] || 'un archivo';
  const captionPart = docSource.quotedCaption
    ? ` | Texto original: "${docSource.quotedCaption.slice(0, 220)}"`
    : '';

  if (docSource.quotedAuthor) {
    return `[Citando ${label} enviado por ${docSource.quotedAuthor}${captionPart}]`;
  }
  return `[Citando ${label} de un mensaje anterior en este chat${captionPart}]`;
}

/**
 * Procesa mensajes entrantes y responde ÚNICAMENTE cuando el texto (o caption del archivo)
 * empieza con `!` (no se activa con `!` solo). En grupos memoriza nombres y últimos mensajes
 * recientes en RAM de forma segura, y serializa cada chat para evitar choques de historial.
 * @param {object} sock
 * @param {object} msg
 */
async function handleIncomingMessage(sock, msg) {
  if (!msg?.key) return;

  const remoteJid = msg.key.remoteJid;
  if (shouldIgnoreJid(remoteJid)) return;

  const chatId = resolveCanonicalChatId(msg);
  const isGroup = remoteJid.endsWith('@g.us');
  if (isGroup) {
    rememberGroupParticipant(msg);
  }

  const rawText = extractMessageText(msg);
  const msgKeys = msg.message ? Object.keys(msg.message).slice(0, 3).join(',') : 'empty';
  const baseTag = `jid=${maskJid(remoteJid)} fromMe=${Boolean(msg.key.fromMe)} keys=${msgKeys}`;

  if (!rawText) {
    lastEventSummary = `${baseTag} outcome=no-text`;
    return;
  }

  if (isEchoOfBotReply(msg, remoteJid, rawText)) {
    lastEventSummary = `${baseTag} outcome=bot-echo`;
    return;
  }

  const prompt = extractTriggeredPrompt(rawText);
  if (!prompt) {
    lastEventSummary = `${baseTag} outcome=no-prefix`;
    // Guardar mensaje normal (sin `!`) en el buffer pasivo reciente del grupo para dar contexto sin enredos
    if (isGroup && !rawText.trim().startsWith(COMMAND_PREFIX)) {
      const { senderName } = resolveSenderInfo(sock, msg, true);
      recordGroupContext(chatId, senderName, rawText);
    }
    return;
  }

  const { senderId, senderName } = resolveSenderInfo(sock, msg, isGroup);
  if (!checkRateLimit(chatId, senderId)) {
    lastEventSummary = `${baseTag} outcome=rate-limited`;
    return;
  }

  lastEventSummary = `${baseTag} outcome=triggered`;

  const quotedTarget = isGroup ? msg : undefined;
  const docSource = extractDocumentSource(msg);
  const stickerCmd = parseStickerCommand(prompt);
  const musicCmd = parseMusicCommand(prompt);
  const voiceCmd = parseVoiceCommand(prompt);
  const imagineCmd = parseImagineCommand(prompt);
  const imageSearchCmd = parseImageSearchCommand(prompt);
  const qrCmd = parseQrCommand(prompt);
  const isHelpCmd = HELP_CMD_REGEX.test(prompt);
  const isToPhotoCmd = TO_PHOTO_CMD_REGEX.test(prompt);

  console.log(
    `[WhatsApp] Comando ! en ${maskJid(remoteJid)}` +
      `${isGroup ? ` [${senderName}]` : ''}` +
      `${docSource ? ` [${docSource.docMsg.mediaKind}${docSource.isQuoted ? ':citado' : ''}]` : ''}` +
      `: "${prompt.slice(0, 80)}"`
  );

  await enqueueForChat(chatId, async () => {
    try {
      if (isHelpCmd) {
        await sendBotReply(sock, remoteJid, HELP_MESSAGE, quotedTarget);
        return;
      }

      if (prompt.toLowerCase() === 'reset') {
        clearConversationHistory(chatId);
        clearGroupContext(chatId);
        await sendBotReply(
          sock,
          remoteJid,
          'Listo pana, borré la memoria de este chat. Arrancamos de cero.',
          quotedTarget
        );
        return;
      }

      if (isToPhotoCmd) {
        await handlePhotoFromStickerCommand(sock, {
          remoteJid,
          docSource,
          quotedTarget,
        });
        return;
      }

      if (stickerCmd.isSticker) {
        await handleStickerCommand(sock, {
          remoteJid,
          stickerText: stickerCmd.text,
          docSource,
          quotedTarget,
        });
        return;
      }

      if (musicCmd.isMusic) {
        await handleMusicCommand(sock, {
          remoteJid,
          query: musicCmd.query,
          quotedTarget,
        });
        return;
      }

      if (qrCmd.isQr) {
        await handleQrCommand(sock, {
          remoteJid,
          qrCmd,
          quotedTarget,
        });
        return;
      }

      if (imagineCmd.isImagine) {
        await handleImagineCommand(sock, {
          remoteJid,
          imagineCmd,
          quotedTarget,
        });
        return;
      }

      if (imageSearchCmd.isImageSearch) {
        await handleImageSearchCommand(sock, {
          remoteJid,
          imageSearchCmd,
          quotedTarget,
        });
        return;
      }

      if (voiceCmd.isVoice) {
        const quotedCtx = !docSource ? extractQuotedTextContext(msg) : '';
        await handleVoiceCommand(sock, {
          remoteJid,
          chatId,
          voiceCmd,
          isGroup,
          senderName,
          quotedContext: quotedCtx,
          quotedTarget,
        });
        return;
      }

      await sock.sendPresenceUpdate('composing', remoteJid).catch(() => {});

      let preparedDocument = undefined;
      if (docSource) {
        const { fileName, mimetype, fileLength, mediaKind } = docSource.docMsg;
        const maxBytes = mediaKind === 'video' ? MAX_VIDEO_BYTES : MAX_DOCUMENT_BYTES;

        if (fileLength > maxBytes) {
          const maxMb = Math.round(maxBytes / (1024 * 1024));
          await sendBotReply(
            sock,
            remoteJid,
            `Pana, ese archivo "${fileName}" pasa de ${maxMb} MB. Mándamelo un poco más liviano o corto para poder leerlo.`,
            quotedTarget
          );
          return;
        }

        const buffer = await downloadMediaMessage(
          docSource.targetMsg,
          'buffer',
          {},
          {
            logger: baileysLogger,
            reuploadRequest: sock.updateMediaMessage,
          }
        );

        preparedDocument = await prepareDocumentForGemini(buffer, {
          mimeType: mimetype,
          fileName,
        });
      }

      const quotedContext = docSource
        ? formatQuotedMediaContext(docSource)
        : extractQuotedTextContext(msg);
      // Solo inyectar contexto pasivo del grupo en preguntas de texto sin archivo ni cita directa (evita distracciones/enredos)
      const passiveGroupContext =
        isGroup && !docSource && !quotedContext ? getRecentGroupContext(chatId) : '';

      const reply = await generateReply(chatId, prompt, {
        document: preparedDocument,
        isGroup,
        senderName,
        quotedContext,
        passiveGroupContext,
      });

      await sendBotReply(sock, remoteJid, reply, quotedTarget);

      console.log(`[WhatsApp] Respuesta enviada a ${maskJid(remoteJid)}.`);
    } catch (error) {
      if (error instanceof UnsupportedDocumentError) {
        await sendBotReply(sock, remoteJid, error.message, quotedTarget).catch(() => {});
        return;
      }

      console.error(`[WhatsApp] Error procesando mensaje en ${maskJid(remoteJid)}:`, error);
      await sendBotReply(
        sock,
        remoteJid,
        'Epa, me dio un fallo momentáneo procesando eso. Intenta de nuevo en unos segundos.',
        quotedTarget
      ).catch(() => {});
    } finally {
      await sock.sendPresenceUpdate('paused', remoteJid).catch(() => {});
    }
  });
}

function stopOfflineBatchDrain() {
  if (offlineDrainTimer) {
    clearInterval(offlineDrainTimer);
    offlineDrainTimer = null;
  }
}

/**
 * Parche crítico para el bug de Baileys v7 (`socket.js:805`):
 * Baileys solo solicita UN lote `<ib><offline_batch count="100"/></ib>` al recibir `offline_preview`.
 * Si la cuenta acumuló más de 100 stanzas (mensajes + recibos + notificaciones), WhatsApp se queda esperando
 * más lotes para siempre (`receivedPendingNotifications: false`) y retiene TODOS los mensajes en vivo.
 * Este drenador pide lotes adicionales cada 2.5s hasta que WhatsApp envía `<ib><offline/>`.
 */
function startOfflineBatchDrain(sock) {
  if (offlineDrainTimer || sock !== activeSocket) return;
  let attempts = 0;
  const MAX_EXTRA_BATCHES = 40;

  offlineDrainTimer = setInterval(() => {
    if (
      sock !== activeSocket ||
      receivedPendingNotifications === true ||
      !sock.ws?.isOpen ||
      attempts >= MAX_EXTRA_BATCHES
    ) {
      stopOfflineBatchDrain();
      return;
    }

    attempts += 1;
    offlineBatchesRequested += 1;
    console.log(`[WhatsApp] Drenando cola offline (lote extra #${attempts})...`);
    sock
      .sendNode({
        tag: 'ib',
        attrs: {},
        content: [{ tag: 'offline_batch', attrs: { count: '100' } }],
      })
      .catch((err) => {
        console.warn('[WhatsApp] Error solicitando lote offline:', err?.message || err);
      });
  }, 2500);
  offlineDrainTimer.unref?.();
}

/**
 * Limpia listeners y cierra el socket anterior antes de abrir uno nuevo (evita respuestas duplicadas al reconectar).
 */
function disposeActiveSocket() {
  stopOfflineBatchDrain();
  if (!activeSocket) return;
  try {
    activeSocket.ev?.removeAllListeners?.('creds.update');
    activeSocket.ev?.removeAllListeners?.('connection.update');
    activeSocket.ev?.removeAllListeners?.('messages.upsert');
    activeSocket.end(undefined);
  } catch {
    // Ignorar errores al limpiar un socket ya cerrado
  }
  activeSocket = null;
}

function scheduleReconnect(reasonLabel) {
  if (isShuttingDown) return;
  clearTimeout(reconnectTimer);
  const waitSec = Math.round(reconnectDelayMs / 1000);
  console.warn(`[WhatsApp] ${reasonLabel}. Reintentando en ${waitSec}s...`);
  reconnectTimer = setTimeout(() => {
    startWhatsApp().catch((err) => {
      console.error('[WhatsApp] Error inesperado al reconectar:', err);
    });
  }, reconnectDelayMs);
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
}

/**
 * Inicia la conexión con WhatsApp usando Baileys, muestra el QR en terminal
 * (o solicita código de emparejamiento de 8 dígitos si se define WHATSAPP_PAIRING_NUMBER)
 * y reconecta automáticamente ante desconexiones o errores transitorios al arrancar.
 */
export async function startWhatsApp() {
  isShuttingDown = false;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  disposeActiveSocket();
  connectionStatus = 'connecting';

  let state;
  let saveCreds;
  let version;
  try {
    const auth = await resolveAuthState();
    state = auth.state;
    saveCreds = auth.saveCreds;
    version = await resolveLatestWaVersion();
  } catch (err) {
    connectionStatus = 'disconnected';
    lastWhatsAppError = `Error al iniciar sesión: ${err?.message || err}`;
    scheduleReconnect(lastWhatsAppError);
    return null;
  }

  console.log(`[WhatsApp] Usando versión de WhatsApp Web: ${version.join('.')}`);

  const sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
    },
    logger: baileysLogger,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: true,
    syncFullHistory: false,
    shouldIgnoreJid: (jid) => shouldIgnoreJid(jid),
    keepAliveIntervalMs: 25_000,
    defaultQueryTimeoutMs: 25_000,
    transactionOpts: { maxCommitRetries: 3, delayBetweenTriesMs: 1000 },
  });

  activeSocket = sock;
  rawMessageCount = 0;
  activeIqStatus = null;
  recentIbEvents = [];
  offlineBatchesRequested = 0;
  receivedPendingNotifications = false;

  // Telemetría cruda del WebSocket (sin texto privado) + drenado completo de cola offline (>100 stanzas)
  sock.ws?.on?.('CB:message', (node) => {
    if (sock !== activeSocket) return;
    rawMessageCount += 1;
    lastRawMessageAt = new Date().toISOString();
    const from = node?.attrs?.from || '';
    const offline = Boolean(node?.attrs?.offline);
    const type = node?.attrs?.type || 'msg';
    lastRawMessageInfo = `from=${maskJid(from)} type=${type} offline=${offline}`;
  });

  sock.ws?.on?.('CB:ib', (node) => {
    if (sock !== activeSocket) return;
    const childTag = Array.isArray(node?.content) && node.content[0]?.tag ? node.content[0].tag : 'ib';
    recentIbEvents = [...recentIbEvents.slice(-4), `${new Date().toISOString()} ${childTag}`];

    if (childTag === 'offline_preview') {
      offlineBatchesRequested += 1; // El 1er lote lo pide Baileys; el drenador pide los siguientes si >100
      startOfflineBatchDrain(sock);
    } else if (childTag === 'offline') {
      receivedPendingNotifications = true;
      stopOfflineBatchDrain();
      console.log('[WhatsApp] Cola offline drenada completamente; recibiendo mensajes en tiempo real.');
    }
  });

  const pairingNumber = (process.env.WHATSAPP_PAIRING_NUMBER || '').replace(/\D/g, '');
  let pairingCodeRequested = false;

  // Guardar actualizaciones de credenciales capturando cualquier fallo transitorio sin tumbar el proceso
  sock.ev.on('creds.update', () => {
    Promise.resolve(saveCreds()).catch((err) => {
      console.error('[WhatsApp] Error guardando credenciales de sesión:', err?.message || err);
    });
  });

  sock.ev.on('connection.update', async (update) => {
    if (sock !== activeSocket) return;
    const { connection, lastDisconnect, qr } = update;
    if (typeof update.receivedPendingNotifications === 'boolean') {
      receivedPendingNotifications = update.receivedPendingNotifications;
      if (receivedPendingNotifications) {
        stopOfflineBatchDrain();
      }
    }

    if (qr) {
      if (pairingNumber && !sock.authState.creds.registered) {
        if (!pairingCodeRequested) {
          pairingCodeRequested = true;
          connectionStatus = 'pairing';
          try {
            const code = await sock.requestPairingCode(pairingNumber);
            const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
            console.log(
              `\n[WhatsApp] Código de vinculación para +${maskPhone(pairingNumber)}: ${formatted}\n` +
                'En tu teléfono ve a: WhatsApp → Dispositivos vinculados → Vincular un dispositivo → Vincular con el número de teléfono.\n'
            );
          } catch (err) {
            pairingCodeRequested = false;
            console.error('[WhatsApp] Error solicitando código de vinculación:', err.message);
          }
        }
      } else {
        connectionStatus = 'qr';
        console.log(
          '\n[WhatsApp] Escanea el siguiente código QR con tu teléfono (Dispositivos vinculados):\n'
        );
        qrcode.generate(qr, { small: true });
      }
    }

    if (connection === 'open') {
      connectionStatus = 'open';
      lastOpenAt = new Date().toISOString();
      lastWhatsAppError = null;
      reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
      console.log(
        '[WhatsApp] Conexión establecida correctamente. El bot está listo para responder (solo con prefijo !).'
      );

      // Garantizar salida de modo pasivo (`<active/>`) incluso si `uploadPreKeys` falló silenciosamente dentro de Baileys
      try {
        await sock.query({
          tag: 'iq',
          attrs: {
            to: 's.whatsapp.net',
            xmlns: 'passive',
            type: 'set',
          },
          content: [{ tag: 'active', attrs: {} }],
        });
        await sock.sendPresenceUpdate('available').catch(() => {});
        activeIqStatus = `ok@${new Date().toISOString()}`;
      } catch (err) {
        activeIqStatus = `err: ${err?.message || err}`;
        console.warn('[WhatsApp] Error enviando IQ active explícito:', err?.message || err);
      }
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const reasonMsg = lastDisconnect?.error?.message || 'sin detalle';
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      const isRestartRequired = statusCode === DisconnectReason.restartRequired;

      if (isShuttingDown) {
        connectionStatus = 'disconnected';
        return;
      }

      if (isLoggedOut) {
        connectionStatus = 'logged_out';
        lastWhatsAppError = `Sesión cerrada desde el dispositivo (${statusCode ?? 401})`;
        const resetHint =
          authStorageMode === 'supabase'
            ? 'Vacía la tabla "whatsapp_auth" en Supabase'
            : `Elimina la carpeta "${AUTH_DIR}"`;
        console.warn(
          `[WhatsApp] Sesión cerrada manualmente desde el dispositivo. ${resetHint} y reinicia el servidor para volver a vincular.`
        );
        return;
      }

      connectionStatus = 'disconnected';
      lastWhatsAppError = `Desconectado (${statusCode ?? 'desconocido'}): ${reasonMsg}`;
      clearTimeout(reconnectTimer);

      if (isRestartRequired) {
        console.log('[WhatsApp] Reinicio requerido tras emparejamiento (515). Reconectando...');
        startWhatsApp().catch((err) => {
          console.error('[WhatsApp] Error al reconectar:', err);
        });
        return;
      }

      scheduleReconnect(
        `Conexión perdida (código: ${statusCode ?? 'desconocido'}, motivo: ${reasonMsg})`
      );
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (sock !== activeSocket || !Array.isArray(messages)) return;

    const nonStatus = messages.filter((m) => !shouldIgnoreJid(m?.key?.remoteJid));
    if (nonStatus.length > 0) {
      lastUpsertAt = new Date().toISOString();
      if (type !== 'notify') {
        lastEventSummary = `upsert:${type} count=${nonStatus.length} (ignored)`;
      }
    }

    if (type !== 'notify') return;

    await Promise.allSettled(messages.map((msg) => handleIncomingMessage(sock, msg)));
  });

  return sock;
}

/**
 * Detiene ordenadamente la conexión de Baileys y cancela cualquier reconexión pendiente.
 */
export function stopWhatsApp() {
  isShuttingDown = true;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  disposeActiveSocket();
  connectionStatus = 'disconnected';
}
