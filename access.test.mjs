import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createApp } from './server.mjs';
import { createXlsx } from './xlsx.mjs';

const month = '2026-10';
const demoPassword = 'CheryDemo2026!';

function client(app) {
  const cookies = new Map();
  let csrf;

  async function send(path, { method='GET', body, form, tag, key } = {}) {
    const headers = { host:'127.0.0.1', cookie:[...cookies].map(([name,value])=>`${name}=${value}`).join('; ') };
    if (csrf && method!=='GET') headers['x-csrftoken']=csrf;
    if (tag) headers['if-match']=tag;
    if (key) headers['idempotency-key']=key;
    if (body!==undefined) headers['content-type']='application/json';
    const url = `/api/v1${path}`;
    const request = new Request(`http://127.0.0.1${url}`, { method, headers, body:form??(body===undefined?undefined:JSON.stringify(body)) });
    const bytes = request.body ? Buffer.from(await request.arrayBuffer()) : null;
    return new Promise(resolve => {
      const input=Object.assign(Readable.from(bytes?[bytes]:[]),{ url, method, headers:Object.fromEntries(request.headers), socket:{remoteAddress:'127.0.0.1'} });
      app.server.emit('request',input,{
        headersSent:false,
        writeHead(status,headers) { this.headersSent=true; this.status=status; this.headers=headers; },
        end(bytes) {
          for (const cookie of [this.headers['Set-Cookie']].flat().filter(Boolean)) {
            const pair=cookie.split(';')[0], separator=pair.indexOf('=');
            cookies.set(pair.slice(0,separator),pair.slice(separator+1));
          }
          const data=bytes ? JSON.parse(bytes) : null;
          if (data?.csrf_token) csrf=data.csrf_token;
          resolve({status:this.status,data,tag:this.headers.ETag});
        },
      });
    });
  }

  async function login(login, password=demoPassword) {
    ok(await send('/auth/csrf/'));
    return ok(await send('/auth/login/',{ method:'POST',body:{ email:`${login}@chery.example`,password } }));
  }

  return { send,login };
}

function ok(reply,status=200) {
  assert.equal(reply.status,status,JSON.stringify(reply.data));
  return reply;
}

function createFixture(t) {
  const app=createApp({demo:true,clock:()=>new Date('2026-11-23T06:00:00.000Z')});
  t.after(()=>app.close());
  return app;
}

async function homes(admin) {
  const brands=ok(await admin.send('/org/brands/')).data.results;
  assert.equal(brands.length,4);
  const departments=ok(await admin.send('/org/departments/')).data.results;
  const teams=ok(await admin.send('/org/teams/')).data.results;
  return Object.fromEntries(brands.map(brand=>{
    const sales=departments.find(department=>department.brand_id===brand.id&&department.code==='SALES');
    const operations=departments.find(department=>department.brand_id===brand.id&&department.code==='OPERATIONS');
    const retail=teams.find(team=>team.department_id===sales.id&&team.code==='RETAIL');
    return [brand.code,{brand,sales,operations,retail}];
  }));
}

async function createHR(app, admin, assigned) {
  const user='pilot.hr';
  const record=ok(await admin.send('/users/',{method:'POST',body:{email:`${user}@chery.example`,role:'HR',brand_ids:assigned}}),201).data;
  const invite=ok(await admin.send(`/users/${record.id}/invite/`,{method:'POST'}),201).data;
  const password='CheryPilot2026!';
  const hr=client(app);
  ok(await hr.send('/auth/csrf/'));
  ok(await hr.send('/auth/password/activate/',{method:'POST',body:{token:new URL(invite.url).hash.slice(1),new_password:password}}),204);
  const login=()=>hr.login(user,password);
  await login();
  return {hr,login,path:`/users/${record.id}/`};
}

test('Administrator manages all brands and independently grants and revokes a two-brand HR audit scope', async t=>{
  const app=createFixture(t), admin=client(app);
  assert.equal((await admin.login('admin')).data.role,'ADMIN');
  assert.equal(ok(await admin.send('/employees/')).data.count,12);
  const {JELAND,TENET,ESTEO}=await homes(admin);
  const assigned=[JELAND.brand.id,TENET.brand.id];
  const {hr,login,path}=await createHR(app,admin,assigned);
  const me=ok(await hr.send('/auth/me/')).data;
  assert.deepEqual(me.brand_ids,assigned);
  assert.equal(me.audit_access,false);
  assert.equal(ok(await hr.send('/employees/')).data.count,6);
  ok(await hr.send('/employees/000441/'),404);
  assert.deepEqual(new Set(ok(await hr.send('/org/brands/')).data.results.map(row=>row.id)),new Set(assigned));
  ok(await hr.send('/audit-events/'),403);

  const rename=async(actor,department,name)=>{
    const path=`/org/departments/${department.id}/`;
    const adminVersion=ok(await admin.send(path)).tag;
    return actor.send(path,{method:'PATCH',tag:adminVersion,body:{name}});
  };
  ok(await rename(hr,TENET.sales,'Тест TENET'));
  ok(await rename(hr,ESTEO.sales,'Недоступное изменение'),404);
  ok(await rename(admin,ESTEO.sales,'Тест ESTEO'));
  ok(await rename(admin,JELAND.sales,'Тест JELAND'));
  ok(await hr.send('/org/departments/',{method:'POST',body:{brand_id:TENET.brand.id,code:'QUALITY',name:'Контроль качества'}}),201);
  ok(await hr.send('/org/departments/',{method:'POST',body:{brand_id:ESTEO.brand.id,code:'QUALITY',name:'Недоступное создание'}}),404);

  const auditGrant=async audit_access=>{
    const existing=ok(await admin.send(path));
    return ok(await admin.send(path,{method:'PATCH',tag:existing.tag,body:{audit_access}}));
  };
  await auditGrant(true);
  ok(await hr.send('/auth/me/'),401);
  assert.equal((await login()).data.audit_access,true);
  const query='/audit-events/?event_code=ORG_UNIT_UPDATED';
  const events=ok(await hr.send(query)).data.results;
  assert.deepEqual(new Set(events.map(event=>event.object_id)),new Set([JELAND.sales.id,TENET.sales.id]));
  assert.ok(events.every(event=>event.brand_ids.length===1 && assigned.includes(event.brand_ids[0])));
  assert.ok(ok(await admin.send(query)).data.results.some(event=>event.object_id===ESTEO.sales.id));
  await auditGrant(false);
  await login();
  ok(await hr.send('/audit-events/'),403);
});

test('HR delegates independent manager rights within assigned brands and preserves outside grants', async t=>{
  const app=createFixture(t), admin=client(app), director=client(app), lead=client(app);
  await admin.login('admin');
  const {JELAND,TENET,ESTEO}=await homes(admin);
  const {hr}=await createHR(app,admin,[JELAND.brand.id,TENET.brand.id]);
  const records=ok(await admin.send('/users/')).data.results;
  const directorId=records.find(row=>row.role==='DIRECTOR').id;
  const leadId=records.find(row=>row.role==='TEAM_LEAD').id;
  const directorPath=`/users/${directorId}/`, leadPath=`/users/${leadId}/`;
  const setGrants=async(actor,path,body)=>{
    const record=ok(await actor.send(path));
    return actor.send(path,{method:'PATCH',tag:record.tag,body});
  };

  ok(await setGrants(hr,directorPath,{view_scopes:[{department_id:JELAND.sales.id},{department_id:TENET.operations.id}],upload_scopes:[]}));
  ok(await setGrants(hr,directorPath,{upload_scopes:[{team_id:ESTEO.retail.id}]}),403);
  ok(await setGrants(hr,directorPath,{role:'ADMIN'}),403);
  ok(await hr.send('/users/',{method:'POST',body:{email:'newadmin@chery.example',role:'ADMIN'}}),403);
  const onlyView=(await director.login('director')).data;
  assert.equal(onlyView.view_scopes.length,2);
  assert.deepEqual(onlyView.upload_scopes,[]);
  ok(await director.send('/employees/000433/')); // TENET operations, outside the director's own department.
  ok(await director.send('/employees/000441/'),404);
  const tasksPath=`/months/${month}/employees/000422/tasks/`;
  const tasks=ok(await director.send(tasksPath)).data.results;
  const taskPath=tasksPath+tasks[0].task_key+'/';
  const task=ok(await director.send(taskPath));
  const write=await director.send(taskPath,{method:'PATCH',tag:task.tag,body:{completion_pct:'92.00'}});
  assert.ok([403,404].includes(write.status),JSON.stringify(write.data));
  ok(await director.send(`/org/departments/${JELAND.sales.id}/`,{method:'PATCH',tag:'"1"',body:{name:'Недоступно'}}),403);

  const file=createXlsx([{name:'Tasks',headers:['month','employee_key','task_key','title','description','weight_pct','completion_pct','row_version'],
    rows:[[month,'000422',tasks[0].task_key,tasks[0].title,tasks[0].description,tasks[0].weight_pct,'92.00',tasks[0].row_version]],numeric:[5,6,7]}]);
  const form=new FormData();
  form.set('kind','tasks'); form.set('schema_version','1.0'); form.set('file',new Blob([file]),'view-only.xlsx');
  ok(await director.send('/workbooks/imports/',{method:'POST',form,key:randomUUID()}),403);

  ok(await setGrants(admin,leadPath,{view_scopes:[{team_id:JELAND.retail.id}],upload_scopes:[{team_id:ESTEO.retail.id}]}));
  assert.deepEqual(ok(await hr.send(leadPath)).data.upload_scopes,[]);
  ok(await setGrants(hr,leadPath,{upload_scopes:[{team_id:JELAND.retail.id}]}));
  const after=ok(await admin.send(leadPath)).data;
  assert.deepEqual(new Set(after.upload_scopes.map(scope=>scope.brand_id)),new Set([JELAND.brand.id,ESTEO.brand.id]));
  const leadAccess=(await lead.login('lead')).data;
  assert.equal(app.api.access.canView(leadAccess,app.api.access.scopeOrg({team_id:ESTEO.retail.id})),false);
  const directorTasks=`/months/${month}/employees/000421/tasks/`;
  const protectedTask=ok(await lead.send(directorTasks)).data.results[0];
  const path=directorTasks+protectedTask.task_key+'/';
  const current=ok(await lead.send(path));
  const rejected=await lead.send(path,{method:'PATCH',tag:current.tag,body:{completion_pct:'92.00'}});
  assert.ok([403,404].includes(rejected.status),JSON.stringify(rejected.data));
});
