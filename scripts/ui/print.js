import { allPages, api, escape } from './common.js';
import qrcode from './qrcode.js';

function cannotPrint(userMessage) {
  throw Object.assign(new Error(userMessage), { userMessage });
}

export async function printOptions(base, kind) {
  if (kind === 'tasks') {
    return `<label>Количество комплектов<input name="copies" type="number" inputmode="numeric" min="1" max="200" value="1" required></label>
      <p class="note">От 1 до 200 комплектов. На листе А4 помещаются четыре задания без ответов.</p>`;
  }
  const teams = (await allPages(base + '/teams?status=confirmed')).filter((team) => !team.blocked);
  if (!teams.length) cannotPrint('Нет подтверждённых команд без блокировки. Проверьте список команд.');
  return `<label>Команда<select name="teamId">
    <option value="">Все участники (${teams.length})</option>
    ${teams.map((team) => `<option value="${escape(team.id)}">${escape(team.name)} · ${escape(team.organization)}</option>`).join('')}
    </select></label>
    <p class="note">В списке только подтверждённые команды без блокировки. На каждом листе А4 до восьми бланков с QR-кодом.</p>`;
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

function preview(area, batch) {
  const view = document.createElement('section');
  view.className = 'prep-print stack';
  view.innerHTML = `<div class="panel stack">
    <div class="spread">
      <h2 tabindex="-1">${batch.kind === 'tasks' ? 'Задания' : 'Бланки'} · ${escape(batch.activity.name)}</h2>
      <div class="actions">
        <button class="primary" data-print>Печатать</button>
        <button class="plain" data-return>К задачам</button>
      </div>
    </div>
    <p class="note">Выберите А4, книжную ориентацию и масштаб 100 %. Отключите колонтитулы. Режьте стопку по пунктирным линиям.</p>
    <div class="actions">
      <button class="plain" data-prev>Назад</button>
      <span role="status"></span>
      <button class="plain" data-next>Далее</button>
    </div>
    </div><div class="prep-sheets"></div>`;
  const sheets = view.querySelector('.prep-sheets');
  sheets.append(batch.fragment);
  area.append(view);
  try {
    fit(sheets);
  } catch (error) {
    view.remove();
    throw error;
  }
  const prev = view.querySelector('[data-prev]');
  const next = view.querySelector('[data-next]');
  let page = 0;
  function show(index) {
    sheets.children[page].classList.remove('print-current');
    page = index;
    sheets.children[page].classList.add('print-current');
    view.querySelector('[role=status]').textContent = `Лист ${page + 1} из ${sheets.childElementCount}`;
    prev.disabled = page === 0;
    next.disabled = page === sheets.childElementCount - 1;
  }
  show(0);
  prev.onclick = () => show(page - 1);
  next.onclick = () => show(page + 1);
  const resize = new ResizeObserver(() => {
    if (!view.isConnected) return resize.disconnect();
    sheets.style.setProperty('--sheet-scale', sheets.clientWidth / sheets.firstElementChild.offsetWidth);
  });
  resize.observe(sheets);
  const main = area.querySelector('.prep-main');
  main.hidden = true;
  view.querySelector('[data-print]').onclick = () => window.print();
  view.querySelector('[data-return]').onclick = () => {
    resize.disconnect();
    view.remove();
    main.hidden = false;
    main.querySelector(batch.kind === 'tasks' ? '[data-act=printTasks]' : '[data-act=printBlanks]').focus();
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
  const { activity, pages } = await api(path + '/print/' + kind, 'POST', body);
  if (!pages.length) cannotPrint('Для печати пока нет листов.');
  const render = kind === 'tasks' ? taskCard : blankCard;
  const fragment = document.createDocumentFragment();
  let tick = 0;
  for (const [i, cards] of pages.entries()) {
    if (!area.isConnected) return;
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
  if (area.isConnected) preview(area, { kind, activity, fragment });
}
