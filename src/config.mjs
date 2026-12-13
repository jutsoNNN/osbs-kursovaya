import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MiB = 1024 * 1024;

function integer(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Переменная ${name} должна быть целым числом от ${min} до ${max}, получено: ${raw}`);
  }
  return value;
}

// Версия берётся из файла VERSION рядом с кодом, чтобы /api/health и установленный выпуск совпадали.
function readVersion() {
  try {
    const text = readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
    if (text) return text;
  } catch { /* файла нет */ }
  return process.env.APP_VERSION || 'dev';
}

export const config = {
  root,
  topic: '14',
  version: readVersion(),
  host: process.env.HOST || '127.0.0.1',
  port: integer('PORT', 3000, 1, 65535),
  dataDir: process.env.DATA_DIR || '/var/lib/filelab',
  maxConcurrent: integer('MAX_CONCURRENT_JOBS', 1, 1, 8),
  jobTimeoutMs: integer('JOB_TIMEOUT_MS', 120_000, 1000, 3_600_000),
  testDelayMs: integer('TEST_DELAY_MS', 0, 0, 60_000), // тестовая задержка перед операцией, по умолчанию выключена
  servePublic: process.env.SERVE_PUBLIC === '1',       // для локальной разработки без Nginx
  limits: { maxFiles: 10, maxFileBytes: 10 * MiB, maxTotalBytes: 50 * MiB },
};

export const jobDir = (id) => path.join(config.dataDir, 'jobs', id);
