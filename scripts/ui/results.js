import { api, escape, gameNames, gameStatuses } from './common.js';
import { identity } from './overview.js';

const points = (value) => (value < 0 ? '−' + Math.abs(value) : String(value));
function gameLabel(game) {
  const name = gameNames[game.type];
  return game.name.toLowerCase().includes(name.toLowerCase()) ? game.name : game.name + ' · ' + name;
}

function standings(table, games, game, url) {
  const totals = !game;
  const rating = game && table.status === 'finished';
  const names = new Map(games.map((g) => [g.id, g.name]));
  const columns = totals ? (table.items[0]?.activities.map((a) => a.activityId) ?? []) : table.taskCodes;
  if (!games.length)
    return '<div class="blank"><h3>Пока нет игр</h3><p>Таблицы появятся, когда организатор добавит игры.</p></div>';
  if (!table.items.length) return '<div class="blank">Пока нет команд, допущенных к игре.</div>';
  if (!columns.length)
    return '<div class="blank"><h3>Завершённых игр пока нет</h3><p>Выберите игру, чтобы увидеть текущие очки команд.</p></div>';
  const labels = columns.map((key) => escape(totals ? names.get(key) || key : key));
  const headings = labels.map((label, i) =>
    totals
      ? `<th scope="col" class="part" aria-label="${label}"><span class="full">${label}</span><span class="brief">${i + 1}</span></th>`
      : `<th scope="col" class="task">${label}</th>`,
  );
  const rows = table.items.map((team) => {
    const values = totals
      ? new Map(team.activities.map((a) => [a.activityId, a.rating]))
      : new Map(team.tasks.map((t) => [t.taskCode, t.points]));
    const cells = columns.map(
      (key) => `<td class="${totals ? 'part' : 'task'}">${values.has(key) ? points(values.get(key)) : ''}</td>`,
    );
    const profile = url('team', { team: team.teamId, from: 'results', activity: game?.id });
    const name =
      game && ['crosses', 'labyrinth'].includes(game.type)
        ? `<button type="button" class="profile-link">${identity(team)}</button>`
        : `<a class="profile-link" href="${profile}">${identity(team)}</a>`;
    return `<tr data-team="${escape(team.teamId)}">
      <td class="rank">${team.place}</td>
      <th scope="row" class="entry">${name}</th>
      <td class="score">${points(totals ? team.rating : team.points)}</td>
      ${rating ? `<td>${team.rating}</td>` : ''}${cells.join('')}
    </tr>`;
  });
  return `<div class="scores-wrap" tabindex="0" role="region" aria-label="Результаты команд">
    <table class="scores ${totals ? 'totals' : 'detail'}">
      <thead><tr>
        <th scope="col" class="rank" aria-label="Место"><span class="full">Место</span><span class="brief">№</span></th>
        <th scope="col" class="entry">Команда</th>
        <th scope="col" class="score">${totals ? 'Сумма' : 'Очки'}</th>
        ${rating ? '<th scope="col">Рейтинг</th>' : ''}${headings.join('')}
      </tr></thead>
      <tbody>${rows.join('')}</tbody>
    </table></div>
    ${totals ? `<p class="brief profile-note note">${labels.map((label, i) => `${i + 1}. ${label}`).join(' · ')}</p>` : ''}`;
}

function drawBoard(table, team) {
  const letters = [...new Set(table.taskCodes.map((code) => code[0]))];
  const numbers = [...new Set(table.taskCodes.map((code) => code.slice(1)))];
  const labyrinth = table.type === 'labyrinth';
  const [rows, columns] = labyrinth ? [numbers, letters] : [letters, numbers];
  const values = new Map(team.tasks.map((t) => [t.taskCode, t.points]));
  const cells = rows.map(
    (row) =>
      `<tr><th scope="row">${escape(row)}</th>${columns
        .map((col) => {
          const key = labyrinth ? col + row : row + col;
          const value = values.get(key);
          return `<td class="${value === undefined ? '' : value > 0 ? 'scored' : 'zero'}" title="${escape(key)}">${value ?? ''}</td>`;
        })
        .join('')}</tr>`,
  );
  const extra = team.points - team.tasks.reduce((sum, t) => sum + t.points, 0);
  return `<table class="board"><thead><tr><th></th>${columns.map((c) => `<th scope="col">${escape(c)}</th>`).join('')}</tr></thead>
    <tbody>${cells.join('')}</tbody></table>
    ${labyrinth ? `<p>За закрытые строки и столбцы <strong>${extra > 0 ? '+' : ''}${extra}</strong></p>` : ''}`;
}

function board(root, table, selected, url) {
  const panel = root.querySelector('#field');
  const select = panel.querySelector('select');
  const rows = root.querySelectorAll('tbody tr[data-team]');
  for (const team of table.items) select.add(new Option(team.place + '. ' + team.name, team.teamId));
  if (table.items.some((t) => t.teamId === selected)) select.value = selected;
  function show() {
    const team = table.items.find((t) => t.teamId === select.value);
    panel.querySelector('#cells').innerHTML = drawBoard(table, team);
    panel.querySelector('a').href = url('team', { team: team.teamId, from: 'results', activity: table.activityId });
    for (const row of rows) row.classList.toggle('chosen', row.dataset.team === team.teamId);
    for (const link of root.querySelectorAll('.score-filter a')) {
      const next = new URL(link.href);
      next.searchParams.set('team', team.teamId);
      link.href = next;
    }
    const current = new URL(location.href);
    current.searchParams.set('team', team.teamId);
    history.replaceState(history.state, '', current);
  }
  for (const row of rows) {
    row.onclick = () => {
      select.value = row.dataset.team;
      show();
      select.focus({ preventScroll: true });
      panel.scrollIntoView({ block: 'nearest' });
    };
  }
  select.onchange = show;
  show();
}

export async function results(root, ctx, games) {
  const { path, url, params } = ctx;
  let activity = params.get('activity');
  if (location.hash === '#totals') activity = null;
  else if (location.pathname === '/results' && !games.some((g) => g.id === activity))
    activity = (games.find((g) => g.status === 'running') || games[0])?.id;
  const game = games.find((g) => g.id === activity);
  const team = params.get('team');
  const filters = [{ name: 'Общий зачёт' }, ...games].map(
    (g) =>
      `<a class="filter" href="${url('results', { activity: g.id, team })}" ${g.id === game?.id ? 'aria-current="page"' : ''}>${g.id ? escape(gameLabel(g)) : g.name}</a>`,
  );
  root.innerHTML = `<div class="sub"><h2>Результаты</h2><div class="actions">
    <span class="note" role="status">Загружаем таблицу…</span><button id="refresh" class="plain" disabled>Обновить</button>
  </div></div>
  <nav class="actions score-filter" aria-label="Таблицы результатов">${filters.join('')}</nav>`;
  const data = await api(game ? `${path}/activities/${encodeURIComponent(game.id)}/results` : path + '/results');
  const field = game && ['crosses', 'labyrinth'].includes(data.type) && data.items.length;
  const note = game
    ? `${gameNames[game.type]} · ${gameStatuses[data.status]}. ${data.status === 'finished' ? 'За первое место дают 100 баллов рейтинга, за каждое следующее на 2 меньше.' : 'Рейтинг появится после завершения игры.'}`
    : 'В зачёт идут рейтинги за завершённые игры. При равной сумме учитываются очки за отдельные задачи «Домино».';
  root.insertAdjacentHTML(
    'beforeend',
    `<section class="pane">
    <div class="spread score-info"><p class="note">${note}</p>
      <a class="link" href="${url('rules', { rule: game?.type || 'totals' })}">${game ? 'Правила игры' : 'Как считается рейтинг'}</a>
      ${game && data.items.length ? '<button class="plain" id="tasks" aria-pressed="false">Показать задачи</button>' : ''}
    </div>
    ${standings(data, games, game, url)}
  </section>
  ${
    field
      ? `<section class="panel stack" id="field"><h3>Поле команды</h3>
    <label for="side">Команда<select id="side"></select></label>
    <p class="note">В клетках показаны очки с учётом соседей. Пустая клетка означает, что в таблице ещё нет результата.</p>
    <div id="cells"></div><a class="link">Карточка команды</a>
  </section>`
      : ''
  }`,
  );
  if (field) board(root, data, team, url);
  const tasks = root.querySelector('#tasks');
  if (tasks) {
    const show = (visible) => {
      root.querySelector('.scores').classList.toggle('expanded', visible);
      tasks.textContent = visible ? 'Скрыть задачи' : 'Показать задачи';
      tasks.setAttribute('aria-pressed', String(visible));
    };
    show(history.state?.expanded ?? false);
    tasks.onclick = () => {
      const expanded = tasks.getAttribute('aria-pressed') === 'false';
      history.replaceState({ ...history.state, expanded }, '');
      show(expanded);
    };
  }
  const time = root.querySelector('[role=status]');
  time.textContent = 'Обновлено в ' + new Date().toLocaleTimeString('ru-RU');
  const refresh = root.querySelector('#refresh');
  refresh.disabled = false;
  refresh.onclick = () => {
    refresh.disabled = true;
    time.textContent = 'Обновляем таблицу…';
    location.reload();
  };
}
