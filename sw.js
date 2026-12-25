/* sw.js: shared data layer + service worker.
   index.html loads this with <script> and also registers it as the service worker,
   so the app and the lock screen buttons run exactly the same workout logic. */
'use strict';
const CACHE = 'lift-log-v1';            // bump this whenever you change any file
const ASSETS = ['./', './index.html', './sw.js', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
const LB = 2.2046226218;

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/* ---------- starter content ---------- */
function seed() {
  const ex = (id, name, type, sets, reps, lb, secs, rest) =>
    ({ id, name, type, sets, reps, kg: lb / LB, secs, rest });
  const exercises = [
    ex('squat', 'Back Squat', 'reps', 3, 8, 95, 0, 120),
    ex('bench', 'Bench Press', 'reps', 3, 8, 95, 0, 120),
    ex('dead', 'Deadlift', 'reps', 3, 5, 135, 0, 150),
    ex('ohp', 'Overhead Press', 'reps', 3, 8, 65, 0, 90),
    ex('row', 'Barbell Row', 'reps', 3, 10, 75, 0, 90),
    ex('pull', 'Pull-up', 'reps', 3, 6, 0, 0, 90),
    ex('push', 'Push-up', 'reps', 3, 12, 0, 0, 60),
    ex('lunge', 'Dumbbell Lunge', 'reps', 3, 10, 25, 0, 60),
    ex('curl', 'Dumbbell Curl', 'reps', 3, 12, 20, 0, 60),
    ex('tri', 'Triceps Pushdown', 'reps', 3, 12, 40, 0, 60),
    ex('plank', 'Plank', 'time', 3, 0, 0, 45, 45),
    ex('run', 'Treadmill Run', 'time', 1, 0, 0, 600, 0)
  ];
  const by = Object.fromEntries(exercises.map(e => [e.id, e]));
  const wo = (name, ids) => ({ id: uid(), name, items: ids.map(i => {
    const e = by[i];
    return { exId: i, sets: e.sets, reps: e.reps, kg: e.kg, secs: e.secs, rest: e.rest };
  }) });
  return {
    exercises,
    workouts: [
      wo('Full Body', ['squat', 'bench', 'row', 'plank']),
      wo('Push Day', ['bench', 'ohp', 'push', 'tri']),
      wo('Pull Day', ['dead', 'pull', 'row', 'curl'])
    ],
    history: [], bodyweight: [], active: null,
    settings: { unit: 'lb', autoLog: true, media: false }
  };
}

/* ---------- storage: one document in IndexedDB (works in page AND worker) ---------- */
let dbPromise;
function openDB() {
  return dbPromise || (dbPromise = new Promise((res, rej) => {
    const r = indexedDB.open('lift-log', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => { dbPromise = null; rej(r.error); };
  }));
}

/* Atomic read-modify-write, so the app and a lock screen tap can't overwrite each other. */
async function mutate(fn) {
  const db = await openDB();
  return new Promise((res, rej) => {
    const tx = db.transaction('kv', 'readwrite');
    const store = tx.objectStore('kv');
    const get = store.get('state');
    let state;
    get.onsuccess = () => {
      state = get.result || seed();
      try { if (fn) fn(state); store.put(state, 'state'); }
      catch (e) { tx.abort(); rej(e); }
    };
    tx.oncomplete = () => res(state);
    tx.onerror = tx.onabort = () => rej(tx.error);
  });
}

/* ---------- workout operations ---------- */
function makeItem(s, plan) {
  const e = s.exercises.find(x => x.id === plan.exId);
  if (!e) return null;
  return {
    exId: e.id, name: e.name, type: e.type, rest: +plan.rest || 0,
    sets: Array.from({ length: Math.max(1, +plan.sets || 1) },
      () => ({ reps: +plan.reps || 0, kg: +plan.kg || 0, secs: +plan.secs || 0, done: false }))
  };
}
function logRemaining(item) { item.sets.forEach(x => { x.done = true; }); }

function nextExercise(s, fromLockScreen) {
  const a = s.active;
  if (!a || a.idx >= a.items.length - 1) return;
  if (fromLockScreen && s.settings.autoLog) logRemaining(a.items[a.idx]);
  a.idx++;
  a.restUntil = 0;
}
function finishWorkout(s, fromLockScreen) {
  const a = s.active;
  if (!a) return;
  // Only auto-log on the last exercise: finishing early must not invent sets.
  if (fromLockScreen && s.settings.autoLog && a.idx === a.items.length - 1) logRemaining(a.items[a.idx]);
  s.history.unshift({
    id: a.id, name: a.name, startedAt: a.startedAt, endedAt: Date.now(),
    items: a.items.map(i => ({ name: i.name, type: i.type, sets: i.sets.filter(x => x.done) }))
      .filter(i => i.sets.length)
  });
  s.active = null;
}

/* ---------- the lock screen notification ---------- */
const weightText = (kg, unit) => (Math.round((unit === 'lb' ? kg * LB : kg) * 10) / 10) + ' ' + unit;
const clock = sec => Math.floor(sec / 60) + ':' + String(Math.floor(sec % 60)).padStart(2, '0');

function describeSet(item, set, unit) {
  if (item.type === 'time') return clock(set.secs);
  return set.reps + ' reps' + (set.kg ? ' @ ' + weightText(set.kg, unit) : '');
}

async function showWorkoutNotification(reg, s) {
  if (!reg || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const a = s.active;
  if (!a) {
    (await reg.getNotifications({ tag: 'workout' })).forEach(n => n.close());
    return;
  }
  const item = a.items[a.idx];
  const done = item.sets.filter(x => x.done).length;
  const next = a.items[a.idx + 1];
  const set = item.sets[Math.min(done, item.sets.length - 1)];
  const actions = [];
  if (next) actions.push({ action: 'next', title: 'Next exercise' });
  actions.push({ action: 'finish', title: 'Finish workout' });
  // Without button support (e.g. iPhone), clear the old one first so they don't pile up.
  if (!Notification.maxActions) (await reg.getNotifications({ tag: 'workout' })).forEach(n => n.close());
  await reg.showNotification(`${item.name} (${a.idx + 1}/${a.items.length})`, {
    body: `${done}/${item.sets.length} sets · ${describeSet(item, set, s.settings.unit)}\n` +
          (next ? 'Up next: ' + next.name : 'Last exercise'),
    tag: 'workout', silent: true, requireInteraction: true, renotify: false,
    timestamp: a.startedAt, icon: './icon-192.png',
    data: { sid: a.id, idx: a.idx },
    actions
  });
}

async function handleAction(reg, action, data) {
  let applied = false, finished = null;
  const s = await mutate(st => {
    const a = st.active;
    if (!a || !data || a.id !== data.sid) return;          // stale notification
    if (action === 'next' && a.idx === data.idx) { nextExercise(st, true); applied = true; } // ignores double taps
    if (action === 'finish' && a.idx === data.idx) { finishWorkout(st, true); finished = st.history[0]; applied = true; }
  });
  await showWorkoutNotification(reg, s);
  if (finished) {
    const sets = finished.items.reduce((n, i) => n + i.sets.length, 0);
    await reg.showNotification('Workout saved', {
      body: `${finished.name}: ${sets} sets in ${clock((finished.endedAt - finished.startedAt) / 1000)}`,
      tag: 'workout-done', icon: './icon-192.png', silent: true
    });
  }
  return applied;
}

/* ---------- service worker only ---------- */
if (typeof ServiceWorkerGlobalScope !== 'undefined' && self instanceof ServiceWorkerGlobalScope) {
  self.addEventListener('install', e => {
    e.waitUntil(caches.open(CACHE)
      .then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting()));
  });
  self.addEventListener('activate', e => {
    e.waitUntil(caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('lift-log-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()));
  });
  self.addEventListener('fetch', e => {
    if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
    e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(hit =>
      hit || fetch(e.request).catch(err => {
        if (e.request.mode === 'navigate') return caches.match('./index.html');
        throw err;
      })));
  });
  self.addEventListener('notificationclick', e => {
    const action = e.action, data = e.notification.data;
    e.waitUntil((async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (action === 'next' || action === 'finish') {
        await handleAction(self.registration, action, data);
        windows.forEach(w => w.postMessage('changed'));
      } else {
        e.notification.close();
        const open = windows.find(w => w.url.startsWith(self.registration.scope));
        if (open) await open.focus(); else await self.clients.openWindow('./');
      }
    })());
  });
}
