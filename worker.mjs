// Обработчик очереди. Берёт задания из SQLite и запускает для каждого отдельный
// дочерний процесс src/run-job.mjs (без оболочки, аргументы — массивом).
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { config, jobDir } from './src/config.mjs';
import { openDb, transaction } from './src/db.mjs';
import { log } from './src/log.mjs';

const db = openDb(config.dataDir);
const active = new Map(); // id -> { child, timer }
let stopping = false;

const now = () => new Date().toISOString();

const INTERRUPTED = 'Обработка прервана остановкой или сбоем обработчика; отправьте файлы заново как новое задание';

// ---------- восстановление после аварии ----------

function isOurChild(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('run-job.mjs');
  } catch {
    return false; // процесса нет или /proc недоступен
  }
}

async function recover() {
  const rows = db.prepare("SELECT id, pid FROM jobs WHERE state = 'running'").all();
  for (const row of rows) {
    // Сначала убеждаемся, что прежний дочерний процесс завершён.
    if (row.pid && isOurChild(row.pid)) {
      try { process.kill(row.pid, 'SIGKILL'); } catch { /* уже завершился */ }
      for (let i = 0; i < 30 && isOurChild(row.pid); i++) await new Promise((r) => setTimeout(r, 100));
    }
    await rm(path.join(jobDir(row.id), 'results'), { recursive: true, force: true });
    db.prepare(`UPDATE jobs SET state='failed', finished_at=?, error_code='interrupted', error_message=?, pid=NULL
                WHERE id=? AND state='running'`).run(now(), INTERRUPTED, row.id);
    log('job_interrupted', { jobId: row.id, reason: 'recovery_on_start' });
  }
}

// ---------- выдача и завершение заданий ----------

function claim() {
  return transaction(db, () => {
    const row = db.prepare("SELECT * FROM jobs WHERE state = 'queued' ORDER BY seq LIMIT 1").get();
    if (!row) return null;
    db.prepare("UPDATE jobs SET state='running', started_at=? WHERE id=? AND state='queued'").run(now(), row.id);
    return row;
  });
}

function fail(id, code, message) {
  db.prepare(`UPDATE jobs SET state='failed', finished_at=?, error_code=?, error_message=?, pid=NULL
              WHERE id=? AND state='running'`).run(now(), code, message, id);
  log('job_failed', { jobId: id, code });
}

async function finalize(id, { code, signal, timedOut, stderr }) {
  const dir = jobDir(id);
  if (timedOut) return fail(id, 'timeout', `Превышено максимальное время обработки (${config.jobTimeoutMs} мс)`);
  if (stopping && signal) return fail(id, 'interrupted', INTERRUPTED);
  if (code === 0) {
    try {
      const resultsDir = path.join(dir, 'results');
      const names = (await readdir(resultsDir)).filter((n) => n === 'verification.json');
      if (names.length === 0) return fail(id, 'result_missing', 'Обработка завершилась без файла результата');
      const results = [];
      for (const name of names) results.push({ name, size: (await stat(path.join(resultsDir, name))).size });
      const report = JSON.parse(await readFile(path.join(resultsDir, 'verification.json'), 'utf8'));
      db.prepare(`UPDATE jobs SET state='succeeded', finished_at=?, results=?, summary=?, pid=NULL
                  WHERE id=? AND state='running'`).run(now(), JSON.stringify(results), JSON.stringify(report.summary), id);
      log('job_succeeded', { jobId: id, verdict: report.summary.verdict });
      return;
    } catch (error) {
      return fail(id, 'result_unreadable', `Не удалось прочитать результат: ${error.message}`);
    }
  }
  if (code === 3) {
    try {
      const err = JSON.parse(await readFile(path.join(dir, 'error.json'), 'utf8'));
      return fail(id, String(err.code), String(err.message));
    } catch { /* файл ошибки не появился — считаем сбоем */ }
  }
  log('job_crash', { jobId: id, code, signal, stderr: stderr.slice(-500) });
  return fail(id, 'worker_crash', `Процесс обработки завершился аварийно (code=${code}, signal=${signal})`);
}

async function start(row) {
  const dir = jobDir(row.id);
  const resultsDir = path.join(dir, 'results');
  await rm(resultsDir, { recursive: true, force: true });
  await rm(path.join(dir, 'error.json'), { force: true });
  await mkdir(resultsDir, { recursive: true });
  const inputs = JSON.parse(row.inputs);
  const stored = (role) => path.join(dir, 'input', inputs.find((i) => i.role === role).stored ?? `${inputs.find((i) => i.role === role).index}.bin`);
  const child = spawn(process.execPath, [
    path.join(config.root, 'src', 'run-job.mjs'),
    stored('manifest'),
    stored('delivery'),
    resultsDir,
    path.join(dir, 'error.json'),
  ], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { PATH: process.env.PATH, TEST_DELAY_MS: String(config.testDelayMs) },
  });
  let stderr = '';
  let timedOut = false;
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, config.jobTimeoutMs);
  active.set(row.id, { child, timer });
  let finished = false;
  const done = async (info) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    try { await finalize(row.id, { ...info, timedOut, stderr }); }
    catch (error) { log('finalize_error', { jobId: row.id, message: String(error.message) }); }
    active.delete(row.id);
  };
  child.on('error', (error) => { log('spawn_error', { jobId: row.id, message: String(error.message) }); done({ code: null, signal: null }); });
  child.on('close', (code, signal) => done({ code, signal }));
  if (child.pid) {
    db.prepare('UPDATE jobs SET pid=? WHERE id=?').run(child.pid, row.id);
    log('job_started', { jobId: row.id, pid: child.pid });
  }
}

function tick() {
  if (stopping) return;
  try {
    while (active.size < config.maxConcurrent) {
      const row = claim();
      if (!row) break;
      start(row).catch((error) => {
        log('start_error', { jobId: row.id, message: String(error.message) });
        fail(row.id, 'start_failed', 'Не удалось запустить обработку');
        active.delete(row.id);
      });
      active.set(row.id, active.get(row.id) ?? {}); // занять слот сразу, до готовности start()
    }
  } catch (error) {
    log('db_error', { message: String(error.message) });
  }
}

await recover();
log('worker_started', { pid: process.pid, maxConcurrent: config.maxConcurrent, jobTimeoutMs: config.jobTimeoutMs, testDelayMs: config.testDelayMs });
const interval = setInterval(tick, 500);
tick();

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  clearInterval(interval);
  log('worker_stopping', { signal, running: active.size });
  for (const { child } of active.values()) child?.kill('SIGKILL');
  for (let i = 0; i < 50 && active.size > 0; i++) await new Promise((r) => setTimeout(r, 100));
  process.exit(0);
}
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => shutdown(signal));
