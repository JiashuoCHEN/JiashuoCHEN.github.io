"use strict";
const $ = id => document.getElementById(id);
const states = {pending:"待审核",accepted:"已选出",rejected:"已筛掉",hold:"待讨论"};
const reasons = ["类别重复","同款或近似资产","几何或纹理质量","辐射或距离异常","其他"];
const config = window.RESEARCH_CONFIG || {};
const configured = /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(config.url || "") && /^sb_publishable_/.test(config.publishableKey || "");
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
let reviewBatches=[], activeBatch="legacy", localBatchFiles=new Map();
const REVIEW_BRIDGE="http://127.0.0.1:18773";
let reviewSyncBusy=false,reviewSyncSignature="",reviewSyncStatus="尚未连接本地同步桥";
let cloudPublishBusy=false;
const selected = () => assets.find(a=>a.id===current);
const batchAssets = () => activeBatch==="queue"?assets.filter(a=>!!a.review_batch_id):assets.filter(a=>(a.review_batch_id||"legacy")===activeBatch);
const selectedBatch = () => reviewBatches.find(b=>b.id===activeBatch);
const autoPreview = a => !!a?.review_batch_id && /^stereo3000_batch_\d{3}$/.test(reviewBatches.find(b=>b.id===a.review_batch_id)?.batch_key||"");
const localBridgeAllowed = () => window.location?.origin==="https://jiashuochen.github.io";
const hasOwnerRole = () => [...projectRoles.values()].includes("owner");
const canUseBridge = a => autoPreview(a)&&localBridgeAllowed()&&projectRoles.get(a.project_id)==="owner";
const cloudReady = a => !!a?.review_copy_ready_at&&!!a.review_copy_sha256;
const visible = () => batchAssets().filter(a=>filter==="all" || a.status===filter || (filter==="pending"&&a.status==="hold"));
const message = text => { $("notice").textContent = text; };
const validStatus = s => Object.hasOwn(states,s);
const canReview = a => !session || (!reviewBatches.find(b=>b.id===a?.review_batch_id)?.finalized_at&&["owner","reviewer"].includes(projectRoles.get(a?.project_id)));
function label(text, cls) { const x=document.createElement("span"); x.textContent=text; if(cls)x.className=cls; return x; }
function chooseInitialFilter(){
  const rows=batchAssets();
  filter=activeBatch==="queue"?"pending":rows.some(a=>a.status==="pending"||a.status==="hold")?"pending":rows.some(a=>a.status==="accepted")?"accepted":"all";
  $("filter").value=filter;
}
function renderBatchSelector(){
  const control=$("reviewBatch");control.replaceChildren();
  const options=[{id:"queue",batch_key:"新候选 · 连续审核"},{id:"legacy",batch_key:"历史候选"},...reviewBatches];
  for(const b of options){const opt=document.createElement("option");opt.value=b.id;opt.textContent=b.batch_key+(b.finalized_at?" · 已完成":"");control.append(opt);}
  control.value=activeBatch;control.hidden=!session||!reviewBatches.length;
}
function render() {
  const list = visible();
  if (!list.some(a=>a.id===current)) current=list[0]?.id || null;
  const a=selected(), batch=selectedBatch(), rows=batchAssets(),totals={pending:0,accepted:0,rejected:0,hold:0};
  for (const row of rows) totals[row.status]++;
  $("total").textContent=rows.length; $("pending").textContent=totals.pending+totals.hold;
  $("accepted").textContent=totals.accepted; $("rejected").textContent=totals.rejected;
  $("reviewedCount").textContent=(totals.accepted+totals.rejected)+" / "+rows.length;
  $("progress").max=rows.length || 1; $("progress").value=totals.accepted+totals.rejected;
  $("assetName").textContent=a?.name || "尚未载入候选图像";
  $("assetMeta").textContent=a?.category || (a?"Preview figure":"PNG / JPEG / WebP");
  $("assetStatus").textContent=states[a?.status || "pending"]; $("assetStatus").dataset.status=a?.status || "pending";
  const index=list.findIndex(x=>x.id===current); $("position").textContent=(index+1)+" / "+list.length;
  $("export").disabled=!rows.length||busy;
  $("finalBatch").disabled=!session||!batch||busy||projectRoles.get(batch.project_id)!=="owner"||totals.pending+totals.hold>0;
  const allNew=assets.filter(x=>x.review_batch_id);
  const ready=allNew.filter(cloudReady).length;
  $("cloudCopyLoad").hidden=!session||!hasOwnerRole();
  $("cloudCopyLoad").disabled=cloudPublishBusy||busy||!allNew.length||ready===allNew.length;
  if(!cloudPublishBusy)$("cloudCopyStatus").textContent="私有云端审核图 "+ready+" / "+allNew.length;
  $("batchStatus").textContent=activeBatch==="queue"?"新增候选 · "+rows.length+" 张 · 云端可用 "+rows.filter(cloudReady).length+" 张；最终清单可按批次冻结":batch?batch.batch_key+" · "+rows.length+" 张 · 云端可用 "+rows.filter(cloudReady).length+" 张"+(batch.finalized_at?" · 已冻结":""):"当前为历史候选图。";
  for(const b of document.querySelectorAll("[data-vote]")) b.disabled=!a?.url||busy||!canReview(a);
  $("preview").hidden=!a?.url; $("empty").hidden=!!a?.url;
  if(a?.url) $("preview").src=a.url; else $("preview").removeAttribute("src");
  const waitingCloud=!!session&&!!a?.review_batch_id&&!cloudReady(a)&&!localBatchFiles.has(a.review_batch_id)&&!canUseBridge(a);
  const needsFiles=!!session&&!!a?.review_batch_id&&!cloudReady(a)&&!localBatchFiles.has(a.review_batch_id)&&(!canUseBridge(a)||a.failed);
  $("emptyLoad").hidden=busy||(!needsFiles&&(!!session||!!a));
  $("emptyLoad").textContent=needsFiles?"手动连接原图（备用）":configured?"成员登录":"选择本地图片";
  $("emptyTitle").textContent=waitingCloud?"云端审核图尚未发布":needsFiles?"等待管理员发布审核图":busy&&!a?"正在载入候选图像":a?(a.failed?"图片读取失败":cloudReady(a)?"正在载入共享审核图":"正在载入本地原图"):rows.length?(filter==="pending"?"审核完成":"当前筛选范围为空"):(session?"等待新候选同步":"进入图像审核");
  $("emptyText").textContent=needsFiles?"管理员发布后将自动载入；如已有本地批次文件夹，也可手动连接。":a?(a.failed?"请在 Access & Settings 中刷新共享数据。":""):rows.length?(filter==="pending"?"当前无待审核图片。新批次将自动加入队列。":"切换上方筛选范围。"):(session?"新候选到达后自动同步。":configured?"登录后自动载入共享图片；也可在设置中载入本地图。":"在设置中选择图片开始审核。");
  if(session&&a){
    const nearby=new Set(list.slice(Math.max(0,index-3),index+4).map(x=>x.id));
    for(const x of assets)if(x.url&&!nearby.has(x.id)){URL.revokeObjectURL(x.url);delete x.url;}
    if(!needsFiles&&!a.url&&!a.loading&&!a.failed)loadImage(a);
    if(a.url)for(const x of list.slice(index+1,index+3))if(!x.url&&!x.loading&&!x.failed)loadImage(x);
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
async function loadImage(a) {
  a.loading=true; const epoch=imageEpoch, token=session?.access_token;
  try {
    let blob;
    if(a.review_batch_id){
      const entry=localBatchFiles.get(a.review_batch_id)?.get(a.external_id);
      if(cloudReady(a)){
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
      const path=a.preview_path.split("/").map(encodeURIComponent).join("/");
      const r=await fetch(config.url.replace(/\/$/,"")+"/storage/v1/object/authenticated/research-previews/"+path,{headers:{apikey:config.publishableKey,Authorization:"Bearer "+token},cache:"no-store"});
      if(!r.ok)throw Error("预览图读取失败，请检查授权。");
      blob=await r.blob();
    }
    if(!types.has(blob.type)&&!(a.review_batch_id&&blob.name?.endsWith(".png")))throw Error("图片格式不支持。");
    if(epoch!==imageEpoch || !session) return;
    const list=visible(),at=list.findIndex(x=>x.id===current);
    if(at<0||!list.slice(Math.max(0,at-3),at+4).some(x=>x.id===a.id))return;
    a.url=URL.createObjectURL(blob); if(current===a.id) render();
  } catch(e){if(epoch===imageEpoch){a.failed=true;message(e.message);}} finally {a.loading=false;if(epoch===imageEpoch&&current===a.id&&a.failed)render();}
}
function clearAssets(){imageEpoch++; for(const a of assets)if(a.url)URL.revokeObjectURL(a.url);assets=[];current=null;history=[];saved.clear();}
async function hash(f){const raw=await crypto.subtle.digest("SHA-256",await f.arrayBuffer());return [...new Uint8Array(raw)].map(n=>n.toString(16).padStart(2,"0")).join("");}
async function encodeReviewCopy(file){
  const bitmap=await createImageBitmap(file);
  try{
    if(bitmap.width!==2560||bitmap.height!==960)throw Error("原图尺寸不符");
    const canvas=document.createElement("canvas");canvas.width=1280;canvas.height=480;
    const ctx=canvas.getContext("2d",{alpha:false});if(!ctx)throw Error("浏览器图像转换不可用");
    ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality="high";
    ctx.drawImage(bitmap,0,0,1280,480);
    const copy=await new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(Error("WebP 转换失败")),"image/webp",0.86));
    if(copy.type!=="image/webp"||copy.size>240000||!copy.size)throw Error("审核副本编码不符合限制");
    return copy;
  }finally{bitmap.close();}
}
async function publishReviewCopies(files){
  if(!session||!hasOwnerRole()||cloudPublishBusy||busy)return;
  const ownerSession=session,rows=assets.filter(a=>a.review_batch_id&&projectRoles.get(a.project_id)==="owner"&&!cloudReady(a));
  if(!rows.length){message("所有审核图已发布。");return;}
  const originals=new Map();
  for(const f of files){if(/\.png$/i.test(f.name)){if(originals.has(f.name))throw Error("原图文件名重复，请选择单一 png 目录");originals.set(f.name,f);}}
  const missing=rows.filter(a=>!originals.has(a.external_id+".png"));
  if(missing.length){message("所选文件夹缺少 "+missing.length+" 张候选原图，请选择完整 png 目录。");return;}
  if(!confirm("发布 "+rows.length+" 张私有审核副本（1280×480 WebP）。原始 PNG 不上传，已有审核决定不变。继续？"))return;
  cloudPublishBusy=true;render();
  let cursor=0,done=0,failed=0,fatal=false;const failures=[];
  const origin=config.url.replace(/\/$/,"");
  async function worker(){
    while(cursor<rows.length&&!fatal&&session===ownerSession){
      const a=rows[cursor++],f=originals.get(a.external_id+".png");
      try{
        if(f.size!==Number(a.preview_bytes)||await hash(f)!==a.preview_sha256)throw Error("原图 SHA-256 不一致");
        const copy=await encodeReviewCopy(f),copyHash=await hash(copy);
        const obj="/storage/v1/object/research-review-copies/"+a.project_id+"/"+a.id+".webp";
        const headers={apikey:config.publishableKey,Authorization:"Bearer "+ownerSession.access_token};
        const uploaded=await fetch(origin+obj,{method:"POST",headers:{...headers,"Content-Type":"image/webp","x-upsert":"false"},body:copy,signal:AbortSignal.timeout(45000)});
        if(uploaded.status===401){fatal=true;throw Error("登录会话已过期，请重新登录后继续");}
        if(!uploaded.ok&&![400,409].includes(uploaded.status))throw Error("上传失败 ("+uploaded.status+")");
        // Read back the exact object even when a previous upload succeeded but metadata publication was interrupted.
        const read=await fetch(origin+obj.replace("/object/","/object/authenticated/"),{headers,cache:"no-store",signal:AbortSignal.timeout(45000)});
        if(!read.ok)throw Error("回读失败 ("+read.status+")");
        const stored=await read.blob();
        if(stored.size!==copy.size||await hash(stored)!==copyHash)throw Error("已存储副本与本地编码不一致，不覆盖");
        await api("/rest/v1/rpc/workspace_publish_review_copy",{method:"POST",body:JSON.stringify({p_asset:a.id,p_original_sha256:a.preview_sha256,p_copy_sha256:copyHash,p_bytes:copy.size})});
        if(a.url){URL.revokeObjectURL(a.url);delete a.url;}
        a.review_copy_ready_at=new Date().toISOString();a.review_copy_sha256=copyHash;a.review_copy_bytes=copy.size;delete a.failed;
        done++;
      }catch(e){failed++;if(failures.length<8)failures.push(a.external_id+": "+e.message);}
      $("cloudCopyStatus").textContent="发布 "+done+" / "+rows.length+" · 失败 "+failed+(fatal?" · 请重新登录后继续":"");
    }
  }
  try{await Promise.all(Array.from({length:6},worker));}
  finally{cloudPublishBusy=false;await loadAssets(true);message("本轮发布 "+done+" 张，失败 "+failed+" 张。"+(failures.length?failures.join("；"):"")+" 可再次选择相同目录续传。");render();}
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
  if(session&&selectedBatch())return exportBatch(false);
  const data={schema:"research-review-v1",mode:session?"shared":"local",exported_at:new Date().toISOString(),assets:batchAssets().map(({id,external_id,preview_sha256,name,category,status,reason,note,reviewed_at,revision,project_id})=>({id,external_id,preview_sha256,name,category,status,reason,note,reviewed_at,revision,project_id}))};
  downloadJson(data,"review-"+new Date().toISOString().slice(0,10)+".json");
}
function move(delta){if(busy)return;const list=visible(),i=list.findIndex(x=>x.id===current);if(list[i+delta]){current=list[i+delta].id;render();}}
async function vote(status){
  const a=selected();if(!a?.url||busy||!["accepted","rejected"].includes(status)||!canReview(a))return;
  const list=visible(),i=list.indexOf(a),next=list[i+1]?.id || list[i-1]?.id || a.id;
  if(a.status===status){current=next;render();return;}
  const change={status,reason:"Manual review",note:a.note||""};
  busy=true;render();
  try{
    if(session){
      const prior={id:a.id,status:a.status,reason:a.reason,note:a.note,reviewed_at:a.reviewed_at};
      const response=await api("/rest/v1/rpc/review_workspace_asset",{method:"POST",body:JSON.stringify({p_asset:a.id,p_status:status,p_reason:change.reason,p_note:change.note,p_revision:a.revision})});
      const row=Array.isArray(response)?response[0]:response;if(!row||row.id!==a.id)throw Error("未收到有效审核结果");
      Object.assign(a,row);
      history.push({...prior,revision:a.revision});
    }else{
      history.push({id:a.id,status:a.status,reason:a.reason,note:a.note,reviewed_at:a.reviewed_at});
      Object.assign(a,change,{reviewed_at:new Date().toISOString()});
    }
    current=next;message(states[status]+" · "+a.name);
  }catch(e){message(e.message+"；如遇并发修改请刷新后重试。");}
  finally{busy=false;render();}
}
async function undo(){
  if(busy)return;const row=history[history.length-1];if(!row)return;const a=assets.find(x=>x.id===row.id);if(!a||!canReview(a))return;
  if(session){
    if(a.revision!==row.revision){message("该场景已被修改，请刷新后再审核。");return;}
    busy=true;render();
    try{
      const response=await api("/rest/v1/rpc/review_workspace_asset",{method:"POST",body:JSON.stringify({p_asset:a.id,p_status:row.status,p_reason:row.reason,p_note:row.note,p_revision:row.revision})});
      const result=Array.isArray(response)?response[0]:response;
      if(!result||result.id!==a.id)throw Error("撤销未获确认");
      Object.assign(a,result);history.pop();
      const earlier=history.findLast(x=>x.id===a.id);if(earlier)earlier.revision=a.revision;
    }catch(e){message(e.message+"；如遇并发修改请刷新。");return;}
    finally{busy=false;render();}
  }else{history.pop();Object.assign(a,row);}
  filter=row.status==="hold"?"pending":row.status;$("filter").value=filter;current=a.id;render();message("已撤销上一条审核。");
}
function zoom(){const a=selected();if(!a?.url)return;$("zoomImage").src=a.url;$("zoomDialog").showModal();}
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
  if(!yes){reviewBatches=[];localBatchFiles.clear();activeBatch="legacy";reviewSyncSignature="";reviewSyncStatus="尚未连接本地同步桥";renderBatchSelector();}
  message(yes?"授权模式 · 仅访问当前账号授权的项目与对话。":"本地模式 · 图片不会上传；审核后可导出 JSON。"+(configured?"共享模式需登录。":"正式共享后端尚未配置。"));
}
async function fetchAllAssets(){
  const rows=[],seen=new Set();let after=null;
  const fields="id,project_id,external_id,preview_sha256,preview_bytes,review_batch_id,review_copy_sha256,review_copy_bytes,review_copy_ready_at,name,category,preview_path,status,reason,note,reviewed_at,revision";
  for(;;){
    const page=await api("/rest/v1/workspace_assets?select="+fields+"&order=id.asc&limit=500"+(after?"&id=gt."+encodeURIComponent(after):""));
    if(!Array.isArray(page))throw Error("候选清单读取失败");
    if(!page.length)break;
    for(const row of page){if(seen.has(row.id))throw Error("候选清单分页重复");seen.add(row.id);rows.push(row);}
    after=page[page.length-1].id;
    if(page.length<500)break;
  }
  return rows.sort((a,b)=>a.name.localeCompare(b.name)||a.id.localeCompare(b.id));
}
async function loadAssets(preserve=false){
  if(!session||busy)return;const loginSession=session;busy=true;render();
  try{
    const [rows,roles,batches]=await Promise.all([
      fetchAllAssets(),
      api("/rest/v1/workspace_members?select=project_id,role&user_id=eq."+encodeURIComponent(session.user.id)),
      api("/rest/v1/workspace_review_batches?select=id,project_id,batch_key,manifest_sha256,candidate_count,frame_index,finalized_at&order=created_at.desc")
    ]);
    if(session!==loginSession)return;
    if(preserve){
      const old=new Map(assets.map(a=>[a.id,a]));
      assets=rows.map(r=>{const a=old.get(r.id);if(!a||a.preview_sha256!==r.preview_sha256||a.preview_bytes!==r.preview_bytes||a.review_copy_sha256!==r.review_copy_sha256){if(a?.url)URL.revokeObjectURL(a.url);old.delete(r.id);return r;}old.delete(r.id);Object.assign(a,r);return a;});
      for(const a of old.values())if(a.url)URL.revokeObjectURL(a.url);
    }else{clearAssets();assets=rows;}
    projectRoles=new Map(roles.map(x=>[x.project_id,x.role]));reviewBatches=batches;
    if(!reviewBatches.length)activeBatch="legacy";
    else if((!preserve&&activeBatch==="legacy")||(activeBatch!=="queue"&&activeBatch!=="legacy"&&!reviewBatches.some(b=>b.id===activeBatch)))activeBatch="queue";
    for(const id of localBatchFiles.keys())if(!reviewBatches.some(b=>b.id===id))localBatchFiles.delete(id);
    renderBatchSelector();if(!preserve)chooseInitialFilter();
    if(!preserve)message("已读取 "+rows.length+" 个授权候选。新候选默认只显示待审核。");
  }catch(e){message(e.message);}finally{busy=false;render();}
}
async function pollReview(){
  if(!session||reviewSyncBusy||cloudPublishBusy)return;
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
    if(!busy&&(signature!==reviewSyncSignature||result.added||result.row_count!==assets.length||assets.some(a=>a.review_batch_id&&!cloudReady(a)))){
      await loadAssets(true);
      if(session!==loginSession)return;
      reviewSyncSignature=signature;
    }
    if(!busy){
      const avail=new Set(result.available);
      for(const a of assets)if(a.failed&&autoPreview(a)&&avail.has(a.external_id))delete a.failed;
      render();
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
session=s;clearAssets();$("password").value="";$("loginDialog").close();updateMode();await loadAssets();void pollReview();if(view==="chat")await loadThreads();if(view==="access")await loadAdmin();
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
  if(busy||chatBusy||importBusy||cloudPublishBusy){message("正在提交，请完成后退出。");return;}
  try{await api("/auth/v1/logout",{method:"POST"});}catch{}
  session=null;clearAssets();projectRoles.clear();chatEpoch++;thread=null;threadList=[];chatRows=[];olderAvailable=false;lastThreadSignature="";$("messages").replaceChildren();$("threads").replaceChildren();$("threadTitle").textContent="Shared conversations";$("threadStatus").textContent="请登录以查看授权会话";$("sourceLink").hidden=$("historyImport").hidden=true;$("sourceLink").removeAttribute("href");$("message").value="";$("send").disabled=$("message").disabled=$("ask").disabled=true;$("zoomImage").removeAttribute("src");updateMode();render();renderThreadList();renderThreadMessages([],true);
}
function switchView(v){
  view=v;const names={review:"Dataset Review",chat:"Shared Conversations",access:"Access & Settings"};
  for(const name of Object.keys(names))$(name+"-view").hidden=name!==v;
  for(const b of document.querySelectorAll("[data-view]"))b.classList.toggle("active",b.dataset.view===v);
  $("title").textContent=names[v];if(v==="chat"&&session)loadThreads();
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
$("batchFolder").onchange=e=>{const files=[...e.target.files];e.target.value="";if(files.length)attachReviewBatch(files);};
$("finalBatch").onclick=()=>exportBatch(true);
$("reviewBatch").onchange=e=>{if(busy){e.target.value=activeBatch;return;}activeBatch=e.target.value;current=null;history=[];imageEpoch++;for(const a of assets){if(a.url){URL.revokeObjectURL(a.url);delete a.url;}a.loading=false;delete a.failed;}chooseInitialFilter();render();};
$("files").onchange=e=>{const files=[...e.target.files];e.target.value="";importImages(files);};
$("restore").onclick=()=>{if(!session&&!busy)$("reviewFile").click();};
$("reviewFile").onchange=e=>{const f=e.target.files[0];e.target.value="";if(f)importReview(f);};
$("export").onclick=exportReview;$("preview").onclick=zoom;
$("filter").onchange=e=>{if(busy){e.target.value=filter;return;}filter=e.target.value;render();};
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
checkActivationLink();
if(typeof window.setInterval==="function"){window.setInterval(pollThread,8000);window.setInterval(pollReview,15000);}

