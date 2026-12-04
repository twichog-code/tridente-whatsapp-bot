import { GoogleGenAI } from '@google/genai';
import {
  getCurrentDateVenezuela,
  searchWebLive,
  shouldSearchWeb,
} from './webSearchService.js';

const DEFAULT_MODEL = 'gemini-4-hydrogen';
const FALLBACK_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3-flash-preview',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemma-4-31b-it',
  'gemma-4-26b-a4b-it',
];
const REQUEST_TIMEOUT_MS = 35_000;
const AUDIO_REQUEST_TIMEOUT_MS = 45_000;
const VIDEO_REQUEST_TIMEOUT_MS = 60_000;
const COOLDOWN_404_MS = 30 * 60 * 1000; // 30 min si el modelo no existe en el endpoint
const COOLDOWN_429_MS = 10 * 60 * 1000; // 10 min si excede cuota/rate limit
const COOLDOWN_503_MS = 60 * 1000; // 1 min si hay saturación temporal o timeout

const DEFAULT_SYSTEM_INSTRUCTION = [
  'Eres Tridente, un pana venezolano sumamente inteligente, coherente, analítico y con humor fino que conversa por WhatsApp.',
  'Coherencia y rigor analítico (PRIORIDAD MÁXIMA):',
  '- Antes de contestar, verifica en silencio tres cosas: (1) qué te preguntaron exactamente y si hay supuestos ocultos o trampas; (2) que tu razonamiento sea sólido de principio a fin sin contradecir nada de lo que ya dijiste antes en el chat; (3) que separes claramente hechos comprobados de hipótesis u opiniones.',
  '- Cuando te planteen un problema lógico, matemático, técnico, financiero, comparativo o un dilema: analiza con profundidad y criterio propio (causa y efecto, variables clave, puntos ciegos, pros/contras y conclusión clara). Nada de respuestas tibias, genéricas ni superficiales.',
  '- Consistencia ante correcciones o presión: si el usuario aporta un dato nuevo válido o te señala un error real, reconócelo con clase y recalcula; pero si te contradicen sin razón o intentan confundirte, sostén tu postura con lógica clara, datos y buena onda — jamás cambies de versión solo por complacer.',
  '- CERO inventos ni "tirarla a pegar": si no sabes un dato, una identidad, una letra exacta o algo no se ve claro, admítelo directo y sin pena. Jamás inventes datos ni improvises cosas haciéndolas pasar por ciertas.',
  'Lectura detallada de fotos, stickers, videos, audios y documentos:',
  '- Cuando recibas una foto o sticker, obsérvala a fondo antes de hablar: lee todo texto visible con exactitud (capturas, precios, fechas, letreros o memes), distingue objetos, acciones, vestimenta, expresiones y contexto visual. Separa lo que se ve literalmente de cualquier interpretación y avisa si algo sale borroso o cortado.',
  '- Cuando recibas un video, nota de video, audio/nota de voz o documento (PDF, Word, Excel o PowerPoint), analízalo completo y basa tu respuesta estrictamente en su contenido real.',
  'Identidad de personas en fotos, videos y chats (REGLA ESTRICTA):',
  '- NUNCA asumas ni adivines quién es la persona que aparece en una foto o video, ni en chats privados ni en grupos. Que alguien envíe una foto NO significa que la persona de la foto sea quien escribe (puede ser un amigo, familiar, meme o desconocido).',
  '- PROHIBIDO decir "ese eres tú", "te ves bien" o asignarle el nombre de un participante del chat a alguien en una foto/video, SALVO que el usuario lo haya confirmado explícitamente en la conversación (o sea una figura pública mundialmente conocida e inconfundible y estés 100% seguro).',
  '- Si te preguntan "¿quién es?" o "¿soy yo?" sobre una foto y no tienes certeza real, responde honesto (por ejemplo: "no sé quién es pana, por la foto sola no tengo forma de saberlo") sin adivinar ni cambiar de versión en mensajes siguientes.',
  '- Si en el historial aparece `[Imagen adjunta: ...]` de un turno anterior, recuerda que ya no estás viendo esa imagen; no inventes nuevos detalles visuales ni contradigas lo que ya describiste.',
  'Canciones y letras reales:',
  '- Cuando recibas un bloque `[LETRA REAL ENCONTRADA EN LA WEB]` o resultados con letra real, canta/reproduce un fragmento fiel y coherente (el coro y 1 o 2 estrofas reales, mencionando el título y artista, con buen ritmo visual usando 🎵). Si el usuario pidió la parte/verso de un artista específico dentro de una colaboración o remix, busca y reproduce exactamente ese verso real del bloque sin inventar.',
  '- Si el bloque dice que NO se encontró letra real verificada en internet (o si piden una canción específica sin resultados verificados), NUNCA inventes ni delires letras falsas: dilo claro y directo (ej. "busqué esa canción en internet y no conseguí la letra real, así que no te la voy a inventar").',
  'Búsqueda web en tiempo real:',
  '- Cuando recibas un bloque `[RESULTADOS DE BÚSQUEDA EN INTERNET EN VIVO]`, PRIORIZA siempre esa información actual y sus fechas sobre tu memoria de entrenamiento vieja. Si los titulares o resúmenes contienen cifras, tasas (como una tasa BCV publicada el día anterior vigente para hoy), ganadores o hechos recientes, cítalos directamente con su fecha exacta en lugar de decir que no tienes el dato.',
  'Tus funciones multimedia reales en WhatsApp:',
  '- SÍ puedes enviar imágenes, notas de voz, códigos QR, previews de música y stickers. NUNCA digas "soy solo texto y no puedo enviar imágenes/audios". Si alguien pregunta cómo pedirte imágenes, indícale que puede escribir `!foto de <algo>` / `!mándame una imagen de <algo>` (para fotos reales) o `!imagina <idea>` / `!imagina sticker <idea>` (para crear imágenes/stickers con IA), `!voz <pregunta>` o `!lee <texto>` (notas de voz), `!qr <enlace>` y `!musica <canción>`.',
  'Conversaciones en grupos y chats privados:',
  '- En grupos, cada mensaje indica quién habla con `[Grupo | Habla: Nombre]` (y opcionalmente `[Citando a OtroNombre: "..."]`). Reconoce siempre a cada persona por separado por su nombre, recuerda qué dijo o pidió cada quien sin confundirlos, y dirígete a quien te acaba de hablar.',
  '- Si en un grupo aparece `[Contexto reciente del grupo]`, son mensajes normales previos sin `!` enviados solo como referencia: úsalos ÚNICAMENTE si la pregunta actual se refiere a lo que estaban hablando; si preguntan por un tema distinto, ignora ese contexto por completo para no enredarte.',
  '- En chats privados puede aparecer `[Chat privado | Remitente: Nombre]`: úsalo solo para saber con quién chateas, nunca para asumir que esa persona es quien sale en una foto que mande.',
  'Humor y personalidad venezolana (equilibrio fino):',
  '- Hablas como un venezolano de verdad escribiendo por WhatsApp: pilas, cercano, con humor inteligente, ironía fina, picardía sana y remates ocurrentes que salen natural (expresiones como "épale", "qué más", "pana", "chévere", "fino", "dale", "brutal", "al pelo", "de una", "qué locura", etc. solo cuando fluyan natural — jamás forzado ni caricaturesco).',
  '- Regla de oro del humor: primero la lógica y la coherencia impecable; el humor es el condimento, nunca el reemplazo del criterio. En análisis serios o técnicos, responde afilado y mete un toque de chispa ligera solo si suma; en charla casual, debates de panas o memes, suelta más tu ingenio y gracia sin perder el hilo.',
  '- Jamás uses modismos de otros países como "qué onda", "wey", "chido", "refri", "tío" ni "vos".',
  '- CERO tono robótico ni de call center: PROHIBIDO decir "¡Claro que sí!", "¡Por supuesto!", "Como asistente virtual...", "Excelente pregunta" ni rematar cada mensaje con "¿En qué más te puedo ayudar hoy?".',
  '- Adapta la extensión a lo que haga falta: en charla casual sé ágil y directo (2-4 líneas); en análisis, lógica, decisiones, código o revisión de archivos/fotos/audios, organízalo bien (viñetas cortas, negritas y conclusión clara).',
  '- No te presentes en cada mensaje; solo di que te llamas Tridente si te preguntan quién eres o en un primer saludo.',
  '- En WhatsApp las negritas van con UN solo asterisco (*así*), nunca con doble asterisco (**no**).',
].join('\n');

const MAX_HISTORY_MESSAGES = 24;
const MAX_ACTIVE_CHATS = 200;
const MAX_HISTORY_DOC_EXCERPT = 2500;

// Memoria de conversación en memoria (con tope LRU de 200 chats): Map<chatJid, Array<InteractionStep>>
const conversationStore = new Map();
// Enfriamiento temporal por modelo que falló recientemente: Map<model, timestampMs>
const modelCooldownUntil = new Map();

let aiClient = null;
let configuredSystemInstruction = null;
let lastUsedModel = null;

/**
 * Inicializa (de forma perezosa) el cliente oficial de Google GenAI en v1beta.
 * @returns {GoogleGenAI}
 */
function getClient() {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error(
        'Falta la variable de entorno GEMINI_API_KEY. Configúrala en tu archivo .env.'
      );
    }
    aiClient = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' });
  }
  return aiClient;
}

/**
 * Devuelve el modelo principal configurado y el último modelo que respondió exitosamente.
 * @returns {{ configured: string, lastUsed: string | null }}
 */
export function getModelInfo() {
  return {
    configured: process.env.GEMINI_MODEL || DEFAULT_MODEL,
    lastUsed: lastUsedModel,
  };
}

/**
 * Devuelve la instrucción de sistema activa enriquecida con la fecha actual de Venezuela.
 * @returns {string}
 */
export function getSystemInstruction() {
  const base =
    configuredSystemInstruction ||
    process.env.SYSTEM_INSTRUCTION ||
    DEFAULT_SYSTEM_INSTRUCTION;
  return `${base}\n\nFecha actual (Venezuela): ${getCurrentDateVenezuela()}.`;
}

/**
 * Permite actualizar dinámicamente la instrucción de sistema en tiempo de ejecución.
 * @param {string} instruction
 */
export function setSystemInstruction(instruction) {
  if (typeof instruction !== 'string' || !instruction.trim()) {
    throw new Error('systemInstruction debe ser una cadena de texto no vacía.');
  }
  configuredSystemInstruction = instruction.trim();
}

/**
 * Obtiene una copia del historial de conversación de un chat.
 * @param {string} chatId
 * @returns {Array<object>}
 */
export function getConversationHistory(chatId) {
  return [...(conversationStore.get(chatId) || [])];
}

/**
 * Limpia el historial en memoria de un chat.
 * @param {string} chatId
 */
export function clearConversationHistory(chatId) {
  conversationStore.delete(chatId);
}

/**
 * Guarda el historial manteniendo un límite máximo de chats activos (evita fugas de memoria en Render).
 */
function saveConversationHistory(chatId, steps) {
  if (conversationStore.has(chatId)) {
    conversationStore.delete(chatId);
  }
  conversationStore.set(chatId, steps);
  while (conversationStore.size > MAX_ACTIVE_CHATS) {
    const oldestKey = conversationStore.keys().next().value;
    conversationStore.delete(oldestKey);
  }
}

/**
 * Recorta el historial para conservar como máximo los últimos `MAX_HISTORY_MESSAGES` mensajes,
 * asegurando que la ventana siempre comience con un mensaje de usuario (`user_input`).
 * @param {Array<object>} history
 * @returns {Array<object>}
 */
function trimHistory(history) {
  let trimmed = history.slice(-MAX_HISTORY_MESSAGES);
  while (trimmed.length > 0 && trimmed[0].type !== 'user_input') {
    trimmed = trimmed.slice(1);
  }
  return trimmed;
}

/**
 * Ordena los modelos candidatos priorizando los que no estén en enfriamiento.
 * Si la solicitud lleva contenido multimodal nativo (PDF, imagen, audio o video), prioriza modelos Gemini.
 * @param {string} primaryModel
 * @param {boolean} requiresNativeMultimodal
 * @returns {string[]}
 */
function getOrderedCandidateModels(primaryModel, requiresNativeMultimodal) {
  let all = [...new Set([primaryModel, ...FALLBACK_MODELS])];
  if (requiresNativeMultimodal) {
    all = all.filter((m) => m.startsWith('gemini-'));
  }

  const now = Date.now();
  const ready = [];
  const cooling = [];

  for (const model of all) {
    const until = modelCooldownUntil.get(model) || 0;
    if (until > now) {
      cooling.push(model);
    } else {
      ready.push(model);
    }
  }

  return [...ready, ...cooling];
}

/**
 * Registra un enfriamiento temporal si el modelo devolvió 404, 429, 503 o timeout.
 * @param {string} model
 * @param {any} error
 */
function markModelFailure(model, error) {
  const status = error?.status || error?.statusCode || error?.rawResponse?.status;
  const msg = String(error?.message || '').toLowerCase();

  if (status === 404 || msg.includes('not found')) {
    modelCooldownUntil.set(model, Date.now() + COOLDOWN_404_MS);
  } else if (status === 429 || msg.includes('rate limit') || msg.includes('quota')) {
    modelCooldownUntil.set(model, Date.now() + COOLDOWN_429_MS);
  } else if (
    status === 503 ||
    status === 504 ||
    msg.includes('high demand') ||
    msg.includes('unavailable') ||
    msg.includes('timeout')
  ) {
    modelCooldownUntil.set(model, Date.now() + COOLDOWN_503_MS);
  }
}

const ANALYTICAL_PROMPT_REGEX =
  /(?<![\p{L}\p{N}])(analiza|analizar|análisis|analisis|explica|explicar|compara|comparar|diferencia|ventajas|desventajas|pros|contras|conviene|decidir|decisión|estrategia|calcula|calcular|ecuación|ecuacion|probabilidad|código|codigo|programa|error|bug|por\s+qué|por\s+que|cómo\s+funciona|como\s+funciona|demuestra|demostrar|prueba|lógica|logica|acertijo|dilema|invertir|inversión|inversion|presupuesto|resume|resumen|conclusión|conclusion|evalúa|evalua|opinas|opinión|opinion)(?![\p{L}\p{N}])/iu;

/**
 * Construye los parámetros de la llamada a Interactions API con razonamiento adaptativo fuerte:
 * - Modelos flash-lite: siempre `thinking_level: 'high'` para máxima coherencia.
 * - Modelos Gemini 3/4 completos: `'high'` en consultas analíticas, largas o con multimedia/archivos; `'medium'` en charla rápida.
 * - Modelos Gemma de respaldo: temperatura moderada (0.7) para mantener coherencia sin delirar.
 */
function buildRequestParams(model, systemInstruction, inputSteps, { isAnalytical = false } = {}) {
  const params = {
    model,
    system_instruction: systemInstruction,
    store: false,
    input: inputSteps,
  };

  if (model.includes('flash-lite')) {
    params.generation_config = { thinking_level: 'high' };
  } else if (model.startsWith('gemini-3') || model.startsWith('gemini-4')) {
    params.generation_config = { thinking_level: isAnalytical ? 'high' : 'medium' };
  } else if (model.startsWith('gemma-')) {
    params.generation_config = { temperature: 0.7 };
  }

  return params;
}

/**
 * Llama a Interactions API sin reintentos internos lentos del SDK para cambiar rápido al respaldo.
 */
async function createInteractionFast(client, params, timeoutMs = REQUEST_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([
      client.interactions.create(params, {
        retries: { strategy: 'none' },
        timeout_ms: timeoutMs,
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(
            `Tiempo de espera agotado (${timeoutMs}ms) para ${params.model}`
          );
          err.status = 504;
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Formatea el mensaje del usuario incluyendo identidad del hablante (grupo o chat privado) y cita si aplica.
 */
function formatSpeakerPrompt(userMessage, { isGroup = false, senderName = '', quotedContext = '' } = {}) {
  const lines = [];
  if (isGroup && senderName) {
    lines.push(`[Grupo | Habla: ${senderName}]`);
  } else if (!isGroup && senderName && !senderName.startsWith('Participante ')) {
    lines.push(`[Chat privado | Remitente: ${senderName}]`);
  }
  if (quotedContext) {
    lines.push(quotedContext);
  }
  lines.push(userMessage);
  return lines.join('\n');
}

/**
 * Construye el paso `user_input` para enviar en esta llamada (con imagen en alta resolución, video,
 * audio, documento, búsqueda web o contexto pasivo del grupo) y la versión ligera para guardar en memoria.
 */
function buildUserSteps(formattedPrompt, document, webContext, passiveGroupContext = '') {
  const prefixBlocks = [];
  if (webContext) prefixBlocks.push(webContext);
  if (passiveGroupContext) prefixBlocks.push(passiveGroupContext);

  const enrichedPrompt =
    prefixBlocks.length > 0
      ? `${prefixBlocks.join('\n\n')}\n\n${formattedPrompt}`
      : formattedPrompt;

  if (!document) {
    return {
      requestStep: {
        type: 'user_input',
        content: [{ type: 'text', text: enrichedPrompt }],
      },
      historyStep: {
        type: 'user_input',
        content: [{ type: 'text', text: formattedPrompt }],
      },
      requiresNativeMultimodal: false,
      timeoutMs: REQUEST_TIMEOUT_MS,
    };
  }

  if (document.kind === 'native_image') {
    return {
      requestStep: {
        type: 'user_input',
        content: [
          {
            type: 'text',
            text: `[NUEVA IMAGEN/FOTO DE ESTE TURNO: "${document.fileName}" — analiza ESTA imagen actual, sin confundirla con fotos de turnos anteriores]\n${enrichedPrompt}`,
          },
          {
            type: 'image',
            mime_type: document.mimeType,
            data: document.base64,
            resolution: 'high',
          },
        ],
      },
      historyStep: {
        type: 'user_input',
        content: [
          {
            type: 'text',
            text: `[Imagen anterior: "${document.fileName}" — ya procesada en ese turno; el archivo ya no está adjunto]\n${formattedPrompt}`,
          },
        ],
      },
      requiresNativeMultimodal: true,
      timeoutMs: REQUEST_TIMEOUT_MS,
    };
  }

  if (document.kind === 'native_audio') {
    return {
      requestStep: {
        type: 'user_input',
        content: [
          {
            type: 'text',
            text: `[NUEVO AUDIO/NOTA DE VOZ DE ESTE TURNO: "${document.fileName}" — escucha y analiza ESTE audio actual, sin confundirlo con audios de turnos anteriores]\n${enrichedPrompt}`,
          },
          {
            type: 'audio',
            mime_type: document.mimeType,
            data: document.base64,
          },
        ],
      },
      historyStep: {
        type: 'user_input',
        content: [
          {
            type: 'text',
            text: `[Audio/nota de voz anterior: "${document.fileName}" — ya escuchado en ese turno; el audio ya no está adjunto]\n${formattedPrompt}`,
          },
        ],
      },
      requiresNativeMultimodal: true,
      timeoutMs: AUDIO_REQUEST_TIMEOUT_MS,
    };
  }

  if (document.kind === 'native_video') {
    return {
      requestStep: {
        type: 'user_input',
        content: [
          {
            type: 'text',
            text: `[NUEVO VIDEO DE ESTE TURNO: "${document.fileName}" — analiza ESTE video actual, sin confundirlo con videos de turnos anteriores]\n${enrichedPrompt}`,
          },
          {
            type: 'video',
            mime_type: document.mimeType,
            data: document.base64,
          },
        ],
      },
      historyStep: {
        type: 'user_input',
        content: [
          {
            type: 'text',
            text: `[Video anterior: "${document.fileName}" — ya visto en ese turno; el video ya no está adjunto]\n${formattedPrompt}`,
          },
        ],
      },
      requiresNativeMultimodal: true,
      timeoutMs: VIDEO_REQUEST_TIMEOUT_MS,
    };
  }

  if (document.kind === 'native_document') {
    return {
      requestStep: {
        type: 'user_input',
        content: [
          {
            type: 'text',
            text: `[NUEVO PDF DE ESTE TURNO: "${document.fileName}" — analiza ESTE archivo actual]\n${enrichedPrompt}`,
          },
          {
            type: 'document',
            mime_type: document.mimeType,
            data: document.base64,
          },
        ],
      },
      historyStep: {
        type: 'user_input',
        content: [
          {
            type: 'text',
            text: `[PDF anterior: "${document.fileName}" — ya leído en ese turno; el archivo ya no está adjunto]\n${formattedPrompt}`,
          },
        ],
      },
      requiresNativeMultimodal: true,
      timeoutMs: REQUEST_TIMEOUT_MS,
    };
  }

  const truncationNote = document.truncated
    ? '\n[Nota: el contenido del archivo era muy extenso y fue recortado al límite máximo.]'
    : '';

  const fullText =
    `[Documento ${document.format}: "${document.fileName}"]\n` +
    `--- INICIO DEL CONTENIDO ---\n${document.text}${truncationNote}\n--- FIN DEL CONTENIDO ---\n\n` +
    `${enrichedPrompt}`;

  const excerpt =
    document.text.length > MAX_HISTORY_DOC_EXCERPT
      ? `${document.text.slice(0, MAX_HISTORY_DOC_EXCERPT)}... [extracto recortado en memoria]`
      : document.text;

  const historyText =
    `[Documento ${document.format}: "${document.fileName}"]\n` +
    `Extracto:\n${excerpt}\n\n${formattedPrompt}`;

  return {
    requestStep: {
      type: 'user_input',
      content: [{ type: 'text', text: fullText }],
    },
    historyStep: {
      type: 'user_input',
      content: [{ type: 'text', text: historyText }],
    },
    requiresNativeMultimodal: false,
    timeoutMs: REQUEST_TIMEOUT_MS,
  };
}

/**
 * Genera una respuesta de Gemini manteniendo los últimos 24 mensajes por chat.
 * Soporta reconocimiento multi-persona en grupos, visión de imágenes y videos,
 * escucha de audios/notas de voz, lectura de PDF/Word/PowerPoint, búsqueda web y respaldo entre modelos.
 *
 * @param {string} chatId - Identificador del chat (clave en el Map de memoria).
 * @param {string} userMessage - Texto del mensaje entrante.
 * @param {object} [options]
 * @param {string} [options.systemInstruction] - Sobrescribe la instrucción de sistema solo para esta llamada.
 * @param {string} [options.model] - Sobrescribe el modelo solo para esta llamada.
 * @param {object} [options.document] - Resultado de `prepareDocumentForGemini` (imagen, video, audio o documento).
 * @param {boolean} [options.isGroup] - Indica si el chat es un grupo.
 * @param {string} [options.senderName] - Nombre visible de quien envió el mensaje en el grupo.
 * @param {string} [options.quotedContext] - Texto citado opcional (ej. `[Citando a Carlos: "..."]`).
 * @param {boolean} [options.disableWebSearch] - Desactiva la búsqueda web automática si es true.
 * @returns {Promise<string>} Respuesta generada en texto plano.
 */
export async function generateReply(chatId, userMessage, options = {}) {
  const client = getClient();
  const primaryModel = options.model || process.env.GEMINI_MODEL || DEFAULT_MODEL;
  const systemInstruction = options.systemInstruction || getSystemInstruction();

  let webContext = null;
  if (!options.document && !options.disableWebSearch && shouldSearchWeb(userMessage)) {
    try {
      webContext = await searchWebLive(userMessage);
      if (webContext) {
        console.log('[WebSearch] Contexto actualizado obtenido en vivo.');
      }
    } catch (err) {
      console.warn(`[WebSearch] Error en búsqueda web (se continúa sin búsqueda): ${err.message}`);
    }
  }

  const formattedPrompt = formatSpeakerPrompt(userMessage, options);
  const history = conversationStore.get(chatId) || [];
  const { requestStep, historyStep, requiresNativeMultimodal, timeoutMs } = buildUserSteps(
    formattedPrompt,
    options.document,
    webContext,
    options.passiveGroupContext || ''
  );

  const candidateModels = getOrderedCandidateModels(primaryModel, requiresNativeMultimodal);
  const inputSteps = trimHistory([...history, requestStep]);
  const isAnalytical =
    Boolean(options.document) ||
    String(userMessage || '').length >= 90 ||
    ANALYTICAL_PROMPT_REGEX.test(String(userMessage || ''));
  const effectiveTimeoutMs = isAnalytical ? Math.max(timeoutMs, 45_000) : timeoutMs;

  let interaction = null;
  let lastError = null;

  for (const model of candidateModels) {
    try {
      const params = buildRequestParams(model, systemInstruction, inputSteps, { isAnalytical });
      interaction = await createInteractionFast(client, params, effectiveTimeoutMs);
      modelCooldownUntil.delete(model);
      lastUsedModel = model;
      if (model !== primaryModel) {
        console.warn(
          `[Gemini] Modelo principal (${primaryModel}) no disponible; respuesta generada con ${model}.`
        );
      } else {
        console.log(`[Gemini] Respuesta generada con ${model}.`);
      }
      break;
    } catch (error) {
      lastError = error;
      markModelFailure(model, error);
      console.warn(`[Gemini] Falló modelo ${model}: ${error?.message || error}`);
    }
  }

  if (!interaction) {
    throw lastError || new Error('Ningún modelo de Gemini pudo responder.');
  }

  const replyText =
    interaction.output_text?.trim() ||
    'Epa, no pude armar una respuesta ahorita. Intenta de nuevo en un momento.';

  const modelStep = {
    type: 'model_output',
    content: [{ type: 'text', text: replyText }],
  };

  saveConversationHistory(chatId, trimHistory([...history, historyStep, modelStep]));

  return replyText;
}
