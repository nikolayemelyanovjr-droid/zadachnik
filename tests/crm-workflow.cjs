// Run from the repository root: node --test tests/crm-workflow.cjs
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {test}=require('node:test');
const html=fs.readFileSync('index.html','utf8');
const sync=fs.readFileSync('sync-app.mjs','utf8');
const sw=fs.readFileSync('sw.js','utf8');
function section(src,begin,end){
 const from=src.indexOf(begin),to=src.indexOf(end,from);
 assert.ok(from>=0&&to>from,begin);
 return src.slice(from,to);
}
function uiHelpers(S,now='2026-12-22'){
 const parse=v=>new Date(v+'T12:00:00Z');
 const step=(v,n)=>new Date(parse(v).getTime()+n*86400000).toISOString().slice(0,10);
 return new Function('S','now','parse','step','active','attentionDue','mList',
  section(html,'const crmOutcomes=','let crmEntry=')+'return {crmDueRows,crmUpcomingMeetings,crmWeekly};')(
  S,now,parse,step,t=>!['done','failed'].includes(t.status),t=>t.due||'9999',t=>t.media||[]
 );
}
const call=(id,props={})=>({id:'crm-auto-1-'+id,source:'bitrix-crm',status:'open',history:[],...props});
test('Today combines due first calls and reached return dates without moving either',()=>{
 const y=call(1,{due:'2026-12-22',plan:'2027-01-01'});
 const w=call(2,{due:'2026-12-25',follow:'2026-12-21',crmOutcome:'waiting'});
 const future=call(3,{due:'2026-12-23'});
 const returnFuture=call(4,{due:'2026-12-20',follow:'2026-12-23',crmOutcome:'waiting'});
 const completed=call(5,{due:'2026-12-21',status:'done'});
 const callback=call(6,{id:'callback',crmDealId:'6',crmKind:'call',due:'2026-12-22'});
 const S={tasks:[y,w,future,returnFuture,completed,callback],events:[]};
 const before=JSON.stringify(S);
 const {crmDueRows}=uiHelpers(S);
 assert.deepEqual(crmDueRows().map(x=>[x.t.id,x.date,x.waiting]),[[w.id,w.follow,true],[y.id,y.due,false]]);
 assert.equal(JSON.stringify(S),before);
});
test('Upcoming interviews ignore removed and past meetings and preserve exact legacy links',()=>{
 const past={id:'past',date:'2026-12-21',crmDealId:'1'};
 const added={id:'new',date:'2026-12-23',time:'17:10',crmDealId:'1'};
 const restored={id:'old',date:'2026-12-22',note:'https://b24.pstgu.ru/crm/deal/details/1/'};
 const removed={...added,id:'removed',deletedByUser:true};
 const unrelated={...added,id:'unrelated',crmDealId:'',note:'note: '+restored.note};
 const {crmUpcomingMeetings}=uiHelpers({tasks:[],events:[past,added,restored,removed,unrelated]});
 assert.deepEqual([...crmUpcomingMeetings()], [['1',[restored,added]]]);
 const body=section(sync,'function crmRows(','function crmList(');
 assert.match(body,/crmMissing\(x,tasks,meetings\)/);
 assert.match(body,/crmUpcoming\(upcoming\)/);
 assert.match(section(sync,'function crmDetail(','function crmFail('),/crmUpcoming\(upcoming\)/);
 assert.match(section(html,'function normalizeBackup(','const orders=Object.fromEntries'),/crmDealId:/);
});
test('A scheduled meeting counts as a next step, but eligible deals still offer manual tasks',()=>{
 const snippets=section(sync,'const crmMissing=','function crmList(')+section(sync,'function crmDetail(','function crmFail(');
 const source=new Function('ui','crmTaskIndex','crmIsOpen','escape','crmLink','crmOpenButton','crmCanMake','crmMakeButton','crmUpcoming','crmBtn',
  snippets+'return {crmRows,crmDetail};');
 const meeting={id:'synthetic-meeting'};
 const {crmRows,crmDetail}=source({crm:{upcomingMeetings:()=>new Map([['1',[meeting]]])}},()=>new Map(),()=>true,String,()=> '#',
  ()=>'<span>Открыть задачу</span>',()=>true,()=>'<button>＋ Задача</button>',es=>es?.length?'<span>Назначена встреча</span>':'',()=> '');
 const data={items:[{id:'1',title:'Тестовая сделка',stageId:'other'}],stages:[{id:'other',name:'Проверка'}]};
 const state={data,mode:'deals'};
 assert.match(crmRows(state),/＋ Задача/);
 assert.match(crmRows(state),/Назначена встреча/);
 assert.doesNotMatch(crmRows({...state,mode:'missing'}),/Тестовая сделка/);
 const root={innerHTML:''};
 crmDetail(root,state,{...data.items[0],fields:[]});
 assert.match(root.innerHTML,/＋ Задача/);
 assert.match(root.innerHTML,/Назначена встреча/);
});
test('Weekly stats count saved dated outcomes, not backlog, and interviews need meeting link',()=>{
 const entry=(date,crmCallResult,props={})=>({type:'call',date,crmCallResult,...props});
 const first=call(1,{history:[entry('2026-12-20','called'),entry('2026-12-21','no_answer'),
  entry('2026-12-21','waiting'),entry('2026-12-22','interview',{crmMeetingId:'interview'}),entry('2026-12-25','called')]});
 const second=call(2,{history:[entry('2026-12-22','interview'),{type:'done',date:'2026-12-22',note:'Звонок состоялся · старая запись'}]});
 assert.deepEqual(uiHelpers({tasks:[first,second,call(3)],events:[]}).crmWeekly(),
  {from:'2026-12-21',to:'2026-12-27',attempts:5,conversations:3,interviews:1});
});
test('Outcome form keeps edited meeting fields and previews exact date/time before saving',()=>{
 function field(value=''){
  const listeners={};
  return {value,addEventListener:(k,fn)=>{listeners[k]=fn},fire:k=>listeners[k](),closest:()=>({})};
 }
 const fields={'call-result':field(),'call-next':field(),'call-title':field(),'call-date':field(),'call-time':field('18:00'),'call-location':field()};
 const nodes=Object.fromEntries(['extra','tip','preview'].map(k=>['[data-call-'+k+']',{}]));
 const f={elements:fields,querySelector:k=>nodes[k]};
 const md={querySelector:()=>f}, noop=()=>'';
 const run=new Function('active','crmRef','show','form','label','sel','memo','input','fields','actions','submit','btn','md','now','step','fmt','crmOutcomes',
  section(html,'function callOutcome(','function saveCallOutcome(')+'callOutcome({id:"test"});');
 run(()=>true,()=>({call:true,title:'Тест'}),noop,noop,noop,noop,noop,noop,noop,noop,noop,noop,md,'2026-12-22',()=> '2026-12-23',v=>v,{});
 assert.equal(nodes['[data-call-preview]'].textContent,'Без следующего шага');
 const change=(k,value,event='change')=>{fields['call-'+k].value=value;fields['call-'+k].fire(event)};
 change('result','no_answer');
 assert.equal(fields['call-next'].value,'call');
 change('next','meeting');
 change('title','Тестовое собеседование','input');
 change('date','2026-12-29','input');
 change('time','11:25','input');
 change('location','Тестовый кабинет','input');
 change('result','interview');
 change('next','task');
 change('next','meeting');
 assert.match(nodes['[data-call-preview]'].textContent,/Тестовое собеседование · 2026-12-29 в 11:25 · Тестовый кабинет/);
 change('next','');
 assert.equal(nodes['[data-call-preview]'].textContent,'Без следующего шага');
});
test('Service worker token and cached module match the web entry point',()=>{
 const token=html.match(/sync-app\.mjs\?v=([\d-]+)/)?.[1];
 assert.ok(token);
 assert.ok(sw.includes("cacheName=prefix+'"+token+"'"));
 assert.ok(sw.includes("./sync-app.mjs?v="+token));
});
