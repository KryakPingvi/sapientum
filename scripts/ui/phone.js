import { api, allPages, getContext, restoreSession, topbar, tournamentUrl } from './common.js';
const codeReader = import('./jsqr.js').then(() => globalThis.jsQR).catch(() => null);
const MAX_SIDE = 1600;
const MAX_BYTES = 3 * 1024 * 1024;
const CONNECT_MS = 10_000;
const SLOWEST_BYTES_PER_MS = 50;
const QUALITIES = [0.8, 0.6];
const params = new URLSearchParams(location.search);
const tournamentId = params.get('tournament') || 'game';
const TEXT = {
  NETWORK_ERROR: 'Нет сети. Проверьте подключение и повторите попытку.',
  offline: 'Нет сети. Проверьте связь и повторите.',
  server: 'Сервер не ответил. Повторите чуть позже.',
  unknown: 'Не получилось. Повторите или позовите организатора.',
  UNAUTHENTICATED: 'Вход истёк. Войдите заново.',
  CSRF_REJECTED: 'Страница устарела. Обновите её.',
  FORBIDDEN: 'У вас нет права сдавать бланки в этом турнире.',
  INVALID_INPUT: 'Проверьте коды бланка и задачи.',
  TOURNAMENT_NOT_STARTED: 'Бланки принимаются только во время турнира.',
  ACTIVITY_NOT_RUNNING: 'Игра не идёт. Выберите другую.',
  TEAM_NOT_ELIGIBLE: 'Команда не подтверждена или заблокирована.',
  BLANK_TAKEN: 'Бланк уже сдан или его сейчас снимает другой телефон.',
  RULES_REJECTED: 'Правила игры не принимают этот бланк. Проверьте код задачи.',
  SHEET_LIMIT_REACHED: 'У команды слишком много бланков в этой игре.',
  SHEET_NOT_FOUND: 'Бланк не найден. Отправьте ещё раз.',
  INVALID_TICKET: 'Время на съёмку вышло. Нажмите «Отправить» ещё раз.',
  TOO_LARGE: 'Фото больше 3 МБ. Снимите бланк ещё раз.',
  NOT_JPEG: 'Это не фото JPEG. Снимите бланк камерой.',
  CLOCK_SKEW: 'Сервер фото не принимает снимки: у него сбились часы. Позовите организатора, фото не удаляйте.',
  INTAKE_BUSY: 'Сервер фото сейчас занят. Нажмите «Отправить» ещё раз через пару секунд.',
  SERVICE_UNAVAILABLE: 'Сервер входа недоступен. Повторите чуть позже.',
};
const RULES = {
  consecutive_attempt: 'Вторую попытку этой доминошки можно сдать только после бланка другой доминошки.',
  no_attempts_left: 'Попыток по этой доминошке больше нет: у 0-0 одна попытка, у остальных две.',
  task_already_solved: 'Эта задача уже решена верно. Новые попытки по ней не принимаются.',
  task_already_submitted: 'Эту задачу команда уже сдавала. Каждую задачу сдают один раз.',
  wrong_attempt_blank: 'Сначала сдайте попытку 1 этой доминошки.',
  blank_already_used: 'Этот бланк команда уже сдавала. Возьмите другой бланк.',
  unknown_task: 'В этой игре нет такой задачи. Проверьте код задачи.',
  unknown_blank: 'В этой игре нет такого бланка. Проверьте код бланка.',
};
const TAKEN = {
  'attempt-1': 'Попытка 1 этой доминошки уже сдана или её сейчас снимает другой телефон.',
  'attempt-2': 'Попытка 2 этой доминошки уже сдана или её сейчас снимает другой телефон. Третьей попытки нет.',
  answer: 'Эта клетка уже сдана или её сейчас снимает другой телефон. Клетку сдают один раз.',
};
const STATES = {
  'awaiting-photo': (sheet) =>
    stalled.has(sheet.id)
      ? 'Фото сохранено, но до жюри не дошло. Снимать заново не нужно, позовите организатора'
      : sent.has(sheet.id)
        ? 'Фото отправлено, ждёт подтверждения'
        : `Ждёт фото до ${time(sheet.expiresAt)}`,
  submitted: (sheet) => `Сдан в ${time(sheet.submittedAt)}`,
  rejected: (sheet) =>
    ({
      'reservation-expired': 'Не сдан: время на съёмку вышло',
      'team-not-eligible': 'Отклонён: команда не допущена',
      'upload-outside-reservation': 'Отклонён: фото пришло после срока',
      'activity-finished': 'Отклонён: фото снято после завершения активности',
      'photo-conflict': 'Не принят: бланк команды уже сдан другим фото',
    })[sheet.rejectReason] ?? 'Отклонён',
};
const $ = (id) => document.getElementById(id);
const sent = new Map();
const stalled = new Set();
const activities = new Map();
const teams = new Map();

const path = '/tournaments/' + encodeURIComponent(tournamentId);
let intakeUrls = [];
let busy = false;
let blocked = false;
let selected = null;
let mode = 'bonuses';
let built = null;
let mySheets = [];
let photo = null;
let pending = null;

class Problem extends Error {
  constructor(message, code = '') {
    super(message);
    this.code = code;
  }
}

function say(id, text, kind = '') {
  $(id).textContent = text;
  $(id).className = 'message' + (kind ? ' ' + kind : '');
}
function time(iso) {
  return iso ? new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '';
}
function problem(status, code, reason) {
  if (code === 'RULES_REJECTED' && RULES[reason]) return new Problem(RULES[reason], code);
  if (TEXT[code]) return new Problem(TEXT[code], code);
  return new Problem(status >= 500 ? TEXT.server : TEXT.unknown);
}
async function send(url, init) {
  try {
    return await fetch(url, init);
  } catch {
    throw new Problem(TEXT.offline);
  }
}
function savedPhoto(data, sheetId) {
  const known = ['pending', 'accepted', 'rejected', 'stalled'].includes(data?.state);
  return known && data.sheetId === sheetId && typeof data.photoId === 'string' ? data : null;
}
async function upload(sheet) {
  let failure = new Problem(TEXT.offline);
  for (const [index, url] of intakeUrls.entries()) {
    try {
      const response = await send(`${url}/sheets/${encodeURIComponent(sheet.sheet.id)}/photo`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + sheet.ticket, 'Content-Type': 'image/jpeg' },
        body: photo.blob,
        signal: AbortSignal.timeout(CONNECT_MS + Math.ceil(photo.blob.size / SLOWEST_BYTES_PER_MS)),
      });
      const data = await response.json().catch(() => null);
      const saved = response.ok && savedPhoto(data, sheet.sheet.id) !== null;
      if (saved || (data?.code && response.status >= 400 && response.status < 500)) {
        if (index > 0) intakeUrls = [...intakeUrls.slice(index), ...intakeUrls.slice(0, index)];
        return { saved, status: response.status, code: data?.code };
      }
      failure = problem(response.status < 500 ? 502 : response.status, data?.code);
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

async function call(...args) {
  try {
    return await api(...args);
  } catch (error) {
    if (error.status === 401 || error.status === 403) deny(error.status === 401 ? null : true);
    throw problem(error.status, error.code, error.reason);
  }
}
function deny(signedIn) {
  $('work').hidden = true;
  $('notice').hidden = false;
  $('access').textContent = signedIn
    ? 'Сдавать бланки может представитель этого турнира. Войдите под его учётной записью.'
    : 'Войдите как представитель турнира, чтобы отправить фото бланка.';
  $('signin').hidden = false;
  $('signin').textContent = signedIn ? 'Сменить аккаунт' : 'Войти';
  $('signin').href = tournamentUrl(tournamentId, 'login', { returnTo: 'phone' });
}
function allowed() {
  return Boolean($('activity').value && $('team').value && !$('team').selectedOptions[0]?.disabled);
}
function available() {
  $('send').disabled = busy || blocked || !photo || !allowed();
  $('reload').disabled = busy;
  $('fields').disabled = busy;
}
function fill(select, items, empty, closed) {
  const prior = select.value;
  const saved = prior || localStorage.getItem(tournamentId + '.phone.' + select.id);
  select.replaceChildren();
  for (const item of items) {
    const option = new Option(item.blocked ? `${item.name} · заблокирована` : item.name, item.id);
    option.disabled = item.blocked === true;
    select.add(option);
  }
  const open = items.filter((item) => item.blocked !== true);
  if (!open.length) select.add(new Option(items.length ? closed : empty, '', true, true), 0);
  else if (open.some((item) => item.id === saved)) select.value = saved;
  else if (prior) {
    const prompt = new Option(
      select.id === 'team' ? 'Выберите другую команду' : 'Выберите другую игру',
      '',
      true,
      true,
    );
    prompt.disabled = true;
    select.add(prompt, 0);
    select.value = '';
  } else select.value = open[0].id;
}
async function loadChoices() {
  const tid = encodeURIComponent(tournamentId);
  const [activityItems, teamItems] = await Promise.all([
    allPages(`/tournaments/${tid}/activities`),
    allPages(`/tournaments/${tid}/teams?status=confirmed`),
  ]);
  activities.clear();
  teams.clear();
  for (const item of activityItems) activities.set(item.id, item);
  for (const item of teamItems) teams.set(item.id, item.name);
  const running = activityItems.filter((item) => item.status === 'running');
  fill($('activity'), running, 'Сейчас нет идущих игр');
  fill($('team'), teamItems, 'Подтверждённых команд нет', 'Все команды заблокированы');
  showMode();
}
function attemptLabel(code) {
  return code.replace(/^attempt-(\d+)$/, 'Попытка $1');
}
function bonusText(code) {
  return code.replace(/^x/, '×');
}
function describe(type, blankCode, taskCode) {
  if (type === 'domino') return `Доминошка ${taskCode} · ${attemptLabel(blankCode).toLowerCase()}`;
  if (type === 'crosses' || type === 'labyrinth') return `Клетка ${taskCode}`;
  return `Бланк ${bonusText(blankCode)} · задача ${taskCode}`;
}
function pick(name, value, text, label = text) {
  const element = document.createElement('label');
  element.className = 'pick';
  element.dataset.label = label;
  const input = document.createElement('input');
  input.type = 'radio';
  input.name = name;
  input.value = value;
  input.setAttribute('aria-label', label);
  const face = document.createElement('span');
  const code = document.createElement('b');
  code.textContent = text;
  face.append(code, document.createElement('small'));
  element.append(input, face);
  return element;
}
function note(element, text, disabled) {
  const input = element.querySelector('input');
  input.disabled = disabled;
  if (disabled) input.checked = false;
  element.querySelector('small').textContent = text;
  input.setAttribute('aria-label', element.dataset.label + (text ? ', ' + text : ''));
}
function choose(select, codes, placeholder, text = (code) => code) {
  const first = new Option(placeholder, '', true, true);
  first.disabled = true;
  select.replaceChildren(first, ...codes.map((code) => new Option(text(code), code)));
}
function buildChoices(activity) {
  if (built?.id === activity.id) return;
  built = activity;
  if (activity.type === 'domino') {
    $('attempts').replaceChildren(...activity.blankCodes.map((code) => pick('attempt', code, attemptLabel(code))));
    $('tile').replaceChildren(...activity.taskCodes.map((code) => new Option(code, code)));
  } else if (activity.type === 'crosses' || activity.type === 'labyrinth') {
    const codes = activity.taskCodes;
    const letters = [...new Set(codes.map((code) => code[0]))];
    const numbers = [...new Set(codes.map((code) => code.slice(1)))];
    const lettersOnTop = activity.type === 'labyrinth';
    const [rows, columns] = lettersOnTop ? [numbers, letters] : [letters, numbers];
    const code = (row, column) => (lettersOnTop ? column + row : row + column);
    const axis = (text) => {
      const element = document.createElement('span');
      element.className = 'axis';
      element.textContent = text;
      return element;
    };
    $('board').replaceChildren(
      axis(''),
      ...columns.map(axis),
      ...rows.flatMap((row) => [
        axis(row),
        ...columns.map((column) => pick('cell', code(row, column), code(row, column), 'Клетка ' + code(row, column))),
      ]),
    );
  } else {
    choose($('bonus-blank'), activity.blankCodes, 'Выберите бланк', bonusText);
    choose($('bonus-task'), activity.taskCodes, 'Выберите задачу');
  }
}
function liveSheets() {
  return mySheets.filter(
    (sheet) =>
      sheet.activityId === $('activity').value &&
      sheet.teamId === $('team').value &&
      (sheet.state === 'submitted' || (sheet.state === 'awaiting-photo' && sent.has(sheet.id))),
  );
}
function markDone() {
  const live = liveSheets();
  if (mode === 'crosses')
    for (const element of $('board').querySelectorAll('.pick')) {
      const done = live.some((sheet) => sheet.taskCode === element.querySelector('input').value);
      note(element, done ? 'сдана' : '', done);
    }
  if (mode === 'domino') {
    const attemptsOf = (tile) =>
      live
        .filter((sheet) => sheet.taskCode === tile)
        .map((sheet) => sheet.blankCode)
        .sort();
    const limit = (tile) => (tile === '0-0' ? 1 : 2);
    for (const option of $('tile').options) {
      const attempts = attemptsOf(option.value);
      const full = attempts.length >= limit(option.value);
      option.disabled = full;
      option.textContent =
        option.value +
        (full
          ? limit(option.value) === 1
            ? ' · сдана'
            : ' · сданы обе попытки'
          : attempts.length
            ? ' · сдана ' + attemptLabel(attempts[0]).toLowerCase()
            : '');
    }
    if ($('tile').selectedOptions[0]?.disabled) {
      const open = [...$('tile').options].find((option) => !option.disabled);
      if (open) $('tile').value = open.value;
    }
    const tile = $('tile').value;
    const attempts = attemptsOf(tile);
    for (const element of $('attempts').querySelectorAll('.pick')) {
      const code = element.querySelector('input').value;
      const done = attempts.includes(code);
      const missing = !done && code !== 'attempt-1' && limit(tile) === 1;
      note(element, done ? 'сдана' : missing ? `у ${tile} одна попытка` : '', done || missing);
    }
    if (!$('attempts').querySelector('input:checked')) {
      const first = $('attempts').querySelector('input:not([disabled])');
      if (first) first.checked = true;
    }
  }
  if (mode === 'bonuses') {
    for (const [select, field, mark] of [
      [$('bonus-blank'), 'blankCode', ' · сдан'],
      [$('bonus-task'), 'taskCode', ' · сдана'],
    ]) {
      for (const option of [...select.options].slice(1)) {
        const done = live.some((sheet) => sheet[field] === option.value);
        option.disabled = done;
        option.textContent = (field === 'blankCode' ? bonusText(option.value) : option.value) + (done ? mark : '');
      }
      if (select.selectedOptions[0]?.disabled) select.selectedIndex = 0;
    }
  }
}
function showMode() {
  const activity = activities.get($('activity').value);
  mode = activity?.type === 'labyrinth' ? 'crosses' : (activity?.type ?? 'bonuses');
  for (const name of ['bonuses', 'domino', 'crosses']) {
    $('mode-' + name).hidden = !activity || name !== mode;
    $('mode-' + name).disabled = !activity || name !== mode;
  }
  if (activity) buildChoices(activity);
  else return;
  markDone();
}
function chosenCodes() {
  const form = $('sheet').elements;
  if (mode === 'domino') return { blankCode: form.attempt.value, taskCode: $('tile').value };
  if (mode === 'crosses')
    return { blankCode: activities.get($('activity').value)?.blankCodes[0], taskCode: form.cell.value };
  return { blankCode: $('bonus-blank').value, taskCode: $('bonus-task').value };
}
function clearCodes() {
  $('bonus-blank').selectedIndex = 0;
  $('bonus-task').selectedIndex = 0;
  for (const input of $('sheet').querySelectorAll('.pick input')) input.checked = false;
}
async function loadSheets() {
  mySheets = (await call(`/tournaments/${encodeURIComponent(tournamentId)}/sheets/mine?limit=100`)).items;
  await checkDelivery();
  renderSheets();
  markDone();
}
async function checkDelivery() {
  stalled.clear();
  const waiting = mySheets.filter((sheet) => sheet.state === 'awaiting-photo' && sent.has(sheet.id));
  await Promise.all(
    waiting.map(async ({ id }) => {
      for (const url of intakeUrls) {
        const photo = await fetch(`${url}/sheets/${encodeURIComponent(id)}/photo`, {
          headers: { Authorization: 'Bearer ' + sent.get(id) },
          signal: AbortSignal.timeout(CONNECT_MS),
        })
          .then(async (response) => (response.ok ? savedPhoto(await response.json(), id) : null))
          .catch(() => null);
        if (!photo) continue;
        if (photo.state === 'stalled') stalled.add(id);
        return;
      }
    }),
  );
}
function renderSheets() {
  const filter = $('all-sheets');
  const hasSelection = allowed();
  filter.closest('label').hidden = !hasSelection;
  const all = !hasSelection || filter.checked;
  const shown = all
    ? mySheets
    : mySheets.filter((sheet) => sheet.activityId === $('activity').value && sheet.teamId === $('team').value);
  $('sheets').replaceChildren();
  for (const sheet of shown) {
    const item = document.createElement('li');
    const codes = document.createElement('div');
    codes.className = 'codes';
    const activity = activities.get(sheet.activityId);
    codes.textContent = describe(activity?.type, sheet.blankCode, sheet.taskCode);
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `${teams.get(sheet.teamId) ?? 'Команда'} · ${activity?.name ?? 'Игра'}`;
    const state = document.createElement('div');
    state.className = 'state ' + sheet.state;
    state.textContent = STATES[sheet.state](sheet);
    item.append(codes, ...(all ? [meta] : []), state);
    $('sheets').append(item);
  }
  if (mySheets.length === 100) $('list-message').textContent = 'Показаны только последние 100 бланков.';
  if (!shown.length)
    $('sheets').textContent = all ? 'Вы ещё не сдавали бланки.' : 'По этой игре и команде вы ещё не сдавали бланки.';
}

function readCode(data) {
  let values;
  try {
    values = JSON.parse(data);
  } catch {
    return null;
  }
  if (!Array.isArray(values) || values.length !== 7 || values[0] !== 'sap1') return null;
  const [, tournament, activityId, teamId, blankCode, taskCode, number] = values;
  if (tournament !== tournamentId)
    throw new Problem('Этот бланк относится к другому турниру. Проверьте турнир или переснимите бланк.');
  const item = activities.get(activityId);
  if (!item || item.status !== 'running')
    throw new Problem('Эта игра сейчас не идёт. Проверьте бланк или обновите список.');
  if (![...$('team').options].some((o) => o.value === teamId && !o.disabled && o.value))
    throw new Problem('Команда на бланке не допущена к игре. Обратитесь к организатору.');
  const bonus = item.type === 'bonuses',
    domino = item.type === 'domino';
  const expectedBlank = item.blankCodes[bonus ? number - 1 : domino && number > 1 ? number % 2 : 0];
  const expectedTask = bonus ? null : item.taskCodes[domino ? Math.floor(number / 2) : number - 1];
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !expectedBlank ||
    blankCode !== expectedBlank ||
    taskCode !== expectedTask
  )
    throw new Problem('Данные QR-кода не совпадают с бланками игры. Проверьте бланк.');
  return { activityId, teamId, blankCode, taskCode, number };
}
function rememberChoice() {
  for (const id of ['activity', 'team']) {
    if ($(id).value) localStorage.setItem(tournamentId + '.phone.' + id, $(id).value);
  }
}
function applyCode() {
  const { activityId, teamId, blankCode, taskCode, number } = selected;
  const sameBonus = mode === 'bonuses' && matchesCode();
  const task = sameBonus ? $('bonus-task').value : '';
  $('activity').value = activityId;
  $('team').value = teamId;
  showMode();
  clearCodes();
  if (mode === 'bonuses') {
    $('bonus-blank').value = blankCode;
    $('bonus-task').value = task;
  } else if (mode === 'domino') {
    $('tile').value = taskCode;
    markDone();
    $('sheet').elements.attempt.value = blankCode;
  } else {
    $('sheet').elements.cell.value = taskCode;
  }
  markDone();
  renderSheets();
  const chosen = chosenCodes();
  if (chosen.blankCode !== blankCode || (taskCode !== null && chosen.taskCode !== taskCode))
    throw new Problem('Этот бланк уже занят или сдан. Проверьте список отправленных бланков.');
  rememberChoice();
  say(
    'scan',
    'Бланк №' +
      number +
      ' · ' +
      teams.get(teamId) +
      (mode === 'bonuses' ? '. Выберите задачу.' : ' · ' + describe(mode, blankCode, taskCode)),
    'ok',
  );
}
function matchesCode() {
  if (!selected) return true;
  const chosen = chosenCodes();
  return (
    selected.activityId === $('activity').value &&
    selected.teamId === $('team').value &&
    chosen.blankCode === selected.blankCode &&
    (selected.taskCode === null || selected.taskCode === chosen.taskCode)
  );
}
function scanPhoto() {
  blocked = false;
  selected = null;
  if (photo.code) {
    try {
      selected = readCode(photo.code);
      if (selected) {
        applyCode();
        return;
      }
    } catch (error) {
      blocked = true;
      say('scan', error instanceof Problem ? error.message : 'Не удалось проверить код. Переснимите бланк.', 'error');
      return;
    }
  }
  say('scan', 'QR-код не прочитан. Выберите игру, команду и бланк вручную или переснимите фото.');
}
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
    } catch {
      throw new Problem('Не получилось открыть фото. Снимите бланк камерой ещё раз.');
    }
    const scale = Math.min(1, MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.round(image.naturalWidth * scale);
    const height = Math.round(image.naturalHeight * scale);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, width, height);
    const reader = await codeReader;
    let code = null;
    if (reader) {
      const { data } = context.getImageData(0, 0, width, height);
      try {
        code = reader(data, width, height, { inversionAttempts: 'dontInvert' })?.data;
      } catch {
        code = null;
      }
    }
    for (const quality of QUALITIES) {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && blob.size <= MAX_BYTES) return { blob, code };
    }
    throw new Problem(TEXT.TOO_LARGE);
  } finally {
    URL.revokeObjectURL(url);
  }
}
function clearPhoto() {
  if (photo) URL.revokeObjectURL($('preview-image').src);
  photo = null;
  blocked = false;
  selected = null;
  $('hint').hidden = false;
  $('photo').value = '';
  $('preview').hidden = true;
  $('camera-text').textContent = 'Сфотографировать бланк';
}
function sheetKey() {
  const { blankCode, taskCode } = chosenCodes();
  return [$('activity').value, $('team').value, blankCode, taskCode].join('\n');
}

function guard(messageId, action) {
  return async (event) => {
    event?.preventDefault();
    if (busy) return;
    busy = true;
    available();
    say(messageId, '');
    try {
      await action();
    } catch (error) {
      say(messageId, error instanceof Problem ? error.message : TEXT.unknown, 'error');
    } finally {
      busy = false;
      available();
    }
  };
}
$('photo').onchange = guard('sheet-message', async () => {
  const file = $('photo').files[0];
  if (!file) return;
  clearPhoto();
  $('camera-text').textContent = 'Читаем бланк…';
  try {
    photo = await shrink(file);
    $('preview-image').src = URL.createObjectURL(photo.blob);
    $('preview').hidden = false;
    $('hint').hidden = true;
    $('camera-text').textContent = 'Переснять';
    scanPhoto();
  } catch (error) {
    clearPhoto();
    throw error;
  }
});
$('discard').onclick = () => {
  clearPhoto();
  say('sheet-message', '');
  available();
  $('photo').focus();
};
$('sheet').addEventListener('change', (event) => {
  if (event.target === $('photo') || busy) return;
  if (selected && !matchesCode()) {
    blocked = true;
    say('scan', 'Выбор не совпадает с QR-кодом. Верните данные с бланка или снимите другое фото.', 'error');
  } else if (selected && blocked) scanPhoto();
  available();
});
for (const id of ['activity', 'team']) {
  $(id).onchange = () => {
    rememberChoice();
    say('sheet-message', '');
    showMode();
    renderSheets();
  };
}
$('all-sheets').onchange = renderSheets;
$('tile').onchange = () => {
  for (const input of $('attempts').querySelectorAll('input')) input.checked = false;
  markDone();
};

$('sheet').onsubmit = guard('sheet-message', async () => {
  if (blocked || !matchesCode()) throw new Problem('Сверьте поля с бланком или переснимите фото.');
  if (!$('activity').value) throw new Problem('Выберите игру, которая уже началась.');
  if (!$('team').value) throw new Problem('Выберите команду.');
  const codes = chosenCodes();
  if (mode === 'domino' && !codes.blankCode) throw new Problem('Выберите попытку: 1 или 2.');
  if (mode === 'crosses' && !codes.taskCode) throw new Problem('Выберите клетку на поле.');
  if (mode === 'bonuses' && !codes.blankCode) throw new Problem('Выберите бланк бонуса.');
  if (mode === 'bonuses' && !codes.taskCode) throw new Problem('Выберите задачу.');
  if (!photo) throw new Problem('Сначала сфотографируйте бланк.');
  const key = sheetKey();
  if (pending?.key !== key || Date.parse(pending.sheet.expiresAt) <= Date.now()) {
    say('sheet-message', 'Бронируем бланк…');
    const granted = await call(
      `/tournaments/${encodeURIComponent(tournamentId)}/activities/${encodeURIComponent($('activity').value)}/sheets`,
      'POST',
      { teamId: $('team').value, ...codes },
    ).catch(async (error) => {
      if (error.code === 'ACTIVITY_NOT_RUNNING') await loadChoices().catch(() => {});
      if (error.code === 'BLANK_TAKEN') await loadSheets().catch(() => {});
      if (error.code === 'BLANK_TAKEN' && mode !== 'bonuses' && TAKEN[codes.blankCode])
        throw new Problem(TAKEN[codes.blankCode], error.code);
      throw error;
    });
    pending = { key, ...granted };
  }
  say('sheet-message', 'Отправляем фото…');
  const { saved, status, code } = await upload(pending);
  if (!saved) {
    if (status === 401 || status === 404) pending = null;
    throw problem(status, code);
  }
  sent.set(pending.sheet.id, pending.ticket);
  const sheet = pending.sheet;
  const done = `${describe(mode, sheet.blankCode, sheet.taskCode)} · фото отправлено`;
  pending = null;
  clearCodes();
  clearPhoto();
  say('sheet-message', done, 'ok');
  await loadSheets().catch(() => {});
});

$('reload').onclick = guard('list-message', async () => {
  await loadChoices();
  await loadSheets();
  if (photo?.code && (!selected || !blocked || matchesCode())) scanPhoto();
});
$('retry').onclick = () => location.reload();
async function start() {
  $('header').innerHTML = topbar(tournamentId, null);
  try {
    intakeUrls = (await getContext()).intakeUrls;
    await restoreSession();
    const viewer = await api(path + '/viewer');
    $('header').innerHTML = topbar(tournamentId, viewer.userId);
    if (!viewer.roles.includes('representative')) {
      deny(viewer.userId);
      return;
    }
    $('tournament').textContent = (await api(path)).name;
    await loadChoices();
    await loadSheets();
    $('notice').hidden = true;
    $('work').hidden = false;
    available();
  } catch (error) {
    if (error.status === 401 || error.code === 'UNAUTHENTICATED') {
      deny(null);
      return;
    }
    if (error.code === 'FORBIDDEN') {
      deny(true);
      return;
    }
    $('access').textContent = 'Не удалось открыть список бланков. Проверьте подключение и повторите попытку.';
    $('retry').hidden = false;
  }
}
start();
