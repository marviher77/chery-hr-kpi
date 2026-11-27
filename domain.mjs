import { importedTaskResult, normalizeTaskMeasurement, normalizeTaskUnit, taskCalculationTypes, taskPerformance } from './public/task-math.js';
import { quarterMonths } from './public/calendar.js';

export const ORG_TYPES = {
  brands: { parent: null },
  departments: { parent: 'brand_id', parentTable: 'brands' },
  teams: { parent: 'department_id', parentTable: 'departments' },
};

const ASSIGNMENT_DETAILS = `SELECT a.*, area.team_code,area.team_name,
  area.department_id,area.department_code,area.department_name,area.brand_id,area.brand_code,area.brand_name
  FROM assignments a JOIN assignment_organization area ON area.team_id = a.team_id`;

export function domain(api) {
  const { route, all, get, run, fail, tx, id, now, today, etag, requireMatch } = api;
  const monthsPath = '/months/:month/employees/:employee_key/tasks/';

  function notFound() {
    fail(404, 'NOT_FOUND', 'Запись не найдена.');
  }

  function invalid(field, message) {
    fail(400, 'VALIDATION_ERROR', message, [{ field, message }]);
  }

  function text(value, field, max, { allowEmpty = false } = {}) {
    if (typeof value !== 'string') invalid(field, 'Введите текст.');
    const normalized = value.trim();
    if ((!normalized && !allowEmpty) || normalized.length > max) {
      invalid(field, allowEmpty ? `Допустимо до ${max} символов.` : `Допустимо от 1 до ${max} символов.`);
    }
    return normalized;
  }

  function date(value, field) {
    if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) invalid(field, 'Введите дату в формате ГГГГ-ММ-ДД.');
    const day = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== value) invalid(field, 'Введите действительную календарную дату.');
    return value;
  }

  function monthRange(month) {
    if (typeof month !== 'string' || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      invalid('month', 'Введите месяц в формате ГГГГ-ММ.');
    }
    const from = `${month}-01`;
    if (month === '9999-12') return { from, to: '9999-12-32' };
    const next = new Date(`${from}T00:00:00Z`);
    next.setUTCMonth(next.getUTCMonth() + 1);
    return { from, to: next.toISOString().slice(0, 10) };
  }

  function assignmentAt(employeeId, dateValue = today()) {
    return get(`${ASSIGNMENT_DETAILS} WHERE a.employee_id = ? AND a.effective_from <= ?
      AND (a.effective_to IS NULL OR a.effective_to > ?) ORDER BY a.effective_from DESC LIMIT 1`, employeeId, dateValue, dateValue);
  }

  function monthAssignment(employeeId, month) {
    const { from, to } = monthRange(month);
    return get(`${ASSIGNMENT_DETAILS} WHERE a.employee_id = ? AND a.effective_from < ?
      AND (a.effective_to IS NULL OR a.effective_to > ?) ORDER BY a.effective_from DESC LIMIT 1`, employeeId, to, from);
  }

  function orgForAssignment(assignment) {
    if (!assignment) return null;
    const org = {};
    for (const unit of ['brand', 'department', 'team']) {
      for (const property of ['id', 'code', 'name']) org[`${unit}_${property}`] = assignment[`${unit}_${property}`];
    }
    return org;
  }

  function visible(user, org) {
    return api.access.canView(user,org);
  }

  function fields(body, accepted) {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) invalid('body', 'Ожидается объект JSON.');
    for (const key of Object.keys(body)) if (!accepted.includes(key)) invalid(key, `Недопустимое поле: ${key}.`);
  }

  function queryFields(query, accepted) {
    for (const key of Object.keys(query)) {
      if (!['page', 'page_size', 'ordering', ...accepted].includes(key)) invalid(key, `Недопустимый параметр: ${key}.`);
    }
  }

  function boolean(value, field) {
    if (value === undefined) return undefined;
    if (value === 'true' || value === true) return true;
    if (value === 'false' || value === false) return false;
    invalid(field, 'Используйте true или false.');
  }

  function sorted(rows, ordering, allowed, tie) {
    const order = ordering ?? allowed[0];
    const descending = order.startsWith('-');
    const key = descending ? order.slice(1) : order;
    if (!allowed.includes(key)) invalid('ordering', 'Недопустимое поле сортировки.');
    function compare(left, right) {
      if (key === 'weight_pct') return Number(left[key]) - Number(right[key]);
      return String(left[key]).localeCompare(String(right[key]), 'ru');
    }
    return rows.sort((left, right) => (descending ? -1 : 1) * compare(left, right) || left[tie].localeCompare(right[tie]));
  }

  function search(value, query) {
    return String(value).toLocaleLowerCase('ru').includes(String(query ?? '').trim().toLocaleLowerCase('ru'));
  }

  function unitRows(type) {
    if (type === 'departments') return all('SELECT d.*, b.name AS brand_name FROM departments d JOIN brands b ON b.id = d.brand_id');
    if (type === 'teams') return all(`SELECT t.*, d.brand_id, d.name AS department_name, b.name AS brand_name
      FROM teams t JOIN departments d ON d.id = t.department_id JOIN brands b ON b.id = d.brand_id`);
    return all('SELECT * FROM brands');
  }

  function unitVisible(user, type, row) {
    const org=api.access.unitOrg(type,row.id);
    if (api.access.isStaff(user)) return visible(user,org);
    return ['view','upload'].some(permission=>api.access.effectiveScopes(user,permission).some(scope=>{
      const area=api.access.scopeOrg(scope);
      if (!area || org.brand_id!==area.brand_id) return false;
      if (type==='brands') return true;
      if (org.department_id!==area.department_id) return false;
      return type==='departments' || !area.team_id || area.team_id===org.team_id;
    }));
  }

  function managedOrg(user,type,id) {
    const org=api.access.unitOrg(type,id);
    if (!org || !api.access.canManageOrg(user,org)) notFound();
    return org;
  }

  function employee(key) {
    const record = get('SELECT * FROM employees WHERE employee_key = ?', key);
    if (!record) notFound();
    return record;
  }

  function employeePayload(row) {
    const current = assignmentAt(row.id);
    const last = current ?? get(`${ASSIGNMENT_DETAILS} WHERE a.employee_id = ? AND a.effective_from <= ?
      ORDER BY a.effective_from DESC LIMIT 1`, row.id, today()) ?? get(`${ASSIGNMENT_DETAILS} WHERE a.employee_id = ? ORDER BY a.effective_from LIMIT 1`,row.id);
    const org = orgForAssignment(last ?? api.access.scopeOrg({brand_id:row.directory_brand_id}));
    return { ...row, ...(org ?? {}), org, category: last?.category ?? null,
      is_active: Boolean(current && !row.archived_at), assignment: current ?? null, last_assignment: last ?? null };
  }

  function managedEmployee(user,row) {
    const org=employeePayload(row).org;
    if (!api.access.canManageOrg(user,org)) notFound();
    return org;
  }

  function staffImportContext(user,key,teamId) {
    managedOrg(user,'teams',teamId);
    const row=get('SELECT * FROM employees WHERE employee_key=?',key);
    if (row) {
      managedEmployee(user,row);
      requireRestoredEmployee(row);
    }
    return row;
  }

  function requireRestoredEmployee(row) {
    if (row.archived_at) fail(409,'EMPLOYEE_ARCHIVED','Сначала восстановите карточку сотрудника из архива.');
  }

  const numberSetting='employee_number_last';
  const numericKey=key=>/^\d+$/.test(key)?BigInt(key):0n;

  function lastEmployeeNumber() {
    const saved=get('SELECT value FROM settings WHERE key=?',numberSetting);
    if (saved) return BigInt(saved.value);
    const highest=all('SELECT employee_key FROM employees').reduce((maximum,{employee_key})=>{
      const value=numericKey(employee_key);
      return value>maximum?value:maximum;
    },0n);
    saveEmployeeNumber(highest);
    return highest;
  }

  function saveEmployeeNumber(value) {
    run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',numberSetting,String(value));
  }

  function reserveEmployeeNumber(key) {
    const value=numericKey(key);
    if (value>lastEmployeeNumber()) saveEmployeeNumber(value);
  }

  function nextEmployeeKey() {
    const value=lastEmployeeNumber()+1n;
    const key=String(value).padStart(6,'0');
    if (key.length>64) fail(409,'EMPLOYEE_NUMBER_LIMIT','Доступные табельные номера закончились.');
    saveEmployeeNumber(value);
    return key;
  }

  function assignmentFields(body, requireReason = false) {
    fields(body, ['team_id', 'category', 'effective_from', 'effective_to', 'reason']);
    const teamId = text(body.team_id, 'team_id', 80);
    if (!get(`SELECT t.id FROM teams t JOIN departments d ON d.id = t.department_id JOIN brands b ON b.id = d.brand_id
      WHERE t.id = ? AND t.archived_at IS NULL AND d.archived_at IS NULL AND b.archived_at IS NULL`, teamId)) {
      invalid('team_id', 'Выберите действующий отдел.');
    }
    if (body.category !== 'BUSINESS' && body.category !== 'SUPPORT') invalid('category', 'Выберите Business или Support.');
    const effectiveFrom = date(body.effective_from, 'effective_from');
    const effectiveTo = body.effective_to == null || body.effective_to === '' ? null : date(body.effective_to, 'effective_to');
    if (effectiveTo && effectiveTo <= effectiveFrom) invalid('effective_to', 'Дата окончания должна быть позже даты начала.');
    const reason = requireReason || body.reason != null ? text(body.reason, 'reason', 500) : null;
    return { team_id: teamId, category: body.category, effective_from: effectiveFrom, effective_to: effectiveTo, reason };
  }

  function insertAssignment(ctx, employeeId, input) {
    const assignmentId = id();
    run(`INSERT INTO assignments(id,employee_id,team_id,category,effective_from,effective_to,reason,created_by,version)
      VALUES(?,?,?,?,?,?,?,?,1)`, assignmentId, employeeId, input.team_id, input.category, input.effective_from,
    input.effective_to, input.reason, ctx.user.id);
    return get(`${ASSIGNMENT_DETAILS} WHERE a.id = ?`, assignmentId);
  }

  const scopeChanged=(...brands)=>api.bumpScope(brands);

  function employeeScopeChanged(employeeId,brandId) {
    const historical = all('SELECT DISTINCT area.brand_id FROM assignments a JOIN assignment_organization area ON area.team_id=a.team_id WHERE a.employee_id=?',employeeId);
    scopeChanged(brandId,...historical.map(area=>area.brand_id));
  }

  function requireDeletion(user,org) {
    if (!api.access.canDeleteRecords(user,org)) fail(403,'DELETE_RECORDS_FORBIDDEN','У вас нет права удалять кадровые записи.');
  }

  function linkedRecords() {
    fail(409,'LINKED_RECORDS','У записи есть связанные данные. Сохраните её в архиве.');
  }

  function deleteUnlinked(table,key) {
    try { run(`DELETE FROM ${table} WHERE id=?`,key); }
    catch (error) {
      if (error.errcode===787 || error.message==='FOREIGN KEY constraint failed') linkedRecords();
      throw error;
    }
  }

  function usedInScope(field,key) {
    return ['view_scopes','upload_scopes'].some(column=>get(`SELECT 1 FROM users u,
      json_each(CASE WHEN json_valid(u.${column}) THEN u.${column} ELSE '[]' END) j
      WHERE u.deleted_at IS NULL AND CASE WHEN j.type='object' THEN json_extract(j.value,?) END=? LIMIT 1`, `$.${field}`,key));
  }

  function conflictsArchive(type, unitId) {
    const nodeCondition = type === 'teams' ? 't.id = ?' : type === 'departments' ? 'd.id = ?' : 'd.brand_id = ?';
    if (get(`SELECT a.id FROM assignments a JOIN teams t ON t.id = a.team_id JOIN departments d ON d.id = t.department_id
      WHERE ${nodeCondition} AND (a.effective_to IS NULL OR a.effective_to > ?) LIMIT 1`, unitId, today())) return true;
    if (type === 'brands') return Boolean(get('SELECT id FROM departments WHERE brand_id = ? AND archived_at IS NULL LIMIT 1', unitId));
    if (type === 'departments') return Boolean(get('SELECT id FROM teams WHERE department_id = ? AND archived_at IS NULL LIMIT 1', unitId));
    return false;
  }

  for (const [type, { parent, parentTable }] of Object.entries(ORG_TYPES)) {
    const path = `/org/${type}/`;
    route('GET', path, ({ user, query }) => {
      queryFields(query, ['q', 'include_archived', ...(parent ? [parent] : []), ...(type === 'teams' ? ['brand_id'] : [])]);
      const withArchived = boolean(query.include_archived, 'include_archived');
      if (withArchived && !api.access.isStaff(user)) fail(403, 'FORBIDDEN', 'Архив справочника доступен HR и администратору.');
      const rows = unitRows(type).filter(row => unitVisible(user, type, row) && (withArchived || !row.archived_at)
        && (!parent || !query[parent] || row[parent] === query[parent]) && (type !== 'teams' || !query.brand_id || row.brand_id === query.brand_id)
        && (search(row.name, query.q) || search(row.code, query.q)));
      return api.page(sorted(rows, query.ordering, ['name', 'code'], 'id'), query);
    });
    route('GET', `${path}:id/`, ctx => {
      const row = unitRows(type).find(unit => unit.id === ctx.params.id);
      if (!row || !unitVisible(ctx.user, type, row) || (row.archived_at && !api.access.isStaff(ctx.user))) notFound();
      return ctx.reply(row, 200, { ETag: etag(row.version) });
    });
    route('PATCH', `${path}:id/`, ctx => tx(() => {
      fields(ctx.body, ['name', 'archived_at']);
      const current = get(`SELECT * FROM ${type} WHERE id = ?`, ctx.params.id);
      if (!current) notFound();
      const org=managedOrg(ctx.user,type,current.id);
      requireMatch(etag(current.version), ctx.match);
      const name = Object.hasOwn(ctx.body, 'name') ? text(ctx.body.name, 'name', 160) : current.name;
      let archivedAt = current.archived_at;
      if (Object.hasOwn(ctx.body, 'archived_at')) {
        const archive = ctx.body.archived_at;
        if (archive !== null && archive !== true && (typeof archive !== 'string' || Number.isNaN(Date.parse(archive)))) {
          invalid('archived_at', 'Укажите дату архивации или null.');
        }
        if (archive && !current.archived_at && conflictsArchive(type, current.id)) {
          fail(409, 'ACTIVE_DEPENDENCIES', 'Подразделение используется в действующих или будущих назначениях либо имеет действующие дочерние подразделения.');
        }
        if (archive === null && parent && get(`SELECT archived_at FROM ${parentTable} WHERE id = ?`, current[parent])?.archived_at) {
          fail(409, 'PARENT_ARCHIVED', 'Сначала восстановите родительское подразделение.');
        }
        archivedAt = archive ? (current.archived_at ?? now()) : null;
      }
      if (name === current.name && archivedAt === current.archived_at) return ctx.reply(current, 200, { ETag: etag(current.version) });
      run(`UPDATE ${type} SET name = ?, archived_at = ?, version = version + 1 WHERE id = ?`, name, archivedAt, current.id);
      scopeChanged(org.brand_id);
      const updated = get(`SELECT * FROM ${type} WHERE id = ?`, current.id);
      ctx.audit('ORG_UNIT_UPDATED', type, current.id, { before: current, after: updated },null,[org.brand_id]);
      return ctx.reply(updated, 200, { ETag: etag(updated.version) });
    }), { hr: true });
    if (!parent) {
      route('POST',path,ctx=>tx(()=>{
        fields(ctx.body,['code','name']);
        const code=text(ctx.body.code,'code',32), name=text(ctx.body.name,'name',160), unitId=id();
        if (get('SELECT id FROM brands WHERE code=?',code)) fail(409,'CODE_EXISTS','Этот код бренда уже используется.');
        run('INSERT INTO brands(id,code,name) VALUES(?,?,?)',unitId,code,name);
        scopeChanged(unitId);
        const row=get('SELECT * FROM brands WHERE id=?',unitId);
        ctx.audit('ORG_UNIT_CREATED',type,unitId,{after:row},null,[unitId]);
        return ctx.reply(row,201,{ETag:etag(row.version)});
      }),{admin:true});
      continue;
    }
    route('POST', path, ctx => tx(() => {
      fields(ctx.body, ['code', 'name', parent]);
      const code = text(ctx.body.code, 'code', 32);
      const name = text(ctx.body.name, 'name', 160);
      const parentId = text(ctx.body[parent], parent, 80);
      const org=managedOrg(ctx.user,parentTable,parentId);
      if (!get(`SELECT id FROM ${parentTable} WHERE id = ? AND archived_at IS NULL`, parentId)) invalid(parent, 'Выберите действующее родительское подразделение.');
      if (get(`SELECT id FROM ${type} WHERE ${parent} = ? AND code = ?`, parentId, code)) fail(409, 'CODE_EXISTS', 'В этом подразделении уже используется такой код.');
      const unitId = id();
      run(`INSERT INTO ${type}(id, ${parent}, code, name, version) VALUES(?,?,?,?,1)`, unitId, parentId, code, name);
      scopeChanged(org.brand_id);
      const row = get(`SELECT * FROM ${type} WHERE id = ?`, unitId);
      ctx.audit('ORG_UNIT_CREATED', type, unitId, { after: row },null,[org.brand_id]);
      return ctx.reply(row, 201, { ETag: etag(row.version) });
    }), { hr: true });
    route('DELETE', `${path}:id/`, ctx => tx(() => {
      const org=managedOrg(ctx.user,type,ctx.params.id);
      requireDeletion(ctx.user,org);
      const row=get(`SELECT * FROM ${type} WHERE id=?`,ctx.params.id);
      requireMatch(etag(row.version),ctx.match);
      if (usedInScope(type==='teams'?'team_id':'department_id',row.id)) linkedRecords();
      if (type==='teams' && get('SELECT 1 FROM assignments WHERE team_id=? LIMIT 1',row.id)) linkedRecords();
      deleteUnlinked(type,row.id);
      scopeChanged(org.brand_id);
      ctx.audit('ORG_UNIT_DELETED',type,row.id,{before:row},null,[org.brand_id]);
      return ctx.reply(null,204);
    }), { hr: true });
  }

  function orgFilter(row, query) {
    return ['brand_id', 'department_id', 'team_id'].every(key => !query[key] || row.org?.[key] === query[key])
      && (!query.category || row.category === query.category);
  }

  route('GET', '/employees/', ({ user, query }) => {
    queryFields(query, ['q', 'brand_id', 'department_id', 'team_id', 'category', 'is_active', 'include_inactive', 'include_archived', 'quarter', 'include_latest_task_month']);
    const active = boolean(query.is_active, 'is_active');
    const includeInactive = boolean(query.include_inactive, 'include_inactive');
    const includeArchived = boolean(query.include_archived,'include_archived');
    const includeLatestTaskMonth = boolean(query.include_latest_task_month, 'include_latest_task_month');
    if ((includeInactive || includeArchived) && !api.access.isStaff(user)) fail(403, 'FORBIDDEN', 'Архив справочника доступен HR и администратору.');
    if (query.category && !['BUSINESS', 'SUPPORT'].includes(query.category)) invalid('category', 'Неизвестная категория.');
    const activityEmployees = query.quarter===undefined ? null : quarterActivityEmployees(user,query.quarter);
    const rows = all('SELECT * FROM employees').filter(row=>!activityEmployees||activityEmployees.has(row.id)).map(employeePayload).filter(row =>
      visible(user,row.org) && (api.access.isStaff(user) || row.is_active) && (!row.archived_at || includeArchived)
      && (active === undefined ? (includeInactive || row.is_active || row.archived_at && includeArchived) : row.is_active === active)
      && orgFilter(row, query) && (search(row.employee_key, query.q) || search(row.full_name, query.q) || search(row.position??'',query.q)));
    const page=api.page(sorted(rows, query.ordering, ['full_name', 'employee_key'], 'employee_key'), query);
    if (!includeLatestTaskMonth || !page.results.length) return page;
    const latestMonths=latestVisibleTaskMonths(user,page.results.map(row=>row.id));
    return {...page,results:page.results.map(row=>({...row,latest_task_month:latestMonths.get(row.id)??null}))};
  });

  route('POST', '/employees/', ctx => tx(() => {
    fields(ctx.body, ['employee_key', 'full_name', 'position', 'assignment']);
    const name = text(ctx.body.full_name, 'full_name', 240);
    const position = text(ctx.body.position, 'position', 200);
    const org=managedOrg(ctx.user,'teams',ctx.body.assignment?.team_id);
    const input = assignmentFields(ctx.body.assignment);
    const explicitKey=Object.hasOwn(ctx.body,'employee_key');
    const key=explicitKey?text(ctx.body.employee_key,'employee_key',64):nextEmployeeKey();
    const existing=explicitKey?staffImportContext(ctx.user,key,input.team_id):null;
    if (existing) fail(409, 'EMPLOYEE_KEY_EXISTS', 'Этот табельный ключ уже используется.');
    if (explicitKey) reserveEmployeeNumber(key);
    const employeeId = id();
    run('INSERT INTO employees(id,employee_key,full_name,position,directory_brand_id,version) VALUES(?,?,?,?,?,1)', employeeId,key,name,position,org.brand_id);
    const assignment = insertAssignment(ctx, employeeId, input);
    scopeChanged(assignment.brand_id);
    ctx.audit('EMPLOYEE_CREATED', 'employee', employeeId, { employee_key: key, full_name: name, position, assignment },null,[assignment.brand_id]);
    const row = employeePayload(employee(key));
    return ctx.reply(row, 201, { ETag: etag(row.version) });
  }), { hr: true });

  const employeePath = '/employees/:employee_key/';
  route('GET', employeePath, ctx => {
    const row = employeePayload(employee(ctx.params.employee_key));
    if (!visible(ctx.user,row.org) || !api.access.isStaff(ctx.user) && !row.is_active) notFound();
    return ctx.reply(row, 200, { ETag: etag(row.version) });
  });

  route('PATCH', employeePath, ctx => tx(() => {
    fields(ctx.body, ['full_name','position','archived_at']);
    const row = employee(ctx.params.employee_key);
    const org=managedEmployee(ctx.user,row);
    requireMatch(etag(row.version), ctx.match);
    const fullName = Object.hasOwn(ctx.body, 'full_name') ? text(ctx.body.full_name, 'full_name', 240) : row.full_name;
    const position = Object.hasOwn(ctx.body, 'position') ? text(ctx.body.position, 'position', 200) : row.position;
    let archivedAt=row.archived_at;
    if (Object.hasOwn(ctx.body,'archived_at')) {
      const archive=ctx.body.archived_at;
      if (archive!==true && archive!==null) invalid('archived_at','Для архивации укажите true, для восстановления — null.');
      if (archive && !archivedAt && get('SELECT id FROM assignments WHERE employee_id=? AND (effective_to IS NULL OR effective_to>?) LIMIT 1',row.id,today())) {
        fail(409,'ACTIVE_DEPENDENCIES','Сначала завершите действующие и отмените будущие назначения сотрудника.');
      }
      archivedAt=archive?(archivedAt??now()):null;
    }
    if (fullName!==row.full_name || position!==row.position || archivedAt!==row.archived_at) {
      run('UPDATE employees SET full_name=?,position=?,archived_at=?,version=version+1 WHERE id=?',fullName,position,archivedAt,row.id);
      employeeScopeChanged(row.id,org?.brand_id);
      const event=archivedAt!==row.archived_at?(archivedAt?'EMPLOYEE_ARCHIVED':'EMPLOYEE_RESTORED'):'EMPLOYEE_UPDATED';
      ctx.audit(event,'employee',row.id,{before:{full_name:row.full_name,position:row.position,archived_at:row.archived_at},after:{full_name:fullName,position,archived_at:archivedAt}},null,[org?.brand_id]);
    }
    const updated = employeePayload(employee(row.employee_key));
    return ctx.reply(updated, 200, { ETag: etag(updated.version) });
  }), { hr: true });

  route('DELETE', employeePath, ctx => tx(() => {
    const row=employee(ctx.params.employee_key);
    const org=managedEmployee(ctx.user,row);
    requireDeletion(ctx.user,org);
    requireMatch(etag(row.version),ctx.match);
    if (get('SELECT 1 FROM month_results WHERE employee_id=? UNION ALL SELECT 1 FROM quarter_results WHERE employee_id=? LIMIT 1',row.id,row.id)) linkedRecords();
    reserveEmployeeNumber(row.employee_key);
    deleteUnlinked('employees',row.id);
    scopeChanged(org?.brand_id);
    ctx.audit('EMPLOYEE_DELETED','employee',row.id,{employee_key:row.employee_key,full_name:row.full_name,position:row.position,before:row},null,[org?.brand_id]);
    return ctx.reply(null,204);
  }), { hr: true });

  route('GET', `${employeePath}assignments/`, ({ user,params, query }) => {
    queryFields(query, []);
    const row = employee(params.employee_key);
    managedEmployee(user,row);
    const assignments = all(`${ASSIGNMENT_DETAILS} WHERE a.employee_id = ?`, row.id).filter(item=>visible(user,orgForAssignment(item)));
    return api.page(sorted(assignments, query.ordering ?? '-effective_from', ['effective_from'], 'id'), query);
  }, { hr: true });

  route('POST', `${employeePath}assignments/`, ctx => tx(() => {
    const row = employee(ctx.params.employee_key);
    const origin=managedEmployee(ctx.user,row);
    requireRestoredEmployee(row);
    const destination=managedOrg(ctx.user,'teams',ctx.body.team_id);
    requireMatch(etag(row.version), ctx.match);
    const input = assignmentFields(ctx.body, true);
    const overlaps = all(`SELECT * FROM assignments WHERE employee_id = ? AND (? IS NULL OR effective_from < ?)
      AND (effective_to IS NULL OR effective_to > ?) ORDER BY effective_from`, row.id, input.effective_to, input.effective_to, input.effective_from);
    const previous = overlaps[0];
    const touched=overlaps.map(item=>managedOrg(ctx.user,'teams',item.team_id).brand_id);
    if (overlaps.length > 1 || (previous && previous.effective_from >= input.effective_from)) {
      fail(409, 'ASSIGNMENT_OVERLAP', 'Новое назначение пересекается с существующим интервалом.');
    }
    if (previous) run('UPDATE assignments SET effective_to = ?, version = version + 1 WHERE id = ?', input.effective_from, previous.id);
    const created = insertAssignment(ctx, row.id, input);
    run('UPDATE employees SET version = version + 1 WHERE id = ?', row.id);
    const brands=[origin?.brand_id,destination.brand_id,...touched].filter(Boolean);
    scopeChanged(...brands);
    ctx.audit(previous ? 'EMPLOYEE_TRANSFERRED' : 'ASSIGNMENT_CREATED', 'employee', row.id,
      { previous, after: created }, input.reason,brands);
    return ctx.reply({ ...created, employee_key: row.employee_key, employee_version: row.version + 1 }, 201, { ETag: etag(row.version + 1) });
  }), { hr: true });

  route('DELETE', `${employeePath}assignments/:assignment_id/`, ctx => tx(() => {
    const row=employee(ctx.params.employee_key);
    const origin=managedEmployee(ctx.user,row);
    requireMatch(etag(row.version),ctx.match);
    const assignment=get('SELECT * FROM assignments WHERE id=? AND employee_id=?',ctx.params.assignment_id,row.id);
    if (!assignment) notFound();
    const org=managedOrg(ctx.user,'teams',assignment.team_id);
    if (assignment.effective_from<=today()) fail(409,'ASSIGNMENT_STARTED','Уже начавшееся назначение можно завершить.');
    const from=assignment.effective_from.slice(0,7), to=assignment.effective_to;
    const task=get("SELECT 1 FROM tasks WHERE employee_id=? AND archived_at IS NULL AND month>=? AND (? IS NULL OR month||'-01'<?) LIMIT 1",row.id,from,to,to);
    const result=get(`SELECT 1 FROM month_results r JOIN month_publications p ON p.id=r.publication_id
      WHERE r.employee_id=? AND p.month>=? AND (? IS NULL OR p.month||'-01'<?) LIMIT 1`,row.id,from,to,to);
    if (task || result) fail(409,'LINKED_RECORDS','Назначение связано с задачами или опубликованными расчётами.');
    run('DELETE FROM assignments WHERE id=?',assignment.id);
    run(`UPDATE employees SET version=version+1,directory_brand_id=CASE
      WHEN NOT EXISTS (SELECT 1 FROM assignments WHERE employee_id=?) THEN ? ELSE directory_brand_id END WHERE id=?`,row.id,org.brand_id,row.id);
    scopeChanged(origin?.brand_id,org.brand_id);
    ctx.audit('ASSIGNMENT_CANCELLED','employee',row.id,{before:assignment},null,[origin?.brand_id,org.brand_id]);
    return ctx.reply(null,204);
  }), { hr: true });

  route('POST', `${employeePath}end-assignment/`, ctx => tx(() => {
    fields(ctx.body, ['effective_to', 'reason']);
    const row = employee(ctx.params.employee_key);
    const origin=managedEmployee(ctx.user,row);
    requireMatch(etag(row.version), ctx.match);
    const end = date(ctx.body.effective_to, 'effective_to');
    const reason = text(ctx.body.reason, 'reason', 500);
    const assignment = get(`SELECT * FROM assignments WHERE employee_id = ? AND effective_from < ?
      AND (effective_to IS NULL OR effective_to > ?) ORDER BY effective_from DESC LIMIT 1`, row.id, end, end);
    if (!assignment) fail(409, 'NO_ACTIVE_ASSIGNMENT', 'На указанную дату нет открытого назначения.');
    const changed=managedOrg(ctx.user,'teams',assignment.team_id);
    run('UPDATE assignments SET effective_to = ?, version = version + 1 WHERE id = ?', end, assignment.id);
    run('UPDATE employees SET version = version + 1 WHERE id = ?', row.id);
    scopeChanged(origin?.brand_id,changed.brand_id);
    const updated = get(`${ASSIGNMENT_DETAILS} WHERE a.id = ?`, assignment.id);
    ctx.audit('ASSIGNMENT_ENDED', 'employee', row.id, { before: assignment, after: updated }, reason,[origin?.brand_id,changed.brand_id]);
    return ctx.reply({ ...updated, employee_key: row.employee_key, employee_version: row.version + 1 }, 200, { ETag: etag(row.version + 1) });
  }), { hr: true });

  function decimal(value, field, maxWholeDigits) {
    if (typeof value !== 'string' || !/^\d+(?:\.\d{1,2})?$/.test(value) || value.length > maxWholeDigits + 3) {
      invalid(field, 'Введите процент десятичной строкой с точностью до двух знаков.');
    }
    const [whole, fraction = ''] = value.split('.');
    const normalized = BigInt(whole).toString();
    if (normalized.length > maxWholeDigits) invalid(field, 'Значение превышает допустимую границу.');
    return `${normalized}.${fraction.padEnd(2, '0')}`;
  }

  function cents(percent) {
    const [whole, fractional = ''] = percent.split('.');
    return BigInt(whole) * 100n + BigInt(fractional.padEnd(2, '0'));
  }

  function percentage(hundredths) {
    return `${hundredths / 100n}.${String(hundredths % 100n).padStart(2, '0')}`;
  }

  function weight(value) {
    const normalized = decimal(value, 'weight_pct', 3);
    if (cents(normalized) <= 0n || cents(normalized) > 10000n) invalid('weight_pct', 'Вес задачи должен быть больше 0% и не выше 100%.');
    return normalized;
  }

  function taskPayload(row, employeeKey) {
    const source=importedTaskResult(row);
    return {
      task_key: row.id, employee_key: employeeKey, month: row.month, title: row.title, description: row.description,
      weight_pct: row.weight_pct, ...taskPerformance(row), value_target:row.value_target??null, value_fact:row.value_fact??null,
      calculation_type:row.calculation_type??'RATIO', value_unit:row.value_unit??null,
      calc_mode:row.calc_mode??'LEGACY',
      ...(source?.active?{source_target:source.target,source_fact:source.fact,excel_result:true}:{}),
      row_version: row.version, created_by: row.created_by, updated_by: row.updated_by,
      created_at: row.created_at, updated_at: row.updated_at,
    };
  }

  function taskVersion(month, employeeId) {
    return get('SELECT version FROM period_employees WHERE month = ? AND employee_id = ?', month, employeeId)?.version ?? 1;
  }

  function period(month) {
    monthRange(month);
    const result = get('SELECT * FROM months WHERE month = ?', month);
    if (!result) notFound();
    return result;
  }

  function positionForTeam(record, teamId, current) {
    if (!record.position) return null;
    const latest = current ?? get(`SELECT team_id FROM assignments WHERE employee_id=? AND effective_from<=?
      ORDER BY effective_from DESC LIMIT 1`, record.id, today());
    return !latest || latest.team_id === teamId ? record.position : null;
  }

  function activeTasks(month, employeeId) {
    return all('SELECT * FROM tasks WHERE month = ? AND employee_id = ? AND archived_at IS NULL', month, employeeId);
  }

  function mayUseBrand(user,brand,permission) {
    if (api.access.isStaff(user)) return api.access.canManageOrg(user,{brand_id:brand});
    return api.access.effectiveScopes(user,permission).some(scope=>api.access.scopeOrg(scope)?.brand_id===brand);
  }

  function taskEditability(user,org,attribution,employeeId) {
    if (api.access.isEmployee(user)) return Boolean(attribution && api.access.ownsEmployee(user,employeeId));
    return Boolean(attribution && mayUseBrand(user,attribution.brand_id,'upload') && api.access.canWriteFor(user,org,employeeId));
  }

  function taskVisible(user,org,employeeId) {
    return api.access.isEmployee(user) ? api.access.ownsEmployee(user,employeeId) : visible(user,org);
  }

  function currentTaskSnapshots(user,month,employeeIds=null) {
    const selfOnly=api.access.isEmployee(user);
    const snapshots=api.periods.currentSnapshots(month,selfOnly?user.employee_id:employeeIds);
    return selfOnly?snapshots.slice(0,1):snapshots;
  }

  function visibleWorkingTaskEmployees(user,month,snapshots,employeeIds=null) {
    const selfOnly=api.access.isEmployee(user);
    const locked=new Set(snapshots.map(row=>row.employee_id));
    const ids=selfOnly?[user.employee_id]:employeeIds;
    const candidates=all(`SELECT DISTINCT e.* FROM employees e JOIN tasks t ON t.employee_id = e.id
      WHERE t.month = ? AND t.archived_at IS NULL${ids?` AND e.id IN (${ids.map(()=>'?').join(',')})`:''}`, month, ...(ids??[]));
    const states=new Map(api.periods.monthStates(month).map(state=>[state.brand_id,state.status]));
    const employees=[];
    for (const record of candidates) {
      if (locked.has(record.id)) continue;
      const reportingAssignment=monthAssignment(record.id,month);
      const attributed=orgForAssignment(reportingAssignment);
      const current=assignmentAt(record.id);
      const org=orgForAssignment(current)??attributed;
      if (!attributed || states.get(attributed.brand_id)!=='OPEN' || !taskVisible(user,org,record.id) ||
        !selfOnly && !mayUseBrand(user,attributed.brand_id,'view')) continue;
      employees.push({record,attributed,current,org,category:(current??reportingAssignment).category});
    }
    return employees;
  }

  function latestVisibleTaskMonths(user,employeeIds) {
    const placeholders=employeeIds.map(()=>'?').join(',');
    // A publication can contain tasks that no longer have working records.
    const candidates=all(`WITH current_releases AS (
      SELECT month,current_publication_id FROM month_brand_states WHERE status='LOCKED'
      UNION
      SELECT month,current_publication_id FROM months WHERE status='LOCKED'
    )
    SELECT employee_id,month FROM tasks WHERE archived_at IS NULL AND employee_id IN (${placeholders})
    UNION
    SELECT r.employee_id,p.month FROM current_releases p JOIN month_results r ON r.publication_id=p.current_publication_id
    WHERE r.employee_id IN (${placeholders})
    ORDER BY month DESC`,...employeeIds,...employeeIds);
    const latest=new Map();
    for (const [month,entries] of Map.groupBy(candidates,row=>row.month)) {
      const pending=entries.map(row=>row.employee_id).filter(employeeId=>!latest.has(employeeId));
      if (!pending.length) continue;
      const snapshots=currentTaskSnapshots(user,month,pending);
      for (const snapshot of snapshots) {
        if (snapshot.tasks?.length && taskVisible(user,snapshot.org,snapshot.employee_id)) latest.set(snapshot.employee_id,month);
      }
      for (const {record} of visibleWorkingTaskEmployees(user,month,snapshots,pending)) latest.set(record.id,month);
      if (latest.size===employeeIds.length) break;
    }
    return latest;
  }

  function quarterActivityEmployees(user,quarter) {
    const months=quarterMonths(quarter);
    if (!months.length || months[0].startsWith('0000-')) invalid('quarter','Укажите квартал в формате ГГГГ-Q1…ГГГГ-Q4.');
    const ids=new Set(api.quarterGoals.visibleGoalEmployeeIds(user,quarter));
    for (const month of months) {
      const snapshots=currentTaskSnapshots(user,month);
      for (const snapshot of snapshots) {
        if (snapshot.tasks?.length && taskVisible(user,snapshot.org,snapshot.employee_id)) ids.add(snapshot.employee_id);
      }
      for (const {record} of visibleWorkingTaskEmployees(user,month,snapshots)) ids.add(record.id);
    }
    return ids;
  }

  function taskSet(user, month, employeeKey, write = false) {
    period(month);
    const record = employee(employeeKey);
    const selfOnly=api.access.isEmployee(user);
    if (selfOnly && !api.access.ownsEmployee(user,record.id)) notFound();
    const snapshot=api.periods.currentSnapshots(month,record.id)[0];
    if (snapshot) {
      const area=snapshot.org;
      if (!selfOnly && !(write ? api.access.canWriteFor(user,area,record.id) : visible(user,area))) notFound();
      if (write) fail(409, 'PERIOD_LOCKED', 'Месяц закрыт. Изменение задач недоступно.');
      return {record,org:area,monthRecord:api.periods.brandMonth(month,area.brand_id),version:snapshot.period_employee_version,
        snapshot,rows:snapshot.tasks,canView:true,canEdit:false};
    }
    const attributed=orgForAssignment(monthAssignment(record.id,month));
    const org=orgForAssignment(assignmentAt(record.id)) ?? attributed;
    if (!attributed) notFound();
    const monthRecord=api.periods.brandMonth(month,attributed.brand_id);
    const canView=taskVisible(user,org,record.id) && (selfOnly || mayUseBrand(user,attributed.brand_id,'view'));
    const canEdit=monthRecord.status==='OPEN' && taskEditability(user,org,attributed,record.id);
    if (write) {
      if (!selfOnly && (!api.access.canUpload(user,org) || !mayUseBrand(user,attributed.brand_id,'upload'))) {
        if (!canView) notFound();
        fail(403,'UPLOAD_FORBIDDEN','Загрузка и изменение задач для этой области недоступны.');
      }
      if (monthRecord.status==='LOCKED') fail(409,'PERIOD_LOCKED','Месяц закрыт. Изменение задач недоступно.');
      if (!canEdit) fail(403,'UPLOAD_FORBIDDEN','Изменение задач этого сотрудника недоступно.');
    } else if (!canView || monthRecord.status==='LOCKED') {
      notFound();
    }
    return {record,org,monthRecord,version:taskVersion(month,record.id),rows:activeTasks(month,record.id),canView,canEdit};
  }

  function getTaskImportContext(ctx,month,key) {
    try { return taskSet(ctx.user,month,key,true); }
    catch (error) {
      if ([403,404].includes(error.status)) fail(404,'NOT_FOUND','Запись недоступна для загрузки.');
      throw error;
    }
  }

  const taskFieldsAccepted=['title','description','weight_pct','completion_pct','value_target','value_fact','calculation_type','value_unit'];

  function taskMeasurements(input,previous) {
    const previousType=previous?.calculation_type??'RATIO';
    const calculation_type=Object.hasOwn(input,'calculation_type')?input.calculation_type:previousType;
    if (!taskCalculationTypes.includes(calculation_type)) invalid('calculation_type','Выберите правило расчёта.');
    const fields={calculation_type};
    for (const field of ['value_unit','value_target','value_fact']) {
      const value=Object.hasOwn(input,field)?input[field]:calculation_type===previousType?previous?.[field]:null;
      try {
        fields[field]=field==='value_unit'?normalizeTaskUnit(value,calculation_type):normalizeTaskMeasurement(value,calculation_type,field);
      } catch (error) {
        invalid(field,error.message);
      }
    }
    return fields;
  }

  function taskFields(input, previous) {
    const title = Object.hasOwn(input,'title') || !previous ? text(input.title, 'title', 200) : previous.title;
    const description = Object.hasOwn(input,'description') ? text(input.description, 'description', 4000, { allowEmpty: true })
      : previous?.description ?? '';
    const weight_pct = Object.hasOwn(input,'weight_pct') || !previous ? weight(input.weight_pct) : previous.weight_pct;
    const measurements=taskMeasurements(input,previous);
    const {calculation_type}=measurements;
    const source=previous?importedTaskResult(previous):null;
    function completion() {
      return Object.hasOwn(input,'completion_pct') ? (input.completion_pct===null?null:decimal(input.completion_pct,'completion_pct',16)) : previous?.completion_pct??null;
    }
    if (source?.active && weight_pct===previous.weight_pct && completion()===previous.completion_pct &&
      calculation_type===(previous.calculation_type??'RATIO') &&
      ['value_target','value_fact'].every(field=>measurements[field]===(previous[field]??null))) {
      const {completion_pct,calc_mode,source_result}=previous;
      return {title,description,weight_pct,...measurements,completion_pct,calc_mode,source_result};
    }
    const source_result=source?.active?JSON.stringify({...source,active:false}):previous?.source_result??null;
    const measured=calculation_type!=='RATIO' || previous?.calc_mode==='VALUES' || Object.hasOwn(input,'value_target') || Object.hasOwn(input,'value_fact');
    if (!measured) {
      return {title,description,weight_pct,...measurements,completion_pct:completion(),calc_mode:'LEGACY',source_result};
    }
    if (input.completion_pct!=null) invalid('completion_pct','При заполнении плана и факта выполнение рассчитывается автоматически.');
    const next={title,description,weight_pct,...measurements,calc_mode:'VALUES',source_result};
    return {...next,completion_pct:taskPerformance(next).completion_pct};
  }

  function total(rows, previous) {
    const value = rows.reduce((sum, row) => sum + cents(row.weight_pct), 0n);
    if (value > 10000n && value > previous.reduce((sum,row)=>sum+cents(row.weight_pct),0n)) fail(409, 'WEIGHT_TOTAL_EXCEEDED', 'Сумма весов задач превышает 100%.');
    return percentage(value);
  }

  function bumpTaskSet(month, employeeId, monthRecord) {
    run(`INSERT INTO period_employees(month,employee_id,version) VALUES(?,?,2)
      ON CONFLICT(month,employee_id) DO UPDATE SET version = version + 1`, month, employeeId);
    api.periods.setBrandMonth(monthRecord,'OPEN');
    run('UPDATE months SET version=version+1 WHERE month=?',month);
    return taskVersion(month, employeeId);
  }

  function archivedTaskRecovery(user,event) {
    const task=get('SELECT * FROM tasks WHERE id=?',event.object_id);
    const before=event.delta.before;
    if (!task?.archived_at || task.archived_at!==event.delta.archived_at || task.id!==before?.task_key ||
      task.month!==before.month || task.version!==before.row_version+1) {
      fail(409,'AUDIT_RESTORE_CONFLICT','Запись изменилась после события или уже восстановлена.');
    }
    const set=taskSet(user,task.month,before.employee_key,true);
    if (set.record.id!==task.employee_id || set.record.archived_at) {
      fail(409,'AUDIT_RESTORE_CONFLICT','Запись изменилась после события или уже восстановлена.');
    }
    total([...set.rows,task],set.rows);
    return {
      brandIds:[set.org.brand_id,set.monthRecord.brand_id],
      restore(actor) {
        run('UPDATE tasks SET archived_at=NULL,updated_by=?,updated_at=?,version=version+1 WHERE id=?',actor.id,now(),task.id);
        bumpTaskSet(task.month,task.employee_id,set.monthRecord);
        return taskPayload(get('SELECT * FROM tasks WHERE id=?',task.id),set.record.employee_key);
      },
    };
  }

  function storedTask(ctx, month, set, incoming, previous = null) {
    const {record,org,monthRecord}=set;
    const timestamp = now();
    const taskId = previous?.id ?? id();
    const values=[incoming.title,incoming.description,incoming.weight_pct,incoming.completion_pct,incoming.value_target,incoming.value_fact,
      incoming.calculation_type,incoming.value_unit,incoming.calc_mode,incoming.source_result];
    if (previous) {
      if (Object.keys(incoming).every(field => previous[field] === incoming[field])) return { row: previous, changed: false };
      run(`UPDATE tasks SET title=?,description=?,weight_pct=?,completion_pct=?,value_target=?,value_fact=?,calculation_type=?,value_unit=?,calc_mode=?,source_result=?,updated_by=?,updated_at=?,version=version+1 WHERE id = ?`,
        ...values, ctx.user.id, timestamp, taskId);
    } else {
      run(`INSERT INTO tasks(id,month,employee_id,title,description,weight_pct,completion_pct,value_target,value_fact,calculation_type,value_unit,calc_mode,source_result,created_by,updated_by,created_at,updated_at,version)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`, taskId, month, record.id, ...values, ctx.user.id, ctx.user.id, timestamp, timestamp);
    }
    const updated = get('SELECT * FROM tasks WHERE id = ?', taskId);
    ctx.audit(previous ? 'TASK_UPDATED' : 'TASK_CREATED', 'task', taskId, {
      before: previous ? taskPayload(previous, record.employee_key) : null, after: taskPayload(updated, record.employee_key),
    },null,[org.brand_id,monthRecord.brand_id]);
    return { row: updated, changed: true };
  }

  function planTaskRows(ctx, month, employeeKey, rows) {
    const set = taskSet(ctx.user, month, employeeKey, true);
    const existing = new Map(set.rows.map(row => [row.id, row]));
    const updates = new Map();
    const additions = [];
    if (!Array.isArray(rows) || !rows.length) invalid('rows', 'Укажите задачи для сохранения.');
    for (const input of rows) {
      fields(input, ['task_key', 'row_version', ...taskFieldsAccepted]);
      if (input.task_key) {
        if (updates.has(input.task_key)) invalid('task_key', 'Ключ задачи в наборе повторяется.');
        const previous = existing.get(input.task_key);
        if (!previous) notFound();
        if (Number(input.row_version) !== previous.version) fail(412, 'PRECONDITION_FAILED', 'Задача изменилась. Загрузите актуальную версию.');
        updates.set(input.task_key, { previous, data: taskFields(input, previous) });
      } else {
        additions.push({ previous: null, data: taskFields(input, null) });
      }
    }
    const finalWeight = total([...set.rows.map(row => updates.get(row.id)?.data ?? row), ...additions.map(item => item.data)],set.rows);
    return { set, finalWeight, plan: [...updates.values(), ...additions] };
  }

  function applyTaskRows(ctx, month, employeeKey, rows) {
    return tx(() => {
      const { set, finalWeight, plan } = planTaskRows(ctx, month, employeeKey, rows);
      const stored = plan.map(change => storedTask(ctx, month, set, change.data, change.previous));
      const version = stored.some(item => item.changed) ? bumpTaskSet(month, set.record.id,set.monthRecord) : set.version;
      return {period_employee_version:version,...(set.canView?{total_weight_pct:finalWeight}:{}),updated:stored.map(item=>set.canView
        ? {...taskPayload(item.row,employeeKey),can_edit:true} : {task_key:item.row.id,row_version:item.row.version,employee_key:employeeKey,can_edit:true})};
    });
  }

  function validateTaskRows(ctx, month, employeeKey, rows) {
    return planTaskRows(ctx, month, employeeKey, rows).finalWeight;
  }

  function nestedTaskList(ctx) {
    const { params, user, query } = ctx;
    queryFields(query, ['q', 'missing_fact']);
    const missing = boolean(query.missing_fact, 'missing_fact');
    const set = taskSet(user, params.month, params.employee_key);
    const rows = set.snapshot ? set.rows.map(row=>({...row,can_edit:false})) : set.rows.map(row => ({...taskPayload(row, params.employee_key),can_edit:set.canEdit}));
    const filtered = rows.filter(row => search(row.title, query.q) && (missing === undefined || (row.completion_pct === null) === missing));
    return ctx.reply(api.page(sorted(filtered, query.ordering, ['title', 'weight_pct'], 'task_key'), query), 200,
      { ETag: etag(set.version) });
  }

  route('GET', monthsPath, nestedTaskList, {employee:true});
  route('POST', monthsPath, ctx => tx(() => {
    const { month, employee_key } = ctx.params;
    const set = taskSet(ctx.user, month, employee_key, true);
    requireMatch(set.version, ctx.match);
    fields(ctx.body,taskFieldsAccepted);
    const result = applyTaskRows(ctx, month, employee_key, [ctx.body]);
    const created = result.updated[0];
    return ctx.reply({ ...created, period_employee_version: result.period_employee_version, total_weight_pct: result.total_weight_pct },
      201, { ETag: etag(created.row_version) });
  }));

  route('PATCH', monthsPath, ctx => tx(() => {
    const { month, employee_key } = ctx.params;
    const set = taskSet(ctx.user, month, employee_key, true);
    requireMatch(set.version, ctx.match);
    fields(ctx.body, ['weights']);
    if (!Array.isArray(ctx.body.weights) || !ctx.body.weights.length) invalid('weights', 'Укажите список весов.');
    const rows = ctx.body.weights.map(input => {
      fields(input, ['task_key', 'weight_pct']);
      const previous = set.rows.find(row => row.id === input.task_key);
      if (!previous) notFound();
      return { task_key: input.task_key, weight_pct: input.weight_pct, row_version: previous.version };
    });
    const result = applyTaskRows(ctx, month, employee_key, rows);
    return ctx.reply(result, 200, { ETag: etag(result.period_employee_version) });
  }));

  const taskPath = `${monthsPath}:task_key/`;
  function getTask(ctx, write = false) {
    const { month, employee_key, task_key } = ctx.params;
    const set = taskSet(ctx.user, month, employee_key, write);
    const task = set.rows.find(row => (set.snapshot ? row.task_key : row.id) === task_key);
    if (!task) notFound();
    return { set, task };
  }

  route('GET', taskPath, ctx => {
    const { set, task } = getTask(ctx);
    const row = {...(set.snapshot ? task : taskPayload(task, ctx.params.employee_key)),can_edit:set.canEdit,
      ...(api.access.isEmployee(ctx.user)?{full_name:set.snapshot?.full_name??set.record.full_name}:{})};
    return ctx.reply(row, 200, { ETag: etag(row.row_version) });
  }, {employee:true});

  route('PATCH', taskPath, ctx => tx(() => {
    const { month, employee_key, task_key } = ctx.params;
    const { task } = getTask(ctx, true);
    requireMatch(task.version, ctx.match);
    fields(ctx.body,taskFieldsAccepted);
    const result = applyTaskRows(ctx, month, employee_key, [{ ...ctx.body, task_key, row_version: task.version }]);
    const updated = result.updated[0];
    return ctx.reply({ ...updated, period_employee_version: result.period_employee_version, total_weight_pct: result.total_weight_pct },
      200, { ETag: etag(updated.row_version) });
  }), {employee:true});

  route('DELETE', taskPath, ctx => tx(() => {
    const { month, employee_key } = ctx.params;
    const { set, task } = getTask(ctx, true);
    requireMatch(task.version, ctx.match);
    const timestamp = now();
    run('UPDATE tasks SET archived_at=?,updated_at=?,updated_by=?,version=version+1 WHERE id=?', timestamp, timestamp, ctx.user.id, task.id);
    bumpTaskSet(month, set.record.id,set.monthRecord);
    ctx.audit('TASK_ARCHIVED', 'task', task.id, { before: taskPayload(task, employee_key), archived_at: timestamp },null,[set.org.brand_id,set.monthRecord.brand_id]);
    return ctx.reply(null, 204);
  }));

  route('GET','/months/:month/upload-targets/',({user,params,query})=>{
    queryFields(query,['q']);
    const value=params.month;
    period(value);
    if (!api.access.hasUpload(user)) fail(403,'UPLOAD_FORBIDDEN','Загрузка и изменение задач недоступны.');
    const locks=new Set(api.periods.currentSnapshots(value).map(row=>row.employee_id));
    const states=new Map(api.periods.monthStates(value).map(row=>[row.brand_id,row]));
    const rows=all('SELECT * FROM employees ORDER BY employee_key,id').flatMap(record=>{
      if (locks.has(record.id)) return [];
      const attributed=orgForAssignment(monthAssignment(record.id,value));
      const current=assignmentAt(record.id);
      const org=orgForAssignment(current) ?? attributed;
      if (!attributed || states.get(attributed.brand_id)?.status!=='OPEN' || !taskEditability(user,org,attributed,record.id)) return [];
      const show=visible(user,org) && mayUseBrand(user,attributed.brand_id,'view');
      const position=show?positionForTeam(record,attributed.team_id,current):null;
      if (!search(record.employee_key,query.q) && !(show && (search(record.full_name,query.q)||search(position??'',query.q)))) return [];
      return [{employee_key:record.employee_key,full_name:show?record.full_name:null,position,org:show?org:null,
        is_self:record.id===user.employee_id,can_edit:true,period_employee_version:taskVersion(value,record.id)}];
    });
    return api.page(rows,query);
  });

  function ownTaskMonths(user,query) {
    queryFields(query, ['year','status']);
    if (query.year && !/^\d{4}$/.test(query.year)) invalid('year','Укажите год в формате ГГГГ.');
    if (query.status && !['OPEN','LOCKED'].includes(query.status)) invalid('status','Неизвестное состояние периода.');
    if (query.ordering && !['month','-month'].includes(query.ordering)) invalid('ordering','Недопустимое поле сортировки.');
    const order=query.ordering==='month'?'ASC':'DESC';
    const months=all(`SELECT DISTINCT month FROM tasks WHERE employee_id=? AND archived_at IS NULL ORDER BY month ${order}`,user.employee_id);
    const rows=months.flatMap(({month})=>{
      const snapshot=api.periods.currentSnapshots(month,user.employee_id)[0];
      const org=snapshot?.org ?? orgForAssignment(monthAssignment(user.employee_id,month));
      const state=org && api.periods.brandMonth(month,org.brand_id);
      if (!state || state.status==='LOCKED' && !snapshot) return [];
      if (query.year && !month.startsWith(query.year+'-') || query.status && query.status!==state.status) return [];
      return [{month,status:state.status,publication_version:snapshot?.publication_version??null}];
    });
    return api.page(rows,query);
  }

  route('GET', '/tasks/', ({ user, query }) => {
    queryFields(query, ['month', 'employee_key', 'brand_id', 'department_id', 'team_id', 'category', 'q', 'missing_fact', 'readiness', 'publication_version', 'include_employee_totals']);
    const month = period(query.month);
    const missing = boolean(query.missing_fact, 'missing_fact');
    const includeTotals = boolean(query.include_employee_totals, 'include_employee_totals');
    const selfOnly=api.access.isEmployee(user);
    if (query.category && !['BUSINESS', 'SUPPORT'].includes(query.category)) invalid('category', 'Неизвестная категория.');
    if (query.readiness && !['MISSING', 'COMPLETE'].includes(query.readiness)) invalid('readiness', 'Неизвестное состояние заполнения.');
    let archived=false, snapshots;
    if (query.publication_version !== undefined) {
      if (!api.access.isStaff(user)) notFound();
      const requestedVersion = Number(query.publication_version);
      if (!/^\d+$/.test(query.publication_version) || !Number.isSafeInteger(requestedVersion) || requestedVersion < 1) {
        invalid('publication_version', 'Укажите положительный номер выпуска.');
      }
      const release=get('SELECT id,brand_id FROM month_publications WHERE month=? AND version=?',month.month,requestedVersion);
      if (!release || release.brand_id && (!mayUseBrand(user,release.brand_id,'view') || query.brand_id && query.brand_id!==release.brand_id)) notFound();
      snapshots=all('SELECT payload FROM month_results WHERE publication_id=?',release.id).map(row=>JSON.parse(row.payload));
      archived=true;
    } else snapshots=currentTaskSnapshots(user,month.month);
    const rows=snapshots.filter(snapshot=>taskVisible(user,snapshot.org,snapshot.employee_id))
      .flatMap(snapshot=>snapshot.tasks.map(task=>({...task,employee_id:snapshot.employee_id,full_name:snapshot.full_name,position:snapshot.position??null,org:snapshot.org,
        category:snapshot.category,period_employee_version:snapshot.period_employee_version,can_edit:false,
        month_status:'LOCKED',publication_version:snapshot.publication_version})));
    if (!archived) {
      for (const {record,attributed,current,org,category} of visibleWorkingTaskEmployees(user,month.month,snapshots)) {
        const position=positionForTeam(record,attributed.team_id,current);
        rows.push(...activeTasks(month.month, record.id).map(task => ({ ...taskPayload(task, record.employee_key), employee_id: record.id, full_name: record.full_name, position,
          org, category, period_employee_version: taskVersion(month.month, record.id),
          can_edit:taskEditability(user,org,attributed,record.id),month_status:'OPEN',publication_version:null })));
      }
    }
    let showMissing = missing;
    if (query.readiness) showMissing = query.readiness === 'MISSING';
    const filtered = rows.filter(row => orgFilter(row, query) && (!query.employee_key || row.employee_key === query.employee_key)
      && (search(row.title, query.q) || search(row.full_name, query.q) || search(row.employee_key, query.q) || search(row.position??'',query.q))
      && (showMissing === undefined || (row.completion_pct === null) === showMissing));
    const page = api.page(sorted(filtered, query.ordering, ['title', 'weight_pct', 'full_name', 'updated_at'], 'task_key'), query);
    if (includeTotals && page.results.length) {
      const reportRows = selfOnly ? [api.reports.monthlyEmployee(user,month.month,page.results[0].employee_key)] :
        archived ? snapshots : api.reports.monthly(user, month.month).rows;
      const totals = new Map(reportRows.map(({employee_id,total_weight_pct,kpi_pct})=>[employee_id,{total_weight_pct,kpi_pct}]));
      for (const task of page.results) task.employee_totals = totals.get(task.employee_id) ?? null;
    }
    return page;
  }, {employee:true});

  api.domain={assignmentAt,monthAssignment,orgForAssignment,visible,taskPayload,taskVersion,taskMeasurements,normalizeTaskFields:taskFields,validateTaskRows,applyTaskRows,
    getTaskImportContext,staffImportContext,taskEditability,mayUseBrand,ownTaskMonths,employeePayload,employeeScopeChanged,archivedTaskRecovery,reserveEmployeeNumber};
}
