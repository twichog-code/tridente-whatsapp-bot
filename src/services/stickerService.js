import sharp from 'sharp';

const STICKER_SIZE = 512;
const MAX_LINE_WIDTH = 472;
const MAX_TOTAL_HEIGHT = 472;
const MAX_STATIC_STICKER_BYTES = 100 * 1024; // WhatsApp recomienda <= 100 KB para stickers estáticos
const TWEMOJI_FETCH_TIMEOUT_MS = 5000;
const MAX_EMOJI_CACHE_ITEMS = 250;

const graphemeSegmenter = new Intl.Segmenter('es', { granularity: 'grapheme' });
const EMOJI_GRAPHEME_REGEX =
  /(\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3)/u;

// Cache en memoria de SVGs/PNGs de Twemoji descargados: Map<codepointKey, Buffer | null>
const emojiAssetCache = new Map();

/**
 * Escapa caracteres especiales para incrustar texto de forma segura dentro de un SVG.
 * @param {string} text
 * @returns {string}
 */
function escapeXml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Divide una cadena en grafemas reales (nunca parte emojis, banderas ni secuencias ZWJ por la mitad).
 * @param {string} text
 * @returns {string[]}
 */
export function splitGraphemes(text) {
  return Array.from(graphemeSegmenter.segment(String(text || '')), (s) => s.segment);
}

/**
 * Determina si un grafema corresponde a un emoji (incluyendo banderas, keycaps y secuencias ZWJ).
 * @param {string} grapheme
 * @returns {boolean}
 */
export function isEmojiGrapheme(grapheme) {
  return EMOJI_GRAPHEME_REGEX.test(grapheme);
}

/**
 * Convierte un grafema emoji a sus posibles códigos hexadecimales para Twemoji CDN.
 * Regla de Twemoji: normalmente elimina `fe0f` salvo cuando hay un ZWJ (`200d`),
 * pero devolvemos ambas variantes como respaldo por si un emoji puntual lo requiere.
 * @param {string} grapheme
 * @returns {string[]}
 */
export function emojiToTwemojiCodepoints(grapheme) {
  const cps = Array.from(grapheme).map((ch) => ch.codePointAt(0).toString(16));
  const hasZwj = cps.includes('200d');
  const full = cps.join('-');
  const withoutFe0f = cps.filter((cp) => cp !== 'fe0f').join('-');

  const candidates = hasZwj ? [full, withoutFe0f] : [withoutFe0f, full];
  return [...new Set(candidates.filter(Boolean))];
}

function cacheEmojiAsset(key, value) {
  if (emojiAssetCache.has(key)) {
    emojiAssetCache.delete(key);
  }
  emojiAssetCache.set(key, value);
  while (emojiAssetCache.size > MAX_EMOJI_CACHE_ITEMS) {
    const oldest = emojiAssetCache.keys().next().value;
    emojiAssetCache.delete(oldest);
  }
}

/**
 * Obtiene el asset SVG/PNG en alta calidad (a color) de un emoji vía Twemoji CDN con caché en memoria.
 * Esto evita que en Linux/Render `librsvg` dibuje cuadros con códigos hexadecimales ("emojis en código").
 * @param {string} grapheme
 * @returns {Promise<Buffer | null>}
 */
async function fetchTwemojiAsset(grapheme) {
  const candidates = emojiToTwemojiCodepoints(grapheme);
  if (candidates.length === 0) return null;

  const cacheKey = candidates[0];
  if (emojiAssetCache.has(cacheKey)) {
    return emojiAssetCache.get(cacheKey);
  }

  for (const cp of candidates) {
    const urls = [
      `https://cdn.jsdelivr.net/gh/jdecked/twemoji@latest/assets/svg/${cp}.svg`,
      `https://cdn.jsdelivr.net/gh/jdecked/twemoji@latest/assets/72x72/${cp}.png`,
    ];

    for (const url of urls) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(TWEMOJI_FETCH_TIMEOUT_MS) });
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > 0) {
            cacheEmojiAsset(cacheKey, buf);
            return buf;
          }
        }
      } catch {
        // Intenta el siguiente formato o variante
      }
    }
  }

  cacheEmojiAsset(cacheKey, null);
  return null;
}

/**
 * Renderiza un emoji a un PNG transparente exactamente de `size x size`.
 * @param {string} grapheme
 * @param {number} size
 * @returns {Promise<Buffer | null>}
 */
async function renderEmojiPng(grapheme, size) {
  const asset = await fetchTwemojiAsset(grapheme);
  if (!asset) return null;

  return sharp(asset, { density: 288 })
    .resize(size, size, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png()
    .toBuffer();
}

/**
 * Calcula el peso visual aproximado de una cadena en grafemas (emojis cuentan como 1.6 caracteres).
 * @param {string} text
 * @returns {number}
 */
function visualLength(text) {
  let len = 0;
  for (const g of splitGraphemes(text)) {
    len += isEmojiGrapheme(g) ? 1.6 : 1;
  }
  return len;
}

/**
 * Recorta una palabra larga respetando grafemas completos (nunca rompe emojis).
 * @param {string} word
 * @param {number} maxUnits
 * @returns {string}
 */
function sliceByVisualLength(word, maxUnits) {
  let out = '';
  let used = 0;
  for (const g of splitGraphemes(word)) {
    const w = isEmojiGrapheme(g) ? 1.6 : 1;
    if (used + w > maxUnits && out) break;
    out += g;
    used += w;
  }
  return out;
}

/**
 * Divide un texto en líneas equilibradas respetando grafemas y emojis completos.
 * @param {string} text
 * @param {number} maxUnitsPerLine
 * @returns {string[]}
 */
function wrapTextLines(text, maxUnitsPerLine) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      current = visualLength(word) > maxUnitsPerLine ? sliceByVisualLength(word, maxUnitsPerLine) : word;
    } else if (visualLength(`${current} ${word}`) <= maxUnitsPerLine) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = visualLength(word) > maxUnitsPerLine ? sliceByVisualLength(word, maxUnitsPerLine) : word;
    }
    if (lines.length >= 5) break;
  }

  if (current && lines.length < 5) {
    lines.push(current);
  }

  return lines;
}

/**
 * Tokeniza una línea en bloques de texto, emojis y espacios para composición exacta.
 * @param {string} line
 * @returns {Array<{ type: 'text' | 'emoji' | 'space', value: string }>}
 */
function tokenizeLine(line) {
  const tokens = [];
  let textBuffer = '';

  const flushText = () => {
    if (textBuffer) {
      tokens.push({ type: 'text', value: textBuffer });
      textBuffer = '';
    }
  };

  for (const g of splitGraphemes(line)) {
    if (isEmojiGrapheme(g)) {
      flushText();
      tokens.push({ type: 'emoji', value: g });
    } else if (/^\s+$/.test(g)) {
      flushText();
      if (tokens.length > 0 && tokens[tokens.length - 1].type !== 'space') {
        tokens.push({ type: 'space', value: ' ' });
      }
    } else {
      textBuffer += g;
    }
  }
  flushText();

  while (tokens.length > 0 && tokens[tokens.length - 1].type === 'space') {
    tokens.pop();
  }
  return tokens;
}

/**
 * Renderiza un segmento de texto en un PNG con línea base fija y ancho ajustado al píxel exacto.
 * @param {string} text
 * @param {number} fontSize
 * @param {number} rowBoxHeight
 * @param {number} baselineY
 * @returns {Promise<{ buffer: Buffer, width: number, height: number } | null>}
 */
async function renderTextRunPng(text, fontSize, rowBoxHeight, baselineY) {
  const cleaned = String(text || '').replace(/[\u200B-\u200D\uFEFF]/g, '');
  if (!cleaned.trim()) return null;

  const strokeWidth = Math.max(7, Math.round(fontSize * 0.16));
  const canvasWidth = Math.max(1200, Math.ceil(cleaned.length * fontSize * 1.1) + 120);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasWidth}" height="${rowBoxHeight}" viewBox="0 0 ${canvasWidth} ${rowBoxHeight}">
  <rect width="100%" height="100%" fill="none"/>
  <text x="48" y="${baselineY}" text-anchor="start" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-weight="900" font-size="${fontSize}" fill="#FFFFFF" stroke="#111111" stroke-width="${strokeWidth}" paint-order="stroke" stroke-linejoin="round">${escapeXml(cleaned)}</text>
</svg>`;

  const fullPng = await sharp(Buffer.from(svg, 'utf8')).png().toBuffer();

  try {
    const { info } = await sharp(fullPng).trim().toBuffer({ resolveWithObject: true });
    if (!info.width || info.width <= 0) return null;

    const extractLeft = Math.max(0, -(info.trimOffsetLeft || 0));
    const extractWidth = Math.min(info.width, canvasWidth - extractLeft);
    if (extractWidth <= 0) return null;

    const cropped = await sharp(fullPng)
      .extract({
        left: extractLeft,
        top: 0,
        width: extractWidth,
        height: rowBoxHeight,
      })
      .png()
      .toBuffer();

    return { buffer: cropped, width: extractWidth, height: rowBoxHeight };
  } catch {
    return null;
  }
}

/**
 * Renderiza una línea completa mezclando texto con borde + emojis Twemoji a color perfectamente alineados.
 * @param {string} line
 * @param {number} fontSize
 * @returns {Promise<{ buffer: Buffer, width: number, height: number } | null>}
 */
async function renderComposedLine(line, fontSize) {
  const tokens = tokenizeLine(line);
  if (tokens.length === 0) return null;

  const rowBoxHeight = Math.round(fontSize * 1.5);
  const baselineY = Math.round(fontSize * 1.12);
  const emojiSize = Math.round(fontSize * 1.06);
  const emojiTop = Math.max(0, Math.round(baselineY - fontSize * 0.9));
  const spaceAdvance = Math.round(fontSize * 0.28);
  const tightGap = Math.round(fontSize * 0.08);

  const items = [];
  let cursorX = 0;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'space') {
      cursorX += spaceAdvance;
      continue;
    }

    if (token.type === 'emoji') {
      const emojiPng = await renderEmojiPng(token.value, emojiSize);
      if (emojiPng) {
        if (items.length > 0 && tokens[i - 1]?.type !== 'space') {
          cursorX += tightGap;
        }
        items.push({
          input: emojiPng,
          left: cursorX,
          top: emojiTop,
        });
        cursorX += emojiSize;
        continue;
      }
      // Fallback último recurso si falla CDN: intentar renderizar como texto
      const fallback = await renderTextRunPng(token.value, fontSize, rowBoxHeight, baselineY);
      if (fallback) {
        items.push({ input: fallback.buffer, left: cursorX, top: 0 });
        cursorX += fallback.width;
      }
      continue;
    }

    const rendered = await renderTextRunPng(token.value, fontSize, rowBoxHeight, baselineY);
    if (rendered) {
      if (items.length > 0 && tokens[i - 1]?.type === 'emoji') {
        cursorX += tightGap;
      }
      items.push({
        input: rendered.buffer,
        left: cursorX,
        top: 0,
      });
      cursorX += rendered.width;
    }
  }

  if (items.length === 0 || cursorX <= 0) return null;

  const lineWidth = Math.max(1, cursorX);
  let linePng = await sharp({
    create: {
      width: lineWidth,
      height: rowBoxHeight,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite(items)
    .png()
    .toBuffer();

  let finalWidth = lineWidth;
  let finalHeight = rowBoxHeight;

  if (finalWidth > MAX_LINE_WIDTH) {
    const scale = MAX_LINE_WIDTH / finalWidth;
    finalWidth = MAX_LINE_WIDTH;
    finalHeight = Math.max(1, Math.round(finalHeight * scale));
    linePng = await sharp(linePng).resize(finalWidth, finalHeight).png().toBuffer();
  }

  return { buffer: linePng, width: finalWidth, height: finalHeight };
}

/**
 * Codifica un canvas PNG 512x512 a WebP asegurando el límite de 100 KB recomendado por WhatsApp.
 * @param {Buffer} pngBuffer
 * @returns {Promise<Buffer>}
 */
async function encodeStickerWebp(pngBuffer) {
  const qualities = [88, 75, 58, 40, 25];
  let webpBuffer = null;

  for (const quality of qualities) {
    webpBuffer = await sharp(pngBuffer)
      .webp({ quality, effort: 4 })
      .toBuffer();

    if (webpBuffer.length <= MAX_STATIC_STICKER_BYTES) {
      break;
    }
  }

  return webpBuffer;
}

/**
 * Si el usuario pide un sticker SOLO de emojis (ej. `!sticker 😂` o `!sticker 🔥🇻🇪`),
 * los renderiza en tamaño grande, centrados y en color HD con Twemoji.
 * @param {string[]} emojis
 * @returns {Promise<Buffer | null>}
 */
async function createEmojiOnlySticker(emojis) {
  const limited = emojis.slice(0, 6);
  const count = limited.length;

  let emojiSize = 360;
  let maxPerRow = 1;
  if (count === 2) {
    emojiSize = 220;
    maxPerRow = 2;
  } else if (count === 3) {
    emojiSize = 152;
    maxPerRow = 3;
  } else if (count === 4) {
    emojiSize = 200;
    maxPerRow = 2;
  } else if (count >= 5) {
    emojiSize = 148;
    maxPerRow = 3;
  }

  const gap = Math.round(emojiSize * 0.1);
  const rendered = [];
  for (const e of limited) {
    const buf = await renderEmojiPng(e, emojiSize);
    if (buf) rendered.push(buf);
  }
  if (rendered.length === 0) return null;

  const rows = [];
  for (let i = 0; i < rendered.length; i += maxPerRow) {
    rows.push(rendered.slice(i, i + maxPerRow));
  }

  const totalH = rows.length * emojiSize + (rows.length - 1) * gap;
  const startY = Math.round((STICKER_SIZE - totalH) / 2);
  const composites = [];

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const rowW = row.length * emojiSize + (row.length - 1) * gap;
    const startX = Math.round((STICKER_SIZE - rowW) / 2);
    const y = startY + r * (emojiSize + gap);

    for (let c = 0; c < row.length; c++) {
      composites.push({
        input: row[c],
        left: startX + c * (emojiSize + gap),
        top: y,
      });
    }
  }

  const canvasPng = await sharp({
    create: {
      width: STICKER_SIZE,
      height: STICKER_SIZE,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite(composites)
    .png()
    .toBuffer();

  return encodeStickerWebp(canvasPng);
}

/**
 * Convierte un sticker WebP de WhatsApp en una imagen PNG nítida lista para descargar/enviar con `!foto`.
 * @param {Buffer} stickerBuffer
 * @returns {Promise<Buffer>}
 */
export async function convertStickerToImage(stickerBuffer) {
  if (!Buffer.isBuffer(stickerBuffer) || stickerBuffer.length === 0) {
    throw new Error('No se recibió un sticker válido para convertir a imagen.');
  }

  return sharp(stickerBuffer, { page: 0 })
    .rotate()
    .png({ compressionLevel: 6 })
    .toBuffer();
}

/**
 * Genera un bloque de texto con borde negro + emojis Twemoji a color para superponer en un meme.
 * @param {string} rawCaption
 * @param {number} maxHeight
 * @returns {Promise<{ buffer: Buffer, width: number, height: number } | null>}
 */
async function renderCaptionOverlayBlock(rawCaption, maxHeight) {
  const normalized = String(rawCaption || '').replace(/\s+/g, ' ').trim();
  const cleanText = splitGraphemes(normalized).slice(0, 60).join('').trim();
  if (!cleanText) return null;

  const units = visualLength(cleanText);
  const fontSize = units > 26 ? 40 : units > 14 ? 48 : 56;
  const maxUnitsPerLine = units > 26 ? 18 : units > 14 ? 14 : 12;
  const lines = wrapTextLines(cleanText, maxUnitsPerLine).slice(0, 2);

  const renderedLines = [];
  for (const line of lines) {
    const composed = await renderComposedLine(line, fontSize);
    if (composed) renderedLines.push(composed);
  }
  if (renderedLines.length === 0) return null;

  const lineStepRatio = 0.84;
  let blockHeight = 0;
  const offsets = [];
  for (let i = 0; i < renderedLines.length; i++) {
    offsets.push(blockHeight);
    blockHeight +=
      i < renderedLines.length - 1
        ? Math.round(renderedLines[i].height * lineStepRatio)
        : renderedLines[i].height;
  }

  const blockWidth = Math.max(...renderedLines.map((l) => l.width));
  let blockPng = await sharp({
    create: {
      width: Math.max(1, blockWidth),
      height: Math.max(1, blockHeight),
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite(
      renderedLines.map((l, i) => ({
        input: l.buffer,
        left: Math.round((blockWidth - l.width) / 2),
        top: offsets[i],
      }))
    )
    .png()
    .toBuffer();

  let finalW = blockWidth;
  let finalH = blockHeight;
  if (finalW > MAX_LINE_WIDTH || finalH > maxHeight) {
    const scale = Math.min(MAX_LINE_WIDTH / finalW, maxHeight / finalH);
    finalW = Math.max(1, Math.round(finalW * scale));
    finalH = Math.max(1, Math.round(finalH * scale));
    blockPng = await sharp(blockPng).resize(finalW, finalH).png().toBuffer();
  }

  return { buffer: blockPng, width: finalW, height: finalH };
}

/**
 * Crea un sticker estilo meme (512x512 WebP <= 100 KB) combinando una foto con texto/emojis
 * arriba y/o abajo (usa `|` para separar texto superior e inferior, ej. `arriba | abajo`).
 *
 * @param {Buffer} imageBuffer
 * @param {string} captionText
 * @returns {Promise<Buffer>}
 */
export async function createMemeStickerFromImage(imageBuffer, captionText) {
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new Error('No se recibió una imagen válida para crear el sticker.');
  }

  const raw = String(captionText || '').trim();
  if (!raw) {
    return createStickerFromImage(imageBuffer);
  }

  let topText = '';
  let bottomText = '';
  if (raw.includes('|')) {
    const [topPart, ...rest] = raw.split('|');
    topText = topPart.trim();
    bottomText = rest.join(' ').trim();
  } else {
    bottomText = raw;
  }

  const basePng = await sharp(imageBuffer)
    .rotate()
    .resize(STICKER_SIZE, STICKER_SIZE, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png()
    .toBuffer();

  const composites = [];
  if (topText) {
    const topBlock = await renderCaptionOverlayBlock(topText, 130);
    if (topBlock) {
      composites.push({
        input: topBlock.buffer,
        left: Math.round((STICKER_SIZE - topBlock.width) / 2),
        top: 14,
      });
    }
  }

  if (bottomText) {
    const bottomBlock = await renderCaptionOverlayBlock(bottomText, 130);
    if (bottomBlock) {
      composites.push({
        input: bottomBlock.buffer,
        left: Math.round((STICKER_SIZE - bottomBlock.width) / 2),
        top: Math.max(0, STICKER_SIZE - bottomBlock.height - 14),
      });
    }
  }

  if (composites.length === 0) {
    return createStickerFromImage(imageBuffer);
  }

  const composedPng = await sharp(basePng).composite(composites).png().toBuffer();
  return encodeStickerWebp(composedPng);
}

/**
 * Convierte una imagen (JPG/PNG/WEBP/GIF) en un sticker WebP 512x512 con fondo transparente
 * listo para enviar por WhatsApp con Baileys.
 *
 * @param {Buffer} imageBuffer
 * @returns {Promise<Buffer>}
 */
export async function createStickerFromImage(imageBuffer) {
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new Error('No se recibió una imagen válida para crear el sticker.');
  }

  const qualities = [80, 60, 42, 25];
  let webpBuffer = null;

  for (const quality of qualities) {
    webpBuffer = await sharp(imageBuffer)
      .rotate()
      .resize(STICKER_SIZE, STICKER_SIZE, {
        fit: 'contain',
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .webp({ quality, effort: 4 })
      .toBuffer();

    if (webpBuffer.length <= MAX_STATIC_STICKER_BYTES) {
      break;
    }
  }

  return webpBuffer;
}

/**
 * Genera un sticker WebP 512x512 con fondo transparente a partir de un texto y/o emojis.
 * Renderiza los emojis en color HD vía Twemoji (nunca salen como cuadros de código en Linux/Render)
 * y ajusta texto + emojis centrados sin recortes.
 *
 * @param {string} rawText
 * @returns {Promise<Buffer>}
 */
export async function createStickerFromText(rawText) {
  const normalized = String(rawText || '').replace(/\s+/g, ' ').trim();
  const graphemes = splitGraphemes(normalized).slice(0, 80);
  const cleanText = graphemes.join('').trim();

  if (!cleanText) {
    throw new Error('Escribe un texto o emoji después de !sticker para generar el sticker.');
  }

  // Caso especial: sticker compuesto únicamente por emojis (y espacios)
  const nonSpaceGraphemes = graphemes.filter((g) => !/^\s+$/.test(g));
  if (nonSpaceGraphemes.length > 0 && nonSpaceGraphemes.every((g) => isEmojiGrapheme(g))) {
    const emojiSticker = await createEmojiOnlySticker(nonSpaceGraphemes);
    if (emojiSticker) return emojiSticker;
  }

  const totalUnits = visualLength(cleanText);
  let fontSize = 72;
  let maxUnitsPerLine = 10;

  if (totalUnits > 52) {
    fontSize = 44;
    maxUnitsPerLine = 17;
  } else if (totalUnits > 26) {
    fontSize = 52;
    maxUnitsPerLine = 14;
  } else if (totalUnits > 12) {
    fontSize = 62;
    maxUnitsPerLine = 12;
  }

  const lines = wrapTextLines(cleanText, maxUnitsPerLine);
  const renderedLines = [];

  for (const line of lines) {
    const composed = await renderComposedLine(line, fontSize);
    if (composed) renderedLines.push(composed);
  }

  if (renderedLines.length === 0) {
    throw new Error('No se pudo generar el sticker con ese texto.');
  }

  // Apilar todas las líneas centradas con solapamiento vertical suave (elimina aire sobrante del rowBox)
  const lineStepRatio = 0.84;
  let blockHeight = 0;
  const offsets = [];
  for (let i = 0; i < renderedLines.length; i++) {
    offsets.push(blockHeight);
    blockHeight +=
      i < renderedLines.length - 1
        ? Math.round(renderedLines[i].height * lineStepRatio)
        : renderedLines[i].height;
  }

  const blockWidth = Math.max(...renderedLines.map((l) => l.width));
  const blockComposites = renderedLines.map((l, i) => ({
    input: l.buffer,
    left: Math.round((blockWidth - l.width) / 2),
    top: offsets[i],
  }));

  let blockPng = await sharp({
    create: {
      width: Math.max(1, blockWidth),
      height: Math.max(1, blockHeight),
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite(blockComposites)
    .png()
    .toBuffer();

  // Asegurar que el bloque entero quepa con margen limpio dentro de 512x512
  let finalW = blockWidth;
  let finalH = blockHeight;
  if (finalW > MAX_LINE_WIDTH || finalH > MAX_TOTAL_HEIGHT) {
    const scale = Math.min(MAX_LINE_WIDTH / finalW, MAX_TOTAL_HEIGHT / finalH);
    finalW = Math.max(1, Math.round(finalW * scale));
    finalH = Math.max(1, Math.round(finalH * scale));
    blockPng = await sharp(blockPng).resize(finalW, finalH).png().toBuffer();
  }

  const canvasPng = await sharp({
    create: {
      width: STICKER_SIZE,
      height: STICKER_SIZE,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([
      {
        input: blockPng,
        left: Math.round((STICKER_SIZE - finalW) / 2),
        top: Math.round((STICKER_SIZE - finalH) / 2),
      },
    ])
    .png()
    .toBuffer();

  return encodeStickerWebp(canvasPng);
}
