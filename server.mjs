// HTTP API. Принимает файлы и создаёт задание; саму проверку выполняет worker.mjs.
import express from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { config, jobDir } from './src/config.mjs';
import { openDb, toJob } from './src/db.mjs';
import { log } from './src/log.mjs';

const db = openDb(config.dataDir);
await mkdir(path.join(config.dataDir, 'jobs'), { recursive: true });

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const ROLES = ['manifest', 'delivery'];

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const storage = multer.diskStorage({
  destination(req, file, cb) {
    const dir = path.join(jobDir(req.jobId), 'input');
    mkdir(dir, { recursive: true }).then(() => cb(null, dir), cb);
  },
  // Имя на диске создаёт сервер; имя от пользователя путём не становится.
  filename(req, file, cb) {
    req.fileCounter = (req.fileCounter ?? 0) + 1;
    cb(null, `${req.fileCounter}.bin`);
  },
});
const upload = multer({
  storage,
  limits: { files: config.limits.maxFiles, fileSize: config.limits.maxFileBytes, fields: 10, fieldSize: 64 * 1024, parts: 30 },
}).array('files', config.limits.maxFiles);

const displayName = (raw) =>
  Buffer.from(raw, 'latin1').toString('utf8').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200);

const app = express();
app.disable('x-powered-by');

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', version: config.version, topic: config.topic });
});

app.post('/api/jobs',
  (req, res, next) => { req.jobId = randomUUID(); next(); },
  upload,
  async (req, res) => {
    // Параметры проверяются при приёме: у темы 14 их нет, допустим только пустой объект.
    let params = {};
    if (req.body?.params !== undefined) {
      try {
        params = JSON.parse(req.body.params);
      } catch {
        throw new ApiError(400, 'invalid_params', 'Поле params не является корректным JSON');
      }
    }
    if (params === null || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).length > 0) {
      throw new ApiError(400, 'invalid_params', 'У этой темы нет параметров: params должен быть пустым объектом {}');
    }
    const files = req.files ?? [];
    if (files.length !== ROLES.length) {
      throw new ApiError(400, 'invalid_files', 'Нужно ровно два файла в поле files: сначала manifest.json, затем ZIP-архив');
    }
    const total = files.reduce((sum, f) => sum + f.size, 0);
    if (total > config.limits.maxTotalBytes) {
      throw new ApiError(413, 'too_large', 'Суммарный размер файлов превышает 50 MiB');
    }
    // stored — фактическое имя на диске: порядок завершения записи может отличаться от порядка полей формы.
    const inputs = files.map((f, i) => ({ index: i + 1, role: ROLES[i], name: displayName(f.originalname), size: f.size, stored: f.filename }));
    const createdAt = new Date().toISOString();
    db.prepare('INSERT INTO jobs (id, state, created_at, params, inputs) VALUES (?, ?, ?, ?, ?)')
      .run(req.jobId, 'queued', createdAt, JSON.stringify(params), JSON.stringify(inputs));
    req.jobAccepted = true;
    log('job_accepted', { jobId: req.jobId, inputBytes: total });
    res.status(202).json({ id: req.jobId, state: 'queued' });
  });

app.get('/api/jobs', (req, res) => {
  const rows = db.prepare('SELECT * FROM jobs ORDER BY seq DESC LIMIT 100').all();
  res.json({ jobs: rows.map(toJob) });
});

app.get('/api/jobs/:id', (req, res) => {
  const row = ID_PATTERN.test(req.params.id) ? db.prepare('SELECT * FROM jobs WHERE id = ?').get(req.params.id) : null;
  if (!row) throw new ApiError(404, 'not_found', 'Задание с таким номером не найдено');
  res.json(toJob(row));
});

app.get('/api/jobs/:id/results/:name', (req, res) => {
  const row = ID_PATTERN.test(req.params.id) ? db.prepare('SELECT * FROM jobs WHERE id = ?').get(req.params.id) : null;
  if (!row) throw new ApiError(404, 'not_found', 'Задание с таким номером не найдено');
  if (row.state === 'queued' || row.state === 'running') {
    throw new ApiError(409, 'not_ready', 'Задание ещё не завершено, результат пока недоступен');
  }
  // Файл выбирается по списку результатов этого задания, а не по пути из запроса.
  const item = JSON.parse(row.results).find((r) => r.name === req.params.name);
  if (row.state !== 'succeeded' || !item) {
    throw new ApiError(404, 'not_found', 'Такого результата у задания нет');
  }
  res.sendFile(path.join(jobDir(row.id), 'results', item.name), {
    dotfiles: 'deny',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${item.name}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
});

app.use('/api', (req, res) => {
  throw new ApiError(404, 'not_found', 'Такого адреса нет');
});

if (config.servePublic) app.use(express.static(path.join(config.root, 'public')));

app.use(async (err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (req.jobId && !req.jobAccepted) {
    await rm(jobDir(req.jobId), { recursive: true, force: true }).catch(() => {});
  }
  let status = err.status ?? 500;
  let code = err.code ?? 'internal_error';
  let message = err.message;
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') { status = 413; code = 'too_large'; message = 'Файл больше 10 MiB'; }
    else if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
      status = 400; code = 'invalid_files'; message = 'Файлы нужно передавать в поле files, не более 10 штук';
    } else { status = 400; code = 'invalid_request'; message = 'Некорректная форма запроса'; }
  } else if (!(err instanceof ApiError)) {
    if (err.type === 'entity.too.large') { status = 413; code = 'too_large'; message = 'Запрос слишком велик'; }
    else if (status >= 500) { log('api_error', { path: req.path, message: String(err.message) }); message = 'Внутренняя ошибка сервера'; }
  }
  res.status(status).json({ error: { code, message } });
});

const server = app.listen(config.port, config.host, () => {
  log('api_started', { host: config.host, port: config.port, pid: process.pid, version: config.version });
});
server.requestTimeout = 60_000;
server.headersTimeout = 10_000;

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    log('api_stopping', { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  });
}
