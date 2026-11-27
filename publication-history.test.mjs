import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrate } from './migrations.mjs';
import { historicalTablesToDetach } from './publication-history.mjs';

const schema=readFileSync(new URL('./schema.sql',import.meta.url),'utf8');

test('Upgrading an existing database detaches history without losing snapshots, period pointers or protections', t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const prior=schema
    .replace('team_id TEXT NOT NULL,category','team_id TEXT NOT NULL REFERENCES teams(id),category')
    .replaceAll('brand_id TEXT,version INTEGER NOT NULL','brand_id TEXT REFERENCES brands(id),version INTEGER NOT NULL')
    .replaceAll('employee_id TEXT NOT NULL,payload','employee_id TEXT NOT NULL REFERENCES employees(id),payload')
    .replaceAll("calculation_type TEXT NOT NULL DEFAULT 'RATIO' CHECK(calculation_type IN ('RATIO','TOP_RANK','BINARY')),value_unit TEXT,",'');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(prior);
  db.exec(`INSERT INTO brands(id,code,name) VALUES ('b','TEST','Test brand');
    INSERT INTO departments(id,brand_id,code,name) VALUES ('d','b','DEP','Test department');
    INSERT INTO teams(id,department_id,code,name) VALUES ('t','d','TM','Test team');
    INSERT INTO employees(id,employee_key,full_name) VALUES ('e','E-1','Test employee');
    INSERT INTO assignments(id,employee_id,team_id,category,effective_from,effective_to) VALUES ('a','e','t','BUSINESS','2026-07-01','2026-08-01');
    INSERT INTO months(month) VALUES ('2026-07');
    INSERT INTO quarters(quarter) VALUES ('2026-Q3');
    INSERT INTO tasks(id,month,employee_id,title,weight_pct,completion_pct,created_at,updated_at)
      VALUES ('task','2026-07','e','Legacy task','100.00','86.00','2026-07-01','2026-07-01');
    INSERT INTO quarter_goals(id,quarter,employee_id,title,weight_pct,value_target,value_fact,created_at,updated_at)
      VALUES ('goal','2026-Q3','e','Legacy goal','100.00','50','60','2026-07-01','2026-07-01');
    INSERT INTO month_publications VALUES ('m','2026-07','b',1,'2026-08-01','admin','export',NULL,'2026-08-01','source');
    INSERT INTO quarter_publications VALUES ('q','2026-Q3','b',1,'2026-10-01','[]');
    INSERT INTO month_results VALUES ('m','e','{"kpi_pct":"100.00"}');
    INSERT INTO quarter_results VALUES ('q','e','{"kpi_pct":"100.00"}');
    INSERT INTO month_brand_states VALUES ('2026-07','b','LOCKED',2,'m');
    INSERT INTO quarter_brand_states VALUES ('2026-Q3','b','q');
    UPDATE months SET status='LOCKED',current_publication_id='m' WHERE month='2026-07';
    UPDATE quarters SET current_publication_id='q' WHERE quarter='2026-Q3';`);
  assert.equal(historicalTablesToDetach(db).length,5);
  function contents() {
    return ['assignments','months','quarters','month_publications','quarter_publications','month_results','quarter_results',
      'month_brand_states','quarter_brand_states'].map(table=>db.prepare(`SELECT * FROM ${table}`).all());
  }
  const before=contents();
  db.exec(schema);
  migrate(db,schema,{demo:false});
  assert.deepEqual(historicalTablesToDetach(db),[]);
  assert.deepEqual(contents(),before);
  assert.deepEqual({...db.prepare('SELECT calculation_type,value_unit,completion_pct FROM tasks').get()},
    {calculation_type:'RATIO',value_unit:null,completion_pct:'86.00'});
  assert.deepEqual({...db.prepare('SELECT calculation_type,value_unit,value_target,value_fact FROM quarter_goals').get()},
    {calculation_type:'RATIO',value_unit:null,value_target:'50',value_fact:'60'});
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.throws(()=>db.exec("UPDATE month_results SET payload='{}' WHERE publication_id='m'"),/immutable result/);
  assert.throws(()=>db.exec("DELETE FROM quarter_publications WHERE id='q'"),/immutable publication/);
  assert.throws(()=>db.exec("UPDATE months SET current_publication_id='invalid' WHERE month='2026-07'"),/invalid month publication/);
  assert.throws(()=>db.exec("INSERT INTO assignments(id,employee_id,team_id,category,effective_from) VALUES ('x','e','missing','BUSINESS','2026-08-01')"),/assignment team missing/);
  migrate(db,schema,{demo:false});
  assert.deepEqual(contents(),before);
});
