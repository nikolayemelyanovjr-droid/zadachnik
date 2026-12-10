'use strict';
const base=new URL(self.registration.scope);
const prefix='zadachnik-mobile-';
const cacheName=prefix+'2026-12-10-12';
const shell=['./','./index.html','./icon.svg','./manifest.webmanifest','./app-192.png','./app-512.png','./app-maskable-512.png','./mobile.js','./calendar.js','./supabase-v2.120.0.js','./sync-app.mjs?v=2026-12-10-12','./sync-merge.mjs','./sync-config.mjs'];
const assets=new Set(shell.map(path=>new URL(path,base).href));
self.addEventListener('install',event=>event.waitUntil(caches.open(cacheName).then(cache=>cache.addAll(shell.map(path=>new Request(new URL(path,base),{cache:'reload'})))).then(()=>self.skipWaiting())));
self.addEventListener('activate',event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k.startsWith(prefix)&&k!==cacheName).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',event=>{
 const req=event.request, url=new URL(req.url);
 if(req.method!=='GET'||url.origin!==base.origin||!url.pathname.startsWith(base.pathname))return;
 const hasShellPath=url.pathname===base.pathname||url.pathname===new URL('./index.html',base).pathname;
 if(req.mode==='navigate'&&hasShellPath){
  event.respondWith((async()=>{
   try{
    const live=await fetch(req);
    return live;
   }catch{
    return (await caches.open(cacheName)).match(new URL('./',base).href);
   }
  })());
 }else if(assets.has(url.href)){
  event.respondWith(caches.open(cacheName).then(async cache=>(await cache.match(req))||fetch(req)));
 }
});
