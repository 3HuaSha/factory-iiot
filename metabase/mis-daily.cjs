'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {chromium}=require(path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
const site='http://vhcmis.viva.local',root=path.join(os.homedir(),'Documents/Codex/VHCMIS-local');
const prod='/Production/ChangeLineStatusExcelReport.aspx',reports='/Reports/Reports2.aspx',wh='/Production/TubePalletProdToWhse.aspx',quality='/QC/QCInspection.aspx';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const log=t=>console.log(t);
function ensure(ok,why){if(!ok){const e=new Error(why);e.safe=true;throw e}}
const at=(p,url)=>{const u=new URL(p.url());return u.origin===site&&u.pathname.toLowerCase()===url.toLowerCase()};
async function visit(page,url){
 ensure([prod,reports,wh,quality,'/Login.aspx'].includes(url),'ROUTE');
 await page.goto(site+url,{waitUntil:'domcontentloaded',timeout:90000});
 ensure(at(page,url)&&!(await page.locator('input[type=password]').count()),'PAGE_OR_SESSION_CHANGED');
}
async function signin(page){
 await page.goto(site+'/Login.aspx',{waitUntil:'domcontentloaded',timeout:90000});
 if(at(page,'/Login.aspx')){
  log('LOGIN_PAGE');
  ensure(await page.locator('#MainContent_btnLogIn').isVisible(),'LOGIN_PAGE_UNAVAILABLE');
  const data=fs.readFileSync(0,'utf8').trim();
  if(data){
   const cred=JSON.parse(data);
   const login=page.locator('#MainContent_btnLogIn');
   const dest=await login.evaluate(el=>new URL(el.getAttribute('formaction')||el.form.action,location.href).href);
   ensure(new URL(dest).origin===site&&new URL(dest).pathname.toLowerCase()==='/login.aspx','WRONG_LOGIN_FORM');
   ensure(await page.locator('#txtPwd[type=password]').isVisible()&&!!cred.username&&!!cred.password,'LOGIN_FORM_CHANGED');
   log('LOGIN_FORM_READY');
   await page.locator('#txtUserName').fill(cred.username);
   if(/__doPostBack/.test(await page.locator('#txtUserName').getAttribute('onchange')||'')){
    await Promise.all([page.waitForNavigation({waitUntil:'domcontentloaded',timeout:40000}),page.locator('#txtUserName').press('Tab')]);
    log('USERNAME_REFRESHED');
   }
   ensure(at(page,'/Login.aspx')&&await page.locator('#txtUserName').inputValue()===cred.username,'WRONG_LOGIN_PAGE');
   ensure(await login.evaluate(el=>new URL(el.getAttribute('formaction')||el.form.action,location.href).href)===dest,'LOGIN_ACTION_CHANGED');
   ensure(await page.locator('#txtPwd[type=password]').isVisible(),'LOGIN_FORM_CHANGED');
   await page.locator('#txtPwd').fill(cred.password);
   await login.click({timeout:18000});
   await page.waitForURL(u=>u.origin===site&&!/login|logout|redirect/i.test(u.pathname),{waitUntil:'domcontentloaded',timeout:35000}).catch(()=>{});
   ensure(!at(page,'/Login.aspx'),'LOGIN_FAILED_NO_RETRY');
  }else{ensure(false,'MISSING_WINDOWS_LOGIN')}
 }
 ensure(new URL(page.url()).origin===site&&!(await page.locator('input[type=password]').count()),'CHECK_LOGIN');
 log('LOGIN_OK');
}
async function openBrowser(manual,fn){
 const ctx=await chromium.launchPersistentContext('',{channel:'chrome',headless:!manual,acceptDownloads:true,viewport:manual?null:{width:1320,height:960},args:['--disable-sync','--no-first-run','--disable-background-networking','--disable-features=PasswordManagerOnboarding,PasswordLeakDetection']});
 try{
  await ctx.route('**/*',r=>r.request().url().startsWith(site+'/')?r.continue():r.abort());
  const page=ctx.pages()[0]||await ctx.newPage();
  page.setDefaultTimeout(45000);
  await signin(page);
  await fn(page);
 }finally{await ctx.close().catch(()=>{})}
}
function failed(e){log('STOP '+(e.safe?e.message:e.name==='TimeoutError'?'TIMEOUT_NO_RETRY':'CHECK_WINDOW_OR_NETWORK'));process.exitCode=1}

const day=process.argv[2];
ensure(/^\d{4}-\d\d-\d\d$/.test(day)&&new Date(day).toISOString().slice(0,10)===day,'BAD_DAY');
const last=process.argv[3]||day;
ensure(/^\d{4}-\d\d-\d\d$/.test(last)&&new Date(last).toISOString().slice(0,10)===last&&day<=last&&Date.parse(last)-Date.parse(day)<=7*86400000,'BAD_RANGE');
const stampOf=x=>x.slice(5,7)+'/'+x.slice(8)+'/'+x.slice(0,4);
const stamp=stampOf(day),through=stampOf(last);
const history=!!process.argv[3];
const folder=last===day?path.join(root,'daily',day):path.join(root,'history',day+'_'+last);
const M='MainContent_MainContent_',Q='QuickSearch_QuickSearch_';
const jobs=[
 ['tube',prod,M+'BtnDailyProduction','Production','Daily Tube Production'],
 ['cap_meter',prod,M+'BtnDailyCapProductionByMeter','CapProductionByMeter','Daily Cap Production By Meter'],
 ['cap_pack',prod,M+'BtnDailyCapProduction','CapProduction','Daily Cap Production'],
 ['jobs',prod,M+'BtnActiveJobsSummary',null,'Active Jobs Summary'],
 ['schedule',reports,'MasterSchedule_ButtonNewVersion',null,'Tube Master Schedule'],
 ['fg',reports,'btn_FinishedGoodsInventoryReport',null,'Finished Goods Inventory Report(Tube)','CheckBoxListFinishedGoods_'],
 ['finished',reports,'btn_FinishedInventoryDateRange','MonthylyFinishedInventory','Finished Tube Inventory','Type_CheckBoxList_'],
 ['shipped',reports,'btn_ShippedInventoryDateRange','MonthylyShippedInventory','TubeAll Shipped Inventory','Type_CheckBoxList1_'],
 ['available',reports,'btn_TubeInventoryDateRange','MonthylyTubeInventory','Tube Inventory'],
 ['cancel',reports,M+'GenerateButtonCancelPalletReport','CancelPallet','Cancel Pallet'],
 ['customer_pallet',reports,'CustomerInOutInventorySummary','L','Customer In Out Summary'],
 ['shipping_plan',reports,'GenerateButton','','Tube Shipping Schedule'],
 ['scan',wh,Q+'SearchExportBtn','','Tube Pallet ProdToWhse'],
 ['qc',quality,Q+'btnExportExcel','','QC Inspection Summary']
];
function valid(job,n){
 const [kind,,,part,label]=job;
 if(path.basename(n)!==n||/[<>:"/\\|?*\x00-\x1f]/.test(n)||!n.endsWith('.xlsx')||!n.startsWith(label))return false;
 if(part!==null){
  const d=stamp.replaceAll('/','-');
  if(!n.includes(d+' To '+through.replaceAll('/','-')))return false;
 }
 if(kind==='scan'&&!/Shift-ALL/i.test(n))return false;
 if(kind==='schedule'&&!/With Total/i.test(n))return false;
 return true;
}
async function download(page,btn){
 const ctx=page.context();
 let cleanup=[];
 function listen(o,n,f){o.on(n,f);cleanup.push(()=>o.off(n,f))}
 try{
  return await new Promise((resolve,reject)=>{
   function stop(msg){const err=new Error(msg);err.safe=true;reject(err)}
   const t=setTimeout(()=>stop('TIMEOUT_NO_RETRY'),180000);
   cleanup.push(()=>clearTimeout(t));
   const hook=p=>{
    listen(p,'download',resolve);
    listen(p,'dialog',d=>{d.dismiss().catch(()=>{});stop(/no (record|data|result)/i.test(d.message())?'NO_DATA_NOTICE':'SITE_NOTICE')});
    listen(p,'framenavigated',f=>{if(f===p.mainFrame()&&at(p,'/Login.aspx'))stop('SESSION_ENDED')});
    listen(p,'response',r=>{
     if(r.request().isNavigationRequest()&&r.url().startsWith(site+'/'))log('EXPORT_RESPONSE '+r.status()+' '+(r.headers()['content-disposition']?'ATTACHMENT':'PAGE'));
    });
   };
   hook(page);listen(ctx,'page',hook);
   btn.evaluate(b=>{
    if(!['submit','button'].includes(b.type)||b.disabled||!b.offsetWidth)throw new Error('Button unavailable');
    b.scrollIntoView({block:'center',inline:'center'});
    b.click();
   }).catch(reject);
  });
 }finally{for(const f of cleanup)f()}
}
async function runJob(page,job){
 const [kind,url,id,part,label,group]=job;
 if(!at(page,url))await visit(page,url);
 const btn=page.locator('#'+id);
 ensure(await btn.isVisible()&&await btn.isEnabled(),'BUTTON_CHANGED');
 if(kind==='shipping_plan'){
  const ship=await btn.evaluate(el=>{
   let p=el;
   for(let i=0;i<8&&p;i++,p=p.parentElement){
    if(/shipping schedule/i.test(p.innerText||''))return true;
   }
   return false;
  });
  ensure(ship,'CHECK_SHIPPING_LABEL');
 }
 if(group){
  const boxes=page.locator('input[type=checkbox][id^="'+M+group+'"]');
  const count=await boxes.count();let selected=0;
  for(let i=0;i<count;i++){
   const b=boxes.nth(i);
   const want=await b.evaluate(e=>/^Tube( All)?$/i.test(e.labels?.[0]?.innerText.trim()||''));
   if(want)selected++;
   if(await b.isChecked()!==want)await b.setChecked(want);
  }
  ensure(selected===1&&await page.locator('input[id^="'+M+group+'"]:checked').count()===1,'TUBE_SELECTION');
 }
 if(kind==='scan')await page.locator('#'+Q+'ddlShift').selectOption({label:'ALL'});
 if(kind==='qc')await page.locator('#'+Q+'chkToday').uncheck();
 if(part!==null){
  const pre='#'+(url===wh||url===quality?Q:M)+'txt'+part;
  const a=page.locator(pre+'StartDate'),z=page.locator(pre+'EndDate');
  ensure(await a.isVisible()&&await z.isVisible(),'DATE_CONTROL');
  await a.fill(stamp);await z.fill(through);await z.press('Tab');
  ensure(await a.inputValue()===stamp&&await z.inputValue()===through,'DATE_REJECTED');
 }
 ensure(at(page,url),'PAGE_OR_SESSION_CHANGED');
 log('EXPORT '+kind);
 const dl=await download(page,btn);
 const file=dl.suggestedFilename();
 ensure(dl.url().startsWith(site+'/')&&valid(job,file),'FILE_OR_DATE_UNEXPECTED');
 const directory=path.join(folder,kind),dst=path.join(directory,file);
 fs.mkdirSync(directory,{recursive:true});
 ensure(!fs.existsSync(dst),'EXISTS');
 const tmp=dst+'.'+process.pid+'.part';
 await dl.saveAs(tmp);
 const fd=fs.openSync(tmp,'r'),sig=Buffer.alloc(4);
 try{fs.readSync(fd,sig,0,4,0)}finally{fs.closeSync(fd)}
 ensure(sig.toString('hex')==='504b0304','INVALID_XLSX');
 fs.renameSync(tmp,dst);log('SAVED '+kind);
}
async function execute(){
 const selected=history?jobs.filter(j=>j[3]!==null):jobs;
 const pending=selected.filter(j=>{
  const dir=path.join(folder,j[0]);
  return !(fs.existsSync(dir)&&fs.readdirSync(dir).some(f=>valid(j,f)));
 });
 log('PENDING '+pending.length+' OF '+selected.length);
 if(!pending.length)return;
 await openBrowser(false,async page=>{
  for(const [i,job] of pending.entries()){
   if(i)await sleep(31000);
   try{await runJob(page,job)}
   catch(e){
    log('INCOMPLETE '+job[0]+' '+(e.safe?e.message:e.name==='TimeoutError'?'TIMEOUT':'CHECK_EXPORT'));
    process.exitCode=1;
    if(!e.safe||!['FILE_OR_DATE_UNEXPECTED','SITE_NOTICE','NO_DATA_NOTICE','CHECK_SHIPPING_LABEL','BUTTON_CHANGED','DATE_CONTROL','DATE_REJECTED','TUBE_SELECTION'].includes(e.message))throw e;
   }
  }
 });
}
execute().catch(failed);

