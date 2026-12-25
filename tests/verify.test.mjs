import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verify, VerifyError } from '../src/verify.mjs';
import { makeZip, sha256 } from './zipbuilder.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => path.join(here, 'fixtures', 'case14', name);

async function run(manifest, zipBytes, limits) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'verify-'));
  try {
    const m = path.join(dir, 'manifest.json');
    const z = path.join(dir, 'delivery.zip');
    await writeFile(m, typeof manifest === 'string' || Buffer.isBuffer(manifest) ? manifest : JSON.stringify(manifest));
    await writeFile(z, zipBytes);
    return await verify({ manifestPath: m, zipPath: z, limits });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const entry = (name, content) => ({ name, size: Buffer.byteLength(content), sha256: sha256(content) });
const rejects = (promise, code) => assert.rejects(promise, (e) => e instanceof VerifyError && e.code === code, `ожидался код ${code}`);

test('контрольный случай 14: matched/modified/missing/extra', async () => {
  const expected = JSON.parse(await readFile(fixture('expected.json'), 'utf8')).facts;
  const report = await verify({ manifestPath: fixture('manifest.json'), zipPath: fixture('delivery.zip') });
  const by = (status) => report.files.filter((f) => f.status === status).map((f) => f.path);
  assert.deepEqual(by('matched'), expected.matched);
  assert.deepEqual(by('modified'), expected.modified);
  assert.deepEqual(by('missing'), expected.missing);
  assert.deepEqual(by('extra'), expected.extra);
  const b = report.files.find((f) => f.path === 'b.txt');
  assert.equal(b.checks.size, expected.bSizeMatches);
  assert.equal(b.checks.sha256, expected.bHashMatches);
  assert.deepEqual(b.failedChecks, ['sha256']);
  assert.equal(report.summary.verdict, 'mismatch');
  assert.deepEqual([report.summary.matched, report.summary.modified, report.summary.missing, report.summary.extra], [1, 1, 1, 1]);
});

test('замена файла другим того же размера обнаруживается только по хэшу', async () => {
  const r = await run([entry('x.bin', 'AAAA')], makeZip([{ name: 'x.bin', data: 'BBBB' }]));
  assert.equal(r.files[0].status, 'modified');
  assert.deepEqual(r.files[0].failedChecks, ['sha256']);
});

test('другой размер и другой хэш: обе проверки не сходятся', async () => {
  const r = await run([entry('x.bin', 'AAAA')], makeZip([{ name: 'x.bin', data: 'BB' }]));
  assert.deepEqual(r.files[0].failedChecks, ['size', 'sha256']);
});

test('полное совпадение, вложенные каталоги и записи-каталоги', async () => {
  const r = await run(
    [entry('dir/one.txt', 'один'), entry('two.txt', '')],
    makeZip([{ name: 'dir/', data: '', mode: 0o040755 }, { name: 'two.txt', data: '' }, { name: 'dir/one.txt', data: 'один' }]),
  );
  assert.equal(r.summary.verdict, 'match');
  assert.deepEqual(r.files.map((f) => f.path), ['dir/one.txt', 'two.txt']); // порядок манифеста
});

test('хэш в верхнем регистре принимается', async () => {
  const m = [{ ...entry('a.txt', 'abc'), sha256: sha256('abc').toUpperCase() }];
  assert.equal((await run(m, makeZip([{ name: 'a.txt', data: 'abc' }]))).summary.verdict, 'match');
});

test('пустой манифест и пустой архив — успешный пустой отчёт', async () => {
  const r = await run([], makeZip([]));
  assert.equal(r.summary.verdict, 'match');
  assert.deepEqual(r.files, []);
});

test('лишние файлы сортируются по кодовым точкам', async () => {
  const r = await run([], makeZip([{ name: 'b', data: '1' }, { name: 'B', data: '1' }, { name: 'я', data: '1' }]));
  assert.deepEqual(r.files.map((f) => f.path), ['B', 'b', 'я']);
});

test('порядок записей в архиве не влияет на результат', async () => {
  const m = [entry('a', '1'), entry('b', '2')];
  const one = await run(m, makeZip([{ name: 'a', data: '1' }, { name: 'b', data: '2' }]));
  const two = await run(m, makeZip([{ name: 'b', data: '2' }, { name: 'a', data: '1' }]));
  assert.deepEqual(one, two);
});

test('повтор пути в манифесте отклоняется', async () => {
  await rejects(run([entry('a', '1'), entry('a', '1')], makeZip([])), 'manifest_duplicate_path');
});

test('повтор пути в ZIP отклоняется', async () => {
  await rejects(run([entry('a', '1')], makeZip([{ name: 'a', data: '1' }, { name: 'a', data: '2' }])), 'zip_duplicate_path');
});

test('повтор записи каталога в ZIP отклоняется', async () => {
  const dir = { name: 'd/', data: '', mode: 0o040755 };
  await rejects(run([], makeZip([dir, dir])), 'zip_duplicate_path');
  await rejects(run([entry('d/f.txt', 'x')], makeZip([dir, { name: 'd/f.txt', data: 'x' }, dir])), 'zip_duplicate_path');
});

test('имя файла, совпавшее с именем каталога, отклоняется в любом порядке', async () => {
  const dir = { name: 'a/', data: '', mode: 0o040755 };
  await rejects(run([], makeZip([dir, { name: 'a', data: 'x' }])), 'zip_duplicate_path');
  await rejects(run([], makeZip([{ name: 'a', data: 'x' }, dir])), 'zip_duplicate_path');
});

test('повтор каталога после нормализации Unicode отклоняется', async () => {
  const composed = { name: 'caf\u00e9/', data: '', mode: 0o040755 };
  const decomposed = { name: 'cafe\u0301/', data: '', mode: 0o040755 };
  await rejects(run([], makeZip([composed, decomposed])), 'zip_duplicate_path');
});

test('одиночные каталоги и файлы внутри них по-прежнему допустимы', async () => {
  const r = await run(
    [entry('d/e/f.txt', 'x')],
    makeZip([{ name: 'd/', data: '', mode: 0o040755 }, { name: 'd/e/', data: '', mode: 0o040755 }, { name: 'd/e/f.txt', data: 'x' }]),
  );
  assert.equal(r.summary.verdict, 'match');
});

for (const [title, name] of [['../', '../escape.txt'], ['вложенный ..', 'a/../../x'], ['абсолютный путь', '/etc/passwd'], ['буква диска', 'C:/x'], ['обратный слеш', 'a\\b.txt']]) {
  test(`небезопасное имя в ZIP (${title}) отклоняется`, async () => {
    await rejects(run([], makeZip([{ name, data: 'x' }])), 'zip_unsafe_path');
  });
}

test('символьная ссылка в ZIP отклоняется', async () => {
  await rejects(run([], makeZip([{ name: 'link', data: '/etc/passwd', mode: 0o120777 }])), 'zip_symlink');
});

test('зашифрованная запись отклоняется', async () => {
  await rejects(run([], makeZip([{ name: 'a', data: 'x', flags: 1 }])), 'zip_encrypted');
});

test('не ZIP и пустой файл отклоняются', async () => {
  await rejects(run([], Buffer.from('это не архив')), 'zip_invalid');
  await rejects(run([], Buffer.alloc(0)), 'zip_invalid');
});

test('неверный CRC записи отклоняется', async () => {
  await rejects(run([entry('a', 'abc')], makeZip([{ name: 'a', data: 'abc', crc: 12345 }])), 'zip_corrupt');
});

test('лимиты фактического объёма', async () => {
  const zip = makeZip([{ name: 'a', data: '12345678' }]);
  await rejects(run([], zip, { maxEntryBytes: 4 }), 'zip_too_large');
  const two = makeZip([{ name: 'a', data: '12345' }, { name: 'b', data: '12345' }]);
  await rejects(run([], two, { maxTotalBytes: 8 }), 'zip_too_large');
  await rejects(run([], two, { maxZipEntries: 1 }), 'zip_too_many_entries');
});

test('некорректный манифест', async () => {
  const zip = makeZip([]);
  await rejects(run('{не json', zip), 'manifest_invalid');
  await rejects(run(Buffer.from([0xff, 0xfe, 0x00]), zip), 'manifest_invalid');
  await rejects(run({ name: 'a' }, zip), 'manifest_invalid');
  await rejects(run([5], zip), 'manifest_invalid');
  await rejects(run([{ name: 'a', size: -1, sha256: sha256('') }], zip), 'manifest_invalid');
  await rejects(run([{ name: 'a', size: 1.5, sha256: sha256('') }], zip), 'manifest_invalid');
  await rejects(run([{ name: 'a', size: 0, sha256: 'abc' }], zip), 'manifest_invalid');
  await rejects(run([{ name: '../a', size: 0, sha256: sha256('') }], zip), 'manifest_invalid');
  await rejects(run([{ name: '', size: 0, sha256: sha256('') }], zip), 'manifest_invalid');
});
