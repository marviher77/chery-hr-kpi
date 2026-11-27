import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createApp } from './server.mjs';
import { createXlsx } from './xlsx.mjs';

const month = '2026-12';
const demoPassword = 'CheryDemo2026!';
const managerKeys = { director:'000421', lead:'000422' };
const taskList = employee => `/months/${month}/employees/${employee}/tasks/`;
const taskPath = task => `${taskList(task.employee_key)}${task.task_key}/`;

function client(app) {
  const cookies = new Map();
  let csrf;

  async function send(path, { method='GET', body, form, tag, key } = {}) {
    const headers = { host:'127.0.0.1', cookie:[...cookies].map(([name,value])=>`${name}=${value}`).join('; ') };
    if (csrf && method!=='GET') headers['x-csrftoken'] = csrf;
    if (tag) headers['if-match'] = tag;
    if (key) headers['idempotency-key'] = key;
    if (body!==undefined) headers['content-type'] = 'application/json';
    const url = `/api/v1${path}`;
    const request = new Request(`http://127.0.0.1${url}`, {
      method, headers, body:form ?? (body===undefined ? undefined : JSON.stringify(body)),
    });
    const bytes = request.body ? Buffer.from(await request.arrayBuffer()) : null;
    const input = Object.assign(Readable.from(bytes ? [bytes] : []), {
      url, method, headers:Object.fromEntries(request.headers), socket:{remoteAddress:'127.0.0.1'},
    });
    return new Promise(resolve=>{
      app.server.emit('request',input,{
        headersSent:false,
        writeHead(status,responseHeaders) { this.headersSent=true; this.status=status; this.headers=responseHeaders; },
        end(payload) {
          for (const cookie of [this.headers['Set-Cookie']].flat().filter(Boolean)) {
            const pair = cookie.split(';')[0], separator = pair.indexOf('=');
            cookies.set(pair.slice(0,separator),pair.slice(separator+1));
          }
          const data = payload ? JSON.parse(payload) : null;
          if (data?.csrf_token) csrf = data.csrf_token;
          resolve({status:this.status,data,tag:this.headers.ETag});
        },
      });
    });
  }

  return { send, async login(role,password=demoPassword) {
    expect(await send('/auth/csrf/'));
    return expect(await send('/auth/login/',{method:'POST',body:{email:`${role}@test.ru`,password}})).data;
  } };
}

function expect(response,status=200) {
  assert.equal(response.status,status,JSON.stringify(response.data));
  return response;
}

async function fixture(t) {
  const app = createApp({demo:true,clock:()=>new Date('2026-11-23T06:00:00.000Z')});
  t.after(()=>app.close());
  const admin = client(app);
  await admin.login('admin');
  expect(await admin.send('/months/',{method:'POST',body:{month}}),201);
  return { app, admin };
}

async function addTask(actor, employeeKey, title) {
  const { tag } = expect(await actor.send(taskList(employeeKey)));
  return expect(await actor.send(taskList(employeeKey),{
    method:'POST',tag,body:{title,weight_pct:'25.00',value_target:'50',value_fact:'40'},
  }),201).data;
}

async function changeTask(actor, task, value_fact) {
  const path = taskPath(task);
  const { tag } = expect(await actor.send(path));
  return expect(await actor.send(path,{method:'PATCH',tag,body:{value_fact}})).data;
}

function importTasks(tasks, fact) {
  const file = createXlsx([{
    name:'Tasks',
    headers:['month','employee_key','task_key','title','description','weight_pct','value_target','value_fact','completion_pct','row_version'],
    rows:tasks.map(task=>[month,task.employee_key,task.task_key,task.title,task.description,task.weight_pct,task.value_target,fact,null,task.row_version]),
    numeric:[5,6,7,8,9],
  }]);
  const form = new FormData();
  form.set('kind','tasks');
  form.set('schema_version','1.1');
  form.set('file',new Blob([file]),'manager-tasks.xlsx');
  return form;
}

test('Managers create and edit own tasks, and can edit subordinates at the right org level', async t=>{
  const { app, admin } = await fixture(t);
  const director = client(app), lead = client(app);
  await director.login('director');
  await lead.login('lead');
  const ownOrg = expect(await admin.send(`/employees/${managerKeys.lead}/`)).data.org;
  const otherTeam = expect(await admin.send('/org/teams/',{
    method:'POST',body:{department_id:ownOrg.department_id,code:'MANAGER_QA',name:'Менеджеры развития'},
  }),201).data;
  const retailMember = '990001', otherTeamMember = '990002';
  for (const [employee_key,team_id] of [[retailMember,ownOrg.team_id],[otherTeamMember,otherTeam.id]]) {
    expect(await admin.send('/employees/',{
      method:'POST',body:{employee_key,full_name:`Тестовый сотрудник ${employee_key}`,position:'Sales Specialist',assignment:{team_id,category:'BUSINESS',effective_from:'2026-10-01'}},
    }),201);
  }
  const sameTeam = await addTask(admin,retailMember,'Задача сотрудника отдела');
  const sameDepartment = await addTask(admin,otherTeamMember,'Задача в другом отделе департамента');
  const differentDepartment = await addTask(admin,'000423','Задача другого департамента');
  const differentBrand = await addTask(admin,'000431','Задача другого бренда');

  const ownTasks = {};
  for (const [role,actor,subordinate] of [['director',director,sameDepartment],['lead',lead,sameTeam]]) {
    const employee = managerKeys[role];
    const { data:{results:targets} } = expect(await actor.send(`/months/${month}/upload-targets/`));
    assert.equal(targets.find(row=>row.employee_key===employee)?.can_edit,true);
    assert.equal(targets.find(row=>row.employee_key===subordinate.employee_key)?.can_edit,true);
    assert.ok(!targets.some(row=>row.employee_key===differentBrand.employee_key));
    const task = await addTask(actor,employee,`Собственная задача ${role}`);
    assert.equal(task.can_edit,true);
    assert.equal(expect(await actor.send(taskPath(task))).data.can_edit,true);
    assert.equal(expect(await actor.send(taskList(employee))).data.results[0].can_edit,true);
    ownTasks[role] = await changeTask(actor,task,'60');
    assert.equal(ownTasks[role].contribution_pct,'30.00');
    assert.equal((await changeTask(actor,subordinate,'55')).value_fact,'55');
  }

  assert.equal(expect(await lead.send(taskPath(ownTasks.director))).data.can_edit,false);
  for (const [actor,task] of [[lead,ownTasks.director],[lead,sameDepartment],[director,differentDepartment],[director,differentBrand]]) {
    const path = taskPath(task);
    const { data:before, tag } = expect(await admin.send(path));
    const rejected = await actor.send(path,{method:'PATCH',tag,body:{value_fact:'500'}});
    assert.ok([403,404].includes(rejected.status),JSON.stringify(rejected.data));
    assert.equal(expect(await admin.send(path)).data.value_fact,before.value_fact);
  }

  for (const [role,actor] of [['director',director],['lead',lead]]) {
    const task = ownTasks[role];
    const draft = expect(await actor.send('/workbooks/imports/',{
      method:'POST',form:importTasks([task],'65'),key:randomUUID(),
    }),202);
    assert.equal(draft.data.status,'READY');
    assert.equal(expect(await actor.send(taskPath(task))).data.value_fact,'60');
    const committed = expect(await actor.send(`/workbooks/imports/${draft.data.id}/commit/`,{method:'POST',tag:draft.tag,body:{}}));
    assert.equal(committed.data.status,'COMMITTED');
    const updated = expect(await actor.send(taskPath(task))).data;
    assert.equal(updated.value_fact,'65');
    assert.equal(updated.contribution_pct,'32.50');
  }
});

test('View-only managers can read their own tasks and cannot create, edit, or import them', async t=>{
  const { app, admin } = await fixture(t);
  for (const [role,employee] of Object.entries(managerKeys)) {
    const actor = client(app);
    const user = await actor.login(role);
    const position = expect(await admin.send(`/employees/${employee}/`)).data.org;
    const viewScope = role==='director' ? { department_id:position.department_id } : { team_id:position.team_id };
    const userPath = `/users/${user.id}/`;
    const { tag:userTag } = expect(await admin.send(userPath));
    expect(await admin.send(userPath,{method:'PATCH',tag:userTag,body:{view_scopes:[viewScope],upload_scopes:[]}}));
    await actor.login(role);
    const task = await addTask(admin,employee,`Задача только для просмотра ${role}`);
    const path = taskPath(task);
    const { data, tag } = expect(await actor.send(path));
    assert.equal(data.can_edit,false);
    expect(await actor.send(`/months/${month}/upload-targets/`),403);
    const { tag:listTag } = expect(await actor.send(taskList(employee)));
    expect(await actor.send(taskList(employee),{method:'POST',tag:listTag,body:{title:'Недоступная задача',weight_pct:'10',value_target:'5',value_fact:'2'}}),403);
    expect(await actor.send(path,{method:'PATCH',tag,body:{value_fact:'300'}}),403);
    expect(await actor.send('/workbooks/imports/',{method:'POST',form:importTasks([task],'65'),key:randomUUID()}),403);
    assert.equal(expect(await admin.send(path)).data.value_fact,'40');
  }
});

test('Employees can read and edit only their own existing open tasks', async t=>{
  const { app, admin } = await fixture(t);
  const ownKey='000432';
  const colleagueKey='000431';
  const employeeRecord=expect(await admin.send(`/employees/${ownKey}/`)).data;
  const colleague=expect(await admin.send(`/employees/${colleagueKey}/`)).data;
  assert.equal(employeeRecord.org.team_id,colleague.org.team_id);
  const body={email:'employee-test@test.ru',role:'EMPLOYEE'};
  expect(await admin.send('/users/',{method:'POST',body}),409);
  const account=expect(await admin.send('/users/',{method:'POST',body:{...body,employee_id:employeeRecord.id}}),201).data;
  assert.equal(account.employee_key,ownKey);

  const invite=expect(await admin.send(`/users/${account.id}/invite/`,{method:'POST'}),201).data;
  const actor=client(app);
  const password='PersonalAccess2026!';
  expect(await actor.send('/auth/csrf/'));
  expect(await actor.send('/auth/password/activate/',{method:'POST',body:{token:new URL(invite.url).hash.slice(1),new_password:password}}),204);
  await actor.login('employee-test',password);
  assert.equal(expect(await actor.send('/auth/me/')).data.employee_key,ownKey);

  const own=await addTask(admin,ownKey,'Employee’s own task');
  const other=await addTask(admin,colleagueKey,'Colleague’s task');
  const { data:list }=expect(await actor.send(`/tasks/?month=${month}&include_employee_totals=true`));
  assert.equal(list.count,1);
  assert.equal(list.results[0].task_key,own.task_key);
  assert.deepEqual(list.results[0].employee_totals,{total_weight_pct:'25.00',kpi_pct:'20.00'});
  assert.equal(expect(await actor.send(`/tasks/?month=${month}&employee_key=${colleagueKey}`)).data.count,0);
  expect(await actor.send(taskPath(other)),404);
  expect(await actor.send(taskList(colleagueKey)),404);
  expect(await actor.send(taskPath(other),{method:'PATCH',tag:'"1"',body:{value_fact:'90'}}),404);

  const {tag}=expect(await actor.send(taskPath(own)));
  const changed=expect(await actor.send(taskPath(own),{method:'PATCH',tag,body:{value_fact:'60'}})).data;
  assert.equal(changed.contribution_pct,'30.00');
  expect(await actor.send(taskPath(own),{method:'PATCH',tag,body:{value_fact:'65'}}),412);
  expect(await actor.send(taskList(ownKey),{method:'POST',body:{title:'New task',weight_pct:'10'}}),403);
  expect(await actor.send(taskList(ownKey),{method:'PATCH',body:{weights:[{task_key:own.task_key,weight_pct:'35'}]}}),403);
  expect(await actor.send(taskPath(own),{method:'DELETE'}),403);
  expect(await actor.send('/workbooks/imports/',{method:'POST',form:importTasks([own],'65'),key:randomUUID()}),403);
  assert.deepEqual(expect(await actor.send('/quarters/')).data.results,[]);
  const quarter='2026-Q4';
  const goalSet=key=>'/quarters/'+quarter+'/employees/'+key+'/goals/';
  async function addGoal(key) {
    const {tag}=expect(await admin.send(goalSet(key)));
    const {data}=expect(await admin.send(goalSet(key),{method:'POST',tag,body:{title:'Goal '+key,weight_pct:100,value_target:50,value_fact:40}}),201);
    return goalSet(key)+data.goal_key+'/';
  }
  const ownGoal=await addGoal(ownKey), otherGoal=await addGoal(colleagueKey);
  await addGoal('000433');
  assert.deepEqual(expect(await actor.send('/quarters/')).data.results.map(row=>row.quarter),[quarter]);
  const ownGoals=expect(await actor.send('/quarter-goals/?quarter='+quarter)).data.results;
  assert.deepEqual(ownGoals.map(row=>row.employee_key),[ownKey]);
  assert.equal(ownGoals[0].can_edit,true);
  assert.equal(ownGoals[0].can_create,false);
  expect(await actor.send(otherGoal),404);
  expect(await actor.send(otherGoal,{method:'PATCH',tag:'"1"',body:{value_fact:20}}),404);
  expect(await actor.send(goalSet(ownKey),{method:'POST',tag:'"1"',body:{title:'New goal'}}),403);
  expect(await actor.send(ownGoal,{method:'DELETE'}),403);
  const ownGoalRead=expect(await actor.send(ownGoal));
  const ownGoalEdit=expect(await actor.send(ownGoal,{method:'PATCH',tag:ownGoalRead.tag,body:{value_fact:60}}));
  assert.equal(ownGoalEdit.data.contribution_pct,'120.00');
  expect(await actor.send(ownGoal,{method:'PATCH',tag:ownGoalRead.tag,body:{value_fact:65}}),412);
  const closePath='/quarters/'+quarter+'/';
  const readyQuarter=expect(await admin.send(closePath+'readiness/?brand_id='+employeeRecord.org.brand_id));
  assert.equal(readyQuarter.data.can_close,true);
  expect(await admin.send(closePath+'lock/',{method:'POST',tag:readyQuarter.tag,body:{brand_id:employeeRecord.org.brand_id}}));
  assert.equal(expect(await actor.send(ownGoal)).data.can_edit,false);
  expect(await actor.send(ownGoal,{method:'PATCH',tag:ownGoalEdit.tag,body:{value_fact:70}}),409);
  assert.equal(expect(await actor.send(taskPath(own))).data.can_edit,true);
  for (const path of ['/employees/','/org/brands/','/users/','/audit-events/',
    `/reports/monthly/?month=${month}`,`/months/${month}/employees/${ownKey}/`]) {
    expect(await actor.send(path),403);
  }
  expect(await admin.send('/months/',{method:'POST',body:{month:'2027-01'}}),201);
  assert.ok(!expect(await actor.send('/months/')).data.results.some(row=>row.month==='2027-01'));

  for (const task of [own,other,await addTask(admin,'000433','Third employee task')]) {
    const taskTag=expect(await admin.send(taskPath(task))).tag;
    expect(await admin.send(taskPath(task),{method:'PATCH',tag:taskTag,body:{weight_pct:'100.00'}}));
  }
  const brand_id=employeeRecord.org.brand_id;
  const ready=expect(await admin.send(`/months/${month}/readiness/?brand_id=${brand_id}`));
  const exported=expect(await admin.send('/workbooks/exports/',{method:'POST',tag:ready.tag,key:randomUUID(),
    body:{kind:'summary',approval:true,month,brand_id}}),202).data;
  expect(await admin.send(`/months/${month}/lock/`,{method:'POST',tag:ready.tag,
    body:{brand_id,approval_export_id:exported.id,approval_date:'2026-12-31'}}));
  assert.equal(expect(await actor.send(taskPath(own))).data.can_edit,false);
  expect(await actor.send(taskPath(own),{method:'PATCH',body:{value_fact:'90'}}),409);
  assert.equal(expect(await actor.send('/months/')).data.results.find(row=>row.month===month).status,'LOCKED');
  expect(await actor.send(taskPath(other)),404);
  expect(await actor.send('/auth/logout/',{method:'POST'}),204);
  expect(await actor.send('/auth/me/'),401);
});
