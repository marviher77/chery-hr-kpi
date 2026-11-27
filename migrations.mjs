import { detachHistoricalTables, historicalTablesToDetach } from './publication-history.mjs';

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row=>row.name));
}

export function migrate(db, schema, { demo }) {
  const accountTable=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get();
  const oldAccounts=!accountTable.sql.includes("'ADMIN'");
  const upgradeAccounts=!accountTable.sql.includes("'EMPLOYEE'");
  const historicalTables=historicalTablesToDetach(db);
  const rebuild=upgradeAccounts || historicalTables.length>0;
  if (rebuild) db.exec('PRAGMA foreign_keys=OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (upgradeAccounts) {
      const existing=columns(db,'users');
      const definition=schema.match(/^CREATE TABLE IF NOT EXISTS users\(.+$/m)[0];
      db.exec(definition.replace('IF NOT EXISTS users','users_upgrade'));
      if (oldAccounts) {
        const names=['id','email','password','employee_id','role','department_id','team_id','scope_granted_on','is_active','manage_access','version','epoch','created_at','last_login','brand_ids','audit_access','view_scopes','upload_scopes'];
        const firstAdmin=demo ? null : db.prepare("SELECT id FROM users WHERE role='HR' AND is_active=1 AND manage_access=1 ORDER BY created_at,id LIMIT 1").get()?.id ?? null;
        const brands=JSON.stringify(db.prepare('SELECT id FROM brands ORDER BY id').all().map(row=>row.id));
        const overrides={
          role:"CASE WHEN id=:firstAdmin THEN 'ADMIN' ELSE role END",
          brand_ids:"CASE WHEN role='HR' AND id IS NOT :firstAdmin THEN :brands ELSE '[]' END",
          manage_access:"CASE WHEN id=:firstAdmin AND role='HR' THEN 1 ELSE 0 END",
          epoch:'epoch+1',
        };
        const values=names.map(name=>overrides[name] || (existing.has(name)?name:name==='scope_granted_on'?'substr(created_at,1,10)':name==='audit_access'?'0':'NULL'));
        db.prepare(`INSERT INTO users_upgrade(${names.join(',')}) SELECT ${values.join(',')} FROM users`).run({firstAdmin,brands});
        db.exec('DELETE FROM sessions;');
      } else {
        const fields=[...columns(db,'users_upgrade')].filter(name=>existing.has(name)).join(',');
        db.exec(`INSERT INTO users_upgrade(${fields}) SELECT ${fields} FROM users;`);
      }
      db.exec('DROP TABLE users; ALTER TABLE users_upgrade RENAME TO users;');
    }
    const taskMeasurementFields={
      calculation_type:"TEXT NOT NULL DEFAULT 'RATIO' CHECK(calculation_type IN ('RATIO','TOP_RANK','BINARY'))",
      value_unit:'TEXT',
    };
    for (const [table,fields] of Object.entries({
      tasks:{value_target:'TEXT',value_fact:'TEXT',calc_mode:"TEXT NOT NULL DEFAULT 'LEGACY' CHECK(calc_mode IN ('LEGACY','VALUES'))",source_result:'TEXT',...taskMeasurementFields},
      quarter_goals:taskMeasurementFields,
      employees:{archived_at:'TEXT',directory_brand_id:'TEXT REFERENCES brands(id)',position:'TEXT'},
      users:{deleted_at:'TEXT',delete_records:'INTEGER NOT NULL DEFAULT 0'},
      month_publications:{brand_id:'TEXT'},
      quarter_publications:{brand_id:'TEXT'},
      audit_events:{brand_ids:"TEXT NOT NULL DEFAULT '[]'"},
    })) {
      const present=columns(db,table);
      for (const [name,definition] of Object.entries(fields)) if (!present.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
    detachHistoricalTables(db,schema,historicalTables);
    if (rebuild && db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Migration would leave broken references');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    if (rebuild) db.exec('PRAGMA foreign_keys=ON');
  }
}
