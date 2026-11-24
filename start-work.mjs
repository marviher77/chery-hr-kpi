import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { emitKeypressEvents } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createApp } from './server.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));

function adminSetup(filename) {
  if (!existsSync(filename)) throw new Error('Рабочая база hrkpi.sqlite не найдена. Проверьте каталог data или значение HRKPI_DATA_DIR.');
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    const admin = database.prepare("SELECT 1 FROM users WHERE role='ADMIN' AND is_active=1 AND deleted_at IS NULL LIMIT 1").get();
    if (admin) return null;
    const email = process.env.HRKPI_ADMIN_EMAIL?.trim() || database.prepare("SELECT value FROM settings WHERE key='initial_admin_email'").get()?.value?.trim();
    if (!email) throw new Error('Для создания первого администратора задайте HRKPI_ADMIN_EMAIL.');
    return email;
  } finally {
    database.close();
  }
}

function readPassword() {
  const input = process.stdin;
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    throw new Error('Задайте HRKPI_ADMIN_PASSWORD или запустите рабочую версию в интерактивном терминале.');
  }
  return new Promise((resolve, reject) => {
    const characters = [];
    const oldRawMode = input.isRaw;
    emitKeypressEvents(input);
    input.setRawMode(true);
    function finish(error) {
      input.removeListener('keypress', onKey);
      input.setRawMode(oldRawMode);
      input.pause();
      process.stdout.write('\n');
      const password = characters.join('');
      characters.length = 0;
      if (error) reject(error);
      else resolve(password);
    }
    function onKey(text, key) {
      if (key?.ctrl && key.name === 'c') {
        finish(Object.assign(new Error('Настройка отменена.'), { code: 'ABORTED' }));
      } else if (key?.name === 'return' || key?.name === 'enter') {
        finish();
      } else if (key?.name === 'backspace') {
        if (characters.pop()) process.stdout.write('\b \b');
      } else if (text && !key?.ctrl && !key?.meta && !/[\u0000-\u001f\u007f-\u009f]/u.test(text)) {
        const pressed = Array.from(text);
        characters.push(...pressed);
        process.stdout.write('*'.repeat(pressed.length));
      }
    }
    input.on('keypress', onKey);
    process.stdout.write('Задайте пароль первого администратора (12–128 символов, буквы и цифры): ');
    input.resume();
  });
}

try {
  const directory = resolve(process.env.HRKPI_DATA_DIR || resolve(root, 'data'));
  const filename = resolve(directory, 'hrkpi.sqlite');
  const bootstrapEmail = adminSetup(filename);
  const bootstrapPassword = bootstrapEmail ? process.env.HRKPI_ADMIN_PASSWORD || await readPassword() : undefined;
  const secure = process.env.HRKPI_SECURE_COOKIE === '1';
  const host = process.env.HRKPI_HOST || '127.0.0.1';
  const port = Number(process.env.HRKPI_PORT || 8765);
  const origin = process.env.HRKPI_ORIGIN;
  const { server, close } = createApp({ filename, secure, origin, allowDomains: process.env.HRKPI_DOMAINS, bootstrapEmail, bootstrapPassword });
  server.once('error', error => {
    close();
    process.exitCode = 1;
    console.error('Не удалось открыть рабочее приложение. Проверьте настройки адреса и порта.', error.code ?? '');
  });
  server.listen(port, host, () => {
    const address = isIP(host) === 6 ? `[${host}]` : host;
    console.log(`Chery HR KPI · ${origin || `http://${address}:${server.address().port}`}`);
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = error.code === 'ABORTED' ? 130 : 1;
}
