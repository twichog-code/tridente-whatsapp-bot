# Chatbot de IA para WhatsApp 

Bot modular en **Node.js + Express** que conecta WhatsApp mediante **`@whiskeysockets/baileys`**, persiste la sesión en **Supabase** (con respaldo automático local en `auth_info/` si no se configura Supabase) y genera respuestas inteligentes con **Google Gemini** (`@google/genai`), con respaldo automático entre modelos y memoria de los últimos 10 mensajes por chat.

---

## Estructura del proyecto

```text
whatsapp-gemini-chatbot/
├── src/
│   ├── index.js                      # Servidor Express (process.env.PORT || 3000) con GET /health
│   └── services/
│       ├── baileysService.js         # Conexión WhatsApp (! estricto, grupos multi-persona, fotos/videos/docs, stickers)
│       ├── documentService.js        # Visión de fotos/videos y lectura de PDF, Word (.docx), PowerPoint (.pptx) y texto
│       ├── stickerService.js         # Generador de stickers WebP 512x512 desde fotos o texto (sharp)
│       ├── webSearchService.js       # Búsqueda web en vivo (Tavily global + DolarAPI BCV + respaldo Google News/Wikipedia)
│       ├── supabaseAuthState.js      # Adaptador de sesión de Baileys sobre Supabase (tabla whatsapp_auth)
│       └── geminiService.js          # Integración @google/genai + razonamiento fuerte + respaldo multi-modelo
├── .env.example                      # Plantilla de variables de entorno
├── .gitignore
├── package.json
└── README.md
```

---

## 1. Crear la tabla en Supabase (para Render / producción)

En tu proyecto de **Supabase → SQL Editor**, ejecuta:

```sql
CREATE TABLE IF NOT EXISTS whatsapp_auth (
  id TEXT PRIMARY KEY,
  data JSONB NOT NULL
);

ALTER TABLE whatsapp_auth ENABLE ROW LEVEL SECURITY;
```

> **Recomendación de seguridad:** en backend/Render utiliza la **`service_role` key** (con RLS activado, solo tu backend tiene acceso y se bloquea cualquier acceso público con `anon` key). Nunca expongas tu `SUPABASE_KEY` en código frontend ni la subas a Git.

---

## 2. Instalación y configuración local

1. Instala las dependencias:
   ```bash
   npm install
   ```
2. Crea `.env` a partir de `.env.example`:
   ```bash
   Copy-Item .env.example .env   # PowerShell
   # cp .env.example .env        # Linux / macOS
   ```
3. Configura las variables:
   - `PORT`: puerto del servidor Express (por defecto `3000`).
   - `GEMINI_API_KEY`: clave de Google AI Studio.
   - `SUPABASE_URL` y `SUPABASE_KEY` *(opcionales en local)*: si se definen, la sesión se guarda en la tabla `whatsapp_auth` de Supabase; si se omiten, se guarda localmente en `auth_info/`.
   - `TAVILY_API_KEY` *(opcional)*: clave gratuita de [Tavily](https://app.tavily.com) (1.000 búsquedas/mes gratis) para búsqueda web completa global; si se omite, usa Google News RSS + Wikipedia ES automáticamente.
   - `WHATSAPP_PAIRING_NUMBER` *(opcional)*: tu número con código de país sin `+` ni espacios para vincular por código de 8 dígitos en vez de QR.
4. Inicia el bot:
   ```bash
   npm start
   ```

---

## 3. Uso del chatbot

- **Activación estricta únicamente con `!`**: el bot responde solo cuando el mensaje (o el texto adjunto a una foto, video o documento) comienza con **`!`** (ejemplo: `!hola`, `!explica este problema paso a paso`). Mencionar `"tridente"` sin `!` al inicio se ignora.
- **Menú rápido (`!ayuda` o `!menu`)**: muestra todos los comandos al instante sin consumir cuota de Gemini.
- **Grupos con múltiples personas y contexto reciente**: reconoce a cada participante por su nombre, serializa mensajes simultáneos sin perder memoria, guarda en RAM los últimos 8 mensajes normales recientes (expiran en 15 min) como referencia opcional y mantiene citas entre usuarios.
- **Stickers (`!sticker` o `!s`) y sticker a foto (`!foto` / `!img`)**:
  - Envía o cita una **foto** con `!sticker` (o `!s`) para convertirla en sticker WebP 512×512.
  - Sobre una **foto**, escribe `!sticker texto` o `!sticker arriba | abajo` para generar un **sticker meme**.
  - Escribe `!sticker tu frase 😂` o solo emojis (`!sticker 🔥🇻🇪`) para crear stickers con emojis a color HD (Twemoji).
  - Cita cualquier **sticker** y escribe `!foto` (o `!img`) para convertirlo a imagen PNG.
- **Visión en alta resolución de fotos, stickers, videos, notas de video, audios/notas de voz y archivos (PDF, Word `.docx`, Excel `.xlsx`, PowerPoint `.pptx` y texto)**:
  - Envía la foto, video (hasta 18 MB) o archivo directamente con un comentario que empiece con `!`, **o**
  - Responde (citando) a una foto, sticker, video, nota de video circular, nota de voz/audio o archivo ya enviado en el chat escribiendo `!transcribe este audio` / `!analiza esto`.
- **Notas de voz habladas (`!voz` / `!lee`)**:
  - `!voz <pregunta o tema>`: Tridente responde directamente con una **nota de voz hablada** (`ptt: true`) usando Gemini 3.8 TTS.
  - `!lee <texto>` (o `!voz lee: <texto>`): lee literalmente tu texto en una nota de voz.
- **Imágenes con IA y fotos reales de internet (`!imagina` / `!foto de ...`)**:
  - `!imagina <descripción>` (o `!dibuja ...`, `!créame una imagen de ...`): genera una imagen con IA y la envía como foto.
  - `!imagina sticker <descripción>`: genera la imagen y la manda directamente como **sticker 512×512**.
  - `!foto de <algo>` (o `!mándame una imagen de <algo>`, `!busca una foto de <algo>`): busca y envía una **foto real** de internet (Tavily / Wikimedia Commons, con respaldo automático a IA).
- **Códigos QR instantáneos (`!qr`)**:
  - `!qr <enlace o texto>`: crea un QR limpio en PNG (links, Pago Móvil, Instagram, etc.).
  - `!qr wifi NombreRed | Clave`: genera un QR estándar de Wi-Fi para conectarse escaneando.
- **Canciones con letras reales (`!canta <canción>`) y audio oficial (`!musica <canción>`):**
  - `!canta <canción>` busca la letra real verificada en internet (LRCLIB + Tavily) en lugar de inventar versos.
  - `!musica <canción>` (o `!mp3 <canción>`) envía al chat el preview oficial de 30 segundos (priorizando el coro vía iTunes/Apple Music con respaldo en Deezer MP3) más el enlace oficial.
- **Información actual en tiempo real (internet en vivo)**:
  - **Divisas en Venezuela**: tasas exactas de Dólar/Euro BCV y Paralelo directo vía DolarAPI.
  - **Cualquier tema del mundo**: si agregas `TAVILY_API_KEY` lee páginas web completas de todo el mundo; si no, usa Google News RSS + Wikipedia ES automáticamente (también puedes forzar búsqueda con `!busca ...`).
- **Reiniciar memoria**: envía **`!reset`** para limpiar la memoria y el contexto reciente del chat.

---

## 4. Despliegue en Render

1. Sube el repositorio a GitHub (sin `.env` ni `auth_info/`).
2. En [Render](https://render.com) crea un **Web Service**:
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Health Check Path**: `/health`
3. Agrega en **Environment Variables**:
   - `GEMINI_API_KEY`
   - `SUPABASE_URL`
   - `SUPABASE_KEY`
   - *(Opcional recomendado)* `TAVILY_API_KEY`
   - *(Opcional)* `WHATSAPP_PAIRING_NUMBER` (puedes quitarla tras vincular)
4. Render asigna `PORT` automáticamente y verifica `GET /health` (`200 OK` con estado de WhatsApp, `authStorage` y `webSearch`).
5. En el primer arranque, revisa los logs de Render para obtener el código de 8 dígitos (si pusiste `WHATSAPP_PAIRING_NUMBER`) o el QR; la sesión quedará guardada en Supabase y sobrevivirá reinicios y nuevos despliegues.
