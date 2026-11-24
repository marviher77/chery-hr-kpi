import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { test } from 'node:test';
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
    return checked(await send('/auth/login/',{method:'POST',body:{email:`${name}@chery.example`,password}})).data;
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
  const addWorker=(full_name,effective_from='2026-10-01')=>hr.send('/employees/',{method:'POST',body:{full_name,assignment:{team_id:team.id,category:'BUSINESS',effective_from}}});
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
