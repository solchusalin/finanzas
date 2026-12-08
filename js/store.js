// Capa de datos. Todo lo que lee o guarda datos pasa por acá.
//
// Cómo guarda:
// - Siempre hay una copia en el navegador (localStorage), así la app abre al
//   instante y funciona sin conexión.
// - Si config.js tiene los datos de Supabase, además sincroniza con la nube:
//   todo el estado se guarda como un único documento JSON por usuario.
//   Para el volumen de una persona alcanza y simplifica mucho el código.
// - Para no pisar cambios hechos desde otro dispositivo, cada guardado
//   verifica que la nube siga en la versión que conocemos (updated_at).

import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

// Con ?prueba en la URL la app usa un espacio de datos aparte y no toca la
// nube, así las pruebas nunca tocan tus datos reales.
export const TEST_MODE = new URLSearchParams(location.search).has('prueba');
export const CLOUD = !TEST_MODE && Boolean(SUPABASE_URL && SUPABASE_KEY);
const KEY = TEST_MODE ? 'finanzas-pareja-prueba' : 'finanzas-pareja-v1';
const SYNC_KEY = KEY + '-sync'; // { updatedAt, dirty }
const SUPABASE_LIB = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm';

export const DEFAULT_CATEGORIES = [
  'Supermercado', 'Verdulería y carnicería', 'Restaurantes y delivery',
  'Casa', 'Servicios', 'Transporte', 'Salud', 'Ropa',
  'Salidas', 'Mascotas', 'Regalos', 'Viajes', 'Ahorro', 'Otros',
];

const VERSION = 3;

function defaultState() {
  return {
    version: VERSION,
    settings: {
      me: 'Sol',
      partner: 'Seba',
      defaultSplitMe: 50,   // % que pone "me" en los gastos compartidos
      lastRate: null,       // última cotización usada, para precargarla
      categories: [...DEFAULT_CATEGORIES],
      // tarjeta: { id, name, owner: 'me'|'partner', closingDay, dueDay }
      cards: [],
    },
    // gasto: { id, date, description, amount, currency, rate, category,
    //          scope: 'shared'|'personal', paidBy: 'me'|'partner', splitMe,
    //          payment: 'debito'|'credito', installments, cardId }
    // amount es el total de la compra. Con crédito se paga en cuotas iguales
    // a partir del vencimiento del primer resumen de esa tarjeta.
    expenses: [],
    // pago entre la pareja: { id, date, amount, from: 'me'|'partner' }
    settlements: [],
    // ingreso personal: { id, date, description, amount, currency, rate }
    incomes: [],
  };
}

// ---------- Copia local ----------
export function loadLocal() {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? normalize(JSON.parse(raw)) : defaultState();
  } catch {
    return defaultState();
  }
}
function saveLocal(state) {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* sin storage */ }
}
function readSync() {
  try { return JSON.parse(localStorage.getItem(SYNC_KEY)) || {}; } catch { return {}; }
}
function writeSync(meta) {
  try { localStorage.setItem(SYNC_KEY, JSON.stringify(meta)); } catch { /* sin storage */ }
}

// ---------- Estado de sincronización (para mostrar en pantalla) ----------
let statusListener = () => {};
export function onSyncStatus(fn) { statusListener = fn; }
const setStatus = (s) => statusListener(s); // 'saving' | 'saved' | 'offline' | 'local'

// ---------- Nube (Supabase) ----------
let sbPromise = null;
function client() {
  if (!sbPromise) {
    sbPromise = import(SUPABASE_LIB).then(({ createClient }) => createClient(SUPABASE_URL, SUPABASE_KEY));
  }
  return sbPromise;
}

export async function getUser() {
  if (!CLOUD) return null;
  const sb = await client();
  const { data } = await sb.auth.getSession();
  return data.session?.user ?? null;
}

export async function signIn(email, password) {
  const sb = await client();
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw new Error(error.message === 'Invalid login credentials' ? 'Mail o contraseña incorrectos.' : error.message);
}

export async function signOut() {
  const sb = await client();
  await sb.auth.signOut();
  // Al salir, no dejamos los datos en este dispositivo.
  localStorage.removeItem(KEY);
  localStorage.removeItem(SYNC_KEY);
}

class ConflictError extends Error {}

// Sube el estado. Si otro dispositivo guardó en el medio, tira ConflictError.
async function push(state) {
  const sb = await client();
  const meta = readSync();
  const now = new Date().toISOString();
  if (!meta.updatedAt) {
    const { error } = await sb.from('app_state').insert({ data: state, updated_at: now });
    if (error) throw error.code === '23505' ? new ConflictError() : error; // ya existía una fila
  } else {
    const { data, error } = await sb.from('app_state')
      .update({ data: state, updated_at: now })
      .eq('updated_at', meta.updatedAt)
      .select('updated_at');
    if (error) throw error;
    if (!data.length) throw new ConflictError();
  }
  writeSync({ updatedAt: now, dirty: false });
}

async function fetchRemote() {
  const sb = await client();
  const { data, error } = await sb.from('app_state').select('data, updated_at').maybeSingle();
  if (error) throw error;
  return data; // null si todavía no hay nada guardado
}

// Trae el estado al abrir la app (o después del login).
export async function loadState() {
  const local = loadLocal();
  if (!CLOUD) { setStatus('local'); return local; }
  try {
    const remote = await fetchRemote();
    const meta = readSync();
    if (!remote) {
      // Primera vez: sube lo que haya en este navegador.
      writeSync({ dirty: true });
      await push(local);
      setStatus('saved');
      return local;
    }
    const remoteChanged = remote.updated_at && meta.updatedAt
      && new Date(remote.updated_at).getTime() !== new Date(meta.updatedAt).getTime();
    if (meta.dirty) {
      // Hay cambios de este dispositivo que no llegaron a subirse.
      const keepLocal = !remoteChanged || confirm(
        'Hay cambios en este dispositivo que no se subieron, y también cambios nuevos en la nube.\n\n' +
        'Aceptar: quedarte con los de este dispositivo.\nCancelar: quedarte con los de la nube.');
      if (keepLocal) {
        writeSync({ updatedAt: remote.updated_at, dirty: true });
        await push(local);
        setStatus('saved');
        return local;
      }
    }
    const state = normalize(remote.data);
    saveLocal(state);
    writeSync({ updatedAt: remote.updated_at, dirty: false });
    setStatus('saved');
    return state;
  } catch (e) {
    console.warn('No se pudo sincronizar', e);
    setStatus('offline');
    return local;
  }
}

// Guarda: al instante en el navegador y, un momento después, en la nube.
let timer = null;
let pending = null;
let onConflict = () => {};
export function onRemoteConflict(fn) { onConflict = fn; }

export function save(state) {
  saveLocal(state);
  if (!CLOUD) return;
  writeSync({ ...readSync(), dirty: true });
  pending = state;
  setStatus('saving');
  clearTimeout(timer);
  timer = setTimeout(flush, 800);
}

// Los guardados van en fila: nunca dos subidas a la vez (se pisarían).
let chain = Promise.resolve();
function flush() {
  clearTimeout(timer);
  chain = chain.then(doFlush);
  return chain;
}

export const hasPending = () => CLOUD && (Boolean(pending) || Boolean(readSync().dirty));

async function doFlush() {
  if (!pending) return;
  const state = pending;
  pending = null;
  try {
    await push(state);
    setStatus(pending ? 'saving' : 'saved');
  } catch (e) {
    if (e instanceof ConflictError) {
      // Otro dispositivo guardó antes: traemos lo último para no pisarlo.
      onConflict();
    } else {
      console.warn('No se pudo guardar en la nube', e);
      setStatus('offline'); // queda marcado como pendiente y se reintenta
    }
  }
}

// Reintenta subir cambios pendientes cuando vuelve la conexión o la app.
export function retryPending(getState) {
  if (!CLOUD || !readSync().dirty) return;
  pending = getState();
  flush();
}

// ---------- Utilidades ----------

// Completa campos faltantes (por ejemplo si importás un backup viejo).
function normalize(data) {
  const base = defaultState();
  const state = {
    ...base,
    ...data,
    settings: { ...base.settings, ...(data.settings || {}) },
    expenses: (Array.isArray(data.expenses) ? data.expenses : []).map((e) => ({
      payment: 'debito',
      installments: 1,
      cardId: null,
      ...e,
    })),
    settlements: Array.isArray(data.settlements) ? data.settlements : [],
    incomes: Array.isArray(data.incomes) ? data.incomes : [],
  };
  const cats = state.settings.categories;
  const version = data.version || 1;
  // v1 → v2: suma la categoría Ahorro a una lista ya guardada.
  if (version < 2 && !cats.includes('Ahorro')) {
    const otros = cats.indexOf('Otros');
    if (otros >= 0) cats.splice(otros, 0, 'Ahorro'); else cats.push('Ahorro');
  }
  // v2 → v3: "Tarjeta" pasa a ser medio de pago, no categoría.
  // Los gastos viejos con esa categoría la conservan.
  if (version < 3 && cats.includes('Tarjeta') && cats.length > 1) cats.splice(cats.indexOf('Tarjeta'), 1);
  state.version = VERSION;
  return state;
}

export function parseBackup(text) {
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.expenses)) throw new Error('El archivo no parece un backup de la app');
  return normalize(data);
}

export function uid() {
  return crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2);
}
