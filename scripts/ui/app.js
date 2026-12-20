import {
  api,
  allPages,
  accounts,
  escape,
  gameNames,
  icon,
  login,
  logout,
  restoreSession,
  sessionId,
  topbar,
  tournamentStatuses,
  tournamentUrl,
} from './common.js';
import { browse, rules } from './overview.js';
import { results } from './results.js';

const main = document.querySelector('main');
const header = document.querySelector('header');
const params = new URLSearchParams(location.search);
const resultPage = location.pathname === '/results';
const id = params.get('tournament') || (resultPage ? 'game' : '');
const path = '/tournaments/' + encodeURIComponent(id || 'game');
const view = resultPage ? 'results' : params.get('view') || (id ? 'home' : 'events');
const url = (section, extra) => tournamentUrl(id, section, extra);
const titles = {
  home: 'Обзор',
  games: 'Игры',
  teams: 'Команды',
  team: 'Команда',
  results: 'Результаты',
  management: 'Управление',
  preparation: 'Подготовка',
  login: 'Вход',
  devices: 'Устройства',
  rules: 'Правила игр',
  events: 'Турниры',
};

function destination() {
  const target = params.get('returnTo');
  if (id && ['phone', 'jury'].includes(target)) return `/${target}?tournament=${encodeURIComponent(id)}`;
  if (id && ['preparation', 'management'].includes(target)) return url(target);
  return url('home');
}

function backLink() {
  return `<a class="link" href="${url('home')}">${icon('back')}${id ? 'К турниру' : 'К турнирам'}</a>`;
}

function navigation({ userId, roles, tournament }) {
  const canManage = roles.includes('administrator') || roles.includes('organizer');
  const links = ['home', 'teams', 'games', 'results'].map((key) => [key, titles[key]]);
  if (userId) links.push(['management', canManage ? 'Управление' : 'Заявка на участие']);
  if (roles.includes('author') || roles.includes('organizer')) links.push(['preparation', titles.preparation]);
  const query = '?tournament=' + encodeURIComponent(id);
  if (roles.includes('representative')) links.push(['phone', 'Сдать бланк', '/phone' + query]);
  if (roles.includes('jury')) links.push(['jury', 'Проверка бланков', '/jury' + query]);
  if (roles.includes('organizer')) links.push(['summary', 'Сводка жюри', '/jury' + query + '&view=summary']);
  const active = view === 'team' ? 'teams' : view;
  const tabs = links.map(
    ([key, title, href]) =>
      `<a class="nav-item" href="${href || url(key)}" ${key === active ? 'aria-current="page"' : ''}>${title}</a>`,
  );
  const workspaces = tabs.length > 4 ? `<div class="workspaces">${tabs.slice(4).join('')}</div>` : '';
  const live = `<span class="live ${tournament.status === 'started' ? 'now' : ''}"><i></i>${tournamentStatuses[tournament.status]}</span>`;
  const title = `<h1>${escape(tournament.name)}</h1>`;
  return `<div class="cap ${view === 'home' ? '' : 'smallcap'}">
    <div class="wrap mast">${view === 'home' ? `<div>${live}${title}<div class="facts"></div></div><img class="math-art" src="/ui/math.svg" alt="">` : title + live}</div>
    <nav class="wrap tabs" aria-label="Турнир">${tabs.slice(0, 4).join('')}${workspaces}</nav>
  </div>`;
}

async function events() {
  const items = await Promise.all(
    ['game', 'demo'].map(async (key) => {
      try {
        const t = await api('/tournaments/' + key);
        return `<a class="eventButton" href="${tournamentUrl(key)}">
        <span class="names"><strong>${escape(t.name)}</strong></span>
        <span class="state ${t.status === 'started' ? 'now' : ''}">${tournamentStatuses[t.status]}</span>${icon('right')}</a>`;
      } catch (error) {
        if (error.status === 404) return '';
        return `<p class="error" role="alert">Не удалось загрузить турнир. <a class="link" href="/">Повторить</a></p>`;
      }
    }),
  );
  main.innerHTML = `<section class="eventList"><div class="sub"><h1>Турниры</h1></div>${items.join('') || '<p>Пока нет доступных турниров</p>'}</section>`;
}

function signin() {
  const messages = {
    UNAUTHENTICATED: 'Проверьте логин и пароль.',
    INVALID_INPUT: 'Укажите логин, пароль и название устройства.',
    SESSION_LIMIT: 'Достигнут лимит устройств. Выйдите из аккаунта на другом устройстве.',
    LOGIN_THROTTLED: 'Слишком много попыток. Попробуйте через минуту.',
    LOGIN_BUSY: 'Сейчас много запросов на вход. Попробуйте чуть позже.',
  };
  main.innerHTML = `<section class="signin">${backLink()}
    <form class="panel stack">
      <h1>Вход в Sapientum</h1>
      <label for="account">Логин
        <select name="login" id="account" autocomplete="username" required>
          <option value="">Выберите аккаунт</option>${accounts.map((name) => `<option>${name}</option>`).join('')}
        </select>
      </label>
      <label for="password">Пароль<input id="password" type="password" name="password" required maxlength="1024" autocomplete="current-password"></label>
      <label for="device">Название устройства<input name="deviceLabel" id="device" required maxlength="120" value="Этот браузер"></label>
      <p class="error" role="alert" hidden></p>
      <button class="primary">Войти</button>
    </form>
  </section>`;
  const form = main.querySelector('form');
  const error = form.querySelector('.error');
  const button = form.querySelector('button');
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = 'Входим…';
    error.hidden = true;
    try {
      await login(Object.fromEntries(new FormData(form)));
      form.reset();
      location.replace(destination());
    } catch (issue) {
      error.textContent = messages[issue.code] || issue.message;
      error.hidden = false;
      button.disabled = false;
      button.textContent = 'Войти';
    }
  };
}

async function devices(userId) {
  main.innerHTML = `<section class="eventList stack">
    ${backLink()}
    <div class="spread"><h1>Устройства</h1><span>Аккаунт <strong>${escape(userId)}</strong></span></div>
    <div class="actions">
      <button class="primary" data-close="current">${view === 'login' ? 'Выйти и сменить аккаунт' : 'Выйти'}</button>
      <button class="danger" data-close="all">Выйти на всех устройствах</button>
    </div>
    <p role="status" hidden></p>
    <div class="panel"><h2>История входов</h2><div id="sessions"></div><button class="plain" id="more" hidden>Показать ещё</button></div>
  </section>`;
  const sessions = main.querySelector('#sessions');
  const more = main.querySelector('#more');
  const status = main.querySelector('[role=status]');
  const names = { active: 'Активен', expired: 'Срок истёк', revoked: 'Завершён' };
  let after;
  const time = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
  async function load() {
    const page = await api('/auth/sessions' + (after ? '?after=' + encodeURIComponent(after) : ''));
    for (const device of page.items) {
      const action = device.state === 'active' && !device.current;
      sessions.insertAdjacentHTML(
        'beforeend',
        `<div class="spread session">
        <span class="names"><strong>${escape(device.deviceLabel)}${device.current ? ' · Текущее устройство' : ''}</strong>
        <small>${names[device.state]} · Последняя активность ${time.format(new Date(device.lastSeenAt))}</small></span>
        ${action ? `<button class="plain" data-close="device" data-id="${escape(device.id)}">Завершить сеанс</button>` : ''}
      </div>`,
      );
    }
    after = page.nextCursor;
    more.hidden = !after;
    more.textContent = 'Показать ещё';
  }
  async function run(action) {
    if (main.hasAttribute('aria-busy')) return;
    main.setAttribute('aria-busy', 'true');
    status.className = 'note';
    status.textContent = 'Подождите…';
    status.hidden = false;
    const buttons = main.querySelectorAll('button');
    buttons.forEach((button) => (button.disabled = true));
    try {
      await action();
      status.hidden = true;
    } catch (error) {
      status.className = 'error';
      status.textContent = error.message;
      status.scrollIntoView({ block: 'nearest' });
      if (action === load) {
        more.hidden = false;
        more.textContent = 'Повторить загрузку';
      }
    } finally {
      buttons.forEach((button) => (button.disabled = false));
      main.removeAttribute('aria-busy');
    }
  }
  main.querySelector('.eventList').onclick = (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button === more) return run(load);
    const all = button.dataset.close === 'all';
    if (all && !confirm('Выйти на всех устройствах, включая это? Для продолжения потребуется пароль.')) return;
    if (button.dataset.id && !confirm('Завершить выбранный сеанс? На том устройстве потребуется снова войти.')) return;
    run(async () => {
      await logout(all ? null : button.dataset.id);
      if (!sessionId()) location.replace(url('login', { returnTo: params.get('returnTo') }));
      else {
        sessions.replaceChildren();
        after = null;
        await load();
      }
    });
  };
  await run(load);
}

async function render() {
  try {
    let viewer = { userId: null, roles: [] };
    let unavailable = false;
    if (id === '.' || id === '..') return location.replace('/');
    try {
      await restoreSession();
      if (sessionId()) {
        viewer = await api(path + '/viewer');
        unavailable = !viewer.userId;
      }
    } catch (error) {
      if (error.status !== 0 && error.status < 500) throw error;
      unavailable = true;
    }
    const { userId, roles } = viewer;
    header.innerHTML = topbar(id, userId, view);
    if (unavailable)
      header.insertAdjacentHTML(
        'beforeend',
        '<div class="wrap note" role="alert">Не удалось проверить вход. <a class="link" href="">Повторить</a></div>',
      );
    document.title = (Object.hasOwn(titles, view) ? titles[view] : 'Турниры') + ' · Sapientum';
    if (view === 'login' || view === 'devices') {
      if (unavailable) {
        main.innerHTML = `<section class="signin">${backLink()}<p>Вход временно недоступен. Попробуйте позже.</p></section>`;
      } else if (userId) await devices(userId);
      else signin();
      return;
    }
    if (view === 'rules') return rules(main, params, backLink());
    if (!id || view === 'events') return await events();
    const tournament = await api(path);
    const ctx = { id, path, userId, roles, tournament, refresh: render, params, url };
    header.insertAdjacentHTML('beforeend', navigation(ctx));
    document.title = `${tournament.name} · ${document.title}`;
    main.innerHTML = '<p role="status">Загружаем данные…</p>';
    if (view === 'management' || view === 'preparation') {
      if (!userId) {
        main.innerHTML = `<div class="panel stack"><h2>${titles[view]}</h2><a class="link" href="${url('login', { returnTo: view })}">Войти в аккаунт</a></div>`;
      } else if (view === 'management') {
        const { management } = await import('./management.js');
        await management(main, ctx);
      } else if (roles.includes('author') || roles.includes('organizer')) {
        const { preparation } = await import('./preparation.js');
        await preparation(main, ctx);
      } else {
        main.innerHTML = '<p role="alert">Подготовка игр доступна организатору и составителю.</p>';
      }
    } else {
      const types = Object.keys(gameNames);
      const games = await allPages(path + '/activities');
      games.sort((a, b) => types.indexOf(a.type) - types.indexOf(b.type));
      if (view === 'results') await results(main, ctx, games);
      else await browse(main, ctx, view, games);
    }
    if (history.state?.scrollY) window.scrollTo(0, history.state.scrollY);
  } catch (error) {
    if (!header.childElementCount) header.innerHTML = topbar(id, null, view);
    main.innerHTML = `<section class="pane blank" role="alert">
      <h2>${error.status === 404 ? 'Турнир недоступен' : 'Не удалось загрузить данные'}</h2>
      <div class="actions"><a class="link" href="/">К турнирам</a><a class="link" href="">Повторить</a></div>
    </section>`;
  }
}

window.addEventListener('pagehide', () => history.replaceState({ ...history.state, scrollY: window.scrollY }, ''));
render();
