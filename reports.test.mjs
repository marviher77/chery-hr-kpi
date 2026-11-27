import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from './server.mjs';
import { readXlsx } from './xlsx.mjs';

const quarter = '2026-Q3';
const months = ['2026-07', '2026-08', '2026-09'];
const closedOn = '2026-10-05';

function fixture(testContext) {
  const app = createApp({
    allowDomains: 'chery.example',
    bootstrapEmail: 'hr@chery.example',
    bootstrapPassword: 'ReportsTest2026!',
    clock: () => new Date('2026-10-10T12:00:00Z'),
  });
  testContext.after(() => app.close());
  const { api } = app;
  const user = api.get("SELECT * FROM users WHERE role='ADMIN'");

  function invoke(method, path, { actor = user, ...options } = {}) {
    const requestId = randomUUID();
    let tag;
    const context = {
      user: actor,
      requestId,
      header: name => name === 'idempotency-key' ? requestId : undefined,
      reply(data, status, headers = {}) {
        tag = headers.ETag;
        return { response: true, data, status, headers };
      },
    };
    context.audit = (...args) => api.audit(context, ...args);
    const data = api.invoke(context, method, path, options);
    return { data, tag };
  }

  const [brand, otherBrand] = invoke('GET', '/org/brands/').data.results;
  const department = invoke('POST', '/org/departments/', { body: { brand_id: brand.id, code: 'QA', name: 'Quality' } }).data;
  const team = invoke('POST', '/org/teams/', { body: { department_id: department.id, code: 'T1', name: 'QA' } }).data;
  const employees = [
    { key: '000421', category: 'BUSINESS', facts: [['100.00'], ['100.00'], ['80.00']] },
    { key: '000422', category: 'BUSINESS', facts: [['120.00'], ['120.00'], ['120.00']] },
    { key: '000423', category: 'SUPPORT', facts: [null, ['100.00'], ['100.00']] },
    { key: '000424', category: 'SUPPORT', facts: [['100.00', '100.01'], ['100.00'], ['100.00']] },
  ];
  for (const { key, category, facts } of employees) {
    invoke('POST', '/employees/', {
      body: { employee_key: key, full_name: `Test employee ${key}`, position: 'Quality specialist', assignment: { team_id: team.id, category, effective_from: `${facts[0] ? months[0] : months[1]}-01` } },
    });
  }
  for (const month of months) invoke('POST', '/months/', { body: { month } });
  for (const { key, facts } of employees) {
    facts.forEach((entries, index) => {
      if (!entries) return;
      const path = taskPath(months[index], key);
      for (const [taskIndex, completion_pct] of entries.entries()) {
        const { tag } = invoke('GET', path);
        invoke('POST', path, {
          match: tag,
          body: { title: `Task ${taskIndex + 1}`, weight_pct: entries.length === 1 ? '100.00' : '50.00', completion_pct },
        });
      }
    });
  }

  function changeFact(month, key, completion_pct) {
    const path = taskPath(month, key);
    const { task_key } = invoke('GET', path).data.results[0];
    const resource = `${path}${task_key}/`;
    invoke('PATCH', resource, { match: invoke('GET', resource).tag, body: { completion_pct } });
  }

  function prepareLock(month) {
    const { tag } = invoke('GET', `/months/${month}/readiness/`,{query:{brand_id:brand.id}});
    const { data: approval } = invoke('POST', '/workbooks/exports/', { match: tag, body: { kind: 'summary', month, approval: true,brand_id:brand.id } });
    return { match: tag, body: { brand_id:brand.id,approval_export_id: approval.id, approval_date: closedOn } };
  }

  const lock = month => invoke('POST', `/months/${month}/lock/`, prepareLock(month)).data;
  const quarterly = version => invoke('GET', '/reports/quarterly/', { query: {quarter,brand_id:brand.id,...(version?{publication_version:String(version)}:{})} }).data;
  function addGoal(key, body = {}) {
    const path=goalPath(quarter,key);
    return invoke('POST',path,{match:invoke('GET',path).tag,body:{title:'Quarter objective',weight_pct:100,value_target:100,value_fact:100,...body}}).data;
  }
  const completeGoals=()=>employees.forEach(({key})=>addGoal(key));
  return { api, invoke, quarterly, changeFact, prepareLock, lock, addGoal, completeGoals, brand, otherBrand };
}

function goalPath(quarter,key) {
  return '/quarters/'+quarter+'/employees/'+key+'/goals/';
}

function taskPath(month, key) {
  return `/months/${month}/employees/${key}/tasks/`;
}

function employee(report, key) {
  return report.results.find(row => row.employee_key === key);
}

test('The employee roster includes visible tasks and goals by quarter before pagination', t => {
  const { api,invoke,lock,otherBrand }=fixture(t);
  const roster=(query={},actor)=>invoke('GET','/employees/',{query,actor}).data;
  const keys=list=>list.results.map(row=>row.employee_key);
  assert.equal(roster({quarter,page_size:1}).count,4);
  assert.equal(roster({quarter,page_size:1}).results.length,1);
  assert.equal(roster({quarter:'2026-Q4'}).count,0);
  assert.throws(()=>roster({quarter:'2026-Q5'}),{code:'VALIDATION_ERROR'});

  invoke('POST','/months/',{body:{month:'2026-10'}});
  const october=taskPath('2026-10','000424');
  const task=invoke('POST',october,{match:invoke('GET',october).tag,body:{title:'October plan',weight_pct:'100.00'}}).data;
  assert.equal(task.completion_pct,null);
  assert.deepEqual(keys(roster({quarter:'2026-Q4',page_size:1})),['000424']);
  assert.equal(roster({quarter:'2026-Q4',q:'000422'}).count,0);
  assert.deepEqual(keys(roster({q:'000422'})),['000422']);
  invoke('DELETE',october+task.task_key+'/',{match:invoke('GET',october+task.task_key+'/').tag});
  assert.equal(roster({quarter:'2026-Q4'}).count,0);
  const goals=goalPath('2026-Q4','000422');
  const {data:goal}=invoke('POST',goals,{match:invoke('GET',goals).tag,body:{title:'Q4 objective',weight_pct:100}});
  assert.deepEqual(keys(roster({quarter:'2026-Q4'})),['000422']);
  const goalItem=goals+goal.goal_key+'/';
  invoke('DELETE',goalItem,{match:invoke('GET',goalItem).tag});
  assert.equal(roster({quarter:'2026-Q4'}).count,0);

  lock('2026-09');
  api.run(`UPDATE tasks SET archived_at=? WHERE employee_id IN
    (SELECT id FROM employees WHERE employee_key='000422')`,api.now());
  assert.deepEqual(keys(roster({quarter,q:'000422'})),['000422']);

  const department=invoke('POST','/org/departments/',{body:{brand_id:otherBrand.id,code:'TRANSFER',name:'Transfer department'}}).data;
  const team=invoke('POST','/org/teams/',{body:{department_id:department.id,code:'TRANSFER',name:'Transfer team'}}).data;
  const transferred='/employees/000421/';
  invoke('POST',transferred+'assignments/',{match:invoke('GET',transferred).tag,body:{
    team_id:team.id,category:'BUSINESS',effective_from:'2026-10-01',reason:'Quarter roster access test',
  }});
  const {id}=invoke('POST','/users/',{body:{email:'transfer.hr@chery.example',role:'HR',brand_ids:[otherBrand.id]}}).data;
  const hr=api.get('SELECT * FROM users WHERE id=?',id);
  assert.deepEqual(keys(roster({},hr)),['000421']);
  assert.equal(roster({quarter},hr).count,0);
});

test('The employee roster finds the newest visible monthly task and includes employees without tasks', t=>{
  const {api,invoke,lock,addGoal,brand,otherBrand}=fixture(t);
  const roster=(query={},actor)=>invoke('GET','/employees/',{query:{include_latest_task_month:true,ordering:'employee_key',...query},actor}).data;
  const createEmployee=(employee_key,team_id)=>invoke('POST','/employees/',{body:{
    employee_key,full_name:`Employee ${employee_key}`,position:'Quality specialist',
    assignment:{team_id,category:'BUSINESS',effective_from:'2026-07-01'},
  }}).data;
  const team=employee(roster(),'000421').team_id;
  lock('2026-09');
  createEmployee('000425',team);
  createEmployee('000426',team);
  addGoal('000426');

  api.run(`UPDATE tasks SET archived_at=? WHERE month='2026-09' AND employee_id=(SELECT id FROM employees WHERE employee_key='000422')`,api.now());
  invoke('POST','/months/',{body:{month:'2027-01'}});
  const resource=taskPath('2027-01','000424');
  const {data:future}=invoke('POST',resource,{match:invoke('GET',resource).tag,body:{title:'Newer task',weight_pct:'100.00'}});
  const people=roster();
  assert.equal(people.count,6);
  assert.deepEqual(people.results.map(row=>[row.employee_key,row.latest_task_month]),[
    ['000421','2026-09'],['000422','2026-09'],['000423','2026-09'],
    ['000424','2027-01'],['000425',null],['000426',null],
  ]);
  assert.equal(roster({page:2,page_size:3}).results[0].latest_task_month,'2027-01');
  assert.ok(!Object.hasOwn(invoke('GET','/employees/').data.results[0],'latest_task_month'));
  invoke('DELETE',resource+future.task_key+'/',{match:invoke('GET',resource+future.task_key+'/').tag});
  assert.equal(employee(roster(),'000424').latest_task_month,'2026-09');

  const department=invoke('POST','/org/departments/',{body:{brand_id:otherBrand.id,code:'SCOPED',name:'New department'}}).data;
  const newTeam=invoke('POST','/org/teams/',{body:{department_id:department.id,code:'SCOPED',name:'New team'}}).data;
  const transfer='/employees/000421/';
  invoke('POST',transfer+'assignments/',{match:invoke('GET',transfer).tag,body:{
    team_id:newTeam.id,category:'BUSINESS',effective_from:'2026-10-01',reason:'Transfer',
  }});
  const userFor=(email,brand_id)=>{
    const {id}=invoke('POST','/users/',{body:{email,role:'HR',brand_ids:[brand_id]}}).data;
    return api.get('SELECT * FROM users WHERE id=?',id);
  };
  const newBrandHR=userFor('newbrand.hr@chery.example',otherBrand.id);
  assert.deepEqual(roster({},newBrandHR).results.map(row=>[row.employee_key,row.latest_task_month]),[['000421',null]]);
  const previousBrandHR=userFor('previousbrand.hr@chery.example',brand.id);
  assert.equal(employee(roster({},previousBrandHR),'000421'),undefined);
  assert.equal(employee(roster(),'000421').latest_task_month,'2026-09');
});

test('Monthly tasks and quarterly goals use identical typed calculations and retain imported results on unit edits', t=>{
  const {api,invoke,brand}=fixture(t);
  const month='2026-10', quarter='2026-Q4', key='000421';
  invoke('POST','/months/',{body:{month}});
  const typeSets=[
    [taskPath(month,key),'task_key','tasks','/reports/monthly/',{month}],
    [goalPath(quarter,key),'goal_key','quarter_goals','/reports/quarterly/',{quarter}],
  ];
  for (const [path,idField,table,reportPath,period] of typeSets) {
    const create=body=>invoke('POST',path,{match:invoke('GET',path).tag,body}).data;
    const patch=(item,body)=>{
      const resource=path+item[idField]+'/';
      return invoke('PATCH',resource,{match:invoke('GET',resource).tag,body}).data;
    };
    const current=()=>employee(invoke('GET',reportPath,{query:{...period,brand_id:brand.id}}).data,key);
    const growth=create({title:'Increase revenue',weight_pct:'30',calculation_type:'RATIO',value_unit:' % ',value_target:10,value_fact:'-3.125'});
    assert.deepEqual([growth.value_unit,growth.value_fact,growth.completion_pct,growth.contribution_pct],['%','-3.125','0.00','0.00']);
    const rank=create({title:'Top 10 sales',weight_pct:'40',calculation_type:'TOP_RANK',value_target:10,value_fact:13});
    assert.deepEqual([rank.completion_pct,rank.contribution_pct],['76.92','30.77']);
    const meeting=create({title:'Hold the weekly meeting',weight_pct:'30',calculation_type:'BINARY'});
    assert.deepEqual([meeting.value_target,meeting.value_fact,meeting.completion_pct],['1',null,null]);
    assert.equal(current().readiness,'INCOMPLETE');
    assert.throws(()=>patch(rank,{value_fact:'10.5'}),{code:'VALIDATION_ERROR'});
    assert.throws(()=>patch(meeting,{value_fact:2}),{code:'VALIDATION_ERROR'});
    assert.throws(()=>patch(growth,{value_target:-1}),{code:'VALIDATION_ERROR'});
    assert.equal(patch(meeting,{value_fact:0}).completion_pct,'0.00');
    assert.deepEqual([current().readiness,current().kpi_pct],['READY','30.77']);
    assert.equal(patch(rank,{value_fact:10}).contribution_pct,'40.00');
    const surpassed=patch(rank,{value_fact:8});
    assert.deepEqual([surpassed.completion_pct,surpassed.contribution_pct],['125.00','50.00']);
    assert.equal(patch(meeting,{value_fact:1}).contribution_pct,'30.00');
    assert.equal(patch(growth,{value_fact:'+12'}).contribution_pct,'36.00');
    assert.equal(current().kpi_pct,'116.00');

    const imported={active:true,completion_pct:'95.00',contribution_pct:'28.50'};
    api.run(`UPDATE ${table} SET source_result=? WHERE id=?`,JSON.stringify(imported),growth[idField]);
    assert.equal(patch(growth,{value_unit:'percent'}).completion_pct,'95.00');
    const converted=patch(growth,{calculation_type:'TOP_RANK'});
    assert.deepEqual([converted.value_unit,converted.value_fact,converted.value_target,converted.completion_pct],[null,null,null,null]);
    assert.equal(current().readiness,'INCOMPLETE');
  }
});

test('Quarter KPI uses weighted goals and keeps monthly overperformance and missing facts separate', t => {
  const { invoke, quarterly, changeFact, prepareLock, addGoal } = fixture(t);
  const [first, , third] = months;
  const row = employee(invoke('GET', '/reports/monthly/', { query: { month: first } }).data, '000424');
  assert.equal(row.kpi_pct, '100.01');

  assert.deepEqual([employee(quarterly(),'000421').kpi_pct,employee(quarterly(),'000421').goal_issues],[null,['NO_GOALS']]);
  addGoal('000421',{title:'Outperform',weight_pct:'20.00',value_target:50,value_fact:60});
  addGoal('000421',{title:'Complete',weight_pct:'80.00'});
  addGoal('000422',{value_fact:120});
  addGoal('000423',{value_fact:0});
  addGoal('000424',{value_target:0,value_fact:10});
  const report = quarterly();
  assert.equal(report.status, 'PROVISIONAL');
  const weighted=employee(report,'000421');
  assert.deepEqual([weighted.calculation_source,weighted.kpi_pct,weighted.bonus_pct],['QUARTER_GOALS','104.00','20.80']);
  assert.deepEqual(weighted.goals.filter(row=>row.title==='Outperform').map(row=>[row.completion_pct,row.contribution_pct]),[['120.00','24.00']]);
  assert.deepEqual([employee(report, '000422').kpi_pct, employee(report, '000422').bonus_pct], ['120.00', '24.00']);
  const partialEmployment = employee(report, '000423');
  assert.deepEqual([partialEmployment.kpi_pct, partialEmployment.bonus_pct], ['0.00', '0.00']);
  assert.equal(partialEmployment.months[0].state, 'OUT_OF_EMPLOYMENT');
  assert.equal(partialEmployment.months[0].kpi_pct, null);
  assert.deepEqual([employee(report,'000424').kpi_pct,employee(report,'000424').goal_issues],[null,['MISSING_FACT']]);

  const originalApproval = prepareLock(third);
  changeFact(third, '000421', null);
  assert.throws(() => invoke('POST', `/months/${third}/lock/`, originalApproval), error => error.status === 412);
  assert.throws(() => invoke('POST', `/months/${third}/lock/`, prepareLock(third)), { code: 'MONTH_INCOMPLETE' });
  const missing = employee(quarterly(), '000421');
  assert.deepEqual([missing.kpi_pct, missing.bonus_pct, missing.months[2].state], ['104.00','20.80','INCOMPLETE']);
  changeFact(third, '000421', '0.00');
  const zero = employee(quarterly(), '000421');
  assert.deepEqual([zero.kpi_pct, zero.bonus_pct, zero.months[2].state, zero.months[2].kpi_pct], ['104.00','20.80','CURRENT','0.00']);
});

test('Quarter closes separately from its months and preserves original publication versions', t => {
  const { invoke, quarterly, changeFact, lock, completeGoals, brand, otherBrand } = fixture(t);
  const [, second] = months;
  const hrId=invoke('POST','/users/',{body:{email:'brand.hr@chery.example',role:'HR',brand_ids:[brand.id]}}).data.id;
  const actor={id:hrId,role:'HR',brand_ids:[brand.id]};
  const readQuarter=()=>invoke('GET',`/quarters/${quarter}/readiness/`,{actor,query:{brand_id:brand.id}});
  const closeQuarter=(match=readQuarter().tag)=>invoke('POST',`/quarters/${quarter}/lock/`,{actor,match,body:{brand_id:brand.id}}).data;
  const open=readQuarter();
  assert.equal(open.data.can_close,false);
  assert.deepEqual(open.data.months.map(({status})=>status),['OPEN','OPEN','OPEN']);
  assert.throws(()=>closeQuarter(open.tag),{code:'QUARTER_INCOMPLETE'});
  assert.throws(()=>invoke('GET',`/quarters/${quarter}/readiness/`,{actor,query:{brand_id:otherBrand.id}}),{status:404});
  assert.throws(()=>invoke('POST',`/quarters/${quarter}/lock/`,{actor,match:open.tag,body:{brand_id:otherBrand.id}}),{status:404});
  assert.throws(()=>invoke('POST',`/quarters/${quarter}/lock/`,{actor:{role:'TEAM_LEAD'},match:open.tag,body:{brand_id:brand.id}}),{status:403});
  completeGoals();
  assert.equal(readQuarter().data.can_close,true);
  assert.deepEqual(readQuarter().data.months.map(({status})=>status),['OPEN','OPEN','OPEN']);
  assert.throws(()=>closeQuarter(null),{status:428});
  assert.throws(()=>closeQuarter(open.tag),{status:412});
  assert.equal(closeQuarter().status,'FINAL');
  assert.throws(()=>closeQuarter(),{code:'QUARTER_LOCKED'});

  const original = quarterly();
  assert.equal(original.status, 'FINAL');
  assert.equal(original.publication_version, 1);
  assert.deepEqual(employee(original,'000421').months.map(month=>month.publication_id??null),[null,null,null]);
  const releases=months.map(lock);
  assert.deepEqual(releases.map(row=>row.quarter_status),['FINAL','FINAL','FINAL']);

  function exportedMonth(version) {
    const {data:job}=invoke('POST','/workbooks/exports/',{body:{kind:'summary',month:second,approval:true,brand_id:brand.id,publication_version:version}});
    assert.equal(job.source_etag,null);
    const {data:buffer}=invoke('GET',`/workbooks/exports/${job.id}/file/`);
    return readXlsx(buffer,'Overview').find(row=>row.entries[3]?.value==='Test employee 000421').entries;
  }
  assert.equal(exportedMonth()[11].value,'1');

  const { tag } = invoke('GET', `/months/${second}/readiness/`,{query:{brand_id:brand.id}});
  const reopenMonth=invoke('POST', '/months/'+second+'/reopen/', {match:tag,body:{brand_id:brand.id,reason:'Test correction'}}).data;
  assert.equal(reopenMonth.quarter_status,'FINAL');
  changeFact(second, '000421', '60.00');
  const provisional = quarterly();
  assert.equal(provisional.status,'FINAL');
  assert.equal(employee(provisional,'000421').kpi_pct,'100.00');
  assert.equal(employee(quarterly(1),'000421').kpi_pct,'100.00');
  assert.throws(()=>exportedMonth(),{status:428});
  assert.equal(exportedMonth(releases[1].publication_version)[11].value,'1');

  lock(second);
  invoke('POST','/quarters/'+quarter+'/reopen/',{actor,match:readQuarter().tag,body:{brand_id:brand.id,reason:'Quarter correction'}});
  assert.equal(quarterly().status,'PROVISIONAL');
  const goal=goalPath(quarter,'000421')+employee(quarterly(),'000421').goals[0].goal_key+'/';
  invoke('PATCH',goal,{match:invoke('GET',goal).tag,body:{value_fact:80}});
  closeQuarter();
  const current = quarterly();
  assert.equal(current.status, 'FINAL');
  assert.equal(current.publication_version, 2);
  assert.deepEqual(employee(current, '000421').months.map(month => month.publication_version), [1, 2, 1]);
  assert.deepEqual(employee(quarterly(1), '000421').months.map(month => month.publication_version), [null, null, null]);
  assert.equal(employee(current, '000421').kpi_pct, '80.00');
});

test('Quarter goals can be planned before any month exists and archived goals can be recovered via audit', t=>{
  const {api,invoke,brand}=fixture(t);
  const next='2026-Q4';
  assert.equal(invoke('POST','/quarters/',{body:{quarter:next}}).data.quarter,next);
  assert.throws(()=>invoke('POST','/quarters/',{body:{quarter:next}}),{code:'QUARTER_EXISTS'});
  const path=goalPath(next,'000421');
  const empty=invoke('GET',path);
  const add=(body,match=invoke('GET',path).tag)=>invoke('POST',path,{match,body:{title:'Quarter target',value_target:50,value_fact:60,...body}}).data;
  const first=add({weight_pct:60});
  assert.throws(()=>add({weight_pct:30},empty.tag),{status:412});
  assert.throws(()=>add({weight_pct:50}),{code:'WEIGHT_TOTAL_EXCEEDED'});
  const second=add({title:'Smaller goal',weight_pct:40});
  const before=invoke('GET',path);
  const changed=invoke('PATCH',path,{match:before.tag,body:{weights:[
    {goal_key:first.goal_key,weight_pct:30},{goal_key:second.goal_key,weight_pct:70},
  ]}});
  assert.equal(changed.data.total_weight_pct,'100.00');
  assert.equal(changed.data.kpi_pct,'120.00');
  assert.notEqual(changed.tag,before.tag);
  const item=path+first.goal_key+'/';
  invoke('DELETE',item,{match:invoke('GET',item).tag});
  const event=api.get("SELECT id FROM audit_events WHERE event_code='QUARTER_GOAL_ARCHIVED' AND object_id=?",first.goal_key);
  const auditPath='/audit-events/'+event.id+'/';
  assert.equal(invoke('GET',auditPath).data.recovery.available,true);
  assert.equal(invoke('POST',auditPath+'restore/',{body:{}}).data.restored,true);
  assert.equal(invoke('GET',path).data.total_weight_pct,'100.00');
  assert.equal(invoke('GET',auditPath).data.recovery.available,false);
  assert.equal(invoke('GET','/quarters/'+next+'/readiness/',{query:{brand_id:brand.id}}).data.months.every(month=>month.status==='NOT_CREATED'),true);
});

test('Previously published monthly-based quarterly rows retain their formula and existing month links',t=>{
  const {api,invoke,quarterly,lock,brand,completeGoals}=fixture(t);
  const releases=months.map(lock);
  const current=employee(quarterly(),'000421');
  const {calculation_source,goals,goal_issues,...original}=current;
  const id=api.id();
  const links=releases.map(row=>({month:row.month,brand_id:brand.id,publication_id:row.publication_id}));
  api.run('INSERT INTO quarter_publications(id,quarter,brand_id,version,created_at,months) VALUES(?,?,?,?,?,?)',id,quarter,brand.id,1,api.now(),JSON.stringify(links));
  api.run('INSERT INTO quarter_results(publication_id,employee_id,payload) VALUES(?,?,?)',id,original.employee_id,JSON.stringify({...original,
    status:'FINAL',publication_version:1,kpi_pct:'93.33',bonus_pct:'18.67',accrued_bonus_pct:'18.67',final_bonus_pct:'18.67'}));
  api.periods.setQuarterRelease(quarter,brand.id,id);
  const report=employee(quarterly(),'000421');
  assert.deepEqual([report.calculation_source,report.kpi_pct,report.final_bonus_pct],['MONTHLY_LEGACY','93.33','18.67']);
  const quarterGoal=goalPath(quarter,'000421');
  assert.deepEqual(invoke('GET',quarterGoal).data.goals,[]);
  assert.throws(()=>invoke('POST',quarterGoal,{match:'"1"',body:{title:'Locked goal',weight_pct:100}}),{code:'QUARTER_LOCKED'});
  const readiness='/months/'+months[0]+'/readiness/';
  const {tag}=invoke('GET',readiness,{query:{brand_id:brand.id}});
  const opened=invoke('POST','/months/'+months[0]+'/reopen/',{match:tag,body:{brand_id:brand.id,reason:'Legacy reopen'}}).data;
  assert.equal(opened.quarter_status,'PROVISIONAL');
  completeGoals();
  assert.equal(employee(quarterly(),'000421').kpi_pct,'100.00');
  assert.equal(employee(quarterly(1),'000421').kpi_pct,'93.33');
});

test('Published rows and historical export survive purging the employee and the former brand', async t=>{
  const {api,invoke,quarterly,lock,completeGoals,brand}=fixture(t);
  completeGoals();
  const releases=months.map(lock);
  const quarterPath=`/quarters/${quarter}/`;
  const quarterState=invoke('GET',quarterPath+'readiness/',{query:{brand_id:brand.id}});
  invoke('POST',quarterPath+'lock/',{match:quarterState.tag,body:{brand_id:brand.id}});
  const before=employee(quarterly(1),'000421');
  const monthlyPath=`/months/${months[0]}/employees/000421/`;
  const savedMonth=invoke('GET',monthlyPath).data;
  const purge=(kind,id)=>{
    const path=`/deletions/${kind}/${id}/`;
    const preview=invoke('GET',path);
    assert.equal(preview.data.can_delete,true,preview.data.blocker);
    return invoke('DELETE',path,{match:preview.tag,body:{reason:'Test correction'}}).data;
  };
  await purge('employees','000421');
  assert.equal(api.get('SELECT id FROM employees WHERE employee_key=?','000421'),undefined);
  assert.equal(invoke('GET',monthlyPath).data.kpi_pct,savedMonth.kpi_pct);
  assert.equal(invoke('GET',monthlyPath).data.can_edit,false);
  assert.equal(employee(quarterly(1),'000421').final_bonus_pct,before.final_bonus_pct);

  api.run('UPDATE assignments SET effective_to=?','2026-10-01');
  await purge('brands',brand.id);
  assert.equal(api.get('SELECT id FROM brands WHERE id=?',brand.id),undefined);
  const formerAssignment=invoke('GET','/employees/000422/assignments/').data.results[0];
  assert.equal(formerAssignment.brand_id,brand.id);
  assert.equal(formerAssignment.team_name,'QA');
  assert.ok(invoke('GET','/reports/archived-brands/').data.results.some(row=>row.id===brand.id));
  assert.equal(invoke('GET',quarterPath+'publications/',{query:{brand_id:brand.id}}).data.results[0].publication_version,1);
  assert.equal(employee(quarterly(1),'000421').final_bonus_pct,before.final_bonus_pct);
  assert.throws(()=>quarterly(),{status:404});
  const actor={role:'HR',brand_ids:[brand.id]};
  assert.throws(()=>invoke('GET','/reports/archived-brands/',{actor}),{status:403});
  assert.throws(()=>invoke('GET',quarterPath+'publications/',{actor,query:{brand_id:brand.id}}),{status:404});
  const {data:job}=invoke('POST','/workbooks/exports/',{body:{kind:'summary',month:months[0],approval:true,
    brand_id:brand.id,publication_version:releases[0].publication_version}});
  const {data:buffer}=invoke('GET',`/workbooks/exports/${job.id}/file/`);
  assert.ok(readXlsx(buffer,'Overview').some(row=>row.entries[3]?.value==='Test employee 000421'));
  assert.deepEqual(api.all('PRAGMA foreign_key_check'),[]);
});
