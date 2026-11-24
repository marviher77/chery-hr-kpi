import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

const [action, filename, target] = process.argv.slice(2);
if (!['backup','check','cleanup'].includes(action) || !filename || action==='backup' && !target) {
  console.error('node maintenance.mjs backup data/hrkpi.sqlite /path/to/new-backup.sqlite');
  console.error('node maintenance.mjs check data/hrkpi.sqlite');
  console.error('node maintenance.mjs cleanup data/hrkpi.sqlite');
  process.exit(2);
}
const source=resolve(filename);
if (!existsSync(source)) throw new Error('Указанный файл базы данных не найден.');
const database=new DatabaseSync(source,{readOnly:action!=='cleanup'});
try {
  if (action==='backup') {
    const destination=resolve(target);
    if (existsSync(destination)) throw new Error('Выберите новое имя для резервной копии.');
    await backup(database,destination);
    console.log(destination);
  } else if (action==='check') {
    const check=database.prepare('PRAGMA integrity_check').all();
    const references=database.prepare('PRAGMA foreign_key_check').all();
    if (check.length!==1 || check[0].integrity_check!=='ok' || references.length) throw new Error('Нарушена целостность базы данных.');
    console.log('Целостность базы подтверждена.');
  } else {
    const now=new Date().toISOString();
    database.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE;');
    try {
      const clean = database.prepare('UPDATE workbook_jobs SET plan=NULL,file=NULL WHERE expires_at<=? AND (plan IS NOT NULL OR file IS NOT NULL)').run(now);
      database.prepare('DELETE FROM sessions WHERE expires_at<=?').run(now);
      database.prepare('DELETE FROM password_tokens WHERE expires_at<=?').run(now);
      database.prepare('DELETE FROM attempts WHERE expires_at<=?').run(Date.now());
      database.exec('COMMIT;');
      console.log(`Очищено временных заданий Excel: ${clean.changes}.`);
    } catch (error) { database.exec('ROLLBACK;'); throw error; }
  }
} finally { database.close(); }
