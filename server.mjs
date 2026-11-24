import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { accounts, bootstrap } from './accounts.mjs';
import { migrate } from './migrations.mjs';
import { periods } from './periods.mjs';
import { domain } from './domain.mjs';
import { reports } from './reports.mjs';
import { workbooks } from './workbooks.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const formats = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.ico': 'image/x-icon' };
export const hash = value => createHash('sha256').update(value).digest('hex');
export const secret = () => randomBytes(32).toString('base64url');
export const same = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const now = () => new Date().toISOString();
const etag = version => `"${version}"`;

function describeRoutes(routes) {
  const issue = { description:'Запрос отклонён',content:{'application/json':{schema:{$ref:'#/components/schemas/Error'}}} };
  const paths = {};
  for (const route of routes) {
    if (['/schema/','/docs/'].includes(route.path)) continue;
    const path=route.path.replace(/:(\w+)/g,'{$1}');
    const operation={
      security:route.options.public?[]:[{ SessionCookie:[] }],
      parameters:route.names.map(name=>({name,in:'path',required:true,schema:{type:'string'}})),
      responses:{200:{description:'Успешный запрос'},400:issue,401:issue,403:issue,404:issue,409:issue,412:issue,428:issue}
    };
    if (route.method!=='GET') operation.parameters.push({name:'X-CSRFToken',in:'header',required:true,schema:{type:'string'}});
    if (['PATCH','DELETE'].includes(route.method) || /\/(lock|reopen|commit|assignments|end-assignment)\/$/.test(path) && route.method==='POST') operation.parameters.push({name:'If-Match',in:'header',required:true,schema:{type:'string'}});
    if (['/workbooks/imports/','/workbooks/exports/'].includes(path)) operation.parameters.push({name:'Idempotency-Key',in:'header',required:true,schema:{type:'string',maxLength:80}});
    if (['POST','PATCH'].includes(route.method)) operation.requestBody={content:route.options.multipart ? {'multipart/form-data':{schema:{type:'object',required:['kind','schema_version','file'],properties:{kind:{type:'string',enum:['employees','tasks']},schema_version:{type:'string',enum:['1.0','1.1']},file:{type:'string',format:'binary'}}}}} : {'application/json':{schema:{type:'object',additionalProperties:true}}}};
    if (route.method==='POST') Object.assign(operation.responses,{201:{description:'Объект создан'},202:{description:'Задание принято'},204:{description:'Успешное действие без тела'}});
    if (route.method==='DELETE') operation.responses[204]={description:'Объект снят'};
    (paths[path] ??= {})[route.method.toLowerCase()]=operation;
  }
  return {openapi:'3.0.3',info:{title:'Chery HR KPI',version:'0.3.1',description:'Маршруты локальной версии приложения.'},servers:[{url:'/api/v1'}],paths,components:{securitySchemes:{SessionCookie:{type:'apiKey',in:'cookie',name:'hrkpi_session'}},schemas:{Error:{type:'object',required:['code','message','request_id'],properties:{code:{type:'string'},message:{type:'string'},details:{},request_id:{type:'string',format:'uuid'}}},DecimalPercent:{type:'string',pattern:'^\\d+(?:\\.\\d{1,2})?$',example:'104.00'}}}};
}

function fail(status, code, message, details) {
  throw Object.assign(new Error(message), { status, code, details });
}

export function createApp({ filename = ':memory:', demo = false, secure = false, allowDomains, origin, clock = () => new Date(), bootstrapEmail, bootstrapPassword } = {}) {
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
  const schema=readFileSync(resolve(root, 'schema.sql'), 'utf8');
  db.exec(schema);
  migrate(db,schema,{demo});
  const routes = [];
  let depth = 0;
  const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: process.env.HRKPI_TIMEZONE || 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' });
  const api = {
    db, fail, hash, same, secret, id: randomUUID, now,
    today: () => dayFormat.format(clock()),
    all: (sql, ...values) => db.prepare(sql).all(...values),
    get: (sql, ...values) => db.prepare(sql).get(...values),
    run: (sql, ...values) => db.prepare(sql).run(...values),
    scopeVersion: () => Number(api.get('SELECT value FROM settings WHERE key=?', 'scope_version').value),
    brandScopeVersion: brand => Number(api.get('SELECT value FROM settings WHERE key=?',`brand_scope:${brand}`)?.value ?? 1),
    bumpScope(brandIds=[]) {
      api.run('UPDATE settings SET value=CAST(value AS INTEGER)+1 WHERE key=?', 'scope_version');
      for (const brand of new Set(brandIds.filter(Boolean))) {
        api.run(`INSERT INTO settings(key,value) VALUES (?,'2') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`,`brand_scope:${brand}`);
      }
    },
    tx(fn) {
      if (depth) return fn();
      db.exec('BEGIN IMMEDIATE');
      depth++;
      try {
        const result = fn();
        if (result?.then) throw new Error('Transaction callback must be synchronous');
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      } finally {
        depth--;
      }
    },
    invoke(ctx, method, path, { body={}, match, query={} } = {}) {
      const route = routes.find(item => item.method===method && item.pattern.test(path));
      if (!route) fail(404,'NOT_FOUND','Ресурс не найден.');
      authorize(route,ctx);
      const params = Object.fromEntries(route.names.map((name,index)=>[name,decodeURIComponent(path.match(route.pattern)[index+1])]));
      const result=route.handler({...ctx,params,body,match,query,method});
      return result?.response ? result.data : result;
    },
    etag,
    requireMatch(actual, match) {
      if (!match) fail(428, 'PRECONDITION_REQUIRED', 'Загрузите актуальную версию записи.');
      if ((typeof actual === 'number' ? etag(actual) : actual) !== match) fail(412, 'PRECONDITION_FAILED', 'Данные изменились. Обновите страницу.');
    },
    page(rows, query) {
      const index = Number(query.page ?? 1), size = Number(query.page_size ?? 50);
      if (!Number.isSafeInteger(index) || index < 1 || !Number.isSafeInteger(size) || size < 1 || size > 200) fail(400, 'INVALID_PAGINATION', 'Проверьте номер и размер страницы.');
      const link = page => `${query.path || '?'}${query.path ? '?' : ''}${new URLSearchParams({ ...query, page })}`;
      return { count: rows.length, next: index * size < rows.length ? link(index + 1) : null, previous: index > 1 ? link(index - 1) : null, results: rows.slice((index - 1) * size, index * size) };
    },
    audit(ctx, code, type, id, delta = {}, reason = null, brandIds = [], outcome = 'SUCCESS') {
      if (typeof brandIds==='string') { const scope=outcome; outcome=brandIds; brandIds=scope?.brandIds ?? []; }
      const brands=[...new Set(brandIds.filter(Boolean))];
      api.run('INSERT INTO audit_events(occurred_at,actor_id,event_code,object_type,object_id,outcome,reason,delta,request_id,brand_ids) VALUES (?,?,?,?,?,?,?,?,?,?)', now(), ctx.user?.id ?? null, code, type, id ?? null, outcome, reason??null, JSON.stringify(delta)??'{}', ctx.requestId, JSON.stringify(brands));
    },
    route(method, path, handler, options = {}) {
      const names = [];
      const pattern = path.replace(/:\w+/g, segment => { names.push(segment.slice(1)); return '([^/]+)'; });
      routes.push({ method, path, pattern: new RegExp(`^${pattern.replace(/\/$/, '')}/?$`), names, handler, options });
    }
  };
  function authorize(route,ctx) {
    const {hr,admin,manage,audit}=route.options;
    if (hr && !api.access.isStaff(ctx.user) || (admin || manage) && !api.access.isAdmin(ctx.user) || audit && !api.access.canAudit(ctx.user)) fail(403,'FORBIDDEN','Недостаточно прав для операции.');
  }
  accounts(api, { demo, secure, allowDomains, origin });
  api.periods=periods(api);
  domain(api);
  reports(api);
  workbooks(api);
  api.route('GET', '/meta/', () => ({ demo, today: api.today() }), { public: true });
  api.route('GET', '/audit-events/', ({ user,query }) => {
    const conditions = [], parameters = [];
    for (const [key, operator, column] of [['occurred_from','>=','occurred_at'], ['occurred_to','<=','occurred_at'], ...['actor_id','event_code','object_type','object_id','outcome'].map(key => [key,'=',key])]) {
      if (query[key]) { conditions.push(`${column} ${operator} ?`); parameters.push(query[key]); }
    }
    if (query.ordering && !['occurred_at','-occurred_at'].includes(query.ordering)) fail(400, 'INVALID_ORDERING', 'Недопустимая сортировка.');
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const order = query.ordering === 'occurred_at' ? 'ASC' : 'DESC';
    const allowed=api.access.assignedBrands(user);
    const rows=api.all(`SELECT * FROM audit_events ${where} ORDER BY occurred_at ${order},id ${order}`, ...parameters)
      .map(item=>({...item,brand_ids:JSON.parse(item.brand_ids)}))
      .filter(item=>(allowed===null || item.brand_ids.length && item.brand_ids.every(brand=>allowed.includes(brand))) && (!query.brand_id || item.brand_ids.includes(query.brand_id)));
    return api.page(rows.map(item => ({ ...item, delta: JSON.parse(item.delta) })), query);
  }, { audit: true });
  api.route('GET','/schema/', () => describeRoutes(routes), { manage:true });
  api.route('GET','/docs/', ctx => {
    const paths=Object.entries(describeRoutes(routes).paths);
    const list=paths.map(([path,operations])=>`<li><b>${Object.keys(operations).map(method=>method.toUpperCase()).join(', ')}</b> <code>/api/v1${path}</code></li>`).join('');
    return ctx.reply(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Chery HR KPI API</title><style>body{max-width:56rem;margin:3rem auto;padding:0 1rem;font:16px/1.6 system-ui;color:#20293a}li{padding:.3rem}b{display:inline-block;min-width:9rem;font-size:.8rem}a{color:#92364a}</style><h1>Chery HR KPI API</h1><p><a href="/api/v1/schema/">Открыть схему OpenAPI</a> · <a href="/">К приложению</a></p><ul>${list}</ul></html>`,200,{'Content-Type':'text/html; charset=utf-8'});
  }, { manage:true });
  bootstrap(api, { demo, bootstrapEmail, bootstrapPassword, allowDomains });

  const server = createServer(async (request, response) => {
    const requestId = randomUUID();
    const base = { 'X-Request-ID': requestId, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" };
    if (secure) base['Strict-Transport-Security'] = 'max-age=31536000';
    const send = (data, status = 200, headers = {}) => {
      const hasContentType = Object.keys(headers).some(name=>name.toLowerCase()==='content-type');
      const payload = status === 204 ? undefined : hasContentType || Buffer.isBuffer(data) ? data : JSON.stringify(data ?? {});
      response.writeHead(status, { ...base, 'Cache-Control': 'no-store', ...(hasContentType ? {} : { 'Content-Type':'application/json; charset=utf-8' }), ...headers });
      response.end(request.method === 'HEAD' ? undefined : payload);
    };
    let ctx;
    try {
      const hostHeader = request.headers.host || '';
      if (origin ? hostHeader !== new URL(origin).host : !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(hostHeader)) fail(400,'INVALID_HOST','Недопустимый адрес приложения.');
      const url = new URL(request.url, 'http://local');
      if (!url.pathname.startsWith('/api/')) {
        if (!['GET', 'HEAD'].includes(request.method)) fail(405, 'METHOD_NOT_ALLOWED', 'Недопустимый метод.');
        const candidate = url.pathname === '/' || url.pathname.startsWith('/password/') ? '/index.html' : url.pathname;
        const match = candidate.match(/^\/[a-zA-Z0-9/_-]+(\.[a-zA-Z0-9]+)$/);
        if (!match || !formats[match[1]]) fail(404, 'NOT_FOUND', 'Страница не найдена.');
        const file = resolve(root, 'public', `.${candidate}`);
        if (!existsSync(file)) fail(404, 'NOT_FOUND', 'Страница не найдена.');
        send(readFileSync(file), 200, { 'Content-Type': formats[match[1]] });
        return;
      }
      const path = url.pathname.replace(/^\/api\/v1(?=\/)/,'');
      const route = routes.find(item => item.method === request.method && item.pattern.test(path));
      if (!route) fail(404, 'NOT_FOUND', 'Ресурс не найден.');
      const params = Object.fromEntries(route.names.map((name, index) => [name, decodeURIComponent(path.match(route.pattern)[index + 1])]));
      const query = Object.fromEntries(url.searchParams);
      Object.defineProperty(query,'path',{value:url.pathname});
      const header = name => request.headers[name.toLowerCase()];
      const cookies = Object.fromEntries(String(header('cookie') || '').split(/;\s*/).map(part => [part.slice(0,part.indexOf('=')),part.slice(part.indexOf('=')+1)]));
      const unsafe = !['GET','HEAD','OPTIONS'].includes(request.method);
      let body = {};
      if (unsafe) {
        const chunks = [];
        const type = header('content-type') || '';
        const limit = type.startsWith('multipart/form-data') ? 12 * 1024 * 1024 : 256 * 1024;
        let size = 0;
        if (Number(header('content-length')) > limit) fail(413, 'UPLOAD_TOO_LARGE', 'Превышен допустимый размер запроса.');
        for await (const chunk of request) {
          size += chunk.length;
          if (size > limit) fail(413, 'UPLOAD_TOO_LARGE', 'Превышен допустимый размер запроса.');
          chunks.push(chunk);
        }
        if (size) {
          const bytes = Buffer.concat(chunks);
          if (type.startsWith('multipart/form-data') && route.options.multipart) body = bytes;
          else if (type.startsWith('application/json')) {
            try { body = JSON.parse(bytes.toString('utf8')); } catch { fail(400,'INVALID_JSON','Проверьте формат запроса.'); }
            if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400,'INVALID_JSON','Ожидается объект JSON.');
          } else fail(415,'INVALID_CONTENT_TYPE','Тип данных не поддерживается.');
        }
      }
      ctx = { user:null, params, query, body, header, cookies, requestId, method:request.method, remote:request.socket.remoteAddress, match:header('if-match'), reply:(data,status=200,headers={})=>({response:true,data,status,headers}), audit:(...args)=>api.audit(ctx,...args) };
      api.accounts.identify(ctx);
      if (!route.options.public && !ctx.user) fail(401,'AUTH_REQUIRED','Войдите в систему.');
      authorize(route,ctx);
      if (unsafe) api.accounts.checkCsrf(ctx);
      const result = await route.handler(ctx);
      if (result?.response === true) send(result.data,result.status,result.headers);
      else send(result);
    } catch (error) {
      if (!error.status) console.error(requestId,error);
      if (ctx?.user && [403,404,409,412].includes(error.status) && request.method !== 'GET') {
        try { api.audit(ctx,'REQUEST_REJECTED','request',null,{code:error.code},null,'DENIED'); }
        catch (auditError) { console.error(requestId,auditError); }
      }
      if (!response.headersSent) send({ code:error.status ? error.code : 'INTERNAL_ERROR', message:error.status ? error.message : 'Не удалось выполнить операцию.', details:error.details ?? [], request_id:requestId }, error.status || 500, error.headers);
    }
  });
  return { server, api, close: () => { server.close(); db.close(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const demo = process.argv.includes('--demo');
  const directory = resolve(process.env.HRKPI_DATA_DIR || resolve(root,'data'));
  mkdirSync(directory, { recursive:true, mode:0o700 });
  const secure = process.env.HRKPI_SECURE_COOKIE === '1';
  const host = process.env.HRKPI_HOST || '127.0.0.1';
  const port = Number(process.env.HRKPI_PORT || 8765);
  const { server } = createApp({ filename:resolve(directory, demo ? 'demo.sqlite' : 'hrkpi.sqlite'), demo, secure, origin:process.env.HRKPI_ORIGIN, allowDomains:process.env.HRKPI_DOMAINS, bootstrapEmail:process.env.HRKPI_ADMIN_EMAIL, bootstrapPassword:process.env.HRKPI_ADMIN_PASSWORD });
  server.listen(port,host,()=>console.log(`Chery HR KPI · http://${host}:${port}${demo ? ' · демо' : ''}`));
}
