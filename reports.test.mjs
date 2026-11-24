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
  return { invoke, quarterly, changeFact, prepareLock, lock, brand, otherBrand };
}

function taskPath(month, key) {
  return `/months/${month}/employees/${key}/tasks/`;
}

function employee(report, key) {
  return report.results.find(row => row.employee_key === key);
}

test('Quarter uses exact monthly KPI, includes overperformance, and distinguishes absent employment from missing facts', t => {
  const { invoke, quarterly, changeFact, prepareLock } = fixture(t);
  const [first, , third] = months;
  const row = employee(invoke('GET', '/reports/monthly/', { query: { month: first } }).data, '000424');
  assert.equal(row.kpi_pct, '100.01');

  const report = quarterly();
  assert.equal(report.status, 'PROVISIONAL');
  assert.deepEqual([employee(report, '000421').kpi_pct, employee(report, '000421').bonus_pct], ['93.33', '18.67']);
  assert.deepEqual([employee(report, '000422').kpi_pct, employee(report, '000422').bonus_pct], ['120.00', '24.00']);
  const partialEmployment = employee(report, '000423');
  assert.deepEqual([partialEmployment.kpi_pct, partialEmployment.bonus_pct], ['66.67', '13.33']);
  assert.equal(partialEmployment.months[0].state, 'OUT_OF_EMPLOYMENT');
  assert.equal(partialEmployment.months[0].kpi_pct, '0.00');
  assert.equal(employee(report, '000424').kpi_pct, '100.00');

  const originalApproval = prepareLock(third);
  changeFact(third, '000421', null);
  assert.throws(() => invoke('POST', `/months/${third}/lock/`, originalApproval), error => error.status === 412);
  assert.throws(() => invoke('POST', `/months/${third}/lock/`, prepareLock(third)), { code: 'MONTH_INCOMPLETE' });
  const missing = employee(quarterly(), '000421');
  assert.deepEqual([missing.kpi_pct, missing.bonus_pct, missing.months[2].state], [null, null, 'INCOMPLETE']);
  changeFact(third, '000421', '0.00');
  const zero = employee(quarterly(), '000421');
  assert.deepEqual([zero.kpi_pct, zero.bonus_pct, zero.months[2].state, zero.months[2].kpi_pct], ['66.67', '13.33', 'CURRENT', '0.00']);
});

test('Quarter closes separately from its months and preserves original publication versions', t => {
  const { invoke, quarterly, changeFact, lock, brand, otherBrand } = fixture(t);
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
  const releases = months.map(lock);
  assert.deepEqual(releases.map(row => row.quarter_status), ['PROVISIONAL', 'PROVISIONAL', 'PROVISIONAL']);
  assert.equal(quarterly().status,'PROVISIONAL');
  assert.equal(readQuarter().data.can_close,true);
  assert.deepEqual(readQuarter().data.months.map(({status})=>status),['LOCKED','LOCKED','LOCKED']);
  assert.throws(()=>closeQuarter(null),{status:428});
  assert.throws(()=>closeQuarter(open.tag),{status:412});
  assert.equal(closeQuarter().status,'FINAL');
  assert.throws(()=>closeQuarter(),{code:'QUARTER_LOCKED'});

  const original = quarterly();
  assert.equal(original.status, 'FINAL');
  assert.equal(original.publication_version, 1);
  assert.deepEqual(employee(original, '000421').months.map(month => month.publication_id), releases.map(row => row.publication_id));

  function exportedMonth(version) {
    const {data:job}=invoke('POST','/workbooks/exports/',{body:{kind:'summary',month:second,approval:true,brand_id:brand.id,publication_version:version}});
    assert.equal(job.source_etag,null);
    const {data:buffer}=invoke('GET',`/workbooks/exports/${job.id}/file/`);
    return readXlsx(buffer,'Overview').find(row=>row.entries[3]?.value==='Test employee 000421').entries;
  }
  assert.equal(exportedMonth()[11].value,'1');

  const { tag } = invoke('GET', `/months/${second}/readiness/`,{query:{brand_id:brand.id}});
  invoke('POST', `/months/${second}/reopen/`, { match: tag, body: { brand_id:brand.id,reason: 'Test correction' } });
  changeFact(second, '000421', '60.00');
  const provisional = quarterly();
  assert.equal(provisional.status, 'PROVISIONAL');
  assert.equal(employee(provisional, '000421').kpi_pct, '80.00');
  assert.equal(employee(quarterly(1), '000421').kpi_pct, '93.33');
  assert.throws(()=>exportedMonth(),{status:428});
  assert.equal(exportedMonth(releases[1].publication_version)[11].value,'1');

  lock(second);
  assert.equal(quarterly().status,'PROVISIONAL');
  closeQuarter();
  const current = quarterly();
  assert.equal(current.status, 'FINAL');
  assert.equal(current.publication_version, 2);
  assert.deepEqual(employee(current, '000421').months.map(month => month.publication_version), [1, 2, 1]);
  assert.deepEqual(employee(quarterly(1), '000421').months.map(month => month.publication_version), [1, 1, 1]);
  assert.equal(employee(current, '000421').kpi_pct, '80.00');
});
