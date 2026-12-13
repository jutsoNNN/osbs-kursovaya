// Одна строка JSON на событие; читается через journalctl. Содержимое файлов не логируется.
export function log(event, fields = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}
