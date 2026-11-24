import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
        const data=bytes?JSON.parse(bytes):null;
        if (data?.csrf_token) csrf=data.csrf_token;
        resolve({status:this.status,data,tag:this.headers.ETag});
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
  assert.equal(reply.status,status,JSON.stringify(reply.data));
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
