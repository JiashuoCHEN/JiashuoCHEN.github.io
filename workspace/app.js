"use strict";
const $ = id => document.getElementById(id);
const states = {pending:"待审核",accepted:"已选出",rejected:"已筛掉",hold:"待讨论"};
const reasons = ["类别重复","同款或近似资产","几何或纹理质量","辐射或距离异常","其他"];
const config = window.RESEARCH_CONFIG || {};
const configured = /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(config.url || "") && /^sb_publishable_/.test(config.publishableKey || "");
// Auth uses a synthetic internal email identifier; users enter only a username.
// This suffix is reserved for non-deliverable account aliases, not email recovery.
const accountSuffix = "@workspace.example.com";
function accountEmail(value) {
  const name = String(value).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{2,31}$/.test(name)) throw Error("用户名格式无效");
  return name + accountSuffix;
}
function accountName(email) {
  const value = String(email || "");
  return value.endsWith(accountSuffix) ? value.slice(0, -accountSuffix.length) : value;
}
const types = new Set(["image/png","image/jpeg","image/webp"]);
let assets = [], current = null, history = [], saved = new Map(), filter = "all", session = null, projectRoles = new Map(), view = "review", busy = false, imageEpoch = 0, chatEpoch = 0, thread = null, chatBusy = false;
const selected = () => assets.find(a=>a.id===current);
const visible = () => assets.filter(a=>filter==="all" || a.status===filter);
const message = text => { $("notice").textContent = text; };
const validStatus = s => Object.hasOwn(states,s);
const canReview = a => !session || ["owner","reviewer"].includes(projectRoles.get(a?.project_id));
function label(text, cls) { const x=document.createElement("span"); x.textContent=text; if(cls)x.className=cls; return x; }
function chip(s) { const x=label(states[s] || s,"status-chip"); x.dataset.status=s; return x; }
function render() {
  const list = visible();
  if (!list.some(a=>a.id===current)) current=list[0]?.id || null;
  const a=selected(), totals={pending:0,accepted:0,rejected:0,hold:0};
  for (const row of assets) totals[row.status]++;
  $("total").textContent=assets.length; $("pending").textContent=totals.pending+totals.hold;
  $("accepted").textContent=totals.accepted; $("rejected").textContent=totals.rejected;
  $("progress").max=assets.length || 1; $("progress").value=totals.accepted+totals.rejected;
  $("assetName").textContent=a?.name || "尚未载入候选图像";
  $("assetMeta").textContent=a?.category || (a?"Preview figure":"PNG / JPEG / WebP");
  $("assetStatus").textContent=states[a?.status || "pending"]; $("assetStatus").dataset.status=a?.status || "pending";
  const index=list.findIndex(x=>x.id===current); $("position").textContent=(index+1)+" / "+list.length;
  $("prev").disabled=busy||index<=0; $("next").disabled=busy||index<0||index>=list.length-1;
  $("export").disabled=!assets.length; $("zoom").disabled=!a?.url;
  $("reason").disabled=$("note").disabled=!a||busy||!canReview(a);
  $("reason").value=a?.reason || ""; $("note").value=a?.note || "";
  for(const b of document.querySelectorAll("[data-vote]")) b.disabled=!a||busy||!canReview(a);
  $("undo").disabled=!!session||!history.length||busy;
  $("queue").replaceChildren();
  for (const x of list) {
    const b=document.createElement("button"); b.type="button";
    b.classList.toggle("current",x.id===current); b.disabled=busy;
    b.append(label(x.name),chip(x.status)); b.onclick=()=>{current=x.id;render();}; $("queue").append(b);
  }
  if(!list.length) $("queue").append(label("当前队列为空","hint inset"));
  $("preview").hidden=!a?.url; $("empty").hidden=!!a?.url;
  if(a?.url) $("preview").src=a.url; else $("preview").removeAttribute("src");
  if(session && a && !a.url && !a.loading && !a.failed) loadImage(a);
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
    const path=a.preview_path.split("/").map(encodeURIComponent).join("/");
    const r=await fetch(config.url.replace(/\/$/,"")+"/storage/v1/object/authenticated/research-previews/"+path,{headers:{apikey:config.publishableKey,Authorization:"Bearer "+token},cache:"no-store"});
    if(!r.ok)throw Error("预览图读取失败，请检查授权。");
    const blob=await r.blob(); if(!types.has(blob.type))throw Error("图片格式不支持。");
    if(epoch!==imageEpoch || !session) return;
    a.url=URL.createObjectURL(blob); if(current===a.id) render();
  } catch(e){if(epoch===imageEpoch){a.failed=true;message(e.message);}} finally {a.loading=false;}
}
function clearAssets(){imageEpoch++; for(const a of assets)if(a.url)URL.revokeObjectURL(a.url);assets=[];current=null;history=[];saved.clear();}
async function hash(f){const raw=await crypto.subtle.digest("SHA-256",await f.arrayBuffer());return [...new Uint8Array(raw)].map(n=>n.toString(16).padStart(2,"0")).join("");}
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
    filter="all";$("filter").value="all";message("已载入 "+count+" 张；相同 SHA-256 内容自动跳过。"+(errors?" 跳过 "+errors+" 张无效或超过 50 MB 的文件。":"")+" 图片未上传。");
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
      const record={status:row.status,reason:reasons.includes(row.reason)?row.reason:"",note:typeof row.note==="string"?row.note.slice(0,3000):"",reviewed_at:typeof row.reviewed_at==="string"?row.reviewed_at:null};
      saved.set(row.id,record);const a=assets.find(x=>x.id===row.id);if(a)Object.assign(a,record);n++;
    }
    history=[];render();message("导入 "+n+" 条审核记录，按图片 SHA-256 匹配；未载入的图片将在载入时恢复。");
  }catch(e){message("导入失败："+e.message);}
}
function exportReview(){
  const data={schema:"research-review-v1",mode:session?"shared":"local",exported_at:new Date().toISOString(),assets:assets.map(({id,name,category,status,reason,note,reviewed_at,revision,project_id})=>({id,name,category,status,reason,note,reviewed_at,revision,project_id}))};
  const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:"application/json"}));
  const a=document.createElement("a");a.href=url;a.download="review-"+new Date().toISOString().slice(0,10)+".json";a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
function move(delta){if(busy)return;const list=visible(),i=list.findIndex(x=>x.id===current);if(list[i+delta]){current=list[i+delta].id;render();}}
async function vote(status){
  const a=selected();if(!a||busy||!validStatus(status)||!canReview(a))return;
  const list=visible(),i=list.indexOf(a),next=list[i+1]?.id || list[i-1]?.id || a.id;
  const change={status,reason:$("reason").value,note:$("note").value.trim()};
  busy=true;render();
  try{
    if(session){
      const response=await api("/rest/v1/rpc/review_workspace_asset",{method:"POST",body:JSON.stringify({p_asset:a.id,p_status:status,p_reason:change.reason,p_note:change.note,p_revision:a.revision})});
      const row=Array.isArray(response)?response[0]:response;if(!row||row.id!==a.id)throw Error("未收到有效审核结果");
      Object.assign(a,row);
    }else{
      history.push({id:a.id,status:a.status,reason:a.reason,note:a.note,reviewed_at:a.reviewed_at});
      Object.assign(a,change,{reviewed_at:new Date().toISOString()});
    }
    current=next;message(states[status]+" · "+a.name);
  }catch(e){message(e.message+"；如遇并发修改请刷新后重试。");}
  finally{busy=false;render();}
}
function undo(){if(session||busy)return;const row=history.pop();if(!row)return;const a=assets.find(x=>x.id===row.id);if(!a)return;Object.assign(a,row);filter="all";$("filter").value=filter;current=a.id;render();message("已撤销上一条审核。");}
function zoom(){const a=selected();if(!a?.url)return;$("zoomImage").src=a.url;$("zoomDialog").showModal();}
function openLogin(){$("loginError").textContent="";$("loginDialog").showModal();}
function updateMode(){
  const yes=!!session;
  $("login").hidden=$("accessLogin").hidden=yes;$("logout").hidden=!yes;
  $("load").hidden=$("restore").hidden=$("emptyLoad").hidden=yes;$("refresh").hidden=!yes;
  $("chatRefresh").disabled=!yes;$("mode").textContent=yes?"AUTHORIZED":"LOCAL PREVIEW";
  $("account").textContent=yes?accountName(session.user.email):"未登录";
  $("backend").textContent=yes?"已登录":configured?"已配置 · 待登录":"待配置";
  message(yes?"授权模式 · 仅访问当前账号授权的项目与对话。":"本地模式 · 图片不会上传；审核后可导出 JSON。"+(configured?"共享模式需登录。":"正式共享后端尚未配置。"));
}
async function loadAssets(){
  if(!session||busy)return;busy=true;render();
  try{
    const [rows,roles]=await Promise.all([
      api("/rest/v1/workspace_assets?select=id,project_id,name,category,preview_path,status,reason,note,reviewed_at,revision&order=name.asc&limit=1000"),
      api("/rest/v1/workspace_members?select=project_id,role&user_id=eq."+encodeURIComponent(session.user.id))
    ]);
    clearAssets();assets=rows;projectRoles=new Map(roles.map(x=>[x.project_id,x.role]));filter="all";$("filter").value="all";message("已读取 "+rows.length+" 个授权候选。");
  }catch(e){message(e.message);}finally{busy=false;render();}
}
async function login(e){
  e.preventDefault();if(!configured||session)return;
  if(assets.length&&!confirm("登录将清空当前本地审核队列，请先导出审核记录。继续吗？"))return;
  $("submitLogin").disabled=true;
  try{
    const s=await api("/auth/v1/token?grant_type=password",{method:"POST",body:JSON.stringify({email:accountEmail($("username").value),password:$("password").value})});
    if(!s?.access_token||!s.user?.id)throw Error("未获取有效登录会话");
    session=s;clearAssets();$("password").value="";$("loginDialog").close();updateMode();await loadAssets();if(view==="chat")await loadThreads();
  }catch(e){$("loginError").textContent=e.message+"。请联系管理员检查账户。";}finally{$("password").value="";$("submitLogin").disabled=false;}
}
async function logout(){
  if(busy||chatBusy){message("正在提交，请完成后退出。");return;}
  try{await api("/auth/v1/logout",{method:"POST"});}catch{}
  session=null;clearAssets();projectRoles.clear();chatEpoch++;thread=null;$("messages").replaceChildren();$("threads").replaceChildren();$("threadTitle").textContent="选择会话";$("message").value="";$("send").disabled=$("message").disabled=$("ask").disabled=true;$("zoomImage").removeAttribute("src");updateMode();render();
}
function switchView(v){
  view=v;const names={review:"Dataset Review",chat:"Shared Conversations",access:"Access & Settings"};
  for(const name of Object.keys(names))$(name+"-view").hidden=name!==v;
  for(const b of document.querySelectorAll("[data-view]"))b.classList.toggle("active",b.dataset.view===v);
  $("title").textContent=names[v];if(v==="chat"&&session)loadThreads();
}
async function loadThreads(){
  if(!session)return;const epoch=++chatEpoch;
  try{
    const rows=await api("/rest/v1/workspace_threads?select=id,title&order=created_at.desc&limit=100");
    if(epoch!==chatEpoch||!session)return;
    $("threads").replaceChildren();
    for(const t of rows){const b=document.createElement("button");b.type="button";b.append(label(t.title));b.onclick=()=>openThread(t);$("threads").append(b);}
    if(thread&&rows.some(t=>t.id===thread.id))await openThread(thread);else{thread=null;$("messages").replaceChildren();$("threadTitle").textContent="选择会话";$("message").disabled=$("send").disabled=$("ask").disabled=true;}
    if(!rows.length)$("threads").append(label("暂无授权会话","hint inset"));
  }catch(e){message(e.message);}
}
async function openThread(t){
  if(!session||chatBusy)return;const epoch=++chatEpoch;thread=t;$("threadTitle").textContent=t.title;$("messages").replaceChildren();$("message").disabled=$("send").disabled=$("ask").disabled=true;
  try{
    const [rows,perms]=await Promise.all([
      api("/rest/v1/workspace_messages?select=role,body,created_at&thread_id=eq."+encodeURIComponent(t.id)+"&order=created_at.desc,id.desc&limit=200"),
      api("/rest/v1/workspace_thread_members?select=can_chat&thread_id=eq."+encodeURIComponent(t.id)+"&user_id=eq."+encodeURIComponent(session.user.id))
    ]);
    if(epoch!==chatEpoch||!session)return;
    for(const m of rows.reverse()){const d=document.createElement("article");d.className="message "+(m.role==="assistant"?"assistant":"");const head=document.createElement("small");head.textContent=(m.role==="assistant"?"AI Assistant":"Member")+" · "+new Date(m.created_at).toLocaleString();d.append(head,label(m.body));$("messages").append(d);}
    if(!rows.length)$("messages").append(label("暂无消息","hint"));
    $("messages").scrollTop=$("messages").scrollHeight;
    const allowed=perms[0]?.can_chat===true;
    $("message").disabled=$("send").disabled=!allowed;
    $("ask").disabled=!allowed||!config.aiEnabled;$("ask").textContent=config.aiEnabled?"请求 AI":"请求 AI（待启用）";
  }catch(e){message(e.message);}
}
async function send(ask){
  const t=thread,body=$("message").value.trim();if(!session||!t||!body||chatBusy||$("message").disabled)return;
  chatBusy=true;$("send").disabled=$("ask").disabled=true;
  try{
    await api("/rest/v1/workspace_messages",{method:"POST",body:JSON.stringify({thread_id:t.id,author_id:session.user.id,role:"user",body})});
    $("message").value="";
    if(ask&&config.aiEnabled)await api("/functions/v1/research-chat",{method:"POST",body:JSON.stringify({thread_id:t.id})});
    message("消息已提交。");
  }catch(e){message(e.message+"；请刷新会话确认消息是否已提交。");}
  finally{chatBusy=false;if(thread?.id===t.id)await openThread(t);}
}
$("load").onclick=$("emptyLoad").onclick=()=>{if(!session&&!busy)$("files").click();};
$("files").onchange=e=>{const files=[...e.target.files];e.target.value="";importImages(files);};
$("restore").onclick=()=>{if(!session&&!busy)$("reviewFile").click();};
$("reviewFile").onchange=e=>{const f=e.target.files[0];e.target.value="";if(f)importReview(f);};
$("export").onclick=exportReview;$("prev").onclick=()=>move(-1);$("next").onclick=()=>move(1);$("zoom").onclick=$("preview").onclick=zoom;$("undo").onclick=undo;
$("filter").onchange=e=>{if(busy){e.target.value=filter;return;}filter=e.target.value;render();};
for(const b of document.querySelectorAll("[data-vote]"))b.onclick=()=>vote(b.dataset.vote);
for(const b of document.querySelectorAll("[data-view]"))b.onclick=()=>switchView(b.dataset.view);
for(const b of document.querySelectorAll("[data-close]"))b.onclick=()=>$(b.dataset.close).close();
document.addEventListener("keydown",e=>{
  if(view!=="review"||e.repeat||e.metaKey||e.ctrlKey||e.altKey||document.querySelector("dialog[open]")||/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)||e.target.isContentEditable)return;
  const actions={"1":()=>vote("accepted"),"2":()=>vote("rejected"),"3":()=>vote("hold"),ArrowLeft:()=>move(-1),ArrowRight:()=>move(1),z:undo,Z:undo," ":zoom};
  if(e.key===" "&&e.target.tagName==="BUTTON")return;
  if(actions[e.key]){e.preventDefault();actions[e.key]();}
});
$("login").onclick=$("accessLogin").onclick=openLogin;$("loginForm").onsubmit=login;$("logout").onclick=logout;$("refresh").onclick=loadAssets;
$("chatRefresh").onclick=loadThreads;$("composer").onsubmit=e=>{e.preventDefault();send(false);};$("ask").onclick=()=>send(true);
if(configured){for(const id of ["username","password","submitLogin"])$(id).disabled=false;$("loginHint").textContent="请使用管理员创建的网站独立用户名和密码。";}
updateMode();render();

