import { api, allPages, escape, icon, gameMark, gameNames, gameStatuses, teamMark } from './common.js';

const descriptions = {
  bonuses:
    'Первое число в коде задачи задаёт её стоимость. Выберите карточку, чтобы прибавить к стоимости число или умножить её на это число. Карточку и задачу можно сдать только один раз. За неверный ответ дают ноль очков.',
  domino:
    'За верный ответ с первой попытки команда получает сумму чисел на костяшке, со второй получает большее число. Вторая ошибка отнимает меньшее число. Между попытками нужно сдать другую задачу. У костяшки 0-0 одна попытка на 10 очков.',
  crosses:
    'В каждой клетке поля 5 × 5 по одной задаче. Буква обозначает строку, цифра указывает столбец. За верный ответ дают одно очко и ещё по одному за каждого правильно решённого соседа по стороне. Очки соседних клеток пересчитываются. На каждую клетку есть одна попытка.',
  labyrinth:
    'На поле 5 × 5 буквы обозначают столбцы, цифры обозначают строки. На клетку есть одна попытка. Верное решение приносит одно очко и ещё по одному за каждого верно решённого соседа по стороне. За ошибку дают ноль. Каждая полностью решённая строка или столбец приносит ещё 10 очков. Диагонали не учитываются.',
  totals:
    'Рейтинг начисляют за завершённые игры. За первое место дают 100 баллов, за второе 98, дальше на 2 меньше за каждое место, вплоть до нуля. При равном счёте команды получают рейтинг лучшего из занятых мест. Рейтинги складываются. При равных суммах сравнивают очки за отдельные задачи «Домино» по порядку от 0-0 к 6-6, затем от 6-5 до 1-0. Если и они одинаковы, команды делят место.',
};
const forms = {
  teams: ['команда', 'команды', 'команд'],
  games: ['игра', 'игры', 'игр'],
  tasks: ['задача', 'задачи', 'задач'],
};
const plural = new Intl.PluralRules('ru');
function count(n, kind) {
  return n.toLocaleString('ru') + ' ' + forms[kind][{ one: 0, few: 1 }[plural.select(n)] ?? 2];
}

function returnToList(root) {
  if (document.referrer.startsWith(location.origin + '/') && history.length > 1) {
    const back = root.querySelector('a');
    back.innerHTML = icon('back', 16) + 'Назад';
    back.onclick = (event) => {
      event.preventDefault();
      history.back();
    };
  }
}

export function rules(root, params, back) {
  root.innerHTML = `${back}<div class="sub"><h1>Правила игр</h1></div><section class="pane rulebook">
    ${Object.entries({ ...gameNames, totals: 'Общий зачёт' })
      .map(
        ([type, title]) => `<details ${params.get('rule') === type ? 'open' : ''}>
      <summary>${type === 'totals' ? icon('cup', 26) : gameMark(type)}<strong>${title}</strong>${icon('down')}</summary>
      <p>${descriptions[type]}</p>
    </details>`,
      )
      .join('')}</section>`;
  returnToList(root);
}

const link = (href, text) => `<a class="link" href="${href}">${text}${icon('arrow', 16)}</a>`;
const state = (game) =>
  `<span class="state ${game.status === 'running' ? 'now' : ''}">${game.status === 'running' ? '<i></i>' : icon(game.status === 'finished' ? 'done' : 'clock', 16)}${gameStatuses[game.status]}</span>`;
const taskCount = (game) =>
  [
    game.name.toLowerCase().includes(gameNames[game.type].toLowerCase()) ? '' : gameNames[game.type],
    count(game.taskCodes.length, 'tasks'),
  ]
    .filter(Boolean)
    .join(' · ');
const teamState = (team) =>
  team.blocked ? 'Заблокирована' : team.status === 'pending' ? 'На рассмотрении' : 'Подтверждена';
const noTeams =
  '<div class="blank"><h3>Пока нет команд</h3><p>Здесь появятся команды, когда руководители подадут заявки.</p></div>';
const noGames =
  '<div class="blank"><h3>Пока нет игр</h3><p>Здесь появятся игры, которые добавит организатор.</p></div>';

export function identity(team) {
  return `<span class="identity">${teamMark(team.teamId ?? team.id)}
    <span class="names"><strong>${escape(team.name)}</strong><small>${escape(team.organization)}</small></span></span>`;
}

function allGames(games, url) {
  return `<div class="sub"><h2>Игры турнира</h2></div>${
    games.length
      ? `<div class="allGames">${games
          .map(
            (game) => `<section class="game-panel">
    <div class="spread">${gameMark(game.type)}${state(game)}</div>
    <h3>${escape(game.name)}</h3><span>${taskCount(game)}</span><p>${descriptions[game.type]}</p>
    <div class="gameAction">${link(url('results', { activity: game.id }), 'Результаты игры')}</div>
  </section>`,
          )
          .join('')}</div>`
      : noGames
  }`;
}

function overview(games, teams, ranks, url) {
  document.querySelector('.facts').innerHTML = `<span>${icon('flag')}${count(games.length, 'games')}</span>
    <span>${icon('group')}${count(teams.length, 'teams')}</span>`;
  const program = games
    .map(
      (game) => `<a class="game-row" href="${url('results', { activity: game.id })}">
    ${gameMark(game.type)}<span class="names"><strong>${escape(game.name)}</strong><small>${taskCount(game)}</small></span>
    ${state(game)}${icon('right')}</a>`,
    )
    .join('');
  const ranked = ranks.size > 0;
  const leaders = ranked ? [...ranks.values()] : teams;
  const rows = leaders
    .slice(0, 5)
    .map(
      (
        team,
      ) => `<a class="leader ${ranked ? '' : 'unranked'}" href="${url('team', { team: team.teamId ?? team.id, from: 'home' })}">
    ${ranked ? `<span class="place">${team.place}</span>` : ''}${identity(team)}
    ${ranked ? `<b class="pts">${team.rating}</b>` : `<span class="state">${teamState(team)}</span>`}</a>`,
    )
    .join('');
  return `<div class="duo">
    <section class="pane"><div class="sect"><h2>Игры турнира</h2>${link(url('games'), 'Все игры')}</div>
      <div class="game-list">${program || noGames}</div></section>
    <section class="pane"><div class="sect"><h2>Команды</h2>${link(url('teams'), 'Все команды')}</div>
      ${ranked ? '<div class="stand-head"><span>Место</span><span>Команда</span><span>Рейтинг</span></div>' : ''}
      ${rows || noTeams}
      ${teams.length ? `<div class="footnote">${link(url('results'), 'Таблица результатов')}</div>` : ''}
    </section>
  </div>`;
}

const normalize = (value) => value.trim().toLocaleLowerCase('ru').replaceAll('ё', 'е');
const compare = new Intl.Collator('ru', { numeric: true });
function teamList(root, teams, ranks, url) {
  const orgs = [...new Set(teams.map((t) => t.organization))].sort(compare.compare);
  const title = '<div class="sub"><h2>Команды</h2></div>';
  if (!teams.length) {
    root.innerHTML = title + noTeams;
    return;
  }
  root.innerHTML = `${title}<section class="pane">
    <form class="filters">
      <label for="q">Поиск<span class="field">${icon('search')}<input type="search" name="q" id="q" placeholder="Команда или школа"></span></label>
      <label for="school">Организация<select name="school" id="school"><option value="">Все организации</option>
        ${orgs.map((name) => `<option value="${escape(name)}">${escape(name)}</option>`).join('')}</select></label>
      <label for="state">Статус<select name="state" id="state"><option value="">Все команды</option><option value="confirmed">Подтверждённые</option><option value="pending">На рассмотрении</option><option value="blocked">Заблокированные</option></select></label>
      <label for="ordering">Порядок<select name="order" id="ordering"><option value="name">По алфавиту</option>${ranks.size ? '<option value="rank">По месту</option>' : ''}</select></label>
    </form>
    <div id="found" aria-live="polite"></div></section>`;
  const form = root.querySelector('form');
  const found = root.querySelector('#found');
  const prior = history.state?.filters;
  if (prior)
    for (const [key, value] of Object.entries(prior)) {
      const field = form.elements.namedItem(key);
      field.value = value;
      if (field.selectedIndex === -1) field.selectedIndex = 0;
    }
  function show(page) {
    const filters = Object.fromEntries(new FormData(form));
    const query = normalize(filters.q);
    const matches = teams.filter(
      (t) =>
        (!filters.school || filters.school === t.organization) &&
        (!filters.state || (filters.state === 'blocked' ? t.blocked : t.status === filters.state)) &&
        normalize(t.name + ' ' + t.organization).includes(query),
    );
    matches.sort((a, b) => {
      const rank = (id) => ranks.get(id)?.place ?? Infinity;
      return (filters.order === 'rank' && rank(a.id) - rank(b.id)) || compare.compare(a.name, b.name);
    });
    const first = Math.max(0, Math.min(Math.ceil(matches.length / 10) - 1, page)) * 10;
    history.replaceState({ ...history.state, filters, page: first / 10 }, '');
    if (!matches.length) {
      found.innerHTML =
        '<div class="blank"><h3>Команды не найдены</h3><p>Попробуйте другое название или снимите фильтры.</p><button class="primary" data-reset>Сбросить фильтры</button></div>';
      return;
    }
    const rows = matches.slice(first, first + 10).map((team) => {
      const rank = ranks.get(team.id);
      return `<a class="tRow" href="${url('team', { team: team.id })}">
        ${identity(team)}<span class="school">${escape(team.organization)}</span><span class="team-status">${teamState(team)}</span>
        <span class="standing">${rank?.place ?? '–'}</span><b class="pts">${rank?.rating ?? '–'}</b>${icon('right', 16)}</a>`;
    });
    found.innerHTML = `<div class="tHead"><span>Команда</span><span class="school">Организация</span><span class="team-status">Статус</span><span class="standing">Место</span><span>Рейтинг</span></div>
      ${rows.join('')}
      <div class="pages"><span>${matches.length > 10 ? `${first + 1}–${first + rows.length} из ${matches.length}` : count(matches.length, 'teams')}</span>
        ${first ? `<button class="plain" data-page="${first / 10 - 1}">Назад</button>` : ''}
        ${first + 10 < matches.length ? `<button class="plain" data-page="${first / 10 + 1}">Далее</button>` : ''}
      </div>`;
  }
  form.oninput = () => show(0);
  form.onsubmit = (event) => event.preventDefault();
  found.onclick = (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.hasAttribute('data-reset')) {
      form.reset();
      show(0);
      form.elements.q.focus();
    } else {
      show(Number(button.dataset.page));
      found.querySelector('a').focus();
      found.scrollIntoView();
    }
  };
  show(history.state?.page || 0);
}

async function profile(team, games, rank, { url, path, params }) {
  const from = params.get('from');
  const back = `<a class="link" href="${url(['home', 'results'].includes(from) ? from : 'teams', { activity: params.get('activity') })}">${icon('back', 16)}Назад</a>`;
  if (!team) return back + '<p class="note">Команда не найдена. Вернитесь к списку команд.</p>';
  const plays = team.status === 'confirmed' && !team.blocked;
  const rows = await Promise.all(
    games.map(async (game) => {
      const table =
        plays && ['running', 'finished'].includes(game.status)
          ? await api(`${path}/activities/${encodeURIComponent(game.id)}/results`)
          : null;
      const score = table?.items.find((row) => row.teamId === team.id);
      return `<a class="resrow" href="${url('results', { activity: game.id, team: team.id })}">
      <span class="identity">${gameMark(game.type)}<span class="names"><strong>${escape(game.name)}</strong><small>${gameStatuses[game.status]}</small></span></span>
      <span>${score?.points ?? '–'}</span><span>${score?.place ?? '–'}</span><b>${score?.rating ?? '–'}</b>${icon('right', 16)}</a>`;
    }),
  );
  return `${back}<section class="pane">
    <div class="profileTop">${identity(team)}<span>${teamState(team)}</span>
      <div><small>Место</small><b>${rank?.place ?? '–'}</b></div>
      <div><small>Рейтинг</small><b>${rank?.rating ?? '–'}</b></div>
    </div>
    <div class="reshead"><span>Игра</span><span>Очки</span><span>Место</span><span>Рейтинг</span></div>
    ${rows.join('') || noGames}
    <p class="profile-note note">${plays ? 'Рейтинг команды складывается из рейтингов за завершённые игры.' : 'В зачёт попадают только подтверждённые команды без блокировки.'}</p>
  </section>`;
}

export async function browse(root, ctx, view, games) {
  const { path, url, params } = ctx;
  if (view === 'games') {
    root.innerHTML = allGames(games, url);
    return;
  }
  const [teams, totals] = await Promise.all([allPages(path + '/teams'), api(path + '/results')]);
  const ranks = new Map(totals.items.filter((t) => t.activities.length).map((t) => [t.teamId, t]));
  if (view === 'teams') teamList(root, teams, ranks, url);
  else if (view === 'team') {
    const team = teams.find((t) => t.id === params.get('team'));
    root.innerHTML = await profile(team, games, ranks.get(team?.id), ctx);
    returnToList(root);
  } else root.innerHTML = overview(games, teams, ranks, url);
}
