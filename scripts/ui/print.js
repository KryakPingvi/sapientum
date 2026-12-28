import { allPages, api, escape } from './common.js';
import qrcode from './qrcode.js';

function cannotPrint(userMessage) {
  throw Object.assign(new Error(userMessage), { userMessage });
}

const BATCHES = 'Большой тираж делится на партии до 50 листов.';

export async function printOptions(base, kind) {
  if (kind === 'tasks') {
    return `<label>Количество комплектов<input name="copies" type="number" inputmode="numeric" min="1" max="200" value="1" required></label>
      <p class="note">От 1 до 200 комплектов. На листе А4 помещаются четыре задания без ответов. ${BATCHES}</p>`;
  }
  const teams = (await allPages(base + '/teams?status=confirmed')).filter((team) => !team.blocked);
  if (!teams.length) cannotPrint('Нет подтверждённых команд без блокировки. Проверьте список команд.');
  return `<label>Команда<select name="teamId">
    <option value="">Все участники (${teams.length})</option>
    ${teams.map((team) => `<option value="${escape(team.id)}">${escape(team.name)} · ${escape(team.organization)}</option>`).join('')}
    </select></label>
    <p class="note">В списке только подтверждённые команды без блокировки. На каждом листе А4 до восьми бланков с QR-кодом. ${BATCHES}</p>`;
}

function blankLabel(type, { number, blankCode }) {
  const label = `Бланк № ${number}`;
  if (type === 'domino') return label + ' · ' + blankCode.replace(/^attempt-(\d+)$/, 'попытка $1');
  if (type === 'bonuses') return label + ' · бонус ' + blankCode.replace(/^x/, '×');
  return label;
}

function blankCard(activity, card) {
  let svg;
  try {
    const qr = qrcode(0, 'M');
    qr.addData(card.qr);
    qr.make();
    svg = qr.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
  } catch {
    cannotPrint(`Не удалось создать QR-код для бланка № ${card.number}. Проверьте данные команды.`);
  }
  return `<div class="print-blank">
    <div class="print-meta">
      <div>${escape(activity.name)}</div>
      <b>${escape(card.teamName)}</b>
      <div>${escape(blankLabel(activity.type, card))}</div>
      <strong>Задача ${card.taskCode === null ? '________' : escape(card.taskCode)}</strong>
    </div>
    <div class="print-qr" aria-hidden="true">${svg}</div>
    <div class="print-answer">Ответ</div>
  </div>`;
}

function taskCard(activity, card) {
  return `<div class="print-task">
    <div>${escape(activity.name)}</div>
    <strong>Задача ${escape(card.code)}</strong>
    <div class="print-statement">${escape(card.statement)}</div>
  </div>`;
}

function fit(sheets) {
  let items = Array.from(sheets.querySelectorAll('.print-meta, .print-task'));
  for (let pt = 12; pt >= 6 && items.length; pt -= 0.5) {
    items = items.filter((item) => item.scrollWidth > item.clientWidth || item.scrollHeight > item.clientHeight);
    for (const item of items) {
      if (pt === 8) item.classList.add('print-compact');
      item.style.fontSize = pt + 'pt';
    }
  }
  const large = items.find((item) => item.scrollWidth > item.clientWidth || item.scrollHeight > item.clientHeight);
  if (large) {
    if (large.classList.contains('print-meta')) {
      cannotPrint('Названия игры и команды не помещаются на бланке. Печать остановлена, чтобы сохранить весь текст.');
    }
    const code = large.querySelector('strong').textContent;
    cannotPrint(`${code} не помещается на карточке. Сократите текст или уберите лишние переносы строк перед печатью.`);
  }
}

async function sheetsOf(area, { activity, pages }, kind, progress) {
  const render = kind === 'tasks' ? taskCard : blankCard;
  const fragment = document.createDocumentFragment();
  let tick = 0;
  for (const [i, cards] of pages.entries()) {
    if (!area.isConnected) return null;
    if (performance.now() - tick > 80) {
      progress(`Готовим лист ${i + 1} из ${pages.length}`);
      await new Promise((resolve) => setTimeout(resolve, 0));
      tick = performance.now();
    }
    const page = document.createElement('div');
    page.className = 'prep-sheet print-' + kind;
    page.innerHTML = cards
      .map((card) => `<div class="print-cell">${card ? render(activity, card) : ''}</div>`)
      .join('');
    fragment.append(page);
  }
  return area.isConnected ? fragment : null;
}

function preview(area, kind, first, load) {
  const { activity, batch } = first.document;
  const view = document.createElement('section');
  view.className = 'prep-print stack';
  view.innerHTML = `<div class="panel stack">
    <div class="spread">
      <h2 tabindex="-1">${kind === 'tasks' ? 'Задания' : 'Бланки'} · ${escape(activity.name)}</h2>
      <div class="actions">
        <button class="primary" data-print>Печатать</button>
        <button class="plain" data-return>К задачам</button>
      </div>
    </div>
    <div class="stack" data-batches ${batch.next === null ? 'hidden' : ''}>
      <div class="actions">
        <button class="plain" data-prev-batch>Предыдущая партия</button>
        <span role="status" data-batch></span>
        <button class="plain" data-next-batch>Следующая партия</button>
      </div>
      <p class="note">Печатайте и режьте партии по одной. Стопки сложите в том же порядке.</p>
      <p class="error" data-error role="alert" hidden></p>
    </div>
    <p class="note">Выберите А4, книжную ориентацию и масштаб 100 %. Отключите колонтитулы. Режьте стопку по пунктирным линиям.</p>
    <div class="actions">
      <button class="plain" data-prev>Предыдущий лист</button>
      <span role="status" data-page></span>
      <button class="plain" data-next>Следующий лист</button>
    </div>
    </div><div class="prep-sheets"></div>`;
  const find = (name) => view.querySelector(`[data-${name}]`);
  const sheets = view.querySelector('.prep-sheets');
  const batchCount = Math.ceil(batch.total / (batch.to - batch.from + 1));
  const cursors = [null];
  let current = first.document;
  let page = 0;
  function show(index) {
    sheets.children[page]?.classList.remove('print-current');
    page = index;
    sheets.children[page].classList.add('print-current');
    find('page').textContent = `Лист ${page + 1} из ${sheets.childElementCount}`;
    find('prev').disabled = page === 0;
    find('next').disabled = page === sheets.childElementCount - 1;
  }
  function place({ document: next, fragment }) {
    const previous = [...sheets.children];
    sheets.replaceChildren(fragment);
    try {
      fit(sheets);
    } catch (error) {
      sheets.replaceChildren(...previous);
      throw error;
    }
    current = next;
    page = 0;
    show(0);
  }
  function describeBatch() {
    const { from, to, total } = current.batch;
    const [one, many] = kind === 'tasks' ? ['комплект', 'комплекты'] : ['команда', 'команды'];
    const range = `${from === to ? `${one} ${to}` : `${many} ${from}–${to}`} из ${total}`;
    find('batch').textContent = `Партия ${cursors.length} из ${Math.max(batchCount, cursors.length)} · ${range}`;
    find('prev-batch').disabled = cursors.length === 1;
    find('next-batch').disabled = current.batch.next === null;
    find('print').disabled = false;
  }
  async function turn(path) {
    for (const name of ['prev-batch', 'next-batch', 'print']) find(name).disabled = true;
    find('error').hidden = true;
    try {
      const loaded = await load(path.at(-1), (text) => (find('batch').textContent = text));
      if (!loaded) return;
      place(loaded);
      cursors.splice(0, cursors.length, ...path);
    } catch (error) {
      find('error').textContent =
        error.code === 'NO_PLAYING_TEAMS' ? 'Команд для печати больше нет.' : (error.userMessage ?? error.message);
      find('error').hidden = false;
    }
    describeBatch();
  }
  area.append(view);
  try {
    place(first);
  } catch (error) {
    view.remove();
    throw error;
  }
  describeBatch();
  find('prev').onclick = () => show(page - 1);
  find('next').onclick = () => show(page + 1);
  find('prev-batch').onclick = () => turn(cursors.slice(0, -1));
  find('next-batch').onclick = () => turn([...cursors, current.batch.next]);
  const resize = new ResizeObserver(() => {
    if (!view.isConnected) return resize.disconnect();
    sheets.style.setProperty('--sheet-scale', sheets.clientWidth / sheets.firstElementChild.offsetWidth);
  });
  resize.observe(sheets);
  const main = area.querySelector('.prep-main');
  main.hidden = true;
  find('print').onclick = () => window.print();
  find('return').onclick = () => {
    resize.disconnect();
    view.remove();
    main.hidden = false;
    main.querySelector(kind === 'tasks' ? '[data-act=printTasks]' : '[data-act=printBlanks]').focus();
  };
  area.querySelector('dialog').addEventListener(
    'close',
    () => {
      view.querySelector('h2').focus({ preventScroll: true });
      view.scrollIntoView({ block: 'start' });
    },
    { once: true },
  );
}

export async function preparePrint(area, path, kind, data, progress) {
  const teamId = data.get('teamId');
  const body = kind === 'tasks' ? { copies: Number(data.get('copies')) } : teamId ? { teamId } : {};
  const load = async (after, progress) => {
    const document = await api(path + '/print/' + kind, 'POST', after === null ? body : { ...body, after });
    if (!document.pages.length) cannotPrint('Для печати пока нет листов.');
    const fragment = await sheetsOf(area, document, kind, progress);
    return fragment && { document, fragment };
  };
  const first = await load(null, progress);
  if (first) preview(area, kind, first, load);
}
