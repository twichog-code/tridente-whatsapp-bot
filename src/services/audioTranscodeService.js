import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';

const execFileAsync = promisify(execFile);
const FFMPEG_TIMEOUT_MS = 25_000;
const WAVEFORM_SAMPLES = 64;
const PCM_SAMPLE_RATE = 8000;

function getFfmpegBinary() {
  if (!ffmpegPath) {
    throw new Error('No se encontró el binario de ffmpeg-static.');
  }
  return ffmpegPath;
}

/**
 * Calcula duración exacta (segundos) y onda visual de 64 barras (0-100) de WhatsApp desde PCM 16-bit mono.
 * @param {string} inputFilePath
 * @returns {Promise<{ seconds: number, waveform: Uint8Array }>}
 */
async function computeDurationAndWaveform(inputFilePath) {
  const { stdout } = await execFileAsync(
    getFfmpegBinary(),
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      inputFilePath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      String(PCM_SAMPLE_RATE),
      '-f',
      's16le',
      'pipe:1',
    ],
    {
      encoding: 'buffer',
      maxBuffer: 16 * 1024 * 1024,
      timeout: FFMPEG_TIMEOUT_MS,
    }
  );

  const totalSamples = Math.floor(stdout.length / 2);
  const seconds = Math.max(1, Math.round(totalSamples / PCM_SAMPLE_RATE));

  const waveform = new Uint8Array(WAVEFORM_SAMPLES);
  if (totalSamples < WAVEFORM_SAMPLES) {
    waveform.fill(25);
    return { seconds, waveform };
  }

  const blockSize = Math.floor(totalSamples / WAVEFORM_SAMPLES);
  const averages = new Float64Array(WAVEFORM_SAMPLES);
  let maxAvg = 0;

  for (let i = 0; i < WAVEFORM_SAMPLES; i++) {
    const startSample = i * blockSize;
    let sum = 0;
    for (let j = 0; j < blockSize; j++) {
      const sample = stdout.readInt16LE((startSample + j) * 2);
      sum += Math.abs(sample);
    }
    const avg = sum / blockSize;
    averages[i] = avg;
    if (avg > maxAvg) maxAvg = avg;
  }

  if (maxAvg > 0) {
    for (let i = 0; i < WAVEFORM_SAMPLES; i++) {
      waveform[i] = Math.min(100, Math.max(4, Math.round((averages[i] / maxAvg) * 100)));
    }
  } else {
    waveform.fill(10);
  }

  return { seconds, waveform };
}

/**
 * Convierte cualquier audio (ej. MP3 de Gemini TTS) al formato nativo exacto de notas de voz de WhatsApp:
 * OGG/Opus mono 48 kHz + duración real + waveform de 64 barras.
 *
 * @param {Buffer} inputBuffer
 * @param {string} [inputExt='mp3']
 * @returns {Promise<{ buffer: Buffer, mimeType: string, seconds: number, waveform: Uint8Array }>}
 */
export async function transcodeToWhatsAppVoiceNote(inputBuffer, inputExt = 'mp3') {
  const id = crypto.randomUUID();
  const safeExt = String(inputExt || 'mp3').replace(/[^a-z0-9]/gi, '') || 'mp3';
  const inputPath = path.join(os.tmpdir(), `tridente-ptt-in-${id}.${safeExt}`);
  const outputPath = path.join(os.tmpdir(), `tridente-ptt-out-${id}.ogg`);

  try {
    await fs.writeFile(inputPath, inputBuffer);

    await execFileAsync(
      getFfmpegBinary(),
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        inputPath,
        '-vn',
        '-c:a',
        'libopus',
        '-b:a',
        '32k',
        '-vbr',
        'on',
        '-compression_level',
        '10',
        '-application',
        'voip',
        '-ar',
        '48000',
        '-ac',
        '1',
        '-f',
        'ogg',
        outputPath,
      ],
      { timeout: FFMPEG_TIMEOUT_MS }
    );

    const [oggBuffer, { seconds, waveform }] = await Promise.all([
      fs.readFile(outputPath),
      computeDurationAndWaveform(outputPath),
    ]);

    if (oggBuffer.length < 512) {
      throw new Error('El audio OGG/Opus resultante está vacío.');
    }

    return {
      buffer: oggBuffer,
      mimeType: 'audio/ogg; codecs=opus',
      seconds,
      waveform,
    };
  } finally {
    await Promise.all([
      fs.unlink(inputPath).catch(() => {}),
      fs.unlink(outputPath).catch(() => {}),
    ]);
  }
}

/**
 * Normaliza un preview musical (M4A de iTunes o MP3 de Deezer) a MP3 estándar 100% compatible con WhatsApp
 * (Android, iOS y Web) incluyendo su duración exacta en segundos.
 *
 * @param {Buffer} inputBuffer
 * @param {string} [inputExt='m4a']
 * @returns {Promise<{ buffer: Buffer, mimeType: string, seconds: number }>}
 */
export async function transcodeToWhatsAppMusicMp3(inputBuffer, inputExt = 'm4a') {
  const id = crypto.randomUUID();
  const safeExt = String(inputExt || 'm4a').replace(/[^a-z0-9]/gi, '') || 'm4a';
  const inputPath = path.join(os.tmpdir(), `tridente-music-in-${id}.${safeExt}`);
  const outputPath = path.join(os.tmpdir(), `tridente-music-out-${id}.mp3`);

  try {
    await fs.writeFile(inputPath, inputBuffer);

    await execFileAsync(
      getFfmpegBinary(),
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        inputPath,
        '-vn',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '128k',
        '-ar',
        '44100',
        '-ac',
        '2',
        '-f',
        'mp3',
        outputPath,
      ],
      { timeout: FFMPEG_TIMEOUT_MS }
    );

    const [mp3Buffer, { seconds }] = await Promise.all([
      fs.readFile(outputPath),
      computeDurationAndWaveform(outputPath),
    ]);

    if (mp3Buffer.length < 1024) {
      throw new Error('El audio MP3 resultante está vacío.');
    }

    return {
      buffer: mp3Buffer,
      mimeType: 'audio/mpeg',
      seconds,
    };
  } finally {
    await Promise.all([
      fs.unlink(inputPath).catch(() => {}),
      fs.unlink(outputPath).catch(() => {}),
    ]);
  }
}
