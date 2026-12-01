import { createClient } from '@supabase/supabase-js';
import {
  BufferJSON,
  initAuthCreds,
  proto,
} from '@whiskeysockets/baileys';

const DEFAULT_TABLE = 'whatsapp_auth';
const CREDS_KEY = 'creds';

/**
 * Serializa datos de Baileys (incluyendo Buffers / Uint8Arrays) a un objeto JSON plano
 * compatible con columnas JSONB de PostgreSQL / Supabase.
 * @param {unknown} data
 * @returns {unknown}
 */
function serializeForJsonb(data) {
  return JSON.parse(JSON.stringify(data, BufferJSON.replacer));
}

/**
 * Deserializa un valor leído desde una columna JSONB de Supabase restaurando los Buffers
 * originales mediante BufferJSON.reviver.
 * @param {unknown} raw
 * @returns {any}
 */
function deserializeFromJsonb(raw) {
  if (raw === null || raw === undefined) return null;
  const jsonString = typeof raw === 'string' ? raw : JSON.stringify(raw);
  return JSON.parse(jsonString, BufferJSON.reviver);
}

/**
 * Parche de compatibilidad para Baileys v7 (`libsignal.js:418`):
 * `storeSenderKey` guarda el `SenderKeyRecord` usando `JSON.stringify(key.serialize())` sin `BufferJSON.replacer`,
 * lo que convierte Buffers internos (`seed`, `public`, `private`) en `{ type: 'Buffer', data: [num, ...] }`.
 * Al leerlo luego, `BufferJSON.reviver` solo revive `data` si es string base64, provocando:
 * `TypeError: Expected Buffer instead of: Object` en `SenderMessageKey` / `GroupCipher.decrypt`.
 * Esta función normaliza recursivamente cualquier `{ type: 'Buffer', data: number[] }` a base64
 * tanto al leer filas viejas de Supabase como al guardar nuevas.
 * @param {Buffer} buf
 * @returns {Buffer}
 */
export function normalizeSenderKeyBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return buf;
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    const fixedJson = JSON.stringify(parsed, (_key, val) => {
      if (
        val &&
        typeof val === 'object' &&
        val.type === 'Buffer' &&
        Array.isArray(val.data) &&
        val.data.every((n) => typeof n === 'number')
      ) {
        return { type: 'Buffer', data: Buffer.from(val.data).toString('base64') };
      }
      return val;
    });
    return Buffer.from(fixedJson, 'utf8');
  } catch {
    return buf;
  }
}

/**
 * Adaptador de estado de autenticación de Baileys respaldado por Supabase.
 *
 * SQL requerido en Supabase:
 * ```sql
 * CREATE TABLE IF NOT EXISTS whatsapp_auth (
 *   id TEXT PRIMARY KEY,
 *   data JSONB NOT NULL
 * );
 * ```
 *
 * @param {string} supabaseUrl - URL del proyecto de Supabase (`SUPABASE_URL`).
 * @param {string} supabaseKey - Clave de API de Supabase (`SUPABASE_KEY`, preferiblemente `service_role` en backend).
 * @param {object} [options]
 * @param {string} [options.tableName='whatsapp_auth'] - Nombre de la tabla.
 * @param {string} [options.sessionPrefix=''] - Prefijo opcional para soportar múltiples sesiones en la misma tabla.
 * @returns {Promise<{ state: { creds: any, keys: { get: Function, set: Function } }, saveCreds: Function }>}
 */
const BATCH_SIZE = 100;
const SUPABASE_FETCH_TIMEOUT_MS = 12_000;

/**
 * Envuelve `fetch` con timeout duro para que una conexión TCP colgada contra Supabase
 * jamás bloquee indefinidamente el `messageMutex` global de Baileys.
 */
function fetchWithTimeout(input, init = {}) {
  const timeoutSignal = AbortSignal.timeout(SUPABASE_FETCH_TIMEOUT_MS);
  const signal = init.signal
    ? AbortSignal.any([init.signal, timeoutSignal])
    : timeoutSignal;
  return fetch(input, { ...init, signal });
}

function chunkArray(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export async function useSupabaseAuthState(supabaseUrl, supabaseKey, options = {}) {
  if (!supabaseUrl || !supabaseKey) {
    throw new Error('SUPABASE_URL y SUPABASE_KEY son obligatorias para usar useSupabaseAuthState.');
  }

  const tableName = options.tableName || DEFAULT_TABLE;
  const prefix = options.sessionPrefix ? `${options.sessionPrefix}:` : '';
  const buildId = (key) => `${prefix}${key}`;

  const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    global: {
      fetch: fetchWithTimeout,
    },
  });

  const writeRow = async (key, value) => {
    const id = buildId(key);
    const payload = { id, data: serializeForJsonb(value) };

    for (let attempt = 1; attempt <= 2; attempt++) {
      const { error } = await supabase
        .from(tableName)
        .upsert(payload, { onConflict: 'id' });

      if (!error) return;
      if (attempt === 2) {
        throw new Error(`Error guardando "${id}" en Supabase (${tableName}): ${error.message}`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  };

  const readRow = async (key) => {
    const id = buildId(key);
    const { data, error } = await supabase
      .from(tableName)
      .select('data')
      .eq('id', id)
      .maybeSingle();

    if (error) {
      throw new Error(`Error leyendo "${id}" desde Supabase (${tableName}): ${error.message}`);
    }

    return data ? deserializeFromJsonb(data.data) : null;
  };

  const creds = (await readRow(CREDS_KEY)) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const result = {};
          if (!Array.isArray(ids) || ids.length === 0) {
            return result;
          }

          const dbIdToKeyId = new Map();
          const dbIds = ids.map((id) => {
            const dbId = buildId(`${type}-${id}`);
            dbIdToKeyId.set(dbId, id);
            return dbId;
          });

          for (const batch of chunkArray(dbIds, BATCH_SIZE)) {
            const { data: rows, error } = await supabase
              .from(tableName)
              .select('id, data')
              .in('id', batch);

            if (error) {
              throw new Error(`Error consultando llaves "${type}" en Supabase: ${error.message}`);
            }

            for (const row of rows || []) {
              const originalId = dbIdToKeyId.get(row.id);
              if (!originalId) continue;

              let value = deserializeFromJsonb(row.data);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              } else if (type === 'sender-key' && Buffer.isBuffer(value)) {
                value = normalizeSenderKeyBuffer(value);
              }
              result[originalId] = value;
            }
          }

          return result;
        },

        set: async (data) => {
          const rowsToUpsert = [];
          const idsToDelete = [];

          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const dbId = buildId(`${category}-${id}`);

              if (value !== null && value !== undefined) {
                const safeValue =
                  category === 'sender-key' && Buffer.isBuffer(value)
                    ? normalizeSenderKeyBuffer(value)
                    : value;
                rowsToUpsert.push({
                  id: dbId,
                  data: serializeForJsonb(safeValue),
                });
              } else {
                idsToDelete.push(dbId);
              }
            }
          }

          const tasks = [];

          for (const batch of chunkArray(rowsToUpsert, BATCH_SIZE)) {
            tasks.push(
              supabase
                .from(tableName)
                .upsert(batch, { onConflict: 'id' })
                .then(({ error }) => {
                  if (error) {
                    throw new Error(`Error guardando llaves en Supabase: ${error.message}`);
                  }
                })
            );
          }

          for (const batch of chunkArray(idsToDelete, BATCH_SIZE)) {
            tasks.push(
              supabase
                .from(tableName)
                .delete()
                .in('id', batch)
                .then(({ error }) => {
                  if (error) {
                    throw new Error(`Error eliminando llaves en Supabase: ${error.message}`);
                  }
                })
            );
          }

          await Promise.all(tasks);
        },
      },
    },

    saveCreds: async () => {
      await writeRow(CREDS_KEY, creds);
    },
  };
}
