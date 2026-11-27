import { chmod, lstat, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const folders={manual:'manual',before_deletion:'automatic'};
const automaticLimit=20;
const pattern=/^hrkpi-(manual|before_deletion)-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z-[a-f0-9-]{36}\.sqlite$/;
const newestFirst=(left,right)=>right.created_at.localeCompare(left.created_at)||right.id.localeCompare(left.id);
const directoryFor=filename=>{
  const path=resolve(filename instanceof URL?fileURLToPath(filename):filename);
  const name=basename(path);
  const directory=dirname(path);
  if(name==='hrkpi.sqlite')return join(directory,'backups');
  if(name==='demo.sqlite')return join(directory,'demo-backups');
  return join(directory,`${name}.backups`);
};

function validateCopy(path) {
  const snapshot=new DatabaseSync(path);
  try {
    snapshot.exec(`PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; BEGIN IMMEDIATE;
      DELETE FROM sessions; DELETE FROM password_tokens; DELETE FROM attempts; COMMIT;`);
    const check=snapshot.prepare('PRAGMA quick_check').all();
    if(check.length!==1||check[0].quick_check!=='ok'||snapshot.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('Invalid backup database');
    }
  } finally { snapshot.close(); }
}

const stat=path=>lstat(path).catch(error=>error.code==='ENOENT'?null:Promise.reject(error));
const remove=path=>unlink(path).catch(error=>{if(error.code!=='ENOENT')throw error;});

async function moveToNewPath(source,destination) {
  const reservation=await open(destination,'wx',0o600);
  try {
    await reservation.close();
    await rename(source,destination);
  } catch (error) {
    await remove(destination).catch(()=>{});
    throw error;
  }
}

async function filesIn(path) {
  const stats=await stat(path);
  if(!stats)return [];
  if(!stats.isDirectory())throw new Error('Invalid backup directory');
  return readdir(path);
}

async function fileInfo(path,name) {
  const parts=pattern.exec(name);
  if(!parts)return null;
  const stats=await stat(path);
  if(!stats?.isFile()||stats.size===0)return null;
  const [,kind,hour,minute,second,millis]=parts;
  return {id:name,name,kind,created_at:`${hour}:${minute}:${second}.${millis}Z`,size_bytes:stats.size};
}

export function backups(api,filename) {
  const temporary=filename===':memory:';
  let directory=temporary?null:directoryFor(filename);
  let queue=Promise.resolve();
  let layout;

  function requireAdmin(ctx) {
    if(ctx.session){
      const current={cookies:ctx.cookies,user:null};
      api.accounts.identify(current);
      if(!current.user||current.user.id!==ctx.user.id)api.fail(401,'AUTH_REQUIRED','Войдите в систему.');
      if(api.access.isAdmin(current.user))return;
    }else if(ctx.user&&api.get("SELECT 1 FROM users WHERE id=? AND role='ADMIN' AND is_active=1 AND deleted_at IS NULL AND epoch=?",ctx.user.id,ctx.user.epoch))return;
    api.fail(403,'FORBIDDEN','Недостаточно прав для операции.');
  }

  const folder=kind=>join(directory,folders[kind]);

  async function listKind(kind) {
    if(!directory)return [];
    const target=folder(kind);
    const names=await filesIn(target);
    return (await Promise.all(names.filter(name=>pattern.exec(name)?.[1]===kind)
      .map(name=>fileInfo(join(target,name),name)))).filter(Boolean);
  }

  async function rotateAutomatic(newId) {
    const existing=(await listKind('before_deletion')).filter(row=>row.id!==newId).sort(newestFirst);
    const retained=automaticLimit-(newId?1:0);
    for(const row of existing.slice(retained))await remove(join(folder('before_deletion'),row.name));
  }

  async function ensureFolder(path) {
    await mkdir(path,{recursive:true,mode:0o700});
    if(!(await lstat(path)).isDirectory())throw new Error('Invalid backup directory');
  }

  async function migrateLayout() {
    for(const name of await filesIn(directory)) {
      const original=join(directory,name);
      const row=await fileInfo(original,name);
      if(!row)continue;
      const target=folder(row.kind);
      await ensureFolder(target);
      const destination=join(target,name);
      try{await moveToNewPath(original,destination);}
      catch(error){
        if(error.code!=='EEXIST')throw error;
        const unique=name.replace(/[a-f0-9-]{36}\.sqlite$/,`${api.id()}.sqlite`);
        await moveToNewPath(original,join(target,unique));
      }
    }
    await rotateAutomatic();
  }

  function prepare() {
    if(!directory)return Promise.resolve();
    layout??=migrateLayout().catch(error=>{layout=null;throw error;});
    return layout;
  }

  async function prepareForRead() {
    try{await prepare();}
    catch{api.fail(503,'BACKUP_UNAVAILABLE','Не удалось открыть папку резервных копий.');}
  }

  async function createCopy(ctx,kind) {
    requireAdmin(ctx);
    let staged,published;
    try {
      if(!directory)directory=mkdtempSync(join(tmpdir(),'chery-hrkpi-backups-'));
      await prepare();
      const target=folder(kind);
      await ensureFolder(directory);
      await ensureFolder(target);
      const id=api.id();
      const name=`hrkpi-${kind}-${api.now().replace(/[:.]/g,'-')}-${id}.sqlite`;
      staged=join(target,`.${id}.tmp`);
      await backup(api.db,staged,{rate:128});
      validateCopy(staged);
      await chmod(staged,0o600);
      requireAdmin(ctx);
      const destination=join(target,name);
      await moveToNewPath(staged,destination);
      published=destination;
      if(kind==='before_deletion')await rotateAutomatic(name);
      const row=await fileInfo(destination,name);
      requireAdmin(ctx);
      ctx.audit('BACKUP_CREATED','database_backup',row.id,{name:row.name,kind:row.kind,size_bytes:row.size_bytes});
      return row;
    } catch (error) {
      for(const path of [published,...(staged?[staged,`${staged}-journal`,`${staged}-wal`,`${staged}-shm`]:[])].filter(Boolean)){
        await unlink(path).catch(()=>{});
      }
      if(error.status)throw error;
      api.fail(503,'BACKUP_UNAVAILABLE','Не удалось создать резервную копию базы.');
    }
  }

  function create(ctx,{kind='manual'}={}) {
    const pending=queue.then(()=>createCopy(ctx,kind));
    queue=pending.catch(()=>{});
    return pending;
  }

  api.route('GET','/backups/',async ctx=>{
    const {kind}=ctx.query;
    if(kind!==undefined&&!Object.hasOwn(folders,kind))api.fail(400,'VALIDATION_ERROR','Выберите тип резервной копии.');
    await queue;
    await prepareForRead();
    const kinds=kind?[kind]:Object.keys(folders);
    const rows=(await Promise.all(kinds.map(listKind))).flat().sort(newestFirst);
    requireAdmin(ctx);
    return api.page(rows,ctx.query);
  },{admin:true});
  api.route('POST','/backups/',async ctx=>{
    if(Object.keys(ctx.body).length)api.fail(400,'VALIDATION_ERROR','Резервная копия не требует параметров.');
    return ctx.reply(await create(ctx),201);
  },{admin:true});
  api.route('GET','/backups/:id/file/',async ctx=>{
    const kind=pattern.exec(ctx.params.id)?.[1];
    await prepareForRead();
    const path=kind&&directory?join(folder(kind),ctx.params.id):null;
    const row=path?await fileInfo(path,ctx.params.id):null;
    if(!row)api.fail(404,'NOT_FOUND','Резервная копия не найдена.');
    const file=await readFile(path).catch(error=>{
      if(error.code==='ENOENT')api.fail(404,'NOT_FOUND','Резервная копия не найдена.');
      throw error;
    });
    requireAdmin(ctx);
    ctx.audit('BACKUP_DOWNLOADED','database_backup',row.id,{name:row.name,kind:row.kind,size_bytes:row.size_bytes});
    return ctx.reply(file,200,{'Content-Type':'application/vnd.sqlite3','Content-Disposition':`attachment; filename="${row.name}"`});
  },{admin:true});

  function close() {
    if(temporary&&directory)rmSync(directory,{recursive:true,force:true});
  }

  return {create,requireAdmin,close};
}
