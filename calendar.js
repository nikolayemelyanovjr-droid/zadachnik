'use strict';
(()=>{
 const MODE=[['week','Неделя'],['month','Месяц'],['year','Год']];
 const WEEKDAY=['Пн','Вт','Ср','Чт','Пт','Сб','Вс'];
 const DATE=/^\d{4}-\d{2}-\d{2}$/;
 const DAY_OPTIONS={weekday:'long',day:'numeric',month:'long'};
 const MONTH_NAMES=['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь'];
 const mid=(year,month,day=1)=>iso(new Date(year,month,day,12));
 const dateOk=d=>typeof d==='string'&&DATE.test(d)&&Number.isFinite(parse(d).getTime());
 const monday=d=>step(d,-(parse(d).getDay()+6)%7);
 const min=(a,b)=>a<b?a:b, max=(a,b)=>a>b?a:b;
 let mode='week', anchor='';
 function focusDate(){return anchor||now}
 function firstDir(obj){
  const list=[...(Array.isArray(obj.dirs)?obj.dirs:[]),...(Array.isArray(C(obj.col)?.dirs)?C(obj.col).dirs:[])];
  if(obj.event){const linked=E(obj.event);if(linked)list.push(...(Array.isArray(linked.dirs)?linked.dirs:[]),...(C(linked.col)?.dirs||[]))}
  return list.map(id=>dirs.find(d=>d[0]===id)).find(Boolean)||null;
 }
 function taskStart(t){
  if(dateOk(t.startedAt))return t.startedAt;
  // Older tasks already recorded the exact dates in their normal status history.
  for(let i=(t.history||[]).length-1;i>=0;i--){
   const r=t.history[i];
   if(r.type==='status'&&dateOk(r.date)&&(
    r.to==='doing'||r.status==='doing'||String(r.note||'').trim().endsWith('→ Взял в работу')
   ))return r.date;
  }
  return '';
 }
 function eventEnd(e){
  if(!dateOk(e.endDate)||e.endDate<=e.date)return e.date;
  if((!e.time&&e.source)||e.endTime==='00:00')return max(e.date,step(e.endDate,-1));
  return e.endDate;
 }
 function overlaps(x,left,right){return x.start<=right&&x.end>=left}
 function yearMonth(d){return d.slice(0,7)}
 function description(item){
  if(item.kind==='event')return ['Встреча',item.obj.time||'Весь день',item.obj.location].filter(Boolean).join(' · ');
  return (statusNames[item.obj.status]||'Задача')+(item.obj.due?' · срок '+fmt(item.obj.due):' · без срока');
 }
 function dataItems(){
  const result=[], eventDirs=new Map();
  for(const t of S.tasks){
   if(t.event){
    const linked=eventDirs.get(t.event)||{prep:new Set(),all:new Set()};
    for(const id of directions(t)){linked.all.add(id);if(t.phase==='before')linked.prep.add(id)}
    eventDirs.set(t.event,linked);
   }
   let dates=[];
   const due=dateOk(t.due)?t.due:'';
   const workStart=t.status==='doing'?taskStart(t):'';
   if(workStart){
    // If a task was started after an already expired deadline, never draw
    // an inverted interval or imply it was started before the recorded date.
    dates=[[workStart,max(workStart,due||now)]];
    if(due&&due<workStart)dates.unshift([due,due]);
   }else if(t.status==='doing'){
    dates=[[now,now]];
    if(due&&due!==now)dates.push([due,due]);
   }else {
    dates=[...new Set([due,t.plan,t.follow].filter(dateOk))].map(d=>[d,d]);
    if(!dates.length&&dateOk(t.closed))dates.push([t.closed,t.closed]);
   }
   if(!dates.length)continue;
   const dir=firstDir(t);
   for(const [start,end] of dates)result.push({kind:'task',obj:t,start,end,dir});
  }
  for(const e of S.events)if(!e.removed&&!e.deletedByUser&&dateOk(e.date)){
   const linked=eventDirs.get(e.id);
   const fromTasks=linked?[...linked.prep,...linked.all]:[];
   result.push({kind:'event',obj:e,start:e.date,end:eventEnd(e),dir:meetingDirection(e,fromTasks)});
  }
  return result.sort((a,b)=>a.start.localeCompare(b.start)||Number(b.start!==b.end)-Number(a.start!==a.end)||
   (a.obj.time||'').localeCompare(b.obj.time||'')||a.obj.title.localeCompare(b.obj.title,'ru'));
 }
 function colorAttr(item){return '--cal-color:'+(item.dir?.[2]||'#98a5b8')}
 function calendarButton(kind,obj,classes='',display='',style='',descriptionText=''){
  return '<button type="button" class="'+classes+'" data-a="'+kind+'" data-id="'+h(obj.id)+'"'+
   (style?' style="'+style+'"':'')+(descriptionText?' title="'+h(descriptionText)+'" aria-label="'+h(descriptionText)+'"':'')+'>'+display+'</button>';
 }
 function weekView(d){
  const mon=monday(d);
  let html='<div class="stack cal-week">';
  for(let i=0;i<7;i++){
   const date=step(mon,i), today=date===now;
   const es=S.events.filter(e=>!e.removed&&!e.deletedByUser&&dateOk(e.date)&&e.date<=date&&eventEnd(e)>=date)
    .sort((a,b)=>(a.time||'').localeCompare(b.time||''));
   const ts=S.tasks.filter(t=>active(t)&&(t.due===date||t.plan===date||t.follow===date||(today&&t.status==='doing'))).sort(order);
   html+=panel(fmt(date,DAY_OPTIONS),es.map(evt).join('')+ts.map(t=>row(t)).join('')||empty('Нет запланированных дел.'),today?badge('Сегодня','blue'):'');
  }
  return html+'</div>';
 }
 function monthDays(d){
  const date=parse(d), y=date.getFullYear(), m=date.getMonth();
  const first=mid(y,m), last=mid(y,m+1,0), begin=monday(first);
  const weeks=Math.ceil(((parse(first).getDay()+6)%7+parse(last).getDate())/7);
  return {first,last,begin,weeks};
 }
 function dayButton(d,cls=''){
  return '<button class="cal-date '+cls+'" type="button" data-cal-day="'+d+'" aria-label="'+h(fmt(d,DAY_OPTIONS))+'"'+
   (d===now?' aria-current="date"':'')+'>'+parse(d).getDate()+'</button>';
 }
 function monthWeek(d,origin,items,lanesLimit){
  const dates=Array.from({length:7},(_,i)=>step(d,i)), end=dates[6], lanes=[], pieces=[];
  const excess=Array(7).fill(0);
  const shown=items.filter(x=>overlaps(x,d,end)).sort((a,b)=>Number(b.end!==b.start)-Number(a.end!==a.start)||
    max(a.start,d).localeCompare(max(b.start,d))||a.start.localeCompare(b.start)||b.end.localeCompare(a.end));
  for(const item of shown){
   const first=dates.indexOf(max(item.start,d)), last=dates.indexOf(min(item.end,end));
   let lane=lanes.findIndex(x=>x.slice(first,last+1).every(used=>!used));
   if(lane===-1){
    if(lanes.length===lanesLimit){for(let i=first;i<=last;i++)excess[i]++;continue}
    lane=lanes.length;lanes.push(Array(7).fill(false));
   }
   for(let i=first;i<=last;i++)lanes[lane][i]=true;
   const classes='cal-event '+(item.kind==='event'?'cal-meeting':'cal-task')+
     (item.start<d?' cal-continues-from':'')+(item.end>end?' cal-continues-to':'');
   const title=item.obj.title;
   const period=item.start===item.end?fmt(item.start):fmt(item.start)+' — '+fmt(item.end);
   const detail=[title,description(item),period,item.dir?.[1]||'Без направления'].join(' · ');
   const presentation=(item.kind==='event'&&item.obj.time&&item.start>=d?'<span class="cal-time">'+h(item.obj.time)+'</span>':'')+'<span>'+h(title)+'</span>';
   pieces.push(calendarButton(item.kind,item.obj,classes,presentation,
     colorAttr(item)+';grid-column:'+(first+1)+'/'+(last+2)+';grid-row:'+(lane+2),detail));
  }
  const lines=Math.min(lanesLimit,Math.max(1,lanes.length));
  return '<div class="cal-week-row" style="--cal-lanes:'+lines+'">'+dates.map((dd,i)=>
   '<div class="cal-cell'+(yearMonth(dd)!==yearMonth(origin)?' cal-other':'')+(dd===now?' cal-today':'')+
    '" style="grid-column:'+(i+1)+'">'+dayButton(dd)+'</div>').join('')+pieces.join('')+
   excess.map((n,i)=>n?'<button class="cal-more" type="button" data-cal-day="'+dates[i]+'" style="grid-column:'+(i+1)+';grid-row:'+(lines+2)+
    '" aria-label="'+h('Ещё '+n+' · '+fmt(dates[i],DAY_OPTIONS))+'">+'+n+'</button>':'').join('')+'</div>';
 }
 function monthView(d,items){
  const {begin,weeks}=monthDays(d);
  const lanes=matchMedia('(max-width: 650px)').matches?2:3;
  return '<div class="cal-grid"><div class="cal-weekdays" aria-hidden="true">'+WEEKDAY.map(x=>'<span>'+x+'</span>').join('')+'</div>'+
    Array.from({length:weeks},(_,i)=>monthWeek(step(begin,i*7),d,items,lanes)).join('')+'</div>'+
    '<p class="cal-tip muted">Нажми на дату, чтобы открыть полный список на день.</p>';
 }
 function yearView(d,items){
  const y=parse(d).getFullYear();
  return '<div class="cal-year">'+MONTH_NAMES.map((title,i)=>{
   const date=mid(y,i), {first,last,begin,weeks}=monthDays(date);
   const inMonth=items.filter(x=>overlaps(x,first,last));
   const records=new Set(inMonth.map(x=>x.kind+':'+x.obj.id)).size;
   const row=Array.from({length:weeks*7},(_,n)=>{
    const dd=step(begin,n), present=yearMonth(dd)===yearMonth(date);
    const onDay=present?inMonth.filter(x=>overlaps(x,dd,dd)):[];
    const colorsOf=kind=>[...new Set(onDay.filter(x=>x.kind===kind).map(x=>x.dir?.[2]||meetingNeutral))];
    const event=colorsOf('event'), task=colorsOf('task');
    const marks=[...task.slice(0,event.length?2:4).map(c=>['task',c]),...event.slice(0,task.length?2:4).map(c=>['event',c])];
    return '<span class="cal-mini-day'+(dd===now?' cal-mini-today':'')+'">'+(present?parse(dd).getDate():'')+
      '<span class="cal-mini-dots">'+marks.map(([kind,c])=>'<i class="cal-mini-'+kind+'" style="--cal-color:'+c+'"></i>').join('')+'</span></span>';
   }).join('');
   return '<button type="button" class="cal-mini" data-cal-month="'+date+'" aria-label="'+h(title+' '+y+' · событий и задач: '+records)+'">'+
    '<span class="cal-mini-head"><strong>'+title+'</strong>'+(records?'<span class="badge">'+records+'</span>':'')+'</span>'+
    '<div class="cal-mini-grid" aria-hidden="true">'+WEEKDAY.map(x=>'<span class="cal-mini-label">'+x+'</span>').join('')+row+'</div></button>';
  }).join('')+'</div>';
 }
 function dayDetail(d){
  const items=dataItems().filter(x=>overlaps(x,d,d));
  const rows=items.map(x=>'<div class="row cal-agenda-row'+(x.kind==='event'?' cal-agenda-meeting':'')+'" style="'+colorAttr(x)+'">'+
   calendarButton(x.kind,x.obj,'open','<strong>'+h(x.obj.title)+'</strong><span class="muted">'+
    h(description(x)+' · '+(x.dir?.[1]||'Без направления'))+'</span>')+'</div>').join('');
  show(fmt(d,DAY_OPTIONS),'Календарь',rows||empty('На этот день ничего не запланировано.'));
 }
 function legend(){
  return '<div class="cal-key" aria-label="Цвета направлений">'+[...dirs.map(x=>[x[1],x[2]]),['Без направления','#98a5b8']].map(([n,c])=>
   '<span style="--cal-color:'+c+'"><i aria-hidden="true"></i>'+h(n)+'</span>').join('')+
   '<span class="cal-key-meeting"><i aria-hidden="true"></i>Встреча</span></div>';
 }
 function periodText(d){
  if(mode==='week'){const w=monday(d);return fmt(w)+' — '+fmt(step(w,6))+' '+parse(step(w,6)).getFullYear()}
  const p=parse(d);
  return mode==='year'?String(p.getFullYear()):MONTH_NAMES[p.getMonth()]+' '+p.getFullYear();
 }
 function renderCalendar(){
  const d=focusDate(), prev=mode==='week'?'Предыдущая неделя':mode==='month'?'Предыдущий месяц':'Предыдущий год';
  const next=mode==='week'?'Следующая неделя':mode==='month'?'Следующий месяц':'Следующий год';
  const items=mode==='week'?[]:dataItems();
  return hero('Задачи и встречи','Календарь',periodText(d))+'<div class="cal-toolbar"><div class="cal-switch" role="group" aria-label="Вид календаря">'+
   MODE.map(([v,l])=>'<button type="button" class="chip" data-cal-mode="'+v+'" aria-pressed="'+(v===mode)+'">'+l+'</button>').join('')+
   '</div><div class="cal-arrows" role="group" aria-label="Период календаря"><button type="button" class="btn" data-cal-step="-1" aria-label="'+prev+
   '" title="'+prev+'">‹</button><button type="button" class="btn" data-cal-today>Сегодня</button><button type="button" class="btn" data-cal-step="1" aria-label="'+next+
   '" title="'+next+'">›</button>'+btn('new-event','＋ Встреча','','primary')+'</div></div>'+
   calendarImportControls()+
   (mode==='week'?weekView(d):legend()+(mode==='month'?monthView(d,items):yearView(d,items)));
 }
 function move(n){
  const d=focusDate(), p=parse(d);
  if(mode==='week')anchor=step(d,n*7);
  else if(mode==='month')anchor=mid(p.getFullYear(),p.getMonth()+n);
  else anchor=mid(p.getFullYear()+n,0);
  if(mode==='week'&&monday(anchor)===monday(now)||mode==='month'&&yearMonth(anchor)===yearMonth(now)||mode==='year'&&anchor.slice(0,4)===now.slice(0,4))anchor='';
 }
 const style=document.createElement('style');
 style.textContent=`
.cal-import{padding:10px 12px;margin:0 0 15px}.cal-import summary{display:flex;align-items:center;gap:8px;cursor:pointer;font-weight:650;list-style:none}
.cal-import summary::-webkit-details-marker{display:none}.cal-import summary::before{content:'›';font-size:20px;line-height:1;color:var(--blue)}
.cal-import[open] summary::before{transform:rotate(90deg)}.cal-import summary .badge{margin-inline-start:auto}
.cal-import input[type=file]{width:100%;margin-block:5px}.cal-import [role=status]{min-height:1em}
.cal-toolbar{display:flex;justify-content:space-between;align-items:center;gap:8px 14px;flex-wrap:wrap;margin:0 0 15px}
.cal-switch,.cal-arrows,.cal-key{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.cal-switch .chip{padding-inline:13px}.cal-arrows:has([data-cal-step]) [data-cal-step]{font-size:21px;padding:2px 12px}
.cal-key{gap:5px 13px;color:var(--sub);margin:0 0 13px;font-size:12px}
.cal-key span{display:inline-flex;align-items:center;gap:5px}.cal-key i,.cal-mini-dots i{width:7px;height:7px;border-radius:50%;background:var(--cal-color);display:inline-block}
.cal-grid,.cal-mini{background:#ffffffb8;border:1px solid var(--line);border-radius:16px;box-shadow:0 5px 20px #2547780a;overflow:hidden}
.cal-weekdays,.cal-week-row,.cal-mini-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr))}
.cal-weekdays{color:var(--sub);font-size:12px;font-weight:650;text-align:center;padding:5px 0;background:#e8eff86e}
.cal-week-row{position:relative;grid-template-rows:33px repeat(var(--cal-lanes),25px) 25px;align-items:center;min-height:110px;border-top:1px solid var(--line)}
.cal-cell{align-self:stretch;height:100%;grid-row:1/-1;border-inline-end:1px solid var(--line);padding:3px;min-width:0}
.cal-cell:nth-child(7){border-inline-end:0}.cal-cell.cal-other{background:#eceff355}.cal-cell.cal-today{background:#e2ecff7a}
.cal-date,.cal-more{border-radius:10px;font-size:12px;line-height:1;background:transparent;color:var(--sub);min-width:30px;min-height:27px}
.cal-date[aria-current]{background:var(--blue);color:white;font-weight:720}
.cal-event{display:flex;align-items:center;gap:5px;min-width:0;border-radius:5px;margin:1px 3px;padding:3px 6px;z-index:1;line-height:1.15;text-align:left;font-size:12px;color:#21374d;font-weight:650;border-left:3px solid var(--cal-color);height:22px;background:#edf2f7;background:color-mix(in srgb,var(--cal-color) 25%,#fff)}
.cal-event.cal-meeting{border-bottom:2px dashed var(--cal-color)}
.cal-agenda-row.cal-agenda-meeting{border-bottom:2px dashed var(--cal-color);background:color-mix(in srgb,var(--cal-color) 12%,#fff);border-radius:8px;margin-block:3px}
.cal-key .cal-key-meeting i{width:14px;height:0;border-bottom:2px dashed var(--sub);border-radius:0;background:transparent}
.meeting-color-row.row{border-bottom:2px dashed var(--meeting-tone);margin-block:4px;padding-inline:8px;background:color-mix(in srgb,var(--meeting-tone) 10%,#fff);border-radius:8px}
.meeting-color-row .meeting-time,.meeting-direction-tag{background:#edf1f6;background:color-mix(in srgb,var(--meeting-tone) 28%,#fff);color:#21374d}
.meeting-direction-tag{display:table;border-bottom:2px dashed var(--meeting-tone);padding:4px 9px;border-radius:8px;font-size:12px;font-weight:650;margin:4px 0 10px}
.cal-event:hover,.cal-event:focus-visible{background:color-mix(in srgb,var(--cal-color) 49%,#fff)}
.cal-event span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.cal-event .cal-time{font-weight:550;flex-shrink:0}.cal-event.cal-continues-from{border-left:0;border-radius:0 5px 5px 0;margin-left:0;padding-left:8px}.cal-event.cal-continues-to{margin-right:0;border-radius:5px 0 0 5px}.cal-event.cal-continues-from.cal-continues-to{border-radius:0}
.cal-more{justify-self:center;z-index:1;min-height:23px;font-weight:700;font-size:11px}
.cal-event:focus-visible,.cal-more:focus-visible,.cal-date:focus-visible,.cal-mini:focus-visible{outline:2px solid var(--blue);outline-offset:1px}
.cal-tip{font-size:12px;margin:8px 3px 0}.cal-agenda-row{border-left:3px solid var(--cal-color);padding-left:10px}
.cal-year{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,185px),1fr));gap:11px}
.cal-mini{padding:10px 8px;display:flex;flex-direction:column;gap:6px;text-align:left;min-width:0}.cal-mini:hover{background:#fff}
.cal-mini-head{display:flex;align-items:center;justify-content:space-between;gap:5px;padding-inline:4px;min-height:24px}.cal-mini-grid{width:100%;text-align:center;row-gap:2px}
.cal-mini-label{color:var(--sub);font-size:9px;font-weight:650}.cal-mini-day{font-size:11px;min-height:23px;line-height:16px}
.cal-mini-today{background:#e1ebff;border-radius:6px;font-weight:700}.cal-mini-dots{display:flex;gap:1px;justify-content:center;min-height:4px}.cal-mini-dots i{width:3px;height:3px}.cal-mini-dots i.cal-mini-event{width:6px;height:2px;border-radius:0;border-bottom:1px dashed var(--cal-color);background:transparent}
@media (max-width:650px){.cal-toolbar{align-items:flex-start}.cal-grid{border-radius:11px}.cal-week-row{min-height:89px;grid-template-rows:30px repeat(var(--cal-lanes),21px) 21px}.cal-event{font-size:10px;margin:1px;padding:2px 3px;border-left-width:2px;height:18px}.cal-event .cal-time{display:none}.cal-cell{padding:2px}.cal-date{min-width:25px;min-height:24px}.cal-year{grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}}
 `;
 document.head.append(style);
 const mq=matchMedia('(max-width: 650px)');
 mq.addEventListener?.('change',()=>{if(page==='week'&&mode==='month'&&!modal.open)render()});
 document.addEventListener('click',event=>{
  const b=event.target.closest('[data-cal-mode],[data-cal-step],[data-cal-today],[data-cal-day],[data-cal-month]');
  if(!b||page!=='week')return;
  if(b.dataset.calDay){dayDetail(b.dataset.calDay);return}
  if(b.dataset.calMode){mode=b.dataset.calMode;render();q('[data-cal-mode="'+mode+'"]')?.focus();return}
  if(b.dataset.calStep){const n=Number(b.dataset.calStep);move(n);render();q('[data-cal-step="'+n+'"]')?.focus();return}
  if(b.hasAttribute('data-cal-today')){anchor='';render();q('[data-cal-today]')?.focus();return}
  if(b.dataset.calMonth){mode='month';anchor=b.dataset.calMonth;render();q('[data-cal-mode="month"]')?.focus()}
 });
 window.ZadachnikCalendar=Object.freeze({render:renderCalendar});
 if(page==='week')render();
})();
