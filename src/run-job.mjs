// Дочерний процесс: выполняет ОДНО задание и завершается.
// Аргументы: manifestPath zipPath resultsDir errorFile
// Коды выхода: 0 — результат записан; 3 — ожидаемая ошибка данных (см. errorFile); иное — сбой.
import { writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { verify, VerifyError } from './verify.mjs';

const [manifestPath, zipPath, resultsDir, errorFile] = process.argv.slice(2);

// Тестовая задержка: включается только администратором через TEST_DELAY_MS, не является вычислением.
const delay = Number(process.env.TEST_DELAY_MS || 0);
if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));

async function writeAtomically(target, text) {
  const temporary = `${target}.part`;
  await writeFile(temporary, text);
  await rename(temporary, target); // до rename готового файла с таким именем нет
}

try {
  const report = await verify({ manifestPath, zipPath });
  await writeAtomically(path.join(resultsDir, 'verification.json'), JSON.stringify(report, null, 2) + '\n');
} catch (error) {
  if (error instanceof VerifyError) {
    await writeAtomically(errorFile, JSON.stringify({ code: error.code, message: error.message }));
    process.exit(3);
  }
  console.error(error?.stack || String(error));
  process.exit(1);
}
