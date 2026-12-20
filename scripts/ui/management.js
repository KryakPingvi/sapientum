import { accounts, allPages, api, escape, icon, roleNames, teamMark, tournamentUrl } from './common.js';

const transitions = {
  draft: ['registration-opened'],
  'registration-opened': ['registration-closed'],
  'registration-closed': ['registration-opened', 'started'],
  started: ['finished'],
  finished: [],
};
const actions = {
  'registration-opened': ['Открыть регистрацию', 'Руководители смогут подавать заявки на участие.'],
  'registration-closed': ['Закрыть регистрацию', 'Приём заявок остановится. До начала турнира его можно возобновить.'],
  started: ['Начать турнир', 'Можно будет запускать игры. Открыть регистрацию снова уже не получится.'],
  finished: ['Завершить турнир', 'Возобновить турнир и подтвердить оставшиеся заявки будет невозможно.'],
};
const reasons = { violation: 'Нарушение правил', gadget: 'Гаджет вне сумки' };
const errors = {
  DUPLICATE_NAME: 'Такое название уже занято. Укажите другое название команды.',
  REGISTRATION_CLOSED: 'Приём заявок закончился.',
  TOURNAMENT_FINISHED: 'Турнир завершён. Подтвердить заявку уже нельзя.',
  ACTIVITIES_RUNNING: 'Сначала завершите все идущие игры в разделе «Подготовка».',
  LAST_ADMINISTRATOR: 'Назначьте ещё одного администратора, прежде чем снять эту роль.',
  DUPLICATE_MEMBER: 'Этот пользователь уже входит в оргкомитет или был исключён.',
  MEMBER_EXCLUDED: 'Пользователь уже исключён из оргкомитета.',
  USER_NOT_FOUND: 'Такого пользователя нет.',
  VERSION_CONFLICT: 'Данные изменились. Обновите страницу и проверьте изменения.',
  INVALID_TRANSITION: 'Этот переход больше недоступен. Обновите страницу.',
  ALREADY_CONFIRMED: 'Команда уже подтверждена.',
  ALREADY_BLOCKED: 'Команда уже заблокирована.',
  NOT_BLOCKED: 'У команды нет действующей блокировки.',
  NOT_CONFIRMED: 'Сначала подтвердите заявку.',
};

function message(error) {
  return errors[error.code] || error.message;
}

function date(value) {
  return new Date(value).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
}

function notice(host, text, target) {
  const output = host.querySelector('[role=status]');
  output.textContent = text;
  (target || output).focus();
}

function handleSubmit(form, ctx, save, done) {
  const button = form.querySelector('[type=submit]');
  const error = form.querySelector('[role=alert]');
  const dialog = form.closest('dialog');
  const caption = button.textContent;
  const duplicate = form.querySelector('[data-duplicate]');
  const name = form.elements.namedItem('name');
  if (name) {
    name.oninput = () => {
      duplicate.textContent = '';
      name.removeAttribute('aria-invalid');
    };
  }
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (form.ariaBusy === 'true') return;
    const data = new FormData(form);
    if (!dialog) form.closest('section').querySelector('[role=status]').textContent = '';
    if (name) name.oninput();
    error.replaceChildren();
    form.ariaBusy = 'true';
    button.ariaDisabled = 'true';
    button.textContent = 'Сохраняем…';
    const controls = form.querySelectorAll('input:enabled, select:enabled, button[type=button]');
    controls.forEach((field) => (field.disabled = true));
    let result;
    try {
      result = await save(data);
    } catch (issue) {
      if (duplicate && issue.code === 'DUPLICATE_NAME') {
        duplicate.textContent = message(issue);
        name.setAttribute('aria-invalid', 'true');
        return;
      }
      error.textContent = message(issue);
      if (issue.code === 'ACTIVITIES_RUNNING') {
        error.insertAdjacentHTML(
          'beforeend',
          `<a class="link" href="${tournamentUrl(ctx.id, 'preparation')}">К подготовке игр</a>`,
        );
      }
      if (issue.status === 403 || (issue.status === 409 && issue.code !== 'ACTIVITIES_RUNNING')) {
        const reload = document.createElement('button');
        reload.type = 'button';
        reload.className = 'link';
        reload.textContent = 'Обновить данные';
        reload.onclick = () => ctx.refresh();
        error.append(reload);
      }
      return;
    } finally {
      controls.forEach((field) => (field.disabled = false));
      form.ariaBusy = 'false';
      button.removeAttribute('aria-disabled');
      button.textContent = caption;
      if (duplicate?.textContent) name.focus();
      else if (error.textContent) error.focus();
    }
    if (!form.isConnected) return;
    dialog?.close();
    done(result);
  };
}

function ask(host, ctx, { title, content, submit, danger }, save, done) {
  const dialog = document.createElement('dialog');
  dialog.className = 'mg-dialog';
  dialog.setAttribute('aria-labelledby', 'mg-title');
  dialog.innerHTML = `<form class="stack">
    <h2 id="mg-title">${escape(title)}</h2>
    ${content}
    <div role="alert" class="error" tabindex="-1"></div>
    <div class="actions">
      <button type="button" class="plain" ${danger ? 'autofocus' : ''}>Отмена</button>
      <button type="submit" class="${danger ? 'danger' : 'primary'}">${submit}</button>
    </div>
  </form>`;
  host.append(dialog);
  const form = dialog.querySelector('form');
  dialog.oncancel = (event) => {
    if (form.ariaBusy === 'true') event.preventDefault();
  };
  dialog.onclose = () => dialog.remove();
  form.querySelector('[type=button]').onclick = () => dialog.close();
  handleSubmit(form, ctx, save, done);
  dialog.showModal();
  return dialog;
}

function application(ctx) {
  return `<p class="note">Заявка будет привязана к вашему аккаунту <strong>${escape(ctx.userId)}</strong>.</p>
    <label>Название команды<input name="name" maxlength="200" required pattern=".*\\S.*" aria-describedby="mg-duplicate"></label>
    <div id="mg-duplicate" class="error" data-duplicate aria-live="polite"></div>
    <label>Организация<input name="organization" maxlength="300" required pattern=".*\\S.*" autocomplete="organization"></label>
    <label>ФИО руководителя<input name="leaderName" maxlength="300" required pattern=".*\\S.*" autocomplete="name"></label>`;
}

function registration(host, ctx, submitted) {
  const { status, version, name } = ctx.tournament;
  const open = status === 'registration-opened';
  const organizer = ctx.roles.includes('organizer');
  const teams = `<a class="link" href="${tournamentUrl(ctx.id, 'teams')}">Список команд</a>`;
  const send = (data) => api(`${ctx.path}/teams`, 'POST', Object.fromEntries(data));
  const done = (team) => {
    notice(host, `Заявка команды «${team.name}» отправлена и ждёт подтверждения организатора.`);
    submitted(team);
  };
  if (!organizer && !ctx.roles.includes('administrator')) {
    host.className = 'panel stack mg-registration';
    host.innerHTML = `<div class="spread"><h2>Заявка на участие</h2>${teams}</div>
      <div role="status" tabindex="-1" class="success"></div>
      ${
        open
          ? `<form class="stack">${application(ctx)}
        <div role="alert" class="error" tabindex="-1"></div>
        <div class="actions"><button type="submit" class="primary">Подать заявку</button></div></form>`
          : '<p>Сейчас турнир не принимает заявки.</p>'
      }`;
    const form = host.querySelector('form');
    if (form)
      handleSubmit(form, ctx, send, (team) => {
        form.reset();
        done(team);
      });
    return;
  }
  host.innerHTML = `<div class="spread"><h2>Управление турниром</h2><div class="actions">
    ${open ? '<button class="plain" data-apply>Подать заявку</button>' : ''}
    ${organizer ? transitions[status].map((to) => `<button data-next="${to}" class="${to === 'started' ? 'primary' : 'plain'}">${actions[to][0]}</button>`).join('') : teams}
    </div></div><div role="status" tabindex="-1" class="success"></div>`;
  if (open)
    host.querySelector('[data-apply]').onclick = () =>
      ask(host, ctx, { title: 'Заявка на участие', content: application(ctx), submit: 'Подать заявку' }, send, done);
  host.querySelectorAll('[data-next]').forEach((button) => {
    const to = button.dataset.next;
    const [submit, hint] = actions[to];
    button.onclick = () =>
      ask(
        host,
        ctx,
        {
          title: submit + '?',
          content: `<strong>${escape(name)}</strong><p>${hint}</p>`,
          submit,
          danger: to === 'finished',
        },
        () => api(ctx.path + '/status', 'POST', { status: to, expectedVersion: version }),
        () => ctx.refresh(),
      );
  });
}

const permissions = {
  administrator: 'Состав оргкомитета и роли',
  organizer: 'Турнир, игры и команды',
  jury: 'Проверка решений',
  author: 'Подготовка задач',
  representative: 'Сдача бланков',
};

function roleOptions(member, lastAdmin) {
  return Object.entries(permissions)
    .map(
      ([role, text]) => `<label class="mg-option">
    <input type="checkbox" name="roles" value="${role}" ${member?.roles.includes(role) ? 'checked' : ''}
      ${role === 'administrator' && lastAdmin ? 'disabled' : ''}>
    <span>${roleNames[role]}<small>${text}</small></span></label>`,
    )
    .join('');
}

function staff(host, ctx, members, excluded) {
  const path = ctx.path + '/staff';
  const candidates = accounts.filter((id) => ![...members, ...excluded].some((item) => item.userId === id));
  const roles = (member) => member.roles.map((role) => roleNames[role]).join(', ') || 'Нет ролей';
  const edit = (member) => {
    const self = member?.userId === ctx.userId;
    const lastAdmin =
      member?.roles.includes('administrator') && members.filter((m) => m.roles.includes('administrator')).length === 1;
    const url = member ? path + '/' + encodeURIComponent(member.id) : path;
    const saved = (updated) => {
      if (self) return ctx.refresh();
      const active = members.filter((m) => m.id !== updated.id);
      if (updated.status === 'active') active.splice(member ? members.indexOf(member) : active.length, 0, updated);
      else excluded.push(updated);
      staff(host, ctx, active, excluded);
      notice(host, `${updated.userId} · ${updated.status === 'excluded' ? 'Исключён из оргкомитета' : roles(updated)}`);
    };
    const account = member
      ? `<div><strong>${escape(member.userId)}</strong><small>Добавил ${escape(member.addedBy)} · ${date(member.addedAt)}</small></div>`
      : `<label>Аккаунт<select name="userId" required>${candidates.map((id) => `<option>${escape(id)}</option>`).join('')}</select></label>`;
    const dialog = ask(
      host,
      ctx,
      {
        title: member ? 'Роли участника' : 'Добавить в оргкомитет',
        content: `${account}
        <fieldset><legend>Роли в турнире</legend>${roleOptions(member, lastAdmin)}</fieldset>
        ${lastAdmin ? '<p class="note">Это единственный администратор. Сначала назначьте ещё одного, чтобы снять роль или исключить участника.</p>' : ''}
        ${self && !lastAdmin ? '<p class="note">Если снимете с себя роль администратора, вы потеряете доступ к управлению оргкомитетом.</p>' : ''}`,
        submit: member ? 'Сохранить роли' : 'Добавить',
      },
      (data) => {
        const roles = data.getAll('roles');
        if (lastAdmin) roles.push('administrator');
        return member
          ? api(url + '/roles', 'PUT', { roles, expectedVersion: member.version })
          : api(path, 'POST', { userId: data.get('userId'), roles });
      },
      saved,
    );
    if (member && !lastAdmin) {
      const exclude = document.createElement('button');
      exclude.type = 'button';
      exclude.className = 'link mg-exclude';
      exclude.textContent = 'Исключить из оргкомитета';
      dialog.querySelector('form').append(exclude);
      exclude.onclick = () => {
        dialog.close();
        dialog.remove();
        ask(
          host,
          ctx,
          {
            title: 'Исключить из оргкомитета?',
            content: `<p>Пользователь <strong>${escape(member.userId)}</strong> потеряет все права в турнире. Добавить его снова будет невозможно.</p>`,
            submit: 'Исключить',
            danger: true,
          },
          () => api(url + '/exclude', 'POST', { expectedVersion: member.version }),
          saved,
        );
      };
    }
  };
  host.innerHTML = `<div class="sect"><h2>Оргкомитет</h2>
    ${candidates.length ? '<button class="plain" data-add>Добавить</button>' : ''}</div>
    <div role="status" tabindex="-1" class="success"></div>
    ${members
      .map(
        (m) => `<div class="mg-row"><div><strong>${escape(m.userId)}${m.userId === ctx.userId ? ' (вы)' : ''}</strong>
      <small>${roles(m)}</small></div><button class="link" data-roles aria-label="Изменить роли · ${escape(m.userId)}">Изменить роли</button></div>`,
      )
      .join('')}
    ${
      excluded.length
        ? `<details><summary>Исключённые (${excluded.length})</summary>
      ${excluded
        .map(
          (m) => `<div class="mg-row"><div><strong>${escape(m.userId)}</strong>
        <small>${roles(m)}</small><small>Исключил ${escape(m.excludedBy)} · ${date(m.excludedAt)}</small></div></div>`,
        )
        .join('')}
    </details>`
        : ''
    }
    ${candidates.length ? '' : '<p class="mg-empty">Нет других аккаунтов для добавления</p>'}`;
  if (candidates.length) host.querySelector('[data-add]').onclick = () => edit();
  host.querySelectorAll('[data-roles]').forEach((button, i) => (button.onclick = () => edit(members[i])));
}

const teamActions = {
  confirm: ['Подтвердить', 'Команда сможет участвовать в играх. Отменить подтверждение нельзя.'],
  block: ['Заблокировать', 'Команда не сможет сдавать бланки и не попадёт в рейтинг. Набранные очки сохранятся.'],
  unblock: ['Снять блокировку', 'Команда вернётся в рейтинг с учётом набранных очков.'],
};

function teams(host, ctx, items, blocks) {
  const pageSize = 10;
  const byId = new Map(blocks.map((block) => [block.teamId, block]));
  const finished = ctx.tournament.status === 'finished';
  let start = 0;
  host.innerHTML = `<div class="sect"><h2>Заявки и команды</h2><button class="link" data-refresh>Обновить</button></div>
    <div class="mg-filters">
      <label>Поиск<span class="field">${icon('search')}<input type="search" placeholder="Команда или школа"></span></label>
      <label>Статус<select>
        <option value="all">Все команды</option><option value="pending">Заявки</option>
        <option value="confirmed">Подтверждённые</option><option value="blocked">Заблокированные</option>
      </select></label>
    </div>
    <div role="status" tabindex="-1" class="success"></div>
    <div data-list tabindex="-1"></div>`;
  const search = host.querySelector('input');
  const status = host.querySelector('select');
  const list = host.querySelector('[data-list]');
  function edit(team, action, position) {
    const [submit, hint] = teamActions[action];
    const reason =
      action === 'block'
        ? `<fieldset><legend>Причина блокировки</legend>
      ${Object.entries(reasons)
        .map(
          ([value, name]) => `<label class="mg-option">
        <input type="radio" name="reason" value="${value}" required>${name}</label>`,
        )
        .join('')}</fieldset>`
        : '';
    ask(
      host,
      ctx,
      {
        title: submit + '?',
        content: `<div><strong>${escape(team.name)}</strong><small>${escape(team.organization)}</small></div><p>${hint}</p>${reason}`,
        submit,
        danger: action === 'block',
      },
      (data) =>
        api(
          `${ctx.path}/teams/${encodeURIComponent(team.id)}/${action}`,
          'POST',
          action === 'block' ? { reason: data.get('reason') } : undefined,
        ),
      (updated) => {
        team.status = updated.status;
        team.blocked = !!updated.block;
        byId.set(team.id, updated.block);
        render();
        const buttons = list.querySelectorAll('[data-action]');
        notice(
          host,
          `Команда «${team.name}» ${team.blocked ? 'заблокирована' : action === 'confirm' ? 'подтверждена' : 'разблокирована'}.`,
          buttons[position] || buttons[buttons.length - 1],
        );
      },
    );
  }
  function row(team, index) {
    const pending = team.status === 'pending';
    const block = byId.get(team.id);
    const action = pending ? 'confirm' : team.blocked ? 'unblock' : 'block';
    const label = teamActions[action][0];
    const state = pending
      ? finished
        ? 'Заявка не подтверждена'
        : 'Ждёт подтверждения'
      : team.blocked
        ? 'Заблокирована'
        : 'Подтверждена';
    return `<div class="mg-row">
      <div class="mg-team">${teamMark(team.id)}<div>
        <strong>${escape(team.name)}</strong><small>${escape(team.organization)}</small>
        <small class="${team.blocked ? 'error' : pending ? 'mg-pending' : 'success'}">${state}</small>
        ${team.blocked && block ? `<small>${reasons[block.reason]} · ${escape(block.blockedBy)} · ${date(block.blockedAt)}</small>` : ''}
      </div></div>
      ${pending && finished ? '' : `<button class="${pending ? 'primary' : 'link'}" data-index="${index}" data-action="${action}" aria-label="${label} · ${escape(team.name)}">${label}</button>`}
    </div>`;
  }
  function render() {
    const query = search.value.trim().toLowerCase();
    const filtered = items.filter(
      (team) =>
        (status.value === 'all' || status.value === team.status || (status.value === 'blocked' && team.blocked)) &&
        [team.name, team.organization].some((text) => text.toLowerCase().includes(query)),
    );
    if (start >= filtered.length) start = Math.max(0, start - pageSize);
    const page = filtered.slice(start, start + pageSize);
    list.innerHTML =
      page.map(row).join('') ||
      `<p class="mg-empty">${items.length ? 'Совпадений нет. Измените поиск или статус.' : 'Пока нет заявок'}</p>`;
    list.querySelectorAll('[data-action]').forEach((button, i) => {
      button.onclick = () => edit(page[button.dataset.index], button.dataset.action, i);
    });
    if (filtered.length <= pageSize) return;
    list.insertAdjacentHTML(
      'beforeend',
      `<div class="actions mg-pages">
      <span>${start + 1}–${start + page.length} из ${filtered.length}</span>
      <button class="plain" ${start === 0 ? 'disabled' : ''}>Назад</button>
      <button class="plain" ${start + page.length === filtered.length ? 'disabled' : ''}>Далее</button></div>`,
    );
    list.querySelectorAll('.mg-pages button').forEach(
      (button, i) =>
        (button.onclick = () => {
          start += i ? pageSize : -pageSize;
          render();
          list.focus();
        }),
    );
  }
  search.oninput = status.onchange = () => {
    start = 0;
    render();
  };
  host.querySelector('[data-refresh]').onclick = () => loadTeams(host, ctx);
  render();
}

async function load(host, requests, show) {
  host.innerHTML = '<p class="mg-empty" role="status">Загружаем…</p>';
  const loading = host.firstElementChild;
  let data;
  try {
    data = await Promise.all(requests());
  } catch (issue) {
    if (!loading.isConnected) return;
    host.innerHTML = `<div class="mg-empty"><p role="alert" class="error">${escape(message(issue))}</p><button class="link">Повторить</button></div>`;
    host.querySelector('button').onclick = () => load(host, requests, show);
    return;
  }
  if (loading.isConnected) show(...data);
}

function loadTeams(host, ctx) {
  return load(
    host,
    () => [allPages(ctx.path + '/teams'), allPages(ctx.path + '/teams/blocks')],
    (items, blocks) => teams(host, ctx, items, blocks),
  );
}

export async function management(root, ctx) {
  if (!ctx.userId) {
    root.textContent = 'Войдите, чтобы подать заявку на участие.';
    return;
  }
  ctx = { ...ctx, path: '/tournaments/' + encodeURIComponent(ctx.id) };
  const organizer = ctx.roles.includes('organizer');
  const admin = ctx.roles.includes('administrator');
  root.innerHTML = `<div class="management stack">
    <section class="stack" data-registration></section>
    <div class="mg-columns ${organizer && admin ? 'mg-duo' : ''}">
      ${organizer ? '<section class="pane" data-teams></section>' : ''}
      ${admin ? '<section class="pane" data-staff></section>' : ''}
    </div>
  </div>`;
  const teamHost = root.querySelector('[data-teams]');
  const staffHost = root.querySelector('[data-staff]');
  registration(root.querySelector('[data-registration]'), ctx, () => teamHost && loadTeams(teamHost, ctx));
  await Promise.all([
    teamHost && loadTeams(teamHost, ctx),
    staffHost &&
      load(
        staffHost,
        () => [api(ctx.path + '/staff'), api(ctx.path + '/staff?status=excluded')],
        (active, excluded) => staff(staffHost, ctx, active, excluded),
      ),
  ]);
}
