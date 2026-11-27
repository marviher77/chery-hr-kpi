import { ORG_TYPES } from './domain.mjs';

const decode = row => ({...row,brand_ids:JSON.parse(row.brand_ids),delta:JSON.parse(row.delta)});

export function auditEvents(api) {
  const {route,get,all,run,fail,tx,access}=api;
  const options={audit:true};

  function visible(row,allowed) {
    return allowed===null || row.brand_ids.length>0 && row.brand_ids.every(brand=>allowed.includes(brand));
  }

  function lookup(user,id) {
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) notFound();
    const stored=get('SELECT * FROM audit_events WHERE id=?', Number(id));
    if (!stored) notFound();
    const row=decode(stored);
    if (!visible(row,access.assignedBrands(user))) notFound();
    return row;
  }

  function notFound() {
    fail(404,'NOT_FOUND','Запись не найдена.');
  }

  function unavailable() {
    fail(409,'AUDIT_RESTORE_UNAVAILABLE','По этому событию восстановление недоступно.');
  }

  function conflict() {
    fail(409,'AUDIT_RESTORE_CONFLICT','Запись изменилась после события или уже восстановлена.');
  }

  function requirePermission(allowed) {
    if (!allowed) fail(403,'AUDIT_RESTORE_FORBIDDEN','Недостаточно прав для восстановления записи.');
  }

  function requireParent(org) {
    if (!org || org.archived_at) fail(409,'PARENT_ARCHIVED','Сначала восстановите родительское подразделение.');
  }

  function archivedEmployee(user,event) {
    const row=get('SELECT * FROM employees WHERE id=?',event.object_id);
    const after=event.delta.after;
    if (!row?.archived_at || row.archived_at!==after?.archived_at || row.full_name!==after.full_name || row.position!==(after.position??null)) conflict();
    const org=api.domain.employeePayload(row).org;
    requirePermission(access.canManageOrg(user,org));
    return {brandIds:[org?.brand_id],restore() {
      run('UPDATE employees SET archived_at=NULL,version=version+1 WHERE id=?',row.id);
      api.domain.employeeScopeChanged(row.id,org?.brand_id);
      return get('SELECT * FROM employees WHERE id=?',row.id);
    }};
  }

  function deletedEmployee(user,event) {
    const row=event.delta.before;
    if (row?.id!==event.object_id || !row.employee_key || !row.full_name || !Number.isSafeInteger(row.version) ||
      !Object.hasOwn(row,'archived_at') || !Object.hasOwn(row,'directory_brand_id')) unavailable();
    const org=access.scopeOrg({brand_id:row.directory_brand_id});
    requirePermission(access.canDeleteRecords(user,org));
    if (row.directory_brand_id) requireParent(org);
    if (get('SELECT 1 FROM employees WHERE id=? OR employee_key=?',row.id,row.employee_key)) conflict();
    return {brandIds:[org?.brand_id],restore() {
      run(`INSERT INTO employees(id,employee_key,full_name,position,version,archived_at,directory_brand_id) VALUES(?,?,?,?,?,?,?)`,
        row.id,row.employee_key,row.full_name,row.position??null,row.version+1,row.archived_at,row.directory_brand_id);
      api.domain.employeeScopeChanged(row.id,org?.brand_id);
      return get('SELECT * FROM employees WHERE id=?',row.id);
    }};
  }

  function archivedUnit(user,event,type) {
    if (event.delta.before?.archived_at || !event.delta.after?.archived_at) unavailable();
    const row=get(`SELECT * FROM ${type} WHERE id=?`,event.object_id);
    if (!row?.archived_at || row.archived_at!==event.delta.after.archived_at || row.version!==event.delta.after.version) conflict();
    const org=access.unitOrg(type,row.id);
    requirePermission(access.canManageOrg(user,org));
    const {parent,parentTable}=ORG_TYPES[type];
    if (parent) requireParent(access.unitOrg(parentTable,row[parent]));
    return {brandIds:[org.brand_id],restore() {
      run(`UPDATE ${type} SET archived_at=NULL,version=version+1 WHERE id=?`,row.id);
      api.bumpScope([org.brand_id]);
      return get(`SELECT * FROM ${type} WHERE id=?`,row.id);
    }};
  }

  function deletedUnit(user,event,type) {
    const {parent,parentTable}=ORG_TYPES[type];
    if (!parent) unavailable();
    const row=event.delta.before;
    if (row?.id!==event.object_id || !row[parent] || !row.code || !row.name || !Number.isSafeInteger(row.version) || !Object.hasOwn(row,'archived_at')) unavailable();
    const org=access.unitOrg(parentTable,row[parent]);
    requirePermission(access.canDeleteRecords(user,org));
    requireParent(org);
    if (get(`SELECT 1 FROM ${type} WHERE id=? OR (${parent}=? AND code=?)`,row.id,row[parent],row.code)) conflict();
    return {brandIds:[org.brand_id],restore() {
      run(`INSERT INTO ${type}(id,${parent},code,name,version,archived_at) VALUES(?,?,?,?,?,?)`,
        row.id,row[parent],row.code,row.name,row.version+1,row.archived_at);
      api.bumpScope([org.brand_id]);
      return get(`SELECT * FROM ${type} WHERE id=?`,row.id);
    }};
  }

  function planRecovery(user,event) {
    const {event_code,object_type,object_id,outcome,id}=event;
    if (!object_id || outcome!=='SUCCESS') unavailable();
    if (get(`SELECT 1 FROM audit_events WHERE event_code='AUDIT_RESTORED' AND object_type=? AND object_id=?
      AND json_extract(delta,'$.original_event_id')=? LIMIT 1`,object_type,object_id,id)) conflict();
    if (object_type==='task' && event_code==='TASK_ARCHIVED') return api.domain.archivedTaskRecovery(user,event);
    if (object_type==='quarter_goal' && event_code==='QUARTER_GOAL_ARCHIVED') return api.quarterGoals.archivedRecovery(user,event);
    if (object_type==='employee' && event_code==='EMPLOYEE_ARCHIVED') return archivedEmployee(user,event);
    if (object_type==='employee' && event_code==='EMPLOYEE_DELETED') return deletedEmployee(user,event);
    if (Object.hasOwn(ORG_TYPES,object_type)) {
      if (event_code==='ORG_UNIT_UPDATED') return archivedUnit(user,event,object_type);
      if (event_code==='ORG_UNIT_DELETED') return deletedUnit(user,event,object_type);
    }
    unavailable();
  }

  route('GET','/audit-events/',({user,query})=>{
    const conditions=[], parameters=[];
    for (const [key,operator,column] of [['occurred_from','>=','occurred_at'],['occurred_to','<=','occurred_at'],...['actor_id','event_code','object_type','object_id','outcome'].map(key=>[key,'=',key])]) {
      if (query[key]) { conditions.push(`${column} ${operator} ?`); parameters.push(query[key]); }
    }
    if (query.ordering && !['occurred_at','-occurred_at'].includes(query.ordering)) fail(400,'INVALID_ORDERING','Недопустимая сортировка.');
    const where=conditions.length?`WHERE ${conditions.join(' AND ')}`:'';
    const order=query.ordering==='occurred_at'?'ASC':'DESC';
    const allowed=access.assignedBrands(user);
    const events=all(`SELECT * FROM audit_events ${where} ORDER BY occurred_at ${order},id ${order}`,...parameters)
      .map(row=>({...row,brand_ids:JSON.parse(row.brand_ids)}))
      .filter(row=>visible(row,allowed) && (!query.brand_id || row.brand_ids.includes(query.brand_id)));
    const page=api.page(events,query);
    return {...page,results:page.results.map(row=>({...row,delta:JSON.parse(row.delta)}))};
  },options);

  route('GET','/audit-events/:id/',ctx=>{
    const event=lookup(ctx.user,ctx.params.id);
    let recovery={available:true,reason:null};
    try { planRecovery(ctx.user,event); }
    catch (error) {
      if (![403,404,409].includes(error.status)) throw error;
      recovery={available:false,reason:error.message};
    }
    return {...event,recovery};
  },options);

  route('POST','/audit-events/:id/restore/',ctx=>tx(()=>{
    const event=lookup(ctx.user,ctx.params.id);
    const {reason}=ctx.body;
    if (Object.keys(ctx.body).some(key=>key!=='reason') || reason!=null && (typeof reason!=='string' || reason.trim().length>500)) {
      fail(400,'VALIDATION_ERROR','Укажите причину восстановления длиной до 500 символов.');
    }
    const plan=planRecovery(ctx.user,event);
    const after=plan.restore(ctx.user);
    ctx.audit('AUDIT_RESTORED',event.object_type,event.object_id,{original_event_id:event.id,after},reason?.trim()||null,[...event.brand_ids,...plan.brandIds]);
    return {restored:true,event_id:event.id,object_type:event.object_type,object_id:event.object_id};
  }),options);
}
