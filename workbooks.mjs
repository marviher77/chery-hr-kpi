import { createXlsx, readXlsx } from './xlsx.mjs';
import { TASK_SCORING_REVISION, taskPerformance } from './public/task-math.js';
import { approvalSheet } from './approval-workbook.mjs';

const schema_version='1.2';
const supportedVersions=new Set(['1.0','1.1',schema_version]);
const mime='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const staffRequired=['employee_key','full_name','brand_code','department_code','team_code','category','effective_from','effective_to'];
const staffHeaders=[...staffRequired.slice(0,2),'position',...staffRequired.slice(2)];
const taskRequired=['month','employee_key','task_key','title','description','weight_pct','row_version'];
const taskValues=['value_target','value_fact'];
const taskSettings=['calculation_type','value_unit'];
const orgCodes=['brand_code','department_code','team_code'];
const taskHeaders=['month','employee_key','task_key','title','description','weight_pct',...taskValues,'completion_pct','row_version',...orgCodes,...taskSettings];
const taskFileHeaders=[...taskHeaders,'contribution_pct','month_status','publication_version','position'];
const numericFields=new Set(['weight_pct','completion_pct','contribution_pct','row_version','publication_version',...taskValues]);
const textFields=new Set(['month','employee_key','task_key','position',...orgCodes,...taskSettings]);
const columnsOf=(headers,fields)=>headers.flatMap((field,index)=>fields.has(field)?[index]:[]);
const copyColumns=(row,keys)=>keys.map(key=>row[key] ?? null);
const withTaskSettings=row=>({calculation_type:'RATIO',...row});
const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10)===value;
const versionNum=value=>/^[1-9]\d{0,13}$/.test(value);
const units=value=>BigInt(value.replace('.',''));
const percent=value=>{
  if (!/^\d{1,16}(?:\.\d{1,2})?$/.test(value)) return null;
  const [major,minor='']=value.split('.');
  return `${BigInt(major)}.${minor.padEnd(2,'0')}`;
};
const json = value => JSON.stringify(value, null, 0);

function multipart(api,ctx) {
  const boundary=ctx.header('content-type')?.match(/(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const key=boundary?.[1]||boundary?.[2];
  if (!key || key.length>70 || !Buffer.isBuffer(ctx.body)) api.fail(415,'INVALID_MULTIPART','Прикрепите книгу .xlsx.');
  const marker=Buffer.from(`--${key}`), nextMarker=Buffer.from(`\r\n--${key}`), newline=Buffer.from('\r\n\r\n');
  const result={};
  let offset=0;
  while (ctx.body.subarray(offset,offset+marker.length).equals(marker)) {
    offset+=marker.length;
    if (ctx.body.toString('latin1',offset,offset+2)==='--') break;
    const headerEnd=ctx.body.indexOf(newline,offset);
    if (headerEnd<0 || headerEnd-offset>4096) api.fail(400,'INVALID_MULTIPART','Проверьте формат загрузки.');
    const header=ctx.body.toString('utf8',offset+2,headerEnd);
    const name=header.match(/(?:^|;)\s*name="(kind|schema_version|file)"/i)?.[1];
    const end=ctx.body.indexOf(nextMarker,headerEnd+4);
    if (!name || Object.hasOwn(result,name) || end<0) api.fail(400,'INVALID_MULTIPART','Проверьте поля загрузки.');
    const value=ctx.body.subarray(headerEnd+4,end);
    result[name]=name==='file'?value:value.toString('utf8');
    if (name==='file' && !/filename="[^"\r\n]+\.xlsx"/i.test(header)) api.fail(415,'INVALID_FILE_TYPE','Допускаются только книги .xlsx.');
    offset=end+2;
  }
  if (!result.file?.length || !['employees','tasks'].includes(result.kind) || !supportedVersions.has(result.schema_version)) api.fail(400,'INVALID_TEMPLATE','Выберите тип импорта и шаблон Excel версии 1.2, 1.1 или 1.0.');
  if (result.file.length>10*1024*1024) api.fail(413,'UPLOAD_TOO_LARGE','Размер книги превышает 10 МБ.');
  return result;
}

function percentCellAmount(raw) {
  const number=raw.match(/^([+-]?)(\d{1,16})(?:\.(\d{1,20}))?(?:e([+-]?\d{1,3}))?$/i);
  if (!number) return null;
  const [,sign,whole,fraction='',exponent='0']=number;
  const digits=whole+fraction;
  const point=whole.length+Number(exponent)+2;
  const integer=point<=0?'0':digits.slice(0,point).padEnd(point,'0').replace(/^0+(?=\d)/,'');
  const decimal=(point<0?'0'.repeat(-point)+digits:digits.slice(point)).replace(/0+$/,'');
  return (sign==='-'?sign:'')+integer+(decimal?'.'+decimal:'');
}

function readUpload(api,file,kind) {
  const sheet=kind==='employees'?'Employees':'Tasks';
  const keys=kind==='employees'?staffRequired:taskRequired;
  const editable=kind==='employees'?staffHeaders:taskHeaders;
  let parsed;
  try { parsed=readXlsx(file,sheet); } catch (error) { api.fail(422,'INVALID_WORKBOOK',error instanceof RangeError ? 'Структура книги Excel повреждена.' : error.message); }
  const [head,...data]=parsed;
  const allowed=new Set(kind==='employees'?staffHeaders:taskFileHeaders);
  const headers=head?.entries.map(entry=>entry?.value?.trim());
  if (head?.rowNo!==1 || !keys.every(key=>headers?.includes(key)) || head.entries.some(entry=>entry?.formula) || headers.some(key=>key && !allowed.has(key)) || new Set(headers.filter(Boolean)).size!==headers.filter(Boolean).length) api.fail(422,'INVALID_HEADERS','Проверьте заголовки листа по актуальному шаблону.');
  const valueColumns=kind==='tasks' && taskValues.every(field=>headers.includes(field));
  if (kind==='tasks' && !valueColumns && taskValues.some(field=>headers.includes(field))) api.fail(422,'INVALID_HEADERS','Для плана и факта укажите оба столбца: value_target и value_fact.');
  const calculationColumns=kind==='tasks' && taskSettings.some(field=>headers.includes(field));
  const unitColumn=calculationColumns && headers.includes('value_unit');
  const seen=new Set([1]);
  const rows=data.flatMap(({rowNo,entries})=>{
    if (seen.has(rowNo)) api.fail(422,'INVALID_WORKBOOK','В книге повторяются номера строк.');
    seen.add(rowNo);
    if (!entries.some(entry=>entry?.value?.trim() || entry?.formula)) return [];
    const fields=unitColumn?{value_unit:''}:{}, errors=[], percent_fields=[];
    for (const [index,entry] of entries.entries()) {
      const field=headers[index];
      if (!entry || (!entry.value && !entry.formula)) continue;
      if (!field || entry.formula || ['e','b'].includes(entry.type)) {
        errors.push({field:field||`[${index+1}]`,code:entry.formula?'FORMULA_NOT_ALLOWED':'INVALID_CELL',message:entry.formula?'Замените формулу её значением.':'Проверьте значение ячейки.'});
        continue;
      }
      if (!editable.includes(field)) continue;
      let value=entry.value.trim();
      if (numericFields.has(field) && entry.percentage) {
        if (taskValues.includes(field)) {
          percent_fields.push(field);
          value=percentCellAmount(value)??value;
        } else {
          errors.push({field,code:'PERCENT_FORMAT',message:'Введите обычное число без процентного формата. Для 80% введите 80.'});
        }
      }
      if (numericFields.has(field) && (entry.type!=='n' || entry.isDate)) {
        errors.push({field,code:'NUMBER_REQUIRED',message:'Укажите значение числом в обычном числовом формате.'});
      }
      if (textFields.has(field) && !['inlineStr','s','str'].includes(entry.type)) {
        const message=field==='position'?'Укажите должность текстом.'
          :taskSettings.includes(field)?'Укажите значение в текстовом формате.':'Используйте текстовый формат, чтобы сохранить ключ или месяц.';
        errors.push({field,code:'TEXT_REQUIRED',message});
      }
      fields[field]=value;
    }
    return [{sheet,row_no:rowNo,action:errors.length?'ERROR':'UNCHANGED',fields,errors,warnings:[],
      ...(percent_fields.length?{percent_fields}:{})}];
  });
  return {rows,valueColumns,calculationColumns};
}

function rowError(row,field,code,message) {
  row.action='ERROR';
  row.errors.push({field,code,message});
}

function countRows(rows) {
  const counts={total:rows.length,ready:0,create:0,update:0,unchanged:0,error:0,warnings:0};
  for (const row of rows) {
    counts[row.action.toLowerCase()]++;
    counts.warnings+=row.warnings.length;
  }
  counts.ready=counts.total-counts.error;
  return counts;
}

function denyRow(row,field) {
  rowError(row,field,'ROW_ACCESS_DENIED','Строка недоступна для загрузки. Проверьте ключи и область доступа.');
}

function staffTeam(api,fields) {
  return api.get(`SELECT t.id,t.id AS team_id,t.department_id,d.brand_id FROM teams t JOIN departments d ON d.id=t.department_id JOIN brands b ON b.id=d.brand_id
    WHERE t.code=? AND d.code=? AND b.code=? AND t.archived_at IS NULL AND d.archived_at IS NULL AND b.archived_at IS NULL`,fields.team_code||'',fields.department_code||'',fields.brand_code||'');
}

function staffPlan(api,ctx,rows,apply) {
  const ordered=[...rows].sort((a,b)=>(a.fields.effective_from||'').localeCompare(b.fields.effective_from||'') || a.row_no-b.row_no);
  const seen=new Set(), names=new Map(), positions=new Map(), limits=new Map(), brandIds=new Set();
  for (const row of ordered) {
    const f=row.fields;
    const start=f.effective_from || '', end=f.effective_to || null;
    if (!f.employee_key || f.employee_key.length>64 || !f.full_name || f.full_name.length>240) rowError(row,'employee_key','INVALID_EMPLOYEE','Проверьте кадровый ключ и ФИО.');
    if (!validDate(start) || end && (!validDate(end) || end<=start)) rowError(row,'effective_from','INVALID_INTERVAL','Проверьте начало и исключающую дату окончания назначения.');
    if (!['SUPPORT','BUSINESS'].includes(f.category)) rowError(row,'category','INVALID_CATEGORY','Укажите категорию SUPPORT или BUSINESS.');
    const team=staffTeam(api,f);
    if (!team && api.access.isAdmin(ctx.user)) rowError(row,'team_code','UNKNOWN_TEAM','Отдел с указанными кодами не найден.');
    else if (!team || !api.access.canManageOrg(ctx.user,team)) denyRow(row,'team_code');
    let employee;
    if (team && !row.errors.length) {
      try { employee=api.domain.staffImportContext(ctx.user,f.employee_key,team.id); }
      catch (error) {
        if (![403,404].includes(error.status)) throw error;
        denyRow(row,'employee_key');
      }
    }
    const key=`${f.employee_key}\0${start}`;
    if (seen.has(key) || (names.has(f.employee_key) && names.get(f.employee_key)!==f.full_name)) rowError(row,'employee_key','DUPLICATE_EMPLOYEE','В книге повторяется назначение или расходится ФИО.');
    if (f.position && positions.has(f.employee_key) && positions.get(f.employee_key)!==f.position) {
      rowError(row,'position','POSITION_CONFLICT','Укажите одну текущую должность для сотрудника во всех строках.');
    }
    if (limits.has(f.employee_key) && limits.get(f.employee_key)>start) rowError(row,'effective_from','ASSIGNMENT_OVERLAP','Два интервала назначения в книге пересекаются.');
    seen.add(key); names.set(f.employee_key,f.full_name);
    if (f.position) positions.set(f.employee_key,f.position);
    if (row.errors.length) {
      if (apply) api.fail(409,'PREVIEW_STALE','Данные или права изменились. Загрузите книгу для повторной проверки.');
      continue;
    }
    limits.set(f.employee_key,end??'9999-12-31');
    const path=`/employees/${encodeURIComponent(f.employee_key)}/`;
    const assignment={team_id:team.id,category:f.category,effective_from:start,effective_to:end,reason:'Импорт кадрового файла'};
    api.db.exec('SAVEPOINT workbook_row');
    try {
      if (!employee) {
        api.invoke(ctx,'POST','/employees/',{body:{employee_key:f.employee_key,full_name:f.full_name,position:f.position,assignment}});
        row.action='CREATE';
      } else {
        const exact=api.get('SELECT a.*,t.department_id,d.brand_id FROM assignments a JOIN teams t ON t.id=a.team_id JOIN departments d ON d.id=t.department_id WHERE a.employee_id=? AND a.effective_from=?',employee.id,start);
        if (exact && !api.access.canManageOrg(ctx.user,exact)) api.fail(404,'ROW_ACCESS_DENIED','Строка недоступна для загрузки.');
        if (exact && !(exact.team_id===team.id && exact.category===f.category && (exact.effective_to===end || (end===null && exact.effective_to && api.get('SELECT id FROM assignments WHERE employee_id=? AND effective_from=?',employee.id,exact.effective_to))))) api.fail(409,'ASSIGNMENT_CONFLICT','Назначение на эту дату отличается от кадрового справочника.');
        let revision=employee.version;
        if (employee.full_name!==f.full_name || f.position && employee.position!==f.position) {
          const body={full_name:f.full_name,...(f.position?{position:f.position}:{})};
          api.invoke(ctx,'PATCH',path,{body,match:api.etag(revision)});
          revision++;
          row.action='UPDATE';
        }
        if (!exact) {
          api.invoke(ctx,'POST',`${path}assignments/`,{body:assignment,match:api.etag(revision)});
          row.action='UPDATE';
        }
      }
      api.db.exec('RELEASE workbook_row');
      brandIds.add(team.brand_id);
    } catch (error) {
      api.db.exec('ROLLBACK TO workbook_row; RELEASE workbook_row');
      if (!error.status || apply) throw error;
      if ([403,404].includes(error.status)) denyRow(row,'employee_key');
      else rowError(row,error.details?.[0]?.field??'effective_from',error.code,error.message);
    }
  }
  return [...brandIds];
}

function stageStaff(api,ctx,rows) {
  api.db.exec('SAVEPOINT workbook_preview');
  try { return staffPlan(api,ctx,rows,false); }
  finally { api.db.exec('ROLLBACK TO workbook_preview; RELEASE workbook_preview'); }
}

function taskInput(row) {
  const key=row.fields.task_key;
  return {...row.op,...(key?{task_key:key,row_version:row.fields.row_version}:{})};
}

function taskPatch(row, previous, valueColumns, weight, canView) {
  const f=row.fields;
  const type=f.calculation_type||previous?.calculation_type||'RATIO';
  const unit=Object.hasOwn(f,'value_unit')?f.value_unit:previous?.value_unit;
  if (row.percent_fields?.length && (type!=='RATIO'||unit!=='%'||
    (!canView&&previous&&(f.calculation_type!=='RATIO'||f.value_unit!=='%')))) {
    for (const field of row.percent_fields) {
      rowError(row,field,'PERCENT_FORMAT','Процентный формат плана и факта доступен только при единице измерения % и расчёте по плану.');
    }
  }
  const patch={
    title:f.title,description:f.description||'',weight_pct:weight,
    ...(f.calculation_type?{calculation_type:f.calculation_type}:{}),
    ...(Object.hasOwn(f,'value_unit')?{value_unit:f.value_unit||null}:{}),
  };
  if (!valueColumns && previous?.calc_mode!=='VALUES' && type==='RATIO') {
    const value=f.completion_pct ? percent(f.completion_pct) : null;
    if (f.completion_pct && value===null) rowError(row,'completion_pct','INVALID_COMPLETION','Укажите неотрицательное число с точностью до двух знаков.');
    patch.completion_pct=value;
  }
  const preservedLegacy=previous && previous.calc_mode!=='VALUES' && type==='RATIO' &&
    taskValues.every(field=>f[field]===undefined);
  if (valueColumns && !preservedLegacy) {
    for (const field of taskValues) patch[field]=f[field]??null;
  }
  return patch;
}

function taskPlan(api,ctx,rows,valueColumns) {
  const seen=new Set(), newKeys=new Map(), groups=new Map(), observed={}, brandIds=new Set();
  for (const row of rows) {
    const f=row.fields;
    const monthValid=/^\d{4}-(0[1-9]|1[0-2])$/.test(f.month||'');
    const keyValid=Boolean(f.employee_key && f.employee_key.length<=64);
    if (!monthValid) rowError(row,'month','INVALID_MONTH','Укажите месяц в формате ГГГГ-ММ.');
    if (!keyValid) rowError(row,'employee_key','INVALID_EMPLOYEE','Укажите ключ сотрудника.');
    if (!monthValid || !keyValid) continue;
    let set;
    try { set=api.domain.getTaskImportContext(ctx,f.month,f.employee_key); }
    catch (error) {
      if (!error.status) throw error;
      if (error.code==='PERIOD_LOCKED') rowError(row,'month','PERIOD_LOCKED','Период закрыт для загрузки.');
      else denyRow(row,'employee_key');
      continue;
    }
    const orgConflict=orgCodes.find(field=>f[field] && f[field]!==set.org?.[field]);
    if (orgConflict) {
      denyRow(row,orgConflict);
      continue;
    }
    const weight=percent(f.weight_pct||'');
    if (!weight || units(weight)<1n || units(weight)>10000n) rowError(row,'weight_pct','INVALID_WEIGHT','Укажите вес больше 0 и до 100 с двумя знаками.');
    if (!f.title || f.title.length>200) rowError(row,'title','INVALID_TITLE','Нужно название задачи до 200 символов.');
    if ((f.description||'').length>4000) rowError(row,'description','INVALID_DESCRIPTION','Описание должно содержать до 4000 символов.');
    const previous=f.task_key ? set.rows.find(task=>task.id===f.task_key):null;
    if (f.task_key && (!previous || !versionNum(f.row_version||'') || previous.version!==Number(f.row_version))) rowError(row,'row_version','TASK_VERSION_CONFLICT','Задача недоступна или изменилась. Проверьте ключ и версию в книге.');
    if (!f.task_key && f.row_version) rowError(row,'row_version','UNEXPECTED_VERSION','Для новой задачи оставьте ключ и версию пустыми.');
    if (f.task_key && seen.has(f.task_key)) rowError(row,'task_key','DUPLICATE_TASK','Ключ задачи повторяется в книге.');
    if (f.task_key) seen.add(f.task_key);
    const canView=set.canView===true;
    const patch=taskPatch(row,previous,valueColumns,weight,canView);
    if (row.errors.length) continue;
    let updated;
    try { updated=api.domain.normalizeTaskFields(patch,previous); }
    catch (error) {
      if (!error.status) throw error;
      const field=error.details?.[0]?.field??'employee_key';
      const message=!canView&&previous&&!f.calculation_type&&taskValues.includes(field)
        ?'Проверьте значение ячейки.':error.message;
      rowError(row,field,error.code,message);
      continue;
    }
    (observed[f.month] ??= {})[set.monthRecord.brand_id]=set.monthRecord.version;
    for (const brand of [set.org?.brand_id,set.monthRecord.brand_id]) if (brand) brandIds.add(brand);
    const changed=previous && Object.keys(updated).some(field=>(previous[field]??null)!==updated[field]);
    row.action=previous?(changed||!canView?'UPDATE':'UNCHANGED'):'CREATE';
    if (canView||!previous) row.calculated=taskPerformance(updated);
    else if (Object.hasOwn(patch,'completion_pct')) row.calculated=taskPerformance(patch);
    else if (patch.calculation_type&&taskValues.every(field=>Object.hasOwn(patch,field))) {
      row.calculated=taskPerformance({...updated,source_result:null});
    }
    row.op=patch;
    const group=`${f.month}|${set.record.id}`;
    if (!groups.has(group)) groups.set(group,{month:f.month,employee_key:f.employee_key,canView,total:set.rows.reduce((sum,item)=>sum+units(item.weight_pct),0n),rows:[]});
    const groupPlan=groups.get(group);
    groupPlan.total+=units(weight)-(previous?units(previous.weight_pct):0n);
    groupPlan.rows.push(row);
    if (!previous) {
      const title=patch.title.toLocaleLowerCase('ru'), key=`${group}|${title}`;
      if (newKeys.has(key) || canView && set.rows.some(task=>task.title.toLocaleLowerCase('ru')===title)) {
        row.warnings.push({field:'title',code:'POSSIBLE_DUPLICATE',message:'Проверьте возможный дубль задачи с таким названием.'});
      }
      newKeys.set(key,row.row_no);
    }
  }
  for (const {month,employee_key,canView,total,rows:groupRows} of groups.values()) {
    for (const row of groupRows) {
      if (canView) {
        row.total_weight_pct=`${total/100n}.${String(total%100n).padStart(2,'0')}`;
        row.calculated={...row.calculated,total_weight_pct:row.total_weight_pct};
      }
      if (total>10000n) rowError(row,'weight_pct','WEIGHT_TOTAL_EXCEEDED','Итоговый вес задач сотрудника превышает 100%.');
    }
    if (total>10000n) continue;
    try { api.domain.validateTaskRows(ctx,month,employee_key,groupRows.map(taskInput)); }
    catch (error) {
      if (!error.status) throw error;
      for (const row of groupRows) {
        if ([403,404].includes(error.status)) denyRow(row,'employee_key');
        else rowError(row,error.details?.[0]?.field??'employee_key',error.code,error.message);
      }
    }
  }
  return {observed,brandIds:[...brandIds]};
}

function applyTasks(api,ctx,rows) {
  const groups=new Map();
  for (const row of rows) {
    if (row.action==='UNCHANGED') continue;
    const {month,employee_key}=row.fields;
    const key=`${month}|${employee_key}`;
    if (!groups.has(key)) groups.set(key,{month,employee_key,inputs:[]});
    groups.get(key).inputs.push(taskInput(row));
  }
  for (const {month,employee_key,inputs} of groups.values()) api.domain.applyTaskRows(ctx,month,employee_key,inputs);
}

function retryTaskPlan(api,ctx,plan) {
  const rows=plan.rows.map(({sheet,row_no,fields,percent_fields})=>({sheet,row_no,fields,percent_fields,action:'UNCHANGED',errors:[],warnings:[]}));
  const verified=taskPlan(api,ctx,rows,Boolean(plan.valueColumns));
  return rows.some(row=>row.action==='ERROR') ? null : {rows,brandIds:verified.brandIds};
}

const formatCaption=['weight_pct','completion_pct','total_weight_pct','kpi_pct','bonus_rate_pct','bonus_pct','contribution_pct'];
const employeeKeyHelp=['Табельный ключ','Да','Текст','До 64 символов, сохраняйте ведущие нули','—','Пользователь','000421'];
const orgHelp={
  brand_code:['Код бренда','Да','Текст','Точный код из справочника','—','Пользователь','TENET'],
  department_code:['Код департамента','Да','Текст','Точный код департамента в этом бренде','—','Пользователь','SALES'],
  team_code:['Код отдела','Да','Текст','Точный код отдела в этом департаменте','—','Пользователь','RETAIL']
};
const staffHelp={
  employee_key:employeeKeyHelp,
  full_name:['ФИО сотрудника','Да','Текст','От 1 до 240 символов','—','Пользователь','Елена Иванова'],
  position:['Текущая должность','Для нового сотрудника','Текст','От 1 до 200 символов. Пусто при обновлении — оставить прежнюю должность','—','Пользователь','Менеджер по продажам'],
  ...orgHelp,
  category:['Категория начисления премии','Да','Текст','SUPPORT или BUSINESS','—','Пользователь','BUSINESS'],
  effective_from:['Начало назначения включительно','Да','ГГГГ-ММ-ДД или дата Excel','Календарная дата','дата','Пользователь','2026-11-01'],
  effective_to:['Первый день вне назначения','Нет','ГГГГ-ММ-ДД или дата Excel','Позже начала, пусто для действующего назначения','дата','Пользователь','2026-12-01']
};
const taskHelp={
  month:['Месяц задачи','Да','Текст ГГГГ-ММ','Открытый для загрузки период','месяц','Пользователь','2026-11'],
  employee_key:employeeKeyHelp,
  task_key:['Ключ существующей задачи','Для изменения','Текст UUID','Сохраните значение из выгрузки, для новой задачи — пусто','—','Система при выгрузке','8eb29633-9ea8-4812-9ebe-fd5e2d12e188'],
  title:['Название задачи','Да','Текст','От 1 до 200 символов','—','Пользователь','Продажи автомобилей'],
  description:['Что измеряется и в каких единицах','Нет','Текст','До 4000 символов','—','Пользователь','Число проданных автомобилей, шт.'],
  weight_pct:['Вес задачи в месячном KPI','Да','Обычное число','От 0,01 до 100, до 2 знаков. Введите 20 для 20%, без знака %','%','Пользователь','20'],
  calculation_type:['Правило расчёта','Нет','Текст','RATIO — по плану, TOP_RANK — по месту в рейтинге, BINARY — да/нет. Пусто — прежнее правило или RATIO для новой задачи','—','Пользователь','TOP_RANK'],
  value_unit:['Единица плана и факта','Нет','Текст до 40 знаков','Только RATIO. Пустая ячейка очищает единицу. При отсутствии столбца прежняя единица сохраняется','—','Пользователь','%'],
  value_target:['План','Для RATIO и TOP_RANK','Обычное число','RATIO — число больше 0. TOP_RANK — плановое место, целое число от 1. BINARY — пусто или 1','единицы задачи','Пользователь','50 или 10'],
  value_fact:['Фактический результат','Для расчёта','Обычное число','RATIO — число, можно отрицательное. TOP_RANK — фактическое место, целое от 1. BINARY — 1 (да), 0 (нет), пусто (факт отсутствует)','единицы задачи','Пользователь','60, 13 или 0'],
  completion_pct:['Выполнение по выбранному правилу','Нет','Обычное число','RATIO — факт ÷ план × 100 с минимумом 0%. TOP_RANK — плановое место ÷ фактическое × 100. BINARY — 100% для 1, 0% для 0','%','Система','120'],
  row_version:['Версия существующей задачи','Для изменения','Целое число','Сохраните версию из выгрузки, для новой задачи — пусто','—','Система при выгрузке','1'],
  ...Object.fromEntries(orgCodes.map(field=>[field,[...orgHelp[field].slice(0,1),'Нет',orgHelp[field][2],'При заполнении должен совпадать с действующим назначением',...orgHelp[field].slice(4)]])),
  contribution_pct:['Вклад: вес × выполнение ÷ 100','Нет','Обычное число','Справочный столбец выгрузки','п. п.','Система','24'],
  month_status:['Состояние месяца сотрудника','Нет','Текст','OPEN или LOCKED. Справочный столбец выгрузки','—','Система','OPEN'],
  publication_version:['Версия публикации','Нет','Целое число','Справочный столбец выгрузки','—','Система','1'],
  position:['Должность сотрудника','Нет','Текст','Справочный столбец выгрузки','—','Система','Менеджер по продажам']
};

function taskSheet(name,headers,rows) {
  return {name,headers,rows,numeric:columnsOf(headers,numericFields),text:columnsOf(headers,textFields),
    measures:columnsOf(headers,new Set(taskValues)),integers:columnsOf(headers,new Set(['row_version','publication_version']))};
}

function instructions(kind,{forExport=false}={}) {
  const tasks=kind==='tasks';
  const headers=tasks?(forExport?taskFileHeaders:taskHeaders):staffHeaders;
  const help=tasks?taskHelp:staffHelp;
  const worksheet=tasks?'Tasks':'Employees';
  const guide={name:'Инструкция',headers:['Столбец','Назначение','Обязательность','Формат','Допустимые значения','Единица','Кто заполняет','Пример'],
    widths:[25,40,20,23,53,20,24,40],wrap:true,rows:[
      ...headers.map(field=>[field,...help[field]]),
      ['Версия шаблона',schema_version],
      ['Лист для загрузки',worksheet,'','','Заполняйте строки после заголовка на рабочем листе.'],
      ['Пример','Лист «Пример (не импортируется)»','','','Пример отделён от рабочих данных.'],
      ...(tasks?[
        ['Процентные единицы','RATIO с value_unit = %','','Число или формат %','Рост на 10% вводите как 10 или 10%. Снижение на 3% вводите как -3 или -3%. Вес задачи указывайте обычным числом.'],
        ['Пример рейтинга','TOP_RANK, план 10-е место','','','Факт 13-е место даёт 76,92% выполнения. Факт 8-е место даёт 125%.'],
        ['Точность','План и факт','','Обычное число','RATIO — до 11 целых и 4 дробных цифр. TOP_RANK — до 11 целых цифр.'],
      ]:[]),
      ['Проверка','Сначала откройте предпросмотр.','','','Исправьте ошибки и подтвердите загрузку.']
    ]};
  const person={employee_key:'000421',position:'Менеджер по продажам',brand_code:'TENET',department_code:'SALES',team_code:'RETAIL'};
  const examples=tasks?[
    {title:'Продажи автомобилей',weight_pct:'20',calculation_type:'RATIO',value_unit:'шт.',value_target:'50',value_fact:'60'},
    {title:'Рост выручки',weight_pct:'20',calculation_type:'RATIO',value_unit:'%',value_target:'10',value_fact:'-3'},
    {title:'Топ-10 продаж',weight_pct:'40',calculation_type:'TOP_RANK',value_target:'10',value_fact:'13'},
    {title:'Провести встречу',weight_pct:'20',calculation_type:'BINARY',value_fact:'1'},
  ].map(row=>({...person,month:'2026-11',...row,...taskPerformance(row)})):[{...person,full_name:'Елена Иванова',category:'BUSINESS',effective_from:'2026-11-01'}];
  const example=taskSheet('Пример (не импортируется)',headers,examples.map(row=>copyColumns(row,headers)));
  return [guide,example];
}

function allResults(api,ctx,path,query) {
  const first=api.invoke(ctx,'GET',path,{query:{...query,page:'1',page_size:'200'}});
  const rows=[...first.results];
  for (let page=2;rows.length<first.count;page++) {
    const section=api.invoke(ctx,'GET',path,{query:{...query,page:String(page),page_size:'200'}}).results;
    if (!section.length) break;
    rows.push(...section);
  }
  return {...first,results:rows};
}

function monthlySheet(options,result) {
  const headers=['employee_key','full_name','position','brand','department','team','category','month'];
  const points=['KPI, п.п.','Ставка премии, п.п.','Премия, п.п.'];
  headers.push('Итоговый вес, п.п.',...points,'status','publication_version');
  const rows=result.results.map(row=>{
    const org=row.org || {};
    const base=[row.employee_key,row.full_name,row.position,org.brand_name||org.brand_code,org.department_name||org.department_code,org.team_name||org.team_code,row.category,options.month];
    const percentages=[row.kpi_pct,row.bonus_rate_pct,row.bonus_pct];
    const versions=[row.status||result.status,row.publication_version??result.publication_version??null];
    return [...base,row.total_weight_pct,...percentages,...versions];
  });
  return {name:'Summary',headers,rows,numeric:headers.flatMap((part,index)=>part.endsWith('п.п.')||part==='publication_version'?[index]:[]),
    boldNumbers:[headers.indexOf(points[1]),headers.indexOf(points[2])],
    colors:{weight:[headers.indexOf('Итоговый вес, п.п.')],kpi:[headers.indexOf(points[0])]}};
}

const monthNames=['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь'];
const quarterStatus={FINAL:'Опубликовано',PROVISIONAL:'Предварительно'};

function quarterlySheet(options,result,brandName) {
  const [year,ordinal]=options.quarter.split('-Q');
  const months=monthNames.slice(3*(Number(ordinal)-1),3*Number(ordinal));
  const headers=[], columnGroups=[];
  function group(title,fields) {
    const from=headers.length;
    headers.push(...fields);
    columnGroups.push({title,from,to:headers.length-1});
    return from;
  }
  group('Отчётный период',['Год','Квартал']);
  group('Сотрудник и оргструктура',['Табельный номер','ФИО сотрудника','Должность','Бренд','Департамент','Отдел','Категория']);
  const monthStart=group('Месячные бонусы',months.map(month=>`${month}, %`));
  const quarterStart=group('Расчёт за квартал',['KPI за квартал, %','Ставка премии, %','Начисленный бонус, %','Коэффициент, %','Итоговый бонус, %']);
  const versionStart=group('Публикация',['Статус','Версия']);
  const rows=result.results.map(row=>{
    const org=row.org||{};
    const monthBonus=months.map((_,index)=>{
      const entry=row.months?.[index];
      return ['LOCKED','CURRENT'].includes(entry?.state)?entry.bonus_pct??null:null;
    });
    return [year,ordinal,row.employee_key,row.full_name,row.position,org.brand_name||org.brand_code,org.department_name||org.department_code,org.team_name||org.team_code,
      ({BUSINESS:'Бизнес',SUPPORT:'Поддержка'})[row.category]??row.category,...monthBonus,row.kpi_pct,row.bonus_rate_pct,row.accrued_bonus_pct,row.coefficient_pct,row.final_bonus_pct,
      quarterStatus[row.status||result.status],row.publication_version??result.publication_version??null];
  });
  const heading=['Квартальная сводка',`${ordinal} квартал ${year}`,brandName,
    result.publication_version?`Версия ${result.publication_version}`:quarterStatus[result.status]].filter(Boolean).join('  ·  ');
  return {name:'Summary',heading,columnGroups,headers,rows,freezeColumns:4,
    widths:[10,11,20,32,30,19,26,24,16,15,15,15,20,20,22,18,22,21,10],
    numeric:[0,1,...headers.flatMap((field,index)=>field.endsWith(', %')?[index]:[]),versionStart+1],
    integers:[0,1,versionStart+1],text:[2],
    boldNumbers:[monthStart,monthStart+1,monthStart+2,quarterStart+1,quarterStart+2,quarterStart+4],
    colors:{kpi:[quarterStart],coefficient:[quarterStart+3]}};
}

function quarterlyGoalsSheet(quarter, employees) {
  const goalColumns=['title','description','weight_pct',...taskSettings,'value_target','value_target_text',
    'value_fact','value_fact_text','completion_pct','contribution_pct','comment'];
  const headers=['quarter','employee_key','full_name','position',...orgCodes,...goalColumns];
  const rows=employees.flatMap(employee=>(employee.goals||[]).map(goal=>[
    quarter, employee.employee_key, employee.full_name, employee.position,
    ...copyColumns(employee.org??{},orgCodes), ...copyColumns(withTaskSettings(goal),goalColumns)
  ]));
  return { ...taskSheet('Quarterly goals',headers,rows),
    widths:[14,18,32,35,15,20,18,38,54,14,18,18,15,40,15,40,18,18,40] };
}

export function workbooks(api) {
  const sendFile=(ctx,data,name,version=schema_version)=>ctx.reply(Buffer.from(data),200,{'Content-Type':mime,'Content-Disposition':`attachment; filename="${name}.xlsx"`,'X-Workbook-Schema':version});
  const obsoleteTaskPreview=(job,options)=>job.kind==='TASK_IMPORT' && job.status!=='COMMITTED' &&
    (options??JSON.parse(job.options)).task_scoring_revision!==TASK_SCORING_REVISION;
  const serial = job => {
    const options=JSON.parse(job.options);
    const obsolete=obsoleteTaskPreview(job,options);
    const counts=JSON.parse(job.counts);
    if (job.kind.endsWith('_IMPORT') && counts.ready===undefined) counts.ready=(counts.total||0)-(counts.error||0);
    return {id:job.id,kind:job.kind,status:obsolete?'STALE':job.status,version:job.version,schema_version:job.schema_version,counts,expires_at:job.expires_at,created_at:job.created_at,error_code:obsolete?'PREVIEW_STALE':job.error_code,month:options.month,quarter:options.quarter,brand_id:options.brand_id,approval:Boolean(options.approval),source_etag:job.source_etag,file_available:job.status==='COMPLETED'&&job.expires_at>api.now()&&Boolean(job.file_present ?? job.file),links:job.kind.endsWith('_IMPORT')?{rows:`/api/v1/workbooks/imports/${job.id}/rows/`}:{file:`/api/v1/workbooks/exports/${job.id}/file/`}};
  };
  const find = id => api.get('SELECT id, owner_id,kind,status,version,schema_version,request_key,digest,source_digest,options,source_etag,scope_version,scope_date,owner_epoch,expires_at,created_at,counts,error_code, plan,file IS NOT NULL AS file_present FROM workbook_jobs WHERE id=?',id);
  const replyJob=(ctx,job,status=200)=>ctx.reply(serial(job),status,{ETag:api.etag(job.version)});
  const owns=(ctx,id)=>{
    const job=find(id);
    if (!job || job.owner_id!==ctx.user.id || job.owner_epoch!==ctx.user.epoch || (job.kind==='STAFF_IMPORT' && !api.access.isStaff(ctx.user))) api.fail(404,'NOT_FOUND','Задание недоступно.');
    return job;
  };
  const planFresh=(job,plan)=>job.scope_version===api.scopeVersion() && job.scope_date===api.today() && Object.entries(plan.observed).every(([month,versions])=>
    typeof versions==='number'
      ? api.get('SELECT version FROM months WHERE month=?',month)?.version===versions && !api.get('SELECT brand_id FROM month_brand_states WHERE month=? LIMIT 1',month)
      : Object.entries(versions).every(([brand,version])=>api.periods.brandMonth(month,brand)?.version===version));
  const requestKey=ctx=>{
    const key=ctx.header('idempotency-key');
    if (!/^[A-Za-z0-9._:-]{1,80}$/.test(key||'')) api.fail(400,'IDEMPOTENCY_KEY_REQUIRED','Укажите Idempotency-Key для операции Excel.');
    return key;
  };
  const existing=(ctx,kind,key,digest)=>{
    const old=api.get('SELECT id,digest FROM workbook_jobs WHERE owner_id=? AND kind=? AND request_key=?',ctx.user.id,kind,key);
    if (!old) return null;
    if (old.digest!==digest) api.fail(409,'IDEMPOTENCY_CONFLICT','Ключ уже использован для другого запроса.');
    return owns(ctx,old.id);
  };
  const insert=(ctx,info)=>{
    const id=api.id(), created=api.now(), expiry=new Date(Date.parse(created)+24*3600000).toISOString();
    api.run('INSERT INTO workbook_jobs(id,owner_id,kind,status,schema_version,request_key,digest,options,source_digest,source_etag,scope_version,scope_date,owner_epoch,expires_at,created_at,counts,plan,file) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',id,ctx.user.id,info.kind,info.status,info.schema_version,info.key,info.digest,json(info.options),info.source_digest??null,info.source_etag??null,api.scopeVersion(),api.today(),ctx.user.epoch,expiry,created,json(info.counts),info.plan?json(info.plan):null,info.file??null);
    return find(id);
  };

  api.route('GET','/workbooks/templates/:kind/',ctx=>{
    const kind=ctx.params.kind;
    if (!['employees','tasks'].includes(kind)) api.fail(404,'NOT_FOUND','Шаблон не найден.');
    if (kind==='employees' && (!api.access.isStaff(ctx.user) || !api.access.hasUpload(ctx.user))) api.fail(403,'FORBIDDEN','Кадровый шаблон доступен в пределах назначенных брендов.');
    if (kind==='tasks' && !api.access.hasView(ctx.user) && !api.access.hasUpload(ctx.user)) api.fail(403,'FORBIDDEN','Недостаточно прав для получения шаблона.');
    const references=[];
    if (kind==='employees') {
      const units=api.all(`SELECT b.id AS brand_id,d.id AS department_id,t.id AS team_id,b.code,d.code AS department,t.code AS team,t.name
        FROM teams t JOIN departments d ON d.id=t.department_id JOIN brands b ON b.id=d.brand_id
        WHERE b.archived_at IS NULL AND d.archived_at IS NULL AND t.archived_at IS NULL ORDER BY b.code,d.code,t.code`);
      references.push({name:'Оргструктура',headers:['brand_code','department_code','team_code','Отдел'],rows:units.filter(row=>api.access.canManageOrg(ctx.user,row)).map(row=>[row.code,row.department,row.team,row.name])});
    } else if (api.access.hasView(ctx.user)) {
      references.push({name:'Сотрудники',headers:['employee_key','full_name','position'],text:[0,2],rows:allResults(api,ctx,'/employees/',{}).results.map(row=>[row.employee_key,row.full_name,row.position])});
    }
    const sheets=[taskSheet(kind==='employees'?'Employees':'Tasks',kind==='employees'?staffHeaders:taskHeaders,[]),...instructions(kind),...references];
    return sendFile(ctx,createXlsx(sheets),`chery-${kind}-template`);
  });

  api.route('POST','/workbooks/imports/',ctx=>{
    const {kind,file,schema_version:sourceSchema}=multipart(api,ctx), key=requestKey(ctx);
    if (!api.access.hasUpload(ctx.user) || (kind==='employees' && !api.access.isStaff(ctx.user))) api.fail(403,'FORBIDDEN','Недостаточно прав для загрузки этих данных.');
    const jobKind=kind==='employees'?'STAFF_IMPORT':'TASK_IMPORT', digest=api.hash(file);
    return api.tx(()=>{
      const old=existing(ctx,jobKind,key,digest);
      if (old) return replyJob(ctx,old,202);
      const repeated=api.get("SELECT id FROM workbook_jobs WHERE owner_id=? AND kind=? AND source_digest=? AND status='COMMITTED' AND created_at>? ORDER BY created_at DESC LIMIT 1",ctx.user.id,jobKind,digest,new Date(Date.now()-30*86400000).toISOString());
      if (repeated && find(repeated.id).owner_epoch===ctx.user.epoch) return replyJob(ctx,owns(ctx,repeated.id),202);
      const {rows,valueColumns,calculationColumns}=readUpload(api,file,kind);
      if (!rows.length) api.fail(422,'EMPTY_WORKBOOK','В книге нет строк для проверки.');
      const {observed,brandIds}=kind==='employees'?{observed:{},brandIds:stageStaff(api,ctx,rows)}:taskPlan(api,ctx,rows,valueColumns);
      const counts=countRows(rows), status=counts.error?'INVALID':'READY';
      const version=calculationColumns?schema_version:valueColumns?'1.1':sourceSchema;
      const options={kind,brand_ids:brandIds,...(kind==='tasks'?{task_scoring_revision:TASK_SCORING_REVISION}:{})};
      const job=insert(ctx,{kind:jobKind,key,digest,source_digest:digest,schema_version:version,options,status,counts,plan:{observed,valueColumns,rows}});
      ctx.audit('IMPORT_PREVIEW','xlsx_job',job.id,{kind,status,counts},null,brandIds);
      return replyJob(ctx,job,202);
    });
  },{multipart:true});
  api.route('GET','/workbooks/jobs/',ctx=>{
    const jobs=api.all('SELECT id FROM workbook_jobs WHERE owner_id=? AND owner_epoch=? ORDER BY created_at DESC,id DESC',ctx.user.id,ctx.user.epoch).map(row=>serial(find(row.id)));
    return api.page(jobs,ctx.query);
  });
  api.route('GET','/workbooks/jobs/:id/',ctx=>replyJob(ctx,owns(ctx,ctx.params.id)));
  api.route('GET','/workbooks/imports/:id/rows/',ctx=>{
    const job=owns(ctx,ctx.params.id);
    if (!job.kind.endsWith('_IMPORT')) api.fail(404,'NOT_FOUND','Импорт не найден.');
    if (job.expires_at<=api.now()) api.fail(410,'WORKBOOK_EXPIRED','Срок хранения предпросмотра истёк.');
    const plan=JSON.parse(job.plan);
    if (job.status==='STALE' || obsoleteTaskPreview(job) || job.status!=='COMMITTED' && !planFresh(job,plan) || !api.access.isAdmin(ctx.user) && (job.scope_version!==api.scopeVersion() || job.scope_date!==api.today())) api.fail(409,'PREVIEW_STALE','Данные или права изменились. Проверьте книгу заново.');
    return api.page(plan.rows.filter(row=>!ctx.query.action || row.action===ctx.query.action).map(({op,percent_fields,...row})=>({...row,ready:row.action!=='ERROR'})),ctx.query);
  });
  api.route('GET','/workbooks/imports/:id/errors/',ctx=>{
    const job=owns(ctx,ctx.params.id);
    if (!job.kind.endsWith('_IMPORT')) api.fail(404,'NOT_FOUND','Импорт не найден.');
    const report=allResults(api,ctx,`/workbooks/imports/${ctx.params.id}/rows/`,{action:'ERROR'});
    return sendFile(ctx,createXlsx([{name:'Errors',headers:['Лист','Строка','Колонка','Код','Сообщение'],rows:report.results.flatMap(row=>row.errors.map(error=>[row.sheet,row.row_no,error.field,error.code,error.message]))}]),'chery-import-errors');
  });
  api.route('POST','/workbooks/imports/:id/commit/',ctx=>{
    const result=api.tx(()=>{
      const job=owns(ctx,ctx.params.id);
      if (!job.kind.endsWith('_IMPORT')) api.fail(404,'NOT_FOUND','Импорт не найден.');
      if (job.status==='COMMITTED') return job;
      if (job.expires_at<=api.now()) api.fail(410,'WORKBOOK_EXPIRED','Срок подтверждения истёк.');
      if (obsoleteTaskPreview(job)) return null;
      const duplicate=api.get("SELECT id FROM workbook_jobs WHERE id<>? AND owner_id=? AND kind=? AND source_digest=? AND owner_epoch=? AND status='COMMITTED' AND created_at>? ORDER BY created_at DESC LIMIT 1",job.id,ctx.user.id,job.kind,job.source_digest,ctx.user.epoch,new Date(Date.now()-30*86400000).toISOString());
      if (duplicate && (api.access.isAdmin(ctx.user) || job.scope_version===api.scopeVersion() && job.scope_date===api.today())) return find(duplicate.id);
      if (job.status==='STALE') return null;
      api.requireMatch(job.version,ctx.match);
      if (job.status!=='READY') api.fail(409,'WORKBOOK_NOT_READY','Исправьте ошибки перед применением.');
      const plan=JSON.parse(job.plan);
      if (!planFresh(job,plan)) {
        api.run("UPDATE workbook_jobs SET status='STALE',version=version+1,error_code='PREVIEW_STALE' WHERE id=?",job.id);
        return null;
      }
      const record={...ctx,audit:(code,type,id,delta={},...tail)=>ctx.audit(code,type,id,{...delta,workbook_id:job.id},...tail)};
      let brandIds;
      if (job.kind==='STAFF_IMPORT') brandIds=staffPlan(api,record,plan.rows,true);
      else {
        const verified=retryTaskPlan(api,record,plan);
        if (!verified) {
          api.run("UPDATE workbook_jobs SET status='STALE',version=version+1,error_code='PREVIEW_STALE' WHERE id=?",job.id);
          return null;
        }
        applyTasks(api,record,verified.rows);
        brandIds=verified.brandIds;
      }
      api.run("UPDATE workbook_jobs SET status='COMMITTED',version=version+1 WHERE id=?",job.id);
      ctx.audit('IMPORT_COMMITTED','xlsx_job',job.id,{counts:JSON.parse(job.counts)},null,brandIds);
      return find(job.id);
    });
    if (!result) api.fail(409,'PREVIEW_STALE','Данные изменились. Загрузите книгу для повторной проверки.');
    return replyJob(ctx,result);
  });

  api.route('POST','/workbooks/exports/',ctx=>api.tx(()=>{
    const {kind,month,quarter,publication_version,approval=false,filters={},detail=false}=ctx.body;
    let {brand_id}=ctx.body;
    const key=requestKey(ctx);
    if (!['tasks','summary'].includes(kind) || Boolean(month)===Boolean(quarter) || kind==='tasks' && !month || typeof approval!=='boolean' || brand_id!==undefined && (!approval || typeof brand_id!=='string') || !filters || typeof filters!=='object' || Array.isArray(filters) || Object.values(filters).some(value=>!['string','boolean','number'].includes(typeof value)) || Object.keys(filters).some(name=>['month','quarter','publication_version','page','page_size','path'].includes(name))) api.fail(400,'INVALID_EXPORT','Выберите вид выгрузки, один период и допустимые фильтры.');
    if (!api.access.hasView(ctx.user) || (approval||publication_version!==undefined) && !api.access.isStaff(ctx.user)) api.fail(403,'FORBIDDEN','Недостаточно прав для выгрузки.');
    const monthlyApproval=approval&&Boolean(month);
    if (approval && (kind!=='summary' || Object.keys(filters).length)) {
      api.fail(400,'INVALID_APPROVAL_EXPORT',monthlyApproval?'Для согласования выгрузите полный месяц по бренду.':'Для согласования выгрузите полный квартал по бренду.');
    }
    if (approval && !brand_id) {
      const assigned=api.access.assignedBrands(ctx.user);
      brand_id=assigned?.length===1?assigned[0]:null;
    }
    if (approval && !brand_id) api.fail(400,'INVALID_APPROVAL_EXPORT','Выберите бренд для согласования.');
    const options={kind,month,quarter,publication_version,approval,brand_id,filters,detail};
    const jobKind=kind==='tasks'?'TASK_EXPORT':'SUMMARY_EXPORT', digest=api.hash(json({options,match:monthlyApproval?ctx.match:null}));
    const old=existing(ctx,jobKind,key,digest);
    if (old) return replyJob(ctx,old,202);
    const query={...Object.fromEntries(Object.entries(filters).map(([k,v])=>[k,String(v)])),...(month?{month}:{quarter}),...(publication_version===undefined?{}:{publication_version:String(publication_version)}),...(approval?{brand_id}:{})};
    let source_etag=null;
    if (monthlyApproval && publication_version===undefined) {
      const current=api.reports.getReadinessTag(month,brand_id,ctx.user);
      if (api.periods.brandMonth(month,brand_id).status==='OPEN') {
        source_etag=current;
        api.requireMatch(source_etag,ctx.match);
      }
    }
    const report=allResults(api,ctx,kind==='tasks'?'/tasks/':month?'/reports/monthly/':'/reports/quarterly/',query);
    const reportBrand=brand_id||filters.brand_id;
    const brandName=reportBrand?api.get(`SELECT name FROM brands WHERE id=? UNION ALL
      SELECT name FROM archived_report_brands WHERE id=? LIMIT 1`,reportBrand,reportBrand)?.name:null;
    const material=kind==='tasks'?taskSheet('Tasks',taskFileHeaders,report.results.map(row=>copyColumns({...withTaskSettings(row),...Object.fromEntries(orgCodes.map(field=>[field,row.org?.[field]]))},taskFileHeaders)))
      :approval?approvalSheet(options,report,brandName):month?monthlySheet(options,report):quarterlySheet(options,report,brandName);
    const units=approval?'Overview: числовые ячейки с процентным форматом (100% = 1)'
      :formatCaption.join(', ')+' — процентные пункты';
    const metadata={name:'Метаданные',headers:['Поле','Значение'],widths:[30,70],rows:[['schema_version',schema_version],['period',month||quarter],['status',report.status||''],['publication_version',report.publication_version||''],['source_etag',source_etag||''],['generated_at',api.now()],['approval',approval?'true':'false'],['Единицы',units]]};
    const id=api.id();
    metadata.rows.unshift(['job_id',id]);
    if (brand_id) metadata.rows.push(['brand_id',brand_id]);
    const sheets=[material,metadata,...(kind==='tasks'?instructions('tasks',{forExport:true}):[])];
    if (quarter && report.results.some(row=>row.calculation_source==='QUARTER_GOALS')) {
      metadata.rows.push(['Quarterly goals','weight_pct и completion_pct: проценты. contribution_pct: процентные пункты.']);
      sheets.push(quarterlyGoalsSheet(quarter,report.results));
    }
    if (detail && month && kind==='summary') {
      const keys=['employee_key','position','task_key','title','weight_pct',...taskSettings,...taskValues,'completion_pct','contribution_pct'];
      const tasks=allResults(api,ctx,'/tasks/',Object.fromEntries(Object.entries(query).filter(([key])=>!['readiness','ordering','q'].includes(key)))).results;
      const eligible=new Set(report.results.map(row=>row.employee_key));
      sheets.push(taskSheet('Details',keys,tasks.filter(task=>eligible.has(task.employee_key)).map(row=>copyColumns(withTaskSettings(row),keys))));
    }
    const brandIds=[...new Set([brand_id,...report.results.flatMap(row=>[row.org?.brand_id,...(row.months||[]).map(entry=>entry.org?.brand_id)])].filter(Boolean))];
    const stamp=api.now();
    const file=createXlsx(sheets), expires=new Date(Date.parse(stamp)+86400000).toISOString();
    api.run("INSERT INTO workbook_jobs(id,owner_id,kind,status,schema_version,request_key,digest,options,source_etag,scope_version,scope_date,owner_epoch,expires_at,created_at,counts,file) VALUES (?,?,?,'COMPLETED',?,?,?,?,?,?,?,?,?,?,?,?)",id,ctx.user.id,jobKind,schema_version,key,digest,json({...options,brand_ids:brandIds}),source_etag,api.scopeVersion(),api.today(),ctx.user.epoch,expires,stamp,json({total:report.results.length}),file);
    ctx.audit('EXPORT_CREATED','xlsx_job',id,{kind:jobKind,month:month??null,quarter:quarter??null,approval,rows:report.results.length},null,brandIds);
    return replyJob(ctx,find(id),202);
  }));
  api.route('GET','/workbooks/exports/:id/file/',ctx=>{
    const job=owns(ctx,ctx.params.id);
    if (!job.kind.endsWith('_EXPORT')) api.fail(404,'NOT_FOUND','Выгрузка не найдена.');
    if (job.expires_at<=api.now()) api.fail(410,'WORKBOOK_EXPIRED','Срок хранения выгрузки истёк.');
    if (!api.access.isAdmin(ctx.user) && (job.scope_version!==api.scopeVersion() || job.scope_date!==api.today())) api.fail(409,'EXPORT_SCOPE_CHANGED','Права или кадровые назначения изменились. Сформируйте выгрузку заново.');
    const data=api.get('SELECT file FROM workbook_jobs WHERE id=?',job.id)?.file;
    if (!data) api.fail(410,'WORKBOOK_EXPIRED','Файл больше недоступен.');
    ctx.audit('EXPORT_DOWNLOADED','xlsx_job',job.id,{},null,JSON.parse(job.options).brand_ids||[]);
    return sendFile(ctx,data,`chery-${job.kind.toLowerCase()}`,job.schema_version);
  });
}
