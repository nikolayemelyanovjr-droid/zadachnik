// The adapter below works with JSON records (all records known to the account).
// Every server response contains a revision, including deleted records (tombstones).
const key=x=>x.kind+':'+x.id;
function canonical(x){
 if(x===undefined)return '_';
 if(x===null||typeof x!=='object')return JSON.stringify(x);
 if(Array.isArray(x))return '['+x.map(canonical).join(',')+']';
 return '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}';
}
export const same=(x,y)=>canonical(x)===canonical(y);
const payload=x=>x&&!x.deleted?x.payload:undefined;
export function getSyncPlan({local=[],remote=[],base=[]}){
 const index=items=>new Map(items.map(x=>[key(x),x]));
 const l=index(local), r=index(remote), b=index(base);
 const clean=[], writes=[], conflicts=[];
 for(const k of new Set([...l.keys(),...r.keys(),...b.keys()])){
  const here=payload(l.get(k)), there=payload(r.get(k)), before=payload(b.get(k));
  const row=r.get(k)||l.get(k)||b.get(k);
  if(same(here,there)){if(there!==undefined)clean.push({...row,payload:there});continue}
  // A local record not on the cloud is never discarded during first import.
  // A remote tombstone from a different device is not blindly resurrected.
  if(!b.has(k)&&r.get(k)?.deleted&&here!==undefined){
   conflicts.push({kind:row.kind,id:row.id,local:here,remote:undefined});continue;
  }
  if(same(here,before)){if(there!==undefined)clean.push({...row,payload:there});continue}
  if(same(there,before)){
   const deleted=here===undefined;
   writes.push({kind:row.kind,id:row.id,expected:r.get(k)?.revision??0,deleted,payload:deleted?null:here});
   if(!deleted)clean.push({...row,payload:here,deleted:false});
   continue;
  }
  conflicts.push({kind:row.kind,id:row.id,local:here,remote:there});
 }
 return {clean,writes,conflicts};
}
