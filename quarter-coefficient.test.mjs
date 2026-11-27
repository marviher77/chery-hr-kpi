import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from './server.mjs';
import { readXlsx } from './xlsx.mjs';

const quarter='2026-Q3';
const months=['2026-07','2026-08','2026-09'];
const coefficientPath=key=>`/quarters/${quarter}/employees/${key}/coefficient/`;
const taskPath=(month,key)=>`/months/${month}/employees/${key}/tasks/`;

function fixture(t) {
  const app=createApp({allowDomains:'chery.example',bootstrapEmail:'it@chery.example',bootstrapPassword:'QuarterTest2026!',
    clock:()=>new Date('2026-10-10T12:00:00Z')});
  t.after(()=>app.close());
  const {api}=app;
  const admin=api.get("SELECT * FROM users WHERE role='ADMIN'");

  function call(method,path,{body,query,match,actor=admin}={}) {
    const requestId=randomUUID();
    let etag;
    const context={user:actor,requestId,header:name=>name==='idempotency-key'?requestId:undefined,
      reply(data,status,headers={}) { etag=headers.ETag; return {response:true,data,status,headers}; }};
    context.audit=(...args)=>api.audit(context,...args);
    return {data:api.invoke(context,method,path,{body,query,match}),etag};
  }

  const [brand,otherBrand]=call('GET','/org/brands/').data.results;
  function teamFor(brand) {
    const department=call('POST','/org/departments/',{body:{brand_id:brand.id,code:'D1',name:'Отделение'}}).data;
    return call('POST','/org/teams/',{body:{department_id:department.id,code:'T1',name:'Команда'}}).data;
  }
  const team=teamFor(brand), otherTeam=teamFor(otherBrand);
  for (const month of months) call('POST','/months/',{body:{month}});

  function add(key,facts,{category='BUSINESS',unit=team}={}) {
    const start=facts.findIndex(value=>value!==undefined);
    const added=call('POST','/employees/',{body:{employee_key:key,full_name:`Employee ${key}`,position:'Specialist',
      assignment:{team_id:unit.id,category,effective_from:`${months[start]}-01`}}});
    for (const [index,value] of facts.entries()) {
      if (value===undefined) continue;
      const path=taskPath(months[index],key);
      call('POST',path,{match:call('GET',path).etag,body:{title:'Результат',weight_pct:'100.00',completion_pct:value}});
    }
    const goals='/quarters/'+quarter+'/employees/'+key+'/goals/';
    call('POST',goals,{match:call('GET',goals).etag,body:{title:'Quarter objective',weight_pct:'100.00',value_target:100,
      value_fact:facts.includes(null)?null:facts[start]}});
    return added;
  }

  const report=(query={},actor)=>call('GET','/reports/quarterly/',{query:{quarter,brand_id:brand.id,...query},actor}).data;
  const row=(key,query,actor)=>report(query,actor).results.find(row=>row.employee_key===key);
  function edit(key,value,version,reason='Подтверждённая корректировка',actor) {
    return call('PATCH',coefficientPath(key),{match:api.etag(version),body:{coefficient_pct:value,reason},actor});
  }
  function lock(month) {
    const {etag}=call('GET',`/months/${month}/readiness/`,{query:{brand_id:brand.id}});
    const approval=call('POST','/workbooks/exports/',{body:{kind:'summary',month,approval:true,brand_id:brand.id},match:etag}).data;
    return call('POST',`/months/${month}/lock/`,{match:etag,body:{brand_id:brand.id,approval_export_id:approval.id,approval_date:'2026-10-05'}}).data;
  }
  const quarterReadiness=()=>call('GET',`/quarters/${quarter}/readiness/`,{query:{brand_id:brand.id}});
  const closeQuarter=(match=quarterReadiness().etag)=>call('POST',`/quarters/${quarter}/lock/`,{match,body:{brand_id:brand.id}}).data;
  function exportQuarter(publication_version,actor) {
    const job=call('POST','/workbooks/exports/',{body:{kind:'summary',quarter,brand_id:brand.id,approval:true,publication_version},actor}).data;
    const buffer=call('GET',`/workbooks/exports/${job.id}/file/`,{actor}).data;
    return {job,rows:readXlsx(buffer,'Overview')};
  }
  return {api,call,edit,add,brand,otherBrand,otherTeam,row,report,lock,exportQuarter,quarterReadiness,closeQuarter};
}

test('Quarter coefficients apply once to accrued bonuses, persist zero and validate access and inputs',t=>{
  const {api,call,add,edit,row,report,brand,otherTeam}=fixture(t);
  add('A',['100.00','100.00','100.00']);
  add('B',['60.00','60.00','60.00'],{category:'SUPPORT'});
  add('MISSING',['100.00',null,'100.00']);
  add('TRANSFER',['100.00','100.00','100.00']);
  const employee=call('GET','/employees/TRANSFER/');
  call('POST','/employees/TRANSFER/assignments/',{match:employee.etag,
    body:{team_id:otherTeam.id,category:'BUSINESS',effective_from:'2026-08-01',reason:'Перевод'}});

  const original=row('A');
  assert.deepEqual([original.kpi_pct,original.accrued_bonus_pct,original.coefficient_pct,original.final_bonus_pct,original.can_edit_coefficient],
    ['100.00','20.00','100.00','20.00',true]);
  const manager={role:'DIRECTOR',id:'director'};
  assert.throws(()=>edit('A','80',1,'Причина',manager),{code:'FORBIDDEN'});

  const hrId=call('POST','/users/',{body:{email:'hr@chery.example',role:'HR',brand_ids:[brand.id]}}).data.id;
  const hr=api.get('SELECT * FROM users WHERE id=?',hrId);
  assert.throws(()=>edit('TRANSFER','80',1,'Причина',hr),{code:'EMPLOYEE_NOT_FOUND'});
  let version=original.coefficient_version;
  for (const [coefficient,expected] of [['0','0.00'],['80','16.00'],['100','20.00'],['120','24.00']]) {
    const {data,etag}=edit('A',coefficient,version,'Причина изменения',hr);
    assert.equal(etag,api.etag(++version));
    assert.deepEqual([data.kpi_pct,data.bonus_pct,data.final_bonus_pct],['100.00','20.00',expected]);
    assert.equal(row('A').final_bonus_pct,expected);
    assert.deepEqual(row('A').months.map(month=>month.bonus_pct),['20.00','20.00','20.00']);
  }
  const support=edit('B','120',1).data;
  assert.deepEqual([support.accrued_bonus_pct,support.final_bonus_pct],['12.00','14.40']);
  assert.deepEqual(support.months.map(month=>month.bonus_pct),['6.00','6.00','6.00']);
  assert.equal(edit('MISSING','0',1).data.final_bonus_pct,null);
  assert.throws(()=>edit('A','80',1),{status:412});
  assert.throws(()=>edit('A','120.01',version),{code:'INVALID_COEFFICIENT'});
  assert.throws(()=>edit('A','90.001',version),{code:'INVALID_COEFFICIENT'});
  assert.throws(()=>edit('A','-1',version),{code:'INVALID_COEFFICIENT'});
  assert.throws(()=>edit('A','90',version,'  '),{code:'COEFFICIENT_REASON_REQUIRED'});
  const rounded=edit('A','80,12',version).data;
  assert.equal(rounded.final_bonus_pct,'16.02');
  assert.equal(report({ordering:'-final_bonus_pct'}).results[0].employee_key,'A');
  assert.equal(api.get("SELECT reason FROM audit_events WHERE event_code='QUARTER_COEFFICIENT_CHANGED' ORDER BY id DESC LIMIT 1").reason,'Подтверждённая корректировка');
});

test('Approval exports match frozen quarterly reports and distinguish blank months from numeric zero',t=>{
  const {call,add,edit,row,lock,brand,exportQuarter,quarterReadiness,closeQuarter}=fixture(t);
  add('A',['100.00','100.00','100.00']);
  add('LATE',[undefined,'0.00','100.00']);
  edit('A','0',1);
  for (const month of months) lock(month);
  const beforeEdit=quarterReadiness().etag;
  edit('LATE','95',1);
  assert.throws(()=>closeQuarter(beforeEdit),{status:412});
  const beforeClose=quarterReadiness().etag;
  closeQuarter(beforeClose);
  assert.equal(row('A').status,'FINAL');
  assert.equal(row('A').can_edit_coefficient,false);
  assert.throws(()=>edit('A','80',2),{code:'QUARTER_FINAL'});

  function assertExport(version,expected) {
    const {job,rows}=exportQuarter(version);
    assert.equal(job.approval,true);
    assert.equal(job.quarter,quarter);
    const heading=rowNo=>rows.find(row=>row.rowNo===rowNo).entries;
    const field=(key,column)=>rows.find(row=>row.entries[3]?.value===`Employee ${key}`).entries[column];
    assert.equal(heading(2)[3].value,'Bonus calculation');
    assert.equal(heading(3)[10].value,'Q3 2026');
    assert.match(heading(3)[3].value,new RegExp(`Published · v${version}$`));
    assert.deepEqual(heading(5).slice(6,9).map(cell=>cell.value),['July','August','September']);
    assert.equal(field('A',12).value,'0.2');
    assert.equal(field('A',14).value,expected==='0.00'?'0':'0.8');
    assert.equal(field('A',16).value,expected==='0.00'?'0':'0.16');
    assert.equal(field('A',16).percentage,true);
    assert.ok(Math.abs(Number(field('A',18).value)-Number(field('A',14).value))<1e-12);
    assert.equal(field('LATE',6).value,'');
    assert.equal(field('LATE',7).value,'0');
    assert.equal(field('LATE',7).type,'n');
    assert.equal(heading(31)[22].value,'Performance assessment statistic');
    const custom=rows.find(row=>row.rowNo>=34 && row.entries[22]?.value==='0.95').entries;
    assert.equal(custom[23].value,'1');
    assert.equal(custom[24].value,'0.5');
  }
  assertExport(1,'0.00');
  const {etag}=quarterReadiness();
  const reopened=call('POST',`/quarters/${quarter}/reopen/`,{match:etag,body:{brand_id:brand.id,reason:'Корректировка квартала'}}).data;
  assert.equal(reopened.can_close,true);
  assert.ok(reopened.months.every(month=>month.status==='LOCKED'));
  assert.throws(()=>closeQuarter(beforeClose),{status:412});
  assert.equal(row('A').coefficient_pct,'0.00');
  assert.equal(row('A').can_edit_coefficient,true);
  edit('A','80',2);
  closeQuarter();
  assert.equal(row('A').final_bonus_pct,'16.00');
  assert.equal(row('A',{publication_version:'1'}).final_bonus_pct,'0.00');
  assertExport(1,'0.00');
  assertExport(2,'16.00');
});
