import {getSyncPlan,same} from './sync-merge.mjs';
import {projectUrl,publishableKey} from './sync-config.mjs';

const ui=window.zadachnikSyncHooks;
const accountKey='zadachnik-working-v1-linked-account';
const storeName='zadachnik-sync-bookkeeping-v1';
const dbName='meta';
const table='zadachnik_records',bucket='zadachnik-files';
const rowKey=r=>r.kind+':'+r.id;
const workspaceKinds=['task','project','meeting','direction','milestone'];
const kinds={task:'tasks',project:'cols',meeting:'events',milestone:'notes'};
const safeID=id=>typeof id==='string'&&id.length>0&&id.length<=200;
const validOwner=id=>typeof id==='string'&&/^[a-f0-9-]{36}$/i.test(id);
const attachID=id=>typeof id==='string'&&/^[a-z0-9_-]{1,200}$/i.test(id);
const validRow=r=>r&&workspaceKinds.includes(r.kind)&&safeID(r.id)&&Number.isSafeInteger(r.revision)&&r.revision>=1&&
 (r.deleted?r.payload===null:checkPayload(r));
function checkPayload({kind,id,payload:p}){
 if(!p||typeof p!=='object'||Array.isArray(p)||p.id!==id)return false;
 if(p.media!=null&&(!Array.isArray(p.media)||p.media.some(m=>!m||(!m.url&&!attachID(m.id))||
   (m.url&&(typeof m.url!=='string'||!/^https?:\/\//i.test(m.url))))))return false;
 if(kind==='milestone')return typeof p.col==='string'&&typeof p.date==='string'&&typeof p.note==='string';
 if(typeof p.title!=='string')return false;
 if(kind==='task')return ['open','doing','moved','done','failed'].includes(p.status)&&Array.isArray(p.history)&&Array.isArray(p.dirs)&&
  typeof p.progress==='number'&&Number.isFinite(p.progress)&&typeof p.closed==='string'&&typeof p.due==='string';
 if(kind==='project')return Array.isArray(p.dirs)&&['project','process'].includes(p.kind);
 if(kind==='meeting')return typeof p.date==='string'&&typeof p.time==='string';
 return true;
}
const eq=same;
const numericLimit=4*1024*1024;
const encoder=new TextEncoder();

function metaOpen(){
 return new Promise((resolve,reject)=>{
  const req=indexedDB.open(storeName,1);
  req.onupgradeneeded=()=>req.result.createObjectStore(dbName);
  req.onsuccess=()=>resolve(req.result);
  req.onerror=()=>reject(req.error);
 });
}
let metaDb;
async function meta(mode,action){
 const db=await(metaDb??=metaOpen().catch(e=>{metaDb=null;throw e}));
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(dbName,mode); const req=action(tx.objectStore(dbName));
  tx.oncomplete=()=>resolve(req.result);tx.onerror=tx.onabort=()=>reject(tx.error||req.error);
 });
}
function accountBinding(){
 try{return localStorage.getItem(accountKey)||''}catch{return ''}
}
function saveBinding(id){try{localStorage.setItem(accountKey,id);return true}catch{return false}}
function hashNote(s){
 let h=0xcbf29ce484222325n;
 for(const c of s){h=BigInt.asUintN(64,(h^BigInt(c.codePointAt(0)))*0x100000001b3n)}
 return h.toString(16);
}
export function localRows(state){
 const rows=[];
 for(const [kind,name] of Object.entries(kinds)){
  const times=new Map();
  for(const payload of state[name]||[]){
   let id=payload.id;
   if(kind==='milestone'&&!id){
    const value=JSON.stringify([payload.col,payload.date,payload.note]);
    const n=(times.get(value)||0)+1;times.set(value,n);
    id='legacy-'+hashNote(value)+'-'+n;
   }
   if(!safeID(id))throw Error('Есть запись без подходящего идентификатора. Синхронизация остановлена; локальные данные не менялись.');
   rows.push({kind,id,payload:{...payload,id}});
  }
 }
 for(const [id,payload] of Object.entries(state.directionInfo||{})){
  if(safeID(id))rows.push({kind:'direction',id,payload:{...payload,id}});
 }
 return rows.sort((a,b)=>rowKey(a)<rowKey(b)?-1:rowKey(a)>rowKey(b)?1:0);
}
export function applyRows(state,rows){
 const next={...state,tasks:[],cols:[],events:[],notes:[],directionInfo:{}};
 for(const row of rows){
  if(row.kind==='direction'){
   if(['uni','pstbi','schools','olymp'].includes(row.id))next.directionInfo[row.id]=row.payload;
  }else if(kinds[row.kind])next[kinds[row.kind]].push(row.payload);
 }
 return next;
}
export function batches(writes){
 const results=[]; let current=[],bytes=2;
 for(const row of writes){
  const n=encoder.encode(JSON.stringify(row)).length+1;
  if(n>510*1024)throw Error('Одна карточка слишком велика для синхронизации.');
  if(current.length>=100||bytes+n>numericLimit){results.push(current);current=[];bytes=2}
  current.push(row);bytes+=n;
 }
 if(current.length)results.push(current);
 return results;
}
const fileEntries=rows=>new Map(rows.flatMap(r=>(Array.isArray(r.payload?.media)?r.payload.media:[]).filter(m=>m&&!m.url&&attachID(m.id)).map(m=>[m.id,m])));
const text=document.querySelector('#sync-state');
let client=null, session=null, owner='', channel=null, allowed=false, synced=false;
let notice='Данные хранятся на устройстве.', timer=0, busy=false, again=false, failures=0, conflicts=[], choiceFor=new Map();
let readOnly=false, recover=false, lastSync=0;
function visibleDialog(){return ui.modal.querySelector('[data-sync-panel]')}
function status(msg){notice=msg;if(text)text.textContent=msg;const bar=visibleDialog()?.querySelector('[data-sync-message]');if(bar)bar.textContent=msg}
function queue(delay=160){
 if(!owner)return;
 if(busy){again=true;return}
 clearTimeout(timer);
 timer=setTimeout(()=>void run(),delay);
}
function uiError(error,where){
 if(error?.code==='ZADACHNIK_VERSION_CONFLICT'||error?.code==='40001')return 'В другом устройстве появилась новая версия. Сверяю изменения…';
 if(!navigator.onLine)return 'Нет сети. Изменения сохранены здесь и отправятся после подключения.';
 if(/ZADACHNIK_ACCOUNT_NOT_ALLOWED|row-level security|permission denied/i.test(error?.message||''))return 'Этот аккаунт не допущен к хранилищу задачника.';
 if(where==='signin'){
  if(error?.code==='email_not_confirmed')return 'Подтвердите адрес по письму и войдите снова.';
  if(/email rate limit|rate limit/i.test(error?.message||''))return 'Сервис временно ограничил отправку писем. Попробуйте позже.';
  return 'Не удалось войти. Проверьте адрес и пароль или подтвердите адрес по письму.';
 }
 if(error instanceof Error&&/^(Облачные записи|Не найден файл|Одна карточка|Есть запись|Локальная копия)/.test(error.message))return error.message;
 return 'Не удалось синхронизировать. Локальные данные сохранены; попробую ещё раз при восстановлении связи.';
}
function readLocal(){return localRows(ui.current())}
async function cloudRecords(){
 const out=[];
 for(let i=0;;i+=400){
  const {data,error}=await client.from(table).select('kind,id,revision,deleted,payload').eq('owner_id',owner).order('kind').order('id').range(i,i+399);
  if(error)throw error;
  if(!Array.isArray(data)||data.some(r=>!validRow(r)))throw Error('Облачные записи не прошли проверку. Локальные данные не менялись.');
  out.push(...data);if(data.length<400)break;
  if(out.length>=20000)throw Error('Облачные записи превышают лимит этой версии. Локальные данные не менялись.');
 }
 return out;
}
async function uploadBeforeCommit(changes,remote){
 const old=fileEntries(remote), pending=fileEntries(changes.filter(x=>!x.deleted));
 for(const [id,item] of pending){
  if(old.has(id))continue;
  const file=await ui.getFile(id);
  if(!(file instanceof Blob))throw Error('Не найден файл «'+item.name+'». Эта карточка пока не отправлена.');
  const {error}=await client.storage.from(bucket).upload(owner+'/'+id,file,{contentType:file.type||'application/octet-stream',upsert:false});
  if(error&&!(/duplicate|already exists/i.test(error.message||'')||String(error.status||error.statusCode)==='409'))throw error;
 }
}
async function pullFiles(rows){
 const items=[...fileEntries(rows).values()];
 for(let i=0;i<items.length;i+=3)await Promise.all(items.slice(i,i+3).map(async item=>{
  if(await ui.getFile(item.id) instanceof Blob)return;
  const {data,error}=await client.storage.from(bucket).download(owner+'/'+item.id);
  if(error)throw error;
  if(!(data instanceof Blob))throw Error('Не найден файл «'+item.name+'» в облаке.');
  await ui.putFile(item.id,data);
 }));
}
async function selectRemoteVersions(local,remote){
 if(!choiceFor.size)return local;
 const values=new Map(local.map(r=>[rowKey(r),r])), online=new Map(remote.map(r=>[rowKey(r),r]));
 for(const [key,choice] of choiceFor)if(choice==='remote'){
  const r=online.get(key);
  if(r&&!r.deleted)values.set(key,{kind:r.kind,id:r.id,payload:r.payload});else values.delete(key);
 }
 return [...values.values()];
}
async function run(){
 if(!owner||!client)return;
 if(busy){again=true;return}
 if(!navigator.onLine){status('Нет сети. Изменения сохранены здесь и отправятся после подключения.');return}
 busy=true;again=false;
 const runAs=owner;
 try{
  const base=(await meta('readonly',s=>s.get(runAs)))||[];
  const remote=await cloudRecords();
  if(runAs!==owner)return;
  const local=readLocal();
  let nextLocal=local, mergeBase=base;
  if(choiceFor.size){
   nextLocal=await selectRemoteVersions(local,remote);
   const mapped=new Map(base.map(r=>[rowKey(r),r]));
   for(const r of remote)if(choiceFor.has(rowKey(r)))mapped.set(rowKey(r),r);
   mergeBase=[...mapped.values()];
  }
  const plan=getSyncPlan({local:nextLocal,remote,base:mergeBase});
  if(plan.conflicts.length){
   // Never silently replace a concurrent edit. Both variants remain available.
   conflicts=plan.conflicts;
   status('Одна и та же запись изменена на двух устройствах. Выберите версию в разделе синхронизации.');
   if(visibleDialog())openSyncDialog();
   return;
  }
  const needed=plan.clean.map(({kind,id,payload})=>({kind,id,payload})).sort((a,b)=>rowKey(a)<rowKey(b)?-1:rowKey(a)>rowKey(b)?1:0);
  const changesHere=!eq(local,needed);
  // Do not re-render or replace records underneath an open edit form.
  if(changesHere&&ui.editing()&&!visibleDialog()){
   status('Есть обновления с другого устройства. Они появятся после закрытия карточки.');
   return;
  }
  const ack=[];
  for(const changes of batches(plan.writes)){
   await uploadBeforeCommit(changes,remote);
   if(runAs!==owner)return;
   const {data,error}=await client.rpc('zadachnik_commit',{changes});
   if(error)throw error;
   if(!Array.isArray(data)||data.some(r=>!validRow(r)))throw Error('Облачные записи не прошли проверку.');
   ack.push(...data);
  }
  // Save just the revisions we definitely wrote if a new edit overtook this cycle.
  if(!eq(readLocal(),local)||runAs!==owner){
   const known=new Map(base.map(r=>[rowKey(r),r]));
   for(const r of ack)known.set(rowKey(r),r);
   await meta('readwrite',s=>s.put([...known.values()],runAs));again=true;return;
  }
  if(changesHere)await pullFiles(needed);
  if(!eq(readLocal(),local)||runAs!==owner){
   const known=new Map(base.map(r=>[rowKey(r),r]));for(const r of ack)known.set(rowKey(r),r);
   await meta('readwrite',s=>s.put([...known.values()],runAs));again=true;return;
  }
  if(changesHere&&!ui.apply(applyRows(ui.current(),needed)))throw Error('Локальная копия не сохранилась. Освободите место в браузере.');
  const all=new Map(remote.map(r=>[rowKey(r),r]));for(const r of ack)all.set(rowKey(r),r);
  await meta('readwrite',s=>s.put([...all.values()],runAs));
  choiceFor.clear();conflicts=[];failures=0;synced=true;lastSync=Date.now();
  status('Синхронизировано · '+new Date(lastSync).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}));
 }catch(e){
  failures++;status(uiError(e));
  if(failures<=3||e?.code==='40001')again=true;
 }finally{
  busy=false;
  if(again&&owner)queue(Math.min(18000,Math.max(180,failures*1100)));
 }
}
async function connectAccount(){
 if(!session?.user||!allowed||!validOwner(session.user.id))return;
 const binding=accountBinding();
 if(binding&&binding!==session.user.id){status('В этом браузере уже есть другой рабочий аккаунт. Используйте отдельный профиль браузера.');return}
 if(!saveBinding(session.user.id)){status('Браузер не разрешил сохранять настройки. Синхронизация пока не включена.');return}
 const changed=owner!==session.user.id;owner=session.user.id;
 if(changed){
  if(channel)await client.removeChannel(channel);
  channel=client.channel('zadachnik:'+owner).on('postgres_changes',{event:'*',schema:'public',table,filter:'owner_id=eq.'+owner},()=>queue(80))
   .subscribe(state=>{if(state==='SUBSCRIBED')queue(80)});
 }
 queue(30);
 if(changed&&crmRoot())void crmMount(crmRoot());
 if(visibleDialog())openSyncDialog();
}
async function onSession(next,event){
 if(!next?.user){
  session=null;allowed=false;owner='';synced=false;conflicts=[];choiceFor.clear();
  if(crmRoot())void crmMount(crmRoot());
  if(channel&&client){const previous=channel;channel=null;await client.removeChannel(previous)}
  if(event==='SIGNED_OUT')status('Вышли из аккаунта. Данные остались на этом устройстве.');
  return;
 }
 session=next;
 if(event==='PASSWORD_RECOVERY'){recover=true;openSyncDialog();return}
 if(owner&&owner!==next.user.id){owner='';synced=false}
 try{
  const {data,error}=await client.from('zadachnik_access').select('email').limit(1);
  if(error)throw error;
  allowed=!!data?.length;
  if(!allowed){status('Эта почта не допущена к облаку «Задачника».');return}
  if(accountBinding()===next.user.id&&ui.canWrite()){await connectAccount();return}
  status('Вход выполнен. Чтобы начать обмен данными, нажмите «Подключить синхронизацию».');
 }catch(e){if(!navigator.onLine)status('Нет сети. Локальная работа доступна.');else status(uiError(e))}
}
function escape(s){return String(s??'').replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[x])}
const uiButton=(id,label,primary=false)=>'<button type="button" class="'+(primary?'primary':'btn')+'" data-sync-action="'+id+'">'+label+'</button>';
function conflictText(r){return escape((r.local||r.remote)?.title||(r.local||r.remote)?.note||'Запись')}
function openSyncDialog(){
 const detail=recover?'<form data-sync-recovery><label>Новый пароль<input type="password" name="password" required minlength="10" autocomplete="new-password"></label><button class="primary" type="submit">Сохранить пароль</button></form>':
 (session?'<p>Аккаунт: <strong>'+escape(session.user.email||'')+'</strong></p>'+
 (allowed&&!owner?'<p>Первая загрузка объединяет записи с этого устройства и из облака. Если одна запись отличается, приложение попросит выбрать версию.</p>'+uiButton('enable','Подключить синхронизацию',true):'')+
 (owner?uiButton('retry','Синхронизировать сейчас'):'')+uiButton('logout','Выйти из аккаунта')+
 (conflicts.length?'<div class="note warn"><strong>Одновременно изменённые записи: '+conflicts.length+'</strong><ul style="max-height:14rem;overflow:auto" tabindex="0">'+conflicts.map(r=>'<li>'+conflictText(r)+'</li>').join('')+'</ul>'+
 '<p>Загрузите обе версии, если хотите сравнить их. Выбор касается только перечисленных записей.</p>'+
 '<div class="sync-actions">'+uiButton('conflict-backup','Скачать обе версии')+uiButton('prefer-local','Оставить версии этого устройства')+uiButton('prefer-remote','Оставить версии из облака')+'</div></div>':''):
 '<form data-sync-login><label>Почта<input type="email" name="email" required autocomplete="username"></label>'+
 '<label>Пароль<input type="password" name="password" required autocomplete="current-password"></label>'+
 '<div class="sync-actions"><button class="primary" type="submit">Войти</button>'+uiButton('signup','Создать аккаунт')+'</div>'+
 '<p class="muted">Если аккаунта ещё нет, укажите почту и придумайте пароль от 10 символов. Подтвердите адрес по письму и войдите на обоих устройствах.</p></form>');
 ui.show('Синхронизация','Личный «Задачник»','<section data-sync-panel>'+detail+'<p class="note" role="status" data-sync-message>'+escape(notice)+'</p>'+
 '<p class="muted">Задачи, встречи и файлы синхронизируются между подключёнными устройствами. Закрытое приложение получает обновления при открытии; с открытым приложением изменения приходят автоматически.</p></section>');
}
let authBusy=false;
async function submitAuth(form,signup){
 if(authBusy||!client)return;
 const fm=new FormData(form),email=String(fm.get('email')||'').trim(),password=String(fm.get('password')||'');
 if(!form.reportValidity()||!email||!password)return;
 if(signup&&password.length<10){status('Для нового аккаунта нужно не менее 10 символов.');return}
 authBusy=true;status(signup?'Создаю аккаунт…':'Вхожу…');
 try{
  const result=signup?await client.auth.signUp({email,password,options:{emailRedirectTo:new URL('./',location.href).href}}):await client.auth.signInWithPassword({email,password});
  if(result.error)throw result.error;
  if(result.data.session){await onSession(result.data.session,'LOGIN');if(visibleDialog())openSyncDialog()}
  else status('Проверьте письмо для подтверждения адреса. Затем вернитесь в «Задачник» и войдите.');
 }catch(e){status(uiError(e,'signin'))}
 finally{authBusy=false}
}
function exportConflicts(){
 const blob=new Blob([JSON.stringify({localAndCloud:conflicts},null,2)],{type:'application/json'});
 const url=URL.createObjectURL(blob), a=document.createElement('a');a.href=url;a.download='Задачник_конфликт_версий.json';
 document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),2000);
}
document.addEventListener('click',async e=>{
 const button=e.target.closest('[data-sync-action]');
 if(!button)return;
 const action=button.dataset.syncAction;
 if(action==='open'){openSyncDialog();return}
 if(action==='enable'&&ui.canWrite()){await connectAccount();return}
 if(action==='retry'){failures=0;queue(20);return}
 if(action==='signup'){await submitAuth(button.closest('form'),true);return}
 if(action==='logout'){const {error}=await client.auth.signOut({scope:'local'});if(error)status(uiError(error));else{await onSession(null,'SIGNED_OUT');openSyncDialog()}return}
 if(action==='conflict-backup'){exportConflicts();return}
 if(action==='prefer-local'||action==='prefer-remote'){
  const mode=action.endsWith('local')?'local':'remote';
  if(!confirm(mode==='local'?'Оставить версии с этого устройства для конфликтующих записей?':'Заменить конфликтующие записи на версии из облака?'))return;
  choiceFor=new Map(conflicts.map(r=>[rowKey(r),mode])); queue(20);
 }
});
document.addEventListener('submit',async e=>{
 if(e.target.matches('[data-sync-login]')){e.preventDefault();await submitAuth(e.target,false)}
 if(e.target.matches('[data-sync-recovery]')){
  e.preventDefault();const password=String(new FormData(e.target).get('password')||'');
  const {error}=await client.auth.updateUser({password});
  if(error)status('Не удалось изменить пароль.');else{recover=false;await onSession(session,'RECOVERY_DONE');openSyncDialog()}
 }
});
const yaNames={uni:'Работа ПСТГУ',pstbi:'Работа ПСТБИ'};
const yaErrors={
 auth:'Яндекс отклонил логин или пароль приложения. Проверьте их и попробуйте снова.',
 forbidden:'Войдите в разрешённый аккаунт «Задачника» и подключите синхронизацию.',
 calendar_not_unique:'В Яндексе должен быть ровно один календарь с таким названием и доступом на запись.',
 network:'Нет связи с Яндексом. Записи не удалялись; попробуйте позже.',
 calendar_http:'Яндекс не принял запрос к календарю. Проверьте доступ на запись.',
 busy:'Обмен уже идёт. Повторите через минуту.',
 not_connected:'Календари ещё не подключены.',
 credentials:'Укажите логин Яндекса и отдельный пароль приложения «Календарь».',
 already_connected:'Календари уже подключены.',
 account_changed:'Ранее подключался другой аккаунт или набор календарей. Смена автоматически не выполняется.',
 incomplete:'Не удалось завершить обмен. Повторите позже.',
 confirm:'Календари изменились после предпросмотра. Проверьте их заново.',
 too_large:'Слишком большой календарь для одного прохода.',
 too_many:'Слишком много записей для одного прохода.'
};
const yaMsg=(x)=>escape((x?.direction?yaNames[x.direction]+': ':'')+(yaErrors[x?.error]||yaErrors.incomplete));
async function yaCall(action,extra={}){
 if(!owner||!client)return {error:'forbidden'};
 const {data}=await client.auth.getSession();
 if(!data.session?.access_token||data.session.user.id!==owner)return {error:'forbidden'};
 try{
  const res=await fetch(projectUrl+'/functions/v1/zadachnik-yandex',{method:'POST',cache:'no-store',credentials:'omit',redirect:'error',
   headers:{apikey:publishableKey,Authorization:'Bearer '+data.session.access_token,'Content-Type':'application/json'},
   body:JSON.stringify({action,...extra}),signal:AbortSignal.timeout(105000)});
  return await res.json();
 }catch{return {error:'incomplete'}}
}
const yaText='<ul><li>ПСТГУ ↔ «Работа ПСТГУ»</li><li>ПСТБИ ↔ «Работа ПСТБИ»</li><li>Школы → «Работа ПСТГУ»</li></ul>'+
 '<p class="muted">Передаются название, время начала и окончания, место и описание. Задачи и напоминания остаются в «Задачнике». Встреча не выгружается, если направления ведут в разные календари или не сопоставлены с Яндексом. Если у встречи не указано направление, учитывается проект.</p>'+
 '<p class="muted">Удаления не передаются. Серии повторов пока пропускаются. События с приглашёнными участниками не редактируются в Яндексе из «Задачника».</p>';
const yaForm='<form data-ya-form><label>Логин Яндекса<input name="login" required maxlength="254" autocomplete="username"></label>'+
 '<label>Пароль приложения «Календарь»<input name="password" type="password" required maxlength="128" autocomplete="off"></label>'+
 '<p class="muted"><a class="att-link" href="https://id.yandex.ru/security/app-passwords" target="_blank" rel="noopener noreferrer">Создать пароль приложения</a>. Выберите тип «Календарь». Основной пароль не вводите. До подключения мы только проверим доступ, пароль не сохраняется.</p>'+
 '<div data-ya-choices></div><div class="sync-actions"><button type="submit" class="primary">Проверить календари</button></div><div data-ya-preview></div></form>';
const yaBox=()=>ui.modal.querySelector('[data-ya-panel]');
const yaStatus=(box,t)=>{const a=box.querySelector('[data-ya-status]');if(a)a.innerHTML=t;};
function yaReport(report){
 if(report?.error)return '<p>'+yaMsg(report)+'</p>';
 return Object.entries(report?.routes||{}).map(([dir,x])=>{
  if(!Object.hasOwn(yaNames,dir))return '';
  const n=Object.values(x.done||{}).reduce((a,b)=>a+b,0), attention=Object.values(x.attention||{}).reduce((a,b)=>a+b,0);
  return '<p><strong>'+yaNames[dir]+'</strong>: '+(x.error?yaMsg(x):'изменений: '+n+(attention?' · требуют проверки: '+attention:'')+(x.unsupported?' · пропущено: '+x.unsupported:''))+'</p>';
 }).join('');
}
export {yaOpen as openYandexConnection};
async function yaOpen(){
 ui.show('Яндекс Календарь','Двусторонний обмен','<section data-ya-panel>'+yaText+'<div role="status" data-ya-status></div><div data-ya-settings></div></section>');
 const box=yaBox();
 if(!owner){
  yaStatus(box,'Сначала войдите в «Задачник» и подключите синхронизацию этого устройства.');
  box.querySelector('[data-ya-settings]').innerHTML=uiButton('open','Открыть настройки синхронизации',true);
  return;
 }
 yaStatus(box,'Проверяю состояние подключения…');
 const d=await yaCall('status');
 if(!box.isConnected)return;
 if(d.error){yaStatus(box,yaMsg(d));return}
 yaStatus(box,(d.enabled?'Календари подключены.':'Календари не подключены.')+yaReport(d.report));
 box.querySelector('[data-ya-settings]').innerHTML=d.enabled?
  '<p class="muted">Фоновый обмен запускается примерно раз в пять минут. После него встречи появятся и на телефоне с подключённой синхронизацией «Задачника».</p><div class="sync-actions">'+uiButton('ya-sync','Обновить сейчас',true)+uiButton('ya-off','Отключить Яндекс')+'</div>':yaForm;
}
const yaPreviewTokens=new WeakMap();
function yaSelection(f){
 const a=f.elements.namedItem('ya-uni'),b=f.elements.namedItem('ya-pstbi');
 return a&&b?{uni:a.value,pstbi:b.value}:null;
}
function yaShowChoices(f,d){
 const calendars=Array.isArray(d.calendars)?d.calendars:[];
 const option=(x,selected)=>'<option value="'+escape(x.key)+'"'+(x.readOnly?' disabled':'')+
  (x.key===selected&&!x.readOnly?' selected':'')+'>'+escape(x.name)+(x.readOnly?' (только просмотр)':'')+'</option>';
 const body=calendars.length?'<p class="muted">Укажи, какой календарь Яндекса соответствует каждому направлению:</p>'+
  Object.keys(yaNames).map(dir=>'<label>'+escape(dir==='uni'?'Календарь для ПСТГУ':'Календарь для ПСТБИ')+
   '<select name="ya-'+dir+'" required><option value="">Выбрать календарь</option>'+
   calendars.map(x=>option(x,d.choices?.[dir]?.selected)).join('')+'</select></label>').join(''):
  '<p class="muted">Яндекс не показал ни одного календаря для этого аккаунта.</p>';
 f.querySelector('[data-ya-choices]').innerHTML=body;
}
document.addEventListener('input',e=>{
 const f=e.target.closest('[data-ya-form]');
 if(!f||e.target.name==='ya-confirm')return;
 yaPreviewTokens.delete(f);f.querySelector('[data-ya-preview]').innerHTML='';
 if(['login','password'].includes(e.target.name))f.querySelector('[data-ya-choices]').innerHTML='';
});
document.addEventListener('submit',async e=>{
 const f=e.target;
 if(!f.matches('[data-ya-form]'))return;
 e.preventDefault();
 const b=f.querySelector('button[type="submit"]');if(b.disabled)return;
 const box=yaBox(), vals=new FormData(f), selection=yaSelection(f);
 if(selection&&selection.uni===selection.pstbi){yaStatus(box,'Выберите два разных рабочих календаря.');return}
 b.disabled=true;yaStatus(box,'Проверяю доступ к двум календарям…');
 f.querySelector('[data-ya-preview]').innerHTML='';yaPreviewTokens.delete(f);
 const request={login:vals.get('login'),password:vals.get('password'),...(selection?{selection}:{})};
 const d=await yaCall('preview',request);
 b.disabled=false;if(!f.isConnected)return;
 const latest=new FormData(f);
 if(latest.get('login')!==request.login||latest.get('password')!==request.password||
  JSON.stringify(yaSelection(f))!==JSON.stringify(selection)){
  yaStatus(box,'Данные изменились. Нажмите «Проверить календари» снова.');return;
 }
 if(d.needsSelection){
  yaShowChoices(f,d);
  yaStatus(box,'Автоматически сопоставить календари не получилось. Выбери их из списка. Для обмена нужен доступ на редактирование.');
  return;
 }
 if(d.error){yaStatus(box,yaMsg(d));return}
 yaStatus(box,'Оба календаря найдены. Ещё ничего не перенесено.');
 yaPreviewTokens.set(f,{pathCheck:d.pathCheck,selection});
 const counts=Object.entries(d.routes||{}).map(([k,x])=>{
  if(!Object.hasOwn(yaNames,k))return '';
  const c=x.counts||{};return '<li><strong>'+escape(k==='uni'?'ПСТГУ':'ПСТБИ')+' ↔ '+escape(x.name||yaNames[k])+'</strong>: из Яндекса '+(c.createLocal||0)+', в Яндекс '+(c.createRemote||0)+
  ((c.possibleDuplicate||c.firstLinkReview)?', возможных дублей пропущено '+((c.possibleDuplicate||0)+(c.firstLinkReview||0)):'')+(x.unsupported?', неподдерживаемых событий '+Number(x.unsupported):'')+'</li>';
 }).join('');
 f.querySelector('[data-ya-preview]').innerHTML='<p>Первый обмен: с '+escape(d.from)+' по '+escape(d.toExclusive)+' (конечная дата не включена).</p><ul>'+counts+'</ul>'+
  '<label><span><input type="checkbox" name="ya-confirm"> Согласен перенести встречи в оба рабочих календаря и хранить пароль приложения в защищённом хранилище для фонового обмена.</span></label>'+
  uiButton('ya-connect','Подключить оба календаря',true);
});
document.addEventListener('click',async e=>{
 const a=e.target.closest('[data-sync-action^="ya-"]');if(!a)return;
 const mode=a.dataset.syncAction;
 if(mode==='ya-open'){await yaOpen();return}
 const box=yaBox();if(!box||a.disabled)return;
 if(mode==='ya-connect'){
  const f=a.closest('form'), preview=yaPreviewTokens.get(f);
  if(!preview?.pathCheck||!f.elements.namedItem('ya-confirm')?.checked){yaStatus(box,'Подтвердите перенос встреч и хранение пароля приложения.');return}
  a.disabled=true;yaStatus(box,'Подключаю оба календаря…');
  const v=new FormData(f), d=await yaCall('connect',{login:v.get('login'),password:v.get('password'),pathCheck:preview.pathCheck,...(preview.selection?{selection:preview.selection}:{}),confirm:true});
  f.elements.namedItem('password').value='';yaPreviewTokens.delete(f);
  if(!box.isConnected)return;
  f.querySelector('[data-ya-preview]').innerHTML='';
  if(d.error||d.needsSelection){yaStatus(box,yaMsg(d.needsSelection?{error:'confirm'}:d));return}
  await yaOpen();
  return;
 }
 if(mode==='ya-off'&&!confirm('Отключить обмен с Яндексом? Существующие встречи останутся на обеих сторонах.'))return;
 a.disabled=true;
 yaStatus(box,mode==='ya-sync'?'Сверяю два рабочих календаря…':'Отключаю обмен…');
 const d=await yaCall(mode==='ya-sync'?'sync':'disconnect');
 if(!box.isConnected)return;
 a.disabled=false;
 if(mode==='ya-sync'){
  yaStatus(box,d.error?yaMsg(d):'Проверка завершена.'+yaReport(d));
  if(!d.error)queue(40);
 }else if(d.error)yaStatus(box,yaMsg(d));
 else await yaOpen();
});

if(ui){
 window.zadachnikFetchCloudFile=async id=>{
  if(!owner||!client||!attachID(id))return null;
  const {data,error}=await client.storage.from(bucket).download(owner+'/'+id);
  if(error||!(data instanceof Blob))return null;
  await ui.putFile(id,data);return data;
 };
 document.addEventListener('zadachnik-local-saved',()=>queue());
 document.addEventListener('zadachnik-workspace-ready',()=>{if(session&&allowed&&accountBinding()===session.user.id)void connectAccount()});
 document.querySelector('#modal').addEventListener('close',()=>queue(50));
 addEventListener('online',()=>{if(owner)queue(20);else if(session)void onSession(session,'ONLINE')});
 addEventListener('offline',()=>{if(owner)status('Нет сети. Изменения сохранены здесь и отправятся после подключения.')});
 document.addEventListener('visibilitychange',()=>{if(!document.hidden){if(owner)queue(40);else if(session)void onSession(session,'VISIBLE')}});
 setInterval(()=>{if(!document.hidden&&owner)queue(30)},15000);
 if(window.supabase?.createClient){
  client=window.supabase.createClient(projectUrl,publishableKey,{auth:{storageKey:'zadachnik-supabase-session-v1',persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
  client.auth.onAuthStateChange((event,next)=>{setTimeout(()=>void onSession(next,event),0)});
 }else status('Не удалось загрузить модуль синхронизации. Локальная работа доступна.');
}

const crmErrors={
 forbidden:'Войдите в разрешённый аккаунт «Задачника» и подключите синхронизацию.',
 credential:'Нужен новый входящий вебхук именно с портала b24.pstgu.ru.',
 crm_access:'Битрикс24 не разрешил чтение. Проверьте вебхук и права его владельца.',
 network:'Сервис не смог связаться с Битрикс24. Попробуйте позже.',
 limited:'Битрикс24 ограничил частоту запросов. Попробуйте чуть позже.',
 upstream:'Портал не вернул данные в ожидаемом формате. Проверьте доступ к CRM.',
 scope:'Не удалось подтвердить, что записи относятся к выбранной воронке.',
 missing:'Запись больше недоступна в этой воронке.',
 too_large:'Карточка превышает допустимый размер. Откройте её в Битрикс24.',
 connected:'Воронка уже подключена. Раздел нужно обновить.',
 not_connected:'Воронка отключена. Подключите её снова.',
 process_ambiguous:'В ПСТБИ несколько одноимённых процессов. Оставьте одному точное название, чтобы выбрать его без ошибки.',
 process_missing:'Процесс «Работа с абитуриентами ПСТБИ» удалён или переименован. Восстановите его либо создайте процесс с этим именем в ПСТБИ.',
 stage_unavailable:'В этой воронке не удалось однозначно определить стадию «Неразобранное».',
 stage_inbox:'Сделка вернулась в «Неразобранное» или сменила стадию. Обновите список.',
 input:'Проверьте заполненные поля.',
 internal:'Не удалось выполнить запрос. Повторите позже.'
};
const crmRoot=()=>document.querySelector('[data-crm-root]');
async function crmCall(action,extra){
 const who=owner;
 if(!who||!client)return {error:'forbidden'};
 try{
  const {data}=await client.auth.getSession();
  if(!data.session?.access_token||data.session.user.id!==who||who!==owner)return {error:'forbidden'};
  const r=await fetch(projectUrl+'/functions/v1/zadachnik-crm', {
   method:'POST',credentials:'omit',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(32000),
   headers:{Authorization:'Bearer '+data.session.access_token,apikey:publishableKey,'Content-Type':'application/json'},
   body:JSON.stringify(Object.assign({action},extra||{}))
  });
  const result=await r.json();
  return who===owner?(r.ok?result:{error:result.error||'internal'}):{error:'forbidden'};
 }catch{return {error:'internal'}}
}
const crmMsg=e=>crmErrors[e]||crmErrors.internal;
const crmBtn=(action,label,primary=false)=>'<button type="button" class="'+(primary?'primary':'btn')+'" data-crm-action="'+action+'">'+label+'</button>';
const crmLoading=(root,s)=>{root.innerHTML='<div class="panel" role="status">'+escape(s)+'</div>'};
const crmStates=new WeakMap();
const crmModes=[['calls','Позвонить'],['waiting','Жду ответа'],['missing','Без следующего шага'],['deals','Все сделки']];
const crmLocal=state=>state.mode==='calls'||state.mode==='waiting';
const crmModeBar=state=>'<nav class="crm-mode" aria-label="Режим CRM">'+crmModes.map(([id,n])=>
 '<button type="button" class="btn small-btn" data-crm-action="mode" data-crm-mode="'+id+'" aria-pressed="'+(state.mode===id)+'">'+n+'</button>').join('')+'</nav>';
const crmIsOpen=t=>!['done','failed'].includes(t.status);
function crmTaskIndex(){
 const byDeal=new Map();
 for(const t of ui.current().tasks){
  const r=ui.crm.ref(t);if(!r)continue;
  if(!byDeal.has(r.id))byDeal.set(r.id,[]);
  byDeal.get(r.id).push(t);
 }
 for(const tasks of byDeal.values())tasks.sort((a,b)=>Number(crmIsOpen(b))-Number(crmIsOpen(a))||(a.plan||a.due||'9999').localeCompare(b.plan||b.due||'9999'));
 return byDeal;
}
function crmQueueSummary(selected){
 const calls=ui.crm.calls(), waits=ui.crm.calls(true), due=ui.crm.dueRows();
 const overdue=due.filter(x=>x.date<ui.crm.today()).length;
 return 'Открытые звонки: '+calls.length+' · Ждут ответа: '+waits.length+' · Нужно сегодня: '+due.length+' (просрочено: '+overdue+') · Выбрано: '+selected.size;
}
function crmWeeklyMarkup(){
 const {from,to,attempts,conversations,interviews}=ui.crm.weekly();
 const fmt=d=>d.split('-').reverse().join('.');
 return '<h3>Записанные итоги недели · '+escape(fmt(from)+'–'+fmt(to))+'</h3>'+
 '<p><strong>Попытки дозвона: '+attempts+' · Состоявшиеся разговоры: '+conversations+' · Собеседования с записанной встречей: '+interviews+'</strong></p>'+
 '<p class="muted">Считаются сохранённые итоги, а не люди. Разговоры и собеседования могут входить в число попыток. Для собеседования нужен сохранённый итог, связанный со встречей.</p>';
}
const crmOpenButton=(t,label='Открыть задачу')=>'<button type="button" class="btn small-btn" data-a="task" data-id="'+escape(t.id)+'">'+escape(label)+'</button>';
const crmUpcoming=(events=[])=>events.map(e=>'<div class="crm-linked crm-meeting"><span>'+escape(['Запланированная встреча',e.title,e.date,e.time||'Весь день'].join(' · '))+'</span> '+
 '<button type="button" class="btn small-btn" data-a="event" data-id="'+escape(e.id)+'">Открыть встречу</button></div>').join('');
function crmQueueList(root,state,initial=false){
 const items=ui.crm.calls(state.mode==='waiting');
 const itemIds=new Set(items.map(t=>t.id)), stages=new Map(state.data?.stages?.map(s=>[s.id,s.name]));
 const byId=new Map(state.data?.items?.map(x=>[String(x.id),stages.get(x.stageId)||x.stageId]));
 const selected=state.selected??=new Set();
 for(const id of selected)if(!itemIds.has(id))selected.delete(id);
 const body=items.map((t,i)=>'<div class="crm-queue-item"><label><span class="sr">Выбрать звонок: '+escape(ui.crm.ref(t).title)+'</span><input type="checkbox" data-crm-select value="'+escape(t.id)+'"'+(selected.has(t.id)?' checked':'')+'></label>'+
 ui.crm.taskRow(t,byId.get(ui.crm.ref(t).id))+'</div>').join('')||'<p class="muted">В этой очереди пока нет задач.</p>';
 if(initial||!root.querySelector('[data-crm-queue-rows]')){
  root.innerHTML='<section class="panel crm-stack crm-compact"><div class="crm-top"><h2>Очередь звонков</h2><span class="muted" data-crm-queue-count></span></div>'+crmModeBar(state)+
   '<form class="crm-workday" data-crm-form="workday"><label>День работы<input name="workday" type="date" required value="'+escape(ui.crm.today())+'"></label>'+
   '<button class="btn small-btn" type="submit">Назначить выбранным</button>'+crmBtn('select-all','Выбрать все')+'</form>'+
   '<div data-crm-notice role="status"></div><div class="crm-rows" data-crm-queue-rows></div></section>'+
   '<section class="panel crm-stack crm-compact" data-crm-weekly></section>';
 }
 const rows=root.querySelector('[data-crm-queue-rows]');
 if(rows.dataset.signature!==body){rows.innerHTML=body;rows.dataset.signature=body}
 root.querySelector('[data-crm-queue-count]').textContent=crmQueueSummary(selected);
 const week=root.querySelector('[data-crm-weekly]'), weekBody=crmWeeklyMarkup();
 if(week&&week.dataset.signature!==weekBody){week.innerHTML=weekBody;week.dataset.signature=weekBody}
 root.querySelector('[data-crm-form=workday] button[type=submit]').disabled=!selected.size;
 const selectAll=root.querySelector('[data-crm-action=select-all]');
 selectAll.disabled=!items.length;
 selectAll.textContent=items.length&&selected.size===items.length?'Снять выбор':'Выбрать все';
}

function crmSetup(root){
 root.innerHTML='<section class="panel crm-stack"><h2>Подключить воронку сделок</h2>'+crmModeBar(crmStates.get(root)||{mode:'deals'})+
 '<p class="muted">CRM только для просмотра. Список запрашивается из Битрикс24. При создании задачи сохраняется только название и ссылка на сделку, без контактов и истории общения. После подключения раздел доступен в вашем аккаунте «Задачника» на обоих устройствах.</p>'+
 '<form class="crm-stack" data-crm-form="connect" autocomplete="off">'+
 '<label>Новый входящий вебхук<input type="password" maxlength="240" required name="endpoint" autocomplete="new-password" spellcheck="false"></label>'+
 '<p class="muted">Используйте отдельный вебхук с правами CRM от учётной записи, которой разрешён только просмотр нужной воронки. Не вставляйте старый ключ.</p>'+
 '<label class="crm-check"><input type="checkbox" required name="confirm">Мне разрешено подключить рабочую CRM к «Задачнику» через его сервер.</label>'+
 '<div data-crm-choices></div><div><button type="submit" class="primary">Показать воронки</button></div><div data-crm-notice role="status"></div></form></section>';
}
function crmDate(v){
 const d=new Date(v);
 return v&&Number.isFinite(d.getTime())?d.toLocaleString('ru-RU',{dateStyle:'short',timeStyle:'short',timeZone:'Europe/Moscow'}):'';
}
const crmLink=id=>/^\d{1,12}$/.test(String(id))?'https://b24.pstgu.ru/crm/deal/details/'+id+'/':'#';
const crmCaption=state=>(state.data.total===null?'Показано: '+state.data.items.length:'Найдено: '+state.data.total)+
 ' · обновлено в '+crmDate(state.at)+' (МСК)';
const crmPager=({data,start})=>(start?crmBtn('previous','← Назад'):'<span></span>')+(data.next===null?'':crmBtn('next','Следующая →'));
const crmNewStage=n=>/^неразобранн(?:ое|ые|ая)$/u.test(String(n||'').normalize('NFKC').trim().toLowerCase());
const crmCanMake=(data,item)=>!!data.taskRule&&data.stages.some(s=>s.id===item.stageId&&!crmNewStage(s.name));
const crmMakeButton=x=>'<button type="button" class="btn crm-fields-button" data-crm-action="make-task" data-crm-id="'+escape(x.id)+'">＋ Задача</button>';
function crmRuleText(d){
 if(!d)return '';
 const result=(d.enabled?'Автозадачи включены.':'Автозадачи выключены.')+
  (d.lastError?' '+crmMsg(d.lastError):'')+
  (d.lastAt&&!d.lastError?' Последняя проверка: '+crmDate(d.lastAt)+' (МСК).':'');
 return '<p>'+escape(result)+'</p><p class="muted">Первый звонок создаётся только для новых сделок в «Неразобранном», в процессе ПСТБИ.</p>'+
 (d.enabled?crmBtn('task-disable','Выключить автозадачи'):d.inbox?crmBtn('task-enable','Включить автозадачи',true):'<p class="muted">Стадия «Неразобранное» не определена однозначно.</p>');
}
const crmMissing=(item,tasks,meetings)=>!(tasks.get(String(item.id))||[]).some(crmIsOpen)&&!meetings.has(String(item.id));
function crmListCaption(state){
 const tasks=crmTaskIndex(),meetings=ui.crm.upcomingMeetings();
 const n=state.data.items.filter(x=>crmMissing(x,tasks,meetings)).length;
 const count='Без следующего шага на этой странице: '+n;
 return state.mode==='missing'?count+'. У этих сделок нет ни открытой задачи, ни запланированной встречи.':crmCaption(state)+' · '+count;
}
function crmRows(state){
 const {data}=state, tasks=crmTaskIndex(), meetings=ui.crm.upcomingMeetings();
 const names=new Map(data.stages.map(s=>[s.id,s.name]));
 const items=state.mode==='missing'?data.items.filter(x=>crmMissing(x,tasks,meetings)):data.items;
 return items.length?items.map(x=>{
  const id=escape(x.id), linked=tasks.get(String(x.id))||[], next=linked.find(crmIsOpen);
  const old=linked.filter(t=>t!==next), upcoming=meetings.get(String(x.id));
  return '<article class="crm-row"><a class="crm-deal-link" data-crm-link="'+id+'" href="'+crmLink(x.id)+'" target="_blank" rel="noopener noreferrer">'+
   '<strong>'+escape(x.title||'Без названия')+'</strong><span class="muted">'+escape(['#'+x.id,names.get(x.stageId)||x.stageId].join(' · '))+'</span></a>'+
   '<div class="crm-row-actions">'+(next?crmOpenButton(next):!upcoming?.length&&crmCanMake(data,x)?crmMakeButton(x):'')+
   '<button type="button" class="btn crm-fields-button" data-crm-action="detail" data-crm-id="'+id+'" aria-label="Поля сделки №'+id+'">Поля</button></div>'+
   (next?'<div class="crm-linked muted">'+escape([next.title,next.plan?'День работы: '+next.plan:'',next.due?'Срок: '+next.due+' '+(next.duetime||'18:00'):''].filter(Boolean).join(' · '))+'</div>':'')+
   crmUpcoming(upcoming)+(old.length?'<details class="crm-linked"><summary>Другие задачи · '+old.length+'</summary><div class="crm-row-actions">'+old.map(t=>crmOpenButton(t,t.title)).join('')+'</div></details>':'')+'</article>';
 }).join(''):'<p class="muted">'+(state.mode==='missing'?'На этой странице у всех сделок есть открытый шаг.': 'Записей нет.')+'</p>';
}
function crmList(root,state){
 const {data}=state,{stage,query}=state.failed||state;
 if(crmLocal(state)){crmQueueList(root,state,true);return}
 const options=data.stages.map(s=>'<option value="'+escape(s.id)+'"'+(stage===s.id?' selected':'')+'>'+escape(s.name)+'</option>').join('');
 const caption=crmListCaption(state);
 root.innerHTML='<section class="panel crm-stack crm-compact"><div class="crm-top"><h2>'+escape(data.name)+'</h2>'+crmBtn('reload',state.failed?'Повторить':'Обновить')+'</div>'+crmModeBar(state)+
 '<details data-crm-filters '+(state.filtersOpen||query||stage?'open':'')+'><summary>Поиск и фильтры</summary>'+
 '<form class="crm-filter" data-crm-form="filter"><label>Поиск по названию<input name="query" type="search" maxlength="100" value="'+escape(query)+'"></label>'+
 '<label>Стадия<select name="stage"><option value="">Все стадии</option>'+options+'</select></label><button class="btn" type="submit">Найти</button></form></details>'+
 '<div class="muted" data-crm-caption>'+escape(caption)+'</div><div data-crm-notice role="status"></div>'+
 '<div class="crm-rows">'+crmRows(state)+'</div><div class="crm-top" data-crm-pager>'+crmPager(state)+'</div>'+
 (data.taskRule?'<details><summary>Автозадачи ПСТБИ</summary><div data-crm-rule>'+crmRuleText(data.taskRule)+'</div><p role="status" data-crm-rule-error></p></details>':'')+
 '<details><summary>Настройки подключения</summary><p class="muted">Отключение удалит ключ из «Задачника». Записи в Битрикс24 не изменятся.</p>'+
 crmBtn('disconnect','Отключить CRM')+'</details></section>';
}
function crmPatchList(root,state,prev){
 const rows=root.querySelector('.crm-rows'),pager=root.querySelector('[data-crm-pager]'),caption=root.querySelector('[data-crm-caption]');
 if(!rows||!pager||!caption){crmList(root,state);return}
 caption.textContent=crmListCaption(state);
 const notice=root.querySelector('[data-crm-notice]');
 if(notice)notice.textContent='';
 const data=state.data;
 const ruleBox=root.querySelector('[data-crm-rule]');
 if(ruleBox&&JSON.stringify(prev.taskRule)!==JSON.stringify(data.taskRule)&&!ruleBox.contains(document.activeElement))
  ruleBox.innerHTML=crmRuleText(data.taskRule);
 if(prev.next!==data.next)pager.innerHTML=crmPager(state);
 const select=root.querySelector('[data-crm-form=filter] select');
 if(select&&JSON.stringify(prev.stages)!==JSON.stringify(data.stages)){
  const value=select.value;
  select.innerHTML='<option value="">Все стадии</option>'+data.stages.map(s=>'<option value="'+escape(s.id)+'">'+escape(s.name)+'</option>').join('');
  select.value=Array.from(select.options).some(o=>o.value===value)?value:'';
 }
 if(JSON.stringify(prev.items)!==JSON.stringify(data.items)||JSON.stringify(prev.stages)!==JSON.stringify(data.stages))crmUpdateDealRows(root,state);
}
function crmUpdateDealRows(root,state){
 const rows=root.querySelector('.crm-rows');
 if(!rows||!state.data||state.detail||crmLocal(state))return;
 const active=document.activeElement, key=active?.dataset.crmLink||active?.dataset.crmId;
 const attr=active?.dataset.crmLink?'data-crm-link':'data-crm-id';
 const action=active?.dataset.crmAction;
 const restore=rows.contains(active)&&/^\d{1,12}$/.test(key||'');
 const caption=root.querySelector('[data-crm-caption]');if(caption)caption.textContent=crmListCaption(state);
 const body=crmRows(state);if(rows.dataset.signature===body)return;
 const opened=[...rows.querySelectorAll('details[open]')].map(e=>e.closest('article')?.querySelector('[data-crm-link]')?.dataset.crmLink);
 rows.innerHTML=body;rows.dataset.signature=body;
 for(const id of opened)if(/^\d{1,12}$/.test(id||'')){const el=rows.querySelector('[data-crm-link="'+id+'"]')?.closest('article')?.querySelector('details');if(el)el.open=true}
 if(restore)(rows.querySelector('['+attr+'="'+key+'"]'+(action?'[data-crm-action="'+action+'"]':''))||root.querySelector('[data-crm-action=reload]'))?.focus({preventScroll:true});
}
function crmDetail(root,state,d){
 const value=v=>typeof v==='object'?JSON.stringify(v,null,2):String(v);
 const link=crmLink(d.id),id=String(d.id),row=state.data.items.find(x=>String(x.id)===id);
 const next=(crmTaskIndex().get(id)||[]).find(crmIsOpen), upcoming=ui.crm.upcomingMeetings().get(id);
 root.innerHTML='<section class="panel crm-stack">'+
 '<div class="crm-top">'+crmBtn('back','← К списку')+(next?crmOpenButton(next):!upcoming?.length&&row&&crmCanMake(state.data,row)?crmMakeButton(row):'')+'<a class="att-link" href="'+link+'" target="_blank" rel="noopener noreferrer">Открыть в Битрикс24 ↗</a></div>'+
 '<div><div class="eyebrow">Карточка №'+d.id+'</div><h2>'+escape(d.title||'Без названия')+'</h2></div>'+crmUpcoming(upcoming)+
 '<dl class="crm-fields">'+d.fields.map(f=>'<div><dt>'+escape(f.label)+'</dt><dd>'+escape(state.data.stages.find(s=>f.key==='stageId'&&s.id===f.value)?.name||value(f.value))+'</dd></div>').join('')+
 '</dl><p class="muted">Здесь показаны заполненные поля карточки, доступные через API. История общения, связанные карточки и файлы открываются в Битрикс24.</p></section>';
}
function crmFail(root,state,error){
 const notice=root.querySelector('[data-crm-notice]');
 if(notice){
  notice.textContent=crmMsg(error)+(state.data&&state.failed?' Показаны результаты предыдущего запроса.':'');
  if(state.failed){const reload=root.querySelector('[data-crm-action=reload]');if(reload)reload.textContent='Повторить'}
 }else root.innerHTML='<section class="panel crm-stack crm-compact">'+crmModeBar(state)+'<p role="status">'+escape(crmMsg(error))+'</p>'+crmBtn('reload','Повторить')+'</section>';
}
async function crmRefresh(root,params,quiet=false){
 const state=crmStates.get(root);
 if(!root.isConnected||!state||state.busy||quiet&&(state.pending||state.failed||crmLocal(state)))return;
 const ticket={};state.pending=ticket;state.attemptAt=Date.now();
 if(!quiet&&!state.data)root.innerHTML='<section class="panel crm-stack crm-compact">'+crmModeBar(state)+'<p role="status">Загружаю записи выбранной воронки…</p></section>';
 else if(!quiet){const n=root.querySelector('[data-crm-notice]');if(n)n.textContent='Загружаю…'}
 const d=await crmCall('list',params);
 if(!root.isConnected||crmStates.get(root)!==state||state.pending!==ticket)return;
 state.pending=null;
 if(d.error){
  if(d.error==='not_connected'){state.data=null;state.failed=null;crmSetup(root);return}
  if(d.error==='forbidden'){crmMount(root);return}
  if(!quiet){state.failed={...params};state.failureCode=d.error;}
  crmFail(root,state,d.error);return;
 }
 const prev=state.data, form=root.querySelector('[data-crm-form=filter]');
 const draft=form&&{query:form.elements.query.value,stage:form.elements.stage.value};
 state.filtersOpen=root.querySelector('[data-crm-filters]')?.open||false;
 Object.assign(state,params,{data:d,at:Date.now(),detail:false,failed:null});
 const byStage=new Map(d.stages.map(x=>[x.id,x.name]));
 ui.crm.stages(d.items.map(x=>[String(x.id),byStage.get(x.stageId)||x.stageId]));
 if(quiet&&prev)crmPatchList(root,state,prev);
 else {
  crmList(root,state);
  const form=root.querySelector('[data-crm-form=filter]');
  if(draft&&form){form.elements.query.value=draft.query;if([...form.elements.stage.options].some(o=>o.value===draft.stage))form.elements.stage.value=draft.stage}
 }
}
async function crmMount(root,mode){
 const prior=crmStates.get(root);
 const state=prior||{mode:mode||ui.crm.consumeEntry(),stage:'',query:'',start:0};
 if(mode)state.mode=mode;
 crmStates.set(root,state);
 if(crmLocal(state)){crmQueueList(root,state,true);return}
 if(!owner){
  root.innerHTML='<section class="panel crm-stack crm-compact">'+crmModeBar(state)+'<p>'+crmErrors.forbidden+'</p>'+uiButton('open','Настройки синхронизации',true)+'</section>';return;
 }
 const ticket={};state.pending=ticket;
 root.innerHTML='<section class="panel crm-stack crm-compact">'+crmModeBar(state)+'<p role="status">Проверяю подключение CRM…</p></section>';
 const d=await crmCall('status');
 if(!root.isConnected||crmStates.get(root)!==state||state.pending!==ticket)return;
 state.pending=null;
 if(d.error){root.innerHTML='<section class="panel crm-stack crm-compact">'+crmModeBar(state)+'<p role="status">'+escape(crmMsg(d.error))+'</p>'+crmBtn('mount','Повторить')+'</section>';return}
 if(!d.connected){crmSetup(root);return}
 await crmRefresh(root,{stage:'',query:'',start:0});
}
window.zadachnikCrmMount=crmMount;
const taskDrafts=new WeakMap();
function crmTaskForm(x){
 ui.show('Создать задачу','Работа с абитуриентами ПСТБИ',
  '<form class="crm-stack" data-crm-task-form><p><a class="att-link" href="'+crmLink(x.id)+'" target="_blank" rel="noopener noreferrer">'+escape(x.title||'Сделка №'+x.id)+'</a></p>'+
  '<label>Название задачи<input name="name" required maxlength="240" data-focus placeholder="Например, договориться о собеседовании"></label>'+
  '<label>Описание<textarea name="note" rows="3" maxlength="1500"></textarea></label>'+
  '<div class="fields"><label>Дедлайн (необязательно)<input type="date" name="due"></label><label>Время (МСК)<input type="time" name="time" value="18:00" required></label></div>'+
  '<label>Приоритет<select name="priority"><option value="">Не задан</option><option value="high">Высокий</option><option value="medium">Средний</option><option value="low">Низкий</option></select></label>'+
  '<button class="primary" type="submit">Создать задачу</button><p role="status" data-crm-task-message></p></form>');
 taskDrafts.set(ui.modal.querySelector('[data-crm-task-form]'),{nonce:crypto.randomUUID(),id:x.id});
}
document.addEventListener('submit',async e=>{
 const f=e.target;if(!f.matches('[data-crm-task-form]'))return;
 e.preventDefault();
 const b=f.querySelector('button[type=submit]'),msg=f.querySelector('[data-crm-task-message]');
 if(b.disabled)return;
 b.disabled=true;msg.textContent='Создаю задачу…';
 const draft=taskDrafts.get(f);
 const d=await crmCall('task-manual',{...Object.fromEntries(new FormData(f)),...draft});
 if(d.saved)queue(10);
 if(!f.isConnected)return;
 if(d.saved){
  ui.modal.closest('dialog').close();
  const n=crmRoot()?.querySelector('[data-crm-notice]');
  if(n){
   n.textContent='Задача создана в процессе «Работа с абитуриентами ПСТБИ».';
   const id='crm-manual-'+draft.id+'-'+draft.nonce;
   const add=()=>{const t=ui.current().tasks.find(t=>t.id===id);if(!t||!n.isConnected)return false;n.insertAdjacentHTML('beforeend',' '+crmOpenButton(t));return true};
   if(!add()){const onUpdate=()=>{if(add()||!n.isConnected)document.removeEventListener('zadachnik-crm-workspace-updated',onUpdate)};
    document.addEventListener('zadachnik-crm-workspace-updated',onUpdate);setTimeout(()=>document.removeEventListener('zadachnik-crm-workspace-updated',onUpdate),35000)}
  }
  return;
 }
 b.disabled=false;msg.textContent=crmMsg(d.error);
});
document.addEventListener('submit',async e=>{
 const f=e.target, action=f.dataset.crmForm;
 if(!action)return;
 e.preventDefault();
 const root=f.closest('[data-crm-root]'),fd=new FormData(f);
 if(!root)return;
 if(action==='workday'){
  const state=crmStates.get(root);if(!state||!crmLocal(state)||!state.selected?.size)return;
  const ok=ui.crm.plan([...state.selected],String(fd.get('workday')||''));
  if(ok){state.selected.clear();crmQueueList(root,state)}
  root.querySelector('[data-crm-notice]').textContent=ok?'День работы назначен. Дедлайны не изменены.':'Не удалось сохранить день работы.';
  return;
 }
 if(action==='filter'){await crmRefresh(root,{stage:String(fd.get('stage')||''),query:String(fd.get('query')||'').trim(),start:0});return}
 const submit=f.querySelector('button[type="submit"]'), n=f.querySelector('[data-crm-notice]');
 if(submit.disabled)return;
 const endpoint=String(fd.get('endpoint')||'').trim(),select=f.querySelector('select');
 submit.disabled=true;n.textContent=select?'Подключаю выбранную воронку…':'Проверяю доступ и загружаю названия воронок…';
 const d=await crmCall(select?'connect':'discover',{endpoint,confirm:fd.has('confirm'),
  ...(select?{category:select.value,name:select.selectedOptions[0]?.textContent}:{})});
 if(!f.isConnected)return;
 submit.disabled=false;
 if(d.error){n.textContent=crmMsg(d.error);return}
 if(d.connected){
  f.reset();
  const state={data:d,mode:crmStates.get(root)?.mode||'deals',stage:'',query:'',start:0,at:Date.now()};crmStates.set(root,state);crmList(root,state);return;
 }
 if(!d.choices?.length){n.textContent='Вебхук не видит ни одной воронки сделок.';return}
 const box=f.querySelector('[data-crm-choices]');
 box.innerHTML='<label>Рабочая воронка<select required name="category"><option value="">Выберите одну воронку</option>'+
  d.choices.map(x=>'<option value="'+x.id+'">'+escape(x.name)+'</option>').join('')+'</select></label>';
 submit.textContent='Подключить эту воронку';n.textContent='Будут показаны записи только выбранной воронки.';
});
document.addEventListener('input',e=>{
 const f=e.target.closest('[data-crm-form=connect]');
 if(!f||e.target.name!=='endpoint')return;
 f.querySelector('[data-crm-choices]').replaceChildren();f.querySelector('button[type="submit"]').textContent='Показать воронки';
});
document.addEventListener('click',async e=>{
 const button=e.target.closest('[data-crm-action]');if(!button)return;
 const root=button.closest('[data-crm-root]');if(!root)return;
 const state=crmStates.get(root)||{},action=button.dataset.crmAction;
 if(action==='mount'){crmMount(root);return}
 if(action==='mode'){
  const mode=button.dataset.crmMode;if(!crmModes.some(([key])=>key===mode)||mode===state.mode||state.busy)return;
  state.mode=mode;state.pending=null;state.detail=false;state.selected?.clear();
  if(crmLocal(state)){crmQueueList(root,state,true);return}
  if(!state.data){crmMount(root,mode);return}
  crmList(root,state);if(state.failed)crmFail(root,state,state.failureCode||'internal');
  return;
 }
 if(action==='select-all'&&crmLocal(state)){
  const ids=ui.crm.calls(state.mode==='waiting').map(t=>t.id);
  state.selected=state.selected?.size===ids.length?new Set():new Set(ids);crmQueueList(root,state);return;
 }
 if(action==='make-task'){
  const x=state.data?.items.find(i=>String(i.id)===button.dataset.crmId);
  if(x&&crmCanMake(state.data,x))crmTaskForm(x);
  return;
 }
 if(state.busy)return;
 if(['task-enable','task-disable'].includes(action)){
  state.pending=null;state.busy=true;button.disabled=true;
  const notice=root.querySelector('[data-crm-rule-error]');notice.textContent='Сохраняю…';
  const d=await crmCall(action,{confirm:true});
  if(!root.isConnected||crmStates.get(root)!==state)return;
  state.busy=false;button.disabled=false;
  if(d.error){notice.textContent=crmMsg(d.error);return}
  Object.assign(state.data.taskRule,d);
  if(!d.enabled){state.data.taskRule.lastError=null;state.data.taskRule.lastAt=null;}
  notice.textContent='';
  root.querySelector('[data-crm-rule]').innerHTML=crmRuleText(state.data.taskRule);
  return;
 }
 if(action==='back'){state.detail=false;crmList(root,state);return}
 if(action==='disconnect'){
  if(!confirm('Отключить CRM и удалить сохранённый ключ? Данные в Битрикс24 не изменятся.'))return;
  state.pending=null;button.disabled=true;state.busy=true;
  const d=await crmCall('disconnect',{confirm:true});
  if(!root.isConnected||!button.isConnected)return;
  state.busy=false;button.disabled=false;
  if(d.error){root.insertAdjacentHTML('beforeend','<p role="status">'+escape(crmMsg(d.error))+'</p>');return}
  state.data=null;state.failed=null;ui.crm.stages([]);crmSetup(root);return;
 }
 if(action==='detail'){
  const n=root.querySelector('[data-crm-notice]');if(n)n.textContent='Открываю карточку…';
  const ticket={};state.pending=ticket;const d=await crmCall('detail',{id:button.dataset.crmId});
  if(!root.isConnected||crmStates.get(root)!==state||state.pending!==ticket)return;
  state.pending=null;
  if(d.error){if(n)n.textContent=crmMsg(d.error);return}
  state.detail=true;crmDetail(root,state,d);return;
 }
 if(action==='reload'&&state.failed){crmRefresh(root,state.failed);return}
 if(!state.data)return;
 const start=action==='next'?state.data.next:action==='previous'?Math.max(0,state.start-50):state.start||0;
 crmRefresh(root,{stage:state.stage||'',query:state.query||'',start});
});
document.addEventListener('change',e=>{
 const item=e.target.closest('[data-crm-select]');if(!item)return;
 const root=item.closest('[data-crm-root]'),state=crmStates.get(root);
 if(!state||!crmLocal(state))return;
 if(item.checked)state.selected.add(item.value);else state.selected.delete(item.value);
 // Keep focus on the checkbox while updating only selection controls.
 const total=ui.crm.calls(state.mode==='waiting').length;
 root.querySelector('[data-crm-queue-count]').textContent=crmQueueSummary(state.selected);
 root.querySelector('[data-crm-form=workday] button[type=submit]').disabled=!state.selected.size;
 root.querySelector('[data-crm-action=select-all]').textContent=state.selected.size===total?'Снять выбор':'Выбрать все';
});
for(const event of ['zadachnik-local-saved','zadachnik-crm-workspace-updated'])document.addEventListener(event,()=>{
 const root=crmRoot(),state=crmStates.get(root);
 if(!root||!state)return;
 if(crmLocal(state))crmQueueList(root,state);else crmUpdateDealRows(root,state);
});
const crmRefreshMs=60000;
function crmAutoRefresh(force=false){
 const root=crmRoot(),state=crmStates.get(root);
 if(document.hidden||ui.editing()||!navigator.onLine||!state?.data||state.busy||state.pending||state.failed||crmLocal(state)||state.detail||state.start!==0)return;
 if(Date.now()-(state.attemptAt||state.at)<(force?5000:crmRefreshMs))return;
 void crmRefresh(root,{stage:state.stage,query:state.query,start:0},true);
}
setInterval(()=>crmAutoRefresh(),10000);
for(const event of ['focus','online','zadachnik-android-resume'])addEventListener(event,()=>crmAutoRefresh(true));
document.addEventListener('visibilitychange',()=>crmAutoRefresh(true));
if(crmRoot())void crmMount(crmRoot());
