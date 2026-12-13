// Весь вывод строится через textContent: данные из файлов пользователя не попадают в разметку как HTML.
const $ = (id) => document.getElementById(id);
const STATES = { queued: 'в очереди', running: 'выполняется', succeeded: 'готово', failed: 'ошибка' };
const STATUSES = { matched: 'совпал', modified: 'изменён', missing: 'отсутствует', extra: 'лишний' };
const CHECKS = { present: 'наличие', size: 'размер', sha256: 'SHA256', inManifest: 'есть в манифесте' };

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
const fmtTime = (iso) => (iso ? iso.replace('T', ' ').replace(/\.\d+Z$/, '') + ' UTC' : '—');

async function api(path, options) {
  const response = await fetch(path, options);
  let body = null;
  try { body = await response.json(); } catch { /* не JSON */ }
  if (!response.ok) throw new Error(body?.error?.message || `Ошибка сервера (${response.status})`);
  return body;
}

function verdictText(job) {
  if (job.state === 'failed') return `${job.error.code}: ${job.error.message}`;
  if (job.state !== 'succeeded' || !job.summary) return '—';
  const s = job.summary;
  return `${s.verdict === 'match' ? 'комплект совпадает' : 'есть расхождения'} (совпало ${s.matched}, изменено ${s.modified}, нет ${s.missing}, лишних ${s.extra})`;
}

async function loadList() {
  try {
    const { jobs } = await api('/api/jobs');
    const tbody = $('jobs');
    tbody.replaceChildren();
    for (const job of jobs) {
      const row = el('tr', undefined, 'row');
      row.append(el('td', job.id), el('td', STATES[job.state], `state-${job.state}`), el('td', fmtTime(job.createdAt)), el('td', verdictText(job)));
      row.addEventListener('click', () => show(job.id));
      tbody.append(row);
    }
    $('list-msg').textContent = jobs.length ? '' : 'Заданий пока нет.';
  } catch (error) {
    $('list-msg').textContent = error.message;
  }
}

let shownId = null;
let pollTimer = null;

async function show(id) {
  shownId = id;
  location.hash = id;
  clearTimeout(pollTimer);
  const box = $('d-body');
  try {
    const job = await api(`/api/jobs/${encodeURIComponent(id)}`);
    $('details').hidden = false;
    $('d-id').textContent = job.id;
    box.replaceChildren();
    box.append(el('p', `Состояние: ${STATES[job.state]}`, `state-${job.state}`));
    box.append(el('p', `Создано: ${fmtTime(job.createdAt)}; начато: ${fmtTime(job.startedAt)}; завершено: ${fmtTime(job.finishedAt)}`));
    box.append(el('p', `Файлы: ${job.inputs.map((i) => `${i.name} (${i.size} Б)`).join(', ')}`));
    if (job.error) box.append(el('p', `${job.error.code}: ${job.error.message}`, 'err'));
    if (job.state === 'succeeded') {
      box.append(el('p', verdictText(job)));
      for (const result of job.results) {
        const link = el('a', `Скачать ${result.name} (${result.size} Б)`);
        link.href = result.url;
        link.download = result.name;
        box.append(el('p')); box.lastChild.append(link);
      }
      const report = await api(job.results[0].url);
      box.append(renderReport(report));
    }
    if (job.state === 'queued' || job.state === 'running') {
      pollTimer = setTimeout(() => { if (shownId === id) show(id); loadList(); }, 1500);
    }
  } catch (error) {
    $('details').hidden = false;
    $('d-id').textContent = id;
    box.replaceChildren(el('p', error.message, 'err'));
  }
}

function renderReport(report) {
  const table = el('table');
  const head = el('tr');
  for (const title of ['Путь', 'Статус', 'Не сошлись проверки', 'Размер (ожид. / факт.)', 'SHA256 (ожид. / факт.)']) head.append(el('th', title));
  table.append(head);
  for (const f of report.files) {
    const row = el('tr');
    row.append(
      el('td', f.path),
      el('td', STATUSES[f.status], `status-${f.status}`),
      el('td', f.failedChecks.map((c) => CHECKS[c]).join(', ') || '—'),
      el('td', `${f.expected ? f.expected.size : '—'} / ${f.actual ? f.actual.size : '—'}`),
    );
    const hash = el('td');
    for (const value of [f.expected?.sha256, f.actual?.sha256]) hash.append(el('code', value ?? '—'), el('br'));
    row.append(hash);
    table.append(row);
  }
  return table;
}

$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const msg = $('submit-msg');
  msg.className = 'msg';
  try {
    const data = new FormData();
    data.append('files', $('manifest').files[0]);
    data.append('files', $('delivery').files[0]);
    data.append('params', '{}');
    const job = await api('/api/jobs', { method: 'POST', body: data }); // Content-Type выставит браузер
    msg.textContent = `Задание принято. Номер: ${job.id}`;
    show(job.id);
    loadList();
  } catch (error) {
    msg.className = 'msg err';
    msg.textContent = error.message;
  }
});
$('refresh').addEventListener('click', loadList);
$('lookup-btn').addEventListener('click', () => { const id = $('lookup').value.trim(); if (id) show(id); });

loadList();
setInterval(loadList, 5000);
if (location.hash.length > 1) show(decodeURIComponent(location.hash.slice(1))); // восстановление после перезагрузки страницы
