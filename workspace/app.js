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
const selected = () => assets.find(a=>a.id===current);
const visible = () => assets.filter(a=>filter==="all" || a.status===filter || (filter==="pending"&&a.status==="hold"));
const message = text => { $("notice").textContent = text; };
const validStatus = s => Object.hasOwn(states,s);
const canReview = a => !session || ["owner","reviewer"].includes(projectRoles.get(a?.project_id));
function label(text, cls) { const x=document.createElement("span"); x.textContent=text; if(cls)x.className=cls; return x; }
function chooseInitialFilter(){
  filter=assets.some(a=>a.status==="pending"||a.status==="hold")?"pending":assets.some(a=>a.status==="accepted")?"accepted":"all";
  $("filter").value=filter;
}
function render() {
  const list = visible();
  if (!list.some(a=>a.id===current)) current=list[0]?.id || null;
  const a=selected(), totals={pending:0,accepted:0,rejected:0,hold:0};
  for (const row of assets) totals[row.status]++;
  $("total").textContent=assets.length; $("pending").textContent=totals.pending+totals.hold;
  $("accepted").textContent=totals.accepted; $("rejected").textContent=totals.rejected;
  $("reviewedCount").textContent=(totals.accepted+totals.rejected)+" / "+assets.length;
  $("progress").max=assets.length || 1; $("progress").value=totals.accepted+totals.rejected;
  $("assetName").textContent=a?.name || "尚未载入候选图像";
  $("assetMeta").textContent=a?.category || (a?"Preview figure":"PNG / JPEG / WebP");
  $("assetStatus").textContent=states[a?.status || "pending"]; $("assetStatus").dataset.status=a?.status || "pending";
  const index=list.findIndex(x=>x.id===current); $("position").textContent=(index+1)+" / "+list.length;
  $("export").disabled=!assets.length;
  for(const b of document.querySelectorAll("[data-vote]")) b.disabled=!a?.url||busy||!canReview(a);
  $("preview").hidden=!a?.url; $("empty").hidden=!!a?.url;
  if(a?.url) $("preview").src=a.url; else $("preview").removeAttribute("src");
  $("emptyLoad").hidden=!!session||!!a||busy;
  $("emptyLoad").textContent=configured?"成员登录":"选择本地图片";
  $("emptyTitle").textContent=busy&&!a?"正在载入候选图像":a?(a.failed?"图片读取失败":"正在载入预览图"):assets.length?(filter==="pending"?"审核完成":"当前筛选范围为空"):(session?"暂无授权候选图像":"进入图像审核");
  $("emptyText").textContent=a?(a.failed?"请在 Access & Settings 中刷新共享数据。":""):assets.length?(filter==="pending"?"全部候选图像已审核。可切换到已选出查看结果。":"切换上方筛选范围。"):(session?"新批次导入后会在此显示。":configured?"登录后自动载入共享图片；也可在设置中载入本地图。":"在设置中选择图片开始审核。");
  if(session&&a){
    const nearby=new Set(list.slice(Math.max(0,index-3),index+4).map(x=>x.id));
    for(const x of assets)if(x.url&&!nearby.has(x.id)){URL.revokeObjectURL(x.url);delete x.url;}
    if(!a.url&&!a.loading&&!a.failed)loadImage(a);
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
    const path=a.preview_path.split("/").map(encodeURIComponent).join("/");
    const r=await fetch(config.url.replace(/\/$/,"")+"/storage/v1/object/authenticated/research-previews/"+path,{headers:{apikey:config.publishableKey,Authorization:"Bearer "+token},cache:"no-store"});
    if(!r.ok)throw Error("预览图读取失败，请检查授权。");
    const blob=await r.blob(); if(!types.has(blob.type))throw Error("图片格式不支持。");
    if(epoch!==imageEpoch || !session) return;
    const list=visible(),at=list.findIndex(x=>x.id===current);
    if(at<0||!list.slice(Math.max(0,at-3),at+4).some(x=>x.id===a.id))return;
    a.url=URL.createObjectURL(blob); if(current===a.id) render();
  } catch(e){if(epoch===imageEpoch){a.failed=true;message(e.message);}} finally {a.loading=false;if(epoch===imageEpoch&&current===a.id&&a.failed)render();}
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
function exportReview(){
  const data={schema:"research-review-v1",mode:session?"shared":"local",exported_at:new Date().toISOString(),assets:assets.map(({id,external_id,preview_sha256,name,category,status,reason,note,reviewed_at,revision,project_id})=>({id,external_id,preview_sha256,name,category,status,reason,note,reviewed_at,revision,project_id}))};
  const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:"application/json"}));
  const a=document.createElement("a");a.href=url;a.download="review-"+new Date().toISOString().slice(0,10)+".json";a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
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
  message(yes?"授权模式 · 仅访问当前账号授权的项目与对话。":"本地模式 · 图片不会上传；审核后可导出 JSON。"+(configured?"共享模式需登录。":"正式共享后端尚未配置。"));
}
async function fetchAllAssets(){
  const rows=[],seen=new Set();let after=null;
  const fields="id,project_id,external_id,preview_sha256,name,category,preview_path,status,reason,note,reviewed_at,revision";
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
async function loadAssets(){
  if(!session||busy)return;busy=true;render();
  try{
    const [rows,roles]=await Promise.all([
      fetchAllAssets(),
      api("/rest/v1/workspace_members?select=project_id,role&user_id=eq."+encodeURIComponent(session.user.id))
    ]);
    clearAssets();assets=rows;projectRoles=new Map(roles.map(x=>[x.project_id,x.role]));chooseInitialFilter();message("已读取 "+rows.length+" 个授权候选。");
  }catch(e){message(e.message);}finally{busy=false;render();}
}
async function login(e){
  e.preventDefault();if(!configured||session)return;
  if(assets.length&&!confirm("登录将清空当前本地审核队列，请先导出审核记录。继续吗？"))return;
  $("submitLogin").disabled=true;
  try{
    const s=await api("/auth/v1/token?grant_type=password",{method:"POST",body:JSON.stringify({email:accountEmail($("username").value),password:$("password").value})});
    if(!s?.access_token||!s.user?.id)throw Error("未获取有效登录会话");
    session=s;clearAssets();$("password").value="";$("loginDialog").close();updateMode();await loadAssets();if(view==="chat")await loadThreads();if(view==="access")await loadAdmin();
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
$("emptyLoad").onclick=()=>{if(!session&&!busy){if(configured)openLogin();else $("files").click();}};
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
$("login").onclick=$("accessLogin").onclick=openLogin;$("loginForm").onsubmit=login;$("logout").onclick=logout;$("refresh").onclick=loadAssets;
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
if(typeof window.setInterval==="function")window.setInterval(pollThread,8000);

