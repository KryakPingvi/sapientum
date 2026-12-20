import { allPages, api, escape, gameMark, getContext, icon, restoreSession, topbar, tournamentUrl } from './common.js';

const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
const tournament = query.get('tournament') || 'game';
const path = '/tournaments/' + encodeURIComponent(tournament);
const reviews = path + '/reviews';
const verdicts = { correct: 'Верно', wrong: 'Неверно' };
const messages = {
  LEASE_EXPIRED: 'Время проверки истекло. Бланк вернулся в очередь.',
  LEASE_NOT_HELD: 'Бланк больше не у вас. Время истекло или организатор забрал бланк.',
  ALREADY_CHECKED: 'Этот бланк уже проверен.',
  HOLDER_CHANGED: 'Бланк уже у другого проверяющего или вернулся в очередь.',
  NOT_FOUND: 'Бланк не найден. Обновите очередь.',
  TASK_UNAVAILABLE: 'У одной из задач нет условия или ответа. Сообщите организатору.',
  INVALID_INPUT: 'Проверьте фильтр. Можно выбрать до 200 команд и до 100 кодов задач.',
};
const games = new Map();
const teams = new Map();
let intakeUrls = [];
let userId;
let card = null;
let pending = null;
let busy = false;
let pollAt = 0;
let photoTimer;
let filter = { teamIds: [], taskCodes: [] };

function message(id, text = '', error = false) {
  $(id).textContent = text;
  $(id).hidden = !text;
  $(id).classList.toggle('error', error);
}

function showAccess(title, text, canLogin, canReload) {
  clearTimeout(photoTimer);
  card = pending = null;
  pollAt = 0;
  $('photo')?.remove();
  $('photo-link').removeAttribute('href');
  for (const id of ['statement', 'answer', 'balance', 'pending', 'held', 'checked']) $(id).replaceChildren();
  $('confirm').close();
  for (const id of ['views', 'review', 'summary', 'phone', 'toggle', 'catalog-error']) $(id).hidden = true;
  $('access').hidden = false;
  $('access-title').textContent = title;
  $('access-message').textContent = text;
  $('login').textContent = userId ? 'Сменить аккаунт' : 'Войти';
  $('login').href = tournamentUrl(tournament, 'login', { returnTo: 'jury' });
  $('login').hidden = !canLogin;
  $('reload').hidden = !canReload;
}

function lostAccess(error) {
  if (error.status === 401) {
    userId = null;
    document.querySelector('header').innerHTML = topbar(tournament, null);
    showAccess('Сеанс завершён', 'Войдите снова, чтобы продолжить проверку.', true, false);
    return true;
  }
  if (error.code === 'FORBIDDEN') {
    showAccess('Нет доступа к разделу', 'Обновите страницу, чтобы проверить свои роли в этом турнире.', true, true);
    return true;
  }
  return false;
}

function sheetText({ activityType, activityId, blankCode, taskCode }) {
  const type = activityType ?? games.get(activityId)?.type;
  if (type === 'domino') return 'Доминошка ' + taskCode + ' · Попытка ' + blankCode.replace(/^attempt-/, '');
  if (type === 'crosses' || type === 'labyrinth') return 'Клетка ' + taskCode;
  return 'Задача ' + taskCode + ' · Бланк ' + blankCode;
}

async function start() {
  try {
    await restoreSession();
    ({ intakeUrls = [] } = await getContext());
    const viewer = await api(path + '/viewer');
    userId = viewer.userId;
    document.querySelector('header').innerHTML = topbar(tournament, userId);
    const { name } = await api(path);
    $('tournament').textContent = name;
    $('results').href = '/results?tournament=' + encodeURIComponent(tournament);
    $('results').hidden = false;
    const jury = viewer.roles.includes('jury');
    const organizer = viewer.roles.includes('organizer');
    if (!userId)
      return showAccess(
        'Войдите для проверки бланков',
        'Проверять решения может жюри турнира. Организатору доступна сводка.',
        true,
        false,
      );
    if (!jury && !organizer)
      return showAccess('Нет доступа к проверке', 'В этом турнире у вас нет роли жюри или организатора.', true, false);
    $('phone').hidden = !viewer.roles.includes('representative');
    $('phone').href = '/phone?tournament=' + encodeURIComponent(tournament);
    $('access-title').textContent = 'Загружаем игры и команды…';
    const [activities, confirmed] = await Promise.allSettled([
      allPages(path + '/activities'),
      allPages(path + '/teams?status=confirmed'),
    ]);
    for (const result of [activities, confirmed]) if (result.status === 'rejected' && lostAccess(result.reason)) return;
    if (!activities.value || !confirmed.value) {
      message(
        'catalog-error',
        'Не удалось получить полный список игр и команд. Обновите страницу, чтобы загрузить его.',
        true,
      );
    }
    for (const game of activities.value ?? []) {
      games.set(game.id, game);
      $('activity').add(new Option(game.name, game.id));
    }
    for (const team of confirmed.value ?? []) teams.set(team.id, team.name);
    if (jury) renderTeams();
    $('access').hidden = true;
    $('views').hidden = !(jury && organizer);
    if (jury) $('tab-review').onclick = () => selectView(false);
    if (organizer) $('tab-summary').onclick = () => selectView(true);
    selectView(organizer && (!jury || query.get('view') === 'summary'));
  } catch (error) {
    if (!lostAccess(error))
      showAccess(
        'Проверка недоступна',
        error.code === 'NOT_FOUND' ? 'Турнир не найден. Вернитесь к списку турниров.' : error.message,
        false,
        true,
      );
  }
}

function selectView(summary) {
  $('review').hidden = $('toggle').hidden = summary;
  $('summary').hidden = !summary;
  $('tab-review').toggleAttribute('aria-current', !summary);
  $('tab-summary').toggleAttribute('aria-current', summary);
  document.querySelector('h1').textContent = summary ? 'Сводка жюри' : 'Проверка бланков';
  document.title = document.querySelector('h1').textContent + ' · Sapientum';
  if (summary) {
    for (const id of ['held', 'pending', 'checked']) loadList(id);
  } else if (!card) advance();
}

function renderTeams() {
  const list = $('teams');
  for (const [id, name] of teams) {
    const label = document.createElement('label');
    const box = Object.assign(document.createElement('input'), { type: 'checkbox', value: id });
    label.append(box, name);
    list.append(label);
  }
  if (!teams.size) list.textContent = 'Нет доступных команд';
}

function chosenTeams() {
  return Array.from($('teams').querySelectorAll('input:checked'), (box) => box.value);
}

$('teams').onchange = () => {
  const selected = chosenTeams();
  $('teams-summary').textContent = selected.length
    ? selected.length === 1
      ? teams.get(selected[0])
      : 'Выбрано команд: ' + selected.length
    : 'Все команды';
};

function toggleFilter(open) {
  $('toggle').setAttribute('aria-expanded', String(open));
  $('filter').hidden = !open;
  $('teams-picker').open = false;
  if (!open) $('toggle').focus();
}

$('toggle').onclick = () => toggleFilter($('filter').hidden);
for (const event of ['click', 'focusin'])
  document.addEventListener(event, (e) => {
    if (!$('teams-picker').contains(e.target)) $('teams-picker').open = false;
  });

$('filter').onsubmit = (e) => {
  e.preventDefault();
  if (busy || pending) return;
  const teamIds = chosenTeams();
  const taskCodes = $('task-codes')
    .value.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (teamIds.length > 200 || taskCodes.length > 100 || taskCodes.some((code) => code.length > 200)) {
    message('filter-error', messages.INVALID_INPUT + ' В одном коде до 200 символов.', true);
    $(teamIds.length > 200 ? 'teams-summary' : 'task-codes').focus();
    return;
  }
  const activityId = $('activity').value;
  filter = { teamIds, taskCodes };
  if (activityId) filter.activityId = activityId;
  $('toggle').textContent = activityId || teamIds.length || taskCodes.length ? 'Фильтр включён' : 'Фильтр';
  message('filter-error');
  toggleFilter(false);
  if (card) {
    message('notice', 'Новый фильтр подействует со следующего бланка.');
    $('card').focus({ preventScroll: true });
  } else advance();
};

function updateControls() {
  const expired = card && Date.parse(card.leaseExpiresAt) <= Date.now();
  const waiting = busy || !!pending;
  const blocked = waiting || !card || expired || !$('photo');
  $('correct').disabled = $('wrong').disabled = blocked;
  $('again').disabled = $('apply').disabled = $('toggle').disabled = $('tab-summary').disabled = waiting;
  $('retry').hidden = !pending || busy;
  $('renew').hidden = !expired || waiting;
  if (card) {
    const seconds = Math.max(0, Math.ceil((Date.parse(card.leaseExpiresAt) - Date.now()) / 1000));
    $('timer').classList.toggle('error', expired);
    $('lease').textContent = expired
      ? 'Время истекло'
      : 'Осталось ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }
}

function loadPhoto() {
  const shown = card;
  const sources = [...intakeUrls];
  $('photo')?.remove();
  $('photo-link').hidden = $('reload-photo').hidden = true;
  $('photo-link').removeAttribute('href');
  message('photo-state', 'Загружаем фото…');
  updateControls();
  function next() {
    const origin = sources.shift();
    if (!origin || !shown.photoUrl.startsWith('/photos/')) {
      message('photo-state', 'Не удалось загрузить фото. Проверьте соединение и попробуйте снова.', true);
      $('reload-photo').hidden = false;
      return;
    }
    if (!URL.canParse(shown.photoUrl, origin)) return next();
    const url = new URL(shown.photoUrl, origin);
    if (!['http:', 'https:'].includes(url.protocol) || !url.pathname.startsWith('/photos/')) return next();
    const image = new Image();
    image.id = 'photo';
    image.alt = 'Бланк с ответом команды';
    image.referrerPolicy = 'no-referrer';
    image.onload = () => {
      if (card !== shown) return;
      clearTimeout(photoTimer);
      intakeUrls = [origin, ...intakeUrls.filter((item) => item !== origin)];
      $('frame').append(image);
      message('photo-state');
      $('photo-link').href = image.src;
      $('photo-link').hidden = false;
      updateControls();
    };
    image.onerror = () => {
      image.onload = image.onerror = null;
      if (card !== shown) return;
      clearTimeout(photoTimer);
      next();
    };
    photoTimer = setTimeout(image.onerror, 10000);
    image.src = url.href;
  }
  next();
}

async function showBonuses(shown) {
  $('bonuses').hidden = shown.activityType !== 'bonuses';
  if ($('bonuses').hidden) return;
  $('balance').textContent = 'Загружаем остаток…';
  try {
    const balance = await api(path + '/results/sheets/' + encodeURIComponent(shown.sheetId) + '/bonuses');
    if (card !== shown) return;
    const own = shown.blankCode.split('/')[0];
    $('balance').replaceChildren(
      ...balance.map((item) => {
        const label = document.createElement(item.bonus === own ? 'strong' : 'span');
        label.textContent = item.bonus + ' · ' + item.text;
        return label;
      }),
    );
  } catch (error) {
    if (card === shown && !lostAccess(error)) $('balance').textContent = 'Остаток бонусов недоступен';
  }
}

function render(next) {
  clearTimeout(photoTimer);
  card = next;
  $('card').hidden = !card;
  $('empty').hidden = !!card;
  message('status');
  if (!card) {
    $('photo')?.remove();
    $('photo-link').removeAttribute('href');
    pollAt = Date.now() + 10000;
    $('empty-title').textContent = 'Очередь пуста';
    $('empty-text').textContent = 'Подходящих бланков пока нет. Проверяем очередь каждые 10 секунд.';
    $('again').hidden = false;
    return;
  }
  $('mark').innerHTML = gameMark(card.activityType);
  $('activity-name').textContent = card.activityName;
  $('codes').textContent = sheetText(card);
  $('statement').textContent = card.statement;
  $('answer').textContent = card.answer;
  $('statement').scrollTop = $('answer').scrollTop = 0;
  loadPhoto();
  showBonuses(card);
}
async function advance(verdict, automatic = false) {
  if (busy || $('review').hidden) return;
  if (pending && pending.verdict !== verdict) return;
  if (verdict && !pending) {
    if (!card || $(verdict).disabled) return;
    pending = { sheetId: card.sheetId, verdict };
  }
  busy = true;
  pollAt = 0;
  updateControls();
  if (!automatic) message('notice');
  if (verdict) message('status', 'Отправляем «' + verdicts[verdict] + '»…');
  else if (card) message('status', 'Запрашиваем бланк…');
  else if (!automatic) {
    $('empty-title').textContent = 'Ищем бланк…';
    $('empty-text').textContent = '';
  }
  let conflict = false;
  try {
    const response = pending
      ? await api(reviews + '/' + encodeURIComponent(pending.sheetId) + '/verdict', 'POST', { verdict, ...filter })
      : await api(reviews + '/next', 'POST', filter);
    if (!$('access').hidden) return;
    if (verdict) message('notice', `Предыдущий бланк (${sheetText(card)}) оценён как «${verdicts[verdict]}».`);
    pending = null;
    render(response.card);
    if (!$('review').hidden && !automatic) {
      const current = $(card ? 'card' : 'empty-title');
      current.focus({ preventScroll: true });
      if (verdict || current.getBoundingClientRect().top < 0) current.scrollIntoView({ block: 'start' });
    }
  } catch (error) {
    if (lostAccess(error)) return;
    if (pending && (!error.status || error.status >= 500)) {
      $('retry').textContent = 'Повторить «' + verdicts[verdict] + '»';
      message('status', 'Сервер не подтвердил решение. Повторите отправку или нажмите ту же клавишу.', true);
      return;
    }
    pending = null;
    const text = messages[error.code] ?? error.message;
    if (['LEASE_EXPIRED', 'LEASE_NOT_HELD', 'ALREADY_CHECKED'].includes(error.code)) {
      message('notice', text);
      conflict = true;
    } else if (card) message('status', text, true);
    else {
      $('empty-title').textContent = 'Не удалось получить бланк';
      $('empty-text').textContent = text;
      $('again').hidden = false;
    }
  } finally {
    busy = false;
    updateControls();
    if (pending) $('retry').focus();
  }
  if (conflict) {
    render(null);
    await advance(undefined, true);
  }
}

$('correct').onclick = (e) => {
  if (e.detail < 2) advance('correct');
};
$('wrong').onclick = (e) => {
  if (e.detail < 2) advance('wrong');
};
$('retry').onclick = () => advance(pending.verdict);
$('renew').onclick = $('again').onclick = () => advance();
$('reload-photo').onclick = loadPhoto;
$('reload').onclick = () => location.reload();
$('timer').insertAdjacentHTML('afterbegin', icon('clock'));
document.addEventListener('keydown', (e) => {
  if (e.altKey || e.ctrlKey || e.metaKey || $('review').hidden) return;
  if (e.key === 'Escape' && !$('filter').hidden) {
    if ($('teams-picker').open) {
      $('teams-picker').open = false;
      $('teams-summary').focus();
    } else toggleFilter(false);
    return;
  }
  if (!card || $('filter').contains(e.target) || !($('card').contains(e.target) || e.target === document.body)) return;
  const scroll = { ArrowUp: -40, ArrowDown: 40, PageUp: -200, PageDown: 200 }[e.key];
  if (scroll) {
    const target = $(e.shiftKey ? 'answer' : 'statement');
    if (target.scrollHeight > target.clientHeight) {
      e.preventDefault();
      target.scrollBy(0, scroll);
    }
    return;
  }
  if (e.repeat || e.shiftKey) return;
  const verdict = { ArrowLeft: 'correct', 1: 'correct', ArrowRight: 'wrong', 2: 'wrong' }[e.key];
  if (verdict) {
    e.preventDefault();
    advance(verdict);
  }
});

for (const [id, hint] of [
  ['statement', 'more'],
  ['answer', 'more-answer'],
]) {
  const block = $(id);
  new ResizeObserver(() => {
    const scroll = block.scrollHeight > block.clientHeight;
    $(hint).hidden = !scroll;
    block.tabIndex = scroll ? 0 : -1;
  }).observe(block);
}
setInterval(() => {
  if (card) updateControls();
  if (pollAt && Date.now() >= pollAt && !document.hidden && $('filter').hidden) advance(undefined, true);
}, 1000);

const time = (value) => new Date(value).toLocaleTimeString('ru-RU');
const gameName = (item) => games.get(item.activityId)?.name ?? item.activityId;
const emptyLists = {
  held: 'Сейчас ни у кого нет бланков.',
  pending: 'Непроверенных бланков нет.',
  checked: 'Проверенных бланков пока нет.',
};

function pendingRow(item) {
  const game = games.get(item.activityId);
  const mark = game ? gameMark(game.type) : '';
  return `<div class="summary-row">
    <div class="identity">${mark}<strong>${escape(gameName(item))}</strong></div>
    <dl>${[
      ['Ждут', item.waiting],
      ['На руках', item.held],
      ['Забраны', item.revoked],
    ]
      .map(([label, count]) => `<div><dt>${label}</dt><dd>${escape(count.toLocaleString('ru-RU'))}</dd></div>`)
      .join('')}</dl>
    ${item.unavailable ? `<p class="error">Недоступно бланков: ${escape(item.unavailable)}. У задачи нет условия или ответа.</p>` : ''}
  </div>`;
}

function heldRow(item) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(item.leasedAt)) / 60000));
  const expired = Date.parse(item.leaseExpiresAt) <= Date.now();
  return `<div class="summary-row">
    <div class="names">
      <strong>${escape(item.reviewerId)}</strong>
      <small>${escape(gameName(item))} · ${escape(sheetText(item))}</small>
      <small>С ${time(item.leasedAt)}, ${minutes} мин · <span class="${expired ? 'error' : ''}">${expired ? 'Время истекло' : 'До ' + time(item.leaseExpiresAt)}</span></small>
    </div>
    <button class="plain" aria-label="Забрать бланк у ${escape(item.reviewerId)}">Забрать</button>
  </div>`;
}

function checkedRow(item) {
  const correct = item.verdict === 'correct';
  return `<div class="summary-row">
    <div class="names">
      <strong>${escape(teams.get(item.teamId) ?? item.teamId)} · ${escape(gameName(item))}</strong>
      <small>${escape(sheetText(item))}</small>
      <small>${time(item.checkedAt)} · ${escape(item.reviewerId)}</small>
    </div>
    <strong class="${correct ? 'success' : 'error'}">${verdicts[item.verdict]}</strong>
  </div>`;
}

async function loadList(id, after) {
  const refresh = $('load-' + id);
  if (refresh.disabled) return;
  const list = $(id);
  refresh.disabled = true;
  list.setAttribute('aria-busy', 'true');
  list.textContent = 'Загружаем…';
  const limit = id === 'checked' ? 20 : 100;
  try {
    const page = await api(
      reviews + '/' + id + '?limit=' + limit + (after ? '&after=' + encodeURIComponent(after) : ''),
    );
    if (!$('access').hidden) return;
    const row = { pending: pendingRow, held: heldRow, checked: checkedRow }[id];
    list.innerHTML = page.items.map(row).join('') || emptyLists[id];
    if (id === 'held') {
      list.querySelectorAll('button').forEach((button, index) => {
        button.onclick = () => confirmRevoke(page.items[index]);
      });
    }
    if (page.nextCursor) {
      const next = Object.assign(document.createElement('button'), {
        className: 'link',
        textContent: 'Следующая страница',
      });
      next.onclick = () => loadList(id, page.nextCursor);
      list.append(next);
    }
  } catch (error) {
    if (!lostAccess(error)) list.textContent = error.message;
  } finally {
    list.removeAttribute('aria-busy');
    refresh.disabled = false;
    if (after) refresh.focus();
  }
}
for (const id of ['pending', 'held', 'checked']) $('load-' + id).onclick = () => loadList(id);

function confirmRevoke(item) {
  $('confirm-sheet').textContent = item.reviewerId + ' · ' + gameName(item) + ' · ' + sheetText(item);
  const dialog = $('confirm');
  dialog.returnValue = '';
  dialog.onclose = async () => {
    if (dialog.returnValue !== 'revoke') return;
    $('tab-review').disabled = $('held').inert = $('load-held').disabled = true;
    message('revoke-status', 'Возвращаем бланк в очередь…');
    try {
      await api(reviews + '/' + encodeURIComponent(item.sheetId) + '/revoke', 'POST', { reviewerId: item.reviewerId });
      message('revoke-status', 'Бланк проверяющего ' + item.reviewerId + ' вернулся в очередь.');
      if (card?.sheetId === item.sheetId) render(null);
    } catch (error) {
      if (lostAccess(error)) return;
      message('revoke-status', messages[error.code] ?? error.message, true);
    } finally {
      $('tab-review').disabled = $('held').inert = $('load-held').disabled = false;
    }
    await Promise.all([loadList('held'), loadList('pending')]);
    $('load-held').focus({ preventScroll: true });
  };
  dialog.showModal();
}

document.querySelector('header').innerHTML = topbar(tournament, null);
start();
