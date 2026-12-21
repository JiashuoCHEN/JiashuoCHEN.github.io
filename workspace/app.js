"use strict";
const $ = id => document.getElementById(id);
const states = {pending:"待审核",accepted:"已选出",rejected:"已筛掉",hold:"待讨论"};
const reasons = ["类别重复","同款或近似资产","几何或纹理质量","辐射或距离异常","其他"];
const config = window.RESEARCH_CONFIG || {};
const configured = /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(config.url || "") && /^sb_publishable_/.test(config.publishableKey || "");
const realProjectId="fa4076e6-ecaa-41dc-be04-830b8011bdbd";
let realReview=null,realRoles=new Map();
// Institutional usernames or complete email addresses; the server authorizes exact identities.
const accountSuffix = "@westlake.edu.cn";
function accountEmail(value) {
  const name = String(value).trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9._+-]{0,63}@(westlake\.edu\.cn|gmail\.com)$/.test(name)) return name;
  if (!/^[a-z0-9][a-z0-9_-]{2,31}$/.test(name)) throw Error("用户名格式无效");
  return name + accountSuffix;
}
function accountName(email) {
  const value = String(email || "");
  return value.endsWith(accountSuffix) ? value.slice(0, -accountSuffix.length) : value;
}
const types = new Set(["image/png","image/jpeg","image/webp"]);
let assets = [], current = null, history = [], saved = new Map(), filter = "pending", session = null, projectRoles = new Map(), view = "review", busy = false, imageEpoch = 0, chatEpoch = 0, thread = null, chatBusy = false;
let inviteToken=null, activationSession=null, pollBusy=false, lastThreadSignature="", threadList=[], chatRows=[], olderAvailable=false, chatLoading=false, importBusy=false;
let reviewBatches=[], activeBatch="legacy", localBatchFiles=new Map(), pairSource="", lastPairPoll=0;
let tipScreenFilter="round",tipScreen=null,tipNavigationTouched=false,tipZoomAsset=null;
const tipRecommendations={
  candidate:"建议优先复核",
  hold_repeat:"建议剔除 · 疑似重复",
  hold_smooth:"建议暂缓 · 纹理偏弱",
  hold_quality:"建议暂缓 · 质量待核",
  unscreened:"待初筛"
};
const REVIEW_BRIDGE="http://127.0.0.1:18773";
let reviewSyncBusy=false,reviewSyncSignature="",reviewSyncStatus="尚未连接本地同步桥";
let cloudPublishBusy=false;
let reviewPacks=new Map(),packCache=new Map(),assetRefreshBusy=false;
const tipPacks=new Map();
let partialCatalog=false,lastFullLoad=0;
let queuedReviews=new Map(),queueConflicts=new Map(),queueFlushing=false,queueRetryAt=0;
const PRELOAD_COUNT=20,PRELOAD_CONCURRENCY=6;
const reviewQueuePrefix=()=>session?"research.review.v2."+session.user.id+".":"";
function restoreReviewQueue(){
  queuedReviews=new Map();queueConflicts=new Map();
  if(!session||typeof localStorage==="undefined")return;
  const prefix=reviewQueuePrefix();
  try{
    for(let i=0;i<localStorage.length;i++){
      const k=localStorage.key(i);if(!k?.startsWith(prefix))continue;
      const item=JSON.parse(localStorage.getItem(k));
      if(!item?.request_id||k!==prefix+item.request_id||!item.asset_id)continue;
      (item.conflict?queueConflicts:queuedReviews).set(item.request_id,item);
    }
    queuedReviews=new Map([...queuedReviews.entries()].sort(([,a],[,b])=>a.revision-b.revision||String(a.time).localeCompare(String(b.time))));
  }catch(e){message("本地审核队列读取失败，请勿清空浏览器存储。");}
}
function storeReview(op){
  if(!session||typeof localStorage==="undefined")throw Error("浏览器无法持久化审核记录");
  localStorage.setItem(reviewQueuePrefix()+op.request_id,JSON.stringify(op));
  (op.conflict?queueConflicts:queuedReviews).set(op.request_id,op);
}
function removeReview(op){
  localStorage.removeItem(reviewQueuePrefix()+op.request_id);
  queuedReviews.delete(op.request_id);queueConflicts.delete(op.request_id);
}
const reviewFields=["status","revision","reason","note","reviewed_at"];
function updateServerReview(a,r){
  if(!a||!r||a.id!==r.id)return;
  if(a._server&&Number(r.revision)<Number(a._server.revision))return;
  a._server=Object.fromEntries(reviewFields.map(k=>[k,r[k]]));
}
function overlayReviews(){
  const byAsset=new Map(assets.map(a=>[a.id,a]));
  for(const a of assets)if(a._server)Object.assign(a,a._server);
  for(const op of queuedReviews.values()){
    const a=byAsset.get(op.asset_id);
    if(a)Object.assign(a,{status:op.status,revision:op.revision+1,reason:op.reason,note:op.note,reviewed_at:op.time});
  }
}
function updateQueueStatus(){
  const n=queuedReviews.size,c=queueConflicts.size;
  $("queueStatus").textContent=!session?"":c?("同步冲突 "+c+" 条 · 待同步 "+n+" 条"):(n?"待同步 "+n+" 条 · 已保存在本机":"审核记录已同步");
  $("queueStatus").dataset.state=c?"conflict":n?"pending":"saved";
  $("reviewConflicts").hidden=!session||!c;
  $("reviewConflicts").textContent="查看同步冲突 ("+c+")";
}
function enqueueReview(a,status,reason,note){
  if(!a._server)updateServerReview(a,a);
  const previous=[...queuedReviews.values()].filter(x=>x.asset_id===a.id).at(-1);
  const op={request_id:crypto.randomUUID(),asset_id:a.id,revision:Number(a.revision),
    status,reason:reason||"",note:note||"",time:new Date().toISOString(),depends_on:previous?.request_id||null};
  storeReview(op);Object.assign(a,{status,revision:op.revision+1,reason:op.reason,note:op.note,reviewed_at:op.time});
  return op;
}
async function flushReviewQueue(){
  if(!session||!queuedReviews.size||queueFlushing||Date.now()<queueRetryAt)return;
  queueFlushing=true;const active=session;
  const work=async()=>{
    restoreReviewQueue();overlayReviews();
    const chosen=[],used=new Set();
    for(const op of queuedReviews.values()){
      if(used.has(op.asset_id)||op.depends_on&&queuedReviews.has(op.depends_on))continue;
      if(chosen.length>=32)break;
      chosen.push(op);used.add(op.asset_id);
    }
    if(!chosen.length)return;
    try{
      const result=await api("/rest/v1/rpc/workspace_commit_review_queue",{method:"POST",signal:AbortSignal.timeout(45000),
        body:JSON.stringify({p_ops:chosen.map(({time,conflict,...op})=>op)})});
      if(session!==active)return;
      if(!Array.isArray(result)||result.length!==chosen.length||chosen.some((o,i)=>result[i]?.request_id!==o.request_id||!["saved","conflict","denied"].includes(result[i]?.outcome)))throw Error("审核确认不完整");
      for(let i=0;i<chosen.length;i++){
        const op=chosen[i],r=result[i],a=assets.find(x=>x.id===op.asset_id);
        if(r.row)updateServerReview(a,r.row);
        if(r.outcome==="saved"){removeReview(op);}
        else{
          storeReview({...op,conflict:true,outcome:r.outcome,server_status:r.row?.status||null});
          queuedReviews.delete(op.request_id);
          history=history.filter(x=>x.id!==op.asset_id);
          message("审核冲突：已保留本地判断，但未覆盖服务器记录。请在设置中核对。");
        }
      }
      restoreReviewQueue();overlayReviews();queueRetryAt=0;render();
    }catch(e){queueRetryAt=Date.now()+2500;message("审核记录已在本机保存，网络同步暂未成功，将重试。");updateQueueStatus();}
  };
  try{
    if(typeof navigator!=="undefined"&&navigator.locks)await navigator.locks.request("research-review-sync-"+active.user.id,{ifAvailable:true},async lock=>{if(lock&&session===active)await work();});
    else await work();
  }finally{queueFlushing=false;}
}
function showReviewConflicts(){
  if(!session||!queueConflicts.size)return;
  const op=queueConflicts.values().next().value,a=assets.find(x=>x.id===op.asset_id);
  if(!a){
    if(confirm("该场景已不可访问。本机保留的判断为「"+states[op.status]+"」。关闭这条冲突记录？")){
      removeReview(op);render();
    }
    return;
  }
  switchView("review");activeBatch=queueFor(a);pairSource="";tipScreenFilter="all";tipNavigationTouched=true;history=[];filter="all";$("filter").value=filter;current=a.id;renderBatchSelector();render();
  if(confirm("同步冲突："+a.name+"\n本地判断："+states[op.status]+"\n服务器当前："+states[a._server?.status||a.status]+"\n确定：保留服务器结果并清除此冲突；取消：回到该场景重新判断。")){
    removeReview(op);render();
  }
}
function clearAssetConflicts(assetId){
  for(const op of queueConflicts.values())if(op.asset_id===assetId)removeReview(op);
}
const selected = () => assets.find(a=>a.id===current);
// Each private pair project has a separate queue. Only use paths returned by the authenticated asset API.
const isPair = a => !!a?.project_id&&!a.review_batch_id&&a.preview_path?.startsWith(a.project_id+"/tip/");
const queueFor = a => a.review_batch_id?"queue":isPair(a)?"pairs/"+a.project_id:"legacy";
const pairMode = () => activeBatch.startsWith("pairs/");
const tipProject = () => session&&pairMode()&&projectRoles.has(activeBatch.slice(6))?activeBatch.slice(6):null;
function tipScreenRow(a){
  if(!isPair(a)||!tipScreen||tipScreen.project!==a.project_id)return;
  const row=tipScreen.rows.get(a.id);
  if(row&&a.preview_sha256&&row.source_preview_sha256===a.preview_sha256)return row;
}
const tipRecommendation = a => tipScreenRow(a)?.recommendation||"unscreened";
const sourceFor = a => a.external_id?.split(":",1)[0]||"其他";
const batchAssets = (allSources=false) => assets.filter(a=>
  (a.review_batch_id===activeBatch||queueFor(a)===activeBatch)&&
  (allSources||!pairMode()||!pairSource||sourceFor(a)===pairSource));
const tipRoundActive = () => filter==="pending"&&tipScreenFilter==="round"&&tipScreen?.rows.size>0&&tipScreen.project===tipProject()&&batchAssets(true).some(tipScreenRow);
const selectedBatch = () => reviewBatches.find(b=>b.id===activeBatch);
const autoPreview = a => !!a?.review_batch_id && /^stereo3000_batch_\d{3}$/.test(reviewBatches.find(b=>b.id===a.review_batch_id)?.batch_key||"");
const localBridgeAllowed = () => window.location?.origin==="https://jiashuochen.github.io";
const hasOwnerRole = () => [...projectRoles.values()].includes("owner");
const canUseBridge = a => autoPreview(a)&&localBridgeAllowed()&&projectRoles.get(a.project_id)==="owner";
const packReady = a => !!a?.review_batch_id&&reviewPacks.has(a.review_batch_id);
const oldCopyReady = a => !!a?.review_copy_ready_at&&!!a.review_copy_sha256;
const cloudReady = a => isPair(a)||packReady(a)||oldCopyReady(a);
const canLoadPreview = a => !session||!a.review_batch_id||cloudReady(a)||localBatchFiles.has(a.review_batch_id)||canUseBridge(a);
const visible = () => {
  const rows=batchAssets().filter(a=>filter==="all" || a.status===filter || (filter==="pending"&&a.status==="hold"));
  if(pairMode()){
    if(tipScreenFilter==="all")return rows;
    if(tipScreenFilter==="round")return tipRoundActive()?rows.filter(a=>tipRecommendation(a)==="candidate"):rows;
    return rows.filter(a=>tipRecommendation(a)===tipScreenFilter);
  }
  if(session&&filter==="pending"&&activeBatch!=="legacy"&&!pairMode()){
    const ready=rows.filter(a=>cloudReady(a)||localBatchFiles.has(a.review_batch_id));
    const rest=rows.filter(a=>!cloudReady(a)&&!localBatchFiles.has(a.review_batch_id));
    return [...ready,...rest];
  }
  return rows;
};
const message = text => { $("notice").textContent = text; };
const validStatus = s => Object.hasOwn(states,s);
const canReview = a => !session || (!reviewBatches.find(b=>b.id===a?.review_batch_id)?.finalized_at&&["owner","reviewer"].includes(projectRoles.get(a?.project_id)));
function label(text, cls) { const x=document.createElement("span"); x.textContent=text; if(cls)x.className=cls; return x; }
function chooseInitialFilter(){
  const rows=batchAssets();
  filter=activeBatch==="queue"?"pending":rows.some(a=>a.status==="pending"||a.status==="hold")?"pending":rows.some(a=>a.status==="accepted")?"accepted":"all";
  $("filter").value=filter;
}
function renderBatchSelector(initial=false){
  const control=$("reviewBatch");control.replaceChildren();
  const projects=[...new Set(assets.filter(isPair).map(queueFor))].sort();
  const options=projects.map(id=>({id,batch_key:"素材审核"+(projects.length>1?" · "+id.slice(6,14):"")}));
  if(reviewBatches.length)options.push({id:"queue",batch_key:"新候选 · 连续审核"});
  if(assets.some(a=>queueFor(a)==="legacy")||!options.length)options.push({id:"legacy",batch_key:"历史候选"});
  options.push(...reviewBatches);
  const requested=initial&&window.location?.hash==="#tip";
  if(requested||!options.some(b=>b.id===activeBatch)||(initial&&activeBatch==="legacy"&&reviewBatches.length)){
    if(requested||pairMode()||(!reviewBatches.length&&!options.some(b=>b.id==="legacy"))){
      activeBatch=projects.length===1?projects[0]:"pairs/";
    }else activeBatch=reviewBatches.length?"queue":"legacy";
    pairSource="";tipScreenFilter="round";tipNavigationTouched=false;current=null;history=[];
  }
  if(activeBatch==="pairs/"){
    if(projects.length===1)activeBatch=projects[0];
    else options.unshift({id:"pairs/",batch_key:projects.length?"请选择素材项目":"暂无已授权素材"});
  }
  for(const b of options){const opt=document.createElement("option");opt.value=b.id;opt.textContent=b.batch_key+(b.finalized_at?" · 已完成":"");control.append(opt);}
  control.value=activeBatch;control.hidden=!session||(!projects.length&&!reviewBatches.length&&!pairMode());
  const source=$("pairSource");source.replaceChildren();
  const sources=pairMode()?[...new Set(batchAssets(true).map(sourceFor))].sort():[];
  if(!sources.includes(pairSource))pairSource="";
  for(const key of ["",...sources]){const opt=document.createElement("option");opt.value=key;opt.textContent=key||"全部来源";source.append(opt);}
  source.hidden=!session||sources.length<2;source.value=pairSource;
  $("batchTools").hidden=!session||pairMode();
}
function setImageSource(image,url){
  if(!url)image.removeAttribute("src");
  else if(image.src!==url)image.src=url;
}
function tipReferenceFor(detail,a){
  return detail?.reference_key&&assets.find(x=>isPair(x)&&x.project_id===a.project_id&&x.id!==a.id&&x.external_id===detail.reference_key);
}
function tipScreenDescription(detail){
  if(!detail)return "";
  const reason=detail.reason||"";
  return detail.reference_key&&!reason.includes(detail.reference_key)?[reason,"对照 "+detail.reference_key].filter(Boolean).join(" · "):reason;
}
function supportTipReview(a,rows,index,length){
  const simulated=!!session&&pairMode();
  const hasPair=simulated&&!!a?.url;
  if(view==="review")$("title").textContent=simulated?"TIP 模拟数据审核":"Dataset Review";
  $("review-view").classList.toggle("tip-sim",simulated);
  $("acceptLabel").textContent=simulated?"人工通过":"Accept";
  $("rejectLabel").textContent=simulated?"人工排除":"Reject";
  $("pairHint").hidden=!simulated;
  $("tipPanels").hidden=!hasPair;
  setImageSource($("tipPassive"),hasPair?a.url:null);
  setImageSource($("tipTexture"),hasPair?a.url:null);
  $("tipNavigation").hidden=!simulated||!length;
  $("tipPrevious").disabled=busy||index<=0;
  $("tipNext").disabled=busy||index>=length-1;

  const screen=simulated&&tipScreen?.project===tipProject()?tipScreen:null;
  $("tipScreenToolbar").hidden=!simulated||!tipProject();
  $("tipScreenFilter").disabled=!!busy||!screen?.ready;
  $("tipScreenFilter").value=tipScreenFilter;
  const counts={candidate:0,hold_repeat:0,hold_smooth:0,hold_quality:0,unscreened:0};
  if(screen?.ready)for(const row of rows)if(row.status==="pending"||row.status==="hold")counts[tipRecommendation(row)]++;
  const summary=screen?.ready?[
    (screen.failed?"初筛更新暂未成功 · ":"")+(partialCatalog?"已载入待人工审核":"待人工审核"),counts.candidate+" 优先",counts.hold_repeat+" 疑似重复",
    counts.hold_smooth+" 纹理偏弱",counts.hold_quality+" 质量待核",counts.unscreened+" 待初筛"
  ].join(" · "):screen?.failed?"初筛建议暂不可用，仍可人工审核。":"正在读取初筛建议…";
  $("tipScreenSummary").textContent=summary+(tipRoundActive()?" · 本轮仅显示推荐候选":"");

  const recommendation=tipRecommendation(a),detail=tipScreenRow(a);
  const reference=detail&&tipReferenceFor(detail,a);
  $("tipScreenDetail").hidden=!screen?.ready||!a;
  $("tipScreenBadge").dataset.recommendation=recommendation;
  $("tipScreenBadge").textContent="初筛 · "+tipRecommendations[recommendation];
  $("tipScreenReason").textContent=tipScreenDescription(detail);
  $("tipScreenReference").hidden=!reference;
  $("tipScreenReference").disabled=busy;
}
function render() {
  if(view==="review")void loadTipScreen();
  const list = visible();
  if (!list.some(a=>a.id===current)) current=(list.find(canLoadPreview)||list[0])?.id || null;
  const a=selected(), batch=selectedBatch(), rows=batchAssets(),totals={pending:0,accepted:0,rejected:0,hold:0};
  for (const row of rows) totals[row.status]++;
  $("total").textContent=rows.length; $("pending").textContent=totals.pending+totals.hold;
  $("accepted").textContent=totals.accepted; $("rejected").textContent=totals.rejected;
  $("reviewedCount").textContent=partialCatalog?"正在载入其余候选":(totals.accepted+totals.rejected)+" / "+rows.length;
  $("progress").max=rows.length || 1; $("progress").value=totals.accepted+totals.rejected;
  $("assetName").textContent=a?.name || "尚未载入候选图像";
  $("assetMeta").textContent=isPair(a)?[sourceFor(a),a.category].filter(Boolean).join(" · "):a?.review_batch_id?"左图 · Left Source-on　　右图 · Left GT Texture":a?.category || (a?"Preview figure":"PNG / JPEG / WebP");
  $("assetStatus").textContent=(isPair(a)?"人工 · ":"")+states[a?.status || "pending"]; $("assetStatus").dataset.status=a?.status || "pending";
  const index=list.findIndex(x=>x.id===current); $("position").textContent=(index+1)+" / "+list.length;
  supportTipReview(a,rows,index,list.length);
  $("export").disabled=partialCatalog||!rows.length||busy||!!queuedReviews.size||!!queueConflicts.size;
  $("finalBatch").disabled=!session||!batch||busy||projectRoles.get(batch.project_id)!=="owner"||totals.pending+totals.hold>0||!!queuedReviews.size||!!queueConflicts.size;
  updateQueueStatus();
  const allNew=assets.filter(x=>x.review_batch_id);
  const ready=allNew.filter(packReady).length;
  $("cloudCopyLoad").hidden=!session||!hasOwnerRole();
  $("cloudCopyLoad").disabled=cloudPublishBusy||busy||!allNew.length||ready===allNew.length;
  if(!cloudPublishBusy)$("cloudCopyStatus").textContent="已打包 "+ready+" / "+allNew.length+" 张 · 云端可审核 "+allNew.filter(cloudReady).length+" 张";
  $("batchStatus").textContent=activeBatch==="queue"?"新增候选 · "+rows.length+" 张 · 云端可用 "+rows.filter(cloudReady).length+" 张；最终清单可按批次冻结":batch?batch.batch_key+" · "+rows.length+" 张 · 云端可用 "+rows.filter(cloudReady).length+" 张"+(batch.finalized_at?" · 已冻结":""):"当前为历史候选图。";
  for(const b of document.querySelectorAll("[data-vote]")) b.disabled=!a?.url||busy||!canReview(a);
  const ordinaryPreview=a?.url&&!isPair(a)?a.url:null;
  $("preview").hidden=!ordinaryPreview; $("empty").hidden=!!a?.url;
  setImageSource($("preview"),ordinaryPreview);
  const waitingCloud=!!session&&!!a?.review_batch_id&&!cloudReady(a)&&!localBatchFiles.has(a.review_batch_id)&&!canUseBridge(a);
  const needsFiles=!!session&&!!a?.review_batch_id&&!cloudReady(a)&&!localBatchFiles.has(a.review_batch_id)&&(!canUseBridge(a)||a.failed);
  $("emptyLoad").hidden=busy||(!needsFiles&&(!!session||!!a));
  $("emptyLoad").textContent=needsFiles?"手动连接原图（备用）":configured?"成员登录":"选择本地图片";
  const roundEmpty=tipRoundActive()&&totals.pending+totals.hold>0;
  const narrowScreen=pairMode()&&tipScreenFilter!=="all"&&tipScreenFilter!=="round";
  $("emptyTitle").textContent=waitingCloud?"云端审核图尚未发布":needsFiles?"等待管理员发布审核图":(busy||partialCatalog)&&!a?"正在载入候选图像":a?(a.failed?"图片读取失败":cloudReady(a)?"正在载入共享审核图":"正在载入本地原图"):roundEmpty?"本轮暂无推荐候选":rows.length?(filter==="pending"&&!narrowScreen?"审核完成":"当前筛选范围为空"):(session?"等待新候选同步":"进入图像审核");
  $("emptyText").textContent=needsFiles?"管理员发布后将自动载入；如已有本地批次文件夹，也可手动连接。":a?(a.failed?"请在 Access & Settings 中刷新共享数据。":""):roundEmpty?"选择「全部建议」可查看其他待审核场景。":rows.length?(filter==="pending"&&!narrowScreen?"当前无待审核图片。新批次将自动加入队列。":"切换上方筛选范围。"):(session?"新候选到达后自动同步。":configured?"登录后自动载入共享图片；也可在设置中载入本地图。":"在设置中选择图片开始审核。");
  if(session&&a){
    const nearby=new Set(list.slice(Math.max(0,index-3),index+PRELOAD_COUNT+1).map(x=>x.id));
    if(tipZoomAsset)nearby.add(tipZoomAsset.id);
    // Retain a small cache of previous reviewed images for undo.
    for(const x of history.slice(-4))nearby.add(x.id);
    for(const x of assets)if(x.url&&!nearby.has(x.id)){URL.revokeObjectURL(x.url);delete x.url;delete x.decoded;}
    if(!needsFiles&&!a.url&&!a.loading&&!a.failed)void loadImage(a);
    prefetchReviewImages(list);
  }
}
function prefetchReviewImages(list=visible()){
  if(!session||view!=="review")return;
  const index=list.findIndex(x=>x.id===current);
  if(index<0)return;
  let capacity=PRELOAD_CONCURRENCY-assets.filter(x=>x.loading).length;
  const ahead=list.slice(index,index+PRELOAD_COUNT+1);
  const nearby=pairMode()?[...ahead.slice(0,4),...list.slice(Math.max(0,index-2),index).reverse(),...ahead.slice(4)]:ahead;
  for(const x of nearby){
    if(capacity<=0)break;
    if(canLoadPreview(x)&&!x.url&&!x.loading&&!x.failed){capacity--;void loadImage(x);}
  }
  // Several image decoders may share a single transfer. Warm the next pack too.
  if(pairMode()){
    const warming=new Set();
    for(const x of ahead){
      if(x.url||x.failed)continue;
      const key=tipPackKey(x);
      if(!key||warming.has(key))continue;
      warming.add(key);void fetchTipPack(x.project_id,key).catch(()=>{});
      if(warming.size===2)break;
    }
  }
}
async function api(path, options={}) {
  if(!configured) throw Error("后端未配置");
  const headers={apikey:config.publishableKey,...(session?{Authorization:"Bearer "+session.access_token}:{}),...options.headers};
  if(typeof options.body==="string") headers["Content-Type"]="application/json";
  const r=await fetch(config.url.replace(/\/$/,"")+path,{...options,headers,cache:"no-store"});
  if(!r.ok) throw Error("服务请求失败 ("+r.status+")");
  if(r.status===204 || r.headers.get("content-length")==="0") return null;
  const txt=await r.text(); return txt?JSON.parse(txt):null;
}
async function fetchReviewPack(batchId){
  const p=reviewPacks.get(batchId),b=reviewBatches.find(x=>x.id===batchId);
  if(!p||!b||!session)throw Error("两面板审核包未发布");
  const key=p.pack_sha256;
  if(packCache.has(key))return packCache.get(key);
  const token=session.access_token;
  const promise=(async()=>{
    const r=await fetch(config.url.replace(/\/$/,"")+"/storage/v1/object/authenticated/research-review-packs/"+p.project_id+"/"+batchId+"/pair-v1.bin",{headers:{apikey:config.publishableKey,Authorization:"Bearer "+token},cache:"no-store",signal:AbortSignal.timeout(45000)});
    if(!r.ok)throw Error("审核包读取失败 ("+r.status+")");
    const raw=await r.arrayBuffer();
    if(raw.byteLength!==Number(p.pack_bytes)||await hash(new Blob([raw]))!==key||raw.byteLength<5)throw Error("审核包 SHA-256 校验失败");
    const headerLen=new DataView(raw).getUint32(0,true),start=4+headerLen;
    if(start>=raw.byteLength||headerLen<2)throw Error("审核包头部错误");
    const h=JSON.parse(new TextDecoder().decode(new Uint8Array(raw,4,headerLen)));
    if(h.schema!=="t2exture-review-pair-v1"||h.batch_id!==batchId||h.manifest_sha256!==b.manifest_sha256||JSON.stringify(h.image_size)!=="[640,240]"||h.entries.length!==b.candidate_count)throw Error("审核包与批次不一致");
    let offset=0;const index=new Map();
    for(const e of h.entries){
      if(index.has(e.id)||e.offset!==offset||!Number.isInteger(e.length)||e.length<1||e.length>24000||start+offset+e.length>raw.byteLength)throw Error("审核包索引错误");
      index.set(e.id,e);offset+=e.length;
    }
    if(start+offset!==raw.byteLength)throw Error("审核包大小不一致");
    return {raw,start,index};
  })();
  packCache.set(key,promise);
  try{return await promise;}catch(e){packCache.delete(key);throw e;}
}
function tipPackKey(a){
  if(!isPair(a)||!/^[a-f0-9-]+$/.test(a.project_id))return null;
  return /^([a-f0-9]{64})\/[A-Za-z0-9._-]+\.webp$/.exec(a.preview_path.slice(a.project_id.length+5))?.[1]||null;
}
function fetchTipPack(project,key){
  const id=project+"/"+key;
  const cached=tipPacks.get(id);
  if(cached&&(!cached.retryAfter||cached.retryAfter>Date.now())){
    tipPacks.delete(id);tipPacks.set(id,cached);return cached.promise;
  }
  const owner=session,entry={};
  entry.promise=(async()=>{
    const url=config.url.replace(/\/$/,"")+"/storage/v1/object/authenticated/research-review-packs/"+project+"/tip/"+key+".bin";
    const response=await fetch(url,{headers:{apikey:config.publishableKey,Authorization:"Bearer "+owner.access_token},cache:"no-store",signal:AbortSignal.timeout(8000)});
    if(!response.ok||session!==owner)throw Error("小包不可用");
    const raw=await response.arrayBuffer();
    if(raw.byteLength<5||raw.byteLength>8388608||await hash(new Blob([raw]))!==key)throw Error("小包校验失败");
    const size=new DataView(raw).getUint32(0,true),start=4+size;
    if(size<2||size>65536||start>=raw.byteLength)throw Error("小包头部错误");
    const h=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(new Uint8Array(raw,4,size)));
    if(h.schema!=="tip-pairs-1"||h.project_id!==project||!Array.isArray(h.entries)||!h.entries.length||h.entries.length>24)throw Error("小包项目错误");
    const index=new Map();let offset=0;
    for(const item of h.entries){
      if(typeof item.id!=="string"||!item.id||index.has(item.id)||item.offset!==offset||
         !Number.isSafeInteger(item.length)||item.length<1||start+offset+item.length>raw.byteLength)throw Error("小包索引错误");
      index.set(item.id,item);offset+=item.length;
    }
    if(start+offset!==raw.byteLength)throw Error("小包长度错误");
    return {raw,start,index};
  })().catch(e=>{entry.retryAfter=Date.now()+30000;throw e;});
  tipPacks.set(id,entry);
  while(tipPacks.size>6)tipPacks.delete(tipPacks.keys().next().value);
  return entry.promise;
}
async function tipImage(a,key){
  const pack=await fetchTipPack(a.project_id,key),item=pack.index.get(a.external_id);
  if(!item||item.length!==Number(a.preview_bytes))throw Error("预览图长度错误");
  const blob=new Blob([new Uint8Array(pack.raw,pack.start+item.offset,item.length)],{type:"image/webp"});
  if(await hash(blob)!==a.preview_sha256)throw Error("预览图校验错误");
  return blob;
}
async function pairFromBlob(blob){
  const bitmap=await createImageBitmap(blob);
  try{
    if(bitmap.width===640&&bitmap.height===240)return blob;
    if(!((bitmap.width===2560&&bitmap.height===960)||(bitmap.width===1280&&bitmap.height===480)))throw Error("拼图尺寸不符合审核协议");
    const w=bitmap.width/4,h=bitmap.height/2;
    const canvas=document.createElement("canvas");canvas.width=640;canvas.height=240;
    const ctx=canvas.getContext("2d",{alpha:false});ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality="high";
    ctx.drawImage(bitmap,0,0,w,h,0,0,320,240);ctx.drawImage(bitmap,0,h,w,h,320,0,320,240);
    for(const quality of [0.72,0.55,0.4,0.25,0.12,0]){
      const copy=await new Promise((resolve,reject)=>canvas.toBlob(x=>x?resolve(x):reject(Error("审核图转换失败")),"image/webp",quality));
      if(copy.type==="image/webp"&&copy.size>0&&copy.size<=24000)return copy;
      if(copy.type!=="image/webp")return copy;
    }
    throw Error("生成的审核图超过 24 KB");
  }finally{bitmap.close();}
}
async function fetchAuthenticatedPreview(a,token,controller){
  const path=a.preview_path.split("/").map(encodeURIComponent).join("/");
  const deadline=AbortSignal.timeout(30000);
  const signal=controller?AbortSignal.any([deadline,controller.signal]):deadline;
  const r=await fetch(config.url.replace(/\/$/,"")+"/storage/v1/object/authenticated/research-previews/"+path,{headers:{apikey:config.publishableKey,Authorization:"Bearer "+token},cache:"no-store",signal});
  if(!r.ok)throw Error("预览图读取失败，请检查授权。");
  const blob=await r.blob();
  if(isPair(a)&&((a.preview_bytes&&Number(a.preview_bytes)!==blob.size)||(a.preview_sha256&&a.preview_sha256!==await hash(blob))))throw Error("审核图校验失败，请刷新候选列表。");
  return blob;
}
async function readTipPreview(a,key,token,valid){
  const controller=new AbortController();
  let timer,startDirect;
  const direct=new Promise((resolve,reject)=>{
    startDirect=()=>{
      if(!timer)return;
      clearTimeout(timer);timer=null;
      if(!valid()){reject(Error("预览请求已过期"));return;}
      fetchAuthenticatedPreview(a,token,controller).then(resolve,reject);
    };
    // Recheck selection so an outstanding preload can become the foreground read.
    const checkSelection=()=>{
      if(!valid()||current===a.id)startDirect();
      else timer=setTimeout(checkSelection,200);
    };
    timer=setTimeout(checkSelection,200);
  });
  const packed=tipImage(a,key).catch(error=>{
    if(timer)startDirect();
    throw error;
  });
  try{return await Promise.any([packed,direct]);}
  catch(error){throw error.errors?.[1]??error;}
  finally{clearTimeout(timer);controller.abort();}
}
async function loadImage(a) {
  const epoch=imageEpoch, token=session?.access_token, ticket=Symbol();
  a.loading=ticket;
  const valid=()=>epoch===imageEpoch&&session&&a.loading===ticket;
  try {
    let blob,usedPack=false;
    if(a.review_batch_id){
      const entry=localBatchFiles.get(a.review_batch_id)?.get(a.external_id);
      if(packReady(a)){
        const pack=await fetchReviewPack(a.review_batch_id),e=pack.index.get(a.id);
        if(!e||e.original_sha256!==a.preview_sha256)throw Error("审核图与原始场景不匹配");
        blob=new Blob([pack.raw.slice(pack.start+e.offset,pack.start+e.offset+e.length)],{type:"image/webp"});
        usedPack=true;
      }else if(oldCopyReady(a)){
        const r=await fetch(config.url.replace(/\/$/,"")+"/storage/v1/object/authenticated/research-review-copies/"+a.project_id+"/"+a.id+".webp",{headers:{apikey:config.publishableKey,Authorization:"Bearer "+token},cache:"no-store",signal:AbortSignal.timeout(20000)});
        if(!r.ok)throw Error("云端审核图读取失败 ("+r.status+")");
        blob=await r.blob();
        if(blob.type!=="image/webp"||blob.size!==Number(a.review_copy_bytes)||await hash(blob)!==a.review_copy_sha256)throw Error("云端审核图校验失败");
      }else if(entry){
        if(entry.sha256!==a.preview_sha256||entry.file.size!==Number(a.preview_bytes))throw Error("本地图片与已登记批次不一致");
        blob=entry.file;
      }else if(canUseBridge(a)){
        const r=await fetch(REVIEW_BRIDGE+"/preview/"+encodeURIComponent(a.external_id),{headers:{Authorization:"Bearer "+token},cache:"no-store",signal:AbortSignal.timeout(20000)});
        if(!r.ok)throw Error("本地预览暂不可用 ("+r.status+")");
        blob=await r.blob();
        if(blob.size!==Number(a.preview_bytes)||await hash(blob)!==a.preview_sha256)throw Error("同步原图校验不一致");
        await checkPreviewDimensions(blob);
      }else{return;}
    }else{
      const key=tipPackKey(a);
      blob=key?await readTipPreview(a,key,token,valid):await fetchAuthenticatedPreview(a,token);
      if(!valid())return;
    }
    if(!types.has(blob.type)&&!(a.review_batch_id&&blob.name?.endsWith(".png")))throw Error("图片格式不支持。");
    if(a.review_batch_id&&!usedPack)blob=await pairFromBlob(blob);
    if(!valid()) return;
    const list=visible(),at=list.findIndex(x=>x.id===current);
    if(tipZoomAsset!==a&&(at<0||!list.slice(Math.max(0,at-3),at+PRELOAD_COUNT+1).some(x=>x.id===a.id)))return;
    const url=URL.createObjectURL(blob);
    try{if(typeof Image!=="undefined"){const image=new Image();image.src=url;await image.decode();if(valid())a.decoded=image;}}catch(e){URL.revokeObjectURL(url);throw e;}
    if(!valid()){URL.revokeObjectURL(url);return;}
    a.url=url;if(current===a.id)render();
  } catch(e){if(valid()){a.failed=true;if(current===a.id)message(e.message);}} finally {if(valid()){a.loading=false;if(tipZoomAsset===a)updateTipZoom();if(current===a.id&&a.failed)render();else prefetchReviewImages();}}
}
function clearAssets(){imageEpoch++; tipPacks.clear();partialCatalog=false;if(tipZoomAsset)$("zoomDialog").close();for(const a of assets)if(a.url)URL.revokeObjectURL(a.url);assets=[];current=null;history=[];saved.clear();}
async function hash(f){const raw=await crypto.subtle.digest("SHA-256",await f.arrayBuffer());return [...new Uint8Array(raw)].map(n=>n.toString(16).padStart(2,"0")).join("");}
let pairPublishing=false;
let nextPairAttempt=0;
function batchesToPublish(){
  return reviewBatches.filter(b=>projectRoles.get(b.project_id)==="owner"&&!reviewPacks.has(b.id))
    .sort((x,y)=>x.batch_key.localeCompare(y.batch_key));
}
async function publishPairBatches(batches,getOriginal,owner){
  if(pairPublishing||!owner||session!==owner||!batches.length)return;
  pairPublishing=true;cloudPublishBusy=true;render();
  try{
    for(const batch of batches){
      if(session!==owner||reviewPacks.has(batch.id))continue;
      const rows=assets.filter(a=>a.review_batch_id===batch.id);
      $("cloudCopyStatus").textContent="正在发布两张子图 · "+batch.batch_key;
      const record=await publishBrowserPairBatch(batch,rows,getOriginal,owner);
      if(session!==owner)return;
      reviewPacks.set(batch.id,record);
      for(const a of rows)delete a.failed;
      render();
    }
    nextPairAttempt=0;
  }catch(e){
    nextPairAttempt=Date.now()+60000;
    message("两面板审核包暂未发布："+e.message+"。已有审核图仍可使用。");
  }finally{
    pairPublishing=false;cloudPublishBusy=false;render();
  }
}
async function publishReviewCopies(files){
  if(!session||cloudPublishBusy||busy)return;
  const batches=batchesToPublish();
  if(!batches.length){message("全部两面板审核包已发布。");return;}
  const originals=new Map();
  for(const f of files)if(/\.png$/i.test(f.name)){
    if(originals.has(f.name))throw Error("原图文件名重复，请选择单一 png 目录");
    originals.set(f.name,f);
  }
  const batchIDs=new Set(batches.map(b=>b.id));
  const missing=assets.filter(a=>batchIDs.has(a.review_batch_id)&&!originals.has(a.external_id+".png"));
  if(missing.length){message("还缺 "+missing.length+" 张原图，请选择完整 png 目录。");return;}
  await publishPairBatches(batches,a=>originals.get(a.external_id+".png"),session);
}
function publishFromLegacyBridge(syncResult,owner){
  if(syncResult.role!=="owner"||!localBridgeAllowed()||session!==owner||!syncResult.cloud||
     Object.hasOwn(syncResult.cloud,"packs_ready")||Date.now()<nextPairAttempt||pairPublishing)return;
  const available=new Set(syncResult.available);
  const batch=batchesToPublish().find(b=>assets.some(a=>a.review_batch_id===b.id)&&
    assets.filter(a=>a.review_batch_id===b.id).every(a=>available.has(a.external_id)));
  if(!batch)return;
  const getOriginal=async a=>{
    if(session!==owner||!canUseBridge(a))throw Error("工作站连接或账号已更改");
    const r=await fetch(REVIEW_BRIDGE+"/preview/"+encodeURIComponent(a.external_id),{
      headers:{Authorization:"Bearer "+owner.access_token},cache:"no-store",signal:AbortSignal.timeout(45000)});
    if(!r.ok)throw Error("原图读取失败 ("+r.status+")");
    return r.blob();
  };
  void publishPairBatches([batch],getOriginal,owner);
}
const previewLayout=["left_source_on","right_source_on","left_passive","right_passive","left_gt_texture","right_gt_texture","left_gt_distance","right_gt_distance"];
function checkBatchManifest(m){
  if(!m||m.schema!=="t2exture-preview-batch-v1"||!/^[A-Za-z0-9_-]{1,80}$/.test(m.batch_id||"")||
    !Number.isInteger(m.frame_index)||m.frame_index<0||JSON.stringify(m.image_size)!=="[2560,960]"||
    JSON.stringify(m.layout)!==JSON.stringify(previewLayout)||!Array.isArray(m.records)||m.records.length<1||m.records.length>5000)throw Error("批次清单格式、尺寸或面板布局不符合协议");
  const ids=new Set(),digests=new Set();
  for(const r of m.records){
    if(!r||!/^[A-Za-z0-9_-]{1,200}$/.test(r.scene_id||"")||r.filename!==r.scene_id+".png"||!/^[a-f0-9]{64}$/.test(r.sha256||"")||!Number.isInteger(r.bytes)||r.bytes<24||r.bytes>52428800)throw Error("无效场景记录");
    if(ids.has(r.scene_id)||digests.has(r.sha256))throw Error("存在重复场景 ID 或完全相同的预览图");
    ids.add(r.scene_id);digests.add(r.sha256);
  }
  return m;
}
async function checkPreviewDimensions(f){
  const raw=new Uint8Array(await f.slice(0,24).arrayBuffer());
  const sig=[137,80,78,71,13,10,26,10];
  if(raw.length!==24||sig.some((n,i)=>n!==raw[i])||String.fromCharCode(...raw.slice(12,16))!=="IHDR")throw Error("不是有效 PNG: "+f.name);
  const dv=new DataView(raw.buffer);
  if(dv.getUint32(16)!==2560||dv.getUint32(20)!==960)throw Error("PNG 尺寸不是 2560×960: "+f.name);
}
async function verifyBatchFolder(files,onProgress=()=>{}){
  const manifests=files.filter(f=>f.name==="preview_manifest.json");
  if(manifests.length!==1)throw Error("请选择包含唯一 preview_manifest.json 的批次目录");
  const manifestFile=manifests[0],rel=manifestFile.webkitRelativePath||manifestFile.name;
  const root=rel.slice(0,rel.length-manifestFile.name.length);
  if(manifestFile.size>4000000)throw Error("批次清单文件过大");
  const manifest=checkBatchManifest(JSON.parse(await manifestFile.text())),sha256=await hash(manifestFile);
  const images=new Map();
  for(const f of files){
    const path=f.webkitRelativePath||f.name;
    if(path.startsWith(root+"previews/")&&/\.png$/i.test(f.name)){
      if(path!==root+"previews/"+f.name||images.has(f.name))throw Error("预览目录中有嵌套或重复 PNG 文件");
      images.set(f.name,f);
    }
  }
  if(images.size!==manifest.records.length)throw Error("PNG 数量与批次清单不符");
  const entries=new Map();
  for(let i=0;i<manifest.records.length;i++){
    const r=manifest.records[i],f=images.get(r.filename);
    if(!f||f.size!==r.bytes)throw Error("文件缺失或大小变化: "+r.filename);
    await checkPreviewDimensions(f);
    if(await hash(f)!==r.sha256)throw Error("SHA-256 校验不一致: "+r.filename);
    entries.set(r.scene_id,{file:f,sha256:r.sha256});
    if(i%25===0||i+1===manifest.records.length)onProgress(i+1,manifest.records.length);
  }
  return {manifest,sha256,entries};
}
async function attachReviewBatch(files){
  if(!session||busy)return;const loginSession=session;
  busy=true;render();$("attachBatch").disabled=true;
  let chosen=null;
  try{
    message("正在核验批次清单和本地 PNG…");
    const batch=await verifyBatchFolder(files,(n,total)=>{message("原始 PNG 校验 "+n+" / "+total);$("batchStatus").textContent="原图校验 "+n+" / "+total;});
    if(session!==loginSession)throw Error("登录状态已改变");
    const projects=await api("/rest/v1/workspace_projects?select=id,name&name=eq."+encodeURIComponent("T²exture"));
    if(projects.length!==1)throw Error("未找到唯一授权 T²exture 项目");
    const project=projects[0];
    const existing=await api("/rest/v1/workspace_review_batches?select=id,project_id,batch_key,manifest_sha256,candidate_count,frame_index,finalized_at&project_id=eq."+project.id+"&batch_key=eq."+encodeURIComponent(batch.manifest.batch_id));
    if(existing.length>1)throw Error("批次标识冲突");
    if(existing.length){
      if(existing[0].manifest_sha256!==batch.sha256||existing[0].candidate_count!==batch.entries.size)throw Error("本地清单与服务器登记的批次不一致");
      chosen=existing[0].id;
    }else{
      if(projectRoles.get(project.id)!=="owner")throw Error("新批次尚未登记，请管理员先载入同一批次");
      if(!confirm("登记新批次 "+batch.manifest.batch_id+"（"+batch.entries.size+" 张原始 PNG）？仅上传清单与审核元数据，原图保留本地。"))return;
      chosen=await api("/rest/v1/rpc/workspace_register_review_batch",{method:"POST",body:JSON.stringify({p_project:project.id,p_manifest:batch.manifest,p_sha256:batch.sha256})});
      if(typeof chosen!=="string"||!/^[a-f0-9-]{36}$/.test(chosen))throw Error("批次登记未获确认");
    }
    localBatchFiles.set(chosen,batch.entries);activeBatch=chosen;
  }catch(e){message("批次未连接："+e.message);}
  finally{
    busy=false;$("attachBatch").disabled=false;
    if(chosen&&session===loginSession){await loadAssets();switchView("review");}
    else render();
  }
}
async function importImages(files){
  if(session||busy)return;
  busy=true;render();let count=0, errors=0;
  try{
    const ids=new Set(assets.map(a=>a.id));
    for(const f of files){
      if(!types.has(f.type)||f.size>50*1024*1024){errors++;continue;}
      const id=await hash(f);
      if(ids.has(id))continue;
      ids.add(id);
      const record=saved.get(id);
      assets.push({id,name:f.name,category:"Local preview",url:URL.createObjectURL(f),status:record?.status||"pending",reason:record?.reason||"",note:record?.note||"",reviewed_at:record?.reviewed_at||null});
      count++;
    }
    chooseInitialFilter();message("已载入 "+count+" 张；相同 SHA-256 内容自动跳过。"+(errors?" 跳过 "+errors+" 张无效或超过 50 MB 的文件。":"")+" 图片未上传。");
  }catch(e){message("载入失败："+e.message);}finally{busy=false;render();}
}
async function importReview(file){
  if(session||busy)return;
  try{
    if(file.size>10*1024*1024)throw Error("审核文件过大");
    const data=JSON.parse(await file.text());
    if(data.schema!=="research-review-v1"||data.mode!=="local"||!Array.isArray(data.assets))throw Error("仅支持本地模式导出的 research-review-v1 JSON");
    let n=0;
    for(const row of data.assets){
      if(!/^[a-f0-9]{64}$/.test(row.id)||!validStatus(row.status))continue;
      const record={status:row.status,reason:typeof row.reason==="string"?row.reason.slice(0,100):"",note:typeof row.note==="string"?row.note.slice(0,3000):"",reviewed_at:typeof row.reviewed_at==="string"?row.reviewed_at:null};
      saved.set(row.id,record);const a=assets.find(x=>x.id===row.id);if(a)Object.assign(a,record);n++;
    }
    history=[];chooseInitialFilter();render();message("导入 "+n+" 条审核记录，按图片 SHA-256 匹配；未载入的图片将在载入时恢复。");
  }catch(e){message("导入失败："+e.message);}
}
function downloadJson(data,filename){
  const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:"application/json"}));
  const a=document.createElement("a");a.href=url;a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
async function exportBatch(finalize=false){
  const b=selectedBatch();if(!session||!b||busy)return;
  restoreReviewQueue();if(queuedReviews.size||queueConflicts.size){message("请先完成审核记录同步及冲突核对。");return;}
  if(finalize&&!confirm("确认本批次已全部审核？冻结后不得继续修改此批次，远程工作站将据此接收最终清单。"))return;
  busy=true;render();
  try{
    const result=await api("/rest/v1/rpc/workspace_export_review_batch",{method:"POST",body:JSON.stringify({p_batch:b.id,p_finalize:finalize})});
    if(!result||result.batch_id!==b.batch_key||result.manifest_sha256!==b.manifest_sha256)throw Error("回传清单校验失败");
    if(finalize&&(!result.complete||!result.finalized_at))throw Error("服务器尚未冻结批次");
    downloadJson(result,b.batch_key+(result.finalized_at?"-review-final.json":"-review-progress.json"));
    if(result.finalized_at){b.finalized_at=result.finalized_at;renderBatchSelector();}
    message("已导出 "+result.candidate_count+" 条场景决定 · "+(result.finalized_at?"已冻结，可回传远程工作站":"进度快照"));
  }catch(e){message("导出失败："+e.message);}
  finally{busy=false;render();}
}
function exportReview(){
  if(session){restoreReviewQueue();if(queuedReviews.size||queueConflicts.size){message("还有未同步的审核记录，请先完成同步。");return;}}
  if(session&&selectedBatch())return exportBatch(false);
  const data={schema:"research-review-v1",mode:session?"shared":"local",exported_at:new Date().toISOString(),assets:batchAssets(true).map(({id,external_id,preview_sha256,name,category,status,reason,note,reviewed_at,revision,project_id})=>({id,external_id,preview_sha256,name,category,status,reason,note,reviewed_at,revision,project_id}))};
  downloadJson(data,"review-"+new Date().toISOString().slice(0,10)+".json");
}
function move(delta){if(busy)return;const list=visible(),i=list.findIndex(x=>x.id===current);if(list[i+delta]){tipNavigationTouched=true;current=list[i+delta].id;render();}}
async function vote(status){
  const a=selected();if(!a?.url||busy||!["accepted","rejected"].includes(status)||!canReview(a))return;
  tipNavigationTouched=true;
  const list=visible(),i=list.indexOf(a),next=(list.slice(i+1).find(canLoadPreview)||list.slice(0,i).findLast(canLoadPreview)||list[i+1]||list[i-1]||a).id;
  if(a.status===status){if(session&&!Array.from(queuedReviews.values()).some(o=>o.asset_id===a.id))clearAssetConflicts(a.id);current=next;render();return;}
  const change={status,reason:"Manual review",note:a.note||""};
  try{
    if(session){
      const prior={id:a.id,status:a.status,reason:a.reason,note:a.note,reviewed_at:a.reviewed_at};
      enqueueReview(a,status,change.reason,change.note);
      clearAssetConflicts(a.id);
      history.push({...prior,revision:a.revision});
    }else{
      history.push({id:a.id,status:a.status,reason:a.reason,note:a.note,reviewed_at:a.reviewed_at});
      Object.assign(a,change,{reviewed_at:new Date().toISOString()});
    }
    current=next;message(states[status]+" · "+a.name);
  }catch(e){message("未记录本次审核："+e.message);}
  finally{render();if(session)void flushReviewQueue();}
}
async function undo(){
  if(busy)return;const row=history[history.length-1];if(!row)return;const a=assets.find(x=>x.id===row.id);if(!a||!canReview(a))return;
  if(session){
    if(a.revision!==row.revision){message("该场景已被修改，请刷新后再审核。");return;}
    try{
      enqueueReview(a,row.status,row.reason,row.note);history.pop();
      const earlier=history.findLast(x=>x.id===a.id);if(earlier)earlier.revision=a.revision;
    }catch(e){message(e.message+"；如遇并发修改请刷新。");return;}
    finally{render();void flushReviewQueue();}
  }else{history.pop();Object.assign(a,row);}
  filter=row.status==="hold"?"pending":row.status;$("filter").value=filter;current=a.id;render();message("已撤销上一条审核。");
}
function setTipZoomMode(mode){
  $("zoomPanel").dataset.panel=mode;
  for(const b of document.querySelectorAll("[data-tip-mode]"))b.setAttribute("aria-pressed",String(b.dataset.tipMode===mode));
  $("zoomImage").alt=mode==="both"?"放大后的预览图":"放大后的 "+(mode==="passive"?"Passive 关灯图":"Texture 纹理图");
}
function updateTipZoom(){
  const a=tipZoomAsset;
  if(!a||!$("zoomDialog").open)return;
  $("zoomPanel").hidden=!a.url;
  $("tipZoomStatus").hidden=!!a.url;
  $("tipZoomStatus").textContent=a.failed?"对照图读取失败，请刷新共享数据。":"正在读取对照图…";
  setImageSource($("zoomImage"),a.url);
}
function zoom(a=selected(),mode="both",reference=false){
  if(!a||!a.url&&!reference)return;
  tipNavigationTouched=true;
  tipZoomAsset=isPair(a)?a:null;
  $("tipZoomControls").hidden=!tipZoomAsset;
  $("tipZoomTitle").hidden=!reference;
  $("tipZoomTitle").textContent=reference?"重复对照 · "+a.name:"";
  $("zoomPanel").hidden=false;
  $("tipZoomStatus").hidden=true;
  setTipZoomMode(mode);
  setImageSource($("zoomImage"),a.url);
  $("zoomDialog").showModal();
  if(!tipZoomAsset)return;
  updateTipZoom();
  if(!a.url&&!a.loading&&!a.failed)void loadImage(a);
}
function openLogin(){$("loginError").textContent="";$("loginDialog").showModal();}
function updateMode(){
  const yes=!!session;
  $("login").hidden=$("accessLogin").hidden=yes;$("logout").hidden=!yes;
  $("load").hidden=$("restore").hidden=$("emptyLoad").hidden=yes;$("refresh").hidden=!yes;
  $("chatRefresh").disabled=!yes;$("mode").textContent=yes?"AUTHORIZED":"LOCAL PREVIEW";
  $("account").textContent=yes?accountName(session.user.email):"未登录";
  if(!yes){$("adminAccess").hidden=true;$("adminMembers").replaceChildren();}
  $("backend").textContent=yes?"已登录":configured?"已配置 · 待登录":"待配置";
  $("batchTools").hidden=!yes;
  if(!yes){reviewBatches=[];reviewPacks.clear();packCache.clear();queuedReviews.clear();queueConflicts.clear();localBatchFiles.clear();activeBatch="legacy";pairSource="";tipScreen=null;tipScreenFilter="round";tipNavigationTouched=false;lastPairPoll=0;reviewSyncSignature="";reviewSyncStatus="尚未连接本地同步桥";renderBatchSelector();}
  message(yes?"授权模式 · 仅访问当前账号授权的项目与对话。":"本地模式 · 图片不会上传；审核后可导出 JSON。"+(configured?"共享模式需登录。":"正式共享后端尚未配置。"));
}
const assetFields="id,project_id,external_id,preview_sha256,preview_bytes,preview_uploaded_at,review_batch_id,review_copy_sha256,review_copy_bytes,review_copy_ready_at,name,category,preview_path,status,reason,note,reviewed_at,revision";
const tipFilter="&review_batch_id=is.null&preview_path=like.*/tip/*";
const sortAssets=rows=>rows.sort((a,b)=>a.name.localeCompare(b.name)||a.id.localeCompare(b.id));
const uuidBounds=["",...["4","8","c"].map(c=>c+"0000000-0000-0000-0000-000000000000"),""];
async function tipScreenPage(state,lower,upper){
  const fields="asset_id,recommendation,reason,reference_key,source_preview_sha256";
  const rows=[];
  let cursor="";
  while(session===state.owner&&tipScreen===state){
    const from=cursor?"&asset_id=gt."+encodeURIComponent(cursor):lower?"&asset_id=gte."+lower:"";
    const to=upper?"&asset_id=lt."+upper:"";
    const page=await api("/rest/v1/workspace_tip_prescreen?select="+fields+"&project_id=eq."+encodeURIComponent(state.project)+"&order=asset_id.asc&limit=500"+from+to,{signal:AbortSignal.timeout(12000)});
    if(!Array.isArray(page))throw Error("初筛建议读取失败");
    for(const row of page){
      if(!row.asset_id||row.asset_id<=cursor)throw Error("初筛建议分页顺序错误");
      cursor=row.asset_id;
      if(Object.hasOwn(tipRecommendations,row.recommendation))rows.push(row);
    }
    if(page.length<500)break;
  }
  return rows;
}
async function loadTipScreen(){
  const project=tipProject();
  if(!project)return;
  if(tipScreen?.owner!==session||tipScreen?.project!==project){
    tipScreen={project,owner:session,rows:new Map(),ready:false,loading:false,failed:false,nextRead:0};
  }
  const state=tipScreen;
  if(state.loading||Date.now()<state.nextRead)return;
  state.loading=true;
  try{
    const parts=await Promise.all(uuidBounds.slice(1).map((end,i)=>tipScreenPage(state,uuidBounds[i],end)));
    if(session!==state.owner||tipScreen!==state||tipProject()!==project)return;
    const firstRead=!state.ready;
    state.rows=new Map(parts.flat().map(row=>[row.asset_id,row]));
    state.ready=true;
    state.failed=false;
    if(firstRead&&!tipNavigationTouched&&tipRoundActive())current=null;
  }catch{
    state.failed=true;
  }finally{
    state.loading=false;
    state.nextRead=Date.now()+(state.failed?30000:60000);
    if(session===state.owner&&tipScreen===state&&tipProject()===project&&view==="review")render();
  }
}
async function assetPages(where="",lower="",upper=""){
  const rows=[],seen=new Set(),owner=session;let after=null;
  for(;;){
    const from=after?"&id=gt."+encodeURIComponent(after):lower?"&id=gte."+lower:"";
    const page=await api("/rest/v1/workspace_assets?select="+assetFields+where+"&order=id.asc&limit=500"+from+(upper?"&id=lt."+upper:""));
    if(session!==owner)throw Error("登录已变更");
    if(!Array.isArray(page))throw Error("候选清单读取失败");
    if(!page.length)break;
    for(const row of page){
      if(seen.has(row.id)||(lower&&row.id<lower)||(upper&&row.id>=upper))throw Error("候选清单分页重复");
      seen.add(row.id);rows.push(row);
    }
    after=page[page.length-1].id;
    if(page.length<500)break;
  }
  return rows;
}
async function fetchAllAssets(parallel=false){
  const where="&project_id=neq."+realProjectId;
  if(!parallel)return sortAssets(await assetPages(where));
  // Disjoint UUID ranges keep keyset pagination stable while uploads continue.
  const parts=await Promise.all(uuidBounds.slice(1).map((end,i)=>assetPages(where,uuidBounds[i],end)));
  return sortAssets(parts.flat());
}
async function firstTipPage(){
  const project="/rest/v1/workspace_assets?select=project_id"+tipFilter+"&limit=1&order=project_id.";
  const [first,last,rows]=await Promise.all([
    api(project+"asc"),api(project+"desc"),
    api("/rest/v1/workspace_assets?select="+assetFields+tipFilter+"&status=in.(pending,hold)&order=name.asc,id.asc&limit=48")
  ]);
  // Never choose between multiple private queues on the user's behalf.
  const id=first[0]?.project_id;
  return id&&id===last[0]?.project_id&&rows.every(a=>isPair(a)&&a.project_id===id)?sortAssets(rows):[];
}
async function tipUpdates(){
  // Derive the watermark from server timestamps. Overlap two minutes for delayed commits.
  let latest=0;
  for(const a of assets)if(isPair(a)){
    latest=Math.max(latest,Date.parse(a.preview_uploaded_at)||0,Date.parse(a._server?.reviewed_at)||0);
  }
  if(!latest)return null;
  const since=encodeURIComponent(new Date(latest-120000).toISOString());
  const rows=await assetPages(tipFilter+"&or=(preview_uploaded_at.gte."+since+",reviewed_at.gte."+since+")");
  const byId=new Map(assets.map(a=>[a.id,a]));
  for(const a of rows)if(isPair(a))byId.set(a.id,a);
  return sortAssets([...byId.values()]);
}
async function loadAssets(preserve=false){
  if(!session||busy||assetRefreshBusy)return;
  const loginSession=session;assetRefreshBusy=loginSession;if(!preserve){busy=true;render();}
  const startup=!preserve&&!lastPairPoll&&window.location?.hash==="#tip";
  try{
    const members=api("/rest/v1/workspace_members?select=project_id,role&user_id=eq."+encodeURIComponent(session.user.id));
    const [roles,first]=await Promise.all([members,startup?firstTipPage().catch(()=>[]):[]]);
    if(session!==loginSession)return;
    const permissions=new Map(roles.map(x=>[x.project_id,x.role]));
    if(first.length&&permissions.has(first[0].project_id)){
      clearAssets();assets=first;partialCatalog=true;projectRoles=permissions;
      for(const a of assets)updateServerReview(a,a);
      restoreReviewQueue();overlayReviews();renderBatchSelector(true);chooseInitialFilter();
      busy=false;preserve=true;render();
    }
    const revoked=[...projectRoles.keys()].some(id=>!permissions.has(id));
    if(revoked){
      clearAssets();reviewBatches=[];reviewPacks.clear();packCache.clear();localBatchFiles.clear();
      $("zoomImage").removeAttribute("src");renderBatchSelector();render();
    }
    const incremental=preserve&&!partialCatalog&&pairMode()&&!revoked&&Date.now()-lastFullLoad<600000;
    const delta=incremental?await tipUpdates().catch(()=>null):null;
    if(session!==loginSession)return;
    const [rows,batches,packs]=delta?[delta,reviewBatches,[...reviewPacks.values()]]:await Promise.all([
      fetchAllAssets(startup||pairMode()),
      api("/rest/v1/workspace_review_batches?select=id,project_id,batch_key,manifest_sha256,candidate_count,frame_index,finalized_at&order=created_at.desc"),
      api("/rest/v1/workspace_review_packs?select=batch_id,project_id,manifest_sha256,pack_sha256,pack_bytes,candidate_count,ready_at")
    ]);
    if(session!==loginSession)return;
    if(!delta)lastFullLoad=Date.now();
    partialCatalog=false;
    const newPacks=new Map(packs.map(p=>[p.batch_id,p]));
    if(preserve){
      const old=new Map(assets.map(a=>[a.id,a]));
      assets=rows.map(r=>{
        const a=old.get(r.id);old.delete(r.id);
        if(!a){updateServerReview(r,r);return r;}
        if(a===r)return a;
        const changed=a.preview_path!==r.preview_path||a.preview_sha256!==r.preview_sha256||a.preview_bytes!==r.preview_bytes;
        const newPack=newPacks.has(r.review_batch_id)&&!reviewPacks.has(r.review_batch_id);
        if(changed){a.loading=false;delete a.failed;if(a.url)URL.revokeObjectURL(a.url);delete a.url;delete a.decoded;}
        if(newPack||(!a.review_copy_sha256&&r.review_copy_sha256))delete a.failed;
        updateServerReview(a,r);Object.assign(a,r);return a;
      });
      for(const a of old.values())if(a.url)URL.revokeObjectURL(a.url);
    }else{clearAssets();assets=rows;for(const a of assets)updateServerReview(a,a);}
    projectRoles=permissions;reviewBatches=batches;reviewPacks=newPacks;
    restoreReviewQueue();overlayReviews();
    for(const id of localBatchFiles.keys())if(!reviewBatches.some(b=>b.id===id))localBatchFiles.delete(id);
    renderBatchSelector(!preserve&&!lastPairPoll);if(!preserve)chooseInitialFilter();
    lastPairPoll=Date.now();
    if(!preserve)message("已读取 "+rows.length+" 个授权候选。新候选默认只显示待审核。");
  }catch(e){if(session===loginSession)message(e.message);}
  finally{if(assetRefreshBusy===loginSession){assetRefreshBusy=false;if(!preserve)busy=false;render();}}
  if(session===loginSession)void flushReviewQueue();
}
async function pollReview(){
  if(view==="real")return;
  if(!session||reviewSyncBusy||cloudPublishBusy)return;
  if(pairMode()){
    if(!busy&&!document.hidden&&Date.now()-lastPairPoll>=60000)await loadAssets(true);
    return;
  }
  if(!hasOwnerRole()||!localBridgeAllowed()){if(!busy)await loadAssets(true);return;}
  const loginSession=session;reviewSyncBusy=true;
  try{
    const response=await fetch(REVIEW_BRIDGE+"/sync",{method:"POST",headers:{Authorization:"Bearer "+loginSession.access_token},cache:"no-store",signal:AbortSignal.timeout(180000)});
    if(!response.ok)throw Error("本地同步桥响应 "+response.status);
    const result=await response.json();
    if(result.status!=="pass"||!Array.isArray(result.available))throw Error("本地同步桥未确认");
    if(session!==loginSession)return;
    reviewSyncStatus="原图已连接 "+result.available.length+" 张 · 审核结果已同步";
    const signature=result.signature;
    if(!busy&&(signature!==reviewSyncSignature||result.added||result.row_count!==assets.length||assets.some(a=>a.review_batch_id&&!packReady(a)))){
      await loadAssets(true);
      if(session!==loginSession)return;
      reviewSyncSignature=signature;
    }
    if(!busy){
      const avail=new Set(result.available);
      for(const a of assets)if(a.failed&&autoPreview(a)&&avail.has(a.external_id))delete a.failed;
      render();
      publishFromLegacyBridge(result,loginSession);
    }
  }catch(e){
    if(session===loginSession){
      reviewSyncStatus="本地同步暂不可用 · "+e.message;
      // Registration may have completed before the remote handoff failed.
      if(!busy)await loadAssets(true);
    }
  }finally{reviewSyncBusy=false;}
}
async function login(e){
  e.preventDefault();if(!configured||session)return;
  if(assets.length&&!confirm("登录将清空当前本地审核队列，请先导出审核记录。继续吗？"))return;
  $("submitLogin").disabled=true;
  try{
    const s=await api("/auth/v1/token?grant_type=password",{method:"POST",body:JSON.stringify({email:accountEmail($("username").value),password:$("password").value})});
    if(!s?.access_token||!s.user?.id)throw Error("未获取有效登录会话");
    session=s;clearAssets();$("password").value="";$("loginDialog").close();updateMode();
    if(view==="real"){await openReal();return;}
    await loadAssets();void pollReview();if(view==="chat")await loadThreads();if(view==="access")await loadAdmin();
  }catch(e){$("loginError").textContent=e.message+"。请联系管理员检查账户。";}finally{$("password").value="";$("submitLogin").disabled=false;}
}
function checkActivationLink(){
  if(!configured || !window.location?.hash)return;
  const fragment=new URLSearchParams(window.location.hash.slice(1));
  const value=fragment.get("invite");
  if(!value)return;
  window.history.replaceState(null,"",window.location.pathname+window.location.search);
  if(!/^[a-zA-Z0-9_-]{32,256}$/.test(value)){message("邀请链接格式无效，请联系管理员。");return;}
  inviteToken=value;$("activationDialog").showModal();
}
async function activateAccount(e){
  e.preventDefault();if(!configured||(!inviteToken&&!activationSession))return;
  const password=$("newPassword").value;
  if(password!==$("confirmPassword").value||password.length<12||password.length>64||!/[a-zA-Z]/.test(password)||!/[0-9]/.test(password)){
    $("activationError").textContent="密码不一致，或不符合长度及字母数字要求。";return;
  }
  $("activateAccount").disabled=true;$("activationError").textContent="";
  try{
    if(!activationSession){
      const v=await api("/auth/v1/verify",{method:"POST",body:JSON.stringify({token_hash:inviteToken,type:"invite"})});
      if(!v?.access_token||!v?.user?.email||accountEmail(v.user.email)!==v.user.email.toLowerCase())throw Error("邀请无效或账号不匹配");
      activationSession=v;inviteToken=null;
    }
    await api("/auth/v1/user",{method:"PUT",headers:{Authorization:"Bearer "+activationSession.access_token},body:JSON.stringify({password})});
    const email=activationSession.user.email;
    try{await api("/auth/v1/logout?scope=local",{method:"POST",headers:{Authorization:"Bearer "+activationSession.access_token}});}catch{}
    activationSession=null;
    const s=await api("/auth/v1/token?grant_type=password",{method:"POST",body:JSON.stringify({email,password})});
    if(!s?.access_token||!s.user?.id)throw Error("密码已设置，请返回首页重新登录");
    session=s;clearAssets();$("activationDialog").close();updateMode();await loadAssets();switchView("chat");
  }catch(e){$("activationError").textContent=e.message+"。若邀请已过期，请联系管理员重新发放。";}
  finally{$("newPassword").value=$("confirmPassword").value="";$("activateAccount").disabled=false;}
}
async function logout(){
  if(busy||chatBusy||importBusy){message("正在提交，请完成后退出。");return;}
  if(realReview?.dirty()&&!confirm("此段 Real 录像还有未保存的编辑。仍要退出？"))return;
  restoreReviewQueue();
  if((queuedReviews.size||queueConflicts.size)&&!confirm("有审核记录尚待同步或核对。退出后它们会保存在此浏览器中，重新登录同一账号可继续同步。确认退出？"))return;
  try{await api("/auth/v1/logout?scope=local",{method:"POST",signal:AbortSignal.timeout(5000)});}catch{}
  realRoles.clear();realReview?.reset();
  assetRefreshBusy=false;lastFullLoad=0;
  session=null;clearAssets();projectRoles.clear();chatEpoch++;thread=null;threadList=[];chatRows=[];olderAvailable=false;lastThreadSignature="";$("messages").replaceChildren();$("threads").replaceChildren();$("threadTitle").textContent="Shared conversations";$("threadStatus").textContent="请登录以查看授权会话";$("sourceLink").hidden=$("historyImport").hidden=true;$("sourceLink").removeAttribute("href");$("message").value="";$("send").disabled=$("message").disabled=$("ask").disabled=true;$("zoomImage").removeAttribute("src");updateMode();render();renderThreadList();renderThreadMessages([],true);
}
async function openReal(){
  if(typeof RealReview==="undefined"||!$("real-view"))return;
  if(!realReview)realReview=RealReview.attach({
    root:$("real-view"),projectId:realProjectId,api,
    storage:async path=>{
      const active=session;
      if(!active)throw Error("请先登录");
      const r=await fetch(config.url.replace(/\/$/,"")+"/storage/v1/object/authenticated/research-review-packs/"+path,{headers:{apikey:config.publishableKey,Authorization:"Bearer "+active.access_token},cache:"no-store",signal:AbortSignal.timeout(25000)});
      if(!r.ok||active!==session)throw Error("无法读取私有预览 ("+r.status+")");
      return r.arrayBuffer();
    },
    canEdit:id=>["owner","reviewer"].includes(realRoles.get(id))
  });
  if(session){
    const active=session;
    try{
      const roles=await api("/rest/v1/workspace_members?select=project_id,role&project_id=eq."+realProjectId+"&user_id=eq."+encodeURIComponent(active.user.id));
      if(active===session)realRoles=new Map(roles.map(x=>[x.project_id,x.role]));
    }catch(e){if(active===session)message(e.message);}
  }
  if(view==="real")realReview.activate(session?.user.id||null);
}
function switchView(v){
  const fromReal=view==="real";
  if(v!=="review"&&tipZoomAsset)$("zoomDialog").close();
  view=v;const names={review:"Dataset Review",real:"TIP Real 真实数据审核",chat:"Shared Conversations",access:"Access & Settings"};
  for(const name of Object.keys(names))if($(name+"-view"))$(name+"-view").hidden=name!==v;
  for(const b of document.querySelectorAll("[data-view]"))b.classList.toggle("active",b.dataset.view===v);
  if(v==="real"){
    if(window.location?.hash!=="#real")window.history.replaceState(null,"","#real");
    void openReal();
  }else{
    realReview?.deactivate();
    if(fromReal&&window.location?.hash==="#real"){
      window.history.replaceState(null,"","#tip");
    }
  }
  if(v==="review"&&session&&!assets.length)void loadAssets();
  $("title").textContent=v==="review"&&session&&pairMode()?"TIP 模拟数据审核":names[v];if(v==="chat"&&session)loadThreads();
  if(v==="access"&&session)loadAdmin();
}
function setOptions(select,rows,key,title){
  const previous=select.value;select.replaceChildren();
  for(const row of rows){const opt=document.createElement("option");opt.value=row[key];opt.textContent=row[title];select.append(opt);}
  if(rows.some(x=>x[key]===previous))select.value=previous;
}
async function loadAdmin(){
  $("adminAccess").hidden=true;if(!session)return;const active=session;
  try{
    const [projects,threads,roles]=await Promise.all([
      api("/rest/v1/workspace_projects?select=id,name&order=name.asc"),
      api("/rest/v1/workspace_threads?select=id,title,owner_id&order=title.asc"),
      api("/rest/v1/workspace_members?select=project_id,role&user_id=eq."+encodeURIComponent(session.user.id))
    ]);
    if(active!==session||view!=="access")return;
    const owned=new Set(roles.filter(r=>r.role==="owner").map(r=>r.project_id));
    const p=projects.filter(r=>owned.has(r.id)),t=threads.filter(r=>r.owner_id===active.user.id);
    if(!p.length||!t.length)return;
    setOptions($("adminProject"),p,"id","name");setOptions($("adminThread"),t,"id","title");
    $("adminAccess").hidden=false;await loadAdminMembers();
  }catch(e){message(e.message);}
}
async function loadAdminMembers(){
  if(!session||$("adminAccess").hidden)return;
  const active=session,project=$("adminProject").value,threadId=$("adminThread").value;
  if(!project||!threadId)return;
  $("adminStatus").textContent="读取授权…";
  try{
    const rows=await api("/rest/v1/rpc/workspace_access_list",{method:"POST",body:JSON.stringify({p_project:project,p_thread:threadId})});
    if(active!==session||project!==$("adminProject").value||threadId!==$("adminThread").value)return;
    $("adminMembers").replaceChildren();
    for(const row of rows){
      const panel=document.createElement("article");panel.className="panel panel-body stack";
      panel.append(label(row.username+" · "+(row.activated?"已激活":"待激活")),label(row.email,"hint"));
      for(const [scope,field,choices] of [
        ["project","project_access",[["reviewer","审核"],["viewer","只读"],["none","无权限"]]],
        ["thread","thread_access",[["author","写作者"],["viewer","只读"],["none","无权限"]]]
      ]){
        const lab=document.createElement("label");lab.textContent=scope==="project"?"项目权限":"对话权限";
        if(row[field]==="owner"){panel.append(lab,label("管理员","hint"));continue;}
        const select=document.createElement("select");
        for(const [v,n] of choices){const opt=document.createElement("option");opt.value=v;opt.textContent=n;select.append(opt);}
        select.value=row[field];
        select.onchange=async()=>{select.disabled=true;try{
          const body=scope==="project"?{p_project:project,p_email:row.email,p_access:select.value}:{p_thread:threadId,p_email:row.email,p_access:select.value};
          await api("/rest/v1/rpc/workspace_set_"+scope+"_access",{method:"POST",body:JSON.stringify(body)});
          $("adminStatus").textContent="已保存 "+row.username+" 的"+(scope==="project"?"项目":"对话")+"权限。";
        }catch(e){select.value=row[field];$("adminStatus").textContent=e.message;}
        finally{select.disabled=false;await loadAdminMembers();}};
        lab.append(select);panel.append(lab);
      }
      $("adminMembers").append(panel);
    }
    $("adminStatus").textContent="权限更改立即由服务器执行。";
  }catch(e){$("adminStatus").textContent=e.message;}
}
async function loadThreads(){
  if(!session||importBusy||chatBusy)return;const epoch=++chatEpoch;
  try{
    const rows=await api("/rest/v1/workspace_threads?select=id,title,owner_id,source_conversation_id,history_imported_at&order=created_at.desc&limit=100");
    if(epoch!==chatEpoch||!session)return;
    threadList=rows;renderThreadList();
    const preferred=rows.find(t=>t.id===thread?.id)||rows[0];
    if(preferred)await openThread(preferred);else{thread=null;chatRows=[];olderAvailable=false;$("threadTitle").textContent="Shared conversations";$("threadStatus").textContent="暂无授权会话";$("sourceLink").hidden=$("historyImport").hidden=true;$("message").disabled=$("send").disabled=$("ask").disabled=true;renderThreadMessages([],true);}
  }catch(e){message(e.message);}
}
function renderThreadList(){
  const q=String($("threadSearch").value||"").toLowerCase().trim();
  const visibleThreads=threadList.filter(t=>t.title.toLowerCase().includes(q));
  $("threads").replaceChildren();
  for(const t of visibleThreads){
    const b=document.createElement("button");b.type="button";b.classList.toggle("current",t.id===thread?.id);
    b.textContent=t.title;b.title=t.title;b.onclick=()=>openThread(t);$("threads").append(b);
  }
  if(!visibleThreads.length)$("threads").append(label(!session?"登录后查看授权会话。":q?"没有匹配的会话":"暂无授权会话","hint inset"));
}
const messageFields="id,role,author_name,author_id,body,created_at,source_message_id,source_order,source_part";
const pageSize=80;
function readMessagePage(t,before=null){
  let path="/rest/v1/workspace_messages?select="+messageFields+"&thread_id=eq."+encodeURIComponent(t.id)+"&order=created_at.desc,id.desc&limit="+pageSize;
  if(before)path+="&or="+encodeURIComponent("(created_at.lt."+before.created_at+",and(created_at.eq."+before.created_at+",id.lt."+before.id+"))");
  return api(path);
}
function mergeChatRows(rows){
  const map=new Map(chatRows.map(m=>[String(m.id),m]));
  for(const m of rows)map.set(String(m.id),m);
  chatRows=[...map.values()].sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at)||Number(a.id)-Number(b.id));
}
function threadControls(allowed){
  const owner=!!session&&thread?.owner_id===session.user.id;
  const sourced=!!thread?.source_conversation_id;
  $("historyImport").hidden=!owner||!sourced;
  $("sourceLink").hidden=!sourced;
  if(sourced)$("sourceLink").href="https://chatgpt.com/c/"+thread.source_conversation_id;else $("sourceLink").removeAttribute("href");
  $("message").disabled=$("send").disabled=!allowed;
  $("ask").hidden=!config.aiEnabled;$("ask").disabled=!allowed||!config.aiEnabled;
  $("composeHint").textContent=allowed?"共享消息 · 两位成员可续写":"只读会话";
  $("threadStatus").textContent=sourced?(thread.history_imported_at?"已导入历史 · 手动更新原始记录":"原始历史尚未导入"):(allowed?"共享研究对话":"只读研究对话");
}
async function openThread(t){
  if(!session||chatBusy||importBusy)return;
  if(thread&&thread.id!==t.id&&$("message").value.trim()&&!confirm("切换会话将清空未发送的消息，继续吗？"))return;
  if(thread?.id!==t.id)$("message").value="";
  const epoch=++chatEpoch;thread=t;chatRows=[];olderAvailable=false;lastThreadSignature="";chatLoading=true;
  $("threadTitle").textContent=t.title;$("threadStatus").textContent="读取共享消息…";$("messages").replaceChildren(label("正在载入对话…","hint"));
  $("message").disabled=$("send").disabled=$("ask").disabled=true;$("historyImport").hidden=$("sourceLink").hidden=true;
  renderThreadList();
  try{
    const [rows,perms]=await Promise.all([
      readMessagePage(t),
      api("/rest/v1/workspace_thread_members?select=can_chat&thread_id=eq."+encodeURIComponent(t.id)+"&user_id=eq."+encodeURIComponent(session.user.id))
    ]);
    if(epoch!==chatEpoch||!session)return;
    if(!perms.length){thread=null;chatRows=[];renderThreadMessages([],true);await loadThreads();return;}
    mergeChatRows(rows);olderAvailable=rows.length===pageSize;threadControls(perms[0]?.can_chat===true);renderThreadMessages(chatRows,true);
  }catch(e){if(epoch===chatEpoch){$("threadStatus").textContent="对话载入失败";$("messages").replaceChildren(label(e.message,"hint"));}}
  finally{if(epoch===chatEpoch)chatLoading=false;}
}
function appendChatBody(node,body){
  const chunks=String(body).split(/(\x60{3}[\s\S]*?\x60{3})/g);
  for(const chunk of chunks){
    if(!chunk)continue;
    if(chunk.startsWith("\x60\x60\x60")&&chunk.endsWith("\x60\x60\x60")){
      const pre=document.createElement("pre");pre.textContent=chunk.slice(3,-3).replace(/^[a-zA-Z0-9_+-]+\r?\n/,"");node.append(pre);
    }else{
      for(const block of chunk.split(/\r?\n\r?\n/)){
        if(!block.trim())continue;
        const match=block.match(/^(#{1,4})\s+([^\n]+)$/);
        const el=document.createElement(match?(match[1].length<=2?"h3":"h4"):"p");
        const value=match?match[2]:block;
        for(const segment of value.split(/(\*\*[^*]+\*\*|\x60[^\x60\n]+\x60)/g)){
          if(!segment)continue;
          const item=document.createElement(segment.startsWith("**")&&segment.endsWith("**")?"strong":segment.startsWith("\x60")&&segment.endsWith("\x60")?"code":"span");
          item.textContent=item.tagName==="STRONG"?segment.slice(2,-2):item.tagName==="CODE"?segment.slice(1,-1):segment;el.append(item);
        }
        node.append(el);
      }
    }
  }
}
function renderThreadMessages(rows,force=false){
  const signature=rows.map(r=>r.id).join(",")+"|"+olderAvailable;
  if(!force&&signature===lastThreadSignature)return;
  lastThreadSignature=signature;
  const log=$("messages");
  const atEnd=log.scrollHeight-log.scrollTop-log.clientHeight<80;
  log.replaceChildren();
  if(olderAvailable){const more=document.createElement("button");more.className="btn history-older";more.textContent="加载更早的消息";more.onclick=loadOlder;log.append(more);}
  for(const m of rows){
    const d=document.createElement("article");d.className="conversation-message "+(m.role==="user"?"is-user":"is-assistant");
    const head=document.createElement("small");
    const name=m.author_id?(m.author_name||"Member"):(m.role==="assistant"?"ChatGPT":"原始对话用户");
    head.textContent=name+(m.author_id?"":" · 导入历史")+" · "+new Date(m.created_at).toLocaleString();
    const body=document.createElement("div");body.className="chat-body";appendChatBody(body,m.body);
    d.append(head,body);
    if(typeof navigator!=="undefined"&&navigator.clipboard){const copy=document.createElement("button");copy.type="button";copy.className="message-copy";copy.textContent="复制";copy.onclick=async()=>{try{await navigator.clipboard.writeText(m.body);copy.textContent="已复制";}catch{copy.textContent="复制失败";}};d.append(copy);}
    log.append(d);
  }
  if(!rows.length){
    const empty=document.createElement("div");empty.className="conversation-empty";
    const h=document.createElement("h2");h.textContent=thread?.title||"Research conversations";
    const p=document.createElement("p");p.textContent=thread?.source_conversation_id?"原始 ChatGPT 历史尚未导入。管理员可以从官方导出的 conversations.json 中导入指定对话；之后可在这里继续共享讨论。":session?"暂无消息。发送第一条共享消息开始讨论。":"登录后查看授权会话。";
    empty.append(h,p);log.append(empty);
  }
  if(force||atEnd)log.scrollTop=log.scrollHeight;
}
async function loadOlder(){
  if(!session||!thread||!olderAvailable||chatLoading||importBusy||chatBusy||!chatRows.length)return;
  const epoch=chatEpoch,t=thread,log=$("messages"),height=log.scrollHeight,top=log.scrollTop;
  chatLoading=true;
  try{
    const rows=await readMessagePage(t,chatRows[0]);
    if(epoch!==chatEpoch||!session)return;
    olderAvailable=rows.length===pageSize;mergeChatRows(rows);renderThreadMessages(chatRows);log.scrollTop=top+(log.scrollHeight-height);
  }catch(e){if(epoch===chatEpoch)message(e.message);}
  finally{if(epoch===chatEpoch)chatLoading=false;}
}
async function pollThread(){
  if(!session||!thread||view!=="chat"||chatBusy||pollBusy||chatLoading||importBusy||document.hidden)return;
  pollBusy=true;const t=thread,epoch=chatEpoch;
  try{
    const [rows,membership,metadata]=await Promise.all([
      readMessagePage(t),
      api("/rest/v1/workspace_thread_members?select=can_chat&thread_id=eq."+encodeURIComponent(t.id)+"&user_id=eq."+encodeURIComponent(session.user.id)),
      api("/rest/v1/workspace_threads?select=id,title,owner_id,source_conversation_id,history_imported_at&id=eq."+encodeURIComponent(t.id))
    ]);
    if(epoch!==chatEpoch||!session||thread?.id!==t.id||chatBusy||chatLoading||importBusy)return;
    if(!membership.length||!metadata.length){thread=null;chatRows=[];olderAvailable=false;$("messages").replaceChildren();$("threadTitle").textContent="授权已撤销";$("message").value="";$("message").disabled=$("send").disabled=$("ask").disabled=true;$("sourceLink").hidden=$("historyImport").hidden=true;await loadThreads();return;}
    if(metadata[0].history_imported_at!==t.history_imported_at){await loadThreads();return;}
    if(chatRows.length&&rows.length===pageSize&&!rows.some(m=>chatRows.some(x=>x.id===m.id))){await loadThreads();return;}
    if(!chatRows.length&&rows.length===pageSize)olderAvailable=true;
    thread=metadata[0];mergeChatRows(rows);renderThreadMessages(chatRows);threadControls(membership[0].can_chat===true);
  }catch(e){message("共享消息同步暂时失败，请刷新对话。");}
  finally{pollBusy=false;}
}
function parseChatExport(data,sourceId){
  const matches=(Array.isArray(data)?data:[data]).filter(c=>String(c?.id||c?.conversation_id||"").toLowerCase()===sourceId.toLowerCase());
  if(matches.length!==1)throw Error("导出文件中没有唯一匹配的指定对话");
  const c=matches[0],map=c.mapping;
  if(!map||typeof map!=="object"||!c.current_node)throw Error("无法识别 ChatGPT 对话结构");
  const chain=[],seen=new Set();let node=c.current_node;
  while(node){if(seen.has(node)||!Object.hasOwn(map,node))throw Error("对话链不完整");seen.add(node);chain.push(map[node]);node=map[node].parent;}
  chain.reverse();
  const messages=[];let skipped=0,unsupported=0,sourceOrder=0;
  const base=Number(c.create_time)||0;let lastTime=base;
  for(const entry of chain){
    const m=entry.message;if(!m)continue;
    if(!["user","assistant"].includes(m.author?.role)||m.metadata?.is_visually_hidden_from_conversation||m.metadata?.is_redacted||m.recipient&&m.recipient!=="all"){skipped++;continue;}
    const type=m.content?.content_type;
    if(type!=="text"&&type!=="multimodal_text"){skipped++;continue;}
    const parts=Array.isArray(m.content?.parts)?m.content.parts:[];
    const textual=parts.filter(x=>typeof x==="string");
    unsupported+=parts.length-textual.length;
    if(!textual.length||!textual.join("\n").trim())continue;
    const id=String(m.id||entry.id||"");
    if(!id||id.length>160)throw Error("原始消息缺少合法 ID");
    const created=Number(m.create_time)||lastTime;lastTime=Math.max(lastTime,created);
    const stamp=new Date(lastTime*1000).toISOString(),chars=Array.from(textual.join("\n"));
    for(let i=0;i<chars.length;i+=7900)messages.push({source_message_id:id,source_order:sourceOrder,source_part:Math.floor(i/7900),role:m.author.role,body:chars.slice(i,i+7900).join(""),created_at:stamp});
    sourceOrder++;
  }
  if(!messages.length)throw Error("指定对话没有可导入的可见文本消息");
  return {messages,count:sourceOrder,unsupported,skipped,title:String(c.title||"")};
}
async function importHistory(file){
  const t=thread;
  if(!session||!t?.source_conversation_id||t.owner_id!==session.user.id||chatBusy||importBusy)return;
  if(file.size>300*1024*1024){message("导出 JSON 超过 300 MB，请先在本地提取指定对话对象。");return;}
  importBusy=true;$("historyImport").disabled=true;$("message").disabled=$("send").disabled=true;
  let success=false;
  try{
    const parsed=parseChatExport(JSON.parse(await file.text()),t.source_conversation_id);
    if(!confirm("将导入指定会话 "+parsed.title+" 的 "+parsed.count+" 条可见文本消息。附件/非文本部分 "+parsed.unsupported+" 项不会上传；其他对话不会上传。请确认已核查该对话中无不应共享的凭据或私人信息。继续？"))return;
    let added=0;
    for(let i=0;i<parsed.messages.length;i+=20){
      $("threadStatus").textContent="导入历史 "+Math.min(i+20,parsed.messages.length)+" / "+parsed.messages.length;
      const result=await api("/rest/v1/rpc/workspace_import_history",{method:"POST",body:JSON.stringify({p_thread:t.id,p_source:t.source_conversation_id,p_messages:parsed.messages.slice(i,i+20)})});
      added+=Number(result)||0;
    }
    success=true;message("历史导入完成：新增 "+added+" 段，已存在消息自动跳过。");
  }catch(e){message("历史导入失败："+e.message+"。可重新导入同一文件续传。");}
  finally{importBusy=false;$("historyImport").disabled=false;if(session&&thread?.id===t.id){await loadThreads();if(!success&&thread)$("threadStatus").textContent=thread.history_imported_at?"已导入部分历史 · 可继续导入":"原始历史尚未导入";}}
}
async function send(ask){
  const t=thread,body=$("message").value.trim();if(!session||!t||!body||chatBusy||importBusy||$("message").disabled)return;
  chatBusy=true;$("send").disabled=$("ask").disabled=true;
  try{
    await api("/rest/v1/workspace_messages",{method:"POST",body:JSON.stringify({thread_id:t.id,author_id:session.user.id,role:"user",body})});
    $("message").value="";
    if(ask&&config.aiEnabled)await api("/functions/v1/research-chat",{method:"POST",body:JSON.stringify({thread_id:t.id})});
    message("消息已提交。");
  }catch(e){message(e.message+"；请刷新会话确认消息是否已提交。");}
  finally{chatBusy=false;if(thread?.id===t.id)await openThread(t);}
}
$("load").onclick=()=>{if(!session&&!busy)$("files").click();};
$("emptyLoad").onclick=()=>{if(!busy){if(session&&(selected()?.review_batch_id||selectedBatch()))$("batchFolder").click();else if(!session){if(configured)openLogin();else $("files").click();}}};
$("attachBatch").onclick=()=>{if(session&&!busy)$("batchFolder").click();};
$("cloudCopyLoad").onclick=()=>{if(session&&hasOwnerRole()&&!cloudPublishBusy&&!busy)$("cloudCopyFolder").click();};
$("cloudCopyFolder").onchange=e=>{const files=[...e.target.files];e.target.value="";if(files.length)publishReviewCopies(files).catch(err=>message(err.message));};
$("reviewConflicts").onclick=showReviewConflicts;
$("batchFolder").onchange=e=>{const files=[...e.target.files];e.target.value="";if(files.length)attachReviewBatch(files);};
$("finalBatch").onclick=()=>exportBatch(true);
function changeQueue(batch,source){
  if(batch!==activeBatch){tipScreenFilter="round";tipNavigationTouched=false;}
  activeBatch=batch;pairSource=source;current=null;history=[];imageEpoch++;
  for(const a of assets){if(a.url){URL.revokeObjectURL(a.url);delete a.url;delete a.decoded;}a.loading=false;delete a.failed;}
  renderBatchSelector();chooseInitialFilter();render();
}
$("reviewBatch").onchange=e=>{if(busy){e.target.value=activeBatch;return;}changeQueue(e.target.value,"");};
$("pairSource").onchange=e=>{if(busy){e.target.value=pairSource;return;}changeQueue(activeBatch,e.target.value);};
$("files").onchange=e=>{const files=[...e.target.files];e.target.value="";importImages(files);};
$("restore").onclick=()=>{if(!session&&!busy)$("reviewFile").click();};
$("reviewFile").onchange=e=>{const f=e.target.files[0];e.target.value="";if(f)importReview(f);};
$("export").onclick=exportReview;$("preview").onclick=()=>zoom();
$("filter").onchange=e=>{if(busy){e.target.value=filter;return;}tipNavigationTouched=true;filter=e.target.value;render();};
$("tipScreenFilter").onchange=e=>{if(busy){e.target.value=tipScreenFilter;return;}tipNavigationTouched=true;tipScreenFilter=e.target.value;render();};
$("tipPrevious").onclick=()=>move(-1);
$("tipNext").onclick=()=>move(1);
$("tipScreenReference").onclick=()=>{
  const a=selected(),ref=tipReferenceFor(tipScreenRow(a),a);
  if(ref)zoom(ref,"texture",true);
};
for(const b of document.querySelectorAll("[data-tip-zoom]"))b.onclick=()=>zoom(selected(),b.dataset.tipZoom);
for(const b of document.querySelectorAll("[data-tip-mode]"))b.onclick=()=>setTipZoomMode(b.dataset.tipMode);
$("zoomDialog").onclose=()=>{tipZoomAsset=null;setImageSource($("zoomImage"),null);};
for(const b of document.querySelectorAll("[data-vote]"))b.onclick=()=>vote(b.dataset.vote);
for(const b of document.querySelectorAll("[data-view]"))b.onclick=()=>switchView(b.dataset.view);
for(const b of document.querySelectorAll("[data-close]"))b.onclick=()=>$(b.dataset.close).close();
document.addEventListener("keydown",e=>{
  if(view!=="review"||e.repeat||e.metaKey||e.ctrlKey||e.altKey||document.querySelector("dialog[open]")||/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)||e.target.isContentEditable)return;
  const actions={"1":()=>vote("accepted"),"2":()=>vote("rejected"),ArrowLeft:()=>move(-1),ArrowRight:()=>move(1),z:undo,Z:undo," ":zoom};
  if(e.key===" "&&e.target.tagName==="BUTTON")return;
  if(actions[e.key]){e.preventDefault();actions[e.key]();}
});
$("login").onclick=$("accessLogin").onclick=openLogin;$("loginForm").onsubmit=login;$("logout").onclick=logout;$("refresh").onclick=async()=>{await loadAssets();void pollReview();};
$("chatRefresh").onclick=loadThreads;$("composer").onsubmit=e=>{e.preventDefault();send(false);};$("ask").onclick=()=>send(true);
$("threadSearch").oninput=renderThreadList;
$("historyImport").onclick=()=>{if(session&&thread?.owner_id===session.user.id&&!importBusy)$("historyFile").click();};
$("historyFile").onchange=e=>{const f=e.target.files[0];e.target.value="";if(f)importHistory(f);};
$("message").onkeydown=e=>{if(e.key==="Enter"&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();send(false);}};
$("activationForm").onsubmit=activateAccount;
$("adminProject").onchange=$("adminThread").onchange=loadAdminMembers;
if(configured){for(const id of ["username","password","submitLogin"])$(id).disabled=false;$("loginHint").textContent="请输入已授权的完整邮箱，西湖大学账号也可输入邮箱前缀。";}
updateMode();render();
if(window.location?.hash==="#real")switchView("real");
checkActivationLink();
if(typeof window.setInterval==="function"){window.setInterval(pollThread,8000);window.setInterval(pollReview,15000);window.setInterval(()=>{if(view==="real"&&!document.hidden)void realReview?.poll();},8000);window.setInterval(()=>{if(session)void flushReviewQueue();},500);}
if(typeof window.addEventListener==="function"){
  window.addEventListener("hashchange",()=>{if(window.location.hash==="#real"&&view!=="real")switchView("real");else if(window.location.hash==="#tip"&&view==="real"){switchView("review");if(session)void loadAssets();}});
  window.addEventListener("storage",e=>{if(session&&e.key?.startsWith(reviewQueuePrefix())){restoreReviewQueue();overlayReviews();render();if(e.newValue===null)void loadAssets(true);}});
  window.addEventListener("beforeunload",e=>{if(session&&(queuedReviews.size||queueConflicts.size||realReview?.dirty())){e.preventDefault();e.returnValue="";}});
}

