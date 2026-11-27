import { randomBytes, scrypt, scryptSync } from 'node:crypto';
import { promisify } from 'node:util';
import { installAccess } from './access.mjs';

const roles = ['ADMIN','HR','DIRECTOR','TEAM_LEAD','EMPLOYEE'];
const mockDomain = 'test.ru';
const mockPassword = 'CheryDemo2026!';
const fixedDummy = '137f8084e89d7d1e50e92e375ced1b33';
const normalize = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const emailValid = value => value.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value);
const corporateDomains = 'chery.ru,onivesrus.ru,tenet.ru,atjrus.ru,esteo.ru,exeed.ru,jeland.ru,omoda.ru';
const allowlist = (value, demo) => new Set((demo ? mockDomain : value || corporateDomains).split(',').map(normalize).filter(Boolean));
const expiry = hours => new Date(Date.now()+hours*3600000).toISOString();
const derivePassword = promisify(scrypt);
const passwordHash = async (password, salt = randomBytes(16).toString('hex')) => `${salt}:${(await derivePassword(password,salt,64)).toString('hex')}`;
const sharedNetworkLimit = 64;

function passwordPolicy(api, password, email) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128 || !/[\p{L}]/u.test(password) || !/\d/.test(password) || (/^[^@]{4,}/.test(email) && password.toLowerCase().includes(email.split('@')[0]))) {
    api.fail(400,'WEAK_PASSWORD','Укажите пароль от 12 до 128 символов с буквами и цифрами. Он не должен содержать логин.');
  }
}

export function bootstrap(api, { demo, bootstrapEmail, bootstrapPassword, allowDomains }) {
  const base = ['JELAND','TENET','ESTEO','TENET PLUS'];
  api.tx(() => {
    if (demo || !api.get("SELECT value FROM settings WHERE key='prepared_workbook'")) {
      for (const name of base) {
        const code=name.replace(' ','_');
        api.run(`INSERT OR IGNORE INTO brands(id,code,name) SELECT ?,?,? WHERE NOT EXISTS
          (SELECT 1 FROM archived_report_brands WHERE code=?)`,api.id(),code,name,code);
      }
    }
    if (demo) renameLegacyDemoAccounts(api);
    const existing = api.get('SELECT id FROM users LIMIT 1');
    if (existing && api.get("SELECT id FROM users WHERE role='ADMIN' AND is_active=1 AND deleted_at IS NULL LIMIT 1")) return;
    const email = demo ? `admin@${mockDomain}` : normalize(bootstrapEmail ?? api.get("SELECT value FROM settings WHERE key='initial_admin_email'")?.value);
    const password = demo ? mockPassword : bootstrapPassword;
    if (!email || !password) api.fail(400,'BOOTSTRAP_REQUIRED','При первом запуске задайте HRKPI_ADMIN_EMAIL и HRKPI_ADMIN_PASSWORD либо запустите демо.');
    if (!emailValid(email) || !allowlist(allowDomains,demo).has(email.split('@')[1])) api.fail(400,'DOMAIN_NOT_ALLOWED','Укажите email администратора из разрешённого домена.');
    if (!demo) passwordPolicy(api,password,email);
    const admin = api.id();
    const salt = randomBytes(16).toString('hex');
    const hashed = `${salt}:${scryptSync(password,salt,64).toString('hex')}`;
    api.run('INSERT INTO users(id,email,password,role,is_active,manage_access,created_at) VALUES (?,?,?,?,1,1,?)',admin,email,hashed,'ADMIN',api.now());
    if (demo && !existing) {
      const brands = api.all('SELECT id FROM brands ORDER BY code').map(brand=>brand.id);
      api.run('INSERT INTO users(id,email,password,role,brand_ids,is_active,created_at) VALUES (?,?,?,?,?,1,?)',api.id(),`hr@${mockDomain}`,hashed,'HR',JSON.stringify(brands),api.now());
      seedDemo(api,admin,hashed);
    }
  });
}

function renameLegacyDemoAccounts(api) {
  const newEmail = "substr(legacy.email,1,instr(legacy.email,'@')) || ?";
  api.run(`UPDATE users AS legacy SET email=${newEmail},version=version+1
    WHERE legacy.deleted_at IS NULL AND legacy.email LIKE '%@chery.example'
      AND NOT EXISTS (SELECT 1 FROM users WHERE email=(${newEmail}))`,mockDomain,mockDomain);
}

function seedDemo(api, admin, hashed) {
  const names = [
    ['Maria Sokolova','Alexey Voronov','Olga Krylova'],['Anna Volkova','Dmitry Orlov','Ekaterina Lebedeva'],
    ['Irina Pavlova','Mikhail Smirnov','Sofia Romanova'],['Nikita Belov','Polina Morozova','Kirill Novikov']
  ];
  const positions = ['Sales Director','Dealer Network Team Lead','Operations Specialist'];
  const months = [];
  const today = api.today();
  const first = new Date(`${today.slice(0,7)}-01T12:00:00Z`);
  for (let offset = -2; offset <= 0; offset++) {
    const date = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth()+offset,1,12));
    const month = date.toISOString().slice(0,7);
    const quarter = `${date.getUTCFullYear()}-Q${Math.floor(date.getUTCMonth()/3)+1}`;
    months.push(month);
    api.run('INSERT OR IGNORE INTO quarters(quarter) VALUES (?)',quarter);
    api.run('INSERT INTO months(month) VALUES (?)',month);
  }
  const brands = api.all("SELECT * FROM brands ORDER BY CASE code WHEN 'JELAND' THEN 1 WHEN 'TENET' THEN 2 WHEN 'ESTEO' THEN 3 ELSE 4 END");
  for (const [brandIndex, brand] of brands.entries()) {
    const department = api.id(), team = api.id(), supportDepartment = api.id(), supportTeam = api.id();
    api.run('INSERT INTO departments(id,brand_id,code,name) VALUES (?,?,?,?)',department,brand.id,'SALES','Commercial Department');
    api.run('INSERT INTO teams(id,department_id,code,name) VALUES (?,?,?,?)',team,department,'RETAIL','Dealer Network Development');
    api.run('INSERT INTO departments(id,brand_id,code,name) VALUES (?,?,?,?)',supportDepartment,brand.id,'OPERATIONS','Operations Department');
    api.run('INSERT INTO teams(id,department_id,code,name) VALUES (?,?,?,?)',supportTeam,supportDepartment,'SERVICE','Operations Support');
    for (const [index,name] of names[brandIndex].entries()) {
      const employee = api.id(), code = String(421 + brandIndex*10 + index).padStart(6,'0');
      const category = index === 2 ? 'SUPPORT' : 'BUSINESS';
      const employeeTeam = index === 2 ? supportTeam : team;
      api.run('INSERT INTO employees(id,employee_key,full_name,position) VALUES (?,?,?,?)',employee,code,name,positions[index]);
      api.run('INSERT INTO assignments(id,employee_id,team_id,category,effective_from,created_by) VALUES (?,?,?,?,?,?)',api.id(),employee,employeeTeam,category,`${months[0]}-01`,admin);
      if (brandIndex === 0 && index < 2) {
        const director = index === 0;
        api.run('INSERT INTO users(id,email,password,employee_id,role,department_id,team_id,scope_granted_on,is_active,created_at) VALUES (?,?,?,?,?,?,?,?,1,?)',api.id(),`${director ? 'director' : 'lead'}@${mockDomain}`,hashed,employee,director?'DIRECTOR':'TEAM_LEAD',director?department:null,director?null:team,today,api.now());
      }
      for (const [monthIndex,month] of months.entries()) {
        api.run('INSERT INTO period_employees(month,employee_id) VALUES (?,?)',month,employee);
        const reduced = monthIndex === 2 && index === 2 && brandIndex < 2;
        const missing = monthIndex === 2 && index === 1 && brandIndex % 2 === 0;
        const plan = category === 'BUSINESS' ? ['Meet the sales target','Prepare the dealer network report'] : ['Meet the operations support target','Review the quality of internal processes'];
        const values = [[plan[0],'60.00',brandIndex === 0 && index === 0 ? '120.00' : `${98 + brandIndex + index}.00`],[plan[1],reduced?'30.00':'40.00',missing?null:'80.00']];
        for (const [title,weight,fact] of values) api.run('INSERT INTO tasks(id,month,employee_id,title,weight_pct,completion_pct,created_by,updated_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',api.id(),month,employee,title,weight,fact,admin,admin,api.now(),api.now());
      }
    }
  }
}

export function accounts(api, { demo, secure, allowDomains, origin }) {
  const access = installAccess(api);
  const hosts = allowlist(allowDomains,demo);
  const secureFlag = secure ? '; Secure' : '';
  const cookie = (name,value,lifetime) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${lifetime}${secureFlag}`;
  const findUser = id => api.get('SELECT * FROM users WHERE id=? AND deleted_at IS NULL',id);
  const userById = id => findUser(id) || api.fail(404,'NOT_FOUND','Учётная запись не найдена.');
  const managerScopeKeys = ['view_scopes','upload_scopes'];
  function userBody(row, viewer = null) {
    const visible = scope => !access.isHR(viewer) || access.assignedBrands(viewer).includes(scope.brand_id);
    const home = access.employeeOrg(row.employee_id);
    const department_id = access.isHR(viewer) && row.department_id && !visible(access.scopeOrg({department_id:row.department_id}) ?? {}) ? null : row.department_id;
    const team_id = access.isHR(viewer) && row.team_id && !visible(access.scopeOrg({team_id:row.team_id}) ?? {}) ? null : row.team_id;
    const employee = access.isEmployee(row) && row.employee_id ? api.get('SELECT employee_key FROM employees WHERE id=?',row.employee_id) : null;
    return {
      id:row.id,email:row.email,role:row.role,employee_id:row.employee_id,department_id,team_id,
      ...(employee ? {employee_key:employee.employee_key} : {}),
      scope:row.role==='DIRECTOR'?{department_id}:row.role==='TEAM_LEAD'?{team_id}:null,
      ...(home && visible(home) ? {home_org:home} : {}),
      brand_ids:access.isHR(row)?access.assignedBrands(row):[],
      audit_access:access.canAudit(row),
      delete_records:access.isHR(row)&&Boolean(row.delete_records),
      view_scopes:access.effectiveScopes(row,'view').filter(visible),
      upload_scopes:access.effectiveScopes(row,'upload').filter(visible),
      is_active:Boolean(row.is_active),manage_access:access.isStaff(row),version:row.version,created_at:row.created_at,last_login:row.last_login,
    };
  }

  function mayManageUser(actor,row) {
    return access.isAdmin(actor) || (access.isHR(actor) && access.isManager(row) && access.canManageOrg(actor, access.employeeOrg(row.employee_id)));
  }

  function managedUser(ctx) {
    const row = userById(ctx.params.id);
    if (!mayManageUser(ctx.user,row)) api.fail(404,'NOT_FOUND','Учётная запись не найдена.');
    return row;
  }
  function throttle(ctx, operation, login = '', networkLimit = 12) {
    const buckets = [[api.hash(`${operation}|ip|${ctx.remote}`),networkLimit]];
    if (login) buckets.push([api.hash(`${operation}|login|${login}`),12]);
    const at = Date.now();
    return api.tx(() => buckets.map(([key,limit])=>{
      const attempt = api.get('SELECT * FROM attempts WHERE bucket=?',key);
      const current = attempt?.expires_at > at ? attempt : null;
      if (current?.count >= limit) throw Object.assign(new Error('Слишком много попыток. Повторите через несколько минут.'),{status:429,code:'RATE_LIMITED',headers:{'Retry-After':'600'}});
      const expires = current?.expires_at ?? at+600000;
      api.run('INSERT OR REPLACE INTO attempts(bucket,count,expires_at) VALUES (?,?,?)',key,(current?.count ?? 0)+1,expires);
      return {key,expires};
    }));
  }
  function releaseSuccessfulAttempt([network,account]) {
    api.run('UPDATE attempts SET count=count-1 WHERE bucket=? AND expires_at=? AND count>0',network.key,network.expires);
    if (account) api.run('DELETE FROM attempts WHERE bucket=? AND expires_at=?',account.key,account.expires);
  }
  const resolveOrigin = ctx => origin || `${secure?'https':'http'}://${ctx.header('host')}`;
  const verifyEmail = value => {
    const email = normalize(value);
    if (!emailValid(email) || !hosts.has(email.split('@')[1])) api.fail(400,'DOMAIN_NOT_ALLOWED','Укажите корпоративный email из разрешённого домена.');
    return email;
  };
  function configureRole(body, previous = {}) {
    const role = body.role ?? previous.role;
    if (!roles.includes(role)) api.fail(400,'INVALID_ROLE','Укажите допустимую роль.');
    const employee_id = (Object.hasOwn(body,'employee_id') ? body.employee_id : previous.employee_id) || null;
    if (employee_id && (typeof employee_id !== 'string' || !api.get('SELECT id FROM employees WHERE id=?',employee_id))) api.fail(404,'NOT_FOUND','Сотрудник не найден.');
    if (access.isStaff({role})) return { role,employee_id,department_id:null,team_id:null };
    const home = access.employeeOrg(employee_id);
    if (access.isEmployee({role})) {
      if (!home || home.archived_at) api.fail(409,'SCOPE_ASSIGNMENT_MISMATCH','Для учётной записи сотрудника нужно действующее кадровое назначение.');
      if (body.department_id || body.team_id) api.fail(400,'INVALID_SCOPE','Доступ сотрудника определяется его кадровой карточкой.');
      return { role,employee_id,department_id:null,team_id:null };
    }
    if (!home) api.fail(409,'SCOPE_ASSIGNMENT_MISMATCH','У руководителя должно быть действующее кадровое назначение.');
    const department_id = role==='DIRECTOR' ? home.department_id : null;
    const team_id = role==='TEAM_LEAD' ? home.team_id : null;
    if ((body.department_id && body.department_id !== department_id) || (body.team_id && body.team_id !== team_id)) api.fail(409,'SCOPE_ASSIGNMENT_MISMATCH','Основное подразделение должно совпадать с кадровым назначением.');
    return { role,employee_id,department_id,team_id };
  }

  function brandIds(value) {
    if (!Array.isArray(value) || value.some(id => typeof id!=='string' || !access.scopeOrg({brand_id:id}))) api.fail(400,'INVALID_BRANDS','Выберите бренды из справочника.');
    return [...new Set(value)];
  }

  function managerGrants(value, viewer) {
    if (!Array.isArray(value)) api.fail(400,'INVALID_SCOPE','Укажите список отделов или департаментов.');
    const grants = new Map();
    for (const item of value) {
      const field = item?.team_id ? 'team_id' : 'department_id';
      if (!item || typeof item!=='object' || Array.isArray(item) || typeof item[field]!=='string' || item.team_id && item.department_id) api.fail(400,'INVALID_SCOPE','Для каждой области укажите один отдел или департамент.');
      const area = access.scopeOrg({[field]:item[field]});
      if (access.isHR(viewer) && (!area || !access.canManageOrg(viewer,area))) api.fail(403,'GRANT_OUTSIDE_SCOPE','Подразделение в области недоступно.');
      if (!area || item.brand_id && item.brand_id !== area.brand_id) api.fail(400,'INVALID_SCOPE','Подразделение в области недоступно.');
      const current = {[field]:area[field],brand_id:area.brand_id};
      grants.set(`${field}:${area[field]}`,current);
    }
    return [...grants.values()];
  }

  function permissions(body, role, viewer, previous = {}) {
    const changedRole = role.role !== previous.role;
    const personBrands = access.isHR(role) ? JSON.stringify(Object.hasOwn(body,'brand_ids') ? brandIds(body.brand_ids) : (changedRole ? [] : access.assignedBrands(previous))) : '[]';
    if (Object.hasOwn(body,'audit_access') && typeof body.audit_access!=='boolean') api.fail(400,'INVALID_AUDIT_ACCESS','Укажите, включён ли доступ к аудиту.');
    const audit = access.isHR(role) && (body.audit_access ?? (!changedRole && Boolean(previous.audit_access)));
    if (Object.hasOwn(body,'delete_records') && (typeof body.delete_records!=='boolean' || body.delete_records && !access.isHR(role))) {
      api.fail(400,'INVALID_DELETE_RECORDS','Разрешение на удаление кадровых записей можно выдать только HR.');
    }
    const deleteRecords = access.isHR(role) && (body.delete_records ?? (!changedRole && Boolean(previous.delete_records)));
    const grants = {};
    for (const key of managerScopeKeys) {
      if (!access.isManager(role)) grants[key] = null;
      else if (!Object.hasOwn(body,key)) grants[key] = changedRole ? '[]' : previous[key];
      else {
        const selected = managerGrants(body[key],viewer);
        const retained = access.isHR(viewer) ? access.effectiveScopes(previous,key==='view_scopes'?'view':'upload').filter(scope => !access.assignedBrands(viewer).includes(scope.brand_id)) : [];
        grants[key] = JSON.stringify([...retained,...selected]);
      }
    }
    return { brand_ids:personBrands,audit_access:Number(audit),delete_records:Number(deleteRecords),...grants };
  }

  function adminPayload(body, keys) {
    if (Object.keys(body).some(key => !keys.includes(key))) api.fail(400,'INVALID_ACCOUNT_FIELDS','В запросе есть неизвестное поле учётной записи.');
  }

  function keepActiveAdmin(row) {
    if (row.is_active && access.isAdmin(row) && !api.get("SELECT id FROM users WHERE id<>? AND role='ADMIN' AND is_active=1 AND deleted_at IS NULL LIMIT 1",row.id)) {
      api.fail(409,'LAST_ADMIN','Должна остаться хотя бы одна активная учётная запись администратора.');
    }
  }

  function auditChange(ctx, row, updated) {
    const from = userBody(row,ctx.user), to = userBody(updated,ctx.user);
    const brandIds = new Set([from.home_org?.brand_id,to.home_org?.brand_id,...from.brand_ids,...to.brand_ids]);
    for (const key of managerScopeKeys) {
      for (const scope of [...from[key],...to[key]]) brandIds.add(scope.brand_id);
    }
    ctx.audit('USER_ACCESS_CHANGED','account_user',row.id,{from,to},null,[...brandIds].filter(Boolean));
  }
  api.accounts = {
    identify(ctx) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(ctx.cookies.hrkpi_session || '')) return;
      const digest = api.hash(ctx.cookies.hrkpi_session);
      const session = api.get('SELECT * FROM sessions WHERE digest=? AND expires_at>?',digest,api.now());
      if (!session) return;
      const row = findUser(session.user_id);
      if (!row?.is_active || row.epoch !== session.epoch || !hosts.has(row.email.split('@')[1]) || !access.canSignIn(row)) return;
      ctx.session = session;
      ctx.user = { ...userBody(row), epoch:row.epoch };
    },
    checkCsrf(ctx) {
      const token = ctx.header('x-csrftoken');
      const suppliedOrigin = ctx.header('origin');
      if (!/^[A-Za-z0-9_-]{43}$/.test(token || '') || !api.same(token,ctx.session?.csrf || ctx.cookies.hrkpi_csrf) || (suppliedOrigin && suppliedOrigin !== resolveOrigin(ctx)) || ctx.header('sec-fetch-site')==='cross-site') api.fail(403,'CSRF_FAILED','Обновите страницу и повторите действие.');
    }
  };
  api.route('GET','/auth/csrf/',ctx => {
    const csrf = ctx.session?.csrf || api.secret();
    return ctx.reply({csrf_token:csrf},200,{'Set-Cookie':cookie('hrkpi_csrf',csrf,28800)});
  },{public:true});
  api.route('POST','/auth/login/',async ctx => {
    const email = normalize(ctx.body.email);
    const password = ctx.body.password;
    const attempts = throttle(ctx,'login',emailValid(email)?email:'',sharedNetworkLimit);
    const row = emailValid(email) && hosts.has(email.split('@')[1]) ? api.get('SELECT * FROM users WHERE email=? AND deleted_at IS NULL',email) : null;
    const actual = await passwordHash(typeof password==='string' && password.length<=128 ? password : 'invalid',row?.password?.split(':')[0] || fixedDummy);
    const session = row && api.tx(() => {
      const current = findUser(row.id);
      if (!current?.is_active || current.epoch!==row.epoch || current.email!==row.email || !api.same(actual,current.password) || !access.canSignIn(current)) return null;
      const token=api.secret(), csrf=api.secret();
      releaseSuccessfulAttempt(attempts);
      api.run('DELETE FROM sessions WHERE expires_at<=? OR digest=?',api.now(),ctx.session?.digest || '');
      api.run('INSERT INTO sessions(digest,user_id,epoch,csrf,expires_at) VALUES (?,?,?,?,?)',api.hash(token),current.id,current.epoch,csrf,expiry(8));
      api.run('UPDATE users SET last_login=? WHERE id=?',api.now(),current.id);
      ctx.user = userBody(current);
      ctx.audit('LOGIN','account_user',current.id,{},null,access.accountBrandIds(current));
      return {token,csrf};
    });
    if (!session) {
      ctx.audit('LOGIN_FAILED','account_user',null,{},null,'FAILURE');
      api.fail(401,'INVALID_CREDENTIALS','Неверный email или пароль.');
    }
    const {token,csrf}=session;
    return ctx.reply({...ctx.user,csrf_token:csrf},200,{'Set-Cookie':[cookie('hrkpi_session',token,28800),cookie('hrkpi_csrf',csrf,28800)]});
  },{public:true});
  api.route('GET','/auth/me/',({user}) => { const {epoch,...publicUser}=user; return publicUser; },{employee:true});
  api.route('POST','/auth/logout/',ctx => {
    api.tx(() => { api.run('DELETE FROM sessions WHERE digest=?',ctx.session.digest); ctx.audit('LOGOUT','account_user',ctx.user.id,{},null,access.accountBrandIds(ctx.user)); });
    return ctx.reply(null,204,{'Set-Cookie':[cookie('hrkpi_session','',0),cookie('hrkpi_csrf','',0)]});
  },{employee:true});
  api.route('POST','/auth/password/reset-request/',ctx => {
    const email=normalize(ctx.body.email);
    if (!emailValid(email)) api.fail(400,'INVALID_EMAIL','Проверьте адрес электронной почты.');
    throttle(ctx,'reset-request',email);
    return ctx.reply({message:'Для восстановления доступа обратитесь к администратору.'},202);
  },{public:true});
  function passwordTokenOwner(digest,kind) {
    const token = api.get('SELECT * FROM password_tokens WHERE digest=? AND kind=? AND used_at IS NULL AND revoked_at IS NULL AND expires_at>?',digest,kind,api.now());
    const row = token && findUser(token.user_id);
    if (!row || kind==='reset-confirm' && !row.is_active || kind==='activate' && row.password) api.fail(400,'INVALID_TOKEN','Ссылка недействительна или её срок истёк.');
    return row;
  }
  for (const kind of ['activate','reset-confirm']) api.route('POST',`/auth/password/${kind}/`,async ctx => {
    const attempts = throttle(ctx,kind,'',sharedNetworkLimit);
    const digest = api.hash(typeof ctx.body.token==='string'?ctx.body.token:'');
    const initial = passwordTokenOwner(digest,kind);
    passwordPolicy(api,ctx.body.new_password,initial.email);
    const hash = await passwordHash(ctx.body.new_password);
    return api.tx(() => {
      const row = passwordTokenOwner(digest,kind);
      if (row.id!==initial.id || row.epoch!==initial.epoch || row.email!==initial.email) api.fail(400,'INVALID_TOKEN','Ссылка недействительна или её срок истёк.');
      releaseSuccessfulAttempt(attempts);
      api.run('UPDATE password_tokens SET used_at=? WHERE digest=?',api.now(),digest);
      api.run('UPDATE users SET password=?,is_active=1,epoch=epoch+1,version=version+1 WHERE id=?',hash,row.id);
      api.run('DELETE FROM sessions WHERE user_id=?',row.id);
      ctx.audit(kind==='activate'?'USER_ACTIVATED':'PASSWORD_RESET','account_user',row.id,{},null,access.accountBrandIds(row));
      return ctx.reply(null,204);
    });
  },{public:true});
  api.route('GET','/users/',({user,query})=>{
    let rows=api.all('SELECT * FROM users WHERE deleted_at IS NULL').filter(row=>mayManageUser(user,row)).map(row=>userBody(row,user));
    if (query.q) rows=rows.filter(row=>row.email.includes(normalize(query.q)));
    if (query.role) rows=rows.filter(row=>row.role===query.role);
    if (query.is_active!==undefined) rows=rows.filter(row=>row.is_active===(query.is_active==='true'));
    const ordering=query.ordering || 'email';
    const field=ordering.replace(/^-/,'');
    if (!['email','created_at'].includes(field)) api.fail(400,'INVALID_ORDERING','Недопустимая сортировка.');
    rows.sort((a,b)=>(a[field].localeCompare(b[field]) || a.id.localeCompare(b.id))*(ordering.startsWith('-')?-1:1));
    return api.page(rows,query);
  },{hr:true});
  api.route('GET','/users/:id/',ctx=>{
    const row=managedUser(ctx);
    return ctx.reply(userBody(row,ctx.user),200,{ETag:api.etag(row.version)});
  },{hr:true});
  const roleKeys=['role','employee_id','department_id','team_id'];
  const administrativeKeys=[...roleKeys,'brand_ids','audit_access','delete_records','manage_access',...managerScopeKeys];
  api.route('POST','/users/',ctx => api.tx(() => {
    const body=ctx.body;
    adminPayload(body,['email',...administrativeKeys]);
    const email=verifyEmail(body.email);
    const role=configureRole(body);
    const rights=permissions(body,role,ctx.user);
    if (api.get('SELECT id FROM users WHERE email=? OR employee_id=?',email,role.employee_id)) api.fail(409,'ACCOUNT_EXISTS','Такая учётная запись уже существует.');
    const id=api.id();
    api.run(`INSERT INTO users(id,email,role,employee_id,department_id,team_id,scope_granted_on,manage_access,
      brand_ids,audit_access,delete_records,view_scopes,upload_scopes,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,id,email,role.role,
    role.employee_id,role.department_id,role.team_id,access.isManager(role)?api.today():null,Number(access.isAdmin(role)),
    rights.brand_ids,rights.audit_access,rights.delete_records,rights.view_scopes,rights.upload_scopes,api.now());
    api.bumpScope();
    const row=userById(id);
    ctx.audit('USER_CREATED','account_user',id,{email,...role,delete_records:Boolean(row.delete_records)},null,access.accountBrandIds(row));
    return ctx.reply(userBody(row,ctx.user),201,{ETag:api.etag(1)});
  }),{admin:true});
  api.route('PATCH','/users/:id/',ctx => api.tx(() => {
    const row=managedUser(ctx), body=ctx.body;
    api.requireMatch(row.version,ctx.match);
    if (access.isHR(ctx.user) && Object.keys(body).some(key=>!managerScopeKeys.includes(key))) api.fail(403,'FORBIDDEN','HR может изменять только области просмотра и загрузки руководителя.');
    adminPayload(body,[...administrativeKeys,'is_active']);
    if (body.is_active!==undefined && typeof body.is_active!=='boolean') api.fail(400,'INVALID_STATE','Укажите состояние учётной записи.');
    const hasScopeChange=roleKeys.some(key=>Object.hasOwn(body,key));
    const role=hasScopeChange ? configureRole(body,row) : row;
    const rights=permissions(body,role,ctx.user,row);
    if (role.employee_id && row.employee_id!==role.employee_id && api.get('SELECT id FROM users WHERE employee_id=? AND id<>?',role.employee_id,row.id)) api.fail(409,'ACCOUNT_EXISTS','У сотрудника уже есть учётная запись.');
    const active=body.is_active ?? Boolean(row.is_active);
    if (active && !row.password) api.fail(409,'ACTIVATION_REQUIRED','Учётная запись активируется при задании пароля.');
    if (!active || !access.isAdmin(role)) keepActiveAdmin(row);
    const granted=!access.isManager(role)?null:hasScopeChange?api.today():row.scope_granted_on;
    api.run(`UPDATE users SET role=?,employee_id=?,department_id=?,team_id=?,scope_granted_on=?,is_active=?,manage_access=?,
      brand_ids=?,audit_access=?,delete_records=?,view_scopes=?,upload_scopes=?,epoch=epoch+1,version=version+1 WHERE id=?`,role.role,
    role.employee_id,role.department_id,role.team_id,granted,Number(active),Number(access.isAdmin(role)),rights.brand_ids,
    rights.audit_access,rights.delete_records,rights.view_scopes,rights.upload_scopes,row.id);
    api.run('DELETE FROM sessions WHERE user_id=?',row.id);
    if (hasScopeChange || body.is_active!==undefined) api.run('UPDATE password_tokens SET revoked_at=? WHERE user_id=? AND used_at IS NULL AND revoked_at IS NULL',api.now(),row.id);
    api.bumpScope();
    const updated=userById(row.id);
    auditChange(ctx,row,updated);
    return ctx.reply(userBody(updated,ctx.user),200,{ETag:api.etag(updated.version)});
  }),{hr:true});
  api.route('DELETE','/users/:id/',ctx => api.tx(() => {
    const row=userById(ctx.params.id);
    api.requireMatch(row.version,ctx.match);
    keepActiveAdmin(row);
    const deletedAt=api.now();
    api.run(`UPDATE users SET email=?,password=NULL,employee_id=NULL,department_id=NULL,team_id=NULL,
      scope_granted_on=NULL,is_active=0,manage_access=0,brand_ids='[]',audit_access=0,delete_records=0,
      view_scopes=NULL,upload_scopes=NULL,epoch=epoch+1,version=version+1,deleted_at=? WHERE id=?`,
    `deleted:${row.id}`,deletedAt,row.id);
    api.run('DELETE FROM sessions WHERE user_id=?',row.id);
    api.run('UPDATE password_tokens SET revoked_at=? WHERE user_id=? AND used_at IS NULL AND revoked_at IS NULL',deletedAt,row.id);
    api.bumpScope();
    ctx.audit('USER_DELETED','account_user',row.id,{email:row.email,role:row.role,employee_id:row.employee_id},null,access.accountBrandIds(row));
    return ctx.reply(null,204);
  }),{admin:true});
  for (const [action,kind] of [['invite','activate'],['password-reset','reset-confirm']]) api.route('POST',`/users/:id/${action}/`,ctx => api.tx(() => {
    const row=userById(ctx.params.id);
    if (kind==='activate' ? Boolean(row.password) : !row.is_active) api.fail(409,'INVALID_ACCOUNT_STATE','Эта операция недоступна для текущего состояния записи.');
    const token=api.secret(), expires_at=expiry(kind==='activate'?24:1);
    api.run('UPDATE password_tokens SET revoked_at=? WHERE user_id=? AND kind=? AND used_at IS NULL AND revoked_at IS NULL',api.now(),row.id,kind);
    api.run('INSERT INTO password_tokens(digest,user_id,kind,expires_at) VALUES (?,?,?,?)',api.hash(token),row.id,kind,expires_at);
    ctx.audit(kind==='activate'?'INVITE_ISSUED':'RESET_ISSUED','account_user',row.id,{},null,access.accountBrandIds(row));
    return ctx.reply({url:`${resolveOrigin(ctx)}/password/${kind}/#${token}`,expires_at},201);
  }),{admin:true});
}
