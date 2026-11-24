import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { createApp } from './server.mjs';
import { createXlsx, readXlsx } from './xlsx.mjs';

let app;
let simulationDay='2026-11-23';
const closingMonth='2026-09';
const taskMonth='2026-10';
const xlsxColumns=['month','employee_key','task_key','title','description','weight_pct','completion_pct','row_version'];

before(() => {
  app=createApp({demo:true,clock:()=>new Date(`${simulationDay}T06:00:00.000Z`)});
});
after(()=>app?.close());

async function request(path, options) {
  const source = new Request(`http://127.0.0.1${path}`,options);
  const bytes=source.body ? Buffer.from(await source.arrayBuffer()) : null;
  const incoming = Object.assign(Readable.from(bytes ? [bytes] : []), {
    url:path,method:source.method,headers:{host:'127.0.0.1',...Object.fromEntries(source.headers)},socket:{remoteAddress:'127.0.0.1'}
  });
  return new Promise(resolve=>{
    const outgoing={
      headersSent:false,
      writeHead(status,headers) { this.headersSent=true; this.status=status; this.headers=headers; },
      end(body) {
        const headers=new Headers(this.headers);
        const cookies=this.headers['Set-Cookie'];
        resolve({status:this.status,headers,cookies:cookies ? [cookies].flat() : [],body});
      }
    };
    app.server.emit('request',incoming,outgoing);
  });
}

function agent() {
  const cookies=new Map();
  let csrf;
  return {
    async send(path,{method='GET',body,form,tag,key}={}) {
      const headers={Cookie:[...cookies.entries()].map(([name,value])=>`${name}=${value}`).join('; ')};
      if (csrf && method!=='GET') headers['X-CSRFToken']=csrf;
      if (tag) headers['If-Match']=tag;
      if (key) headers['Idempotency-Key']=key;
      if (!form && body!==undefined) headers['Content-Type']='application/json';
      const response=await request(`/api/v1${path}`,{method,headers,body:form??(body===undefined?undefined:JSON.stringify(body))});
      for (const cookie of response.cookies) {
        const pair=cookie.split(';')[0], sep=pair.indexOf('=');
        cookies.set(pair.slice(0,sep),pair.slice(sep+1));
      }
      const type=response.headers.get('Content-Type') || '';
      const data=response.status===204 ? null : type.includes('application/json') ? JSON.parse(response.body) : Buffer.from(response.body);
      if (data?.csrf_token) csrf=data.csrf_token;
      return {status:response.status,data,tag:response.headers.get('etag')};
    },
    async login(role='hr') {
      await this.send('/auth/csrf/');
      const result=await this.send('/auth/login/',{method:'POST',body:{email:`${role}@test.ru`,password:'CheryDemo2026!'}});
      assert.equal(result.status,200,JSON.stringify(result.data));
      return this;
    }
  };
}

const okay=(result,status=200)=>{ assert.equal(result.status,status,JSON.stringify(result.data)); return result.data; };
const point=(month,key)=>`/months/${month}/employees/${key}/`;
const taskPath=(month,key,task)=>`${point(month,key)}tasks/${task?`${task}/`:''}`;

test('Role boundaries apply to lists, task IDs, own writes, reports and audit', async () => {
  const hr=await agent().login(), lead=await agent().login('lead');
  assert.equal(okay(await hr.send('/employees/')).count,12);
  assert.equal(okay(await lead.send('/employees/')).count,2);
  assert.equal((await lead.send(point(taskMonth,'000431'))).status,404);
  assert.equal((await lead.send('/audit-events/')).status,403);
  const tasks=okay(await lead.send(taskPath(taskMonth,'000422'))).results;
  const path=taskPath(taskMonth,'000422',tasks[0].task_key);
  const prior=await lead.send(path);
  assert.equal(prior.status,200);
  assert.equal(prior.data.can_edit,true);
  assert.equal(okay(await lead.send(path,{method:'PATCH',body:{completion_pct:'95.00'},tag:prior.tag})).completion_pct,'95.00');
  assert.equal(okay(await lead.send(`/reports/monthly/?month=${taskMonth}`)).count,2);
  const exporter=okay(await lead.send('/workbooks/exports/',{method:'POST',key:randomUUID(),body:{kind:'tasks',month:taskMonth}}),202);
  const exportPath=`/workbooks/exports/${exporter.id}/file/`;
  const book=okay(await lead.send(exportPath));
  const externalRows=readXlsx(book,'Tasks').slice(1);
  assert.equal(externalRows.length,4);
  assert.ok(externalRows.every(row=>['000421','000422'].includes(row.entries[1]?.value)));
  assert.equal((await hr.send(exportPath)).status,404);
  const samePlan=new FormData();
  samePlan.set('kind','tasks'); samePlan.set('schema_version','1.0'); samePlan.set('file',new Blob([book]),'round-trip.xlsx');
  const preview=okay(await lead.send('/workbooks/imports/',{method:'POST',key:randomUUID(),form:samePlan}),202);
  assert.equal(preview.status,'INVALID');
  assert.equal(preview.counts.unchanged,2);
  const denied=okay(await lead.send(`/workbooks/imports/${preview.id}/rows/?action=ERROR`));
  assert.equal(denied.count,2);
  assert.ok(denied.results.every(row=>row.errors.every(error=>!/директор|Мария|JELAND/i.test(error.message))));
});

test('Task groups report unfiltered month totals on a filtered page, within task-view permissions', async () => {
  const lead=await agent().login('lead');
  const base=`/tasks/?month=${taskMonth}&employee_key=000421`;
  const original=okay(await lead.send(base));
  assert.equal(original.count,2);
  assert.ok(original.results.every(row=>!Object.hasOwn(row,'employee_totals')));
  const filtered=okay(await lead.send(`${base}&include_employee_totals=true&q=dealer+network&page_size=1`));
  assert.equal(filtered.count,1);
  assert.equal(filtered.results[0].weight_pct,'40.00');
  assert.deepEqual(filtered.results[0].employee_totals,{total_weight_pct:'100.00',kpi_pct:'104.00'});
  const denied=okay(await lead.send(`/tasks/?month=${taskMonth}&employee_key=000431&include_employee_totals=true`));
  assert.deepEqual(denied.results,[]);
});

test('104% KPI, approval export, immutable release and reopening', async () => {
  const hr=await agent().login();
  const brands=okay(await hr.send('/org/brands/')).results;
  const brand_id=brands.find(brand=>brand.code==='JELAND').id;
  const otherBrand=brands.find(brand=>brand.code==='TENET').id;
  const readinessPath=`/months/${closingMonth}/readiness/?brand_id=${brand_id}`;
  const exportBody={kind:'summary',month:closingMonth,approval:true,brand_id};
  const monthly=okay(await hr.send(`/reports/monthly/?month=${closingMonth}`));
  const row=monthly.results.find(item=>item.employee_key==='000421');
  assert.equal(row.kpi_pct,'104.00');
  assert.equal(row.bonus_pct,'20.80');
  assert.equal(row.position,'Sales Director');
  const readiness=await hr.send(readinessPath);
  okay(readiness);
  const exportResult=okay(await hr.send('/workbooks/exports/',{method:'POST',key:randomUUID(),tag:readiness.tag,body:exportBody}),202);
  const file=okay(await hr.send(`/workbooks/exports/${exportResult.id}/file/`));
  const extracted=readXlsx(file,'Overview');
  assert.equal(extracted.find(line=>line.rowNo===2).entries[10].value,'Monthly');
  assert.equal(extracted.find(line=>line.rowNo===5).entries[6].value,'September');
  const approvalRow=extracted.find(line=>line.entries[3]?.value===row.full_name).entries;
  assert.equal(approvalRow[4].value,'Sales Director');
  assert.equal(approvalRow[6].value,'1.04');
  assert.equal(approvalRow[11].percentage,true);
  assert.equal(approvalRow[11].value,'1.04');
  assert.equal(approvalRow[12].value,'0.208');
  assert.equal(approvalRow[16].value,'0.208');
  const employeeTasks=okay(await hr.send(taskPath(closingMonth,'000422'))).results;
  const currentPath=taskPath(closingMonth,'000422',employeeTasks[0].task_key);
  const current=await hr.send(currentPath);
  okay(await hr.send(currentPath,{method:'PATCH',tag:current.tag,body:{completion_pct:'93.00'}}));
  const lockInput={brand_id,approval_export_id:exportResult.id,approval_date:'2026-10-05',approval_reference:'Приёмочный пример'};
  assert.equal((await hr.send(`/months/${closingMonth}/lock/`,{method:'POST',tag:readiness.tag,body:lockInput})).status,412);
  const updated=await hr.send(readinessPath);
  const replacement=okay(await hr.send('/workbooks/exports/',{method:'POST',key:randomUUID(),tag:updated.tag,body:exportBody}),202);
  const neighborTask=okay(await hr.send(taskPath(closingMonth,'000431'))).results[0];
  const neighborPath=taskPath(closingMonth,'000431',neighborTask.task_key);
  const neighborBefore=await hr.send(neighborPath);
  okay(await hr.send(neighborPath,{method:'PATCH',tag:neighborBefore.tag,body:{completion_pct:'85.00'}}));
  assert.equal((await hr.send(readinessPath)).tag,updated.tag);
  const locked=okay(await hr.send(`/months/${closingMonth}/lock/`,{method:'POST',tag:updated.tag,body:{...lockInput,approval_export_id:replacement.id}}));
  assert.equal(locked.status,'LOCKED');
  assert.equal(locked.publication_version,1);
  const month=okay(await hr.send('/months/')).results.find(row=>row.month===closingMonth);
  assert.equal(month.status,'PARTIAL');
  assert.equal(month.brands.find(brand=>brand.brand_id===otherBrand).status,'OPEN');
  const snapshots=okay(await hr.send(taskPath(closingMonth,'000421'))).results;
  const task=await hr.send(taskPath(closingMonth,'000421',snapshots[0].task_key));
  assert.equal((await hr.send(taskPath(closingMonth,'000421',snapshots[0].task_key),{method:'PATCH',tag:task.tag,body:{completion_pct:'0.00'}})).status,409);
  const directoryPath='/employees/000421/';
  const person=await hr.send(directoryPath);
  assert.equal(okay(await hr.send(directoryPath,{method:'PATCH',tag:person.tag,body:{position:'  Sales Operations Director  '}})).position,'Sales Operations Director');
  const quarter=okay(await hr.send(`/reports/quarterly/?quarter=2026-Q3&brand_id=${brand_id}`));
  assert.equal(quarter.results.find(item=>item.employee_key==='000421').position,'Sales Operations Director');
  const closedReadiness=await hr.send(readinessPath);
  const reopened=okay(await hr.send(`/months/${closingMonth}/reopen/`,{method:'POST',tag:closedReadiness.tag,body:{brand_id,reason:'Контроль исправления'}}));
  assert.equal(reopened.status,'OPEN');
  const historical=okay(await hr.send(`/reports/monthly/?month=${closingMonth}&brand_id=${brand_id}&publication_version=1`));
  assert.equal(historical.results.find(item=>item.employee_key==='000421').kpi_pct,'104.00');
  assert.equal(historical.results.find(item=>item.employee_key==='000421').position,'Sales Director');
  assert.equal(okay(await hr.send(point(closingMonth,'000421'))).position,'Sales Operations Director');
  const nextReadiness=await hr.send(readinessPath);
  const newExport=okay(await hr.send('/workbooks/exports/',{method:'POST',key:randomUUID(),tag:nextReadiness.tag,body:exportBody}),202);
  const second=okay(await hr.send(`/months/${closingMonth}/lock/`,{method:'POST',tag:nextReadiness.tag,body:{...lockInput,approval_export_id:newExport.id}}));
  assert.equal(second.publication_version,2);
});

test('Excel changes a final set atomically, preserves zero, and handles repeat and stale preview',async()=>{
  const hr=await agent().login();
  const existing=okay(await hr.send(taskPath(taskMonth,'000421'))).results;
  const pair=existing.sort((a,b)=>Number(a.weight_pct)-Number(b.weight_pct));
  const makeForm=(values)=>{
    const bytes=createXlsx([{name:'Tasks',headers:xlsxColumns,rows:values,numeric:[5,6,7]}]);
    const form=new FormData();
    form.set('kind','tasks'); form.set('schema_version','1.0'); form.set('file',new Blob([bytes]),'tasks.xlsx');
    return form;
  };
  const values=pair.map((row,index)=>[taskMonth,'000421',row.task_key,row.title,row.description,index===0?'65.00':'35.00',index===0?'0.00':row.completion_pct,row.row_version]);
  const draft=await hr.send('/workbooks/imports/',{method:'POST',key:randomUUID(),form:makeForm(values)});
  const job=okay(draft,202);
  assert.equal(job.status,'READY',JSON.stringify((await hr.send(`/workbooks/imports/${job.id}/rows/`)).data));
  assert.equal(job.counts.update,2);
  const endpoint=`/workbooks/imports/${job.id}/commit/`;
  assert.equal(okay(await hr.send(endpoint,{method:'POST',tag:draft.tag,body:{}})).status,'COMMITTED');
  assert.equal(okay(await hr.send(endpoint,{method:'POST',tag:draft.tag,body:{}})).id,job.id);
  const newTasks=okay(await hr.send(taskPath(taskMonth,'000421'))).results;
  assert.ok(newTasks.some(row=>row.completion_pct==='0.00' && row.weight_pct==='65.00'));
  assert.equal(okay(await hr.send('/workbooks/imports/',{method:'POST',key:randomUUID(),form:makeForm(values)}),202).id,job.id);
  const row=newTasks[0], path=taskPath(taskMonth,'000421',row.task_key);
  const stale=await hr.send('/workbooks/imports/',{method:'POST',key:randomUUID(),form:makeForm([[taskMonth,'000421',row.task_key,row.title,row.description,row.weight_pct,'92.00',row.row_version]])});
  assert.equal(okay(stale,202).status,'READY');
  const prior=await hr.send(path);
  okay(await hr.send(path,{method:'PATCH',tag:prior.tag,body:{completion_pct:'88.00'}}));
  const conflict=await hr.send(`/workbooks/imports/${stale.data.id}/commit/`,{method:'POST',tag:stale.tag,body:{}});
  assert.equal(conflict.status,409);
  assert.equal(conflict.data.code,'PREVIEW_STALE');
});

test('Invite link is single-use and role changes revoke existing sessions',async()=>{
  const hr=await agent().login('admin'), invited=agent();
  const employee=okay(await hr.send('/employees/000431/'));
  const current=employee.assignment || employee.current_assignment || employee;
  const department=current.department_id || current.org?.department_id || employee.org?.department_id;
  assert.ok(department,JSON.stringify(employee));
  const created=okay(await hr.send('/users/',{method:'POST',body:{email:'newdirector@test.ru',employee_id:employee.id,role:'DIRECTOR',department_id:department,team_id:null}}),201);
  const invite=okay(await hr.send(`/users/${created.id}/invite/`,{method:'POST'}),201);
  const token=invite.url.split('#')[1];
  const valid={token,new_password:'RallyBoard2026!'};
  await invited.send('/auth/csrf/');
  const activation=await Promise.all([1,2].map(()=>invited.send('/auth/password/activate/',{method:'POST',body:valid})));
  assert.deepEqual(activation.map(result=>result.status).sort((left,right)=>left-right),[204,400]);
  assert.equal(activation.find(result=>result.status===400).data.code,'INVALID_TOKEN');
  okay(await invited.send('/auth/login/',{method:'POST',body:{email:'NEWDIRECTOR@test.ru',password:valid.new_password}}));
  const account=await hr.send(`/users/${created.id}/`);
  okay(await hr.send(`/users/${created.id}/`,{method:'PATCH',tag:account.tag,body:{is_active:false}}));
  assert.equal((await invited.send('/auth/me/')).status,401);
});

test('Staff workbook validates every row before changing assignments',async()=>{
  const hr=await agent().login();
  const legacyHeaders=['employee_key','full_name','brand_code','department_code','team_code','category','effective_from','effective_to'];
  const headers=[...legacyHeaders,'position'];
  const valid=['000009','Локальный тест','TENET','SALES','RETAIL','BUSINESS','2026-11-01',null,'Sales Specialist'];
  const invalid=['000010','Локальный тест с ошибкой','TENET','SALES','UNKNOWN','BUSINESS','2026-11-01',null,'Sales Specialist'];
  const upload= async (rows, columns=headers)=>{
    const body=createXlsx([{name:'Employees',headers:columns,rows}]);
    const form=new FormData();
    form.set('kind','employees'); form.set('schema_version','1.0'); form.set('file',new Blob([body]),'staff.xlsx');
    return hr.send('/workbooks/imports/',{method:'POST',key:randomUUID(),form});
  };
  const preview=await upload([valid,invalid]);
  assert.equal(okay(preview,202).status,'INVALID');
  assert.equal(preview.data.counts.error,1);
  assert.equal((await hr.send('/employees/000009/')).status,404);
  assert.equal((await hr.send(`/workbooks/imports/${preview.data.id}/commit/`,{method:'POST',body:{},tag:preview.tag})).status,409);
  const missing=okay(await upload([valid.slice(0,-1)],legacyHeaders),202);
  assert.equal(missing.status,'INVALID');
  const missingRows=okay(await hr.send(`/workbooks/imports/${missing.id}/rows/`)).results;
  assert.equal(missingRows[0].errors[0].field,'position');
  const fresh=await upload([valid]);
  assert.equal(okay(fresh,202).status,'READY');
  okay(await hr.send(`/workbooks/imports/${fresh.data.id}/commit/`,{method:'POST',body:{},tag:fresh.tag}));
  assert.equal(okay(await hr.send('/employees/000009/')).employee_key,'000009');
  assert.equal(okay(await hr.send('/employees/000009/')).position,'Sales Specialist');
  assert.equal(okay(await upload([valid]),202).id,fresh.data.id);
  const changed=await upload([[valid[0],'Обновлённое имя',...valid.slice(2,-1)]],legacyHeaders);
  assert.equal(okay(changed,202).status,'READY');
  okay(await hr.send(`/workbooks/imports/${changed.data.id}/commit/`,{method:'POST',body:{},tag:changed.tag}));
  const current=okay(await hr.send('/employees/000009/'));
  assert.equal(current.full_name,'Обновлённое имя');
  assert.equal(current.position,'Sales Specialist');
  const promotion=await upload([[valid[0],current.full_name,...valid.slice(2,-1),'Senior Sales Specialist']]);
  assert.equal(okay(promotion,202).counts.update,1);
  okay(await hr.send(`/workbooks/imports/${promotion.data.id}/commit/`,{method:'POST',body:{},tag:promotion.tag}));
  assert.equal(okay(await hr.send('/employees/000009/')).position,'Senior Sales Specialist');
});

test('A future transfer takes effect on its date and an old team grant does not revive',async()=>{
  const hr=await agent().login(), lead=await agent().login('lead');
  const profile=okay(await lead.send('/auth/me/'));
  const outsider=okay(await hr.send('/employees/000432/'));
  let employee=await hr.send('/employees/000422/');
  const change=async(team_id,effective_from)=>{
    okay(await hr.send('/employees/000422/assignments/',{method:'POST',tag:employee.tag,body:{team_id,category:'BUSINESS',effective_from,reason:'Контроль дат доступа'}}),201);
    employee=await hr.send('/employees/000422/');
  };
  await change(outsider.org.team_id,'2026-11-24');
  await change(profile.scope.team_id,'2026-11-27');
  assert.equal((await lead.send('/auth/me/')).status,200);
  simulationDay='2026-11-25';
  assert.equal((await lead.send('/auth/me/')).status,401);
  const afterTransfer=await hr.send('/employees/000422/');
  const formerTitle=afterTransfer.data.position;
  const newTitle='Regional Dealer Network Manager';
  assert.equal(okay(await hr.send('/employees/000422/',{method:'PATCH',tag:afterTransfer.tag,body:{position:newTitle}})).position,newTitle);
  const formerMonth=okay(await hr.send(`/tasks/?month=${taskMonth}&employee_key=000422`)).results;
  assert.ok(formerMonth.length && formerMonth.every(row=>row.position===null));
  const uploadTarget=okay(await hr.send(`/months/${taskMonth}/upload-targets/?q=000422`)).results[0];
  assert.equal(uploadTarget.position,null);
  const formerQuarter=okay(await hr.send('/reports/quarterly/?quarter=2026-Q3&q=000422')).results[0];
  assert.equal(formerQuarter.position,formerTitle);
  simulationDay='2026-11-28';
  assert.equal((await lead.send('/auth/me/')).status,401);
  const admin=await agent().login('admin');
  const account=await admin.send(`/users/${profile.id}/`);
  okay(await admin.send(`/users/${profile.id}/`,{method:'PATCH',tag:account.tag,body:{role:'TEAM_LEAD',team_id:profile.scope.team_id,department_id:null}}));
  await agent().login('lead');
});

test('Measured Excel preview protects brand boundaries, then stores the same exact KPI as the API',async()=>{
  const admin=await agent().login('admin');
  const brands=okay(await admin.send('/org/brands/')).results;
  const named=Object.fromEntries(brands.map(brand=>[brand.code,brand.id]));
  const employeeAdmin=okay(await admin.send('/users/')).results.find(user=>user.email==='hr@test.ru');
  const userPath=`/users/${employeeAdmin.id}/`;
  okay(await admin.send(userPath,{method:'PATCH',tag:(await admin.send(userPath)).tag,body:{brand_ids:[named.TENET,named.JELAND]}}));
  const hr=await agent().login();
  const teams=okay(await hr.send('/org/teams/')).results.filter(team=>team.code==='RETAIL');
  assert.equal(teams.length,2);
  assert.equal(teams[0].name,teams[1].name);
  assert.notEqual(teams[0].id,teams[1].id);
  for (const team of teams) {
    const scoped=okay(await hr.send(`/employees/?team_id=${team.id}`));
    assert.ok(scoped.count>0 && scoped.results.every(person=>person.team_id===team.id && person.brand_id===team.brand_id));
  }
  assert.equal((await hr.send(`/months/${taskMonth}/readiness/?brand_id=${named.ESTEO}`)).status,404);
  const tenet=teams.find(team=>team.brand_id===named.TENET);
  const employee='000901';
  okay(await hr.send('/employees/',{method:'POST',body:{employee_key:employee,full_name:'Проверка плановых значений',position:'Sales Specialist',assignment:{team_id:tenet.id,category:'BUSINESS',effective_from:'2026-10-01'}}}),201);
  const template=okay(await hr.send('/workbooks/templates/tasks/'));
  assert.equal(readXlsx(template,'Tasks').length,1);
  assert.ok(readXlsx(template,'Инструкция').length>8);
  const header=['month','employee_key','task_key','title','description','weight_pct','value_target','value_fact','completion_pct','row_version','brand_code'];
  const accepted=[
    [taskMonth,employee,null,'Перевыполнение',null,'20','50','60',null,null,'TENET'],
    [taskMonth,employee,null,'Поддержка',null,'80','50','40',null,null,'TENET'],
  ];
  const forbidden=[taskMonth,'000441',null,'Подстановка бренда',null,'20','50','60',null,null,'TENET'];
  const stage=async values=>{
    const book=createXlsx([{name:'Tasks',headers:header,rows:values,numeric:[5,6,7,8,9]}]);
    const form=new FormData();
    form.set('kind','tasks'); form.set('schema_version','1.1'); form.set('file',new Blob([book]),'measured.xlsx');
    return hr.send('/workbooks/imports/',{method:'POST',key:randomUUID(),form});
  };
  const mixed=await stage([...accepted,forbidden]);
  const invalid=okay(mixed,202);
  assert.equal(invalid.status,'INVALID');
  assert.equal(invalid.counts.ready,2);
  const errors=okay(await hr.send(`/workbooks/imports/${invalid.id}/rows/?action=ERROR`)).results;
  assert.equal(errors[0].row_no,4);
  assert.ok(errors[0].errors.every(error=>!/ESTEO|Ирина Павлова/i.test(error.message)));
  assert.equal((await hr.send(`/workbooks/imports/${invalid.id}/commit/`,{method:'POST',body:{},tag:mixed.tag})).status,409);
  const path=taskPath(taskMonth,employee);
  assert.equal(okay(await hr.send(path)).count,0);
  const staged=await stage(accepted);
  const job=okay(staged,202);
  assert.equal(job.status,'READY');
  assert.equal(job.counts.ready,2);
  const before=okay(await hr.send(`/workbooks/imports/${job.id}/rows/`)).results.find(row=>row.row_no===2);
  assert.deepEqual([before.calculated.completion_pct,before.calculated.contribution_pct],['120.00','24.00']);
  assert.equal(okay(await hr.send(path)).count,0);
  okay(await hr.send(`/workbooks/imports/${job.id}/commit/`,{method:'POST',body:{},tag:staged.tag}));
  const task=okay(await hr.send(path)).results.find(row=>row.title==='Перевыполнение');
  assert.deepEqual([task.value_target,task.value_fact,task.completion_pct,task.contribution_pct],['50','60','120.00','24.00']);
  assert.equal(okay(await hr.send(point(taskMonth,employee))).kpi_pct,'88.00');
  const priorTask=okay(await hr.send(taskPath(taskMonth,'000431'))).results.find(row=>row.calc_mode==='LEGACY');
  assert.equal(priorTask.value_target,null);
  assert.notEqual(priorTask.completion_pct,null);
  const detail=path+task.task_key+'/';
  const reset=okay(await hr.send(detail,{method:'PATCH',tag:(await hr.send(detail)).tag,body:{value_target:'0'}}));
  assert.equal(reset.completion_pct,null);
  assert.equal(reset.contribution_pct,null);
  assert.equal(okay(await hr.send(point(taskMonth,employee))).readiness,'INCOMPLETE');
});
