import { quarterMonths } from './public/calendar.js';
import { KPI_SCALE, hundredths, importedTaskResult, percentage, taskContribution, taskPerformance } from './public/task-math.js';

export const QUARTER_GOALS = 'QUARTER_GOALS';
const goalFields = ['title','description','weight_pct','value_target','value_fact','calculation_type','value_unit'];
const allowed = {employee:true};

const goalWeight = rows => rows.reduce((sum,row)=>sum+hundredths(row.weight_pct),0n);

function performance(row) {
  return taskPerformance({...row,calc_mode:'VALUES'});
}

function goalPayload(row, employeeKey) {
  const source=importedTaskResult(row);
  return {
    goal_key:row.id,quarter:row.quarter,employee_key:employeeKey,title:row.title,description:row.description,
    weight_pct:row.weight_pct,value_target:row.value_target,value_fact:row.value_fact,...performance(row),
    calculation_type:row.calculation_type??'RATIO',value_unit:row.value_unit??null,
    row_version:row.version,excel_result:source?.active===true,
    ...(source?.comment?{comment:source.comment}:{}),
    ...(source?.active?{value_target_text:source.value_target_text??null,value_fact_text:source.value_fact_text??null}:{}),
  };
}

export function goalMetrics(rows) {
  const weight=goalWeight(rows);
  const contributions=rows.map(row=>{
    const source=importedTaskResult(row);
    if (source?.active) {
      if (source.fact_missing||row.value_fact==null&&!source.value_fact_text) return null;
      const precise=source.contribution_units;
      if (typeof precise==='string'&&/^\d+$/.test(precise)) return BigInt(precise);
    }
    return taskContribution({...row,calc_mode:'VALUES'});
  });
  const missing=contributions.filter(value=>value===null).length;
  const raw=contributions.reduce((sum,value)=>sum+(value??0n),0n);
  const issues=[];
  if (!rows.length) issues.push('NO_GOALS');
  else {
    if (weight!==10_000n) issues.push('WEIGHT_TOTAL');
    if (missing) issues.push('MISSING_FACT');
  }
  return {
    total_weight_pct:percentage(weight),missing_fact_count:missing,goal_issues:issues,
    readiness:issues.length?'INCOMPLETE':'READY',
    kpi_pct:issues.length?null:percentage(raw,KPI_SCALE/100n),
    goal_raw_units:String(raw),
  };
}

export function quarterGoals(api) {
  const {all,get,run,route,fail,tx,access,domain,periods}=api;
  const groupPath='/quarters/:quarter/employees/:employee_key/goals/';
  const itemPath=groupPath+':goal_key/';

  function requireQuarter(value) {
    if (typeof value!=='string' || !/^(?!0000)\d{4}-Q[1-4]$/.test(value)) {
      fail(400,'INVALID_PERIOD','Укажите квартал в формате ГГГГ-Q1…ГГГГ-Q4.');
    }
    if (!get('SELECT 1 FROM quarters WHERE quarter=?',value)) fail(404,'PERIOD_NOT_FOUND','Квартал не найден.');
  }

  function notFound() {
    fail(404,'NOT_FOUND','Запись не найдена.');
  }

  function invalid(field,message) {
    fail(400,'VALIDATION_ERROR',message,[{field,message}]);
  }

  function checkFields(input,fields) {
    if (!input || typeof input!=='object' || Array.isArray(input)) invalid('body','Ожидается объект JSON.');
    for (const field of Object.keys(input)) {
      if (!fields.includes(field)) invalid(field,'Недопустимое поле.');
    }
  }

  function checkQuery(query,fields) {
    for (const field of Object.keys(query)) {
      if (!['page','page_size','path',...fields].includes(field)) invalid(field,'Недопустимый параметр.');
    }
  }

  function roster(quarter,employeeId=null) {
    const [first,,last]=quarterMonths(quarter);
    const start=first+'-01';
    const end=last.endsWith('-12')?last+'-32':last.slice(0,5)+String(Number(last.slice(5))+1).padStart(2,'0')+'-01';
    const today=api.today();
    return all("SELECT e.id AS employee_id,e.employee_key,e.full_name,e.position,e.archived_at,chosen.category,"
      +" area.*,COALESCE(v.version,1) AS goal_set_version,COALESCE(current.effective_from,overlap.effective_from) AS attribution_date"
      +" FROM employees e"
      +" LEFT JOIN assignments overlap ON overlap.id=(SELECT id FROM assignments WHERE employee_id=e.id AND effective_from<?"
      +" AND (effective_to IS NULL OR effective_to>?) ORDER BY effective_from DESC LIMIT 1)"
      +" LEFT JOIN assignments current ON current.id=(SELECT id FROM assignments WHERE employee_id=e.id AND effective_from<=?"
      +" AND (effective_to IS NULL OR effective_to>?) ORDER BY effective_from DESC LIMIT 1)"
      +" JOIN assignments chosen ON chosen.id=COALESCE(current.id,overlap.id)"
      +" JOIN assignment_organization area ON area.team_id=chosen.team_id"
      +" LEFT JOIN quarter_goal_sets v ON v.quarter=? AND v.employee_id=e.id"
      +" WHERE (overlap.id IS NOT NULL AND e.archived_at IS NULL OR EXISTS"
      +" (SELECT 1 FROM quarter_goals g WHERE g.quarter=? AND g.employee_id=e.id AND g.archived_at IS NULL))"
      +(employeeId?" AND e.id=?":"")+" ORDER BY e.full_name,e.employee_key",end,start,today,today,quarter,quarter,
      ...(employeeId?[employeeId]:[])).map(row=>({...row,org:domain.orgForAssignment(row)}));
  }

  function activeRows(quarter,employeeId=null) {
    return all("SELECT * FROM quarter_goals WHERE quarter=? AND archived_at IS NULL"
      +(employeeId?' AND employee_id=?':'')+" ORDER BY title,id",quarter,...(employeeId?[employeeId]:[]));
  }

  function publishedRows(quarter,employeeId=null) {
    return all("SELECT r.payload FROM quarter_results r JOIN quarter_publications p ON p.id=r.publication_id"
      +" JOIN brands b ON b.id=json_extract(r.payload,'$.org.brand_id')"
      +" JOIN quarters q ON q.quarter=p.quarter"
      +" LEFT JOIN quarter_brand_states s ON s.quarter=q.quarter AND s.brand_id=b.id"
      +" WHERE q.quarter=? AND r.publication_id=CASE WHEN s.brand_id IS NULL THEN q.current_publication_id ELSE s.current_publication_id END"
      +(employeeId?' AND r.employee_id=?':'')+" ORDER BY p.version DESC",quarter,...(employeeId?[employeeId]:[]))
      .map(row=>JSON.parse(row.payload));
  }

  function visible(user,record) {
    return access.isEmployee(user)?access.ownsEmployee(user,record.employee_id):access.canView(user,record.org);
  }

  function editable(user,record) {
    return !record.archived_at&&domain.taskEditability(user,record.org,record.org,record.employee_id);
  }

  function restrictions(user,quarter,record,snapshot=null) {
    const locked=Boolean(snapshot||periods.quarterRelease(quarter,record.org.brand_id));
    const can_edit=!locked&&editable(user,record);
    const can_create=can_edit&&!access.isEmployee(user);
    return {locked,can_edit,can_create};
  }

  function employeeSet(user,quarter,employeeKey,write=false) {
    requireQuarter(quarter);
    const member=get('SELECT id FROM employees WHERE employee_key=?',employeeKey);
    if (access.isEmployee(user)&&!access.ownsEmployee(user,member?.id??null)) notFound();
    const snapshot=member?publishedRows(quarter,member.id)[0]:
      publishedRows(quarter).find(row=>row.employee_key===employeeKey);
    const record=snapshot??(member?roster(quarter,member.id)[0]:null);
    if (!record) notFound();
    const canView=visible(user,record);
    const limits=restrictions(user,quarter,record,snapshot);
    if (write) {
      if (!canView&&!limits.can_edit) notFound();
      if (limits.locked) fail(409,'QUARTER_LOCKED','Квартал закрыт. Изменение квартальных целей недоступно.');
      if (!limits.can_edit) fail(403,'UPLOAD_FORBIDDEN','Изменение квартальных целей этого сотрудника недоступно.');
    } else if (!canView) notFound();
    const rows=snapshot?.goals??(limits.locked?[]:activeRows(quarter,record.employee_id));
    return {record,rows,snapshot,canView,...limits};
  }

  function snapshotMetrics(snapshot) {
    return {
      total_weight_pct:snapshot.total_weight_pct??'0.00',missing_fact_count:snapshot.missing_fact_count??0,
      goal_issues:snapshot.goal_issues??['NO_GOALS'],readiness:snapshot.readiness??'INCOMPLETE',
      kpi_pct:snapshot.calculation_source===QUARTER_GOALS?snapshot.kpi_pct:null,
    };
  }

  function group(quarter,{record,rows,snapshot,locked,can_edit,can_create}) {
    const {employee_key,employee_id,full_name,position,org,category}=record;
    const goals=rows.map(row=>({...((snapshot)?row:goalPayload(row,employee_key)),can_edit,can_remove:can_create}));
    const {goal_raw_units,...metrics}=snapshot?snapshotMetrics(snapshot):goalMetrics(rows);
    return {
      quarter,employee_key,employee_id,full_name,position:position??null,org,category,
      status:locked?'FINAL':'PROVISIONAL',goal_set_version:record.goal_set_version??1,
      can_edit,can_create,goals,count:goals.length,...metrics,
    };
  }

  function calculationRows(quarter) {
    const byEmployee=Map.groupBy(activeRows(quarter),row=>row.employee_id);
    return roster(quarter).map(record=>{
      const rows=byEmployee.get(record.employee_id)??[];
      return {
        quarter,employee_id:record.employee_id,employee_key:record.employee_key,full_name:record.full_name,
        position:record.position,org:record.org,category:record.category,attribution_date:record.attribution_date,
        goal_set_version:record.goal_set_version,goals:rows.map(row=>goalPayload(row,record.employee_key)),...goalMetrics(rows),
      };
    });
  }

  function matchTerm(parts,query) {
    const queryTerm=(query.q??'').trim().toLocaleLowerCase('ru');
    return !queryTerm||parts.join(' ').toLocaleLowerCase('ru').includes(queryTerm);
  }

  function fields(input,previous) {
    checkFields(input,goalFields);
    const values={};
    for (const [key,max] of [['title',200],['description',4000]]) {
      const raw=Object.hasOwn(input,key)?input[key]:previous?.[key]??'';
      if (typeof raw!=='string') invalid(key,'Введите текст.');
      const trimmed=raw.trim();
      if ((key==='title'&&!trimmed)||trimmed.length>max) invalid(key,"Допустимая длина поля: "+(key==='title'?'1–':'0–')+max+' символов.');
      values[key]=trimmed;
    }
    const weight=String(Object.hasOwn(input,'weight_pct')?input.weight_pct:previous?.weight_pct??'').trim().replace(',','.');
    if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(weight)||hundredths(weight)<=0n||hundredths(weight)>10_000n) {
      invalid('weight_pct','Вес цели должен быть больше 0% и не выше 100%.');
    }
    values.weight_pct=percentage(hundredths(weight));
    Object.assign(values,domain.taskMeasurements(input,previous));
    const imported=previous&&importedTaskResult(previous);
    const changed=values.calculation_type!==(previous?.calculation_type??'RATIO')||
      ['weight_pct','value_target','value_fact'].some(key=>values[key]!==(previous?.[key]??null));
    values.source_result=imported?.active&&changed?JSON.stringify({...imported,active:false}):previous?.source_result??null;
    return values;
  }

  function checkTotal(rows,previous) {
    const total=goalWeight(rows);
    if (total>10_000n&&total>goalWeight(previous)) fail(409,'WEIGHT_TOTAL_EXCEEDED','Сумма весов квартальных целей превышает 100%.');
    return percentage(total);
  }

  function bump(quarter,employeeId) {
    run("INSERT INTO quarter_goal_sets(quarter,employee_id,version) VALUES(?,?,2)"
      +" ON CONFLICT(quarter,employee_id) DO UPDATE SET version=version+1",quarter,employeeId);
    return get('SELECT version FROM quarter_goal_sets WHERE quarter=? AND employee_id=?',quarter,employeeId).version;
  }

  function store(ctx,set,values,previous=null) {
    const {record,can_edit,can_create}=set;
    const key=previous?.id??api.id();
    const stamp=api.now();
    const data=goalFields.map(field=>values[field]);
    if (previous) {
      run("UPDATE quarter_goals SET title=?,description=?,weight_pct=?,value_target=?,value_fact=?,calculation_type=?,value_unit=?,source_result=?,"
        +" updated_by=?,updated_at=?,version=version+1 WHERE id=?",...data,values.source_result,ctx.user.id,stamp,key);
    } else {
      run("INSERT INTO quarter_goals(id,quarter,employee_id,title,description,weight_pct,value_target,value_fact,calculation_type,value_unit,source_result,"
        +" created_by,updated_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",key,ctx.params.quarter,record.employee_id,
        ...data,values.source_result,ctx.user.id,ctx.user.id,stamp,stamp);
    }
    const after=goalPayload(get('SELECT * FROM quarter_goals WHERE id=?',key),record.employee_key);
    ctx.audit(previous?'QUARTER_GOAL_UPDATED':'QUARTER_GOAL_CREATED','quarter_goal',key,
      {...(previous?{before:goalPayload(previous,record.employee_key)}:{}),after},null,[record.org.brand_id]);
    return {...after,can_edit,can_remove:can_create};
  }

  function findItem(set,key) {
    const row=set.rows.find(row=>(set.snapshot?row.goal_key:row.id)===key);
    if (!row) notFound();
    return row;
  }

  function archivedRecovery(user,event) {
    const row=get('SELECT * FROM quarter_goals WHERE id=?',event.object_id);
    const before=event.delta.before;
    if (!row?.archived_at||row.archived_at!==event.delta.archived_at||row.id!==before?.goal_key||
      row.quarter!==before.quarter||row.version!==before.row_version+1) {
      fail(409,'AUDIT_RESTORE_CONFLICT','Запись изменилась после события или уже восстановлена.');
    }
    const set=employeeSet(user,row.quarter,before.employee_key,true);
    if (!set.can_create||set.record.employee_id!==row.employee_id) fail(409,'AUDIT_RESTORE_CONFLICT','Цель нельзя восстановить для этого сотрудника.');
    checkTotal([...set.rows,row],set.rows);
    return {brandIds:[set.record.org.brand_id],restore(actor) {
      run('UPDATE quarter_goals SET archived_at=NULL,version=version+1,updated_at=?,updated_by=? WHERE id=?',api.now(),actor.id,row.id);
      bump(row.quarter,row.employee_id);
      return goalPayload(get('SELECT * FROM quarter_goals WHERE id=?',row.id),before.employee_key);
    }};
  }

  function ownPeriods(user,query) {
    checkQuery(query,['year','status','ordering']);
    if (query.year&&!/^(?!0000)\d{4}$/.test(query.year)) invalid('year','Укажите год в формате ГГГГ.');
    if (query.status&&!['PROVISIONAL','FINAL'].includes(query.status)) invalid('status','Неизвестное состояние периода.');
    if (query.ordering&&!['quarter','-quarter'].includes(query.ordering)) invalid('ordering','Недопустимая сортировка.');
    const rows=all("SELECT DISTINCT quarter FROM quarter_goals WHERE employee_id=? AND archived_at IS NULL ORDER BY quarter "+
      (query.ordering==='quarter'?'ASC':'DESC'),user.employee_id).flatMap(({quarter})=>{
      const snapshot=publishedRows(quarter,user.employee_id)[0];
      if (snapshot&&!snapshot.goals?.length) return [];
      const status=snapshot?'FINAL':'PROVISIONAL';
      if ((query.year&&!quarter.startsWith(query.year+'-'))||(query.status&&query.status!==status)) return [];
      return [{quarter,status,months:quarterMonths(quarter),publication_version:snapshot?.publication_version??null}];
    });
    return api.page(rows,query);
  }

  function visibleGoalEntries(user,quarter) {
    const own=access.isEmployee(user)?user.employee_id:null;
    const snapshots=publishedRows(quarter,own);
    const locked=new Set(snapshots.map(row=>row.employee_id));
    const activeByEmployee=Map.groupBy(activeRows(quarter,own),row=>row.employee_id);
    const entries=snapshots.filter(record=>record.goals?.length&&visible(user,record))
      .map(snapshot=>({record:snapshot,rows:snapshot.goals,snapshot,...restrictions(user,quarter,snapshot,snapshot)}));
    for (const record of roster(quarter,own)) {
      const rows=activeByEmployee.get(record.employee_id);
      if (!rows||locked.has(record.employee_id)||!visible(user,record)) continue;
      const limits=restrictions(user,quarter,record);
      if (!limits.locked) entries.push({record,rows,...limits});
    }
    return entries;
  }

  function visibleGoalEmployeeIds(user,quarter) {
    return new Set(visibleGoalEntries(user,quarter).map(({record})=>record.employee_id));
  }

  route('GET','/quarter-goals/',({user,query})=>{
    checkQuery(query,['quarter','q','brand_id','department_id','team_id','category']);
    const {quarter}=query;
    requireQuarter(quarter);
    const entries=visibleGoalEntries(user,quarter);
    const filters=['brand_id','department_id','team_id'];
    const rows=entries.filter(({record,rows})=>filters.every(field=>!query[field]||record.org[field]===query[field]) &&
      (!query.category||record.category===query.category)&&matchTerm(
        [record.employee_key,record.full_name,record.position,...rows.map(row=>row.title)],query))
      .sort((a,b)=>a.record.full_name.localeCompare(b.record.full_name,'ru')||a.record.employee_key.localeCompare(b.record.employee_key));
    return api.page(rows.map(entry=>group(quarter,entry)),query);
  },allowed);

  route('GET','/quarters/:quarter/goal-targets/',({user,params,query})=>{
    const {quarter}=params;
    checkQuery(query,['q']);
    requireQuarter(quarter);
    if (!access.hasUpload(user)) fail(403,'UPLOAD_FORBIDDEN','Создание квартальных целей недоступно.');
    const locked=new Set(publishedRows(quarter).map(row=>row.employee_id));
    const activeByEmployee=Map.groupBy(activeRows(quarter),row=>row.employee_id);
    const rows=roster(quarter).flatMap(record=>{
      if (locked.has(record.employee_id)||!restrictions(user,quarter,record).can_create) return [];
      const {employee_key,full_name,position,org,goal_set_version}=record;
      const show=visible(user,record);
      if (!matchTerm([employee_key,show?full_name:null,show?position:null],query)) return [];
      return [{employee_key,full_name:show?full_name:null,position:show?position:null,org:show?org:null,
        is_self:record.employee_id===user.employee_id,can_create:true,goal_set_version,
        total_weight_pct:show?percentage(goalWeight(activeByEmployee.get(record.employee_id)??[])):null}];
    });
    return api.page(rows,query);
  });

  route('GET',groupPath,ctx=>{
    const {quarter,employee_key}=ctx.params;
    const result=group(quarter,employeeSet(ctx.user,quarter,employee_key));
    return ctx.reply(result,200,{ETag:api.etag(result.goal_set_version)});
  },allowed);

  route('POST',groupPath,ctx=>tx(()=>{
    const {quarter,employee_key}=ctx.params;
    const set=employeeSet(ctx.user,quarter,employee_key,true);
    api.requireMatch(set.record.goal_set_version,ctx.match);
    const values=fields(ctx.body);
    const total_weight_pct=checkTotal([...set.rows,values],set.rows);
    const goal=store(ctx,set,values);
    const goal_set_version=bump(quarter,set.record.employee_id);
    return ctx.reply({...goal,goal_set_version,total_weight_pct:set.canView?total_weight_pct:null},201,{ETag:api.etag(goal.row_version)});
  }));

  route('PATCH',groupPath,ctx=>tx(()=>{
    const {quarter,employee_key}=ctx.params;
    const set=employeeSet(ctx.user,quarter,employee_key,true);
    api.requireMatch(set.record.goal_set_version,ctx.match);
    checkFields(ctx.body,['weights']);
    const {weights}=ctx.body;
    if (!Array.isArray(weights)||!weights.length) invalid('weights','Укажите список весов.');
    const changes=new Map();
    for (const input of weights) {
      checkFields(input,['goal_key','weight_pct']);
      if (!Object.hasOwn(input,'weight_pct')||changes.has(input.goal_key)) invalid('weights','Укажите один вес для каждой цели.');
      const row=findItem(set,input.goal_key);
      changes.set(row.id,fields({weight_pct:input.weight_pct},row));
    }
    checkTotal(set.rows.map(row=>changes.get(row.id)??row),set.rows);
    for (const row of set.rows.filter(item=>changes.has(item.id))) store(ctx,set,changes.get(row.id),row);
    const goal_set_version=bump(quarter,set.record.employee_id);
    const result=set.canView?group(quarter,employeeSet(ctx.user,quarter,employee_key,true)):{goal_set_version};
    return ctx.reply(result,200,{ETag:api.etag(result.goal_set_version)});
  }));

  route('GET',itemPath,ctx=>{
    const {quarter,employee_key,goal_key}=ctx.params;
    const set=employeeSet(ctx.user,quarter,employee_key);
    const row=findItem(set,goal_key);
    const goal=set.snapshot?row:goalPayload(row,employee_key);
    return ctx.reply({...goal,full_name:set.record.full_name,can_edit:set.can_edit,can_remove:set.can_create},200,{ETag:api.etag(goal.row_version)});
  },allowed);

  route('PATCH',itemPath,ctx=>tx(()=>{
    const {quarter,employee_key,goal_key}=ctx.params;
    const set=employeeSet(ctx.user,quarter,employee_key,true);
    const row=findItem(set,goal_key);
    api.requireMatch(row.version,ctx.match);
    const values=fields(ctx.body,row);
    const total_weight_pct=checkTotal(set.rows.map(item=>item.id===row.id?values:item),set.rows);
    const goal=store(ctx,set,values,row);
    const goal_set_version=bump(quarter,set.record.employee_id);
    return ctx.reply({...goal,goal_set_version,total_weight_pct:set.canView?total_weight_pct:null},200,{ETag:api.etag(goal.row_version)});
  }),allowed);

  route('DELETE',itemPath,ctx=>tx(()=>{
    const {quarter,employee_key,goal_key}=ctx.params;
    const set=employeeSet(ctx.user,quarter,employee_key,true);
    const row=findItem(set,goal_key);
    api.requireMatch(row.version,ctx.match);
    const stamp=api.now();
    run('UPDATE quarter_goals SET archived_at=?,updated_at=?,updated_by=?,version=version+1 WHERE id=?',stamp,stamp,ctx.user.id,row.id);
    bump(quarter,set.record.employee_id);
    ctx.audit('QUARTER_GOAL_ARCHIVED','quarter_goal',row.id,{before:goalPayload(row,employee_key),archived_at:stamp},null,[set.record.org.brand_id]);
    return ctx.reply(null,204);
  }));

  api.quarterGoals={archivedRecovery,calculationRows,ownPeriods,roster,visibleGoalEmployeeIds};
}
