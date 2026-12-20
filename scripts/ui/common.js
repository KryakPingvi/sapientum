export const accounts = ['organizer', 'leader', 'jury', 'author', 'rep'];
export const roleNames = {
  administrator: 'Администратор',
  organizer: 'Организатор',
  author: 'Составитель',
  representative: 'Представитель',
  jury: 'Жюри',
};
export const tournamentStatuses = {
  draft: 'Черновик',
  'registration-opened': 'Регистрация открыта',
  'registration-closed': 'Регистрация закрыта',
  started: 'Турнир идёт',
  finished: 'Турнир завершён',
};
export const gameNames = { bonuses: 'Бонусы', domino: 'Домино', crosses: 'Крестики-нолики', labyrinth: 'Лабиринт' };
export const gameStatuses = { draft: 'Черновик', planned: 'Запланирована', running: 'Идёт', finished: 'Завершена' };

let context;
let grant = null;
let refreshing;
const channel = new BroadcastChannel('sapientum-auth');
channel.onmessage = () => {
  grant = null;
  location.reload();
};
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});

export const sessionId = () => grant?.sessionId ?? null;

const errors = {
  NETWORK_ERROR: 'Нет ответа от сервера. Проверьте соединение и повторите попытку.',
  CSRF_REJECTED: 'Страница устарела. Обновите её и попробуйте ещё раз.',
  UNAUTHENTICATED: 'Сеанс завершён. Войдите снова.',
  FORBIDDEN: 'Недостаточно прав для этого действия.',
  NOT_FOUND: 'Данные недоступны. Обновите страницу.',
  SERVICE_UNAVAILABLE: 'Сервис временно недоступен. Повторите попытку позже.',
};

function failure(status, code) {
  return Object.assign(new Error(errors[code] || 'Не удалось выполнить запрос. Повторите попытку.'), { status, code });
}

async function request(path, method = 'GET', body, token) {
  const headers = { Accept: 'application/json' };
  if (method !== 'GET') headers['X-CSRF-Token'] = (await getContext()).csrf;
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response, data;
  try {
    response = await fetch(path, {
      method,
      headers,
      mode: 'same-origin',
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify(body),
    });
    data = response.status === 204 ? null : await response.json();
  } catch {
    throw failure(0, 'NETWORK_ERROR');
  }
  if (!response.ok)
    throw Object.assign(failure(response.status, data?.code ?? 'REQUEST_FAILED'), { reason: data?.message });
  return data;
}

export function getContext() {
  context ??= request('/dev/context').catch((error) => {
    context = null;
    throw error;
  });
  return context;
}

function exclusive(action) {
  return navigator.locks ? navigator.locks.request('sapientum-auth', action) : action();
}

async function renew() {
  const previous = sessionId();
  try {
    grant = await request('/auth/refresh', 'POST');
  } catch (error) {
    if (error.status !== 401) throw error;
    grant = null;
  }
  if (previous && sessionId() !== previous) {
    grant = null;
    location.reload();
    throw failure(401, 'UNAUTHENTICATED');
  }
  return sessionId();
}

export function restoreSession() {
  refreshing ??= exclusive(renew).finally(() => {
    refreshing = null;
  });
  return refreshing;
}

export async function login(body) {
  await exclusive(async () => {
    grant = await request('/auth/login', 'POST', body);
    channel.postMessage('changed');
  });
}

export async function api(path, method = 'GET', body) {
  const original = grant;
  const send = () => request(path, method, body, grant?.accessToken);
  try {
    return await send();
  } catch (error) {
    if (error.status !== 401 || !original) throw error;
    if (grant === original) await restoreSession();
    if (sessionId() !== original.sessionId) throw failure(401, 'UNAUTHENTICATED');
    return send();
  }
}

export async function logout(id = sessionId()) {
  const previous = sessionId();
  if (!previous) throw failure(401, 'UNAUTHENTICATED');
  const path = '/auth/sessions' + (id ? '/' + encodeURIComponent(id) : '');
  await exclusive(async () => {
    if (previous !== sessionId()) throw failure(401, 'UNAUTHENTICATED');
    const close = () => request(path, 'DELETE', undefined, grant.accessToken);
    try {
      await close();
    } catch (error) {
      if (error.status !== 401) throw error;
      await renew();
      await close();
    }
    if (!id || id === previous) {
      grant = null;
      channel.postMessage('changed');
    }
  });
}

export async function allPages(path) {
  const items = [];
  const base = path + (path.includes('?') ? '&' : '?') + 'limit=100';
  let after;
  do {
    const page = await api(base + (after ? '&after=' + encodeURIComponent(after) : ''));
    items.push(...page.items);
    after = page.nextCursor;
  } while (after);
  return items;
}

export function escape(value) {
  return String(value).replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
}

const gameIcons = [
  '<path d="M11 4v14M4 11h14m-1 6 11 11m0-11L17 28"/>',
  '<g transform="rotate(32 16 16)"><rect x="9" y="3" width="14" height="26" rx="3"/><path d="M9 16h14"/><g stroke="none" fill="currentColor"><circle cx="13.5" cy="7" r="1.5"/><circle cx="18.5" cy="12" r="1.5"/><circle cx="16" cy="22.5" r="1.7"/></g></g>',
  '<path d="m3 4 10 10M13 4 3 14m16 6 9 9m0-9-9 9"/><circle cx="23.5" cy="9" r="5.5"/><circle cx="8.5" cy="24" r="5.5"/>',
  '<path d="M10 28H4V4h16m7 0v17H16V11H10v10M27 28H16m5-18v5"/>',
];
const gameIcon = (i) =>
  `<svg aria-hidden="true" class="game-symbol" viewBox="0 0 32 32" width="32" height="32" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round">${gameIcons[i]}</svg>`;
export function gameMark(type) {
  const index = Object.keys(gameNames).indexOf(type);
  return `<span class="game-mark m${index}">${gameIcon(index)}</span>`;
}

export function teamMark(id) {
  let index = 0;
  for (const char of id) index = (index * 31 + char.codePointAt(0)) % teamSymbols.length;
  return `<span class="emblem e${index}"><svg width="20" height="20" aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">${teamSymbols[index]}</svg></span>`;
}

const teamSymbols = [
  '<path d="M3 21 12 3l9 18H3Zm5-3h8l-4-8Z" fill-rule="evenodd"/>',
  '<path d="M1 12 8 5l7 7-7 7Zm10-6 3-3 9 9-9 9-3-3 6-6z"/>',
  '<path d="M3 20 9 4h4L7 20Zm7 0 6-16h4l-6 16Zm7 0 3-8 3 8Z"/>',
  '<path d="M2 3h9v9H2zm11 0h9v9h-9zm0 11h9v8h-9z"/>',
  '<path d="M2 19V5h6v14zm8 0V5h4v14zm6 0V5h6v14z"/>',
  '<path d="M2 2h20v20H2Zm5 5v10h10V7Z" fill-rule="evenodd"/>',
  '<path d="m1 4 6 1 5 9 5-9 6-1-11 18z"/>',
  '<circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="5"/><path d="M10 9h4v6h-4z"/>',
];

export function tournamentUrl(id, view, extra = {}) {
  const query = new URLSearchParams();
  if (id) query.set('tournament', id);
  if (view && view !== 'home') query.set('view', view);
  for (const [key, value] of Object.entries(extra)) if (value) query.set(key, value);
  return query.size ? '/?' + query : '/';
}

export function topbar(id, userId, view = 'work') {
  const work = view === 'work';
  const account = userId ? 'devices' : 'login';
  const destination = work ? location.pathname.slice(1) : null;
  const link = work
    ? `<a class="all" href="${tournamentUrl(id)}">${icon('back', 16)}К турниру</a>`
    : id
      ? `<a class="all" href="/">Турниры${icon('down', 16)}</a>`
      : '';
  return `<div class="head"><div class="wrap top">
    <a class="brand" href="/">${logo}</a>${link ? '<span class="stem"></span>' + link : ''}
    <a href="${tournamentUrl(id, 'rules')}" class="rules" aria-label="Правила игр" ${view === 'rules' ? 'aria-current="page"' : ''}>${icon('book', 19)}<span>Правила игр</span></a>
    <a class="all account" href="${tournamentUrl(id, account, { returnTo: destination })}" ${userId ? `aria-label="${escape(userId)}, устройства и выход"` : ''} ${view === account ? 'aria-current="page"' : ''}>
      ${icon('user', 19)}${userId ? `<span>${escape(userId)}</span><span class="account-name">Устройства</span>` : 'Войти'}
    </a>
  </div></div>`;
}

const glyphs = {
  cup: 'M7 3h10v6a5 5 0 0 1-10 0ZM7 5H3v2c0 3 2 5 5 5m9-7h4v2c0 3-2 5-5 5m-4 2v4m-4 3h8m-7-1 3-2 3 2',
  user: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21v-1q0-5 8-5t8 5v1',
  down: 'M6 9l6 6 6-6',
  right: 'M9 6l6 6-6 6',
  back: 'M19 12H5m6-6-6 6 6 6',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  book: 'M12 6C9 4 5 4 2 5v14c3-1 7-1 10 1 3-2 7-2 10-1V5c-3-1-7-1-10 1Zm0 0v14',
  done: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Zm-13 0 2.7 2.7 5.3-5.4',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Zm-9-5v5l3 2',
  search: 'M18 10.5A7.5 7.5 0 1 1 3 10.5a7.5 7.5 0 1 1 15 0ZM16 16l5 5',
  group: 'M14 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM2 20v-1q0-5 8-5t8 5v1m-1-16a4 4 0 0 1 0 8m2 3q3 1 3 5',
  flag: 'M5 22V4q4-3 9-1 3 1 6 0v11q-3 1-6 0-5-2-9 1',
};
export const icon = (k, size = 18) =>
  `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${glyphs[k]}"/></svg>`;
const logo = `<span class="brand"><svg aria-hidden="true" viewBox="0 0 36 36" width="32" height="32"><path fill="currentColor" d="M12 2h21l-6.1 8H12l-3 4H2zm-3 24h15l3-4h7L24 34H3zM2 16h26l6 4H8z"/><path fill="currentColor" d="M2 14h13l13 2H2zm32 8H21L8 20h26z"/></svg>Sapientum</span>`;
