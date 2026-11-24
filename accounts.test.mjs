import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrate } from './migrations.mjs';
import { createApp } from './server.mjs';

function accountCreator(t, email, options = {}) {
  const { api, close } = createApp({
    ...options, bootstrapEmail: email, bootstrapPassword: 'InitialPassword2026!',
  });
  t.after(close);
  const admin = api.get("SELECT * FROM users WHERE role='ADMIN'");
  const context = {
    user: admin,
    requestId: api.id(),
    reply(data) { return { response: true, data }; },
    audit(...args) { api.audit(context, ...args); },
  };
  return email => api.invoke(context, 'POST', '/users/', { body: { email, role: 'HR' } });
}

test('Production accepts the eight default corporate domains and rejects unrelated domains', t => {
  const create = accountCreator(t, 'it@chery.ru');
  for (const domain of ['chery.ru', 'onivesrus.ru', 'tenet.ru', 'atjrus.ru', 'esteo.ru', 'exeed.ru', 'jeland.ru', 'omoda.ru']) {
    assert.equal(create(` HR@${domain.toUpperCase()} `).email, `hr@${domain}`);
  }
  for (const domain of ['test.ru', 'chery.ru.example.net', 'person.chery.ru']) {
    assert.throws(() => create(`hr@${domain}`), { status: 400, code: 'DOMAIN_NOT_ALLOWED' });
  }
});

test('A configured domain list can still replace the corporate defaults', t => {
  const create = accountCreator(t, 'it@company.example', { allowDomains: ' company.example, backup.example ' });
  assert.equal(create('hr@backup.example').email, 'hr@backup.example');
  assert.throws(() => create('hr@chery.ru'), { status: 400, code: 'DOMAIN_NOT_ALLOWED' });
});

test('The Employee role schema upgrade preserves existing account and session records', t => {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('PRAGMA foreign_keys=ON;');
  const schema=readFileSync(new URL('./schema.sql',import.meta.url),'utf8');
  db.exec(schema.replace(",'EMPLOYEE'",''));
  db.exec(`INSERT INTO users(id,email,password,role,is_active,epoch,created_at,delete_records)
    VALUES ('hr1','hr@tenet.ru','preserved hash','HR',1,3,'2026-01-01T00:00:00Z',1);
    INSERT INTO sessions(digest,user_id,epoch,csrf,expires_at) VALUES ('session','hr1',3,'csrf','2027-01-01T00:00:00Z');`);
  const account=db.prepare('SELECT * FROM users WHERE id=?').get('hr1');
  migrate(db,schema,{demo:false});
  assert.deepEqual(db.prepare('SELECT * FROM users WHERE id=?').get('hr1'),account);
  assert.equal(db.prepare('SELECT count(*) AS count FROM sessions').get().count,1);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  db.prepare('INSERT INTO users(id,email,role,created_at) VALUES (?,?,?,?)').run('employee1','employee@tenet.ru','EMPLOYEE','2026-01-01T00:00:00Z');
});
