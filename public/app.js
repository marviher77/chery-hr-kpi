import { completionTone, contributionTone, decimalParts, kpiTone, weightTone } from './metrics.js';
import { normalizeTaskValue, taskPerformance } from './task-math.js';
import { currentLanguage, localeId, setLanguage, t, translateMessage } from './i18n.js';
import { calendarQuarter, parseTaskRoute, quarterMonths, tasksRoute } from './calendar.js';

const app = document.querySelector('#app');
const dialog = document.querySelector('#dialog');
const toast = document.querySelector('#toast');
const state = { user:null, meta:{}, csrf:null, view:'summary', page:1, rowPage:1, month:'', quarter:'', employeeQuarter:'', taskQuarter:'', taskEmployee:'', taskEmployeeId:'', kind:'month', org:{}, filter:{}, order:'', version:'', historyBrand:'', periodBrand:'', periodKind:'month', approval:new Map() };
const h = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const enc = encodeURIComponent;
const numberFormats = new Map();
function numberFormat(digits) {
 const locale=localeId();
 const key=locale+(digits??'');
 if(!numberFormats.has(key))numberFormats.set(key,new Intl.NumberFormat(locale,digits===undefined?{}:{minimumFractionDigits:digits,maximumFractionDigits:digits}));
 return numberFormats.get(key);
}
const number = value => numberFormat().format(value ?? 0);
function percent(value){
 if(value==null||value==='')return '—';
 if(typeof value==='string' && /^\d+(\.\d{1,2})?$/.test(value)){
  const [integer,decimal='']=value.split('.');
  return numberFormat().format(BigInt(integer))+(currentLanguage()==='en'?'.':',')+decimal.padEnd(2,'0')+'%';
 }
 return Number.isFinite(Number(value))?numberFormat(2).format(Number(value))+'%':'—';
}
const points = value => percent(value).replace(/%$/, '');
function kpiValue(value){
 const tone=kpiTone(value);
 return tone?'<strong class="colored-value '+tone+'">'+percent(value)+'</strong>':percent(value);
}
function weightValue(value){
 const tone=weightTone(value);
 return tone?'<strong class="colored-value '+tone+'">'+percent(value)+'</strong>':percent(value);
}
function bonusValue(value){
 const formatted=percent(value);
 return formatted==='—'?formatted:'<strong class="bonus-value">'+formatted+'</strong>';
}
function coefficientValue(value){
 const units=weightHundredths(value);
 if(units===null)return percent(value);
 const tone=units===10000n?'weight-full':units<10000n?'kpi-low':'kpi-high';
 return '<strong class="colored-value '+tone+'">'+percent(value)+'</strong>';
}
function weightHundredths(value){
 const decimal=decimalParts(value);
 return decimal&&decimal.digits<=2?decimal.units*10n**BigInt(2-decimal.digits):null;
}
const percentFromHundredths=value=>`${value<0n?'-':''}${(value<0n?-value:value)/100n}.${String((value<0n?-value:value)%100n).padStart(2,'0')}`;
function describeWeightTotal(element,total,caption){
 const value=total===null?null:percentFromHundredths(total);
 const suffix=total===null?'':total>10000n?t(" · превышение 100%"):total<10000n?t(" · план неполный"):'';
 element.className='notice '+weightTone(value);
 element.textContent=total===null?t("Введите вес с точностью до двух знаков."):`${caption} ${percent(value)}${suffix}`;
}
function fractionText(value){
 if(value==null||value==='')return '—';
 return currentLanguage()==='en'?String(value):String(value).replace('.',',');
}
const date = (value, time=false) => value && Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat(localeId(),{dateStyle:'short',...(time ? {timeStyle:'short'} : {}),timeZone:'Europe/Moscow'}).format(new Date(value)) : '—';
const monthName = id => id ? new Date(id+'-01T12:00:00Z').toLocaleDateString(localeId(),{month:'long',year:'numeric',timeZone:'UTC'}).replace(/\s+г\.$/,'').replace(/^./, value=>value.toUpperCase()) : t("Нет периода");
const quarterName = id => !id?t("Нет периода"):currentLanguage()==='en'?`Q${id.slice(-1)} ${id.slice(0,4)}`:`${id.slice(-1)}${t(" квартал ")}${id.slice(0,4)}`;
const rows = value => Array.isArray(value) ? value : value?.results || [];
const admin = () => state.user?.role === 'ADMIN';
const hr = () => state.user?.role === 'HR';
const employee = () => state.user?.role === 'EMPLOYEE';
const staff = () => admin() || hr();
const audits = () => admin() || hr() && state.user.audit_access===true;
const assignedBrands = () => state.user?.brand_ids || [];
const hasBrands = () => admin() || hr() && assignedBrands().length>0;
const periodAccess = () => hasBrands();
const uploadAccess = () => hasBrands() || (!staff() && (state.user?.upload_scopes || []).length>0);
const viewAccess = () => hasBrands() || employee() || (!staff() && (state.user?.view_scopes || []).length>0);
const recordDeletion = () => admin() || hr() && state.user.delete_records===true;
const labels = {ADMIN:'Администратор', HR:'HR', DIRECTOR:'Директор', DEPARTMENT_DIRECTOR:'Директор', TEAM_LEAD:'Тимлид', OPEN:'Открыт', LOCKED:'Закрыт', PARTIAL:'Частично закрыт', READY:'Готово', INCOMPLETE:'Нужно заполнить', CURRENT:'Готово · открытый', PROVISIONAL:'Предварительный', FINAL:'Итоговый', OUT_OF_EMPLOYMENT:'Вне периода занятости', BUSINESS:'Business', SUPPORT:'Support', ACTIVE:'Активна', INACTIVE:'Отключена', PENDING:'Ожидает активации', COMPLETED:'Готово', COMMITTED:'Применено', INVALID:'Есть ошибки', ERROR:'Ошибка', SUCCESS:'Выполнено', QUEUED:'В очереди', PROCESSING:'Обработка', FAILED:'Ошибка', STALE:'Данные изменились', CREATE:'Создание', UPDATE:'Обновление', UNCHANGED:'Без изменений', NO_TASKS:'Нет задач', NO_PLAN:'Нет задач', TOTAL_WEIGHT_NE_100:'Сумма весов отличается от 100%', MISSING_FACT:'Факт не внесён', FACT_MISSING:'Факт не внесён', TASK_VERSION_CONFLICT:'Версия задачи устарела'};
Object.assign(labels,{EMPLOYEE:'Сотрудник',WEIGHT_TOTAL_INVALID:'Сумма весов отличается от 100%',MISSING_COMPLETION:'Факт не внесён',FAILURE:'Ошибка'});
const label = value => Object.hasOwn(labels,value) ? t(labels[value]) : value || '—';
const pages = {summary:['Сводка','grid'],employees:['Сотрудники','users'],tasks:['Задачи','tasks'],excel:['Excel','file'],periods:['Закрытие периодов','calendar'],org:['Оргструктура','org'],users:['Учётные записи','shield'],audit:['Аудит','clock']};
const pageLabel = id => t(employee()&&id==='tasks'?'Мои задачи':pages[id][0]);
const glyph = {
 logo:'M4 18v-6m5 6V9m5 9V6m5 12V3M3 21h18',grid:'M3 3h7v8H3zm11 0h7v5h-7zM3 15h7v6H3zm11-3h7v9h-7z',
 users:'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-4m-2-12a4 4 0 0 1 0 8M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
 tasks:'M5 4h14v17H5zM9 4V2h6v2M9 10h6m-6 4h6m-6 4h4',file:'M6 3h8l5 5v13H6zM14 3v6h5M9 13h7m-7 4h7',
 calendar:'M3 5h18v16H3zM8 3v4m8-4v4M3 10h18m-12 6 2 2 4-4',org:'M9 3h6v5H9zm-6 13h5v5H3zm13 0h5v5h-5zm-4-8v4m-6 4v-4h12v4',
 shield:'M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11zM9 12l2 2 4-4',
 clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9-5v5l3 2',logout:'M10 17l5-5-5-5m5 5H3m9-8h9v16h-9',
 menu:'M4 6h16M4 12h16M4 18h16',more:'m9 5 7 7-7 7',back:'m15 5-7 7 7 7',download:'M12 3v11m-4-4 4 4 4-4M4 16v4h16v-4',
 check:'m4 12 5 5L20 6',trend:'m3 16 6-6 4 4 8-8m-6 0h6v6',percent:'M10 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm10 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM5 19 19 5',
 search:'M17 11a6 6 0 1 1-12 0 6 6 0 0 1 12 0Zm-1 5 4 4',add:'M12 5v14M5 12h14',close:'m6 6 12 12M6 18 18 6',
 edit:'m6 13-2 7 7-2L21 8l-5-5zM14 5l5 5',lock:'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3',upload:'M12 16V4m-4 4 4-4 4 4M4 16v4h16v-4',
 refresh:'M20 7v5h-5M4 17v-5h5a7 7 0 0 1 7-7 7 7 0 0 1 4 2M4 17a7 7 0 0 0 4 2 7 7 0 0 0 8-5'
};
const icon = id => '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="'+(glyph[id] || glyph.file)+'"/></svg>';
function button(text, action='', value='', css='', ico='', title='') {
 return '<button type="button" class="btn '+css+'" data-action="'+h(action)+'" data-value="'+h(value)+'"'+(title ? ' aria-label="'+h(title)+'" title="'+h(title)+'"' : '')+'>'+(ico ? icon(ico) : '')+h(text)+'</button>';
}
const submit = (text,ico='') => '<button type="submit" class="btn primary">'+(ico ? icon(ico) : '')+h(text)+'</button>';
const href = (text,address,ico='') => '<a class="btn" href="'+h(address)+'">'+(ico ? icon(ico) : '')+h(text)+'</a>';
const pill = (status, text) => '<span class="pill '+({ OPEN:'blue', LOCKED:'good', PARTIAL:'warn', READY:'good', ACTIVE:'good', CURRENT:'blue', INCOMPLETE:'warn', PROVISIONAL:'warn', FINAL:'good', BUSINESS:'blue', COMPLETED:'good', COMMITTED:'good', INVALID:'bad', ERROR:'bad', FAILED:'bad', STALE:'warn', SUCCESS:'good', PENDING:'warn' }[status] || '')+'"><span class="status-dot" aria-hidden="true"></span>'+h(text || label(status))+'</span>';
const opts = (choices,current) => choices.map(([id,text]) => '<option value="'+h(id)+'"'+(String(id) === String(current ?? '') ? ' selected' : '')+'>'+h(text)+'</option>').join('');
function select(name, title, options, value='', placeholder='', attr='') {
 return '<select class="input" name="'+h(name)+'" aria-label="'+h(title)+'" '+attr+'>'+opts(placeholder ? [['',placeholder],...options] : options,value)+'</select>';
}
function field(title,name,{value='',type='text',required=false,placeholder='',options,help='',readonly=false,attr=''}={}) {
 const inputAttr = 'class="input" name="'+h(name)+'" '+(required?'required ':'')+(readonly?'readonly ':'')+(placeholder?'placeholder="'+h(placeholder)+'" ':'')+attr;
 return '<label class="field"><span>'+h(title)+(required?' *':'')+'</span>'+
  (options ? select(name,title,options,value,placeholder,(required?'required ':'')+attr) : type === 'textarea' ? '<textarea '+inputAttr+'>'+h(value)+'</textarea>' :
   '<input type="'+h(type)+'" value="'+h(value)+'" '+inputAttr+'>')+(help?'<small>'+h(help)+'</small>':'')+
   '<small class="error-text" data-field-error="'+h(name)+'" hidden></small></label>';
}
const title = (text,sub='',actions='')=>'<header class="page-title"><div><h1>'+h(text)+'</h1>'+(sub?'<p>'+h(sub)+'</p>':'')+'</div><div class="header-actions">'+actions+'</div></header>';
function panel(title,body,action='',sub='',plain=false,toolbar='') {
 return '<section class="panel"><div class="panel-head"><div><h2>'+h(title)+'</h2>'+(sub?'<p>'+h(sub)+'</p>':'')+'</div><div class="row-actions">'+action+'</div></div>'+toolbar+
 (plain?body:'<div class="panel-body">'+body+'</div>')+'</section>';
}
const empty = (message=t("Нет доступных записей."),reset=false)=>'<div class="empty">'+icon('file')+'<p>'+h(message)+'</p>'+(reset?button(t("Сбросить фильтры"),'reset','','compact'):'')+'</div>';
const notice = (text,warning=false) => '<div class="notice '+(warning?'warning':'')+'">'+h(text)+'</div>';
const detail = pairs => '<dl class="detail-list">'+pairs.map(([name,val,format])=>'<dt>'+h(name)+'</dt><dd>'+(format?format(val):h(val ?? '—'))+'</dd>').join('')+'</dl>';
const eText = error => h(error.message || t("Операция не выполнена."))+(error.requestId?("<span class=\"cell-sub\">"+t("Запрос "))+h(error.requestId)+'</span>':'');
function pagination(data, preview=false, countLabel=t("Строк")) {
 const count=Number(data?.count ?? rows(data).length);
 const current=preview ? state.rowPage : state.page;
 const action=preview ? 'preview-page' : 'page';
 return '<div class="table-foot">'+h(countLabel)+' · '+number(count)+(count>20?'<div class="inline">'+
  (current>1 ? button('',''+action,current-1,'compact icon-button','back',t("Предыдущая страница")):'')+
  t("Страница ")+current+t(" из ")+Math.ceil(count/20)+(current*20<count?button('',action,current+1,'compact icon-button','more',t("Следующая страница")):'')+'</div>':'')+'</div>';
}
function table(headers,tr,footer='',allowReset=false,leadingRow='') {
 return (tr.length ? '<div class="table-wrap" tabindex="0"><table><thead>'+leadingRow+'<tr>'+headers.map(item=>{
  const [text,key] = Array.isArray(item)?item:[item,null];
  const order = state.order === key ? 'ascending' : state.order === '-'+key ? 'descending' : 'none';
  return '<th scope="col"'+(key?' aria-sort="'+order+'"':'')+'>'+(key?'<button class="sort-button" type="button" data-action="sort" data-value="'+h(key)+'">'+h(text)+(order==='ascending'?' ↑':order==='descending'?' ↓':'')+'</button>':h(text))+'</th>';
 }).join('')+'</tr></thead><tbody>'+tr.join('')+'</tbody></table></div>' : empty(undefined,allowReset))+footer;
}
const tr = (...cells)=>'<tr>'+cells.map(cell=>'<td>'+cell+'</td>').join('')+'</tr>';
const org = (row,key)=>row?.org?.[key] ?? row?.assignment?.org?.[key] ?? row?.assignment?.[key] ?? row?.[key] ?? '';
function orgCell(row){
 const brand=org(row,'brand_name')||org(row,'brand_code');
 const parts=[org(row,'department_name')||org(row,'department_code'),org(row,'team_name')||org(row,'team_code')].filter(Boolean);
 return '<strong>'+h(brand||'—')+'</strong>'+(parts.length?'<small class="cell-sub">'+h(parts.join(' / '))+'</small>':'');
}
function person(row,action='employee'){
 const key=row.employee_key ?? row.key;
 const name=row.full_name || key || t("Сотрудник");
 const initials=String(name).trim().split(/\s+/).slice(0,2).map(i=>i[0]).join('');
 const tone=Array.from(String(key)).reduce((sum,char)=>sum+char.charCodeAt(0),0)%4;
 const value=action==='employee-quarter-tasks'?JSON.stringify([key,row.id??row.employee_id??'']):key;
 const description=[key,row.position].filter(Boolean).join(' · ');
 const content='<span class="person-avatar a'+tone+'" aria-hidden="true">'+h(initials)+'</span><span>'+h(name)+'<small class="cell-sub">'+h(description)+'</small></span>';
 return action?'<button class="person-button" type="button" data-action="'+h(action)+'" data-value="'+h(value)+'">'+content+'</button>':'<span class="person-button">'+content+'</span>';
}
async function api(path,{method='GET',body,query={},etag,idempotency}={}){
 const url=new URL('/api/v1/'+path,location.origin);
 for(const [key,value] of Object.entries(query)) if(value!=null&&value!=='') url.searchParams.set(key,value);
 const headers={Accept:'application/json'};
 if(method!=='GET'){
  if(!state.csrf) {const token=await api('auth/csrf/');state.csrf=token.data?.csrf_token || document.cookie.split('; ').find(item=>item.startsWith('csrftoken='))?.split('=')[1];}
  if(state.csrf) headers['X-CSRFToken']=state.csrf;
 }
 if(etag) headers['If-Match']=etag;
 if(idempotency) headers['Idempotency-Key']=idempotency;
 if(body!=null && !(body instanceof FormData)){headers['Content-Type']='application/json';body=JSON.stringify(body);}
 let response;
 try {response=await fetch(url,{method,headers,body,credentials:'same-origin'});} catch {throw new Error(t("Сервис недоступен. Повторите попытку."));}
 const data=response.status===204?null:await response.json().catch(()=>null);
 if(!response.ok) {
  const message=data?.message?translateMessage(data.message):`${t('Запрос завершился с кодом')} ${response.status}.`;
  throw Object.assign(new Error(message),{status:response.status,code:data?.code,requestId:data?.request_id,details:data?.details});
 }
 if(data?.csrf_token) state.csrf=data.csrf_token;
 return {data,etag:response.headers.get('ETag')};
}
async function all(path, query={}) {
 const first=await api(path,{query:{...query,page_size:200}});
 const items=[...rows(first.data)];
 for(let page=2;first.data?.next&&items.length<first.data.count;page++){
  const part=rows((await api(path,{query:{...query,page_size:200,page}})).data);
  if(!part.length) break;
  items.push(...part);
 }
 return items;
}
function flash(text,bad=false){
 toast.textContent=text;toast.hidden=false;toast.classList.toggle('problem',bad);
 clearTimeout(flash.timer);flash.timer=setTimeout(()=>{toast.hidden=true;},5000);
}
function show(title,body,wide=false){
 dialog.classList.toggle('wide',wide);
 dialog.innerHTML='<div class="modal-head"><h2 id="dialog-title">'+h(title)+'</h2>'+button('','close','','quiet icon-button','close',t("Закрыть"))+'</div><div class="modal-body">'+body+'</div>';
 if(!dialog.open) dialog.showModal();
}
const errors='<div class="form-errors" role="alert"></div>';
function bind(form,work){
 form.addEventListener('submit',async event=>{
  event.preventDefault();const submitter=event.submitter || form.querySelector('[type=submit]');if(submitter)submitter.disabled=true;
  const problem=form.querySelector('.form-errors');
  if(problem){problem.replaceChildren();problem.className='form-errors';}
  for(const control of form.querySelectorAll('[aria-invalid]')) control.removeAttribute('aria-invalid');
  for(const hint of form.querySelectorAll('[data-field-error]')) hint.hidden=true;
  try {await work(Object.fromEntries(new FormData(form)),form);}
  catch(error){
   if(!problem){flash(error.message,true);return;}
   problem.className='form-errors error-box';
   problem.innerHTML=eText(error)+(error.status===412?("<span class=\"cell-sub\">"+t("Загрузите актуальные значения перед повторной отправкой.")+"</span>")+button(t("Обновить"),'retry','','compact','refresh'):'');
   const issues=Array.isArray(error.details)?error.details.filter(item=>item?.field).map(item=>[item.field,item.message || label(item.code)]):Object.entries(error.details || {});
   for(const [key,value] of issues){
    const hint=[...form.querySelectorAll('[data-field-error]')].find(item=>item.dataset.fieldError===key);
    if(!hint)continue;hint.textContent=Array.isArray(value)?value.map(translateMessage).join(' '):translateMessage(value);hint.hidden=false;
    form.elements.namedItem(key)?.setAttribute('aria-invalid','true');
   }
  } finally {if(submitter)submitter.disabled=false;}
 });
}
function form(title,content,work,action=t("Сохранить")){
 show(title,'<form class="form">'+content+errors+'<div class="buttons">'+submit(action)+button(t("Отмена"),'close')+'</div></form>');
 const element=dialog.querySelector('form');bind(element,work);return element;
}
async function success(message,reload=false){
 dialog.close();flash(message);if(reload)await context();await render();
}
const completion = value => value == null || value === '' ? t("Не внесено") : percent(value);
const idempotency = () => typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)),v=>v.toString(16).padStart(2,'0')).join('');
const current = row => typeof row==='string'?row:row?.month ?? row?.quarter ?? row?.period ?? row?.id;
const currentMonth = () => state.months?.find(row=>current(row)===state.month);
function storedSummaryQuarter(){
 const id=state.user?.id;
 if(!id)return '';
 try {
  const value=globalThis.localStorage?.getItem(`chery-hrkpi-quarter:${id}`);
  return quarterMonths(value).length?value:'';
 } catch {return '';}
}
function rememberSummaryQuarter(value){
 const id=state.user?.id;
 if(!id||!quarterMonths(value).length)return;
 try {globalThis.localStorage?.setItem(`chery-hrkpi-quarter:${id}`,value);}
 catch { /* The selected quarter remains available in this session. */ }
}
const periodOptions = kind => (kind==='quarter'?state.quarters:state.months).map(row=>[current(row),kind==='quarter'?quarterName(current(row)):monthName(current(row))]);
const periodLabel = kind => t(kind==='quarter'?'Квартал':'Месяц');
const selection = ({switchKind=false,kind=state.kind,kindAction='kind',status='',version='',history=false,brand=''}={}) => '<div class="period-row"><div class="period-controls">'+
 (switchKind?'<div class="segment" aria-label="'+h(t("Тип периода"))+'" role="group">'+['month','quarter'].map(id=>'<button type="button" data-action="'+kindAction+'" data-value="'+id+'" aria-pressed="'+(kind===id)+'">'+h(periodLabel(id))+'</button>').join('')+'</div>':'')+
 (switchKind&&kind==='quarter' ? select('quarter',periodLabel('quarter'),periodOptions('quarter'),state.quarter,state.quarters.length?'':t("Нет кварталов"),'data-period="quarter"') :
   select('month',periodLabel('month'),periodOptions('month'),state.month,state.months.length?'':t("Нет месяцев"),'data-period="month"'))+brand+
 (status?pill(status):'')+(version?("<span class=\"cell-sub\">"+t("Версия "))+h(version)+'</span>':'')+'</div>'+
 (history&&periodAccess()?button(t("История версий"),'history','','compact','clock'):'')+'</div>';
async function context(){
 if(employee()){
  state.months=await all('months/');state.quarters=[];state.org={brands:[],departments:[],teams:[]};
 }else{
  [state.months,state.quarters,state.org.brands,state.org.departments,state.org.teams]=await Promise.all([
   all('months/'),all('quarters/'),...['brands','departments','teams'].map(kind=>all('org/'+kind+'/',staff()?{include_archived:true}:{}))
  ]);
 }
 const sort=(a,b)=>String(current(b)).localeCompare(String(current(a)));
 state.months.sort(sort);state.quarters.sort(sort);
 if(!state.months.some(row=>current(row)===state.month)){
  const today=state.meta.today?.slice(0,7);
  state.month=current(state.months.find(row=>current(row)===today)||state.months.find(row=>row.status==='OPEN')||state.months[0])||'';
 }
 if(!state.quarters.some(row=>current(row)===state.quarter)){
  const saved=storedSummaryQuarter();
  const active=calendarQuarter(state.month);
  state.quarter=current(state.quarters.find(row=>current(row)===saved)||state.quarters.find(row=>current(row)===active)||state.quarters[0])||'';
 }
 if(!state.org.brands.some(row=>row.id===state.periodBrand))state.periodBrand=state.org.brands[0]?.id || '';
 if(!state.org.brands.some(row=>row.id===state.historyBrand))state.historyBrand='';
}
const query = extra => ({...state.filter,page:state.page,page_size:20,ordering:state.order,...extra});
const search = placeholder => '<label class="search-field">'+icon('search')+'<input class="input" type="search" name="q" aria-label="'+h(placeholder)+'" placeholder="'+h(placeholder)+'" value="'+h(state.filter.q)+'"></label>';
const unit = (type,id) => (state.org[type]||[]).find(row=>row.id===id);
const unitName = row => row?.name || row?.code || '';
function unitLabel(type,row){
 if(type==='brands')return unitName(row);
 const dep=type==='teams'?unit('departments',row.department_id):row;
 const brand=unit('brands',dep?.brand_id || row.brand_id);
 const parts=[unitName(brand)||row.brand_name||row.brand_code,unitName(dep)||row.department_name||row.department_code];
 if(type==='teams')parts.push(unitName(row));
 return parts.filter(Boolean).join(' / ');
}
function unitChoices(type,items){
 return [...new Map(items.map(row=>[row.id,unitLabel(type,row)])).entries()];
}
const options = (type, allowed=()=>true) => unitChoices(type,(state.org[type]||[]).filter(allowed));
const live = row => !row.archived_at&&!row.archived;
const categoryOptions=[['BUSINESS','Business'],['SUPPORT','Support']];
function filters({placeholder=t("Сотрудник или табельный номер"),categories=true,extra='',scope=true,brandId=''}={}){
 const f=state.filter;
 const constraint='data-filter';
 const parent=id=>unit('departments',id)?.brand_id;
 const brand=brandId||f.brand_id;
 return '<form class="toolbar" data-filters role="search">'+search(placeholder)+(scope?
  (brandId?'':select('brand_id',t("Бренд"),options('brands'),f.brand_id,t("Все бренды"),constraint))+
  select('department_id',t("Департамент"),options('departments',row=>!brand||row.brand_id===brand),f.department_id,t("Все департаменты"),constraint)+
  select('team_id',t("Отдел"),options('teams',row=>(!f.department_id||row.department_id===f.department_id)&&(!brand||parent(row.department_id)===brand)),f.team_id,t("Все отделы"),constraint):'')+
  (categories?select('category',t("Категория"),categoryOptions,f.category,t("Все категории"),constraint):'')+extra+
 ("<button class=\"btn compact\" type=\"submit\">"+t("Найти")+"</button>")+(Object.values(f).some(Boolean)?button(t("Сбросить"),'reset','','quiet compact'):'')+'</form>';
}
const metric=(name,value,note,ico,tone='')=>'<article class="metric"><div class="metric-head">'+h(name)+'<span class="metric-icon '+tone+'">'+icon(ico)+'</span></div><div class="metric-value">'+value+'</div><div class="metric-note">'+h(note)+'</div></article>';
function brand(){return '<a class="brand" href="#'+(employee()?'tasks':'summary')+'"><span class="brand-logo">'+icon('logo')+'</span><span><span class="brand-title">Chery</span><span class="brand-description">HR KPI</span></span></a>';}
function nav(arr){return '<div class="nav">'+arr.map(id=>'<a class="nav-link" href="#'+id+'"'+(state.view===id?' aria-current="page"':'')+'>'+icon(pages[id][1])+h(pageLabel(id))+'</a>').join('')+'</div>';}
function languageSwitch(className=''){
 return '<div class="segment language-switch '+className+'" role="group" aria-label="'+h(t('Язык интерфейса'))+'">'+
  [['ru','RU'],['en','ENG']].map(([language,title])=>'<button type="button" data-action="language" data-value="'+language+'" lang="'+language+'" aria-pressed="'+String(currentLanguage()===language)+'">'+title+'</button>').join('')+'</div>';
}
function markDocumentLanguage(){
 if(document.documentElement)document.documentElement.lang=currentLanguage();
}
function shell(){
 const active=pageLabel(state.view);
 const { user }=state;
 const scope=admin()?t("Все бренды"):hr()?assignedBrands().map(id=>unitName(unit('brands',id))).filter(Boolean).join(', ')||t("Бренды не назначены"):employee()?t("Только свои задачи"):
  `${t("Просмотр: ")}${number(user.view_scopes?.length)}${t(" · Загрузка: ")}${number(user.upload_scopes?.length)}`;
 const management=[...(periodAccess()?['periods']:[]),...(staff()?['org','users']:[]),...(audits()?['audit']:[])];
 document.title=active+' · Chery HR KPI';
 app.innerHTML='<div class="layout"><aside class="sidebar" id="sidebar">'+brand()+("<nav aria-label=\""+t("Разделы")+"\"><div class=\"nav-group\"><p class=\"nav-title\">"+t("Рабочая область")+"</p>")+
  nav(employee()?['tasks']:['summary','employees','tasks','excel'])+'</div>'+(management.length?("<div class=\"nav-group\"><p class=\"nav-title\">"+t("Управление")+"</p>")+nav(management)+'</div>':'')+
  '</nav><div class="side-foot">'+icon('shield')+h(state.meta.demo?t("Демонстрационный режим"):t("Внутренний контур"))+'</div></aside><div class="workspace">'+
  '<header class="topbar"><div class="inline">'+button('','menu','','quiet icon-button mobile-menu','menu',t("Открыть меню"))+'<div class="breadcrumb"><span>HR KPI</span>'+icon('more')+'<strong>'+h(active)+'</strong></div></div>'+
  '<div class="top-profile"><span class="profile-icon" aria-hidden="true">'+(admin()?t("АД"):hr()?'HR':employee()?t("С"):user.role==='TEAM_LEAD'?t("ТЛ"):t("Д"))+'</span><div class="profile-details"><strong>'+h(user.email)+'</strong><small title="'+h(scope)+'">'+h(label(user.role)+' · '+scope)+'</small></div>'+
  languageSwitch()+button('','logout','','quiet icon-button','logout',t("Выйти"))+("</div></header><main class=\"content\" id=\"content\"><div class=\"empty\" role=\"status\">"+t("Загрузка данных…")+"</div></main></div></div>");
}
function authView(){
 document.title=t("Вход · Chery HR KPI");
 const mode=state.authMode || 'login';
 const login=mode==='login';
 const reset=mode==='reset';
 const authTitle=login?t("Вход в систему"):reset?t("Восстановление пароля"):t("Установка нового пароля");
 app.innerHTML='<div class="auth-screen"><aside class="auth-identity"><div>'+brand()+("</div><div><h1>"+t("Задачи и KPI")+"</h1><p>"+t("Внутренняя HR-система Chery")+"</p></div><p class=\"auth-brands\">JELAND · TENET · ESTEO · TENET PLUS</p></aside>")+
  '<main class="auth-main">'+languageSwitch('auth-language')+'<section class="auth-card"><h2>'+authTitle+'</h2><p>'+h(login?t("Войдите с корпоративной учётной записью."):reset?t("Укажите корпоративную почту."):t("Введите пароль длиной от 12 символов."))+'</p><form class="form">'+
  (login||reset?field(t("Корпоративный email"),'email',{type:'email',required:true,placeholder:'name@company.ru',attr:'autocomplete="username"'}):'')+
  (!reset?field(login?t("Пароль"):t("Новый пароль"),'password',{type:'password',required:true,attr:'autocomplete="'+(login?'current-password':'new-password')+'"'}):'')+
  errors+submit(login?t("Войти"):reset?t("Продолжить"):t("Сохранить пароль"))+'</form><div class="auth-actions">'+
  (login?button(t("Восстановить пароль"),'auth-reset','','quiet'):button(t("Ко входу"),'auth-login','','quiet'))+'</div></section></main></div>';
 const authForm=app.querySelector('form');
 if(reset&&state.authResetMessage){authForm.outerHTML=notice(translateMessage(state.authResetMessage));return;}
 bind(authForm,async (body,form)=>{
  if(login){
   const {data}=await api('auth/login/',{method:'POST',body});
   state.user=data.user || data;
   await context().catch(error=>flash(error.message,true));
   await navigate();
  } else if(reset){
   const {data}=await api('auth/password/reset-request/',{method:'POST',body});
   state.authResetMessage=data?.message || t("Для восстановления доступа обратитесь к администратору.");
   form.outerHTML=notice(translateMessage(state.authResetMessage));
  } else {
   await api('auth/password/'+mode+'/',{method:'POST',body:{token:decodeURIComponent(location.hash.slice(1)),new_password:body.password}});
   history.replaceState(null,'','/');
   state.authMode='login';authView();flash(t("Пароль сохранён. Войдите с новым паролем."));
  }
 });
}
const avg=(data,key)=>{
 const values=data.map(row=>row[key]).filter(item=>item!=null);
 return values.length?values.reduce((sum,val)=>sum+Number(val),0)/values.length:null;
};
function brandBars(items) {
 return '<div class="brand-bars">'+items.map(row=>{
  const total=Number(row.eligible_count||0);
  const ready=Number(row.ready_count||0);
  const name=row.brand_name || row.brand_code;
  return '<div class="brand-stat"><div class="bar-head"><strong>'+h(name)+'</strong><span>'+number(ready)+' / '+number(total)+'</span></div><progress value="'+ready+'" max="'+Math.max(1,total)+'" aria-label="'+h(t("Готовность ")+name)+'"></progress></div>';
 }).join('')+'</div>';
}
const chartLegend=()=>("<div class=\"kpi-legend\" aria-hidden=\"true\"><span>"+t("● KPI месяца")+"</span><span>– – 100%</span><span>· · 80%</span></div>");
function kpiChart(months,quarter=state.quarter){
 const match=String(quarter).match(/^(\d{4})-Q([1-4])$/);
 if(!match)return '';
 const start=(Number(match[2])-1)*3+1;
 const values=new Map((months||[]).map(row=>[row.month,row]));
 const monthFormat=new Intl.DateTimeFormat(localeId(),{month:'short',timeZone:'UTC'});
 const points=[0,1,2].map(index=>{
  const month=`${match[1]}-${String(start+index).padStart(2,'0')}`;
  const row=values.get(month);
  const kpi=row?.state==='OUT_OF_EMPLOYMENT'?null:row?.kpi_pct;
  const value=kpi!=null&&Number.isFinite(Number(kpi))?Number(kpi):null;
  return {month,short:monthFormat.format(new Date(month+'-01T12:00:00Z')).replace(/\.$/,''),kpi:value,x:21+66*index,raw:kpi};
 });
 const height=27,baseline=34;
 const max=Math.max(105,...points.map(point=>point.kpi??0));
 const min=Math.min(0,...points.map(point=>point.kpi??0));
 const y=value=>(baseline-height*(value-min)/(max-min)).toFixed(2);
 const segments=[];
 for(const [index,point] of points.entries()){
  const previous=points[index-1];
  if(point.kpi!==null&&previous?.kpi!=null)segments.push(`<line class="kpi-chart-series" x1="${previous.x}" y1="${y(previous.kpi)}" x2="${point.x}" y2="${y(point.kpi)}"/>`);
 }
 const references=[100,80].map(threshold=>`<line class="kpi-chart-threshold kpi-chart-threshold-${threshold}" x1="21" y1="${y(threshold)}" x2="153" y2="${y(threshold)}${("\"><title>"+t("Порог "))}${threshold}%</title></line>`).join('');
 const dots=points.map(point=>point.kpi===null?'':`<circle class="${kpiTone(point.raw)}" cx="${point.x}" cy="${y(point.kpi)}" r="3.4"><title>${h(monthName(point.month))} · ${percent(point.raw)}</title></circle>`).join('');
 const monthsText=points.map(point=>`<text x="${point.x}" y="49" text-anchor="middle">${h(point.short)}</text>`).join('');
 const description=points.map(point=>`${monthName(point.month)} ${point.kpi===null?t("нет данных"):percent(point.raw)}`).join(', ');
 return `<svg class="kpi-chart" viewBox="0 0 174 53" role="img" aria-label="${h(`${t("KPI по месяцам. ")}${description}${t(". Пороги 80 и 100 процентов.")}`)}">${references}${segments.join('')}${dots}${monthsText}</svg>`;
}
const historyScope=()=>state.version?{publication_version:state.version,brand_id:state.historyBrand}:{};
async function summaryView(){
 const monthly=state.kind==='month';
 const id=monthly?state.month:state.quarter;
 const extraExport=(monthly?button(t("Excel с задачами"),'export-summary-detail','','','download'):'')+
  (periodAccess()?button(t("На согласование"),'approval-export','','','download'):'');
 const controls=title(t("Сводка KPI"),t("Выполнение задач и ставки премий по сотрудникам"),id&&viewAccess()?extraExport+button(t("Выгрузить Excel"),'export-summary','','primary','download'):'');
 if(!id) return controls+selection({switchKind:true})+panel(t("Результаты"),empty(t("Создайте календарный месяц, чтобы начать работу.")),periodAccess()?button(t("Создать месяц"),'add-period','','primary','add'):'');
 const scoped=Object.values(state.filter).some(Boolean);
 const [report,ready]=await Promise.all([
  api('reports/'+(monthly?'monthly/':'quarterly/'),{query:query({[state.kind]:id,...historyScope()})}),
  monthly&&periodAccess()&&!state.version&&!scoped ? Promise.all(options('brands').map(async ([brand_id,name])=>{
   const result=await api('months/'+enc(id)+'/readiness/',{query:{page_size:1,brand_id}}).catch(()=>null);
   return result?{brand_name:name,...result.data}:null;
  })):[]
 ]);
 const reportRows=rows(report.data);
 const data=report.data;
 const summary=data.summary || data.counters || {};
 const employeeCount=Number(summary.eligible_count ?? data.count);
 const nReady=Number(summary.ready_count ?? reportRows.filter(row=>row.readiness==='READY' || row.status==='LOCKED').length);
 const allData=summary.avg_kpi_pct!=null || employeeCount<=reportRows.length;
 const avgNote=allData?t("По выбранной области"):t("По строкам на странице");
 const quality=monthly?pill('INCOMPLETE',t("Неполный план: ")+number(summary.invalid_weight_count))+pill('INCOMPLETE',t("Без факта: ")+number(summary.missing_fact_count)):'';
 const readyBrands=ready.filter(Boolean);
 const banner=readyBrands.length?panel(t("Готовность по брендам"),brandBars(readyBrands),button(t("Проверить период"),'go-periods','','compact','more'),t("Сотрудники с полным планом и заполненным фактом")):'';
 const tableRows=reportRows.map(row=>tr(person(row,'report-detail'),orgCell(row),pill(row.category),
  ...(monthly?[weightValue(row.total_weight_pct)]:[]),
  monthly?kpiValue(row.kpi_pct):'<div class="quarter-kpi">'+kpiValue(row.kpi_pct)+kpiChart(row.months,id)+'</div>',
  ...(monthly?[bonusValue(row.bonus_pct)]:[bonusValue(row.accrued_bonus_pct),'<div class="coefficient-cell">'+coefficientValue(row.coefficient_pct)+
   (row.can_edit_coefficient?button(t("Изменить"),'coefficient-edit',JSON.stringify([id,row.employee_key]),'compact','edit'):'')+'</div>',bonusValue(row.final_bonus_pct)]),
  pill(monthly?(row.readiness || (row.status==='LOCKED'?'READY':'INCOMPLETE')):row.kpi_pct==null?'INCOMPLETE':'READY')));
 const version=state.version?`${data.publication_version || state.version} · ${unitName(unit('brands',state.historyBrand))}`:data.publication_version;
 return controls+selection({switchKind:true,status:data.status,version,history:true})+
  '<div class="metric-grid">'+metric(t("Сотрудники"),number(employeeCount),t("В выбранной области"),'users')+
    metric(t("Результаты готовы"),number(nReady)+' <span>/ '+number(employeeCount)+'</span>',t("Все веса и факты внесены"),'check','green')+
    metric(t("Средний KPI"),kpiValue(summary.avg_kpi_pct ?? avg(reportRows,'kpi_pct')),avgNote,'trend','violet')+
    metric(monthly?t("Средняя премия"):t("Средний итоговый бонус"),bonusValue(monthly?summary.avg_bonus_pct??avg(reportRows,'bonus_pct'):summary.avg_final_bonus_pct??avg(reportRows,'final_bonus_pct')),avgNote,'percent','sun')+'</div>'+
  banner+panel(t("Результаты сотрудников"),table([[t("Сотрудник"),'full_name'],t("Подразделение"),t("Категория"),...(monthly?[t("Сумма весов")]:[]),[monthly?'KPI':t("KPI за квартал"),'kpi_pct'],
   ...(monthly?[[t("Премия"),'bonus_pct']]:[[t("Начисленный бонус"),'accrued_bonus_pct'],[t("Коэффициент"),'coefficient_pct'],[t("Итоговый бонус"),'final_bonus_pct']]),t("Готовность")],tableRows,pagination(data),scoped),monthly?quality:chartLegend(),'',true,
   filters({categories:monthly,brandId:state.version?state.historyBrand:'',extra:monthly?select('readiness',t("Готовность"),[['READY',t("Готово")],['INCOMPLETE',t("Нужно заполнить")]],state.filter.readiness,t("Любая готовность"),'data-filter'):''}));
}
let renderNumber=0;
async function render(){
 if(!state.user){authView();return;}
 const id=++renderNumber;
 shell();
 try{
  const renderers={summary:summaryView,employees:()=>employeesView(),tasks:()=>tasksView(),excel:()=>excelView(),periods:()=>periodsView(),org:()=>orgView(),users:()=>usersView(),audit:()=>auditView()};
  const body=await renderers[state.view]();
  if(id===renderNumber){
   app.querySelector('#content').innerHTML=body;
   if(state.view==='excel')bindExcel();
  }
 } catch(error) {
  if(id!==renderNumber)return;
  if(error.status===401){state.user=null;state.csrf=null;authView();return;}
  app.querySelector('#content').innerHTML=title(pageLabel(state.view))+panel(t("Данные недоступны"),'<div class="error-box">'+eText(error)+'</div>',button(t("Повторить"),'retry','','','refresh'));
 }
}
async function navigate(){
 if(!state.user)return;
 const [key,params]=location.hash.slice(1).split('?');
 const allow=Object.hasOwn(pages,key)&&(key!=='periods'||periodAccess())&&(!['org','users'].includes(key)||staff())&&(key!=='audit'||audits());
 const next=employee()?'tasks':allow?key:'summary';
 if(next!==state.view) {state.view=next;state.page=1;state.filter={};state.order='';state.version='';}
 if(next==='tasks'){
  const {quarter,employeeKey,employeeId}=parseTaskRoute(employee()?undefined:params);
  if(quarter!==state.taskQuarter||employeeKey!==state.taskEmployee||employeeId!==state.taskEmployeeId)state.page=1;
  state.taskQuarter=quarter;state.taskEmployee=employeeKey;state.taskEmployeeId=employeeId;
 }
 await render();
}
async function boot(){
 markDocumentLanguage();
 const spinner=app.querySelector('.boot');
 if(spinner)spinner.textContent=t('Загрузка HR KPI…');
 document.title=t('Сводка')+' · Chery HR KPI';
 const meta=await api('meta/').then(item=>item.data).catch(()=>({}));
 state.meta=meta || {};
 const passwordPath=location.pathname.match(/^\/password\/(activate|reset-confirm)\/?$/);
 if(passwordPath){state.authMode=passwordPath[1];authView();return;}
 try {
  const {data}=await api('auth/me/');state.user=data.user || data;
 }catch(error){
  authView();if(error.status!==401)flash(error.message,true);return;
 }
 await context().catch(error=>flash(error.message,true));
 await navigate();
}
app.addEventListener('change', async event=>{
 const input=event.target;
 if(input.matches('[data-employee-period]')){
  const [year,part]=directoryQuarter().split('-Q');
  state.employeeQuarter=input.name==='year'?`${input.value}-Q${part}`:`${year}-Q${input.value}`;
  await render();
 } else if(input.matches('[data-task-quarter]')){
  await go(tasksRoute({quarter:input.value,employeeKey:state.taskEmployee,employeeId:state.taskEmployeeId}));
 } else if(input.matches('[data-period-brand]')){
  state.periodBrand=input.value;
  state.filter={};state.page=1;await render();
 } else if(input.matches('[data-period]')){
  state[input.dataset.period]=input.value;
  if(input.dataset.period==='quarter' && state.view==='summary') {
   state.employeeQuarter=input.value;
   rememberSummaryQuarter(input.value);
  }
  state.version='';state.page=1;await render();
 } else if(input.matches('[data-filter]')){
  const form=input.form;
  if(form?.elements.q)state.filter.q=form.elements.q.value.trim();
  state.filter[input.name]=input.value;
  if(input.name==='brand_id'){delete state.filter.department_id;delete state.filter.team_id;}
  if(input.name==='department_id')delete state.filter.team_id;
  state.page=1;await render();
 }
});
app.addEventListener('submit',async event=>{
 if(!event.target.matches('[data-filters]'))return;
 event.preventDefault();
 state.filter=Object.fromEntries([...new FormData(event.target)].map(([key,val])=>[key,val.trim()]).filter(([,val])=>val));
 state.page=1;await render();
});
window.addEventListener('hashchange',navigate);
async function go(view){
 if(location.hash==='#'+view)await navigate();
 else location.hash=view;
}
document.addEventListener('click',async event=>{
 const target=event.target.closest('[data-action]');
 if(!target)return;
 const {action,value}=target.dataset;
 try{
  switch(action){
   case 'language':{
    if(!setLanguage(value))break;
    const fields=state.user?['q']:['email','password'];
    const draft=fields.map(name=>[name,app.querySelector(`[name="${name}"]`)?.value]);
    markDocumentLanguage();
    await render();
    for(const [name,previous] of draft){
     const control=app.querySelector(`[name="${name}"]`);
     if(control&&typeof previous==='string')control.value=previous;
    }
    app.querySelector(`[data-action="language"][data-value="${currentLanguage()}"]`)?.focus?.();
    break;
   }
   case 'menu':app.querySelector('.layout').classList.toggle('menu-open');break;
   case 'close':dialog.close();break;
   case 'retry':
    if(dialog.open && state.retryDialog){await state.retryDialog();break;}
    dialog.close();
    if(!state.months)await context();
    await render();break;
   case 'auth-reset':state.authResetMessage=null;state.authMode='reset';authView();break;
   case 'auth-login':history.replaceState(null,'','/');state.authResetMessage=null;state.authMode='login';authView();break;
   case 'logout':
    await api('auth/logout/',{method:'POST'});resetLogin();break;
   case 'kind':
    state.kind=value;state.version='';state.page=1;state.order='';delete state.filter.category;delete state.filter.readiness;await render();break;
   case 'period-kind':
    state.periodKind=value;state.page=1;state.order='';state.filter={};await render();break;
   case 'page':state.page=Number(value);await render();break;
   case 'preview-page':state.rowPage=Number(value);await render();break;
   case 'sort':state.order=state.order===value?'-'+value:value;state.page=1;await render();break;
   case 'reset':state.filter={};state.page=1;await render();break;
   case 'go-periods':await go('periods');break;
   case 'history':await historyDialog();break;
   case 'release':{
    const [brand='',version='']=value?JSON.parse(value):[];
    state.version=version;state.historyBrand=version?brand:'';state.page=1;
    delete state.filter.brand_id;delete state.filter.department_id;delete state.filter.team_id;
    dialog.close();await render();break;
   }
   case 'employee':await employeeCard(value);break;
   case 'employee-new':await employeeForm();break;
   case 'employee-edit':await employeeForm(value);break;
   case 'employee-assign':await employeeAssignment(value);break;
   case 'employee-end':await employeeAssignment(value,true);break;
   case 'employee-archive':{const [key,archive]=JSON.parse(value);await employeeArchive(key,archive);break;}
   case 'employee-delete':await employeeDelete(value);break;
   case 'assignment-cancel':{const [key,id]=JSON.parse(value);await cancelAssignment(key,id);break;}
   case 'employee-quarter-tasks':{const [employeeKey,employeeId]=JSON.parse(value);dialog.close();await go(tasksRoute({quarter:directoryQuarter(),employeeKey,employeeId}));break;}
   case 'employee-tasks':dialog.close();await go(tasksRoute({quarter:state.view==='tasks'?state.taskQuarter:'',employeeKey:value,employeeId:state.taskEmployee===value?state.taskEmployeeId:''}));break;
   case 'unfilter-tasks':await go(tasksRoute({quarter:state.taskQuarter}));break;
   case 'tasks-month-mode':await go(tasksRoute({employeeKey:state.taskEmployee,employeeId:state.taskEmployeeId}));break;
   case 'report-detail':await reportDetail(value);break;
   case 'task-new':await chooseTaskMonth(month=>taskEditor(value,undefined,undefined,month));break;
   case 'task-edit':{const [key,task,month]=JSON.parse(value);await taskEditor(key,task,undefined,month);break;}
   case 'task-remove':{const [key,task,month]=JSON.parse(value);await removeTask(key,task,month);break;}
   case 'task-weights':await chooseTaskMonth(month=>editWeights(value,month));break;
   case 'task-by-key':await chooseTaskMonth(taskByKey);break;
   case 'coefficient-edit':await editCoefficient(...JSON.parse(value));break;
   case 'export-summary':await summaryExport();break;
   case 'export-summary-detail':await summaryExport(true);break;
   case 'export-tasks':await chooseTaskMonth(month=>createExport({kind:'tasks',month,filters:{...reportFilters(),...(state.taskEmployee?{employee_key:state.taskEmployee}:{})}}),{includeClosed:true});break;
   case 'add-period':addPeriod();break;
   case 'approval-export':approvalExport();break;
   case 'period-lock':await lockPeriod();break;
   case 'period-reopen':await reopenPeriod();break;
   case 'quarter-lock':await changeQuarterStatus('lock');break;
   case 'quarter-reopen':await changeQuarterStatus('reopen');break;
   case 'preview-refresh':await render();break;
   case 'open-workbook':state.workbook=value;state.rowPage=1;await render();break;
   case 'download-file':await download(value);break;
   case 'commit-import':await commitImport();break;
   case 'unit-new':await unitForm(value);break;
   case 'toggle-org':state.orgActive=!state.orgActive;await render();break;
   case 'unit-edit':{const [kind,id]=JSON.parse(value);await unitForm(kind,id);break;}
   case 'unit-delete':{const [kind,id]=JSON.parse(value);await unitDelete(kind,id);break;}
   case 'account-new':await accountForm();break;
   case 'account-edit':await accountForm(value);break;
   case 'account-delete':await accountDelete(value);break;
   case 'account-link':{const [id,type]=JSON.parse(value);await accountLink(id,type);break;}
   case 'copy-link':{
    const input=dialog.querySelector('[name=link]');
    input.select();
    if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(input.value);flash(t("Ссылка скопирована."));}
    break;
   }
   case 'audit-detail':await auditDetail(value);break;
   case 'audit-restore':await confirmAuditRestore(value);break;
  }
 }catch(error){flash(error.message+(error.requestId?' · '+error.requestId:''),true);}
});
dialog.addEventListener('close',()=>{state.retryDialog=null;});
boot();

function resetLogin(){
 state.user=null;state.csrf=null;state.authMode='login';state.workbook=null;state.taskEmployee='';state.taskEmployeeId='';state.taskQuarter='';state.employeeQuarter='';state.quarter='';
 state.filter={};state.order='';state.version='';state.historyBrand='';state.periodBrand='';state.periodKind='month';state.page=1;state.approval.clear();dialog.close();authView();
}

const directoryQuarter=()=>state.employeeQuarter||storedSummaryQuarter()||calendarQuarter(state.meta.today)||state.quarter;
function employeePeriods(){
 const [year,part]=directoryQuarter().split('-Q');
 const years=[...new Set([year,calendarQuarter(state.meta.today).slice(0,4),...(state.quarters||[]).map(row=>current(row).slice(0,4))].filter(Boolean))].sort().reverse();
 return '<div class="period-row"><div class="period-controls">'+
  select('year',t("Год"),years.map(value=>[value,value]),year,'','data-employee-period')+
  select('quarter',t("Квартал"),['1','2','3','4'].map(value=>[value,quarterName(`${year}-Q${value}`)]),part,'','data-employee-period')+'</div></div>';
}
async function employeesView(){
 const {data}=await api('employees/',{query:query({include_inactive:staff()?'true':''})});
 const items=rows(data).map(row=>tr(person(row,'employee-quarter-tasks'),orgCell(row),pill(row.category),pill(row.is_active?'ACTIVE':'INACTIVE',row.archived_at?t("В архиве"):row.is_active?t("Работает"):t("Назначение завершено")),
  row.assignment?.effective_from?date(row.assignment.effective_from):'—',button(t("Карточка"),'employee',row.employee_key,'compact','more')));
 return title(t("Сотрудники"),t("Кадровый справочник и задачи за выбранный квартал"),hasBrands()?button(t("Добавить сотрудника"),'employee-new','','primary','add'):'')+employeePeriods()+
 panel(t("Кадровый список"),table([[t("Сотрудник"),'full_name'],t("Подразделение"),t("Категория"),t("Статус"),t("Начало назначения"),t("Действия")],items,pagination(data),true),'','',true,
  filters({placeholder:t("Сотрудник, должность или табельный номер"),extra:staff()?select('is_active',t("Занятость"),[['true',t("Работают")],['false',t("Назначения завершены")]],state.filter.is_active,t("Любая занятость"),'data-filter')+
   select('include_archived',t("Архив"),[['true',t("Включая архив")]],state.filter.include_archived,t("Без архивных"),'data-filter'):''}));
}
const employeePath=key=>'employees/'+enc(key)+'/';
const monthPath=(month=state.month)=> 'months/'+enc(month)+'/';
const quarterPath=(quarter=state.quarter)=> 'quarters/'+enc(quarter)+'/';
const reportEmployeePath=(key,month)=>monthPath(month)+'employees/'+enc(key)+'/';
const taskPath=(key,task,month)=>reportEmployeePath(key,month)+'tasks/'+(task?enc(task)+'/':'');
const editable=row=>row?.can_edit===true;
function issueText(row){
 return (row.issues || []).map(item=>label(item.code || item)).join(' · ') || (row.readiness==='INCOMPLETE'?t("Проверьте вес плана и факт"):'—');
}
async function employeeCard(key){
 const path=employeePath(key);
 const [employee,history,report]=await Promise.all([
  api(path),staff()?all(path+'assignments/'):null,state.month?api(reportEmployeePath(key)).then(result=>result.data).catch(()=>null):null
 ]);
 const row=employee.data;
 const historyTable=history?.length?("<h3>"+t("История назначений")+"</h3>")+table([t("Отдел"),t("Категория"),t("С"),t("До"),t("Действия")],history.map(item=>tr(h(item.team_name||item.team_code||item.team_id),h(label(item.category)),date(item.effective_from),date(item.effective_to),
  item.effective_from>state.meta.today?button(t("Отменить назначение"),'assignment-cancel',JSON.stringify([key,item.id]),'compact danger'):''))):'';
 const reportBlock=report?'<h3>'+h(t("Результаты · ")+monthName(state.month))+'</h3>'+detail([
  [t("Статус"),label(report.status)],[t("Подразделение"),[org(report,'brand_name'),org(report,'department_name'),org(report,'team_name')].filter(Boolean).join(' / ')],['KPI',report.kpi_pct,kpiValue],[t("Премия"),report.bonus_pct,bonusValue]
 ]):'';
 const management=hasBrands()?button(t("Изменить данные сотрудника"),'employee-edit',key,'','edit')+
  (row.archived_at?'':button(row.is_active?t("Перевести"):t("Создать назначение"),'employee-assign',key)+(row.is_active?button(t("Завершить назначение"),'employee-end',key,'danger'):''))+
  button(row.archived_at?t("Восстановить из архива"):t("В архив"),'employee-archive',JSON.stringify([key,!row.archived_at]))+
  (recordDeletion()?button(t("Удалить карточку"),'employee-delete',key,'danger'):''):'';
 show(row.full_name,'<div class="form">'+detail([[t("Табельный номер"),row.employee_key],[t("Должность"),row.position],[t("Бренд"),org(row,'brand_name')],[t("Департамент"),org(row,'department_name')],[t("Отдел"),org(row,'team_name')],[t("Категория"),label(row.category)],[t("Занятость"),row.archived_at?t("В архиве"):row.is_active?t("Работает"):t("Назначение завершено")]])+
  historyTable+reportBlock+'<div class="buttons">'+button(t("Задачи за квартал"),'employee-quarter-tasks',JSON.stringify([key,row.id]),'primary','tasks')+management+'</div></div>',Boolean(history?.length));
}
function availableDepartments(brand=''){
 const brandIDs=new Set((state.org.brands||[]).filter(live).map(row=>row.id));
 return (state.org.departments||[]).filter(row=>live(row)&&brandIDs.has(row.brand_id)&&(!brand||row.brand_id===brand));
}
function availableTeams(dep='',brand=''){
 const deps=new Set(availableDepartments(brand).filter(row=>!dep||row.id===dep).map(row=>row.id));
 return (state.org.teams||[]).filter(row=>live(row)&&deps.has(row.department_id));
}
function assignmentFields(row={},requireReason=false){
 const team=org(row,'team_id');
 const dep=org(row,'department_id');
 const brand=org(row,'brand_id');
 return '<div class="columns">'+field(t("Бренд"),'assignment_brand',{value:brand,options:options('brands',live),placeholder:t("Выберите бренд")})+
 field(t("Департамент"),'assignment_department',{value:dep,options:unitChoices('departments',availableDepartments(brand)),placeholder:t("Выберите департамент")})+'</div>'+
 field(t("Отдел"),'team_id',{required:true,value:team,options:unitChoices('teams',availableTeams(dep,brand)),placeholder:t("Выберите отдел")})+
 field(t("Категория"),'category',{required:true,value:row.category,options:categoryOptions,placeholder:t("Выберите категорию")})+
 '<div class="columns">'+field(t("Начало назначения"),'effective_from',{type:'date',required:true,value:state.meta.today})+
 field(t("Окончание назначения"),'effective_to',{type:'date',help:t("Исключающий конец интервала")})+'</div>'+
 (requireReason?field(t("Причина"),'reason',{required:true,type:'textarea',attr:'maxlength="500"'}):'');
}
function bindOrgOptions(form){
 const {assignment_brand:brand,assignment_department:dep,team_id:team}=form.elements;
 if(!brand||!dep||!team)return;
 brand.addEventListener('change',()=>{
  dep.innerHTML=opts([['',t("Выберите департамент")],...unitChoices('departments',availableDepartments(brand.value))],'');
  team.innerHTML=opts([['',t("Выберите отдел")],...unitChoices('teams',availableTeams('',brand.value))],'');
 });
 dep.addEventListener('change',()=>{
  team.innerHTML=opts([['',t("Выберите отдел")],...unitChoices('teams',availableTeams(dep.value,brand.value))],'');
 });
 team.addEventListener('change',()=>{
  const selected=state.org.teams.find(row=>row.id===team.value);
  const department=state.org.departments.find(row=>row.id===selected?.department_id);
  if(!department)return;
  brand.value=department.brand_id;
  dep.innerHTML=opts([['',t("Выберите департамент")],...unitChoices('departments',availableDepartments(brand.value))],department.id);
 });
}
function assignmentBody(data){
 const assignment={team_id:data.team_id,category:data.category,effective_from:data.effective_from,effective_to:data.effective_to||null};
 if(data.reason)assignment.reason=data.reason;
 return assignment;
}
async function employeeForm(key){
 const existing=key?await api(employeePath(key)):null;
 const work=form(key?t("Изменить данные сотрудника"):t("Добавить сотрудника"),
  (key?field(t("Табельный номер"),'employee_key',{value:key,readonly:true}):notice(t("Табельный номер будет присвоен автоматически.")))+
  field(t("ФИО"),'full_name',{value:existing?.data.full_name,required:true,attr:'maxlength="240"'})+
  field(t("Должность"),'position',{value:existing?.data.position??'',required:!key||Boolean(existing?.data.position),attr:'maxlength="200"'})+
  (key?'':assignmentFields()),async data=>{
  const body={full_name:data.full_name,...(data.position.trim()?{position:data.position.trim()}:{})};
  if(key)await api(employeePath(key),{method:'PATCH',etag:existing.etag,body});
  else await api('employees/',{method:'POST',body:{...body,assignment:assignmentBody(data)}});
  await success(key?t("Данные сотрудника сохранены."):t("Сотрудник добавлен."));
 });
 bindOrgOptions(work);
 state.retryDialog=()=>employeeForm(key);
}
async function employeeAssignment(key,end=false){
 const path=employeePath(key);
 const existing=await api(path);
 const row=existing.data;
 const work=form(end?t("Завершить назначение"):row.is_active?t("Перевести сотрудника"):t("Восстановить сотрудника"),
  '<p class="cell-sub">'+h(row.full_name)+'</p>'+(end?field(t("Дата прекращения"),'effective_to',{type:'date',required:true,value:state.meta.today,help:t("Первый день вне назначения")})+
  field(t("Причина"),'reason',{required:true,type:'textarea',attr:'maxlength="500"'}):assignmentFields(row,true)),async data=>{
  const body=end?{effective_to:data.effective_to,reason:data.reason}:assignmentBody(data);
  await api(path+(end?'end-assignment/':'assignments/'),{method:'POST',etag:existing.etag,body});
  await success(end?t("Назначение завершено."):t("Назначение сохранено."));
 });
 bindOrgOptions(work);
 state.retryDialog=()=>employeeAssignment(key,end);
}
async function employeeArchive(key,archive){
 const path=employeePath(key);
 const resource=await api(path);
 form(archive?t("Архивировать карточку"):t("Восстановить карточку"),notice(archive?t("Перед архивированием завершите действующее назначение и отмените будущие назначения. Задачи и расчёты сохранятся."):t("Карточка вернётся в справочник. Новое назначение и права доступа оформляются отдельно."),true),async()=>{
  await api(path,{method:'PATCH',etag:resource.etag,body:{archived_at:archive?true:null}});
  await success(archive?t("Карточка в архиве."):t("Карточка восстановлена."));
 },archive?t("Архивировать"):t("Восстановить"));
}
async function employeeDelete(key){
 const path=employeePath(key);
 const resource=await api(path);
 form(t("Удалить карточку сотрудника"),detail([[t("Сотрудник"),resource.data.full_name],[t("Табельный номер"),key]])+
  notice(t("Удаление необратимо. Карточку со связанными данными можно архивировать."),true),async()=>{
   await api(path,{method:'DELETE',etag:resource.etag});await success(t("Карточка удалена."));
  },t("Удалить"));
}
async function cancelAssignment(key,id){
 const path=employeePath(key);
 const resource=await api(path);
 form(t("Отменить будущее назначение"),notice(t("Назначение не вступит в силу. Текущие права и опубликованные расчёты сохранятся."),true),async()=>{
  await api(`${path}assignments/${enc(id)}/`,{method:'DELETE',etag:resource.etag});await success(t("Будущее назначение отменено."));
 },t("Отменить назначение"));
}
const taskPeriodRecord=month=>state.months?.find(row=>current(row)===month);
function taskPeriods(){
 return (state.taskQuarter?quarterMonths(state.taskQuarter):[state.month]).filter(month=>month&&taskPeriodRecord(month));
}
async function chooseTaskMonth(action,{includeClosed=false}={}){
 if(!state.taskQuarter)return action(state.month);
 const choices=taskPeriods().filter(month=>includeClosed||taskPeriodRecord(month)?.status!=='LOCKED').map(month=>[month,monthName(month)]);
 if(!choices.length){show(t("Выберите месяц"),empty(t("В квартале нет доступных месяцев для этой операции.")));return;}
 if(choices.length===1)return action(choices[0][0]);
 form(t("Выберите месяц"),field(t("Месяц"),'selected_month',{required:true,options:choices,value:choices.some(([month])=>month===state.month)?state.month:choices[0][0]}),data=>action(data.selected_month),t("Продолжить"));
}
function groupTasks(items){
 const groups=new Map();
 for(const row of items){
  if(!groups.has(row.employee_key))groups.set(row.employee_key,{employee_key:row.employee_key,full_name:row.full_name,position:row.position,totals:row.employee_totals,items:[]});
  groups.get(row.employee_key).items.push(row);
 }
 const order=state.order.replace(/^-/,'');
 if(['title','weight_pct'].includes(order)){
  const direction=state.order.startsWith('-')?-1:1;
  for(const group of groups.values()) group.items.sort((a,b)=>direction*(order==='weight_pct'?Number(a.weight_pct)-Number(b.weight_pct):a.title.localeCompare(b.title,'ru'))||a.month.localeCompare(b.month));
 }
 return [...groups.values()].sort((a,b)=>String(a.full_name||a.employee_key).localeCompare(String(b.full_name||b.employee_key),'ru')||a.employee_key.localeCompare(b.employee_key));
}
function taskMetric(value,tone=''){
 return value==='—'?value:'<strong class="task-metric'+(tone?' colored-value '+tone:'')+'">'+value+'</strong>';
}
function taskMonthHeading(group,totals,count){
 const result=totals?.kpi_pct==null?'':'<span><span class="visually-hidden">KPI </span>'+kpiValue(totals.kpi_pct)+'</span>';
 const weights=totals?.total_weight_pct==null?'':'<span class="visually-hidden">'+h(t("Сумма весов"))+' </span>'+weightValue(totals.total_weight_pct);
 return '<tr class="task-block-summary"><td colspan="2"><h3 class="task-employee-heading">'+person(group,employee()?null:'employee-tasks')+result+'</h3></td><td>'+weights+'</td><td colspan="5" class="task-summary-count">'+count+'</td></tr>';
}
async function tasksView(){
 const months=taskPeriods(), quarter=state.taskQuarter, scopedEmployee=state.taskEmployee;
 const closed=months.length>0&&months.every(month=>taskPeriodRecord(month)?.status==='LOCKED');
 const upload=!closed&&uploadAccess();
 const actions=months.length&&!employee()?(upload?button(t("Новая задача"),'task-new',scopedEmployee,'primary','add')+(!staff()?button(t("Изменить по ключу"),'task-by-key','','','edit'):''):'')+(viewAccess()?button(t("Выгрузить Excel"),'export-tasks','','','download'):''):'';
 const quarters=[...new Set([quarter,...(state.quarters||[]).map(current)].filter(Boolean))].sort().reverse();
 const switchPeriod=quarter?'<div class="period-row"><div class="period-controls">'+select('quarter',t("Квартал"),quarters.map(value=>[value,quarterName(value)]),quarter,'','data-task-quarter')+
  button(t("К месяцу"),'tasks-month-mode','','compact','calendar')+'</div></div>':selection({status:currentMonth()?.status,version:currentMonth()?.publication_version});
 const top=title(employee()?t("Мои задачи"):quarter?t("Задачи квартала"):t("Задачи месяца"),t("План, веса и фактическое выполнение"),actions)+switchPeriod;
 const [monthlyRows,employeeMonths]=await Promise.all([
  Promise.all(months.map(month=>all('tasks/',{...reportFilters(),ordering:state.order,month,employee_key:scopedEmployee,include_employee_totals:!quarter&&!scopedEmployee?true:undefined}))),
  scopedEmployee?Promise.all(months.map(month=>api(reportEmployeePath(scopedEmployee,month)).then(result=>result.data).catch(error=>{if([403,404].includes(error.status))return null;throw error;}))):[]
 ]);
 const groups=groupTasks(monthlyRows.flat());
 state.page=Math.min(state.page,Math.max(1,Math.ceil(groups.length/20)));
 const selectedEmployee=employeeMonths.find(Boolean)||groups[0];
 const monthState=employeeMonths.filter(Boolean).map(row=>'<div class="detail-chips"><strong>'+h(monthName(row.month))+'</strong>'+pill(row.readiness)+
  (quarter?('<span>'+t("Сумма весов ")+weightValue(row.total_weight_pct)+'</span><span>KPI '+kpiValue(row.kpi_pct)+'</span>'):'')+'</div>').join('');
 const manageActions=employeeMonths.some(editable)?button(t("Распределить веса"),'task-weights',scopedEmployee,'','edit'):'';
 const info=scopedEmployee?panel(selectedEmployee?.full_name||scopedEmployee,monthState||notice(t("За выбранный период нет доступного плана.")),manageActions+button(t("Все сотрудники"),'unfilter-tasks')):'';
 const body=groups.slice((state.page-1)*20,state.page*20).map(group=>{
  const taskRows=group.items.map(row=>{
   const canEdit=editable(row);
   const edit=button(canEdit?t("Редактировать"):t("Открыть"),'task-edit',JSON.stringify([row.employee_key,row.task_key,row.month]),'compact',canEdit?'edit':'more');
   return tr(...(quarter?[h(monthName(row.month))]:[]),'<strong>'+h(row.title)+'</strong>'+(row.description?'<small class="cell-sub">'+h(row.description)+'</small>':''),
    orgCell(row),taskMetric(percent(row.weight_pct)),h(taskQuantity(row,'target')),h(taskQuantity(row,'fact')),
    row.completion_pct==null?pill('INCOMPLETE',t("Не рассчитано")):taskMetric(percent(row.completion_pct),completionTone(row.completion_pct)),
    taskMetric(points(row.contribution_pct),contributionTone(row.contribution_pct,row.weight_pct)),edit);
  });
  const count='<span class="cell-sub">'+h(t("Задач"))+' · '+number(group.items.length)+'</span>';
  const heading=quarter?'<header class="task-block-head"><h3>'+person(group,'employee-tasks')+'</h3>'+count+'</header>':'';
  const leadingRow=quarter?'':taskMonthHeading(group,scopedEmployee?employeeMonths[0]:group.totals,count);
  return '<article class="task-block'+(quarter?'':' task-block-month')+'">'+heading+
   table([...(quarter?[t("Месяц")]:[]),[t("Задача"),'title'],t("Подразделение"),[t("Вес"),'weight_pct'],t("План, ед."),t("Факт, ед."),t("Выполнение"),t("Вклад, п. п."),''],taskRows,'',false,leadingRow)+'</article>';
 }).join('');
 return top+(closed?notice(t("Период закрыт. Задачи опубликованной версии доступны для чтения."),true):'')+info+
  panel(t("Список задач"),body?'<div class="task-blocks">'+body+'</div>'+pagination({count:groups.length},false,t("Сотрудников")):empty(t("Задачи за выбранный период не найдены."),true),'','',true,
   filters({placeholder:employee()?t("Найти задачу"):t("Задача, ФИО или табельный номер"),scope:!employee(),categories:!employee(),extra:select('missing_fact',t("Факт"),[['true',t("Без факта")],['false',t("Факт внесён")]],state.filter.missing_fact,t("Любой факт"),'data-filter')}));
}
const normalize = input => String(input ?? '').trim().replace(',','.');
const taskQuantity = (row,kind) => row[`value_${kind}`]==null&&row[`source_${kind}`]?row[`source_${kind}`]:fractionText(row[`value_${kind}`]);
const versionTag = value => `"${value}"`;
const uploadTargets = month => all(monthPath(month)+'upload-targets/');
const measurementInput = () => ({attr:'inputmode="decimal" maxlength="16" pattern="[0-9]{1,11}([.,][0-9]{1,4})?"',help:t("Неотрицательное число, до четырёх знаков после запятой")});
const measurementFields = (row={}) => '<div class="columns">'+
 field(t("План, ед."),'value_target',{value:row.value_target,placeholder:'50',...measurementInput()})+
 field(t("Факт, ед."),'value_fact',{value:row.value_fact,placeholder:'60',...measurementInput()})+'</div>';
function measureValues(target,fact,weight,legacy){
 try{
  const value_target=normalizeTaskValue(normalize(target)), value_fact=normalizeTaskValue(normalize(fact));
  const old=weightHundredths(legacy);
  const isLegacy=value_target===null&&value_fact===null&&old!==null&&old>=0n;
  const hasWeight=weight!==null&&weight>=0n;
  const calculated=taskPerformance({value_target,value_fact,weight_pct:hasWeight?percentFromHundredths(weight):'0.00',
   calc_mode:isLegacy?'LEGACY':'VALUES',completion_pct:isLegacy?percentFromHundredths(old):null});
  return {completion:calculated.completion_pct,contribution:hasWeight?calculated.contribution_pct:null};
 }catch{
  return {completion:null,contribution:null};
 }
}
async function taskEditor(key,task,target,month=state.month){
 if(employee()&&!task)return;
 if(!key){
  const employees=(await uploadTargets(month)).filter(editable);
  if(!employees.length){show(t("Новая задача"),empty(t("Нет сотрудников, которым вы можете поставить задачи.")));return;}
  const own=employees.find(row=>row.is_self===true);
  const choices=employees.map(row=>[row.employee_key,[row.is_self?t("Себе"):'',row.full_name,row.employee_key].filter(Boolean).join(' · ')]);
  form(t("Выберите сотрудника"),field(t("Сотрудник"),'employee_key',{required:true,options:choices,value:own?.employee_key,placeholder:t("Выберите сотрудника")}),data=>taskEditor(data.employee_key,undefined,employees.find(row=>row.employee_key===data.employee_key),month),t("Продолжить"));
  return;
 }
 const [visible,record]=await Promise.all([employee()?null:api(reportEmployeePath(key,month)).catch(error=>{
  if([403,404].includes(error.status))return null;
  throw error;
 }),task?api(taskPath(key,task,month)):null]);
 const targetRow=task?null:target || (await uploadTargets(month)).find(row=>row.employee_key===key);
 const data=visible?.data || targetRow || (record?{employee_key:key,full_name:record.data.full_name}:null);
 if(!data){show(t("Задачи сотрудника"),empty(t("Редактирование задач сотрудника в этом месяце недоступно.")));return;}
 const item=record?.data || {};
 if(!editable(task?item:targetRow)){
  show(item.title || t("Задачи сотрудника"),detail([[t("Сотрудник"),data.full_name || key],[t("Месяц"),monthName(month)],[t("Режим"),t("Только чтение")],[t("Описание"),item.description],[t("Вес"),percent(item.weight_pct)],[t("План, ед."),taskQuantity(item,'target')],[t("Факт, ед."),taskQuantity(item,'fact')],[t("Выполнение"),completion(item.completion_pct)],[t("Вклад, п. п."),points(item.contribution_pct)]]));
  return;
 }
 const legacy=Boolean(task&&item.value_target==null&&item.value_fact==null&&item.calc_mode!=='VALUES');
 const formEl=form(task?t("Редактировать задачу"):t("Новая задача"),
  '<p class="cell-sub">'+h((data.full_name||key)+' · '+monthName(month))+'</p>'+
  (item.excel_result?notice(t("Выполнение и вклад перенесены из Excel. Если изменить вес, план или факт, результат задачи будет пересчитан."))+
   detail([[t("План из Excel"),taskQuantity(item,'target')],[t("Факт из Excel"),taskQuantity(item,'fact')],[t("Выполнение"),completion(item.completion_pct)],[t("Вклад, п. п."),points(item.contribution_pct)]]):'')+
  field(t("Название"),'title',{required:true,value:item.title,attr:'maxlength="200"'})+
  field(t("Описание"),'description',{type:'textarea',value:item.description,attr:'maxlength="4000"'})+
  field(t("Вес, %"),'weight_pct',{required:true,value:item.weight_pct,placeholder:'20,00',attr:'inputmode="decimal"'})+
  measurementFields(item)+
  (legacy?field(t("Выполнение по прежней схеме, %"),'completion_pct',{value:item.completion_pct,placeholder:'100,00',attr:'inputmode="decimal"',help:t("Используется для ранее внесённой задачи, пока план и факт в единицах пусты.")}):'')+
  '<div class="calculated-values" data-measure-preview aria-live="polite"></div>'+
  (visible?'<div class="notice" data-weight-total></div>':'')+(task&&!employee()?'<div>'+button(t("Снять задачу"),'task-remove',JSON.stringify([key,task,month]),'danger compact')+'</div>':''),
  async changed=>{
   const value_target=normalizeTaskValue(normalize(changed.value_target));
   const value_fact=normalizeTaskValue(normalize(changed.value_fact));
   const result=legacy&&value_target===null&&value_fact===null?{completion_pct:normalize(changed.completion_pct)||null}:{value_target,value_fact};
   const body={title:changed.title,description:changed.description,weight_pct:normalize(changed.weight_pct),...result};
   await api(taskPath(key,task,month),{method:task?'PATCH':'POST',etag:record?.etag || (targetRow?versionTag(targetRow.period_employee_version):visible?.etag),body});
   await success(task?t("Задача обновлена."):t("Задача добавлена."));
  });
 state.retryDialog=()=>taskEditor(key,task,undefined,month);
 const total=formEl.querySelector('[data-weight-total]');
 const preview=formEl.querySelector('[data-measure-preview]');
 const existing=weightHundredths(data.total_weight_pct), previous=weightHundredths(item.weight_pct)||0n;
 const update=()=>{
  const weight=weightHundredths(formEl.elements.weight_pct.value);
  if(total)describeWeightTotal(total,weight===null||existing===null?null:existing-previous+weight,t("Сумма весов после изменения"));
  const {completion,contribution}=measureValues(formEl.elements.value_target.value,formEl.elements.value_fact.value,weight,formEl.elements.completion_pct?.value);
  preview.innerHTML=detail([[t("Выполнение"),percent(completion)],[t("Вклад, п. п."),points(contribution)]]);
  if(completion===null)preview.innerHTML+=("<small>"+t("Для расчёта нужен положительный план и внесённый факт.")+"</small>");
 };
 formEl.addEventListener('input',update);
 update();
}
function taskByKey(month=state.month){
 const work=form(t("Задача по ключу"),
  field(t("Операция"),'operation',{value:'update',options:[['update',t("Изменить")],['delete',t("Снять задачу")]]})+
  field(t("Табельный номер"),'employee_key',{required:true,attr:'maxlength="64"'})+field(t("Ключ задачи"),'task_key',{required:true})+
  field(t("Версия строки"),'row_version',{required:true,attr:'inputmode="numeric" pattern="[1-9][0-9]*"',help:t("Ключ и версия строки указаны в Excel-файле задач.")})+
  '<div class="form" data-blind-fields>'+field(t("Название"),'title',{attr:'maxlength="200"'})+
  field(t("Описание"),'description',{type:'textarea',attr:'maxlength="4000"'})+
  field(t("Вес, %"),'weight_pct',{attr:'inputmode="decimal"'})+measurementFields()+
  ("<label class=\"inline\"><input type=\"checkbox\" name=\"clear_measurements\">"+t(" Очистить план и факт")+"</label><small class=\"cell-sub\">"+t("Пустые поля сохранят текущие значения.")+"</small></div>"),async values=>{
   const path=taskPath(values.employee_key.trim(),values.task_key.trim(),month);
   const etag=versionTag(values.row_version);
   if(values.operation==='delete'){
    form(t("Снять задачу"),notice(t("Задача перестанет участвовать в расчёте KPI."),true),async()=>{
     await api(path,{method:'DELETE',etag});await success(t("Задача снята."));
    },t("Снять задачу"));
    return;
   }
   const permitted=['title','description','weight_pct','value_target','value_fact'];
   const body=Object.fromEntries(permitted.map(name=>[name,['title','description'].includes(name)?values[name].trim():normalize(values[name])]).filter(([,value])=>value!==''));
   for(const name of ['value_target','value_fact'])if(Object.hasOwn(body,name))body[name]=normalizeTaskValue(body[name]);
   if(values.clear_measurements){body.value_target=null;body.value_fact=null;}
   if(!Object.keys(body).length)throw new Error(t("Введите хотя бы одно изменяемое значение."));
   await api(path,{method:'PATCH',etag,body});await success(t("Задача обновлена."));
 });
 work.elements.operation.addEventListener('change',()=>{work.querySelector('[data-blind-fields]').hidden=work.elements.operation.value==='delete';});
 state.retryDialog=()=>taskByKey(month);
}
async function removeTask(key,task,month=state.month){
 const path=taskPath(key,task,month);
 const current=await api(path);
 form(t("Снять задачу"),notice(t("Задача «")+current.data.title+t("» перестанет участвовать в плане и расчёте KPI."),true),async()=>{
  await api(path,{method:'DELETE',etag:current.etag});await success(t("Задача снята."));
 },t("Снять задачу"));
 state.retryDialog=()=>removeTask(key,task,month);
}
async function editWeights(key,month=state.month){
 const path=taskPath(key,undefined,month);
 const set=await api(path,{query:{page_size:1}});
 const tasks=await all(path);
 if(!tasks.length){show(t("Распределить веса"),empty(t("В этом месяце нет задач.")));return;}
 if(!tasks.every(editable))throw new Error(t("Распределение весов недоступно."));
 const element=form(t("Распределить веса"),tasks.map(row=>field(row.title,row.task_key,{required:true,value:row.weight_pct,attr:'inputmode="decimal"'})).join('')+
  '<div class="notice" data-weight-total></div>',async data=>{
  await api(path,{method:'PATCH',etag:set.etag,body:{weights:tasks.map(row=>({task_key:row.task_key,weight_pct:normalize(data[row.task_key])}))}});
  await success(t("Веса задач сохранены."));
 });
 state.retryDialog=()=>editWeights(key,month);
 const total=element.querySelector('[data-weight-total]');
 const update=()=>{
  const weights=tasks.map(row=>weightHundredths(element.elements[row.task_key].value));
  describeWeightTotal(total,weights.includes(null)?null:weights.reduce((sum,weight)=>sum+weight,0n),t("Сумма весов"));
 };
 element.addEventListener('input',update);update();
}
const filePath=(id)=>'/api/v1/workbooks/exports/'+enc(id)+'/file/';
async function download(path){
 const response=await fetch(path,{credentials:'same-origin'});
 if(!response.ok){
  const result=await response.json().catch(()=>null);
  throw new Error(translateMessage(result?.message) || t("Не удалось скачать файл."));
 }
 const blob=await response.blob();
 const address=URL.createObjectURL(blob);
 const a=document.createElement('a');
 a.href=address;
 a.download=response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || 'chery-hr-kpi.xlsx';
 a.click();
 setTimeout(()=>URL.revokeObjectURL(address),60000);
}
function reportFilters(){
 return Object.fromEntries(Object.entries(state.filter).filter(([,value])=>value!==''));
}
async function createExport(body,{etag,showResult=true}={}){
 const result=await api('workbooks/exports/',{method:'POST',body,etag,idempotency:idempotency()});
 state.lastExport=result.data;
 if(showResult){
  show(t("Выгрузка Excel"),'<div class="form">'+detail([[t("Статус"),label(result.data.status)],[t("Строк"),String(result.data.counts?.total ?? '—')],[t("Хранится до"),date(result.data.expires_at,true)]])+
   (result.data.file_available?'<div class="buttons">'+button(t("Скачать Excel"),'download-file',filePath(result.data.id),'primary','download')+'</div>':'')+'</div>');
 }
 return result.data;
}
async function summaryExport(detail=false){
 const monthly=state.kind==='month';
 const period=monthly?{month:state.month}:{quarter:state.quarter};
 await createExport({kind:'summary',...period,filters:{...reportFilters(),...(state.version?{brand_id:state.historyBrand}:{})},detail,...(state.version?{publication_version:Number(state.version)}:{})});
}
async function editCoefficient(quarter,key){
 const list=await all('reports/quarterly/',{quarter,q:key});
 const row=list.find(item=>item.employee_key===key);
 if(!row?.can_edit_coefficient)throw new Error(t("Коэффициент доступен для редактирования до публикации квартала."));
 form(t("Изменить коэффициент"),detail([[t("Сотрудник"),row.full_name],[t("Квартал"),quarterName(quarter)],[t("Начисленный бонус"),row.accrued_bonus_pct,bonusValue]])+
  field(t("Коэффициент, %"),'coefficient_pct',{required:true,value:fractionText(row.coefficient_pct),attr:'inputmode="decimal" pattern="[0-9]{1,3}([.,][0-9]{1,2})?"',help:t("От 0 до 120%. Можно указать два знака после запятой.")})+
  field(t("Причина изменения"),'reason',{required:true,type:'textarea',attr:'maxlength="500"'}),async data=>{
   await api(`quarters/${enc(quarter)}/employees/${enc(key)}/coefficient/`,{method:'PATCH',etag:versionTag(row.coefficient_version),body:{coefficient_pct:normalize(data.coefficient_pct),reason:data.reason.trim()}});
   await success(t("Коэффициент сохранён."));
  });
 state.retryDialog=()=>editCoefficient(quarter,key);
}
async function reportDetail(key){
 const monthly=state.kind==='month';
 let row;
 if(monthly&&!state.version){
  row=(await api(reportEmployeePath(key))).data;
 } else {
  const id=monthly?state.month:state.quarter;
  row=(await all('reports/'+(monthly?'monthly/':'quarterly/'),{[state.kind]:id,...historyScope(),q:key})).find(item=>item.employee_key===key);
 }
 if(!row){show(t("Результат сотрудника"),empty());return;}
 const taskColumns=[t("Задача"),t("Вес"),t("План, ед."),t("Факт, ед."),t("Выполнение"),t("Вклад, п. п.")];
 const monthTasks=source=>(source.tasks||[]).map(item=>tr(h(item.title),percent(item.weight_pct),h(taskQuantity(item,'target')),h(taskQuantity(item,'fact')),completion(item.completion_pct),points(item.contribution_pct)));
 const monthBreakdown=(row.months||[]).map(item=>tr(h(monthName(item.month)),pill(item.state),item.org?orgCell(item):'—',kpiValue(item.state==='OUT_OF_EMPLOYMENT'?null:item.kpi_pct),
  bonusValue(item.state==='OUT_OF_EMPLOYMENT'?null:item.bonus_pct),h(item.publication_version || '—')));
 const drilldown=(row.months||[]).filter(item=>item.state!=='OUT_OF_EMPLOYMENT').map(item=>'<details class="report-drilldown"><summary>'+h(monthName(item.month))+'</summary>'+
  (item.state==='INCOMPLETE'?notice(issueText(item),true):'')+table(taskColumns,monthTasks(item))+'</details>').join('');
 const tasks=monthTasks(row);
 show(row.full_name,'<div class="form">'+detail([[t("Табельный номер"),row.employee_key],[t("Должность"),row.position],[t("Подразделение"),[org(row,'brand_name'),org(row,'department_name'),org(row,'team_name')].filter(Boolean).join(' / ')],
  [t("Результат"),['LOCKED','FINAL'].includes(row.status)?t("Итоговый"):t("Предварительный")],
  ['KPI',row.kpi_pct,value=>monthly?kpiValue(value):'<div class="quarter-kpi">'+kpiValue(value)+kpiChart(row.months)+chartLegend()+'</div>'],[t("Базовая ставка"),row.bonus_rate_pct,bonusValue],
  ...(monthly?[[t("Премия"),row.bonus_pct,bonusValue]]:[[t("Начисленный бонус"),row.accrued_bonus_pct,bonusValue],[t("Коэффициент"),row.coefficient_pct,coefficientValue],[t("Итоговый бонус"),row.final_bonus_pct,bonusValue]]),[t("Формула"),monthly?t("Сумма вкладов задач"):t("Сумма KPI по трём месяцам ÷ 3")],
  ...(monthly?[[t("Сумма весов"),row.total_weight_pct,weightValue],[t("Готовность"),issueText(row)]]:[])])+
  (row.excel_result?notice(t("В отчёте показаны исходные проценты Excel.")):'')+
  (monthBreakdown.length?table([t("Месяц"),t("Состояние"),t("Подразделение"),'KPI',t("Премия"),t("Версия")],monthBreakdown)+drilldown:'')+
  (tasks.length?table(taskColumns,tasks):'')+
  (monthly&&!state.version?'<div class="buttons">'+button(t("Открыть задачи"),'employee-tasks',key,'primary','tasks')+'</div>':'')+'</div>',true);
}
const publicationsPath=()=>((state.view==='periods'?state.periodKind:state.kind)==='quarter'?quarterPath():monthPath())+'publications/';
function releaseRows(items,openReports,brandId){
 return items.map(row=>tr('№ '+h(row.publication_version ?? row.version),date(row.published_at || row.created_at,true),row.is_current?pill('FINAL',t("Текущая")):pill('LOCKED',t("Архив")),
  h(row.approval_reference || '—'),row.approval_date?date(row.approval_date):'—',
  openReports?button(t("Открыть"),'release',JSON.stringify([brandId,row.publication_version ?? row.version]),'compact','more'):''));
}
async function historyDialog(brandId=state.historyBrand||state.filter.brand_id||state.periodBrand){
 const brands=options('brands');
 if(!brands.length)return;
 if(!brands.some(([id])=>id===brandId))brandId=brands[0][0];
 const items=await all(publicationsPath(),{brand_id:brandId});
 const openReports=state.view==='summary';
 show(t("История версий"),field(t("Бренд"),'history_brand',{options:brands,value:brandId})+table([t("Версия"),t("Опубликовано"),t("Состояние"),t("Согласование"),t("Дата"),''],releaseRows(items,openReports,brandId))+
  (openReports&&state.version?'<div class="buttons">'+button(t("Текущий результат"),'release','','primary')+'</div>':''),true);
 dialog.querySelector('[name="history_brand"]').addEventListener('change',event=>historyDialog(event.target.value).catch(error=>flash(error.message,true)));
}
const approvalKey = (month=state.month,brand=state.periodBrand) => `${month}|${brand}`;
const periodBrandName = () => unitName(unit('brands',state.periodBrand));
const periodSelection = (data={}) => selection({switchKind:true,kind:state.periodKind,kindAction:'period-kind',
 status:data.status,version:data.publication_version,
 brand:select('brand_id',t("Бренд"),options('brands'),state.periodBrand,'','data-period-brand')});
const publicationHeaders = () => [t("Версия"),t("Опубликовано"),t("Состояние"),t("Согласование"),t("Дата"),''];
const approvalButton = () => button(t("Выгрузить на согласование"),'approval-export','','','download');
async function periodsView(){
 const header=title(t("Закрытие периодов"),t("Проверка готовности и публикация результатов по брендам"),periodAccess()?button(t("Создать месяц"),'add-period','','','add'):'');
 const brand_id=state.periodBrand;
 if(!brand_id)return header+panel(t("Календарь"),empty(t("Бренды для закрытия не назначены.")));
 if(!state[state.periodKind])return header+periodSelection()+panel(t("Календарь"),empty(t("Чтобы начать, создайте месяц.")));
 if(state.periodKind==='quarter')return header+await quarterPeriodsView(brand_id);
 const [ready,releases,jobs]=await Promise.all([api(monthPath()+'readiness/',{query:query({brand_id})}),all(publicationsPath(),{brand_id}),all('workbooks/jobs/').catch(()=>[])]);
 const data=ready.data;
 const saved=jobs.filter(job=>job.approval && job.source_etag && job.month===state.month && job.brand_id===brand_id && job.status==='COMPLETED');
 const key=approvalKey(state.month,brand_id);
 const job=saved.find(job=>job.source_etag===ready.etag) || state.approval.get(key) || saved[0];
 if(job)state.approval.set(key,job);
 const canLock=job?.status==='COMPLETED'&&job.source_etag===ready.etag&&data.blocker_count===0;
 const action=approvalButton()+(data.status==='LOCKED'?button(t("Открыть повторно"),'period-reopen','','','lock') :
  canLock?button(t("Закрыть месяц"),'period-lock','','primary','lock'):'');
 const workflow=data.status==='LOCKED'?notice(t("Результаты бренда зафиксированы. Задачи защищены от правок.")) :
  '<div class="form">'+notice(t("Выгрузите сводку бренда, согласуйте её с генеральным директором и зафиксируйте дату согласования."))+
  (job?.source_etag===ready.etag?'<div class="buttons">'+pill(job.status,t("Выгрузка сформирована"))+(job.file_available?button(t("Скачать согласуемую версию"),'download-file',filePath(job.id),'compact','download'):'')+'</div>':
   job?notice(t("Исходные данные изменились. Сформируйте новую выгрузку на согласование."),true):'')+
  (data.blocker_count?notice(t("Сотрудников с незавершённым планом: ")+number(data.blocker_count)+t(". Закрытие доступно после внесения всех данных."),true):'')+'</div>';
 const blockerRows=rows(data).map(row=>tr(person(row,'employee-tasks'),orgCell(row),weightValue(row.total_weight_pct),h(issueText(row)),button(t("К задачам"),'employee-tasks',row.employee_key,'compact','more')));
 const version=data.publication_version || releases.find(row=>row.is_current)?.publication_version || releases.find(row=>row.is_current)?.version;
 return header+periodSelection({...data,publication_version:version})+
  panel(t("Согласование и публикация"),workflow,action)+
  '<div class="metric-grid">'+metric(t("Сотрудники"),number(data.eligible_count),t("Учитываются при закрытии"),'users')+
  metric(t("Готово к закрытию"),number(data.ready_count),t("Полный план и факт"),'check','green')+
  metric(t("Требуют правки"),number(data.blocker_count),t("Неполный план или факт"),'tasks','sun')+
  metric(t("Версии"),number(releases.length),t("Опубликованные результаты"),'clock','violet')+'</div>'+
  panel(t("Готовность бренда"),brandBars([{brand_name:periodBrandName(),...data}]))+
  panel(t("Что исправить"),blockerRows.length?table([[t("Сотрудник"),'full_name'],t("Подразделение"),t("Сумма весов"),t("Причина"),''],blockerRows,pagination(data),true):data.blocker_count?empty(t("По выбранным фильтрам блокирующих ошибок нет."),true):empty(t("Блокирующих ошибок нет.")),'','',true,filters({brandId:brand_id}))+
  panel(t("История публикаций"),table(publicationHeaders(),releaseRows(releases,false)),'','',true);
}
async function quarterPeriodsView(brand_id){
 const [ready,releases]=await Promise.all([api(quarterPath()+'readiness/',{query:{brand_id}}),all(publicationsPath(),{brand_id})]);
 const data=ready.data;
 const closed=data.status==='FINAL';
 const action=approvalButton()+(closed?button(t("Открыть повторно"),'quarter-reopen','','','lock'):
  data.can_close?button(t("Закрыть квартал"),'quarter-lock','','primary','lock'):'');
 const message=closed?t("Квартальный отчёт опубликован."):data.can_close?t("Согласуйте квартальный отчёт и подтвердите закрытие."):
  t("Квартал можно закрыть после закрытия всех месяцев, от которых он зависит.");
 const months=data.months.map(row=>tr(h(monthName(row.month)),pill(row.status,row.status==='NOT_CREATED'?t("Не создан"):undefined),h(row.publication_version??'—')));
 return periodSelection(data)+panel(t("Согласование и публикация"),notice(message,!closed&&!data.can_close),action)+
  panel(t("Месяцы квартала"),table([t("Месяц"),t("Состояние"),t("Версия")],months),'','',true)+
  panel(t("История публикаций"),table(publicationHeaders(),releaseRows(releases,false)),'','',true);
}
function addPeriod(){
 form(t("Создать календарный месяц"),field(t("Месяц"),'month',{type:'month',required:true,value:state.meta.today?.slice(0,7),help:t("Формат ГГГГ-ММ")}),async data=>{
  await api('months/',{method:'POST',body:data});state.month=data.month;await success(t("Открытый месяц создан."),true);
 },t("Создать месяц"));
}
function approvalExport(){
 const kinds=['month','quarter'].filter(kind=>periodOptions(kind).length);
 const fromPeriods=state.view==='periods';
 const currentKind=fromPeriods?state.periodKind:state.kind;
 const history=!fromPeriods&&state.version?{kind:currentKind,period:state[currentKind],brand:state.historyBrand,version:Number(state.version)}:null;
 const initialKind=kinds.includes(currentKind)?currentKind:kinds[0];
 const brands=options('brands');
 if(!initialKind||!brands.length)return;
 const selectedBrand=history?.brand||(fromPeriods?state.periodBrand:state.filter.brand_id)||brands[0][0];
 const selectionFor=kind=>state[kind]||periodOptions(kind)[0]?.[0];
 const element=form(t("Выгрузить на согласование"),field(t("Тип периода"),'kind',{required:true,options:kinds.map(kind=>[kind,periodLabel(kind)]),value:initialKind})+
  field(t("Период"),'period_id',{required:true,options:periodOptions(initialKind),value:selectionFor(initialKind)})+
  field(t("Бренд"),'brand_id',{required:true,options:brands,value:selectedBrand}),async ({kind,period_id,brand_id})=>{
   const body={kind:'summary',approval:true,[kind]:period_id,brand_id};
   if(kind===history?.kind&&period_id===history.period&&brand_id===history.brand)body.publication_version=history.version;
   let etag;
   if(kind==='month'&&!body.publication_version){
    const source=await api(monthPath(period_id)+'readiness/',{query:{brand_id,page_size:1}});
    if(source.data.status==='OPEN')etag=source.etag;
   }
   const job=await createExport(body,{etag});
   if(kind==='month'&&job.source_etag)state.approval.set(approvalKey(period_id,brand_id),job);
   if(fromPeriods){
    state.periodKind=kind;state[kind]=period_id;state.periodBrand=brand_id;state.page=1;state.filter={};state.order='';
   }
   if(state.view==='periods')await render();
  },t("Сформировать Excel"));
 element.elements.kind.addEventListener('change',event=>{
  const kind=event.target.value;
  element.elements.period_id.innerHTML=opts(periodOptions(kind),selectionFor(kind));
 });
}
async function lockPeriod(){
 const key=approvalKey(), brand_id=state.periodBrand;
 const path=monthPath()+'lock/';
 const job=state.approval.get(key);
 if(!job)return;
 form(t("Закрыть ")+monthName(state.month)+' · '+periodBrandName(),notice(t("Задачи бренда станут доступны только для чтения. Система сохранит опубликованную версию."),true)+
 field(t("Дата согласования"),'approval_date',{type:'date',required:true,value:state.meta.today})+
 field(t("Реквизиты согласования"),'approval_reference',{placeholder:t("Номер протокола или ссылка"),attr:'maxlength="500"'}),async data=>{
  await api(path,{method:'POST',etag:job.source_etag,body:{brand_id,approval_export_id:job.id,approval_date:data.approval_date,approval_reference:data.approval_reference||null}});
  state.approval.delete(key);
  await success(t("Месяц закрыт, результаты опубликованы."),true);
 },t("Подтвердить закрытие"));
}
async function reopenPeriod(){
 const brand_id=state.periodBrand,path=monthPath();
 const source=await api(path+'readiness/',{query:{brand_id,page_size:1}});
 form(t("Открыть ")+monthName(state.month)+t(" повторно · ")+periodBrandName(),notice(t("Задачи бренда снова станут доступны для правок. Опубликованная версия сохранится в истории."),true)+
  field(t("Причина"),'reason',{type:'textarea',required:true,attr:'maxlength="500"'}),async body=>{
   await api(path+'reopen/',{method:'POST',etag:source.etag,body:{brand_id,...body}});await success(t("Месяц открыт для исправлений."),true);
  },t("Открыть повторно"));
 state.retryDialog=reopenPeriod;
}
async function changeQuarterStatus(operation){
 const path=quarterPath(), brand_id=state.periodBrand;
 const source=await api(path+'readiness/',{query:{brand_id}});
 const locking=operation==='lock';
 if(locking&&!source.data.can_close || !locking&&source.data.status!=='FINAL'){await render();return;}
 const heading=(locking?t("Закрыть квартал"):t("Открыть квартал повторно"))+' · '+quarterName(state.quarter)+' · '+periodBrandName();
 const message=locking?t("Подтвердите закрытие согласованного квартала. Система сохранит опубликованную версию."):
  t("Коэффициенты квартала снова можно будет изменить. Месяцы останутся закрытыми, версия сохранится в истории.");
 form(heading,notice(message,true)+(locking?'':field(t("Причина"),'reason',{type:'textarea',required:true,attr:'maxlength="500"'})),async body=>{
  await api(path+operation+'/',{method:'POST',etag:source.etag,body:{brand_id,...body}});
  await success(locking?t("Квартал закрыт, результаты опубликованы."):t("Квартал открыт для исправлений."),true);
 },locking?t("Подтвердить закрытие"):t("Открыть повторно"));
 state.retryDialog=()=>changeQuarterStatus(operation);
}
const xlsxKinds={TASK_IMPORT:'Импорт задач',STAFF_IMPORT:'Импорт сотрудников',TASK_EXPORT:'Выгрузка задач',SUMMARY_EXPORT:'Выгрузка сводки'};
const countLabels={total:'Строк',ready:'Готовы к загрузке',create:'Создание',update:'Обновление',unchanged:'Без изменений',error:'Ошибки',warnings:'Предупреждения'};
async function excelView(){
 const kindChoices=hasBrands()?[['tasks',t("Задачи")],['employees',t("Сотрудники")]]:[['tasks',t("Задачи")]];
 const importForm=uploadAccess()?'<form class="form" data-import>'+field(t("Тип данных"),'kind',{required:true,options:kindChoices,value:state.inputKind||'tasks'})+
  field(t("Файл Excel"),'file',{type:'file',required:true,attr:'accept=".xlsx"',help:t("Книга .xlsx, до 10 МиБ")})+errors+'<div class="buttons">'+submit(t("Проверить файл"),'upload')+'</div></form>':notice(t("Для проверки и применения файла требуется право «Загрузка данных»."));
 const template=panel(t("Шаблоны"), '<div class="buttons">'+href(t("Задачи"),'/api/v1/workbooks/templates/tasks/','download')+
  (hasBrands()?href(t("Сотрудники"),'/api/v1/workbooks/templates/employees/','download'):'')+'</div>','',t("На листе «Инструкция» указаны форматы полей и примеры."));
 const preview=state.workbook?await workbookPreview(state.workbook):'';
 const history=await api('workbooks/jobs/',{query:{page_size:20}}).then(({data})=>rows(data)).catch(()=>[]);
 const historyRows=history.map(row=>tr(h(t(xlsxKinds[row.kind])||row.kind),pill(row.status),date(row.created_at,true),number(row.counts?.total),h(row.schema_version||'—'),h(row.month?monthName(row.month):row.quarter?quarterName(row.quarter):'—'),row.file_available?button(t("Скачать"),'download-file',filePath(row.id),'compact','download'):
  row.kind?.endsWith('_IMPORT')?button(t("Открыть"),'open-workbook',row.id,'compact','more'):''));
 return title('Excel',t("Шаблоны, проверка импорта и выгрузки"))+'<div class="columns">'+panel(t("Загрузка книги"),importForm,'',t("Изменения применяются после проверки и подтверждения."))+template+'</div>'+
  preview+panel(t("Последние операции"),table([t("Операция"),t("Статус"),t("Дата"),t("Строк"),t("Шаблон"),t("Период"),''],historyRows),'','',true);
}
function bindExcel(){
 const importForm=app.querySelector('[data-import]');
 if(!importForm)return;
 bind(importForm,async (data,element)=>{
  state.inputKind=data.kind;
  const body=new FormData(element);
  body.set('schema_version','1.1');
  const {data:job}=await api('workbooks/imports/',{method:'POST',body,idempotency:idempotency()});
  state.workbook=job.id;state.rowPage=1;await render();
 });
 importForm.elements.file?.addEventListener('change',()=>{if(importForm.elements.file.files.length)importForm.requestSubmit();});
}
async function workbookPreview(id){
 const {data:job}=await api('workbooks/jobs/'+enc(id)+'/');
 const counts=(Object.entries(job.counts || {}).map(([key,count])=>[t(countLabels[key])||key,number(count)]));
 let body='<div class="panel-body">'+detail([[t("Задание"),job.id],[t("Хранится до"),date(job.expires_at,true)],...counts])+'</div>';
 let action=pill(job.status);
 if(job.status==='READY'&&uploadAccess())action+=button(t("Применить импорт"),'commit-import','','primary','check');
 if(job.status==='INVALID')action+=button(t("Скачать ошибки"),'download-file','/api/v1/workbooks/imports/'+enc(job.id)+'/errors/','','download');
 if(['QUEUED','PROCESSING'].includes(job.status))action+=button(t("Обновить"),'preview-refresh','','','refresh');
 try {
  const {data}=await api('workbooks/imports/'+enc(id)+'/rows/',{query:{page:state.rowPage,page_size:20}});
  const tasks=job.kind==='TASK_IMPORT';
  const taskColumns=[t("Вес"),t("План, ед."),t("Факт, ед."),t("Выполнение"),t("Вклад, п. п."),t("Сумма весов")];
  body+=table([t("Лист"),t("Строка"),t("Действие"),t("Распознанные данные"),...(tasks?taskColumns:[]),t("Ошибки и предупреждения")],rows(data).map(row=>{
   const fields=row.fields || {};
   const calculated=row.calculated || {};
   const identity=[fields.employee_key,fields.full_name || fields.title,fields.position,fields.month].filter(Boolean).join(' · ');
   const location=[fields.brand_code,fields.department_code,fields.team_code].filter(Boolean).join(' / ');
   const metadata=tasks?[fields.task_key,fields.row_version&&`${t("версия ")}${fields.row_version}`]:[fields.category,fields.effective_from,fields.effective_to];
   const supporting=[location,metadata.filter(Boolean).join(' · ')].filter(Boolean).map(value=>'<small class="cell-sub">'+h(value)+'</small>').join('');
   const messages=[...(row.errors||[]),...(row.warnings||[])].map(message=>'<div><strong>'+h(message.field || message.code)+'</strong> '+h(translateMessage(message.message) || label(message.code))+'<small class="cell-sub">'+h(message.code)+'</small></div>').join('');
   return tr(h(row.sheet),h(row.row_no),pill(row.action)+(row.ready?("<small class=\"cell-sub\">"+t("Готова к загрузке")+"</small>"):''),h(identity||'—')+supporting,
    ...(tasks?[percent(fields.weight_pct),h(fractionText(fields.value_target)),h(fractionText(fields.value_fact)),percent(calculated.completion_pct),points(calculated.contribution_pct),weightValue(calculated.total_weight_pct??row.total_weight_pct)]:[]),messages||'—');
  }),pagination(data,true));
 } catch(error){
  body+='<div class="panel-body"><div class="error-box">'+eText(error)+'</div></div>';
 }
 return panel(t("Предпросмотр · ")+(t(xlsxKinds[job.kind]) || 'Excel'),body,action,'',true);
}
async function commitImport(){
 const id=state.workbook;
 const route='workbooks/jobs/'+enc(id)+'/';
 const current=await api(route);
 if(current.data.status!=='READY')return;
 const acknowledge=current.data.counts?.warnings?("<label class=\"inline\"><input name=\"verified\" type=\"checkbox\" required>"+t(" Предупреждения проверены")+"</label>"):'';
 form(t("Применить импорт"),notice(t("Проверенные строки изменят данные в системе. При конфликте ни одна строка не будет применена."))+acknowledge,async()=>{
  await api('workbooks/imports/'+enc(id)+'/commit/',{method:'POST',body:{},etag:current.etag});await success(t("Импорт применён."),true);
 },t("Подтвердить импорт"));
}
const unitLabels={brands:'Бренд',departments:'Департамент',teams:'Отдел'};
const unitPath=(kind,id='')=>'org/'+kind+'/'+(id?enc(id)+'/':'');
function orgView(){
 const activeOnly=state.orgActive===true;
 const archiveFilter=state.org.brands.filter(row=>!activeOnly||live(row));
 const children=(unit,kind)=>{
  const type=kind==='brands'?'departments':'teams';
  const fk=kind==='brands'?'brand_id':'department_id';
  return kind==='teams'?[]:state.org[type].filter(row=>row[fk]===unit.id&&(!activeOnly||live(row)));
 };
 const node=(row,kind)=>{
  const descendants=children(row,kind);
  return '<li><div class="inline"><div><strong>'+h(row.name)+'</strong> <small class="cell-sub">'+h(row.code)+'</small></div><div class="row-actions">'+
   (row.archived_at?pill('INACTIVE',t("Архив")):'')+button(t("Изменить"),'unit-edit',JSON.stringify([kind,row.id]),'compact','edit')+
   (recordDeletion()&&kind!=='brands'?button(t("Удалить"),'unit-delete',JSON.stringify([kind,row.id]),'compact danger'):'')+'</div></div>'+
   (descendants.length?'<ul>'+descendants.map(child=>node(child,kind==='brands'?'departments':'teams')).join('')+'</ul>':'')+'</li>';
 };
 return title(t("Оргструктура"),t("Бренды, департаменты и отделы"),
  (admin()?button(t("Бренд"),'unit-new','brands','','add'):'')+(hasBrands()?button(t("Департамент"),'unit-new','departments','','add')+button(t("Отдел"),'unit-new','teams','primary','add'):''))+
  panel(t("Дерево подразделений"),'<ul class="org-tree">'+archiveFilter.map(row=>node(row,'brands')).join('')+'</ul>',
   button(activeOnly?t("Показать архив"):t("Скрыть архив"),'toggle-org'));
}
async function unitForm(kind,id){
 const current=id?await api(unitPath(kind,id)):null;
 const orgRow=current?.data || {};
 const kindLabel=t(unitLabels[kind]);
 const parent=kind==='departments'?[t("Бренд"),'brand_id',options('brands',live)]:
  kind==='teams'?[t("Департамент"),'department_id',unitChoices('departments',availableDepartments())]:null;
 form(id?t("Изменить подразделение"):t("Новое подразделение"),
  field(t("Тип"),'unit_type',{value:kindLabel,readonly:true})+
  (!id&&parent?field(parent[0],parent[1],{options:parent[2],required:true,placeholder:t("Выберите подразделение")}):'')+
  field(t("Код"),'code',{value:orgRow.code,required:true,readonly:Boolean(id),attr:'maxlength="32"'})+
  field(t("Название"),'name',{value:orgRow.name,required:true,attr:'maxlength="160"'})+
  (id?field(t("Статус"),'archived',{required:true,value:orgRow.archived_at?'true':'false',options:[['false',t("Действует")],['true',t("В архиве")]]})+
   notice(t("При архивировании подразделение исчезнет из списка доступных для новых назначений.")):''),
  async values=>{
   const body=id?{name:values.name,archived_at:values.archived==='true'?true:null}:{code:values.code,name:values.name,...(parent?{[parent[1]]:values[parent[1]]}:{})};
   await api(unitPath(kind,id),{method:id?'PATCH':'POST',body,etag:current?.etag});
   await success(t("Подразделение сохранено."),true);
  });
 state.retryDialog=()=>unitForm(kind,id);
}
async function unitDelete(kind,id){
 const path=unitPath(kind,id);
 const resource=await api(path);
 form(t("Удалить подразделение"),detail([[t("Название"),resource.data.name],[t("Код"),resource.data.code]])+
  notice(t("Удаление необратимо. Подразделение со связанными данными можно архивировать."),true),async()=>{
   await api(path,{method:'DELETE',etag:resource.etag});await success(t("Подразделение удалено."),true);
  },t("Удалить"));
}
const accountRoles=()=>['ADMIN','HR','DIRECTOR','TEAM_LEAD','EMPLOYEE'].map(role=>[role,label(role)]);
const accountPath=id=>'users/'+(id?enc(id)+'/':'');
const scopedRole=role=>['DIRECTOR','TEAM_LEAD'].includes(role);
const scopeKey=scope=>scope.team_id?`team_id:${scope.team_id}`:`department_id:${scope.department_id}`;
const scopeTitle=scope=>{
 const type=scope.team_id?'teams':'departments';
 const row=unit(type,scope.team_id||scope.department_id);
 return row?unitLabel(type,row):'';
};
const scopeNames=scopes=>(scopes||[]).map(scopeTitle).filter(Boolean).join(', ')||t("Нет доступа");
function accountScope(row){
 if(row.role==='ADMIN')return t("Все бренды");
 if(row.role==='EMPLOYEE')return t("Только свои задачи");
 if(row.role==='HR')return h((row.brand_ids||[]).map(id=>unitName(unit('brands',id))).filter(Boolean).join(', ')||t("Бренды не назначены"))+
  '<small class="cell-sub">'+(row.audit_access?t("Аудит разрешён"):t("Аудит закрыт"))+'</small>'+
  (row.delete_records?("<small class=\"cell-sub\">"+t("Удаление записей разрешено")+"</small>"):'');
 return ("<strong>"+t("Просмотр")+"</strong> ")+h(scopeNames(row.view_scopes))+("<small class=\"cell-sub\">"+t("Загрузка данных: "))+h(scopeNames(row.upload_scopes))+'</small>';
}
async function usersView(){
 const {data}=await api('users/',{query:query({})});
 const entries=rows(data).map(row=>tr('<strong>'+h(row.email)+'</strong>',h(label(row.role)),accountScope(row),pill(row.is_active?'ACTIVE':'INACTIVE'),
  date(row.created_at,true),'<div class="row-actions">'+button(t("Настроить"),'account-edit',row.id,'compact','edit')+
  (admin()?button(row.is_active?t("Сброс пароля"):t("Пригласить"),'account-link',JSON.stringify([row.id,row.is_active?'password-reset':'invite']),'compact')+
   button(t("Удалить"),'account-delete',row.id,'compact danger'):'')+'</div>'));
 return title(t("Учётные записи"),admin()?t("Роли, права и одноразовые ссылки"):t("Области просмотра и загрузки для руководителей"),admin()?button(t("Создать запись"),'account-new','','primary','add'):'')+
  panel(t("Доступ к системе"),table([[t("Корпоративный email"),'email'],t("Роль"),t("Область"),t("Статус"),[t("Создана"),'created_at'],t("Действия")],entries,pagination(data),true),'','',true,
   filters({placeholder:t("Найти по email"),categories:false,scope:false,extra:select('role',t("Роль"),admin()?accountRoles():accountRoles().filter(([role])=>scopedRole(role)),state.filter.role,t("Все роли"),'data-filter')+
    select('is_active',t("Статус"),[['true',t("Активна")],['false',t("Неактивна")]],state.filter.is_active,t("Любой статус"),'data-filter')}));
}
function checkGroup(name,legend,choices,checked=[]){
 const selected=new Set(checked);
 const items=choices.map(([value,title])=>'<label class="scope-choice"><input type="checkbox" name="'+h(name)+'" value="'+h(value)+'"'+(selected.has(value)?' checked':'')+'><span>'+h(title)+'</span></label>');
 return '<fieldset class="scope-group"><legend>'+h(legend)+'</legend><div class="scope-list">'+(items.join('')||("<span class=\"cell-sub\">"+t("Нет доступных подразделений")+"</span>"))+'</div></fieldset>';
}
const availableGrantOptions=()=>[...options('departments').map(([id,title])=>[`department_id:${id}`,title]),...options('teams').map(([id,title])=>[`team_id:${id}`,title])];
const grantFields=row=>'<div class="scope-grid">'+
 checkGroup('view_scopes',t("Просмотр"),availableGrantOptions(),(row.view_scopes||[]).map(scopeKey))+
 checkGroup('upload_scopes',t("Загрузка данных"),availableGrantOptions(),(row.upload_scopes||[]).map(scopeKey))+'</div>';
function getGrants(element){
 const fields=new FormData(element);
 const read=name=>fields.getAll(name).map(value=>{const [key,id]=value.split(':');return {[key]:id};});
 return {view_scopes:read('view_scopes'),upload_scopes:read('upload_scopes')};
}
const sameSelections=(first,second)=>first.length===second.length&&first.every(value=>second.includes(value));
function changedGrants(element,row,force=false){
 return Object.fromEntries(Object.entries(getGrants(element)).filter(([key,scopes])=>force||!sameSelections(scopes.map(scopeKey),(row[key]||[]).map(scopeKey))));
}
async function accountForm(id){
 const existing=id?await api(accountPath(id)):null;
 const row=existing?.data||{};
 if(hr()){
  if(!scopedRole(row.role))throw new Error(t("Настройка этой учётной записи недоступна."));
  form(t("Права руководителя"),detail([['Email',row.email],[t("Роль"),label(row.role)]])+grantFields(row),async (_values,element)=>{
   const grants=changedGrants(element,row);
   if(!Object.keys(grants).length){dialog.close();return;}
   await api(accountPath(id),{method:'PATCH',etag:existing.etag,body:grants});
   await success(t("Области доступа сохранены."));
  });
  state.retryDialog=()=>accountForm(id);
  return;
 }
 const roster=await all('employees/',{include_inactive:true});
 const role=row.role||'HR';
 const staffOptions=roster.map(item=>[item.id,item.full_name+' · '+item.employee_key]);
 const employee=roster.find(item=>item.id===row.employee_id);
 if(row.employee_id && !employee)staffOptions.unshift([row.employee_id,row.employee_id]);
 const work=form(id?t("Настроить учётную запись"):t("Создать учётную запись"),
  field(t("Корпоративный email"),'email',{type:'email',required:true,value:row.email,readonly:Boolean(id)})+
  field(t("Роль"),'role',{required:true,value:role,options:accountRoles()})+
  field(t("Сотрудник"),'employee_id',{value:row.employee_id,options:staffOptions,placeholder:t("Без связи с кадровой записью")})+
  '<div data-account-scope></div>'+
  '<div class="form" data-account-hr>'+checkGroup('brand_ids',t("Назначенные бренды"),options('brands'),row.brand_ids||[])+
  '<label class="scope-choice audit-choice"><input type="checkbox" name="audit_access"'+(row.audit_access?' checked':'')+(t("> Разрешить просмотр аудита назначенных брендов")+"</label>")+
  '<label class="scope-choice"><input type="checkbox" name="delete_records"'+(row.delete_records?' checked':'')+(t("> Разрешить удаление записей без связанных данных в назначенных брендах")+"</label></div>")+
  '<div data-account-manager>'+grantFields(row)+'</div>'+
  (id?field(t("Состояние записи"),'active',{value:row.is_active?'yes':'no',options:[['yes',t("Активна")],['no',t("Отключена")]]})+
   notice(t("Изменения отзовут действующие сессии и одноразовые ссылки этой записи."),true):notice(t("После создания записи сформируйте одноразовую ссылку для установки пароля."))),
  async (values,element)=>{
   const employeeId=values.employee_id || null;
   const scopeValues={};
   if(!id||values.role!==row.role||employeeId!==row.employee_id)Object.assign(scopeValues,{role:values.role,employee_id:employeeId});
   if(values.role==='HR'){
    const brand_ids=new FormData(element).getAll('brand_ids');
    const audit_access=element.elements.audit_access.checked;
    const delete_records=element.elements.delete_records.checked;
    if(!id||values.role!==row.role||!sameSelections(brand_ids,row.brand_ids||[]))scopeValues.brand_ids=brand_ids;
    if(!id||values.role!==row.role||audit_access!==row.audit_access)scopeValues.audit_access=audit_access;
    if(!id||values.role!==row.role||delete_records!==row.delete_records)scopeValues.delete_records=delete_records;
   }
   if(scopedRole(values.role))Object.assign(scopeValues,changedGrants(element,row,!id||values.role!==row.role));
   if(id){
    const oldState=Boolean(row.is_active);
    const active=values.active==='yes';
    if(active!==oldState)scopeValues.is_active=active;
    if(!Object.keys(scopeValues).length){dialog.close();return;}
    await api(accountPath(id),{method:'PATCH',etag:existing.etag,body:scopeValues});
    if(id===state.user.id){
     state.user=null;state.csrf=null;dialog.close();authView();flash(t("Права изменены. Войдите снова."));return;
    }
    await success(t("Доступ обновлён."));
   } else {
    const created=await api(accountPath(),{method:'POST',body:{email:values.email,employee_id:employeeId,...scopeValues}});
    show(t("Учётная запись создана"),'<div class="form">'+detail([['Email',created.data.email],[t("Роль"),label(created.data.role)]])+
     '<div class="buttons">'+button(t("Сформировать приглашение"),'account-link',JSON.stringify([created.data.id,'invite']),'primary')+button(t("Закрыть"),'close')+'</div></div>');
    await render();
   }
  });
 function refreshScope(){
  const currentRole=work.elements.role.value;
  const selected=roster.find(item=>item.id===work.elements.employee_id.value);
  work.elements.employee_id.required=scopedRole(currentRole)||currentRole==='EMPLOYEE';
  work.querySelector('[data-account-hr]').hidden=currentRole!=='HR';
  work.querySelector('[data-account-manager]').hidden=!scopedRole(currentRole);
  const primaryOrg=[org(selected,'brand_name'),org(selected,'department_name'),org(selected,'team_name')].filter(Boolean).join(' / ');
  work.querySelector('[data-account-scope]').innerHTML=currentRole==='ADMIN'?detail([[t("Область доступа"),t("Вся система")]]):currentRole==='EMPLOYEE'?detail([[t("Область доступа"),t("Только свои задачи")]]):
   scopedRole(currentRole)?detail([[t("Основное подразделение"),primaryOrg||t("Выберите сотрудника")]]):'';
 }
 work.elements.role.addEventListener('change',refreshScope);
 work.elements.employee_id.addEventListener('change',refreshScope);
 refreshScope();
 state.retryDialog=()=>accountForm(id);
}
async function accountDelete(id){
 const path=accountPath(id);
 const resource=await api(path);
 form(t("Удалить учётную запись"),detail([['Email',resource.data.email]])+
  notice(t("Сессии и одноразовые ссылки прекратят действовать сразу. Карточка сотрудника, задачи и расчёты сохранятся."),true),async()=>{
   await api(path,{method:'DELETE',etag:resource.etag});
   if(state.user.id===id){resetLogin();flash(t("Учётная запись удалена."));return;}
   await success(t("Учётная запись удалена."));
  },t("Удалить"));
}
async function accountLink(id,type){
 const {data}=await api(accountPath(id)+type+'/',{method:'POST',body:{}});
 show(type==='invite'?t("Приглашение"):t("Ссылка для сброса пароля"),
  '<div class="form">'+notice(t("Передайте ссылку сотруднику по согласованному каналу после проверки личности."))+
  field(t("Одноразовая ссылка"),'link',{value:data.url,readonly:true})+detail([[t("Действует до"),date(data.expires_at,true)]])+
  '<div class="buttons">'+button(t("Скопировать ссылку"),'copy-link','','primary')+button(t("Закрыть"),'close')+'</div></div>');
}
const eventLabels={EMPLOYEE_CREATED:'Создан сотрудник',EMPLOYEE_UPDATED:'Обновлён сотрудник',EMPLOYEE_TRANSFERRED:'Переведён сотрудник',ASSIGNMENT_CREATED:'Создано назначение',ASSIGNMENT_ENDED:'Завершено назначение',TASK_CREATED:'Создана задача',TASK_UPDATED:'Изменена задача',TASK_REMOVED:'Снята задача',PERIOD_CREATED:'Создан месяц',PERIOD_LOCKED:'Закрыт месяц',PERIOD_REOPENED:'Открыт месяц повторно',QUARTER_PUBLISHED:'Опубликован квартал',USER_CREATED:'Создана учётная запись',USER_ACCESS_CHANGED:'Изменены права',INVITE_ISSUED:'Выдано приглашение',RESET_ISSUED:'Сформирована ссылка сброса',IMPORT_PREVIEW:'Проверен файл Excel',IMPORT_COMMITTED:'Применён импорт',EXPORT_CREATED:'Сформирована выгрузка',ORG_UNIT_CREATED:'Добавлено подразделение',ORG_UNIT_UPDATED:'Обновлено подразделение'};
Object.assign(eventLabels,{
 EMPLOYEE_ARCHIVED:'Карточка сотрудника архивирована',EMPLOYEE_RESTORED:'Карточка сотрудника восстановлена',EMPLOYEE_DELETED:'Карточка сотрудника удалена',
 ASSIGNMENT_CANCELLED:'Будущее назначение отменено',TASK_ARCHIVED:'Снята задача',QUARTER_COEFFICIENT_CHANGED:'Изменён коэффициент квартала',
 QUARTER_REOPENED:'Открыт квартал повторно',
 USER_DELETED:'Учётная запись удалена',USER_ACTIVATED:'Учётная запись активирована',PASSWORD_RESET:'Пароль изменён',ORG_UNIT_DELETED:'Удалено подразделение',
 LOGIN:'Вход в систему',LOGOUT:'Выход из системы',LOGIN_FAILED:'Ошибка входа',EXPORT_DOWNLOADED:'Выгрузка скачана',
 AUDIT_RESTORED:'Запись восстановлена из аудита',
});
const eventName=code=>t(eventLabels[code]) || code;
const auditObjectLabels={employee:'Сотрудник',task:'Задача',brands:'Бренд',departments:'Департамент',teams:'Отдел',
 account_user:'Учётная запись',period_month:'Месяц',period_quarter:'Квартал',quarter_coefficient:'Коэффициент квартала',xlsx_job:'Операция Excel'};
const auditObjectName=type=>t(auditObjectLabels[type])||type||'—';
let auditActors=new Map();
const auditActor=row=>auditActors.get(row.actor_id)||(row.actor_id===state.user?.id?state.user?.email:null)||row.actor_id||t("Система");
async function auditView(){
 const parameters=query({});
 if(parameters.occurred_from)parameters.occurred_from=new Date(parameters.occurred_from+'T00:00:00+03:00').toISOString();
 if(parameters.occurred_to)parameters.occurred_to=new Date(parameters.occurred_to+'T23:59:59.999+03:00').toISOString();
 const [{data},accounts]=await Promise.all([api('audit-events/',{query:parameters}),all('users/').catch(()=>[])]);
 auditActors=new Map(accounts.map(account=>[account.id,account.email]));
 const entries=rows(data).map(row=>tr(date(row.occurred_at,true),h(auditActor(row)),
  '<strong>'+h(eventName(row.event_code))+'</strong><small class="cell-sub">'+h(row.event_code)+'</small>',h(auditObjectName(row.object_type)),pill(row.outcome),button(t("Детали"),'audit-detail',String(row.id),'compact','more')));
 const toolbar='<form class="toolbar" data-filters role="search">'+field(t("С даты"),'occurred_from',{type:'date',value:state.filter.occurred_from})+
  field(t("По дату"),'occurred_to',{type:'date',value:state.filter.occurred_to})+
  field(t("Код события"),'event_code',{value:state.filter.event_code,placeholder:'PERIOD_LOCKED'})+
  field(t("Идентификатор объекта"),'object_id',{value:state.filter.object_id})+
  field(t("Результат"),'outcome',{value:state.filter.outcome,options:[['',t("Любой")],['SUCCESS',t("Выполнено")],['FAILURE',t("Ошибка")]]})+
  ("<button class=\"btn compact\" type=\"submit\">"+t("Найти")+"</button>")+button(t("Сбросить"),'reset','','quiet compact')+'</form>';
 return title(t("Аудит"),t("Журнал действий и изменений"))+panel(t("События"),table([[t("Дата и время"),'occurred_at'],t("Инициатор"),t("Действие"),t("Объект"),t("Результат"),''],entries,pagination(data),true),'','',true,toolbar);
}
const auditFields=[['title','Название'],['description','Описание'],['employee_key','Табельный номер'],['full_name','ФИО'],['position','Должность'],
 ['name','Название'],['code','Код'],['email','Email'],['role','Роль',label],['category','Категория',label],['weight_pct','Вес',percent],
 ['value_target','План, ед.'],['value_fact','Факт, ед.'],['completion_pct','Выполнение',percent],['contribution_pct','Вклад, п. п.',points],
 ['coefficient_pct','Коэффициент',percent],['effective_from','Начало назначения',date],['effective_to','Окончание назначения',date],
 ['brand_name','Бренд'],['department_name','Департамент'],['team_name','Отдел'],
 ['archived_at','Архив',value=>value?t("В архиве"):t("Активна")],['is_active','Состояние записи',value=>label(value?'ACTIVE':'INACTIVE')],
 ['audit_access','Аудит',value=>t(value?'Аудит разрешён':'Аудит закрыт')],['delete_records','Удаление записей разрешено',value=>t(value?'Да':'Нет')],
 ['view_scopes','Просмотр',values=>scopeNames(rows(values))],['upload_scopes','Загрузка данных',values=>scopeNames(rows(values))],
 ['brand_ids','Назначенные бренды',ids=>rows(ids).map(id=>unitName(unit('brands',id))).filter(Boolean).join(', ')||t("Бренды не назначены")],
 ['status','Состояние',label],['month','Месяц',monthName],['quarter','Квартал',quarterName],['publication_version','Версия'],['approval_reference','Реквизиты согласования'],
 ['approval_date','Дата согласования',date],['rows','Строк',number],['kind','Тип данных',value=>t(xlsxKinds[value]||({tasks:'Задачи',employees:'Сотрудники'})[value])||value]];
const auditRecord=value=>value&&typeof value==='object'&&!Array.isArray(value)?value:{};
function auditContent(row){
 const delta=auditRecord(row.delta), before=auditRecord(delta.before??delta.from??delta.previous), after=auditRecord(delta.after??delta.to);
 const subject={...before,...auditRecord(delta.assignment),...delta,...after};
 if(row.object_type==='period_month')subject.month??=row.object_id;
 if(row.object_type==='period_quarter')subject.quarter??=row.object_id;
 const facts=[], changes=[];
 for(const [key,name,format=String] of auditFields){
  const property=subject[key];
  const fromTo=auditRecord(delta[key]);
  const previous=Object.hasOwn(fromTo,'from')?fromTo.from:before[key];
  const current=Object.hasOwn(fromTo,'to')?fromTo.to:after[key];
  const display=value=>h(value==null&&key!=='archived_at'?'—':format(value));
  if(previous!==undefined&&current!==undefined&&JSON.stringify(previous)!==JSON.stringify(current)) {
   changes.push(tr(h(t(name)),display(previous),display(current)));
  }else if(property!=null&&(typeof property!=='object'||Array.isArray(property)&&['brand_ids','view_scopes','upload_scopes'].includes(key))){
   facts.push([t(name),property,display]);
  }
 }
 for(const [key,value] of Object.entries(auditRecord(delta.counts))){
  if(Object.hasOwn(countLabels,key)&&typeof value==='number')facts.push([t(countLabels[key]),value,number]);
 }
 return detail([[t("Дата"),date(row.occurred_at,true)],[t("Инициатор"),auditActor(row)],[t("Объект"),auditObjectName(row.object_type)],
  [t("Результат"),label(row.outcome)],...facts,...(row.reason?[[t("Причина"),row.reason]]:[])])+
  (changes.length?'<div><h3>'+h(t("Что изменилось"))+'</h3>'+table([t("Поле"),t("Было"),t("Стало")],changes)+'</div>':'');
}
const auditPath=id=>'audit-events/'+enc(id)+'/';
async function auditDetail(id){
 const {data:row}=await api(auditPath(id));
 const recovery=row.recovery?.available?'<div class="buttons">'+button(t("Восстановить"),'audit-restore',String(row.id),'primary','refresh')+'</div>':
  row.recovery?.reason?notice(translateMessage(row.recovery.reason)):'';
 const technical=detail([[t("Код события"),row.event_code],[t("Идентификатор объекта"),row.object_id],[t("Запрос"),row.request_id]])+
  (Object.keys(auditRecord(row.delta)).length?'<pre class="pre-wrap">'+h(JSON.stringify(row.delta,null,2))+'</pre>':'');
 show(eventName(row.event_code),'<div class="form">'+auditContent(row)+recovery+
  '<details><summary>'+h(t("Технические данные"))+'</summary>'+technical+'</details></div>',true);
}
async function confirmAuditRestore(id){
 const {data:row}=await api(auditPath(id));
 if(!row.recovery?.available){await auditDetail(id);return;}
 form(t("Восстановить запись"),auditContent(row)+notice(t("В журнале появится новое событие о восстановлении."))+
  field(t("Причина восстановления"),'reason',{type:'textarea',attr:'maxlength="500"'}),async data=>{
   await api(auditPath(id)+'restore/',{method:'POST',body:{reason:data.reason.trim()}});
   await success(t("Запись восстановлена."),true);
  },t("Восстановить"));
}
