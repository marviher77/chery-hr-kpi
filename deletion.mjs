const scopeFields = ['brand_ids','view_scopes','upload_scopes'];
const unitKinds = new Set(['teams','departments','brands']);

function json(value, fallback) {
  if (value == null) return fallback;
  try { return JSON.parse(value) ?? fallback; }
  catch { return fallback; }
}

function list(value) {
  const decoded=json(value,[]);
  return Array.isArray(decoded)?decoded:[];
}

const marks = values => values.map(()=>'?').join(',');

export function deletions(api) {
  const {route,all,get,run,tx,fail,today,etag,hash,requireMatch}=api;
  const path='/deletions/:kind/:id/';

  function orgBranch(kind, target) {
    const departments=kind==='brands' ? all('SELECT * FROM departments WHERE brand_id=? ORDER BY id',target.id) : kind==='departments'?[target]:[];
    const departmentIds=departments.map(row=>row.id);
    const teams=kind==='teams'?[target]:departmentIds.length
      ? all(`SELECT * FROM teams WHERE department_id IN (${marks(departmentIds)}) ORDER BY id`,...departmentIds)
      : [];
    const teamIds=teams.map(row=>row.id);
    const org=api.access.unitOrg(kind,target.id);
    return {departments,departmentIds,teams,teamIds,org,brandId:kind==='brands'?target.id:null};
  }

  function obsoleteScopes(branch) {
    const {departmentIds,teamIds,brandId}=branch;
    const removed=scope=>scope && (brandId&&scope.brand_id===brandId || departmentIds.includes(scope.department_id) || teamIds.includes(scope.team_id));
    const accounts=all(`SELECT id,version,department_id,team_id,brand_ids,view_scopes,upload_scopes FROM users
      WHERE department_id IS NOT NULL OR team_id IS NOT NULL OR brand_ids<>'[]' OR view_scopes IS NOT NULL OR upload_scopes IS NOT NULL ORDER BY id`);
    return accounts.flatMap(account=>{
      const department_id=departmentIds.includes(account.department_id)?null:account.department_id;
      const team_id=teamIds.includes(account.team_id)?null:account.team_id;
      const lostPrimary=department_id!==account.department_id || team_id!==account.team_id;
      const next={department_id,team_id};
      for (const field of scopeFields) {
        const prior=list(account[field]);
        const retained=prior.filter(value=>field==='brand_ids'?!brandId||value!==brandId:!removed(value));
        next[field]=retained.length!==prior.length || lostPrimary && field!=='brand_ids' && account[field]===null
          ? JSON.stringify(retained):account[field];
      }
      return Object.keys(next).some(field=>next[field]!==account[field])?[{account,next}]:[];
    });
  }

  function workbookDependencies({employeeKey,brandIds=[],revokedUsers=[],branch}) {
    const hasBrand=brandIds.length>0;
    const matchesOrg=fields=>branch && fields.brand_code===branch.org.brand_code &&
      (!branch.org.department_code||fields.department_code===branch.org.department_code) &&
      (!branch.org.team_code||fields.team_code===branch.org.team_code);
    return all(`SELECT id,owner_id,kind,version,options,plan FROM workbook_jobs
      WHERE plan IS NOT NULL OR file IS NOT NULL ORDER BY id`).flatMap(job=>{
      const options=json(job.options,{}), filters=options.filters??{};
      const revokeAll=revokedUsers.includes(job.owner_id);
      if (!revokeAll && employeeKey && job.kind.endsWith('_EXPORT') && filters.employee_key && filters.employee_key!==employeeKey) return [];
      const importRows=json(job.plan,{})?.rows;
      const matchesPlan=Array.isArray(importRows)&&importRows.some(({fields={}})=>
        employeeKey&&fields.employee_key===employeeKey || matchesOrg(fields));
      const relevant=revokeAll || matchesPlan ||
        Boolean(employeeKey&&filters.employee_key===employeeKey) ||
        Boolean(branch&&(branch.departmentIds.includes(filters.department_id)||branch.teamIds.includes(filters.team_id))) ||
        [options.brand_id,filters.brand_id,...(Array.isArray(options.brand_ids)?options.brand_ids:[])].some(id=>brandIds.includes(id)) ||
        Boolean(hasBrand&&job.kind.endsWith('_EXPORT')&&!Array.isArray(options.brand_ids)&&!options.brand_id&&!filters.brand_id);
      return relevant?[{id:job.id,version:job.version}]:[];
    });
  }

  function employeePlan(key) {
    const target=get('SELECT * FROM employees WHERE employee_key=?',key);
    if (!target) notFound();
    const tasks=all('SELECT id,month,version,archived_at FROM tasks WHERE employee_id=? ORDER BY id',target.id);
    const goals=all('SELECT id,quarter,version,archived_at FROM quarter_goals WHERE employee_id=? ORDER BY id',target.id);
    const goalSets=all('SELECT quarter,version FROM quarter_goal_sets WHERE employee_id=? ORDER BY quarter',target.id);
    const assignments=all('SELECT id,team_id,version,effective_to FROM assignments WHERE employee_id=? ORDER BY id',target.id);
    const periodRows=all('SELECT month,version FROM period_employees WHERE employee_id=? ORDER BY month',target.id);
    const coefficients=all('SELECT quarter,version FROM quarter_coefficients WHERE employee_id=? ORDER BY quarter',target.id);
    const baselines=all('SELECT period,payload FROM excel_kpi_baselines WHERE employee_id=? ORDER BY period',target.id);
    const monthSnapshots=all(`SELECT r.publication_id,p.brand_id,json_extract(r.payload,'$.org.brand_id') AS snapshot_brand_id
      FROM month_results r JOIN month_publications p ON p.id=r.publication_id WHERE r.employee_id=? ORDER BY r.publication_id`,target.id);
    const quarterSnapshots=all(`SELECT r.publication_id,p.brand_id,json_extract(r.payload,'$.org.brand_id') AS snapshot_brand_id
      FROM quarter_results r JOIN quarter_publications p ON p.id=r.publication_id WHERE r.employee_id=? ORDER BY r.publication_id`,target.id);
    const brandIds=[...new Set([target.directory_brand_id,...all(`SELECT DISTINCT o.brand_id FROM assignments a
      JOIN assignment_organization o ON o.team_id=a.team_id WHERE a.employee_id=? ORDER BY o.brand_id`,target.id).map(row=>row.brand_id),
      ...[...monthSnapshots,...quarterSnapshots].flatMap(row=>[row.brand_id,row.snapshot_brand_id])].filter(Boolean))];
    const account=get('SELECT id,version,role,is_active,deleted_at FROM users WHERE employee_id=?',target.id);
    const accountId=account?.id??null;
    const lastAdmin=account?.role==='ADMIN'&&account.is_active&&!account.deleted_at &&
      !get("SELECT id FROM users WHERE id<>? AND role='ADMIN' AND is_active=1 AND deleted_at IS NULL LIMIT 1",account.id);
    const workbookJobs=workbookDependencies({employeeKey:key,brandIds,revokedUsers:accountId?[accountId]:[]});
    const active=assignments.filter(row=>row.effective_to===null||row.effective_to>today()).length;
    const months=new Map();
    for (const {month} of tasks) months.set(month,(months.get(month)??0)+1);
    const tasks_by_month=[...months].sort(([a],[b])=>a.localeCompare(b)).map(([month,count])=>({month,count}));
    const counts={tasks:tasks.length,quarter_goals:goals.length,assignments:assignments.length,active_assignments:active,historical_assignments:assignments.length-active,
      employees:1,teams:0,departments:0,accounts:accountId?1:0,access_grants:0,published_results:monthSnapshots.length+quarterSnapshots.length,
      workbook_jobs:workbookJobs.length,period_rows:periodRows.length,coefficients:coefficients.length,baselines:baselines.length,open_work:0};
    return {target,brandIds,workbookJobs,counts,account,affected_employees:[],tasks_by_month,
      blocker:lastAdmin?'Сотрудник связан с последней действующей учётной записью администратора. Сначала настройте другой доступ администратора.':null,
      fingerprint:[target,tasks,goals,goalSets,assignments,periodRows,coefficients,baselines,monthSnapshots,quarterSnapshots,brandIds,account,lastAdmin,workbookJobs]};
  }

  function brandOpenWork(brandId) {
    if (!brandId) return [];
    const months=all(`SELECT DISTINCT p.month AS period,e.id,e.employee_key,e.full_name FROM (
        SELECT month,employee_id FROM tasks WHERE archived_at IS NULL
        UNION SELECT period,employee_id FROM excel_kpi_baselines WHERE period GLOB '????-[01][0-9]'
      ) p JOIN employees e ON e.id=p.employee_id JOIN months m ON m.month=p.month
      LEFT JOIN month_brand_states s ON s.month=m.month AND s.brand_id=?
      JOIN assignments a ON a.id=(SELECT t.id FROM assignments t WHERE t.employee_id=e.id
        AND t.effective_from < CASE WHEN p.month='9999-12' THEN '9999-12-32' ELSE date(p.month||'-01','+1 month') END
        AND (t.effective_to IS NULL OR t.effective_to > p.month||'-01') ORDER BY t.effective_from DESC LIMIT 1)
      JOIN assignment_organization o ON o.team_id=a.team_id
      WHERE o.brand_id=? AND COALESCE(s.status,m.status)='OPEN' ORDER BY p.month,e.id`,brandId,brandId);
    const quarters=all(`WITH work(quarter,employee_id) AS (
        SELECT quarter,employee_id FROM quarter_coefficients
        UNION SELECT period,employee_id FROM excel_kpi_baselines WHERE period GLOB '????-Q[1-4]'
      ), periods AS (SELECT *,substr(quarter,1,4)||printf('-%02d-01',(CAST(substr(quarter,7,1) AS INTEGER)-1)*3+1) AS start FROM work)
      SELECT DISTINCT p.quarter AS period,e.id,e.employee_key,e.full_name FROM periods p
      JOIN employees e ON e.id=p.employee_id JOIN quarters q ON q.quarter=p.quarter
      LEFT JOIN quarter_brand_states s ON s.quarter=q.quarter AND s.brand_id=?
      JOIN assignments a ON a.id=(SELECT t.id FROM assignments t WHERE t.employee_id=e.id
        AND t.effective_from < CASE WHEN p.quarter='9999-Q4' THEN '9999-12-32' ELSE date(p.start,'+3 month') END
        AND (t.effective_to IS NULL OR t.effective_to > p.start) ORDER BY t.effective_from DESC LIMIT 1)
      JOIN assignment_organization o ON o.team_id=a.team_id
      WHERE o.brand_id=? AND CASE WHEN s.brand_id IS NULL THEN q.current_publication_id ELSE s.current_publication_id END IS NULL
      ORDER BY p.quarter,e.id`,brandId,brandId);
    const byQuarter=Map.groupBy(all('SELECT DISTINCT quarter,employee_id FROM quarter_goals WHERE archived_at IS NULL ORDER BY quarter'),row=>row.quarter);
    const goals=[...byQuarter].flatMap(([period,entries])=>{
      if (api.periods.quarterRelease(period,brandId)) return [];
      const employees=new Set(entries.map(row=>row.employee_id));
      return api.quarterGoals.roster(period)
        .filter(row=>row.org.brand_id===brandId&&employees.has(row.employee_id))
        .map(row=>({period,id:row.employee_id,employee_key:row.employee_key,full_name:row.full_name}));
    });
    const openWork=new Map([...months,...quarters,...goals].map(row=>[`${row.period}:${row.id}`,row]));
    return [...openWork.values()];
  }

  function unitPublications(kind,id) {
    const field={teams:'team_id',departments:'department_id',brands:'brand_id'}[kind];
    const direct=`$.${field}`, nested=`$.org.${field}`;
    function rows(period) {
      const assignedBrand=kind==='brands'?' OR p.brand_id=?':'';
      const nestedMonths=period==='quarter'?` OR EXISTS (SELECT 1 FROM json_each(r.payload,'$.months') m
        WHERE json_extract(m.value,?)=? OR json_extract(m.value,?)=?)`:'';
      return all(`SELECT r.publication_id,r.employee_id FROM ${period}_results r JOIN ${period}_publications p ON p.id=r.publication_id
        WHERE json_extract(r.payload,?)=? OR json_extract(r.payload,?)=?${assignedBrand}${nestedMonths} ORDER BY r.publication_id,r.employee_id`,
        direct,id,nested,id,...(kind==='brands'?[id]:[]),...(period==='quarter'?[direct,id,nested,id]:[]));
    }
    return [...rows('month'),...rows('quarter')];
  }

  function unitPlan(kind, id) {
    const target=get(`SELECT * FROM ${kind} WHERE id=?`,id);
    if (!target) notFound();
    const branch=orgBranch(kind,target);
    const {brandId,org,teamIds}=branch;
    const assignments=teamIds.length?all(`SELECT a.id,a.version,a.effective_to,e.id AS employee_id,e.employee_key,e.full_name FROM assignments a
      JOIN employees e ON e.id=a.employee_id WHERE a.team_id IN (${marks(teamIds)}) ORDER BY a.id`,...teamIds):[];
    const active=assignments.filter(row=>row.effective_to===null || row.effective_to>today());
    const directoryRows=brandId?all(`SELECT e.id,e.version,e.employee_key,e.full_name,
      NOT EXISTS (SELECT 1 FROM assignments a WHERE a.employee_id=e.id) AS unassigned
      FROM employees e WHERE e.directory_brand_id=? ORDER BY e.id`,brandId):[];
    const unassigned=directoryRows.filter(row=>row.unassigned);
    const openWork=brandOpenWork(brandId);
    const affected=new Map([...active,...unassigned,...openWork].map(row=>[row.employee_id??row.id,{employee_key:row.employee_key,full_name:row.full_name}]));
    const monthStates=brandId?all('SELECT * FROM month_brand_states WHERE brand_id=? ORDER BY month',brandId):[];
    const quarterStates=brandId?all('SELECT * FROM quarter_brand_states WHERE brand_id=? ORDER BY quarter',brandId):[];
    const publications=unitPublications(kind,id);
    const scopedAccounts=obsoleteScopes(branch);
    const brandIds=[org.brand_id];
    const workbookJobs=workbookDependencies({brandIds,branch,revokedUsers:scopedAccounts.map(({account})=>account.id)});
    const counts={tasks:0,assignments:assignments.length,active_assignments:active.length,historical_assignments:assignments.length-active.length,
      employees:affected.size,teams:branch.teams.length,departments:branch.departments.length,accounts:0,access_grants:scopedAccounts.length,
      published_results:publications.length,workbook_jobs:workbookJobs.length,period_rows:monthStates.length+quarterStates.length,coefficients:0,baselines:0,open_work:openWork.length};
    const blocker=active.length || unassigned.length ? 'В подразделении есть сотрудники с действующими или будущими назначениями либо карточки без другого подразделения. Переведите сотрудников или удалите их карточки отдельно.' :
      openWork.length?'За брендом числятся задачи или данные KPI в открытых периодах. Сначала опубликуйте результаты или удалите соответствующие данные.':null;
    return {target,branch,brandIds,workbookJobs,scopedAccounts,directoryRows,counts,blocker,affected_employees:[...affected.values()].slice(0,20),
      fingerprint:[target,branch.teams,branch.departments,org,assignments,directoryRows,openWork,monthStates,quarterStates,publications,scopedAccounts,workbookJobs]};
  }

  function notFound() {
    fail(404,'NOT_FOUND','Запись не найдена.');
  }

  function preview(kind,id) {
    const employee=kind==='employees';
    if (!employee && !unitKinds.has(kind) || !id || id.length>80) notFound();
    const plan=employee?employeePlan(id):unitPlan(kind,id);
    const revision=etag(hash(JSON.stringify([kind,id,today(),plan.fingerprint])));
    const result={kind,id,name:employee?plan.target.full_name:plan.target.name,code:employee?plan.target.employee_key:plan.target.code,
      can_delete:!plan.blocker,blocker:plan.blocker,counts:plan.counts,affected_employees:plan.affected_employees,tasks_by_month:plan.tasks_by_month??[]};
    return {plan,revision,result};
  }

  function clearWorkbooks(jobs) {
    for (const {id} of jobs) run("UPDATE workbook_jobs SET file=NULL,plan=NULL,status='STALE',error_code='PREVIEW_STALE',version=version+1 WHERE id=?",id);
  }

  function deleteEmployee(ctx, plan) {
    if (plan.account && !plan.account.deleted_at) api.invoke(ctx,'DELETE',`/users/${encodeURIComponent(plan.account.id)}/`,{match:etag(plan.account.version)});
    else if (plan.account) run('UPDATE users SET employee_id=NULL,version=version+1,epoch=epoch+1 WHERE id=?',plan.account.id);
    const employeeId=plan.target.id;
    api.domain.reserveEmployeeNumber(plan.target.employee_key);
    for (const table of ['tasks','quarter_goals','quarter_goal_sets','quarter_coefficients','excel_kpi_baselines','period_employees','assignments']) {
      run(`DELETE FROM ${table} WHERE employee_id=?`,employeeId);
    }
    run('DELETE FROM employees WHERE id=?',employeeId);
  }

  function deleteBranch(plan) {
    const {teamIds,departmentIds,brandId}=plan.branch;
    api.periods.archiveDeletedOrg({teamIds,brandId});
    for (const {account,next} of plan.scopedAccounts) {
      run(`UPDATE users SET department_id=?,team_id=?,brand_ids=?,view_scopes=?,upload_scopes=?,version=version+1,epoch=epoch+1 WHERE id=?`,
        next.department_id,next.team_id,next.brand_ids,next.view_scopes,next.upload_scopes,account.id);
      run('DELETE FROM sessions WHERE user_id=?',account.id);
      run('UPDATE password_tokens SET revoked_at=? WHERE user_id=? AND used_at IS NULL AND revoked_at IS NULL',api.now(),account.id);
    }
    for (const id of teamIds) run('DELETE FROM teams WHERE id=?',id);
    for (const id of departmentIds) run('DELETE FROM departments WHERE id=?',id);
    if (brandId) {
      run('UPDATE employees SET directory_brand_id=NULL,version=version+1 WHERE directory_brand_id=?',brandId);
      run('DELETE FROM month_brand_states WHERE brand_id=?',brandId);
      run('DELETE FROM quarter_brand_states WHERE brand_id=?',brandId);
      run('DELETE FROM brands WHERE id=?',brandId);
    }
  }

  route('GET',path,ctx=>{
    const {result,revision}=preview(ctx.params.kind,ctx.params.id);
    return ctx.reply(result,200,{ETag:revision});
  },{admin:true});
  route('DELETE',path,async ctx=>{
    const {reason}=ctx.body;
    const message='Укажите причину удаления длиной от 1 до 500 символов.';
    if (Object.keys(ctx.body).some(key=>key!=='reason') || typeof reason!=='string' || !reason.trim() || reason.trim().length>500) {
      fail(400,'VALIDATION_ERROR',message,[{field:'reason',message}]);
    }
    const {kind,id}=ctx.params;
    function verifyDeletion() {
      const state=preview(kind,id);
      requireMatch(state.revision,ctx.match);
      if(state.plan.blocker)fail(409,'DELETION_BLOCKED',state.plan.blocker);
      return state;
    }
    verifyDeletion();
    const snapshot=await api.backups.create(ctx,{kind:'before_deletion'});
    return tx(()=>{
      api.backups.requireAdmin(ctx);
      const {plan,result}=verifyDeletion();
      const employee=kind==='employees';
      if(employee)deleteEmployee(ctx,plan);
      else deleteBranch(plan);
      clearWorkbooks(plan.workbookJobs);
      api.bumpScope(plan.brandIds);
      ctx.audit(employee?'EMPLOYEE_PURGED':'ORG_BRANCH_PURGED',employee?'employee':kind,plan.target.id,
        {code:result.code,counts:plan.counts,backup_id:snapshot.id},reason.trim(),plan.brandIds);
      return ctx.reply(null,204);
    });
  },{admin:true});
}
