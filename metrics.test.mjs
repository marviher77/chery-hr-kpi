import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KPI_SCALE, normalizeTaskValue, taskContribution, taskPerformance } from './public/task-math.js';
import { completionTone, contributionTone, kpiTone, weightTone } from './public/metrics.js';

test('KPI and weight use exact boundaries shared by the interface and Excel',()=>{
  assert.deepEqual(['79.99','80.00','99.99','100.00','100.01',null].map(kpiTone),
    ['kpi-low','kpi-mid','kpi-mid','kpi-high','kpi-high','']);
  assert.deepEqual(['99.99','100','100.0000','100,00','100.01',null].map(weightTone),
    ['weight-alert','weight-full','weight-full','weight-full','weight-alert','']);
});

test('Task completion and contribution compare exact displayed percentages',()=>{
  assert.deepEqual(['0.00','99.99','100,00','100.01','200.00',null].map(completionTone),
    ['kpi-low','kpi-low','weight-full','kpi-high','kpi-high','']);
  assert.deepEqual(['59.99','60','60.00','60.01','80.00',null].map(value=>contributionTone(value,'60.00')),
    ['kpi-low','','','kpi-high','kpi-high','']);
  assert.equal(contributionTone('60','59.99'),'kpi-high');
});

test('Plan/fact arithmetic preserves legacy percentages and distinguishes zero fact from unavailable plan',()=>{
  const measured={calc_mode:'VALUES',weight_pct:'20.00',value_target:'50',value_fact:'60'};
  assert.deepEqual(taskPerformance(measured),{completion_pct:'120.00',contribution_pct:'24.00'});
  assert.equal(taskContribution(measured),24n*KPI_SCALE);
  assert.deepEqual(taskPerformance({...measured,value_fact:'0'}),{completion_pct:'0.00',contribution_pct:'0.00'});
  for (const value_target of ['0',null]) assert.deepEqual(taskPerformance({...measured,value_target}),{completion_pct:null,contribution_pct:null});
  assert.deepEqual(taskPerformance({weight_pct:'20.00',completion_pct:'120.00'}),{completion_pct:'120.00',contribution_pct:'24.00'});
  assert.equal(taskPerformance({...measured,weight_pct:'100.00',value_target:'3',value_fact:'1'}).contribution_pct,'33.33');
  assert.equal(normalizeTaskValue('00005.2500'),'5.25');
  assert.throws(()=>normalizeTaskValue('0.00001'),RangeError);
});
