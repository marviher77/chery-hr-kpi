import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { bootstrap } from './accounts.mjs';
import { createApp } from './server.mjs';

const demoPassword='CheryDemo2026!';

function actor(app) {
  const cookies=new Map();
  let csrf;
  async function send(path,{method='GET',body,tag,key}={}) {
    const headers={host:'127.0.0.1',cookie:[...cookies].map(([name,value])=>`${name}=${value}`).join('; ')};
    if (csrf && method!=='GET') headers['x-csrftoken']=csrf;
    if (tag) headers['if-match']=tag;
    if (key) headers['idempotency-key']=key;
    if (body!==undefined) headers['content-type']='application/json';
    const url=`/api/v1${path}`;
    const bytes=body===undefined?null:Buffer.from(JSON.stringify(body));
    const req=Object.assign(Readable.from(bytes?[bytes]:[]),{url,method,headers,socket:{remoteAddress:'127.0.0.1'}});
    return new Promise(resolve=>app.server.emit('request',req,{
      headersSent:false,
      writeHead(status,headers) { this.status=status; this.headers=headers; this.headersSent=true; },
      end(bytes) {
        for (const cookie of [this.headers['Set-Cookie']].flat().filter(Boolean)) {
          const item=cookie.split(';')[0], cut=item.indexOf('=');
          cookies.set(item.slice(0,cut),item.slice(cut+1));
        }
        const data=bytes?(this.headers['Content-Type']==='application/vnd.sqlite3'?Buffer.from(bytes):JSON.parse(bytes)):null;
        if (data?.csrf_token) csrf=data.csrf_token;
        resolve({status:this.status,data,tag:this.headers.ETag,headers:this.headers});
      },
    }));
  }
  async function login(name,password=demoPassword) {
    checked(await send('/auth/csrf/'));
    return checked(await send('/auth/login/',{method:'POST',body:{email:`${name}@test.ru`,password}})).data;
  }
  return {send,login};
}

function checked(reply,status=200,code) {
  assert.equal(reply.status,status,Buffer.isBuffer(reply.data)?'SQLite download':JSON.stringify(reply.data));
  if (code) assert.equal(reply.data?.code,code);
  return reply;
}

function setup(t) {
  const app=createApp({demo:true,clock:()=>new Date('2026-11-23T06:00:00Z')});
  t.after(()=>app.close());
  return app;
}

async function write(actor,path,method,body) {
  const {tag}=checked(await actor.send(path));
  return actor.send(path,{method,body,tag});
}

test('Demo data starts in English and legacy demo logins move to test.ru without replacing records',async t=>{
  const app=setup(t), {api}=app;
  const people=api.all('SELECT full_name FROM employees');
  assert.equal(people.length,12);
  for (const row of [...people,...api.all('SELECT position FROM employees'),...api.all('SELECT name FROM departments'),...api.all('SELECT name FROM teams'),...api.all('SELECT title FROM tasks')]) {
    assert.doesNotMatch(Object.values(row)[0],/\p{Script=Cyrillic}/u);
  }
  const before=api.all('SELECT id,email FROM users ORDER BY email');
  assert.deepEqual(before.map(row=>row.email),['admin@test.ru','director@test.ru','hr@test.ru','lead@test.ru']);
  for (const row of before) api.run('UPDATE users SET email=? WHERE id=?',row.email.replace('@test.ru','@chery.example'),row.id);
  const customUser=api.id();
  api.run("INSERT INTO users(id,email,role,created_at) VALUES (?,?,'HR',?)",customUser,'additional@chery.example',api.now());
  const task=api.get('SELECT id FROM tasks LIMIT 1');
  const editedTitle='Сохранённое изменение';
  api.run('UPDATE tasks SET title=? WHERE id=?',editedTitle,task.id);
  bootstrap(api,{demo:true});
  assert.deepEqual(api.all('SELECT id,email FROM users WHERE id<>? ORDER BY email',customUser),before);
  assert.equal(api.get('SELECT email FROM users WHERE id=?',customUser).email,'additional@test.ru');
  assert.equal(api.get('SELECT title FROM tasks WHERE id=?',task.id).title,editedTitle);
  for (const row of before) assert.equal((await actor(app).login(row.email.split('@')[0])).id,row.id);
});

test('Deleting a login protects the last administrator, revokes existing access and keeps the employee',async t=>{
  const app=setup(t), admin=actor(app), lead=actor(app), hr=actor(app);
  const administrator=await admin.login('admin');
  const former=await lead.login('lead');
  await hr.login('hr');
  checked(await write(admin,`/users/${administrator.id}/`,'DELETE'),409,'LAST_ADMIN');
  const path=`/users/${former.id}/`;
  const tag=checked(await admin.send(path)).tag;
  const before=checked(await admin.send('/months/2026-10/employees/000422/tasks/')).data;
  const report=checked(await admin.send('/months/2026-10/employees/000422/')).data;
  const job=checked(await lead.send('/workbooks/exports/',{method:'POST',key:randomUUID(),body:{kind:'summary',month:'2026-10'}}),202).data;
  const link=checked(await admin.send(`${path}password-reset/`,{method:'POST'}),201).data.url;
  checked(await hr.send(path,{method:'DELETE',tag}),403);
  checked(await admin.send(path,{method:'DELETE',tag:'"0"'}),412);
  checked(await admin.send(path,{method:'DELETE',tag}),204);
  checked(await admin.send(path),404);
  assert.ok(!checked(await admin.send('/users/')).data.results.some(row=>row.id===former.id));
  checked(await lead.send('/auth/me/'),401);
  checked(await lead.send('/auth/csrf/'));
  checked(await lead.send('/auth/password/reset-confirm/',{method:'POST',body:{token:new URL(link).hash.slice(1),new_password:'UpdatedPass2026!'}}),400,'INVALID_TOKEN');
  checked(await lead.send('/auth/login/',{method:'POST',body:{email:former.email,password:demoPassword}}),401,'INVALID_CREDENTIALS');
  assert.equal(checked(await admin.send('/employees/000422/')).data.id,former.employee_id);
  assert.deepEqual(checked(await admin.send('/months/2026-10/employees/000422/tasks/')).data,before);
  assert.deepEqual(checked(await admin.send('/months/2026-10/employees/000422/')).data,report);
  assert.equal(app.api.get('SELECT owner_id FROM workbook_jobs WHERE id=?',job.id).owner_id,former.id);
  const replacement=checked(await admin.send('/users/',{method:'POST',body:{email:former.email,role:'TEAM_LEAD',employee_id:former.employee_id}}),201).data;
  assert.notEqual(replacement.id,former.id);
  const invite=checked(await admin.send(`/users/${replacement.id}/invite/`,{method:'POST'}),201).data.url;
  const password='ReplacementPass2026!';
  checked(await lead.send('/auth/password/activate/',{method:'POST',body:{token:new URL(invite).hash.slice(1),new_password:password}}),204);
  assert.equal((await lead.login('lead',password)).id,replacement.id);
  checked(await lead.send(`/workbooks/jobs/${job.id}/`),404);
});

test('HR archives within its brand and can delete only safe records with a separate grant',async t=>{
  const app=setup(t), admin=actor(app), hr=actor(app);
  await admin.login('admin');
  const brands=checked(await admin.send('/org/brands/')).data.results;
  const tenet=brands.find(row=>row.code==='TENET'), est=brands.find(row=>row.code==='ESTEO');
  const hrAccount=checked(await admin.send('/users/?q=hr@')).data.results.find(row=>row.role==='HR');
  const hrPath=`/users/${hrAccount.id}/`;
  checked(await write(admin,hrPath,'PATCH',{brand_ids:[tenet.id]}));
  assert.equal((await hr.login('hr')).delete_records,false);
  const addDepartment=async(actor,brand_id,code)=>checked(await actor.send('/org/departments/',{
    method:'POST',body:{brand_id,code,name:code},
  }),201).data;
  const department=await addDepartment(hr,tenet.id,'Lifecycle');
  const foreign=await addDepartment(admin,est.id,'ForeignRecord');
  const departmentPath=`/org/departments/${department.id}/`;
  const team=checked(await hr.send('/org/teams/',{method:'POST',body:{department_id:department.id,code:'Lifecycle',name:'Lifecycle'}}),201).data;
  const teamPath=`/org/teams/${team.id}/`;
  const addWorker=(full_name,effective_from='2026-10-01')=>hr.send('/employees/',{method:'POST',body:{full_name,position:'Sales Specialist',assignment:{team_id:team.id,category:'BUSINESS',effective_from}}});
  const workers=(await Promise.all([addWorker('First Worker'),addWorker('Second Worker')])).map(reply=>checked(reply,201).data);
  assert.ok(workers.every(row=>/^\d{6,}$/.test(row.employee_key)));
  assert.equal(BigInt(workers[1].employee_key)-BigInt(workers[0].employee_key),1n);
  const future=checked(await addWorker('Future Worker','2027-01-15'),201).data;
  const futurePath=`/employees/${future.employee_key}/`;
  const futureTag=checked(await hr.send(futurePath)).tag;
  checked(await write(hr,teamPath,'PATCH',{archived_at:true}),409,'ACTIVE_DEPENDENCIES');
  checked(await write(hr,`/employees/${workers[0].employee_key}/`,'PATCH',{archived_at:true}),409,'ACTIVE_DEPENDENCIES');
  for (const worker of workers) {
    const path=`/employees/${worker.employee_key}/`, {tag}=checked(await hr.send(path));
    checked(await hr.send(`${path}end-assignment/`,{method:'POST',tag,body:{reason:'Lifecycle exercise',effective_to:'2026-11-23'}}));
  }
  checked(await write(hr,teamPath,'PATCH',{archived_at:true}),409,'ACTIVE_DEPENDENCIES');
  checked(await hr.send(`${futurePath}assignments/${future.last_assignment.id}/`,{method:'DELETE',tag:futureTag}),204);
  assert.equal(checked(await hr.send(futurePath)).data.brand_id,tenet.id);
  const workerPath=`/employees/${workers[0].employee_key}/`;
  const archived=checked(await write(hr,workerPath,'PATCH',{archived_at:true})).data;
  assert.ok(archived.archived_at);
  const ordinaryList=checked(await hr.send('/employees/?include_inactive=true')).data.results;
  assert.ok(!ordinaryList.some(row=>row.id===archived.id));
  const archivedList=checked(await hr.send('/employees/?include_archived=true')).data.results;
  assert.ok(archivedList.some(row=>row.id===archived.id));
  assert.equal(checked(await write(hr,workerPath,'PATCH',{archived_at:null})).data.is_active,false);
  checked(await write(hr,departmentPath,'PATCH',{archived_at:true}),409,'ACTIVE_DEPENDENCIES');
  checked(await write(hr,teamPath,'PATCH',{archived_at:true}));
  checked(await write(hr,departmentPath,'PATCH',{archived_at:true}));
  checked(await write(hr,teamPath,'PATCH',{archived_at:null}),409,'PARENT_ARCHIVED');
  checked(await write(hr,departmentPath,'PATCH',{archived_at:null}));
  checked(await write(hr,teamPath,'PATCH',{archived_at:null}));
  checked(await write(hr,futurePath,'DELETE'),403,'DELETE_RECORDS_FORBIDDEN');
  checked(await write(admin,hrPath,'PATCH',{delete_records:true}));
  checked(await hr.send('/auth/me/'),401);
  assert.equal((await hr.login('hr')).delete_records,true);
  checked(await write(hr,workerPath,'DELETE'),409,'LINKED_RECORDS');
  checked(await write(hr,teamPath,'DELETE'),409,'LINKED_RECORDS');
  const foreignPath=`/org/departments/${foreign.id}/`;
  checked(await hr.send(foreignPath,{method:'DELETE',tag:'"1"'}),404);
  checked(await write(hr,futurePath,'DELETE'),204);
  checked(await hr.send(futurePath),404);
  assert.ok(BigInt(checked(await addWorker('Next Worker'),201).data.employee_key)>BigInt(future.employee_key));
  const empty=await addDepartment(hr,tenet.id,'Unused');
  checked(await write(hr,`/org/departments/${empty.id}/`,'DELETE'),204);
  checked(await write(admin,hrPath,'PATCH',{delete_records:false}));
  assert.equal((await hr.login('hr')).delete_records,false);
  const retained=await addDepartment(hr,tenet.id,'Retained');
  checked(await write(hr,`/org/departments/${retained.id}/`,'DELETE'),403,'DELETE_RECORDS_FORBIDDEN');
});

async function auditPath(actor,code,objectId) {
  const result=checked(await actor.send(`/audit-events/?event_code=${code}&object_id=${objectId}`)).data.results;
  assert.ok(result.length,code);
  return `/audit-events/${result[0].id}/`;
}

test('Audit task recovery checks scope, weight, and period, and preserves the archived task and event',async t=>{
  const app=setup(t), admin=actor(app), hr=actor(app);
  await admin.login('admin');
  const month='2026-10', plan=`/months/${month}/employees/000422/tasks/`;
  const [task,companion]=checked(await admin.send(plan)).data.results;
  const resource=`${plan}${task.task_key}/`, remaining=`${plan}${companion.task_key}/`;
  checked(await write(admin,resource,'DELETE'),204);
  checked(await admin.send(resource),404);
  const path=await auditPath(admin,'TASK_ARCHIVED',task.task_key), command=`${path}restore/`;
  const original=checked(await admin.send(path)).data;
  assert.deepEqual(original.recovery,{available:true,reason:null});
  assert.equal(original.delta.before.title,task.title);
  const [brand]=original.brand_ids;
  const other=checked(await admin.send('/org/brands/')).data.results.find(row=>row.id!==brand);
  const hrId=checked(await admin.send('/users/?q=hr@')).data.results[0].id;
  const hrPath=`/users/${hrId}/`;
  await hr.login('hr');
  checked(await hr.send(path),403);
  checked(await write(admin,hrPath,'PATCH',{audit_access:true,brand_ids:[other.id]}));
  await hr.login('hr');
  checked(await hr.send(path),404);
  checked(await hr.send(command,{method:'POST',body:{}}),404);
  checked(await write(admin,hrPath,'PATCH',{brand_ids:[brand]}));
  const reviewer=await hr.login('hr');
  assert.equal(checked(await hr.send(path)).data.recovery.available,true);
  checked(await write(admin,remaining,'PATCH',{weight_pct:'100.00'}));
  assert.equal(checked(await hr.send(path)).data.recovery.available,false);
  checked(await hr.send(command,{method:'POST',body:{}}),409,'WEIGHT_TOTAL_EXCEEDED');
  const ready=`/months/${month}/readiness/?brand_id=${brand}`;
  const {tag}=checked(await admin.send(ready));
  const approval=checked(await admin.send('/workbooks/exports/',{method:'POST',tag,key:randomUUID(),body:{kind:'summary',month,brand_id:brand,approval:true}}),202).data;
  checked(await admin.send(`/months/${month}/lock/`,{method:'POST',tag,body:{brand_id:brand,approval_export_id:approval.id,approval_date:'2026-11-23'}}));
  checked(await hr.send(command,{method:'POST',body:{}}),409,'PERIOD_LOCKED');
  const locked=checked(await admin.send(ready));
  checked(await admin.send(`/months/${month}/reopen/`,{method:'POST',tag:locked.tag,body:{brand_id:brand,reason:'Test correction'}}));
  checked(await write(admin,remaining,'PATCH',{weight_pct:companion.weight_pct}));
  const restored=checked(await hr.send(command,{method:'POST',body:{reason:'Accidental archive'}})).data;
  const updated=checked(await admin.send(resource)).data;
  assert.equal(restored.event_id,original.id);
  assert.equal(updated.task_key,task.task_key);
  assert.equal(updated.title,task.title);
  assert.equal(updated.completion_pct,task.completion_pct);
  assert.equal(updated.weight_pct,task.weight_pct);
  assert.equal(updated.row_version,task.row_version+2);
  const after=checked(await admin.send(path)).data;
  assert.equal(after.recovery.available,false);
  assert.deepEqual(after.delta,original.delta);
  const recovery=checked(await admin.send(await auditPath(admin,'AUDIT_RESTORED',task.task_key))).data;
  assert.equal(recovery.actor_id,reviewer.id);
  assert.equal(recovery.reason,'Accidental archive');
  assert.equal(recovery.delta.original_event_id,original.id);
  checked(await write(admin,resource,'DELETE'),204);
  checked(await hr.send(command,{method:'POST',body:{}}),409,'AUDIT_RESTORE_CONFLICT');
});

test('Audit recovers original employee and department snapshots without overwriting reassigned codes',async t=>{
  const app=setup(t), admin=actor(app);
  await admin.login('admin');
  const {id:brand_id}=checked(await admin.send('/org/brands/')).data.results[0];
  const addDepartment=()=>admin.send('/org/departments/',{method:'POST',body:{brand_id,code:'Recovery',name:'Recovery department'}});
  const department=checked(await addDepartment(),201).data;
  const departmentPath=`/org/departments/${department.id}/`;
  const team=checked(await admin.send('/org/teams/',{method:'POST',body:{department_id:department.id,code:'Recovery',name:'Recovery team'}}),201).data;
  const worker=checked(await admin.send('/employees/',{method:'POST',body:{full_name:'Recovery sample',position:'Specialist',
    assignment:{team_id:team.id,category:'BUSINESS',effective_from:'2027-01-15'}}}),201).data;
  const workerPath=`/employees/${worker.employee_key}/`;
  const creation=await auditPath(admin,'EMPLOYEE_CREATED',worker.id);
  assert.equal(checked(await admin.send(creation)).data.recovery.available,false);
  checked(await admin.send(`${creation}restore/`,{method:'POST',body:{}}),409,'AUDIT_RESTORE_UNAVAILABLE');
  checked(await admin.send(`${workerPath}assignments/${worker.last_assignment.id}/`,{method:'DELETE',tag:checked(await admin.send(workerPath)).tag}),204);
  const archived=checked(await write(admin,workerPath,'PATCH',{archived_at:true})).data;
  checked(await write(admin,workerPath,'DELETE'),204);
  const deleted=await auditPath(admin,'EMPLOYEE_DELETED',worker.id);
  checked(await admin.send(`${deleted}restore/`,{method:'POST',body:{}}));
  const employee=checked(await admin.send(workerPath)).data;
  assert.equal(employee.id,worker.id);
  assert.equal(employee.employee_key,worker.employee_key);
  assert.equal(employee.position,worker.position);
  assert.equal(employee.archived_at,archived.archived_at);
  const archive=await auditPath(admin,'EMPLOYEE_ARCHIVED',worker.id);
  checked(await admin.send(`${archive}restore/`,{method:'POST',body:{}}));
  assert.equal(checked(await admin.send(workerPath)).data.archived_at,null);
  const teamPath=`/org/teams/${team.id}/`;
  checked(await write(admin,teamPath,'PATCH',{archived_at:true}));
  checked(await write(admin,departmentPath,'PATCH',{archived_at:true}));
  const restoreTeam=await auditPath(admin,'ORG_UNIT_UPDATED',team.id);
  checked(await admin.send(`${restoreTeam}restore/`,{method:'POST',body:{}}),409,'PARENT_ARCHIVED');
  const restoreParent=await auditPath(admin,'ORG_UNIT_UPDATED',department.id);
  checked(await admin.send(`${restoreParent}restore/`,{method:'POST',body:{}}));
  checked(await admin.send(`${restoreTeam}restore/`,{method:'POST',body:{}}));
  assert.equal(checked(await admin.send(teamPath)).data.archived_at,null);
  checked(await write(admin,teamPath,'DELETE'),204);
  checked(await write(admin,departmentPath,'DELETE'),204);
  const restoreDepartment=await auditPath(admin,'ORG_UNIT_DELETED',department.id);
  const replacement=checked(await addDepartment(),201).data;
  assert.notEqual(replacement.id,department.id);
  checked(await admin.send(`${restoreDepartment}restore/`,{method:'POST',body:{}}),409,'AUDIT_RESTORE_CONFLICT');
  checked(await write(admin,`/org/departments/${replacement.id}/`,'DELETE'),204);
  checked(await admin.send(`${restoreDepartment}restore/`,{method:'POST',body:{}}));
  assert.equal(checked(await admin.send(departmentPath)).data.name,department.name);
});

test('Administrator deletion removes employee working data and access while retaining the published result',async t=>{
  const app=setup(t), admin=actor(app), lead=actor(app), hr=actor(app), {api}=app;
  await admin.login('admin');
  const linked=await lead.login('lead');
  await hr.login('hr');
  const key='000422', employeePath=`/employees/${key}/`, path=`/deletions/employees/${key}/`, month='2026-10';
  const target=checked(await admin.send(employeePath)).data;
  const brand_id=target.brand_id;
  const ready=`/months/${month}/readiness/?brand_id=${brand_id}`;
  const {tag}=checked(await admin.send(ready));
  const approval=checked(await admin.send('/workbooks/exports/',{method:'POST',tag,key:randomUUID(),body:{kind:'summary',month,brand_id,approval:true}}),202).data;
  const release=checked(await admin.send(`/months/${month}/lock/`,{method:'POST',tag,body:{brand_id,approval_export_id:approval.id,approval_date:'2026-11-23'}})).data;
  const snapshot=api.get('SELECT payload FROM month_results WHERE publication_id=? AND employee_id=?',release.publication_id,target.id).payload;
  const reportPath=`/reports/monthly/?month=${month}&brand_id=${brand_id}&publication_version=${release.publication_version}`;
  const published=checked(await admin.send(reportPath)).data.results.find(row=>row.employee_id===target.id);
  assert.ok(published);
  api.run('INSERT INTO excel_kpi_baselines(period,employee_id,payload) VALUES(?,?,?)','2026-Q4',target.id,'{}');
  api.run('INSERT INTO quarter_coefficients(quarter,employee_id,coefficient_pct,version,updated_at,updated_by,reason) VALUES(?,?,?,1,?,?,?)',
    '2026-Q4',target.id,'100.00',api.now(),linked.id,'Test coefficient');
  const goalList='/quarters/2026-Q4/employees/000422/goals/';
  const goal=checked(await write(admin,goalList,'POST',{title:'Quarter target',weight_pct:'100.00',value_target:'2',value_fact:'3'}),201).data;
  const goalPath=goalList+goal.goal_key+'/';
  checked(await write(admin,goalPath,'DELETE'),204);
  const goalAudit=await auditPath(admin,'QUARTER_GOAL_ARCHIVED',goal.goal_key);
  assert.equal(checked(await admin.send(goalAudit)).data.recovery.available,true);
  checked(await admin.send(goalAudit+'restore/',{method:'POST',body:{reason:'Undo accidental removal'}}));
  assert.equal(checked(await admin.send(goalPath)).data.contribution_pct,'150.00');
  const other=checked(await admin.send('/workbooks/exports/',{method:'POST',key:randomUUID(),body:{kind:'tasks',month,filters:{employee_key:'000421'}}}),202).data;
  checked(await hr.send(path),403);
  const before=checked(await admin.send(path));
  assert.equal(before.data.can_delete,true);
  assert.equal(before.data.counts.accounts,1);
  assert.equal(before.data.counts.quarter_goals,1);
  assert.equal(before.data.counts.published_results,1);
  assert.equal(before.data.tasks_by_month.reduce((sum,row)=>sum+row.count,0),before.data.counts.tasks);
  const options={method:'DELETE',body:{reason:'Remove duplicate record'}};
  checked(await admin.send(path,options),428);
  checked(await write(admin,employeePath,'PATCH',{position:'QA team lead'}));
  checked(await admin.send(path,{...options,tag:before.tag}),412);
  const fresh=checked(await admin.send(path));
  checked(await admin.send(path,{method:'DELETE',body:{reason:' '},tag:fresh.tag}),400);
  const originalBackup=api.backups.create;
  api.backups.create=async (...args)=>{
    const created=await originalBackup(...args);
    api.run('UPDATE employees SET version=version+1 WHERE id=?',target.id);
    return created;
  };
  try{checked(await admin.send(path,{...options,tag:fresh.tag}),412);}
  finally{api.backups.create=originalBackup;}
  checked(await admin.send(employeePath));
  const confirmed=checked(await admin.send(path));
  checked(await admin.send(path,{...options,tag:confirmed.tag}),204);
  checked(await lead.send('/auth/me/'),401);
  checked(await admin.send(employeePath),404);
  for (const table of ['assignments','tasks','quarter_goals','quarter_goal_sets','period_employees','excel_kpi_baselines','quarter_coefficients']) {
    assert.equal(api.get(`SELECT count(*) AS count FROM ${table} WHERE employee_id=?`,target.id).count,0,table);
  }
  assert.equal(checked(await admin.send(`/workbooks/jobs/${approval.id}/`)).data.file_available,false);
  assert.equal(checked(await admin.send(`/workbooks/jobs/${other.id}/`)).data.file_available,true);
  assert.equal(api.get('SELECT payload FROM month_results WHERE publication_id=? AND employee_id=?',release.publication_id,target.id).payload,snapshot);
  assert.deepEqual(checked(await admin.send(reportPath)).data.results.find(row=>row.employee_id===target.id),published);
  const event=checked(await admin.send(await auditPath(admin,'EMPLOYEE_PURGED',target.id))).data;
  assert.equal(event.reason,options.body.reason);
  assert.deepEqual(Object.keys(event.delta).sort(),['backup_id','code','counts']);
  const backup=checked(await admin.send(`/backups/${event.delta.backup_id}/file/`));
  const temp=mkdtempSync(join(tmpdir(),'hrkpi-deletion-copy-'));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const filename=join(temp,'recovered.sqlite');
  writeFileSync(filename,backup.data);
  const recovered=new DatabaseSync(filename,{readOnly:true});
  try {
    assert.equal(recovered.prepare('SELECT position FROM employees WHERE id=?').get(target.id).position,'QA team lead');
    assert.equal(recovered.prepare('SELECT COUNT(*) AS n FROM tasks WHERE employee_id=?').get(target.id).n,fresh.data.counts.tasks);
    assert.equal(recovered.prepare('SELECT COUNT(*) AS n FROM quarter_goals WHERE employee_id=?').get(target.id).n,1);
    assert.equal(recovered.prepare('SELECT COUNT(*) AS n FROM sessions').get().n,0);
    assert.equal(recovered.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE event_code=?').get('EMPLOYEE_PURGED').n,0);
  } finally { recovered.close(); }
  assert.deepEqual(api.all('PRAGMA foreign_key_check'),[]);
});

test('Administrators can create and download validated backups and storage failure cancels deletion',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hrkpi-backup-service-'));
  const filename=join(dir,'demo.sqlite');
  const app=createApp({demo:true,filename});
  let another;
  t.after(()=>{another?.close();app.close();rmSync(dir,{recursive:true,force:true});});
  const admin=actor(app), hr=actor(app);
  checked(await admin.send('/backups/'),401);
  await admin.login('admin');
  await hr.login('hr');
  checked(await hr.send('/backups/'),403);
  checked(await hr.send('/backups/',{method:'POST',body:{}}),403);
  assert.equal(checked(await admin.send('/backups/')).data.count,0);
  const directory=join(dir,'demo-backups');
  writeFileSync(directory,'Deliberate conflict with backup directory');
  const path='/deletions/employees/000422/';
  const preview=checked(await admin.send(path));
  checked(await admin.send(path,{method:'DELETE',tag:preview.tag,body:{reason:'Test failed storage'}}),503,'BACKUP_UNAVAILABLE');
  checked(await admin.send('/employees/000422/'));
  unlinkSync(directory);

  const pending=checked(await admin.send('/users/',{method:'POST',body:{email:'backup-pending@test.ru',role:'HR'}}),201).data;
  checked(await admin.send(`/users/${pending.id}/invite/`,{method:'POST',body:{}}),201);
  const created=checked(await admin.send('/backups/',{method:'POST',body:{}}),201).data;
  assert.equal(created.kind,'manual');
  assert.ok(created.size_bytes>0);
  checked(await hr.send(`/backups/${created.id}/file/`),403);
  checked(await admin.send('/backups/..%2Fdemo.sqlite/file/'),404);
  another=createApp({demo:true,filename});
  const later=actor(another);
  await later.login('admin');
  assert.equal(checked(await later.send('/backups/')).data.results[0].id,created.id);
  const download=checked(await later.send(`/backups/${created.id}/file/`));
  assert.equal(download.headers['Content-Disposition'],`attachment; filename="${created.name}"`);
  const restored=join(dir,'restored.sqlite');
  writeFileSync(restored,download.data);
  const copy=new DatabaseSync(restored,{readOnly:true});
  try{
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM employees').get().n,12);
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM sessions').get().n,0);
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM password_tokens').get().n,0);
    assert.equal(copy.prepare('SELECT role FROM users WHERE id=?').get(pending.id).role,'HR');
  }finally{copy.close();}
});

test('Backup folders preserve manual copies and retain the 20 latest automatic copies',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hrkpi-rotation-'));
  const filename=join(dir,'demo.sqlite');
  const app=createApp({demo:true,filename});
  t.after(()=>{app.close();rmSync(dir,{recursive:true,force:true});});
  const admin=actor(app);
  await admin.login('admin');
  const createManual=async()=>checked(await admin.send('/backups/',{method:'POST',body:{}}),201).data;
  const fileFor=id=>`/backups/${id}/file/`;
  const first=await createManual();
  const initial=checked(await admin.send(fileFor(first.id))).data;
  const directory=join(dir,'demo-backups');
  const manual=join(directory,'manual');
  const automatic=join(directory,'automatic');
  mkdirSync(automatic);

  // Re-create the flat directory used before this release, then open it in a fresh app instance.
  const legacyNames=kind=>Array.from({length:21},(_,index)=>{
    const day=String(index+1).padStart(2,'0');
    return `hrkpi-${kind}-2000-01-${day}T06-00-00-000Z-${randomUUID()}.sqlite`;
  });
  const legacyManual=legacyNames('manual');
  const legacyAuto=legacyNames('before_deletion');
  for(const name of [...legacyManual,...legacyAuto])copyFileSync(join(manual,first.id),join(directory,name));

  const updated=createApp({demo:true,filename});
  try {
    const operator=actor(updated);
    await operator.login('admin');
    const list=async kind=>checked(await operator.send(`/backups/?kind=${kind}&page_size=50`)).data.results.map(row=>row.id);
    assert.deepEqual(await list('manual'),[first.id,...legacyManual.toReversed()]);
    assert.deepEqual(checked(await operator.send(fileFor(legacyManual[0]))).data,initial);
    assert.deepEqual(await list('before_deletion'),legacyAuto.slice(1).reverse());
    assert.deepEqual(readdirSync(directory).sort(),['automatic','manual']);
    checked(await operator.send(fileFor(legacyAuto[0])),404);
    checked(await operator.send('/backups/?kind=invalid'),400,'VALIDATION_ERROR');

    const newManual=checked(await operator.send('/backups/',{method:'POST',body:{}}),201).data;
    assert.notEqual(newManual.id,first.id);
    const path='/deletions/employees/000422/';
    const {tag}=checked(await operator.send(path));
    checked(await operator.send(path,{method:'DELETE',tag,body:{reason:'Snapshot rotation test'}}),204);
    const kept=await list('before_deletion');
    assert.equal(kept.length,20);
    assert.deepEqual(kept.slice(1),legacyAuto.slice(2).reverse());
    assert.deepEqual(readdirSync(automatic).sort(),[...kept].sort());
    checked(await operator.send(fileFor(legacyAuto[1])),404);
    checked(await operator.send(fileFor(kept[0])));
    const manualFiles=[first.id,newManual.id,...legacyManual].sort();
    assert.deepEqual((await list('manual')).sort(),manualFiles);
    assert.deepEqual(readFileSync(join(manual,first.id)),initial);
    assert.deepEqual(readFileSync(join(manual,legacyManual[0])),initial);
    assert.deepEqual(readdirSync(manual).sort(),manualFiles);
  } finally { updated.close(); }
});

test('An empty branch drops obsolete grants and archived children and retains completed assignments',async t=>{
  const app=setup(t), admin=actor(app), {api}=app;
  await admin.login('admin');
  const lead=checked(await admin.send('/users/?q=lead@')).data.results[0];
  const {id:brand_id}=checked(await admin.send('/org/brands/')).data.results.find(row=>row.code==='JELAND');
  const dept=checked(await admin.send('/org/departments/',{method:'POST',body:{brand_id,code:'PURGE',name:'Old branch'}}),201).data;
  const addTeam=(code,name)=>admin.send('/org/teams/',{method:'POST',body:{department_id:dept.id,code,name}});
  const retired=checked(await addTeam('RETIRED','Retiring team'),201).data;
  const archived=checked(await addTeam('EMPTY','Empty team'),201).data;
  checked(await write(admin,`/org/teams/${archived.id}/`,'PATCH',{archived_at:true}));
  const live=checked(await admin.send(`/org/teams/?brand_id=${brand_id}`)).data.results.find(row=>row.department_id!==dept.id);
  const worker=checked(await admin.send('/employees/',{method:'POST',body:{full_name:'Purged branch test',position:'Specialist',
    assignment:{team_id:retired.id,category:'BUSINESS',effective_from:'2026-09-01'}}}),201).data;
  const grants=[{team_id:retired.id},{team_id:live.id}];
  checked(await write(admin,`/users/${lead.id}/`,'PATCH',{view_scopes:grants,upload_scopes:[{team_id:retired.id}]}));
  const path=`/deletions/departments/${dept.id}/`;
  const options={method:'DELETE',body:{reason:'Remove unused branch'}};
  const blocked=checked(await admin.send(path));
  assert.equal(blocked.data.can_delete,false);
  assert.equal(blocked.data.counts.active_assignments,1);
  assert.deepEqual(blocked.data.affected_employees.map(row=>row.employee_key),[worker.employee_key]);
  checked(await admin.send(path,{...options,tag:blocked.tag}),409,'DELETION_BLOCKED');
  const employeePath=`/employees/${worker.employee_key}/`, revision=checked(await admin.send(employeePath)).tag;
  checked(await admin.send(`${employeePath}assignments/`,{method:'POST',tag:revision,
    body:{team_id:live.id,category:'BUSINESS',effective_from:'2026-11-23',reason:'Transfer before branch deletion'}}),201);
  const eligible=checked(await admin.send(path));
  assert.equal(eligible.data.can_delete,true);
  assert.equal(eligible.data.counts.historical_assignments,1);
  assert.equal(eligible.data.counts.teams,2);
  assert.equal(eligible.data.counts.access_grants,1);
  checked(await admin.send(path,{...options,tag:eligible.tag}),204);
  checked(await admin.send(`/org/departments/${dept.id}/`),404);
  checked(await admin.send(`/org/teams/${retired.id}/`),404);
  const assignments=checked(await admin.send(`${employeePath}assignments/`)).data.results;
  assert.ok(assignments.some(row=>row.team_id===retired.id&&row.team_name===retired.name));
  const after=checked(await admin.send(`/users/${lead.id}/`)).data;
  assert.deepEqual(after.view_scopes.map(scope=>scope.team_id),[live.id]);
  assert.deepEqual(after.upload_scopes,[]);
  assert.deepEqual(api.all('PRAGMA foreign_key_check'),[]);
});
