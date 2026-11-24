import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { quarterMonths } from '../public/calendar.js';
import { normalizeTaskValue } from '../public/task-math.js';

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const percent = value => {
  if (value == null) return null;
  if (typeof value !== 'string' || !/^\d{1,16}\.\d{2}$/.test(value)) throw new Error('Invalid cached percentage');
  return value;
};
const amount = value => {
  try { return normalizeTaskValue(value); }
  catch { return null; }
};
const field = (value, limit) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length>limit) throw new Error('Invalid employee or task field');
  return value.trim();
};

export function importEsteo(database, source, adminEmail, confirmedMatches = []) {
  const months=quarterMonths(source.period);
  if (source.format!=='esteo-hr-kpi-cache-v1' || source.brand_code!=='ESTEO' || months.length!==3 || months.join()!==source.months.join() ||
    !/^[a-f0-9]{64}$/.test(source.source_sha256) || !Array.isArray(source.employees) || !Array.isArray(source.blocks)) throw new Error('Invalid ESTEO extract');
  if (!adminEmail || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(adminEmail)) throw new Error('The initial admin email is required');
  database.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
  try {
    database.exec(schema);
    if (database.prepare('SELECT 1 FROM employees LIMIT 1').get() || database.prepare('SELECT 1 FROM users LIMIT 1').get()) throw new Error('Import requires an empty database');
    const sql=text=>database.prepare(text);
    const roster=new Map(source.employees.map(person=>[person.source_row,person]));
    if (roster.size!==source.employees.length) throw new Error('Duplicated Overview row');
    const matched=new Map();
    for (const b of source.blocks.filter(block=>block.match_state==='exact')) {
      if (!roster.has(b.matched_source_row) || matched.has(b.matched_source_row)) throw new Error('Duplicated or invalid verified match');
      matched.set(b.matched_source_row,b);
    }
    for (const [overview,sheet,row] of confirmedMatches) {
      const block=source.blocks.find(item=>item.sheet_index===sheet&&item.name_row===row);
      if (!block || block.match_state!=='unmatched' || !roster.has(overview) || matched.has(overview) || [...matched.values()].includes(block)) throw new Error('Invalid confirmed match');
      matched.set(overview,block);
    }
    const brandId=randomUUID(), now=new Date().toISOString();
    sql('INSERT INTO brands(id,code,name) VALUES (?,?,?)').run(brandId,'ESTEO','ESTEO');
    sql('INSERT INTO quarters(quarter) VALUES (?)').run(source.period);
    const insertMonth=sql('INSERT INTO months(month) VALUES (?)');
    for (const month of months) insertMonth.run(month);
    const insertDepartment=sql('INSERT INTO departments(id,brand_id,code,name) VALUES (?,?,?,?)');
    const insertTeam=sql('INSERT INTO teams(id,department_id,code,name) VALUES (?,?,?,?)');
    const insertEmployee=sql('INSERT INTO employees(id,employee_key,full_name,position,directory_brand_id) VALUES (?,?,?,?,?)');
    const insertAssignment=sql('INSERT INTO assignments(id,employee_id,team_id,category,effective_from) VALUES (?,?,?,?,?)');
    const insertPlan=sql('INSERT INTO period_employees(month,employee_id) VALUES (?,?)');
    const insertBaseline=sql('INSERT INTO excel_kpi_baselines(period,employee_id,payload) VALUES (?,?,?)');
    const insertTask=sql(`INSERT INTO tasks(id,month,employee_id,title,description,weight_pct,completion_pct,value_target,value_fact,calc_mode,source_result,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const departments=new Map(), tasksByMonth=Object.fromEntries(months.map(month=>[month,0])), skipped=[];
    let directors=0;
    for (const person of roster.values()) {
      if (!Number.isInteger(person.display_no)||person.display_no<1) throw new Error('Invalid internal employee number');
      const department=field(person.department,240);
      if (!departments.has(department)) {
        const id=randomUUID(), teamId=randomUUID();
        insertDepartment.run(id,brandId,`D${String(departments.size+1).padStart(2,'0')}`,department);
        insertTeam.run(teamId,id,'UNSPECIFIED','Отдел не указан');
        departments.set(department,teamId);
      }
      const employeeId=randomUUID(), employeeKey=`ESTEO-${String(person.display_no).padStart(4,'0')}`;
      insertEmployee.run(employeeId,employeeKey,field(person.full_name,240),field(person.position,200),brandId);
      const director=department.toLowerCase()==='directors';
      if (director) directors++;
      insertAssignment.run(randomUUID(),employeeId,departments.get(department),director?'BUSINESS':'SUPPORT',`${months[0]}-01`);
      const details=matched.get(person.source_row);
      for (const [index,month] of months.entries()) {
        insertPlan.run(month,employeeId);
        let task_count=0;
        for (const task of (details?.tasks??[]).filter(item=>item.month===month)) {
          const weight=percent(task.weight_pct);
          if (weight==null || Number(weight)<=0 || Number(weight)>100) {
            skipped.push([details.sheet_index,task.row_no,month,weight??'',weight==null?'Вес отсутствует':'Вес вне диапазона']);
            continue;
          }
          const completion=percent(task.completion_pct), target=amount(task.value_target), fact=amount(task.value_fact);
          const imported={active:true,completion_pct:completion,contribution_pct:percent(task.contribution_pct),
            target:task.target_source,fact:task.fact_source,comment:task.comment,calculation:task.calculation_kind,
            sheet:details.sheet_index,row:task.row_no};
          const description=[task.description,task.comment&&`Excel: ${task.comment}`].filter(Boolean).join('\n\n').slice(0,4000);
          insertTask.run(randomUUID(),month,employeeId,field(task.title,200),description,weight,completion,target,fact,
            target==null&&fact==null?'LEGACY':'VALUES',JSON.stringify(imported),now,now);
          task_count++;
        }
        tasksByMonth[month]+=task_count;
        insertBaseline.run(month,employeeId,JSON.stringify({task_count,kpi_pct:percent(person.monthly_kpi_pct[index])}));
      }
      insertBaseline.run(source.period,employeeId,JSON.stringify({kpi_pct:percent(person.quarter_kpi_pct),
        bonus_rate_pct:percent(person.bonus_base_pct),accrued_bonus_pct:percent(person.accrued_bonus_pct),
        coefficient_pct:percent(person.coefficient_pct),final_bonus_pct:percent(person.final_bonus_pct)}));
    }
    const counts={employees:roster.size,departments:departments.size,business:directors,support:roster.size-directors,
      tasksByMonth,withoutConfirmedDetails:roster.size-matched.size,skipped:skipped.length};
    const settings=sql('INSERT INTO settings(key,value) VALUES (?,?)');
    settings.run('initial_admin_email',adminEmail.trim().toLowerCase());
    settings.run('prepared_workbook',JSON.stringify({source_sha256:source.source_sha256,period:source.period,counts}));
    if (sql('PRAGMA foreign_key_check').get()) throw new Error('Prepared database has invalid references');
    database.exec('COMMIT');
    return {counts,skipped,unmatchedOverview:source.employees.filter(row=>!matched.has(row.source_row)).map(row=>row.source_row),
      unmatchedBlocks:source.blocks.filter(block=>block.match_state==='unmatched'&&![...matched.values()].includes(block)).map(block=>[block.sheet_index,block.name_row])};
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [sourcePath,targetPath,...choices]=process.argv.slice(2);
  if (!sourcePath||!targetPath||!process.env.HRKPI_ADMIN_EMAIL) throw new Error('Set HRKPI_ADMIN_EMAIL and provide extract.json and a new hrkpi.sqlite path');
  const source=JSON.parse(readFileSync(sourcePath,'utf8'));
  const matches=choices.map(value=>{
    if (!/^\d+:\d+:\d+$/.test(value)) throw new Error('Use OverviewRow:ZeroBasedSheetIndex:BlockRow for confirmed matches');
    return value.split(':').map(Number);
  });
  mkdirSync(dirname(resolve(targetPath)),{recursive:true});
  closeSync(openSync(targetPath,'wx',0o600));
  const database=new DatabaseSync(targetPath);
  try { console.log(JSON.stringify(importEsteo(database,source,process.env.HRKPI_ADMIN_EMAIL,matches))); }
  finally { database.close(); }
}
