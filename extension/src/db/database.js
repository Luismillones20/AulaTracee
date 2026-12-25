import { MIGRATIONS } from './migrations.js';

export const STORES = ['sources', 'annotations', 'versions', 'relations'];

const done = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

let opened = null;
export function open() {
  opened ||= new Promise((resolve, reject) => {
    const request = indexedDB.open('connected-reading', MIGRATIONS.length);
    request.onupgradeneeded = (event) => {
      for (let v = event.oldVersion; v < MIGRATIONS.length; v++) MIGRATIONS[v](request.result, request.transaction);
    };
    request.onsuccess = () => {
      // Una vista con una versión más nueva necesita que esta suelte la base.
      request.result.onversionchange = () => { request.result.close(); opened = null; };
      resolve(request.result);
    };
    request.onerror = () => { opened = null; reject(request.error); };
  });
  return opened;
}

// Todo lo que haga `fn` se guarda junto o no se guarda. Dentro no se puede esperar nada que no sea la base.
export async function transaction(mode, fn) {
  const tx = (await open()).transaction(STORES, mode);
  const finished = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('No se pudo guardar'));
  });
  finished.catch(() => {});
  const store = (name) => tx.objectStore(name);
  const t = {
    all: (name) => done(store(name).getAll()),
    get: (name, key) => done(store(name).get(key)),
    by: (name, index, value) => done(store(name).index(index).getAll(value)),
    add: (name, value) => done(store(name).add(value)),
    put: (name, value) => done(store(name).put(value)),
  };
  try {
    const result = await fn(t);
    await finished;
    return result;
  } catch (e) {
    try { tx.abort(); } catch (_) { /* ya estaba cerrada */ }
    throw e;
  }
}
