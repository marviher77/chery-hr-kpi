import { KPI_SCALE, TASK_SCORING_REVISION, hundredths, importedTaskResult, percentage as percent, taskContribution } from './public/task-math.js';
import { QUARTER_GOALS } from './quarter-goals.mjs';

const MONTH = /^(?!0000)\d{4}-(?:0[1-9]|1[0-2])$/;
const QUARTER = /^(?!0000)\d{4}-Q[1-4]$/;
const YEAR = /^(?!0000)\d{4}$/;
const HR = { hr: true };
const FORMULA = '1.1';
const MONTHLY_LEGACY = 'MONTHLY_LEGACY';
const MONTH_UNITS = KPI_SCALE / 100n;
const QUARTER_UNITS = 3n * MONTH_UNITS;
const MONTH_FILTERS = ['brand_id', 'department_id', 'team_id', 'category', 'readiness', 'q'];
const QUARTER_FILTERS = ['brand_id', 'department_id', 'team_id', 'category', 'q'];
const QUARTER_ORDERINGS = ['full_name', 'kpi_pct', 'bonus_pct', 'accrued_bonus_pct', 'coefficient_pct', 'final_bonus_pct'];
const collator = new Intl.Collator('ru', { sensitivity: 'base', numeric: false });

export const periodQuarter = month => `${month.slice(0, 4)}-Q${Math.ceil(Number(month.slice(5)) / 3)}`;

function quarterMonths(quarter) {
  const first = Number(quarter.slice(-1)) * 3 - 2;
  return [first, first + 1, first + 2].map(month => `${quarter.slice(0, 4)}-${String(month).padStart(2, '0')}`);
}

function monthBounds(month) {
  const start = `${month}-01`;
  const date = new Date(`${start}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + 1);
  const next = month === '9999-12' ? '9999-12-32' : date.toISOString().slice(0, 10);
  date.setUTCDate(0);
  return [start, next, date.toISOString().slice(0, 10)];
}

function previousDay(value) {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function publicRow({ kpi_raw_units, goal_raw_units, ...row }) {
  return {...row,position:row.position??null};
}

function rawUnits(row, unitsPerHundredth = MONTH_UNITS) {
  if (!row || row.kpi_pct === null) return 0n;
  if (row.kpi_raw_units == null) return hundredths(row.kpi_pct) * unitsPerHundredth;
  return BigInt(row.kpi_raw_units) * (row.calc_version === FORMULA ? 1n : KPI_SCALE / 1_000_000n);
}

function sortRows(rows, ordering = 'full_name') {
  const field = ordering.replace(/^-/, '');
  const direction = ordering.startsWith('-') ? -1 : 1;
  return rows.sort((left, right) => {
    const a = left[field];
    const b = right[field];
    let comparison;
    if (field === 'full_name') comparison = collator.compare(a, b);
    else if (a === null || b === null) comparison = a === b ? 0 : a === null ? direction : -direction;
    else {
      const x = hundredths(a), y = hundredths(b);
      comparison = x > y ? 1 : x < y ? -1 : 0;
    }
    return comparison * direction || collator.compare(left.employee_key, right.employee_key) || left.employee_key.localeCompare(right.employee_key);
  });
}

function filterRows(rows, query, filters) {
  const term = query.q?.trim().toLocaleLowerCase('ru');
  return rows.filter(row => filters.every(key => {
    if (!query[key]) return true;
    if (key === 'q') return !term || `${row.employee_key} ${row.full_name} ${row.position??''}`.toLocaleLowerCase('ru').includes(term);
    if (key === 'readiness' && query[key] === 'WEIGHT') return row.total_weight_pct !== '100.00';
    if (key === 'readiness' && query[key] === 'MISSING_FACT') return row.missing_fact_count > 0;
    return (row.org?.[key] ?? row[key]) === query[key];
  }));
}

function counters(rows) {
  const eligible_count = rows.length;
  const ready_count = rows.filter(row => row.readiness === 'READY').length;
  const invalid_weight_count = rows.filter(row => row.total_weight_pct !== '100.00').length;
  const missing_fact_count = rows.filter(row => row.missing_fact_count > 0).length;
  return { eligible_count, ready_count, blocker_count: eligible_count - ready_count, invalid_weight_count, missing_fact_count };
}

function averages(rows, unitsPerHundredth) {
  const available=rows.filter(row=>row.kpi_pct!==null);
  if (!available.length) return {avg_kpi_pct:null,avg_bonus_pct:null};
  let kpi=0n, bonus=0n;
  for (const row of available) {
    const units=rawUnits(row,unitsPerHundredth);
    kpi+=units;
    bonus+=units*hundredths(row.bonus_rate_pct);
  }
  const base=BigInt(available.length)*unitsPerHundredth;
  return {avg_kpi_pct:percent(kpi,base),avg_bonus_pct:percent(bonus,base*10_000n)};
}

function averagePercent(rows, field) {
  const values=rows.map(row=>row[field]).filter(value=>value!=null);
  return values.length?percent(values.reduce((sum,value)=>sum+hundredths(value),0n),BigInt(values.length)):null;
}

function quarterlyBonus(row, saved = null) {
  if (row.excel_result && !saved) return {...row,coefficient_version:row.coefficient_version??1};
  const accrued=row.accrued_bonus_pct??row.bonus_pct??null;
  const coefficient=saved?.coefficient_pct??row.coefficient_pct??'100.00';
  let final=null;
  if (accrued!==null) {
    if (!saved&&row.final_bonus_pct!=null) final=row.final_bonus_pct;
    else if (row.calculation_source===QUARTER_GOALS) {
      final=percent(rawUnits(row,QUARTER_UNITS)*hundredths(row.bonus_rate_pct)*hundredths(coefficient),3n*KPI_SCALE*1_000_000n);
    } else final=percent(hundredths(accrued)*hundredths(coefficient),10_000n);
  }
  return {
    ...row,
    accrued_bonus_pct:accrued,
    coefficient_pct:coefficient,
    coefficient_version:saved?.version??row.coefficient_version??1,
    final_bonus_pct:final,
  };
}

export function reports(api) {
  const org = api.domain.orgForAssignment;
  const visible = api.access.canView;
  const periods = api.periods;
  const getMonth = month => api.get('SELECT * FROM months WHERE month=?', month);
  const getQuarter = quarter => api.get('SELECT * FROM quarters WHERE quarter=?', quarter);
  const byVersion = (kind, period, version) => api.get(`SELECT * FROM ${kind}_publications WHERE ${kind}=? AND version=?`, period, version);
  const publication = (kind, id) => id ? api.get(`SELECT * FROM ${kind}_publications WHERE id=?`, id) : null;
  const savedRows = (kind, id) => api.all(`SELECT payload FROM ${kind}_results WHERE publication_id=?`, id).map(row => JSON.parse(row.payload));
  function readinessTag(state, rows) {
    const hasRankTasks=state.status==='OPEN' && (rows || api.get(`SELECT 1 FROM tasks
      WHERE month=? AND calculation_type='TOP_RANK' AND archived_at IS NULL LIMIT 1`,state.month));
    const rankDraft=hasRankTasks && (rows??currentMonthRows(state.month)).some(row=>
      row.status==='OPEN' && row.org.brand_id===state.brand_id && row.tasks.some(task=>task.calculation_type==='TOP_RANK'));
    const scoring=rankDraft?`:task-scoring:${TASK_SCORING_REVISION}`:'';
    return api.etag(`month:${state.month}:${state.brand_id}:v${state.version}:s${api.brandScopeVersion(state.brand_id)}${scoring}`);
  }

  function requirePeriod(kind, value) {
    const month = kind === 'month';
    if (typeof value !== 'string' || !(month ? MONTH : QUARTER).test(value)) {
      api.fail(400, 'INVALID_PERIOD', month ? 'Укажите месяц в формате ГГГГ-ММ.' : 'Укажите квартал в формате ГГГГ-Q1…ГГГГ-Q4.');
    }
    const row = month ? getMonth(value) : getQuarter(value);
    if (!row) api.fail(404, 'PERIOD_NOT_FOUND', month ? 'Месяц не найден.' : 'Квартал не найден.');
    return row;
  }

  function validateQuery(query, fields, orderings) {
    for (const key of Object.keys(query)) {
      if (!['page', 'page_size', 'path', 'ordering', ...fields].includes(key)) api.fail(400, 'INVALID_FILTER', `Неизвестный фильтр: ${key}.`);
    }
    if (query.ordering && !orderings.includes(query.ordering.replace(/^-/, ''))) api.fail(400, 'INVALID_ORDERING', 'Недопустимая сортировка.');
    if (query.category && !['BUSINESS', 'SUPPORT'].includes(query.category)) api.fail(400, 'INVALID_CATEGORY', 'Неизвестная категория сотрудника.');
    if (query.readiness && !['READY', 'INCOMPLETE', 'WEIGHT', 'MISSING_FACT'].includes(query.readiness)) api.fail(400, 'INVALID_READINESS', 'Неизвестное состояние готовности.');
  }

  function requestedPublication(kind, user, value, requested, brands) {
    if (requested === undefined) return null;
    if (!api.access.isStaff(user)) api.fail(403, 'FORBIDDEN', 'История публикаций доступна HR и администратору.');
    if (!/^\d+$/.test(requested) || !Number.isSafeInteger(Number(requested)) || Number(requested) < 1) api.fail(400, 'INVALID_PUBLICATION_VERSION', 'Укажите номер опубликованной версии.');
    const record = byVersion(kind, value, Number(requested));
    if (!record || !brands.length || (record.brand_id && !brands.includes(record.brand_id))) api.fail(404, 'PUBLICATION_NOT_FOUND', 'Опубликованная версия не найдена.');
    return record;
  }

  function workingRows(month, employee = null) {
    const [start, next, lastDay] = monthBounds(month);
    const today = api.today();
    const assignments = api.all(`SELECT a.*, e.employee_key, e.full_name,
      CASE WHEN staff.team_id IS NULL OR staff.team_id=a.team_id THEN e.position END AS position,
      area.team_code,area.team_name,area.department_id,area.department_code,area.department_name,
      area.brand_id,area.brand_code,area.brand_name,
      COALESCE(p.version,1) AS period_employee_version, source.payload AS excel_baseline
      FROM assignments a
      JOIN employees e ON e.id=a.employee_id
      JOIN assignment_organization area ON area.team_id=a.team_id
      LEFT JOIN period_employees p ON p.employee_id=a.employee_id AND p.month=?
      LEFT JOIN excel_kpi_baselines source ON source.employee_id=a.employee_id AND source.period=?
      LEFT JOIN assignments staff ON staff.id=(SELECT id FROM assignments WHERE employee_id=e.id AND effective_from<=? ORDER BY effective_from DESC LIMIT 1)
      WHERE a.effective_from < ? AND (a.effective_to IS NULL OR a.effective_to > ?)${employee ? ' AND a.employee_id=?' : ''}
      ORDER BY a.employee_id, a.effective_from DESC`, month, month, today, next, start, ...(employee ? [employee] : []));
    const tasks = new Map();
    const activeTasks = api.all(`SELECT * FROM tasks WHERE month=? AND archived_at IS NULL${employee ? ' AND employee_id=?' : ''} ORDER BY title,id`, month, ...(employee ? [employee] : []));
    for (const item of activeTasks) {
      if (!tasks.has(item.employee_id)) tasks.set(item.employee_id, []);
      tasks.get(item.employee_id).push(item);
    }
    const rows = new Map();
    for (const item of assignments) {
      if (rows.has(item.employee_id)) continue;
      const active = tasks.get(item.employee_id) ?? [];
      const weight = active.reduce((sum, task) => sum + hundredths(task.weight_pct), 0n);
      const contributions=active.map(taskContribution);
      const source=item.excel_baseline?JSON.parse(item.excel_baseline):null;
      const excel_result=Boolean(source && active.length===source.task_count && active.every(task=>importedTaskResult(task)?.active));
      const kpi=excel_result?hundredths(source.kpi_pct??'0.00')*MONTH_UNITS:contributions.reduce((sum,amount)=>sum+(amount??0n),0n);
      const kpi_pct=excel_result?source.kpi_pct:percent(kpi,MONTH_UNITS);
      const missing = contributions.filter(amount => amount===null).length;
      const issues = [];
      if (!active.length) issues.push('NO_PLAN');
      if (active.length && weight !== 10_000n) issues.push('WEIGHT_TOTAL_INVALID');
      if (missing) issues.push('MISSING_COMPLETION');
      const rate = item.category === 'BUSINESS' ? 20 : 10;
      const area = Object.fromEntries(['brand', 'department', 'team'].flatMap(level => ['id', 'code', 'name'].map(field => [`${level}_${field}`, item[`${level}_${field}`]])));
      rows.set(item.employee_id, {
        month, status: 'OPEN', employee_id: item.employee_id, employee_key: item.employee_key, full_name: item.full_name, position:item.position,
        org: area, brand_id: area.brand_id, department_id: area.department_id, team_id: area.team_id,
        category: item.category, attribution_date: item.effective_to && item.effective_to <= lastDay ? previousDay(item.effective_to) : lastDay,
        readiness: issues.length ? 'INCOMPLETE' : 'READY', total_weight_pct: percent(weight),
        kpi_raw_units: String(kpi), kpi_pct, bonus_rate_pct: `${rate}.00`, bonus_pct:kpi_pct==null?null:percent(kpi*BigInt(rate),KPI_SCALE),
        ...(source?{excel_result,excel_kpi_pct:source.kpi_pct}:{}),
        period_employee_version: item.period_employee_version, active_task_count: active.length, missing_fact_count: missing,
        issues, tasks: active.map(task => api.domain.taskPayload(task, item.employee_key)), calc_version: FORMULA, publication_version: null,
      });
    }
    return [...rows.values()];
  }

  function selectedBrands(user, requested, viewOnly = false, historical = false) {
    const archives=historical&&api.access.isAdmin(user)?api.all(`SELECT a.id FROM archived_report_brands a
      WHERE NOT EXISTS (SELECT 1 FROM brands b WHERE b.id=a.id)`).map(row=>row.id):[];
    if (requested && archives.includes(requested)) return [requested];
    const selected = periods.selectBrand(user, requested, { required:false });
    const viewing = viewOnly && api.access.isManager(user) ? new Set(api.access.effectiveScopes(user,'view').map(scope=>scope.brand_id)) : null;
    const result = periods.availableBrands(user).map(row=>row.brand_id).filter(brand=>(!selected || selected===brand)&&(!viewing || viewing.has(brand)));
    if (requested && !result.length) api.fail(404,'NOT_FOUND','Бренд недоступен.');
    return selected?result:[...result,...archives];
  }

  function maySeeMonth(user, row) {
    if (api.access.isEmployee(user)) return api.access.ownsEmployee(user,row.employee_id);
    if (!visible(user,row.org)) return false;
    if (row.status==='LOCKED' || api.access.isStaff(user)) return true;
    return visible(user, org(api.domain.assignmentAt(row.employee_id,api.today())) ?? row.org);
  }

  function maySeeQuarter(user, row) {
    return visible(user,row.org) && (row.calculation_source===QUARTER_GOALS||
      row.months.every(month=>month.state==='OUT_OF_EMPLOYMENT'||maySeeMonth(user,month)));
  }

  function mayEditCoefficient(user, row) {
    return api.access.isStaff(user) && row.status==='PROVISIONAL' && maySeeQuarter(user,row);
  }

  function onePerEmployee(rows) {
    const selected = new Map();
    for (const row of rows) {
      const prior=selected.get(row.employee_id);
      if (!prior || (row.attribution_date??'')>(prior.attribution_date??'') ||
        (row.attribution_date??'')===(prior.attribution_date??'') && (row.publication_version??0)>(prior.publication_version??0)) selected.set(row.employee_id,row);
    }
    return selected;
  }

  function currentMonthRows(month, employee = null, includeArchivedBrands = false) {
    const snapshots=onePerEmployee(periods.currentSnapshots(month,employee,includeArchivedBrands));
    const states=new Map(periods.monthStates(month).map(state=>[state.brand_id,state.status]));
    const live=workingRows(month,employee).filter(row=>!snapshots.has(row.employee_id) && states.get(row.org.brand_id)==='OPEN');
    return [...snapshots.values(),...live];
  }

  function monthRow(user,row) {
    const actual=org(api.domain.assignmentAt(row.employee_id,api.today())) ?? row.org;
    return {...publicRow(row),can_edit:row.status==='OPEN'&&api.domain.taskEditability(user,actual,row.org,row.employee_id)};
  }

  function quarterStates(value, brands = null) {
    return api.all('SELECT id AS brand_id,name AS brand_name,code AS brand_code FROM brands ORDER BY code,id')
      .filter(row=>brands===null || brands.includes(row.brand_id)).map(brand=>{
        const id=periods.quarterRelease(value,brand.brand_id);
        return {...brand,status:id?'FINAL':'PROVISIONAL',current_publication_id:id??null,publication_version:publication('quarter',id)?.version??null};
      });
  }

  function periodStatus(kind,states) {
    const complete=kind==='month'?'LOCKED':'FINAL', incomplete=kind==='month'?'OPEN':'PROVISIONAL';
    if (states.length && states.every(state=>state.status===complete)) return complete;
    return kind==='month' && states.some(state=>state.status===complete) ? 'PARTIAL' : incomplete;
  }

  function sharedPublication(kind,states) {
    const ids=new Set(states.map(state=>state.current_publication_id));
    return ids.size===1 ? publication(kind,ids.values().next().value) : null;
  }

  function releaseMetadata(kind,release,states) {
    const current=release ?? sharedPublication(kind,states);
    return {
      status:release?(kind==='month'?'LOCKED':'FINAL'):periodStatus(kind,states),as_of:current?.created_at??api.now(),
      publication_id:current?.id??null,publication_version:current?.version??null,calc_version:current&&!current.brand_id?'1.0':FORMULA,
    };
  }

  function monthly(user, value, query = {}) {
    validateQuery(query,[...MONTH_FILTERS,'month','publication_version'],['full_name','kpi_pct','bonus_pct']);
    requirePeriod('month',value);
    const brands=selectedBrands(user,query.brand_id,true,query.publication_version!==undefined);
    const release=requestedPublication('month',user,value,query.publication_version,brands);
    const eligible=(release?savedRows('month',release.id):currentMonthRows(value)).filter(row=>brands.includes(row.org?.brand_id)&&maySeeMonth(user,row));
    const filtered=sortRows(filterRows(eligible,query,MONTH_FILTERS),query.ordering);
    const summary={...counters(filtered),...averages(filtered,MONTH_UNITS)};
    const states=periods.monthStates(value,brands);
    const brand_summary=states.map(state=>({...state,...counters(filtered.filter(row=>row.org.brand_id===state.brand_id))}));
    return {period:value,month:value,...releaseMetadata('month',release,states),summary,counters:summary,brand_summary,rows:filtered.map(row=>monthRow(user,row))};
  }

  function monthlyEmployee(user, month, key) {
    requirePeriod('month',month);
    const employee=api.get('SELECT id FROM employees WHERE employee_key=?',key);
    const row=employee?currentMonthRows(month,employee.id)[0]:periods.currentSnapshots(month).find(snapshot=>snapshot.employee_key===key);
    if (!row || !maySeeMonth(user,row)) api.fail(404,'EMPLOYEE_NOT_FOUND','Сотрудник периода не найден.');
    return monthRow(user,row);
  }

  function buildQuarter(value) {
    const months=quarterMonths(value).map(month=>({month,rows:onePerEmployee(currentMonthRows(month,null,true)),states:new Map(periods.monthStates(month).map(state=>[state.brand_id,state]))}));
    const coefficients=new Map(api.all('SELECT employee_id,coefficient_pct,version FROM quarter_coefficients WHERE quarter=?',value).map(row=>[row.employee_id,row]));
    const baselines=new Map(api.all('SELECT employee_id,payload FROM excel_kpi_baselines WHERE period=?',value).map(row=>[row.employee_id,JSON.parse(row.payload)]));
    return api.quarterGoals.calculationRows(value).map(({goal_raw_units,...goals})=>{
      const source=baselines.get(goals.employee_id);
      const rate=source?.bonus_rate_pct??'20.00';
      const raw=BigInt(goal_raw_units);
      const monthRows=months.map(({month,rows,states})=>{
        const row=rows.get(goals.employee_id);
        if (!row) {
          const state=states.get(goals.org.brand_id);
          return {month,state:'OUT_OF_EMPLOYMENT',kpi_pct:null,publication_id:state?.current_publication_id??null,publication_version:state?.publication_version??null};
        }
        const state=row.status==='LOCKED'?'LOCKED':row.readiness==='READY'?'CURRENT':'INCOMPLETE';
        return {...publicRow(row),state,...(state==='INCOMPLETE'&&!row.excel_result?{kpi_pct:null,bonus_pct:null}:{})};
      });
      return quarterlyBonus({...goals,months:monthRows,kpi_raw_units:String(3n*raw),bonus_rate_pct:rate,
        bonus_pct:goals.kpi_pct===null?null:percent(raw*hundredths(rate),KPI_SCALE*100n),
        status:'PROVISIONAL',publication_version:null,calc_version:FORMULA,calculation_source:QUARTER_GOALS,
        ...(source?{excel_kpi_pct:source.kpi_pct,coefficient_pct:source.coefficient_pct}:{}),
      },coefficients.get(goals.employee_id));
    });
  }

  function quarterRow(user,row) {
    const calculation_source=row.calculation_source??MONTHLY_LEGACY;
    return {...publicRow(row),calculation_source,
      ...(calculation_source===QUARTER_GOALS?{months:row.months.map(month=>
        month.state==='OUT_OF_EMPLOYMENT'||maySeeMonth(user,month)?month:{month:month.month,state:'UNAVAILABLE',kpi_pct:null})}:{}),
    };
  }

  function currentQuarterRows(value,states) {
    const active=new Map(states.map(state=>[state.brand_id,state.current_publication_id]));
    const ids=[...new Set(active.values())].filter(Boolean);
    const snapshots=onePerEmployee(ids.flatMap(id=>savedRows('quarter',id).filter(row=>active.get(row.org?.brand_id)===id)));
    const live=buildQuarter(value).filter(row=>!snapshots.has(row.employee_id)&&!active.get(row.org.brand_id));
    return [...snapshots.values(),...live];
  }

  function quarterly(user, value, query = {}) {
    validateQuery(query,[...QUARTER_FILTERS,'quarter','publication_version'],QUARTER_ORDERINGS);
    requirePeriod('quarter',value);
    const brands=selectedBrands(user,query.brand_id,true,query.publication_version!==undefined);
    const release=requestedPublication('quarter',user,value,query.publication_version,brands);
    const states=quarterStates(value,brands);
    const eligible=(release?savedRows('quarter',release.id):currentQuarterRows(value,quarterStates(value)))
      .filter(row=>brands.includes(row.org?.brand_id) && maySeeQuarter(user,row))
      .map(row=>quarterlyBonus(row));
    const filtered=sortRows(filterRows(eligible,query,QUARTER_FILTERS),query.ordering);
    const ready_count=filtered.filter(row=>row.kpi_pct!==null).length;
    const summary={eligible_count:filtered.length,ready_count,blocker_count:filtered.length-ready_count,...averages(filtered,QUARTER_UNITS),
      avg_accrued_bonus_pct:averagePercent(filtered,'accrued_bonus_pct'),avg_final_bonus_pct:averagePercent(filtered,'final_bonus_pct')};
    return {period:value,quarter:value,...releaseMetadata('quarter',release,states),summary,counters:summary,
      rows:filtered.map(row=>({...quarterRow(user,row),can_edit_coefficient:!release&&mayEditCoefficient(user,row)}))};
  }

  function changeCoefficient(ctx) {
    const {quarter,employee_key}=ctx.params;
    requirePeriod('quarter',quarter);
    const row=currentQuarterRows(quarter,quarterStates(quarter)).find(candidate=>candidate.employee_key===employee_key);
    if (!row || !maySeeQuarter(ctx.user,row)) api.fail(404,'EMPLOYEE_NOT_FOUND','Сотрудник периода не найден.');
    if (!mayEditCoefficient(ctx.user,row)) api.fail(409,'QUARTER_FINAL','Квартал опубликован. Переоткройте квартал, чтобы изменить коэффициент.');
    const previous=quarterlyBonus(row);
    api.requireMatch(previous.coefficient_version,ctx.match);
    const {coefficient_pct,reason}=ctx.body;
    const value=typeof coefficient_pct==='number'||typeof coefficient_pct==='string'?String(coefficient_pct).trim().replace(',','.'):'';
    if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(value)||hundredths(value)>12_000n) {
      api.fail(400,'INVALID_COEFFICIENT','Введите коэффициент от 0% до 120% с точностью до двух знаков.');
    }
    if (typeof reason!=='string'||!reason.trim()||reason.trim().length>500) {
      api.fail(400,'COEFFICIENT_REASON_REQUIRED','Укажите причину изменения коэффициента длиной до 500 символов.');
    }
    const next={coefficient_pct:percent(hundredths(value)),version:previous.coefficient_version+1};
    const storedReason=reason.trim();
    api.run(`INSERT INTO quarter_coefficients(quarter,employee_id,coefficient_pct,version,updated_at,updated_by,reason)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(quarter,employee_id) DO UPDATE SET
      coefficient_pct=excluded.coefficient_pct,version=excluded.version,updated_at=excluded.updated_at,
      updated_by=excluded.updated_by,reason=excluded.reason`,quarter,row.employee_id,next.coefficient_pct,next.version,api.now(),ctx.user.id,storedReason);
    ctx.audit('QUARTER_COEFFICIENT_CHANGED','quarter_coefficient',row.employee_id,{quarter,brand_id:row.org.brand_id,
      coefficient_pct:{from:previous.coefficient_pct,to:next.coefficient_pct}},storedReason,
      [row.org.brand_id,...(row.calculation_source===QUARTER_GOALS?[]:row.months.map(month=>month.org?.brand_id))]);
    return ctx.reply({...quarterRow(ctx.user,quarterlyBonus({...row,excel_result:false},next)),can_edit_coefficient:true},200,{ETag:api.etag(next.version)});
  }

  function scopedMonth(value, brand, user) {
    requirePeriod('month',value);
    return periods.brandMonth(value,periods.selectBrand(user,brand));
  }

  function readiness(value,brand,user) {
    const state=scopedMonth(value,brand,user);
    const rows=currentMonthRows(value).filter(row=>row.org.brand_id===state.brand_id && maySeeMonth(user,row));
    const summary=counters(rows);
    return {...state,...summary,brand_summary:[{...state,...summary}], rows:rows.map(row=>monthRow(user,row)),etag:readinessTag(state,rows)};
  }

  function nextVersion(kind,value) {
    return api.get(`SELECT COALESCE(MAX(version),0)+1 AS version FROM ${kind}_publications WHERE ${kind}=?`,value).version;
  }

  function quarterReadiness(quarter, requestedBrand, user) {
    requirePeriod('quarter',quarter);
    const brand_id=periods.selectBrand(user,requestedBrand);
    const release=publication('quarter',periods.quarterRelease(quarter,brand_id));
    const source=quarterMonths(quarter).map(month=>periods.brandMonth(month,brand_id)??{month,status:'NOT_CREATED'});
    const months=source.map(({month,status,publication_version=null})=>({month,status,publication_version}));
    const rows=(release?savedRows('quarter',release.id):currentQuarterRows(quarter,quarterStates(quarter)))
      .filter(row=>row.org.brand_id===brand_id).sort((a,b)=>a.employee_id.localeCompare(b.employee_id));
    const blockers=release?[]:rows.filter(row=>row.readiness!=='READY');
    const calculation_source=release?(rows[0]?.calculation_source??MONTHLY_LEGACY):QUARTER_GOALS;
    const latest=api.get('SELECT MAX(version) AS version FROM quarter_publications WHERE quarter=? AND (brand_id=? OR brand_id IS NULL)',quarter,brand_id).version;
    const etag=api.etag('quarter:'+api.hash(JSON.stringify([quarter,brand_id,release?.id,latest,rows.map(({months,...row})=>row)])));
    const summary={quarter,brand_id,status:release?'FINAL':'PROVISIONAL',publication_id:release?.id??null,publication_version:release?.version??null,
      calculation_source,can_close:!release&&!!rows.length&&!blockers.length,months,
      eligible_count:rows.length,ready_count:rows.length-blockers.length,blocker_count:blockers.length,
      blockers:blockers.map(({employee_key,full_name,total_weight_pct,missing_fact_count,goal_issues})=>
        ({employee_key,full_name,total_weight_pct,missing_fact_count,goal_issues})),etag};
    return { summary, rows };
  }

  function invalidateQuarters(value,source) {
    const global=getQuarter(value)?.current_publication_id;
    const depends=id=>{
      const release=publication('quarter',id);
      return !!release && JSON.parse(release.months).some(link=>link.month===source.month && link.publication_id===source.current_publication_id && (!link.brand_id||link.brand_id===source.brand_id));
    };
    for (const state of quarterStates(value)) {
      if (state.current_publication_id && state.current_publication_id!==global && depends(state.current_publication_id)) periods.setQuarterRelease(value,state.brand_id,null);
    }
    if (global && depends(global)) api.run('UPDATE quarters SET current_publication_id=NULL,version=version+1 WHERE quarter=?',value);
  }

  function listPeriods(kind,user,query) {
    const fields=kind==='month'?['OPEN','LOCKED','PARTIAL']:['PROVISIONAL','FINAL'];
    validateQuery(query,['year','status','brand_id'],[kind]);
    if (query.year&&!YEAR.test(query.year)) api.fail(400,'INVALID_YEAR','Укажите год в формате ГГГГ.');
    if (query.status&&!fields.includes(query.status)) api.fail(400,'INVALID_PERIOD_STATUS','Неизвестное состояние периода.');
    const brands=selectedBrands(user,query.brand_id);
    const order=query.ordering===kind?'ASC':'DESC';
    const records=api.all(`SELECT * FROM ${kind}s ORDER BY ${kind} ${order}`).map(row=>{
      const value=row[kind];
      const states=kind==='month'?periods.monthStates(value,brands):quarterStates(value,brands);
      const current=sharedPublication(kind,states);
      return {[kind]:value,status:periodStatus(kind,states),version:kind==='month'?Math.max(1,...states.map(state=>state.version)):row.version,
        publication_id:current?.id??null,publication_version:current?.version??null,brands:states,
        ...(kind==='month'?{quarter:periodQuarter(value)}:{months:quarterMonths(value)})};
    });
    return api.page(records.filter(row=>(!query.year||row[kind].startsWith(`${query.year}-`))&&(!query.status||row.status===query.status)),query);
  }

  function listPublications(kind,value,user,query) {
    validateQuery(query,['brand_id'],['version','published_at']);
    requirePeriod(kind,value);
    const brands=selectedBrands(user,query.brand_id,false,true);
    const archived=api.access.isAdmin(user)&&query.brand_id&&!api.get('SELECT id FROM brands WHERE id=?',query.brand_id);
    const mayIdentify=api.access.assignedBrands(user);
    const states=kind==='month'?periods.monthStates(value,brands):quarterStates(value,brands);
    const current=new Set(states.map(state=>state.current_publication_id));
    const order=['version','published_at'].includes(query.ordering)?'ASC':'DESC';
    const records=api.all(`SELECT * FROM ${kind}_publications WHERE ${kind}=? ORDER BY version ${order}`,value)
      .filter(record=>brands.length&&(record.brand_id?brands.includes(record.brand_id):!archived ||
        api.get(`SELECT 1 FROM ${kind}_results WHERE publication_id=? AND json_extract(payload,'$.org.brand_id')=? LIMIT 1`,record.id,query.brand_id))).map(record=>({
        ...record,
        ...(kind==='quarter'?{months:JSON.parse(record.months).filter(link=>mayIdentify===null||link.brand_id&&mayIdentify.includes(link.brand_id))}:{}),
        ...(kind==='month'&&mayIdentify!==null&&!record.brand_id?{approval_reference:null,approval_export_id:null,source_etag:null}:{}),
        published_at:record.created_at,publication_version:record.version,calc_version:record.brand_id?FORMULA:'1.0',is_current:current.has(record.id),
      }));
    return api.page(records,query);
  }

  const paged=(report,query)=>{
    const {rows,...meta}=report;
    return {...meta,...api.page(rows,query)};
  };

  api.reports={monthly,monthlyEmployee,quarterly,readiness,brandMonth:periods.brandMonth,readinessTag,
    getReadinessTag:(value,brand,user)=>readinessTag(scopedMonth(value,brand,user))};
  api.route('GET','/months/',ctx=>api.access.isEmployee(ctx.user)?api.domain.ownTaskMonths(ctx.user,ctx.query):
    listPeriods('month',ctx.user,ctx.query),{employee:true});
  api.route('GET','/quarters/',ctx=>api.access.isEmployee(ctx.user)?api.quarterGoals.ownPeriods(ctx.user,ctx.query):
    listPeriods('quarter',ctx.user,ctx.query),{employee:true});
  api.route('POST','/quarters/',ctx=>api.tx(()=>{
    if (!api.access.hasUpload(ctx.user)) api.fail(403,'FORBIDDEN','Назначьте HR хотя бы один бренд.');
    const {quarter}=ctx.body;
    if (typeof quarter!=='string'||!QUARTER.test(quarter)) api.fail(400,'INVALID_PERIOD','Укажите квартал в формате ГГГГ-Q1…ГГГГ-Q4.');
    if (getQuarter(quarter)) api.fail(409,'QUARTER_EXISTS','Квартал уже создан.');
    api.run('INSERT INTO quarters(quarter) VALUES(?)',quarter);
    const brands=quarterStates(quarter,selectedBrands(ctx.user));
    ctx.audit('QUARTER_CREATED','period_quarter',quarter,{quarter},null,brands.map(row=>row.brand_id));
    return ctx.reply({quarter,status:'PROVISIONAL',version:1,publication_version:null,brands,months:quarterMonths(quarter)},201);
  }),HR);
  api.route('POST','/months/',ctx=>api.tx(()=>{
    if (!api.access.hasUpload(ctx.user)) api.fail(403,'FORBIDDEN','Назначьте HR хотя бы один бренд.');
    const {month}=ctx.body;
    if (typeof month!=='string'||!MONTH.test(month)) api.fail(400,'INVALID_PERIOD','Укажите месяц в формате ГГГГ-ММ.');
    if (getMonth(month)) api.fail(409,'MONTH_EXISTS','Месяц уже создан.');
    const quarter=periodQuarter(month), [start,next]=monthBounds(month);
    api.run('INSERT OR IGNORE INTO quarters(quarter) VALUES (?)',quarter);
    api.run('INSERT INTO months(month) VALUES (?)',month);
    api.run('INSERT INTO period_employees(month,employee_id) SELECT DISTINCT ?,employee_id FROM assignments WHERE effective_from < ? AND (effective_to IS NULL OR effective_to > ?)',month,next,start);
    ctx.audit('PERIOD_CREATED','period_month',month,{month,quarter});
    const brands=periods.monthStates(month,selectedBrands(ctx.user));
    return ctx.reply({month,quarter,status:'OPEN',version:1,publication_version:null,brands},201,brands.length===1?{ETag:readinessTag(brands[0])}:{});
  }),HR);

  api.route('GET','/months/:month/employees/',ctx=>paged(monthly(ctx.user,ctx.params.month,ctx.query),ctx.query));
  api.route('GET','/months/:month/employees/:employee_key/',ctx=>{
    const row=monthlyEmployee(ctx.user,ctx.params.month,ctx.params.employee_key);
    return ctx.reply(row,200,{ETag:api.etag(row.period_employee_version)});
  });
  api.route('GET','/months/:month/readiness/',ctx=>{
    validateQuery(ctx.query,MONTH_FILTERS,['full_name','kpi_pct']);
    const {rows,etag,...meta}=readiness(ctx.params.month,ctx.query.brand_id,ctx.user);
    const filtered=sortRows(filterRows(rows.filter(row=>row.readiness!=='READY'),ctx.query,MONTH_FILTERS),ctx.query.ordering);
    const page=api.page(filtered,ctx.query);
    return ctx.reply({...meta,by_brand:meta.brand_summary,...page,blockers:page.results},200,{ETag:etag});
  },HR);

  api.route('POST','/months/:month/lock/',ctx=>api.tx(()=>{
    const value=ctx.params.month;
    const state=scopedMonth(value,ctx.body.brand_id,ctx.user), brand=state.brand_id;
    if (state.status!=='OPEN') api.fail(409,'MONTH_LOCKED','Месяц бренда уже закрыт.');
    const rows=currentMonthRows(value).filter(row=>row.org.brand_id===brand);
    const source=readinessTag(state,rows);
    api.requireMatch(source,ctx.match);
    const {approval_export_id:exportId,approval_date:date,approval_reference:reference=null}=ctx.body;
    if (typeof exportId!=='string'||!exportId.trim()) api.fail(400,'APPROVAL_EXPORT_REQUIRED','Укажите идентификатор выгрузки на согласование.');
    const dateObject=typeof date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(date)?new Date(`${date}T00:00:00Z`):null;
    if (!dateObject||!Number.isFinite(dateObject.getTime())||dateObject.toISOString().slice(0,10)!==date||date.startsWith('0000')) api.fail(400,'APPROVAL_DATE_INVALID','Укажите дату согласования в формате ГГГГ-ММ-ДД.');
    if (reference!==null&&(typeof reference!=='string'||reference.length>500)) api.fail(400,'APPROVAL_REFERENCE_INVALID','Реквизиты согласования должны содержать до 500 символов.');
    const job=api.get("SELECT status,options,source_etag,counts FROM workbook_jobs WHERE id=? AND kind='SUMMARY_EXPORT'",exportId);
    const options=job?JSON.parse(job.options):{};
    if (job?.status!=='COMPLETED'||job.source_etag!==source||options.approval!==true||options.month!==value||options.brand_id!==brand||options.publication_version!=null||Object.keys(options.filters??{}).length||JSON.parse(job.counts).total!==rows.length) {
      api.fail(409,'APPROVAL_EXPORT_INVALID','Сформируйте полную актуальную выгрузку бренда на согласование.');
    }
    const count=counters(rows);
    if (count.blocker_count) api.fail(409,'MONTH_INCOMPLETE','Исправьте неполные планы и отсутствующие факты перед закрытием.',count);

    const version=nextVersion('month',value), stamp=api.now(), id=api.id(), quarter=periodQuarter(value);
    const referenceText=reference?.trim()||null;
    api.run('INSERT INTO month_publications(id,month,brand_id,version,created_at,created_by,approval_export_id,approval_reference,approval_date,source_etag) VALUES (?,?,?,?,?,?,?,?,?,?)',id,value,brand,version,stamp,ctx.user.id,exportId,referenceText,date,source);
    for (const row of rows) api.run('INSERT INTO month_results(publication_id,employee_id,payload) VALUES (?,?,?)',id,row.employee_id,JSON.stringify({...row,status:'LOCKED',publication_id:id,publication_version:version}));
    periods.setBrandMonth(state,'LOCKED',id);
    ctx.audit('PERIOD_LOCKED','period_month',value,{brand_id:brand,status:{from:'OPEN',to:'LOCKED'},publication_id:id,publication_version:version,approval_export_id:exportId,approval_reference:referenceText,approval_date:date,source_etag:source},null,[brand]);
    const quarter_status=periods.quarterRelease(quarter,brand)?'FINAL':'PROVISIONAL';
    return ctx.reply({month:value,brand_id:brand,status:'LOCKED',publication_id:id,publication_version:version,quarter,quarter_status},200,{ETag:readinessTag(periods.brandMonth(value,brand))});
  }),HR);

  api.route('POST','/months/:month/reopen/',ctx=>api.tx(()=>{
    const value=ctx.params.month;
    const state=scopedMonth(value,ctx.body.brand_id,ctx.user), brand=state.brand_id;
    if (state.status!=='LOCKED') api.fail(409,'MONTH_OPEN','Месяц бренда уже открыт.');
    api.requireMatch(readinessTag(state),ctx.match);
    const {reason}=ctx.body;
    if (typeof reason!=='string'||!reason.trim()||reason.trim().length>500) api.fail(400,'REOPEN_REASON_REQUIRED','Укажите причину повторного открытия длиной до 500 символов.');
    const quarter=periodQuarter(value);
    periods.setBrandMonth(state,'OPEN');
    invalidateQuarters(quarter,state);
    ctx.audit('PERIOD_REOPENED','period_month',value,{brand_id:brand,status:{from:'LOCKED',to:'OPEN'},previous_publication_id:state.current_publication_id},reason.trim(),[brand]);
    const quarter_status=periods.quarterRelease(quarter,brand)?'FINAL':'PROVISIONAL';
    return ctx.reply({month:value,brand_id:brand,status:'OPEN',previous_publication_id:state.current_publication_id,quarter,quarter_status},200,{ETag:readinessTag(periods.brandMonth(value,brand))});
  }),HR);

  api.route('GET','/quarters/:quarter/readiness/',ctx=>{
    validateQuery(ctx.query,['brand_id'],[]);
    const {summary}=quarterReadiness(ctx.params.quarter,ctx.query.brand_id,ctx.user);
    return ctx.reply(summary,200,{ETag:summary.etag});
  },HR);

  api.route('POST','/quarters/:quarter/lock/',ctx=>api.tx(()=>{
    const {summary,rows}=quarterReadiness(ctx.params.quarter,ctx.body.brand_id,ctx.user);
    const {quarter,brand_id,etag}=summary;
    if (summary.status==='FINAL') api.fail(409,'QUARTER_LOCKED','Квартал бренда уже закрыт.');
    api.requireMatch(etag,ctx.match);
    if (!summary.can_close) api.fail(409,'QUARTER_INCOMPLETE','Заполните факты и доведите сумму весов квартальных целей каждого сотрудника до 100%.',{blockers:summary.blockers});

    const version=nextVersion('quarter',quarter), id=api.id();
    api.run('INSERT INTO quarter_publications(id,quarter,brand_id,version,created_at,months) VALUES (?,?,?,?,?,?)',id,quarter,brand_id,version,api.now(),'[]');
    for (const row of rows) api.run('INSERT INTO quarter_results(publication_id,employee_id,payload) VALUES (?,?,?)',id,row.employee_id,JSON.stringify({...row,status:'FINAL',publication_version:version}));
    periods.setQuarterRelease(quarter,brand_id,id);
    ctx.audit('QUARTER_PUBLISHED','period_quarter',quarter,{brand_id,publication_id:id,publication_version:version,calculation_source:QUARTER_GOALS},null,[brand_id]);
    const {summary:closed}=quarterReadiness(quarter,brand_id,ctx.user);
    return ctx.reply(closed,200,{ETag:closed.etag});
  }),HR);

  api.route('POST','/quarters/:quarter/reopen/',ctx=>api.tx(()=>{
    const {summary}=quarterReadiness(ctx.params.quarter,ctx.body.brand_id,ctx.user);
    const {quarter,brand_id,publication_id,etag}=summary;
    if (summary.status!=='FINAL') api.fail(409,'QUARTER_OPEN','Квартал бренда уже открыт.');
    api.requireMatch(etag,ctx.match);
    const {reason}=ctx.body;
    if (typeof reason!=='string'||!reason.trim()||reason.trim().length>500) api.fail(400,'REOPEN_REASON_REQUIRED','Укажите причину повторного открытия длиной до 500 символов.');

    periods.setQuarterRelease(quarter,brand_id);
    ctx.audit('QUARTER_REOPENED','period_quarter',quarter,{brand_id,previous_publication_id:publication_id},reason.trim(),[brand_id]);
    const {summary:opened}=quarterReadiness(quarter,brand_id,ctx.user);
    return ctx.reply(opened,200,{ETag:opened.etag});
  }),HR);

  api.route('GET','/months/:month/publications/',ctx=>listPublications('month',ctx.params.month,ctx.user,ctx.query),HR);
  api.route('GET','/quarters/:quarter/publications/',ctx=>listPublications('quarter',ctx.params.quarter,ctx.user,ctx.query),HR);
  api.route('GET','/reports/archived-brands/',ctx=>api.page(api.all(`SELECT b.* FROM archived_report_brands b
    WHERE NOT EXISTS (SELECT 1 FROM brands live WHERE live.id=b.id) AND
    (EXISTS (SELECT 1 FROM month_publications p WHERE p.brand_id=b.id) OR EXISTS (SELECT 1 FROM quarter_publications p WHERE p.brand_id=b.id)
    OR EXISTS (SELECT 1 FROM archived_month_releases r WHERE r.brand_id=b.id)
    OR EXISTS (SELECT 1 FROM month_results r JOIN month_publications p ON p.id=r.publication_id
      WHERE p.brand_id IS NULL AND json_extract(r.payload,'$.org.brand_id')=b.id)
    OR EXISTS (SELECT 1 FROM quarter_results r JOIN quarter_publications p ON p.id=r.publication_id
      WHERE p.brand_id IS NULL AND json_extract(r.payload,'$.org.brand_id')=b.id)) ORDER BY b.code,b.id`),ctx.query),{admin:true});
  api.route('PATCH','/quarters/:quarter/employees/:employee_key/coefficient/',ctx=>api.tx(()=>changeCoefficient(ctx)),HR);
  api.route('GET', '/reports/monthly/', ctx => paged(monthly(ctx.user, ctx.query.month, ctx.query), ctx.query));
  api.route('GET', '/reports/quarterly/', ctx => paged(quarterly(ctx.user, ctx.query.quarter, ctx.query), ctx.query));
}
