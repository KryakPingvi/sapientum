import { api, escape, gameMark, gameNames, gameStatuses, icon } from './common.js';
import { printOptions, preparePrint } from './print.js';

const errors = {
  INVALID_INPUT: 'Проверьте значения полей и попробуйте ещё раз.',
  UNAUTHENTICATED: 'Войдите снова и откройте подготовку.',
  FORBIDDEN: 'Недостаточно прав. Обновите страницу, чтобы проверить свои роли.',
  NOT_FOUND: 'Игра недоступна. Обновите список игр.',
  TOURNAMENT_NOT_FOUND: 'Турнир недоступен. Вернитесь к списку турниров.',
  TOURNAMENT_FINISHED: 'Турнир завершён. Создать игру уже нельзя.',
  TOURNAMENT_NOT_STARTED: 'Запустить игру можно только во время турнира.',
  VERSION_CONFLICT: 'Другой составитель изменил задачу. Обновите задачи и сверьте изменения.',
  BANK_TASK_IN_USE: 'Одну из задач уже использовали. Ничего не добавлено. Откройте банк заново.',
  BANK_TASK_NOT_FOUND: 'Задача больше не доступна. Откройте банк заново.',
  TASK_NOT_FOUND: 'Ячейка не найдена. Обновите задачи.',
  TASKS_INCOMPLETE: 'Заполните все задачи и ответы.',
  INVALID_TRANSITION: 'Статус игры изменился. Обновите задачи.',
  NOT_DRAFT: 'Игра больше не в черновике. Обновите задачи.',
  ACTIVITY_NOT_PRINTABLE: 'Печатать можно только во время игры или после её планирования, до завершения.',
  TEAM_NOT_ELIGIBLE: 'Команда больше не участвует. Выберите другую команду.',
  NO_PLAYING_TEAMS: 'В турнире пока нет подтверждённых команд без блокировки.',
};

const encode = encodeURIComponent;
const filled = (task) => task.statement !== null;
const bonusName = (bonus) => (bonus.operation === 'add' ? '+' : '×') + bonus.value;
const message = (error) =>
  errors[error.code] ||
  error.userMessage ||
  (error.status !== undefined && error.message) ||
  'Не удалось выполнить действие. Попробуйте ещё раз.';
const typeLabel = (game) =>
  game.name.toLowerCase().includes(gameNames[game.type].toLowerCase()) ? '' : gameNames[game.type] + ' · ';
const plural = new Intl.PluralRules('ru');
const amount = (n, one, few, many) => n + ' ' + { one, few, many }[plural.select(n)];

function problem(userMessage) {
  throw Object.assign(new Error(userMessage), { userMessage });
}

function download(data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `Задачи ${data.name.slice(0, 100).replace(/[<>:"/\\|?*]/g, '_')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

async function finishMessage(base, id) {
  let after = '';
  try {
    do {
      const page = await api(`${base}/reviews/pending?limit=100${after}`);
      const waiting = page.items.find((entry) => entry.activityId === id)?.waiting;
      if (waiting)
        return `Осталось проверить ${amount(waiting, 'бланк', 'бланка', 'бланков')}. Жюри сможет продолжить проверку позже. Очки и рейтинг могут измениться.`;
      after = page.nextCursor ? '&after=' + encode(page.nextCursor) : '';
    } while (after);
    return 'Непроверенных бланков нет.';
  } catch {
    return 'Не удалось узнать, сколько бланков ещё не проверено. После проверки рейтинг может измениться.';
  }
}

function taskFields(task) {
  return `<label>Формулировка<textarea rows="6" name="statement" required maxlength="4000">${escape(task.statement ?? '')}</textarea></label>
    <label>Ответ<textarea rows="2" name="answer" required maxlength="1000">${escape(task.answer ?? '')}</textarea></label>`;
}

function bonusFields(form, bonuses) {
  const rows = form.querySelector('.prep-bonuses');
  const add = form.querySelector('[data-add]');
  function update() {
    add.disabled = rows.childElementCount >= 20;
    for (const button of rows.querySelectorAll('button')) button.disabled = rows.childElementCount === 1;
  }
  function append({ operation, value, count }) {
    const row = document.createElement('div');
    row.className = 'prep-bonus';
    row.innerHTML = `<label>Действие<select name="operation"><option value="add">+</option><option value="multiply">×</option></select></label>
      <label>Число<input type="number" inputmode="numeric" name="value" min="1" max="100" required></label>
      <label>Карточек<input type="number" inputmode="numeric" name="count" min="1" max="100" required></label>
      <button type="button" class="link">Убрать</button>`;
    row.querySelector('select').value = operation;
    row.querySelector('[name=value]').value = value;
    row.querySelector('[name=count]').value = count;
    row.querySelector('button').onclick = () => {
      row.remove();
      update();
      add.focus();
    };
    rows.append(row);
    update();
    return row;
  }
  bonuses.forEach(append);
  add.onclick = () => append({ operation: 'add', value: '', count: 1 }).querySelector('[name=value]').focus();
}

function readBonuses(form) {
  const bonuses = Array.from(form.querySelectorAll('.prep-bonus'), (row) => ({
    operation: row.querySelector('select').value,
    value: Number(row.querySelector('[name=value]').value),
    count: Number(row.querySelector('[name=count]').value),
  }));
  if (new Set(bonuses.map(bonusName)).size !== bonuses.length)
    problem('Бонусы повторяются. Оставьте для каждого вида одну строку и укажите число карточек.');
  return bonuses;
}

function chooseTasks(form, items, tasks) {
  const query = form.querySelector('[type=search]');
  const choices = form.querySelector('.prep-choices');
  const submit = form.querySelector('[type=submit]');
  const fill = form.querySelector('[data-fill]');
  const clear = form.querySelector('[data-clear]');
  const none = form.querySelector('[data-none]');
  const empty = tasks.filter((task) => !filled(task)).map((task) => task.code);
  const options = tasks
    .map(
      (task) => `<option value="${escape(task.code)}">${escape(task.code)}${filled(task) ? ' · замена' : ''}</option>`,
    )
    .join('');
  choices.innerHTML = items
    .map(
      (item, index) => `<div class="prep-choice">
    <div id="prep-bank-${index}"><p>${escape(item.statement)}</p><p class="note">Ответ · ${escape(item.answer)}</p></div>
    <select aria-label="Ячейка для задачи ${index + 1}" aria-describedby="prep-bank-${index}" name="code"><option value="">В ячейку</option>${options}</select>
    </div>`,
    )
    .join('');
  const selects = [...choices.querySelectorAll('select')];
  query.onkeydown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      selects.find((select) => !select.parentElement.hidden)?.focus();
    }
  };
  function update() {
    const codes = new Set(selects.map((select) => select.value).filter(Boolean));
    const selected = form.querySelector('[type=checkbox]').checked;
    const search = query.value.toLowerCase().trim();
    let matches = 0;
    for (const [i, select] of selects.entries()) {
      const row = select.parentElement;
      const item = items[i];
      row.hidden = (selected && !select.value) || !`${item.statement} ${item.answer}`.toLowerCase().includes(search);
      if (!row.hidden) matches++;
      row.classList.toggle('prep-selected', Boolean(select.value));
      for (const option of select.options) {
        const taken = option.value !== select.value && codes.has(option.value);
        if (option.disabled !== taken) option.disabled = taken;
      }
    }
    none.hidden = matches > 0;
    submit.disabled = clear.disabled = !codes.size;
    submit.textContent = codes.size ? `Импортировать (${codes.size})` : 'Импортировать';
    fill.disabled =
      !empty.some((code) => !codes.has(code)) ||
      !selects.some((select) => !select.parentElement.hidden && !select.value);
  }
  fill.onclick = () => {
    const remaining = empty.filter((code) => !selects.some((select) => select.value === code));
    for (const select of selects) {
      if (!remaining.length) break;
      if (!select.value && !select.parentElement.hidden) select.value = remaining.shift();
    }
    update();
  };
  clear.onclick = () => {
    selects.forEach((select) => (select.value = ''));
    form.querySelector('[type=checkbox]').checked = false;
    update();
  };
  query.oninput = update;
  form.onchange = update;
  update();
}

export async function preparation(root, ctx) {
  const organizer = ctx.roles.includes('organizer');
  const author = ctx.roles.includes('author');
  if (!organizer && !author) {
    root.textContent = 'Подготовка доступна только организатору и составителю этого турнира.';
    return;
  }
  const base = `/tournaments/${encode(ctx.id)}`;
  const collection = base + '/activities';
  const area = document.createElement('section');
  area.className = 'prep';
  area.innerHTML = `<div class="prep-main stack"></div><dialog class="prep-dialog" aria-labelledby="prep-title"></dialog>`;
  root.replaceChildren(area);
  const main = area.querySelector('.prep-main');
  const dialog = area.querySelector('dialog');
  dialog.onclose = () => {
    if (!dialog.open) dialog.replaceChildren();
  };
  const games = [];
  let cursor = null;

  async function run(scope, action, loading = 'Загружаем…') {
    if (scope.ariaBusy === 'true' || !area.isConnected) return;
    const notice = scope.querySelector('[role=status]');
    const alert = scope.querySelector('[role=alert]');
    alert.textContent = '';
    scope.ariaBusy = 'true';
    const progress = (text) => (notice.textContent = text);
    progress(loading);
    const focus = document.activeElement;
    const controls = [...scope.querySelectorAll('button:enabled, input:enabled, select:enabled, textarea:enabled')];
    controls.forEach((control) => (control.disabled = true));
    try {
      await action(progress);
    } catch (error) {
      if ([401, 403].includes(error.status)) {
        dialog.close();
        main.innerHTML =
          '<div class="panel stack"><p role="alert"></p><div><button class="plain">Обновить</button></div></div>';
        main.querySelector('[role=alert]').textContent = message(error);
        main.querySelector('button').onclick = () => ctx.refresh();
      } else {
        alert.textContent = message(error);
        alert.scrollIntoView({ block: 'nearest' });
      }
    } finally {
      progress('');
      scope.ariaBusy = 'false';
      controls.forEach((control) => (control.disabled = false));
      if (scope === main && dialog.open) {
        dialog.addEventListener(
          'close',
          () => {
            if (focus.isConnected) focus.focus({ preventScroll: true });
          },
          { once: true },
        );
      } else if (focus.isConnected && document.activeElement === document.body) focus.focus({ preventScroll: true });
    }
  }

  const feedback =
    '<div class="prep-feedback"><p class="note" role="status"></p><p class="error" role="alert"></p></div>';

  function modal(title, content, submit, save) {
    if (!area.isConnected) return;
    dialog.innerHTML = `<form class="stack">
      <h2 id="prep-title">${escape(title)}</h2>
      ${content}
      <div class="prep-footer stack">${feedback}
        <div class="actions">
          ${submit ? `<button class="primary" type="submit">${escape(submit)}</button>` : ''}
          <button type="button" class="plain" data-close>${submit ? 'Отмена' : 'Закрыть'}</button>
        </div>
      </div></form>`;
    const form = dialog.querySelector('form');
    const snapshot = () => new URLSearchParams(new FormData(form)).toString();
    let initial;
    queueMicrotask(() => {
      initial = snapshot();
    });
    const dismiss = () => {
      if (dialog.ariaBusy === 'true') return;
      if (form.dataset.edited && snapshot() !== initial && !confirm('Закрыть без сохранения изменений?')) return;
      dialog.close();
    };
    form.querySelector('[data-close]').onclick = dismiss;
    dialog.oncancel = (event) => {
      event.preventDefault();
      dismiss();
    };
    form.onsubmit = (event) => {
      event.preventDefault();
      if (!save || dialog.ariaBusy === 'true') return;
      const data = new FormData(form);
      run(
        dialog,
        async (progress) => {
          if ((await save(data, form, progress)) !== false) dialog.close();
        },
        'Выполняем…',
      );
    };
    dialog.showModal();
    dialog.scrollTop = 0;
    return form;
  }

  function create() {
    const form = modal(
      'Новая игра',
      `<label>Название<input name="name" maxlength="200" required></label>
      <label>Тип игры<select name="type">${Object.entries(gameNames)
        .map(([type, name]) => `<option value="${type}">${name}</option>`)
        .join('')}</select></label>
      <p class="note">После создания тип игры изменить нельзя.</p>`,
      'Создать игру',
      async (data) => {
        const name = data.get('name').trim();
        if (!name) problem('Введите название игры.');
        const activity = await api(collection, 'POST', { name, type: data.get('type') });
        games.unshift(activity);
        detail(activity, 'Игра создана');
      },
    );
    form.oninput = () => (form.dataset.edited = 'true');
  }

  function list(restore) {
    main.innerHTML = `<div class="spread"><h2>Подготовка игр</h2>
      <div class="actions"><button class="link" data-reload>Обновить список</button>
      ${organizer && ctx.tournament.status !== 'finished' ? '<button class="primary" data-create>Создать игру</button>' : ''}</div>
      </div>${feedback}<div class="pane prep-games"></div><div><button class="plain" data-more hidden>Ещё игры</button></div>`;
    const container = main.querySelector('.prep-games');
    const more = main.querySelector('[data-more]');
    function render() {
      container.innerHTML =
        games
          .map(
            (game, index) => `<button class="prep-game" data-index="${index}">
        ${gameMark(game.type)}
        <span class="names"><strong>${escape(game.name)}</strong>
        <small>${typeLabel(game)}${amount((game.taskCodes ?? game.tasks).length, 'задача', 'задачи', 'задач')}</small></span>
        <span class="${game.status === 'running' ? 'success' : 'note'}">${gameStatuses[game.status]}</span>
        <span class="link">Открыть задачи</span>
      </button>`,
          )
          .join('') ||
        `<p class="prep-empty">Игр пока нет. ${organizer && ctx.tournament.status !== 'finished' ? 'Создайте первую игру.' : ''}</p>`;
      more.hidden = !cursor;
    }
    container.onclick = (event) => {
      const row = event.target.closest('[data-index]');
      if (row)
        run(main, async () => {
          const activity = await api(`${collection}/${encode(games[row.dataset.index].id)}/tasks`);
          detail(activity);
        });
    };
    async function load(next) {
      const page = await api(collection + (next ? '?after=' + encode(next) : ''));
      if (!next) games.length = 0;
      const start = games.length;
      for (const game of page.items) if (!games.some((g) => g.id === game.id)) games.push(game);
      cursor = page.nextCursor;
      render();
      if (next) container.children[start]?.focus();
    }
    main.querySelector('[data-reload]').onclick = () => run(main, () => load(null));
    if (main.querySelector('[data-create]')) main.querySelector('[data-create]').onclick = create;
    more.onclick = () => run(main, () => load(cursor));
    if (!restore) return run(main, () => load(null));
    render();
    container.children[games.findIndex((game) => game.id === restore)]?.focus();
  }

  async function journal(path) {
    const entries = [];
    let after;
    async function next() {
      const page = await api(path + '/journal' + (after ? '?after=' + encode(after) : ''));
      after = page.nextCursor;
      entries.push(...page.items);
    }
    await next();
    const form = modal(
      'История статусов',
      '<ol class="prep-history"></ol><div><button type="button" data-more class="link">Показать ещё</button></div>',
    );
    if (!form) return;
    const more = form.querySelector('[data-more]');
    function render() {
      form.querySelector('ol').innerHTML =
        entries
          .map(
            (entry) => `<li>${gameStatuses[entry.from]} → ${gameStatuses[entry.to]}
        <p class="note">${escape(entry.actorId)} · ${new Date(entry.at).toLocaleString('ru-RU')}</p></li>`,
          )
          .join('') || '<li>Статус пока не менялся.</li>';
      more.hidden = !after;
    }
    more.onclick = () =>
      run(dialog, async () => {
        await next();
        render();
      });
    render();
  }

  function detail(activity, notice = '', focusCode) {
    if (!area.isConnected) return;
    const { id, name, status, type, tasks, bonuses } = activity;
    const path = `${collection}/${encode(id)}`;
    const count = tasks.filter(filled).length;
    const editable = author && status === 'draft';
    const printable = ['planned', 'running'].includes(status);
    const canStart = organizer && status === 'planned' && ctx.tournament.status === 'started';
    const row = games.find((game) => game.id === id);
    row.status = status;
    main.innerHTML = `<div class="spread">
      <button class="link" data-act="back">${icon('back')}Все игры</button>
      <div class="actions"><button class="link" data-act="reload">Обновить задачи</button>
      <button class="link" data-act="journal">История статусов</button>
      <a class="link" href="/results?tournament=${encode(ctx.id)}&amp;activity=${encode(id)}">Результаты</a></div>
      </div>
      <div class="panel stack">
        <div class="spread"><div class="prep-title">${gameMark(type)}<div>
          <h2 tabindex="-1">${escape(name)}</h2><p class="note">${typeLabel(activity)}${gameStatuses[status]}</p>
        </div></div>
        <div class="actions">
          ${editable && count === tasks.length ? '<button class="primary" data-act="planned">Запланировать</button>' : ''}
          ${author && status === 'planned' ? '<button class="plain" data-act="draft">Вернуть в черновик</button>' : ''}
          ${canStart ? '<button class="primary" data-act="running">Запустить игру</button>' : ''}
          ${organizer && status === 'running' ? '<button class="danger" data-act="finished">Завершить игру</button>' : ''}
        </div></div>
        ${editable && count < tasks.length ? '<p class="note">Чтобы запланировать игру, заполните все задачи и ответы.</p>' : ''}
        ${!author && status === 'draft' ? '<p class="note">Подготовку задач и планирование игры ведёт составитель.</p>' : ''}
        ${organizer && status === 'planned' && !canStart ? '<p class="note">Запустить игру можно только во время турнира.</p>' : ''}
        ${
          bonuses
            ? `<div class="spread prep-rule"><div><strong>Карточки бонусов</strong><p class="note">${bonuses.map((b) => `${bonusName(b)} (${b.count} шт.)`).join(' · ')}</p></div>
          ${editable ? '<button class="link" data-act="bonuses">Настроить бонусы</button>' : ''}</div>`
            : ''
        }
        ${
          printable
            ? `<div class="actions prep-rule">
          ${author ? '<button class="plain" data-act="printTasks">Печать заданий</button>' : ''}
          ${organizer ? '<button class="plain" data-act="printBlanks">Печать бланков</button>' : ''}
        </div>`
            : ''
        }
      </div>${feedback}
      <div class="pane">
        <div class="sect"><h3>Задачи · ${count} из ${tasks.length}</h3>
          <div class="actions">
            ${author ? '<button class="link" data-act="export">Скачать JSON с ответами</button>' : ''}
            ${
              editable
                ? `<button class="plain" data-act="swap">Поменять местами</button>
              <button class="${count === tasks.length ? 'plain' : 'primary'}" data-act="bank">Банк задач</button>`
                : ''
            }
          </div>
        </div>
        <div class="prep-tasks">${tasks
          .map(
            (task, index) => `<div class="prep-task">
          <strong>${escape(task.code)}</strong>
          <div>${filled(task) ? `<p>${escape(task.statement)}</p><p class="note">Ответ · ${escape(task.answer)}</p>` : '<p class="note">Пустая ячейка</p>'}</div>
          ${editable ? `<button class="link" data-edit="${index}" aria-label="${filled(task) ? 'Изменить' : 'Заполнить'} задачу ${escape(task.code)}">${filled(task) ? 'Изменить' : 'Заполнить'}</button>` : ''}
        </div>`,
          )
          .join('')}</div>
      </div>`;
    main.querySelector('[role=status]').textContent = notice;
    const focus = focusCode
      ? main.querySelector(`[data-edit="${tasks.findIndex((t) => t.code === focusCode)}"]`)
      : main.querySelector('h2');
    function focusDetail() {
      focus?.focus({ preventScroll: true });
      if (focusCode) focus?.scrollIntoView({ block: 'nearest' });
      else main.scrollIntoView({ block: 'start' });
    }
    if (dialog.open) dialog.addEventListener('close', focusDetail, { once: true });
    else focusDetail();

    function replaceTasks(changed, info) {
      const next = tasks.map((task) => changed.find((t) => t.code === task.code) ?? task);
      detail({ ...activity, tasks: next }, info, changed[0].code);
    }
    function edit(task) {
      const form = modal(`Задача ${task.code}`, taskFields(task), 'Сохранить задачу', async (data) => {
        const statement = data.get('statement').trim();
        const answer = data.get('answer').trim();
        if (!statement || !answer) problem('Введите формулировку и ответ.');
        const changed = await api(path + '/tasks/' + encode(task.code), 'PUT', {
          statement,
          answer,
          expectedVersion: task.version,
        });
        replaceTasks([changed], `Задача ${task.code} сохранена`);
      });
      form.oninput = () => (form.dataset.edited = 'true');
    }
    function swap() {
      const options = tasks
        .map(
          (task) =>
            `<option value="${escape(task.code)}">${escape(task.code)}${filled(task) ? '' : ' · пусто'}</option>`,
        )
        .join('');
      const form = modal(
        'Поменять задачи местами',
        `<label>Первая ячейка<select name="first">${options}</select></label>
        <label>Вторая ячейка<select name="second">${options}</select></label>
        <p class="note">Формулировки и ответы поменяются местами. Коды ячеек сохранятся.</p>`,
        'Поменять местами',
        async (data) => {
          const first = data.get('first');
          const second = data.get('second');
          if (first === second) problem('Выберите две разные ячейки.');
          const version = (code) => tasks.find((task) => task.code === code).version;
          const changed = await api(path + '/swap', 'POST', {
            first,
            second,
            firstVersion: version(first),
            secondVersion: version(second),
          });
          replaceTasks(changed, `Задачи ${first} и ${second} поменялись местами`);
        },
      );
      form.elements.second.selectedIndex = 1;
    }
    function configure() {
      const form = modal(
        'Карточки бонусов',
        `<p class="note">До 20 видов бонусов. Число и количество карточек от 1 до 100.</p>
        <div class="prep-bonuses"></div><div><button type="button" class="link" data-add>Добавить вид</button></div>`,
        'Сохранить набор',
        async (_, form) => {
          const next = await api(path + '/bonuses', 'PUT', { bonuses: readBonuses(form) });
          detail(next, 'Набор бонусов сохранён');
        },
      );
      bonusFields(form, bonuses);
      form.onclick = (event) => {
        if (event.target.matches('.link')) form.dataset.edited = 'true';
      };
      form.oninput = () => (form.dataset.edited = 'true');
    }
    async function bank() {
      const { items } = await api(path + '/bank');
      if (!items.length)
        return modal('Банк задач', '<p>Все задачи банка уже использованы. Заполните ячейки вручную.</p>');
      const form = modal(
        'Банк задач',
        `
        <p class="note">Укажите ячейку у каждой нужной задачи или заполните свободные ячейки из списка. Проверьте выбор перед импортом.</p>
        <label>Поиск по задаче или ответу<input type="search"></label>
        <div class="actions">
          <button type="button" class="plain" data-fill>Заполнить пустые</button>
          <button type="button" class="link" data-clear>Сбросить выбор</button>
          <label class="prep-checked"><input type="checkbox">Только выбранные</label>
        </div>
        <div class="prep-choices"></div>
        <p class="note" data-none hidden>Задачи не найдены. Измените условия поиска.</p>`,
        'Импортировать',
        async (data) => {
          const selected = [];
          const replaced = [];
          for (const [i, code] of data.getAll('code').entries()) {
            if (!code) continue;
            const task = tasks.find((task) => task.code === code);
            if (filled(task)) replaced.push(task.code);
            selected.push({ code, bankTaskId: items[i].id, expectedVersion: task.version });
          }
          if (!selected.length) problem('Выберите ячейки для импорта.');
          if (replaced.length && !confirm(`Заменить задачи и ответы в ячейках ${replaced.join(', ')}?`)) return false;
          const next = await api(path + '/import', 'POST', { items: selected });
          detail(next, `Импорт завершён · ${amount(selected.length, 'задача', 'задачи', 'задач')}`);
        },
      );
      if (form) chooseTasks(form, items, tasks);
    }
    async function transition(to) {
      const descriptions = {
        planned: 'После планирования задачи и бонусы можно менять только при возврате в черновик.',
        draft: 'Если задачи или бонусы изменятся, задания и бланки нужно будет напечатать заново.',
        running: 'Начнётся приём бланков. Вернуть игру в черновик уже нельзя.',
        finished: 'Приём новых бланков закроется. Возобновить игру нельзя.',
      };
      const labels = {
        planned: 'Запланировать',
        draft: 'Вернуть в черновик',
        running: 'Запустить игру',
        finished: 'Завершить игру',
      };
      const extra = to === 'finished' ? await finishMessage(base, id) : '';
      modal(
        `${labels[to]}?`,
        `<strong>${escape(name)}</strong><p>${descriptions[to]}</p>${extra ? `<p>${escape(extra)}</p>` : ''}`,
        labels[to],
        async () => {
          const result = await api(path + '/status', 'POST', { status: to });
          detail({ ...activity, status: result.status });
        },
      );
    }
    async function print(kind) {
      const fields = await printOptions(base, kind);
      modal(
        kind === 'tasks' ? 'Печать заданий' : 'Печать бланков',
        fields,
        'Подготовить листы',
        async (data, _, progress) => {
          await preparePrint(area, path, kind, data, progress);
        },
      );
    }
    const actions = {
      back: () => list(id),
      reload: async () => detail(await api(path + '/tasks'), 'Задачи обновлены'),
      journal: () => journal(path),
      export: async () => download(await api(path + '/export')),
      bank,
      swap,
      bonuses: configure,
      printTasks: () => print('tasks'),
      printBlanks: () => print('blanks'),
    };
    for (const button of main.querySelectorAll('[data-act]')) {
      const key = button.dataset.act;
      button.onclick = () => run(main, actions[key] ?? (() => transition(key)));
    }
    for (const button of main.querySelectorAll('[data-edit]')) button.onclick = () => edit(tasks[button.dataset.edit]);
  }
  await list();
}
