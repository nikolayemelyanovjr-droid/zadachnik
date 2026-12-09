'use strict';
(()=>{
 const button=document.querySelector('[data-install-app]');
 if(!button)return;
 let installPrompt=null;
 const standalone=()=>window.matchMedia('(display-mode: standalone)').matches||window.navigator.standalone===true;
 const assign=()=>{button.hidden=standalone()};
 const guidance=()=>{
  const apple=/iPhone|iPad|iPod/.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
  show('Установить «Задачник»','Приложение на главный экран',
   apple?'<p>Откройте эту страницу в Safari. Нажмите «Поделиться», затем «На экран Домой» → «Добавить».</p>':
   '<p>На Android откройте эту страницу в Chrome. В меню ⋮ нажмите «Установить приложение» или «Добавить на главный экран».</p>'+
   '<p>На компьютере можно продолжать работу по этому же адресу.</p>');
 };
 addEventListener('beforeinstallprompt',event=>{event.preventDefault();installPrompt=event;assign()});
 addEventListener('appinstalled',()=>{installPrompt=null;button.hidden=true});
 button.addEventListener('click',async ()=>{
  if(!installPrompt){guidance();return}
  const choice=installPrompt;installPrompt=null;
  try{await choice.prompt();if((await choice.userChoice)?.outcome==='accepted')button.hidden=true}catch{guidance()}
 });
 assign();
 if(window.isSecureContext&&/^https?:$/.test(location.protocol)&&navigator.serviceWorker){
  navigator.serviceWorker.register('./sw.js',{scope:'./',updateViaCache:'none'}).catch(()=>{});
 }
})();
