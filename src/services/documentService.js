import AdmZip from 'adm-zip';
import mammoth from 'mammoth';
import sharp from 'sharp';

export const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024; // 15 MB para documentos e imágenes
export const MAX_VIDEO_BYTES = 18 * 1024 * 1024; // 18 MB para videos (límite seguro inline + RAM)
const MAX_EXTRACTED_CHARS = 120_000;

const MIME_PDF = 'application/pdf';
const MIME_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MIME_PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MIME_DOC_LEGACY = 'application/msword';
const MIME_PPT_LEGACY = 'application/vnd.ms-powerpoint';
const MIME_XLS_LEGACY = 'application/vnd.ms-excel';

/**
 * Error controlado para documentos no soportados o demasiado grandes.
 */
export class UnsupportedDocumentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsupportedDocumentError';
  }
}

/**
 * Decodifica entidades XML comunes presentes en archivos .pptx y .xlsx de forma segura.
 * @param {string} text
 * @returns {string}
 */
function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, code) => {
      const cp = Number(code);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
}

/**
 * Extrae el texto legible de un archivo XML de diapositiva o nota de PowerPoint.
 * @param {string} xml
 * @returns {string}
 */
function extractTextFromSlideXml(xml) {
  const paragraphs = xml.match(/<a:p\b[^>]*>[\s\S]*?<\/a:p>/g) || [];
  const lines = [];

  for (const paragraph of paragraphs) {
    const textRuns = paragraph.match(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g) || [];
    if (textRuns.length === 0) continue;

    const line = textRuns
      .map((run) => decodeXmlEntities(run.replace(/<\/?a:t\b[^>]*>/g, '')))
      .join('')
      .trim();

    if (line) {
      lines.push(line);
    }
  }

  return lines.join('\n');
}

/**
 * Extrae texto ordenado por número de diapositiva (y notas del presentador) desde un .pptx.
 * @param {Buffer} buffer
 * @returns {string}
 */
export function extractPptxText(buffer) {
  const zip = new AdmZip(buffer);
  const entries = zip.getEntries();

  const slideEntries = entries
    .map((entry) => {
      const match = entry.entryName.match(/^ppt\/slides\/slide(\d+)\.xml$/i);
      return match ? { num: Number(match[1]), entry } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.num - b.num);

  if (slideEntries.length === 0) {
    throw new UnsupportedDocumentError('No encontré diapositivas legibles dentro de ese archivo PowerPoint.');
  }

  const notesBySlide = new Map();
  for (const entry of entries) {
    const match = entry.entryName.match(/^ppt\/notesSlides\/notesSlide(\d+)\.xml$/i);
    if (match) {
      const xml = entry.getData().toString('utf8');
      const noteText = extractTextFromSlideXml(xml);
      if (noteText) {
        notesBySlide.set(Number(match[1]), noteText);
      }
    }
  }

  const sections = slideEntries.map(({ num, entry }) => {
    const xml = entry.getData().toString('utf8');
    const slideText = extractTextFromSlideXml(xml) || '(Diapositiva sin texto)';
    const note = notesBySlide.get(num);
    return note
      ? `--- Diapositiva ${num} ---\n${slideText}\n[Notas del presentador]: ${note}`
      : `--- Diapositiva ${num} ---\n${slideText}`;
  });

  return sections.join('\n\n').trim();
}

/**
 * Convierte letras de columna de Excel (ej. "A" -> 0, "AA" -> 26) en índice numérico.
 * @param {string} letters
 * @returns {number}
 */
function excelColToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

/**
 * Extrae las hojas y filas de un archivo Excel (.xlsx) usando adm-zip (sin dependencias pesadas).
 * @param {Buffer} buffer
 * @returns {string}
 */
export function extractXlsxText(buffer) {
  const zip = new AdmZip(buffer);
  const entryMap = new Map(zip.getEntries().map((e) => [e.entryName.toLowerCase(), e]));

  // 1. Leer tabla de cadenas compartidas (sharedStrings.xml) si existe
  const sharedStrings = [];
  const ssEntry = entryMap.get('xl/sharedstrings.xml');
  if (ssEntry) {
    const ssXml = ssEntry.getData().toString('utf8');
    const siMatches = ssXml.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) || [];
    for (const si of siMatches) {
      const tMatches = si.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
      const text = tMatches
        .map((t) => decodeXmlEntities(t.replace(/<\/?t\b[^>]*>/g, '')))
        .join('');
      sharedStrings.push(text);
    }
  }

  // 2. Resolver nombres reales de hojas vía workbook.xml + workbook.xml.rels
  const sheetTargets = [];
  const wbEntry = entryMap.get('xl/workbook.xml');
  const relsEntry = entryMap.get('xl/_rels/workbook.xml.rels');
  if (wbEntry && relsEntry) {
    const relMap = new Map();
    const relsXml = relsEntry.getData().toString('utf8');
    for (const m of relsXml.matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/gi)) {
      relMap.set(m[1], m[2].replace(/^\/+/, '').replace(/^xl\//i, ''));
    }
    const wbXml = wbEntry.getData().toString('utf8');
    for (const m of wbXml.matchAll(/<sheet\b[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"/gi)) {
      const name = decodeXmlEntities(m[1]);
      const target = relMap.get(m[2]);
      if (target) {
        const entry = entryMap.get(`xl/${target.toLowerCase()}`);
        if (entry) sheetTargets.push({ name, entry });
      }
    }
  }

  // Fallback por orden numérico si faltan relaciones
  if (sheetTargets.length === 0) {
    const fallbackSheets = zip
      .getEntries()
      .map((entry) => {
        const match = entry.entryName.match(/^xl\/worksheets\/sheet(\d+)\.xml$/i);
        return match ? { num: Number(match[1]), name: `Hoja ${match[1]}`, entry } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.num - b.num);
    sheetTargets.push(...fallbackSheets);
  }

  if (sheetTargets.length === 0) {
    throw new UnsupportedDocumentError('No encontré hojas legibles dentro de ese archivo Excel.');
  }

  const sections = [];
  for (const { name, entry } of sheetTargets) {
    const xml = entry.getData().toString('utf8');
    const rowMatches = xml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) || [];
    const tableLines = [];

    for (const rowXml of rowMatches) {
      const cells = [];
      const cellMatches = rowXml.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g);
      let nextCol = 0;

      for (const cm of cellMatches) {
        const attrs = cm[1] || '';
        const body = cm[2] || '';
        const refMatch = attrs.match(/\br="([A-Z]+)\d+"/i);
        const colIdx = refMatch ? excelColToIndex(refMatch[1].toUpperCase()) : nextCol;
        const typeMatch = attrs.match(/\bt="([^"]+)"/i);
        const cellType = typeMatch ? typeMatch[1] : '';

        let val = '';
        if (cellType === 's') {
          const vMatch = body.match(/<v[^>]*>([\s\S]*?)<\/v>/);
          const idx = vMatch ? Number(vMatch[1].trim()) : -1;
          val = sharedStrings[idx] ?? '';
        } else if (cellType === 'inlineStr') {
          const tMatches = body.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
          val = tMatches.map((t) => decodeXmlEntities(t.replace(/<\/?t\b[^>]*>/g, ''))).join('');
        } else {
          const vMatch = body.match(/<v[^>]*>([\s\S]*?)<\/v>/);
          val = vMatch ? decodeXmlEntities(vMatch[1].trim()) : '';
          if (cellType === 'b') val = val === '1' ? 'TRUE' : 'FALSE';
        }

        while (cells.length < colIdx) cells.push('');
        cells[colIdx] = String(val).replace(/\s+/g, ' ').trim();
        nextCol = colIdx + 1;
      }

      if (cells.some((c) => c !== '')) {
        tableLines.push(cells.join(' | '));
      }
      if (tableLines.length >= 600) {
        tableLines.push('... [filas adicionales omitidas por extensión]');
        break;
      }
    }

    sections.push(
      `--- Hoja: ${name} ---\n${tableLines.length > 0 ? tableLines.join('\n') : '(Hoja vacía)'}`
    );
  }

  return sections.join('\n\n').trim();
}

/**
 * Extrae el texto plano de un documento Word (.docx) usando mammoth.
 * @param {Buffer} buffer
 * @returns {Promise<string>}
 */
export async function extractDocxText(buffer) {
  const { value } = await mammoth.extractRawText({ buffer });
  return (value || '').trim();
}

/**
 * Determina el tipo lógico del archivo adjunto a partir del MIME type y la extensión.
 * @param {string} [mimeType]
 * @param {string} [fileName]
 * @returns {'image' | 'video' | 'audio' | 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'text' | 'legacy_office' | 'unsupported'}
 */
export function detectDocumentKind(mimeType = '', fileName = '') {
  const mime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  const ext = String(fileName || '').toLowerCase().split('.').pop() || '';

  if (
    mime.startsWith('image/') ||
    ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)
  ) {
    return 'image';
  }
  if (
    mime.startsWith('video/') ||
    ['mp4', 'mov', 'webm', 'mpeg', 'mpg', 'avi', '3gp', '3gpp'].includes(ext)
  ) {
    return 'video';
  }
  if (
    mime.startsWith('audio/') ||
    ['ogg', 'oga', 'opus', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'aiff'].includes(ext)
  ) {
    return 'audio';
  }
  if (mime === MIME_PDF || ext === 'pdf') return 'pdf';
  if (mime === MIME_DOCX || ext === 'docx') return 'docx';
  if (mime === MIME_PPTX || ext === 'pptx') return 'pptx';
  if (mime === MIME_XLSX || ext === 'xlsx') return 'xlsx';
  if (
    mime === MIME_DOC_LEGACY ||
    mime === MIME_PPT_LEGACY ||
    mime === MIME_XLS_LEGACY ||
    ext === 'doc' ||
    ext === 'ppt' ||
    ext === 'xls'
  ) {
    return 'legacy_office';
  }
  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    ['txt', 'csv', 'md', 'json'].includes(ext)
  ) {
    return 'text';
  }

  return 'unsupported';
}

/**
 * Normaliza el MIME type de una imagen para enviarla a Gemini.
 */
function resolveImageMimeType(mimeType = '', fileName = '') {
  const mime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  if (['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mime)) {
    return mime;
  }
  const ext = String(fileName || '').toLowerCase().split('.').pop() || '';
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return 'image/jpeg';
}

/**
 * Normaliza orientación EXIF de fotos rotadas y convierte stickers WebP (incluidos animados)
 * en un frame PNG limpio para que Gemini lea los detalles con máxima nitidez.
 */
async function normalizeImageForVision(buffer, mimeType, fileName) {
  const resolvedMime = resolveImageMimeType(mimeType, fileName);
  try {
    const meta = await sharp(buffer).metadata();
    const needsRotation = Boolean(meta.orientation && meta.orientation > 1);
    const isAnimated = Boolean(meta.pages && meta.pages > 1);
    const isStickerWebp = resolvedMime === 'image/webp' && (isAnimated || fileName.includes('sticker'));

    if (isStickerWebp || isAnimated) {
      const pngBuffer = await sharp(buffer, { page: 0 })
        .rotate()
        .png()
        .toBuffer();
      return { buffer: pngBuffer, mimeType: 'image/png' };
    }

    if (needsRotation) {
      const rotated = await sharp(buffer)
        .rotate()
        .jpeg({ quality: 92 })
        .toBuffer();
      return { buffer: rotated, mimeType: 'image/jpeg' };
    }
  } catch {
    // Si sharp no puede inspeccionar el formato, enviar el buffer original intacto
  }
  return { buffer, mimeType: resolvedMime };
}

/**
 * Normaliza el MIME type de un video para enviarlo a Gemini.
 */
function resolveVideoMimeType(mimeType = '', fileName = '') {
  const mime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  const supported = [
    'video/mp4',
    'video/mpeg',
    'video/mpg',
    'video/mov',
    'video/avi',
    'video/webm',
    'video/3gpp',
  ];
  if (supported.includes(mime)) {
    return mime;
  }
  if (mime === 'video/quicktime') return 'video/mov';
  const ext = String(fileName || '').toLowerCase().split('.').pop() || '';
  if (ext === 'webm') return 'video/webm';
  if (ext === 'mov') return 'video/mov';
  if (ext === '3gp' || ext === '3gpp') return 'video/3gpp';
  return 'video/mp4';
}

/**
 * Normaliza el MIME type de un audio o nota de voz de WhatsApp (`audio/ogg; codecs=opus`) para Gemini.
 */
function resolveAudioMimeType(mimeType = '', fileName = '') {
  const mime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  const supported = [
    'audio/ogg',
    'audio/mp3',
    'audio/mpeg',
    'audio/wav',
    'audio/m4a',
    'audio/aac',
    'audio/flac',
    'audio/aiff',
    'audio/opus',
    'audio/webm',
  ];
  if (supported.includes(mime)) {
    return mime;
  }
  if (mime === 'audio/mp4' || mime === 'audio/x-m4a') return 'audio/m4a';
  if (mime === 'audio/x-wav') return 'audio/wav';
  const ext = String(fileName || '').toLowerCase().split('.').pop() || '';
  if (ext === 'mp3') return 'audio/mp3';
  if (ext === 'wav') return 'audio/wav';
  if (ext === 'm4a') return 'audio/m4a';
  if (ext === 'aac') return 'audio/aac';
  if (ext === 'flac') return 'audio/flac';
  return 'audio/ogg';
}

/**
 * Prepara un archivo, imagen, sticker, video o audio descargado de WhatsApp para enviarlo a Gemini.
 */
export async function prepareDocumentForGemini(buffer, { mimeType = '', fileName = 'archivo' } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new UnsupportedDocumentError('El archivo llegó vacío o no se pudo descargar.');
  }

  const kind = detectDocumentKind(mimeType, fileName);
  const maxBytes = kind === 'video' ? MAX_VIDEO_BYTES : MAX_DOCUMENT_BYTES;

  if (buffer.length > maxBytes) {
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    throw new UnsupportedDocumentError(
      `El archivo "${fileName}" pesa más de ${maxMb} MB. Envíame una versión más liviana o corta para analizarlo.`
    );
  }

  if (kind === 'image') {
    const normalized = await normalizeImageForVision(buffer, mimeType, fileName);
    return {
      kind: 'native_image',
      mimeType: normalized.mimeType,
      base64: normalized.buffer.toString('base64'),
      fileName,
    };
  }

  if (kind === 'video') {
    return {
      kind: 'native_video',
      mimeType: resolveVideoMimeType(mimeType, fileName),
      base64: buffer.toString('base64'),
      fileName,
    };
  }

  if (kind === 'audio') {
    return {
      kind: 'native_audio',
      mimeType: resolveAudioMimeType(mimeType, fileName),
      base64: buffer.toString('base64'),
      fileName,
    };
  }

  if (kind === 'pdf') {
    return {
      kind: 'native_document',
      mimeType: MIME_PDF,
      base64: buffer.toString('base64'),
      fileName,
    };
  }

  if (kind === 'docx') {
    const rawText = await extractDocxText(buffer);
    if (!rawText) {
      throw new UnsupportedDocumentError(
        `El documento Word "${fileName}" no tiene texto extraíble (puede ser solo imágenes escaneadas).`
      );
    }
    const truncated = rawText.length > MAX_EXTRACTED_CHARS;
    return {
      kind: 'extracted_text',
      format: 'Word (.docx)',
      text: truncated ? rawText.slice(0, MAX_EXTRACTED_CHARS) : rawText,
      fileName,
      truncated,
    };
  }

  if (kind === 'pptx') {
    const rawText = extractPptxText(buffer);
    if (!rawText) {
      throw new UnsupportedDocumentError(
        `La presentación "${fileName}" no tiene texto extraíble.`
      );
    }
    const truncated = rawText.length > MAX_EXTRACTED_CHARS;
    return {
      kind: 'extracted_text',
      format: 'PowerPoint (.pptx)',
      text: truncated ? rawText.slice(0, MAX_EXTRACTED_CHARS) : rawText,
      fileName,
      truncated,
    };
  }

  if (kind === 'xlsx') {
    const rawText = extractXlsxText(buffer);
    if (!rawText) {
      throw new UnsupportedDocumentError(
        `La hoja de cálculo "${fileName}" no tiene datos legibles.`
      );
    }
    const truncated = rawText.length > MAX_EXTRACTED_CHARS;
    return {
      kind: 'extracted_text',
      format: 'Excel (.xlsx)',
      text: truncated ? rawText.slice(0, MAX_EXTRACTED_CHARS) : rawText,
      fileName,
      truncated,
    };
  }

  if (kind === 'text') {
    const rawText = buffer.toString('utf8').trim();
    if (!rawText) {
      throw new UnsupportedDocumentError(`El archivo "${fileName}" está vacío.`);
    }
    const truncated = rawText.length > MAX_EXTRACTED_CHARS;
    return {
      kind: 'extracted_text',
      format: 'Texto',
      text: truncated ? rawText.slice(0, MAX_EXTRACTED_CHARS) : rawText,
      fileName,
      truncated,
    };
  }

  if (kind === 'legacy_office') {
    throw new UnsupportedDocumentError(
      `El formato antiguo de "${fileName}" (.doc / .ppt / .xls) no es compatible directamente. Guárdalo como .docx, .pptx, .xlsx o .pdf y reenvíamelo con !.`
    );
  }

  throw new UnsupportedDocumentError(
    `Todavía no puedo leer el formato de "${fileName}". Soporto *fotos*, *stickers*, *videos*, *audios/notas de voz*, *PDF*, *Word (.docx)*, *Excel (.xlsx)*, *PowerPoint (.pptx)* y texto (.txt/.csv/.md).`
  );
}
