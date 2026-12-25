// Ядро темы 14: сверка доставленного ZIP с манифестом.
// Ничего не распаковывает на диск: каждая запись архива читается потоком,
// считается её фактический размер и SHA256. Файлы пользователя не изменяются.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';

const MiB = 1024 * 1024;

export const DEFAULT_LIMITS = {
  maxManifestEntries: 1000,
  maxZipEntries: 1000,
  maxEntryBytes: 20 * MiB,   // фактический объём одного файла после распаковки
  maxTotalBytes: 50 * MiB,   // фактический объём всех файлов после распаковки
  maxNameLength: 1024,
};

export class VerifyError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const show = (s) => JSON.stringify(String(s).slice(0, 100));

// Проверка синтаксиса относительного пути (и для манифеста, и для архива).
function pathProblem(name, limits) {
  if (name.length === 0) return 'пустое имя';
  if (name.length > limits.maxNameLength) return 'слишком длинное имя';
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'управляющие символы';
  if (name.includes('\\')) return 'обратный слеш';
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return 'абсолютный путь';
  for (const segment of name.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return 'недопустимый сегмент пути';
  }
  return null;
}

function compareCodePoints(a, b) {
  const A = Array.from(a);
  const B = Array.from(b);
  const n = Math.min(A.length, B.length);
  for (let i = 0; i < n; i++) {
    if (A[i] !== B[i]) return A[i].codePointAt(0) - B[i].codePointAt(0);
  }
  return A.length - B.length;
}

// ---------- манифест ----------

export function parseManifest(buffer, limits = DEFAULT_LIMITS) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new VerifyError('manifest_invalid', 'Манифест не является корректным UTF-8');
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new VerifyError('manifest_invalid', 'Манифест не является корректным JSON');
  }
  if (!Array.isArray(data)) {
    throw new VerifyError('manifest_invalid', 'Манифест должен быть JSON-массивом записей {name, size, sha256}');
  }
  if (data.length > limits.maxManifestEntries) {
    throw new VerifyError('manifest_invalid', `В манифесте больше ${limits.maxManifestEntries} записей`);
  }
  const expected = new Map(); // ключ: имя в NFC
  data.forEach((item, i) => {
    const where = `запись ${i + 1}`;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new VerifyError('manifest_invalid', `Манифест, ${where}: ожидался объект`);
    }
    if (typeof item.name !== 'string') {
      throw new VerifyError('manifest_invalid', `Манифест, ${where}: name должен быть строкой`);
    }
    const problem = pathProblem(item.name, limits);
    if (problem) {
      throw new VerifyError('manifest_invalid', `Манифест, ${where}: недопустимый путь (${problem}): ${show(item.name)}`);
    }
    if (!Number.isSafeInteger(item.size) || item.size < 0) {
      throw new VerifyError('manifest_invalid', `Манифест, ${where}: size должен быть неотрицательным целым`);
    }
    if (typeof item.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(item.sha256)) {
      throw new VerifyError('manifest_invalid', `Манифест, ${where}: sha256 должен быть строкой из 64 шестнадцатеричных цифр`);
    }
    const key = item.name.normalize('NFC');
    if (expected.has(key)) {
      throw new VerifyError('manifest_duplicate_path', `Повтор пути в манифесте: ${show(item.name)}`);
    }
    expected.set(key, { name: item.name, size: item.size, sha256: item.sha256.toLowerCase() });
  });
  return expected;
}

// ---------- архив ----------

function decodeEntryName(entry) {
  const raw = entry.fileName; // Buffer, потому что decodeStrings: false
  if (raw.every((byte) => byte < 0x80)) return raw.toString('latin1');
  if (entry.generalPurposeBitFlag & 0x800) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      throw new VerifyError('zip_invalid', 'Имя файла в архиве помечено как UTF-8, но не является им');
    }
  }
  throw new VerifyError('zip_invalid', 'Имя файла в архиве не в UTF-8 (такая кодировка не поддерживается)');
}

function hashEntry(zip, entry, maxBytes) {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err) return reject(new VerifyError('zip_corrupt', 'Не удалось открыть запись архива'));
      const hash = createHash('sha256');
      let size = 0;
      let crc = 0;
      let settled = false;
      const finish = (fn, value) => { if (!settled) { settled = true; fn(value); } };
      stream.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          stream.destroy();
          return finish(reject, new VerifyError('zip_too_large', 'Фактический размер файла в архиве превышает лимит'));
        }
        hash.update(chunk);
        crc = crc32(chunk, crc);
      });
      stream.on('error', () => finish(reject, new VerifyError('zip_corrupt', 'Запись архива повреждена или её размер не совпадает с заголовком')));
      stream.on('end', () => {
        if (crc !== entry.crc32) {
          return finish(reject, new VerifyError('zip_corrupt', 'Контрольная сумма CRC32 записи архива не совпадает'));
        }
        finish(resolve, { size, sha256: hash.digest('hex') });
      });
    });
  });
}

export function readZip(zipPath, limits = DEFAULT_LIMITS) {
  return new Promise((resolve, reject) => {
    yauzl.open(
      zipPath,
      { lazyEntries: true, decodeStrings: false, validateEntrySizes: true, autoClose: true },
      (openError, zip) => {
        if (openError) {
          return reject(new VerifyError('zip_invalid', 'Файл не является корректным ZIP-архивом'));
        }
        const files = new Map(); // ключ: имя в NFC (только файлы)
        const seen = new Set();  // ключи ВСЕХ записей, включая каталоги
        let total = 0;
        let done = false;
        const fail = (error) => {
          if (done) return;
          done = true;
          try { zip.close(); } catch { /* уже закрыт */ }
          reject(error);
        };
        if (zip.entryCount > limits.maxZipEntries) {
          return fail(new VerifyError('zip_too_many_entries', `В архиве больше ${limits.maxZipEntries} записей`));
        }
        zip.on('error', () => fail(new VerifyError('zip_invalid', 'Архив повреждён или имеет неподдерживаемую структуру')));
        zip.on('end', () => {
          if (!done) { done = true; resolve(files); }
        });
        zip.on('entry', async (entry) => {
          try {
            const name = decodeEntryName(entry);
            const isDirectory = name.endsWith('/');
            const bare = isDirectory ? name.slice(0, -1) : name;
            const problem = pathProblem(bare, limits);
            if (problem) throw new VerifyError('zip_unsafe_path', `Небезопасное имя в архиве (${problem}): ${show(name)}`);
            // Повтор пути отклоняется для любой записи: файла, каталога, а также имени файла, совпавшего с именем каталога.
            const key = bare.normalize('NFC');
            if (seen.has(key)) throw new VerifyError('zip_duplicate_path', `Повтор пути в архиве: ${show(name)}`);
            seen.add(key);
            if ((entry.versionMadeBy >> 8) === 3) { // создано в Unix: в старших 16 битах режим файла
              const type = (entry.externalFileAttributes >>> 16) & 0o170000;
              if (type === 0o120000) throw new VerifyError('zip_symlink', `В архиве символьная ссылка: ${show(name)}`);
              if (type !== 0 && type !== 0o100000 && type !== 0o040000) {
                throw new VerifyError('zip_special_file', `В архиве не обычный файл: ${show(name)}`);
              }
            }
            if (!isDirectory) {
              if (entry.isEncrypted()) throw new VerifyError('zip_encrypted', `Запись зашифрована: ${show(name)}`);
              if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
                throw new VerifyError('zip_unsupported', `Неподдерживаемый метод сжатия: ${show(name)}`);
              }
              if (entry.uncompressedSize > limits.maxEntryBytes) {
                throw new VerifyError('zip_too_large', `Файл в архиве слишком велик: ${show(name)}`);
              }
              const stats = await hashEntry(zip, entry, limits.maxEntryBytes);
              total += stats.size;
              if (total > limits.maxTotalBytes) {
                throw new VerifyError('zip_too_large', 'Суммарный фактический объём файлов в архиве превышает лимит');
              }
              files.set(key, { name: bare, ...stats });
            }
            zip.readEntry();
          } catch (error) {
            fail(error instanceof VerifyError ? error : new VerifyError('zip_invalid', 'Не удалось прочитать архив'));
          }
        });
        zip.readEntry();
      },
    );
  });
}

// ---------- сверка ----------

export async function verify({ manifestPath, zipPath, limits = {} }) {
  const L = { ...DEFAULT_LIMITS, ...limits };
  const expected = parseManifest(await readFile(manifestPath), L);
  const actual = await readZip(zipPath, L);

  const files = [];
  const counts = { matched: 0, modified: 0, missing: 0, extra: 0 };

  for (const [key, exp] of expected) {
    const act = actual.get(key);
    if (!act) {
      counts.missing++;
      files.push({
        path: exp.name, status: 'missing',
        expected: { size: exp.size, sha256: exp.sha256 }, actual: null,
        checks: { present: false }, failedChecks: ['present'],
      });
      continue;
    }
    // Размер и содержимое проверяются независимо друг от друга.
    const checks = { present: true, size: act.size === exp.size, sha256: act.sha256 === exp.sha256 };
    const failedChecks = ['size', 'sha256'].filter((c) => !checks[c]);
    const status = failedChecks.length === 0 ? 'matched' : 'modified';
    counts[status]++;
    files.push({
      path: exp.name, status,
      expected: { size: exp.size, sha256: exp.sha256 },
      actual: { size: act.size, sha256: act.sha256 },
      checks, failedChecks,
    });
  }

  const extras = [...actual].filter(([key]) => !expected.has(key)).map(([, act]) => act);
  extras.sort((a, b) => compareCodePoints(a.name, b.name));
  for (const act of extras) {
    counts.extra++;
    files.push({
      path: act.name, status: 'extra', expected: null,
      actual: { size: act.size, sha256: act.sha256 },
      checks: { inManifest: false }, failedChecks: ['inManifest'],
    });
  }

  return {
    topic: '14',
    summary: {
      expectedFiles: expected.size,
      deliveredFiles: actual.size,
      ...counts,
      verdict: counts.modified + counts.missing + counts.extra === 0 ? 'match' : 'mismatch',
    },
    files,
  };
}
