import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calendarQuarter, parseTaskRoute, quarterMonths, tasksRoute } from './public/calendar.js';

test('Employee task links retain year, quarter and employee through the December–January boundary',()=>{
  const employeeId='b9798e07-4678-49f7-953e-382b0222ad83', employeeKey='000421';
  const december=calendarQuarter('2026-12-31');
  const january=calendarQuarter('2027-01-01');
  assert.deepEqual(quarterMonths(december),['2026-10','2026-11','2026-12']);
  assert.deepEqual(quarterMonths(january),['2027-01','2027-02','2027-03']);
  for (const quarter of [december,january]) {
    const route=tasksRoute({quarter,employeeKey,employeeId});
    assert.deepEqual(parseTaskRoute(route.split('?')[1]),{quarter,quarterView:'goals',employeeKey,employeeId});
    const monthly = tasksRoute({quarter,quarterView:'months',employeeKey,employeeId});
    assert.deepEqual(parseTaskRoute(monthly.split('?')[1]),{quarter,quarterView:'months',employeeKey,employeeId});
  }
  assert.equal(parseTaskRoute('year=2027&quarter=5').quarter,'');
  assert.equal(parseTaskRoute('year=26&quarter=1').quarter,'');
});
