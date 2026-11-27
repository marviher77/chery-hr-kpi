import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KPI_SCALE, normalizeTaskMeasurement, normalizeTaskValue, taskContribution, taskPerformance } from './public/task-math.js';
import { completionTone, contributionTone, kpiTone, weightTone } from './public/metrics.js';

test('KPI and weight use exact boundaries shared by the interface and Excel',()=>{
  assert.deepEqual(['79.99','80.00','99.99','100.00','100.01',null].map(kpiTone),
    ['kpi-low','kpi-mid','kpi-mid','kpi-high','kpi-high','']);
  assert.deepEqual(['99.99','100','100.0000','100,00','100.01',null].map(weightTone),
    ['weight-alert','weight-full','weight-full','weight-full','weight-alert','']);
  assert.deepEqual(['299.99','300.00','300.01',null].map(value=>weightTone(value,{target:300})),
    ['weight-alert','weight-full','weight-alert','']);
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

test('Calculation rules score signed growth, ranking ratios, and binary answers exactly',()=>{
  const ratio={weight_pct:'20.00',calculation_type:'RATIO',value_target:'10'};
  const rank={...ratio,calculation_type:'TOP_RANK'};
  const binary={...ratio,calculation_type:'BINARY',value_target:'1'};
  for (const [task,value_fact,completion_pct,contribution_pct,raw] of [
    [ratio,'-3.125','0.00','0.00'],[ratio,'8','80.00','16.00'],[ratio,'12','120.00','24.00'],
    [rank,'13','76.92','15.38',15_384_615_384_615n],[rank,'10','100.00','20.00'],[rank,'8','125.00','25.00'],
    [rank,'1','1000.00','200.00'],[rank,null,null,null],[rank,'0',null,null],
    [binary,'0','0.00','0.00'],[binary,'1','100.00','20.00'],[binary,null,null,null],
  ]) {
    const record={...task,value_fact};
    assert.deepEqual(taskPerformance(record),{completion_pct,contribution_pct});
    const expected=raw??(contribution_pct===null?null:BigInt(contribution_pct.replace('.',''))*KPI_SCALE/100n);
    assert.equal(taskContribution(record),expected);
  }
  assert.equal(normalizeTaskMeasurement('-000.3750','RATIO','value_fact'),'-0.375');
  assert.equal(normalizeTaskMeasurement('-0.0000','RATIO','value_fact'),'0');
  assert.equal(normalizeTaskMeasurement('+8.0000','RATIO','value_fact'),'8');
  assert.equal(normalizeTaskMeasurement(null,'BINARY','value_target'),'1');
  assert.throws(()=>normalizeTaskMeasurement('-1','RATIO','value_target'),RangeError);
  for (const [type,values] of [['TOP_RANK',['0','3.5','-1']],['BINARY',['-1','2',true]]]) {
    for (const value of values) assert.throws(()=>normalizeTaskMeasurement(value,type,'value_fact'),RangeError);
  }
});
