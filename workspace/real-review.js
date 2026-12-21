"use strict";
(() => {
  const states={pending:"待审核",accepted:"通过",rejected:"淘汰",hold:"待复核"};
  const mimeTypes=new Set(["image/webp","image/jpeg","image/png"]);
  const clone=x=>JSON.parse(JSON.stringify(x));
  const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const tokens=x=>Array.isArray(x)?x.filter(v=>typeof v==="string"):[];
  const time=(seconds)=>Number.isFinite(seconds)?Number(seconds).toFixed(3)+" s":"—";
  const sourcePattern=/^(.*?)?(\d{3})_(\d{2})-(\d+)$/;
  const v2SourcePattern=/^v2_([A-Za-z][A-Za-z0-9]*)_(\d{2,3}(?:[pP]\d{1,2})?)_(\d{1,2}(?:[pP]\d{1,2})?)-(\d{1,6})$/;
  const batches={v2:"TIP v2",v1:"TIP 首批"};
  const scopes={...batches,all:"全部批次"};
  const batchFor=a=>a.external_id?.startsWith("v2_")?"v2":"v1";
  const frameRole=i=>i===0||i===10?"active":"passive";
  const flagNames={
    nonuniform_time:"时间分布不均",check_passive_response:"被动残留待核",off_baseline_unstable:"关灯后基线不稳",
    unstable_active:"主动帧不稳",check_spatial_pulse:"局部脉冲待核",excluded_interval:"部分区间已排除",
    unpaired_rise:"缺少匹配关灯沿",unpaired_fall:"缺少匹配开灯沿",unresolved_edge_or_pulse:"脉冲边沿待核",
    acquisition_excluded:"采集异常",no_valid_interval:"无候选区间",short_recording:"录像过短",
    short_plateau:"稳定主动段过短",insufficient_pulses:"主动脉冲不足",timestamp_gap:"时间戳有间隔异常",
    nonmonotonic_time:"时间戳顺序异常",too_few_passive:"稳定被动帧不足",insufficient_stable_baseline:"稳定基线不足",
    short_or_clipped:"脉冲过短或被截断",check_contrast:"对比度待核",off_grid_capture:"非计划采集条件",
    repeat_condition:"重复采集条件",active_uncertainty:"主动状态待核",distance_label_check:"距离标签待确认"
  };
  const flagLabel=key=>flagNames[key]||key.replaceAll("_"," ");
  function catalogMeta(a) {
    const [scene,flags=""]=String(a.category||"").split("|");
    const batch=batchFor(a),m=(batch==="v2"?v2SourcePattern:sourcePattern).exec(a.external_id||a.name);
    const label=scene||m?.[1]||"未分类";
    return {scene:label,sceneKey:label.toLocaleLowerCase("en-US"),temperature:m?.[2]?.replace(/[pP]/,".")||"",
      distance:m?.[3]?.replace(/[pP]/,".")||"",flags:flags.split(",").filter(Boolean),sourceNumber:m?.[4]||""};
  }
  function candidateList(interval,i){
    const c=Array.isArray(interval.candidates?.[i])?interval.candidates[i]:[];
    return [...new Set([interval.frames[i],...c])];
  }
  function validateSelection(record,changes) {
    if(!Array.isArray(changes)||changes.length!==record.intervals.length)throw Error("审核区间与预览版本不一致");
    const ids=new Set(),endpoints=new Map();
    for(const edit of changes){
      const base=record.intervals.find(x=>x.id===edit.id);
      if(!base||ids.has(edit.id)||typeof edit.excluded!=="boolean"||(edit.checked!==undefined&&typeof edit.checked!=="boolean")||!Array.isArray(edit.frames)||edit.frames.length!==11)throw Error("区间编辑格式错误");
      ids.add(edit.id);
      const list=edit.frames.map((f,i)=>{
        const frame=record.frameMap.get(f);
        if(!frame||frame.kind!==frameRole(i)||!candidateList(base,i).includes(f))throw Error("选帧超出该槽位的候选范围");
        return frame;
      });
      if(new Set(edit.frames).size!==11||list.some((f,i)=>i&&f.time_s<=list[i-1].time_s))throw Error("11 帧需各不相同且严格按原时间递增");
      for(const i of [0,10]){
        const id=base.frames[i],current=endpoints.get(id);
        if(current!==undefined&&current!==edit.frames[i])throw Error("相邻区间须共享主动端点");
        endpoints.set(id,edit.frames[i]);
      }
    }
  }
  function readPack(raw,recording){
    if(!(raw instanceof ArrayBuffer)||raw.byteLength<6||raw.byteLength>8*1024*1024)throw Error("审核包大小无效");
    const length=new DataView(raw).getUint32(0,true),start=4+length;
    if(length<2||start>raw.byteLength||length>3000000)throw Error("审核包索引越界");
    const h=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(new Uint8Array(raw,4,length)));
    if(h?.schema!=="tip-real-1"||h.recording!==recording||!Array.isArray(h.frames)||!Array.isArray(h.intervals))throw Error("审核包与录像不匹配");
    const externalHigh=h.high_bytes!==undefined||h.high_sha256!==undefined;
    if(externalHigh&&(!Number.isSafeInteger(h.high_bytes)||h.high_bytes<1||h.high_bytes>8388608||
       !/^[a-f0-9]{64}$/.test(h.high_sha256)))throw Error("高清图包索引有误");
    const block=(b,limit)=>b&&Number.isSafeInteger(b.offset)&&Number.isSafeInteger(b.length)&&b.offset>=0&&b.length>0&&
      b.offset+b.length<=limit&&mimeTypes.has(b.mime);
    const frameMap=new Map();
    for(const f of h.frames){
      if(!f||!Number.isSafeInteger(f.index)||f.index<0||frameMap.has(f.index)||!Number.isFinite(f.time_s)||
        !["active","passive"].includes(f.kind)||!block(f,raw.byteLength-start)||
        (f.high&&!block(f.high,externalHigh?h.high_bytes:raw.byteLength-start)))throw Error("帧索引有误");
      frameMap.set(f.index,f);
    }
    if(h.curve){
      const xs=h.curve.time_s,ys=h.curve.signal;
      if(!Array.isArray(xs)||!Array.isArray(ys)||xs.length!==ys.length||xs.length>100000||
         xs.some(v=>!Number.isFinite(v))||ys.some(v=>!Number.isFinite(v)))throw Error("曲线索引有误");
    }
    const p={...h,frameMap,raw,start};
    validateSelection(p,p.intervals.map(x=>({id:x.id,excluded:false,frames:x.frames})));
    return p;
  }
  function attach({root,projectId,api,storage,canEdit}){
    const find=s=>root.querySelector(s);
    root.innerHTML=`<details class="real-browser">
      <summary class="real-queue-title">录像队列 <span data-count></span></summary>
      <div class="real-browser-body">
        <div class="real-filter">
          <label>采集批次<select data-batch></select></label>
          <input aria-label="查找录像" type="search" placeholder="查找场景或编号">
          <label>审核状态<select data-key="status" aria-label="审核状态"></select></label>
          <details class="real-filter-more"><summary>场景与异常筛选</summary><div>
            <label>场景<select data-key="scene"></select></label><label>光源温度<select data-key="temperature"></select></label>
            <label>距离<select data-key="distance"></select></label><label>异常<select data-key="flags"></select></label>
            <label>排序<select data-order><option value="name">录像名称</option><option value="serial">流水号</option></select></label>
          </div></details>
        </div>
        <button type="button" class="btn real-next-pending" data-pending>下一待审</button>
        <div class="real-catalog" data-catalog></div>
      </div>
    </details>
    <article class="real-detail" data-detail></article>
    <dialog class="real-zoom" data-zoom aria-labelledby="real-zoom-title">
      <div class="real-zoom-tools">
        <h3 id="real-zoom-title"></h3><span class="real-zoom-status" role="status"></span>
        <button type="button" class="btn" data-center aria-pressed="false">中心 2×</button>
        <button type="button" class="btn" data-dismiss>关闭</button>
      </div>
      <div class="real-zoom-view"><img class="real-zoom-img" alt="审核预览"></div>
    </dialog>`;
    const queue=find(".real-browser"),narrow=window.matchMedia("(max-width: 760px)");
    queue.open=!narrow.matches;
    narrow.addEventListener("change",e=>{queue.open=!e.matches;});
    const catalog=find("[data-catalog]"),detail=find("[data-detail]"),summary=find("[data-count]"),search=find("input"),batchSelect=find("[data-batch]"),orderSelect=find("[data-order]");
    const zoom=find("[data-zoom]"),zoomImage=zoom.querySelector("img"),zoomTitle=find("#real-zoom-title"),zoomStatus=find(".real-zoom-status"),centerZoom=find("[data-center]");
    let owner=null,rows=[],activeBatch=null,currentID=null,intervalID=null,token=0,zoomToken=0,selectedFrame=0,loading=false,saving=false,dirty=false,serverRevision=null,undo=null,player=null,hidden=true,polling=false,newest=0,lastFull=0,localPack=null,baseReview=null,draft=null;
    let frameControls=null,observer=null,editing=false,diagnosticOpen=false,noteOpen=false;
    const cache=new Map(),highCache=new Map(),urls=new Map(),filters=[...root.querySelectorAll("[data-key]")];
    const selected=()=>rows.find(r=>r.id===currentID);
    const batchRows=()=>activeBatch==="all"?rows:rows.filter(a=>batchFor(a)===activeBatch);
    function el(tag,cls,content){const n=document.createElement(tag);if(cls)n.className=cls;if(content!==undefined)n.textContent=String(content);return n;}
    function btn(label,action){const b=el("button","btn",label);b.type="button";b.onclick=action;return b;}
    function opt(value,label){const o=el("option","",label);o.value=value;return o;}
    function clearImages(){for(const url of urls.values())URL.revokeObjectURL(url);urls.clear();}
    function stopPlayer(){clearTimeout(player);player=null;}
    function closeZoom(){++zoomToken;zoomImage.removeAttribute("src");if(zoom.open)zoom.close();}
    find("[data-dismiss]").onclick=closeZoom;zoom.addEventListener("close",()=>{if(!zoom.open){++zoomToken;zoomImage.removeAttribute("src");}});
    centerZoom.onclick=()=>centerZoom.setAttribute("aria-pressed",String(zoom.classList.toggle("real-zoom-center")));
    function message(s){const n=find("[data-message]");if(n)n.textContent=s;}
    function selectedUri(f,high=false){
      const b=(high&&f.high)||f,k=f.index+(high&&f.high?"-high":"");
      if(!urls.has(k))urls.set(k,URL.createObjectURL(new Blob([localPack.raw.slice(localPack.start+b.offset,localPack.start+b.offset+b.length)],{type:b.mime})));
      return urls.get(k);
    }
    async function showZoom(f,heading){
      const a=selected(),p=localPack,epoch=token,ticket=++zoomToken;
      const fetchHigh=!!(f.high&&p.high_sha256);
      frameControls?.pause();
      zoom.classList.remove("real-zoom-center");centerZoom.setAttribute("aria-pressed","false");
      zoomTitle.textContent=heading+" · "+frameText(f);
      zoomStatus.textContent=fetchHigh?"正在加载高清图…":f.high?"高清预览":"轻量预览";
      zoomImage.src=selectedUri(f,!fetchHigh);zoom.showModal();
      if(!fetchHigh)return;
      const path=a.preview_path.replace(/\.bin$/,".high.bin");
      const key=path+"/"+p.high_sha256;
      try{
        let reading=highCache.get(key);
        if(!reading){
          reading=(async()=>{
            const raw=await storage(path);
            if(raw.byteLength!==p.high_bytes||await sha256(raw)!==p.high_sha256)throw Error("高清包校验失败");
            return raw;
          })();
          highCache.set(key,reading);
          if(highCache.size>2)highCache.delete(highCache.keys().next().value);
          reading.catch(()=>{if(highCache.get(key)===reading)highCache.delete(key);});
        }
        const raw=await reading;
        if(epoch!==token||ticket!==zoomToken||!zoom.open)return;
        const id=f.index+"-high";
        if(!urls.has(id))urls.set(id,URL.createObjectURL(new Blob([raw.slice(f.high.offset,f.high.offset+f.high.length)],{type:f.high.mime})));
        zoomImage.src=urls.get(id);
        zoomStatus.textContent="高清预览";
      }catch{if(epoch===token&&ticket===zoomToken&&zoom.open)zoomStatus.textContent="高清加载失败，显示轻量预览";}
    }
    function metadata(a){return catalogMeta(a);}
    function list(){
      const q=search.value.trim().toLowerCase();
      const visible=batchRows().filter(r=>{
        const m=metadata(r);
        return (!q||(r.name+" "+r.external_id+" "+m.scene).toLowerCase().includes(q))&&filters.every(x=>{
          if(!x.value)return true;
          if(x.dataset.key==="status")return x.value===r.status;
          const value=x.dataset.key==="scene"?m.sceneKey:m[x.dataset.key];
          return Array.isArray(value)?value.includes(x.value):value===x.value;
        });
      });
      const bySerial=orderSelect.value==="serial";
      if(activeBatch==="all"||bySerial)visible.sort((a,b)=>{
        const group=batchFor(b).localeCompare(batchFor(a));
        if(group||!bySerial)return group;
        return (Number(metadata(a).sourceNumber||Infinity)-Number(metadata(b).sourceNumber||Infinity))||a.name.localeCompare(b.name,"zh",{numeric:true});
      });
      return visible;
    }
    function renderCatalog(){
      const activeRows=batchRows(),counts={v1:0,v2:0,all:rows.length};
      for(const a of rows)counts[batchFor(a)]++;
      batchSelect.replaceChildren(...Object.entries(scopes).map(([key,name])=>{
        const item=opt(key,name+" · "+counts[key]+" 段");item.disabled=!counts[key];return item;
      }));
      batchSelect.value=activeBatch||"";batchSelect.disabled=!rows.length;
      const scenes=new Map(activeRows.map(r=>{const m=metadata(r);return [m.sceneKey,m.scene];}));
      for(const select of filters){
        const key=select.dataset.key,value=select.value;
        const values=key==="status"?Object.keys(states):key==="scene"?[...scenes.keys()].sort():[...new Set(activeRows.flatMap(r=>metadata(r)[key]).filter(Boolean))].sort((a,b)=>key==="temperature"||key==="distance"?Number(a)-Number(b):a.localeCompare(b,"zh"));
        select.replaceChildren(opt("",key==="status"?"全部状态":"全部"),...values.map(v=>opt(v,key==="status"?states[v]:key==="scene"?scenes.get(v):key==="flags"?flagLabel(v):v+(key==="temperature"?" °C":key==="distance"?" cm":""))));
        if(values.includes(value))select.value=value;
      }
      const visible=list();
      const pending=activeRows.filter(r=>r.status==="pending").length,hold=activeRows.filter(r=>r.status==="hold").length;
      summary.textContent=activeBatch?scopes[activeBatch]+" · "+pending+" 待审"+(hold?" · "+hold+" 复核":"")+" / "+activeRows.length:owner?"暂无录像":"";
      find("[data-pending]").disabled=!visible.some(r=>r.status==="pending"&&r.id!==currentID);
      const scroll=catalog.scrollTop;
      catalog.replaceChildren(...visible.map(a=>{
        const b=btn("",()=>{if(narrow.matches&&(!dirty||currentID===a.id))queue.open=false;void select(a.id);});
        b.className="real-catalog-row";b.dataset.status=a.status;b.setAttribute("aria-current",String(a.id===currentID));
        const scope=activeBatch==="all"?batches[batchFor(a)]+" · ":"";
        b.append(el("strong","",a.name),el("small","",scope+(states[a.status]||a.status)+(metadata(a).flags.length?" · 有标记":"")));return b;
      }));catalog.scrollTop=scroll;
    }
    batchSelect.onchange=()=>{
      if(saving||dirty&&!confirm("本段还有未保存的编辑。切换采集批次？")){batchSelect.value=activeBatch;return;}
      activeBatch=batchSelect.value;search.value="";
      for(const filter of filters)filter.value="";
      catalog.scrollTop=0;renderCatalog();
      void select(list()[0]?.id,true);
    };
    orderSelect.onchange=()=>{catalog.scrollTop=0;renderCatalog();renderDetail();};
    function next(step){
      const visible=list(),at=visible.findIndex(x=>x.id===currentID);
      const a=visible[at<0?(step>0?0:visible.length-1):at+step];
      if(a)void select(a.id);
    }
    find("[data-pending]").onclick=()=>{
      const visible=list(),at=visible.findIndex(x=>x.id===currentID);
      const target=[...visible.slice(at+1),...visible.slice(0,Math.max(0,at))]
        .find(a=>a.status==="pending");
      if(target){if(narrow.matches&&!dirty)queue.open=false;void select(target.id);}
    };
    for(const x of [search,...filters])x.addEventListener(x===search?"input":"change",()=>{renderCatalog();if(!list().some(a=>a.id===currentID)&&!dirty)void select(list()[0]?.id);});
function chart(canvas,p,changes,intervalId,focused,onSelect){
      const xs=p.curve?.time_s||[],ys=p.curve?.signal||[];
      if(xs.length<2)return;
      const w=Math.max(280,Math.round(canvas.clientWidth||800)),h=100,left=40,right=12,top=9,bottom=21;
      const dpr=Math.min(window.devicePixelRatio||1,2);
      let lo=Infinity,hi=-Infinity,t0=Infinity,t1=-Infinity;
      ys.forEach(v=>{lo=Math.min(lo,v);hi=Math.max(hi,v);});
      xs.forEach(t=>{t0=Math.min(t0,t);t1=Math.max(t1,t);});
      const x=t=>left+(w-left-right)*(t-t0)/Math.max(.001,t1-t0);
      const y=v=>h-bottom-(h-bottom-top)*(v-lo)/Math.max(1,hi-lo);
      const bounds=e=>[p.frameMap.get(e.frames[0]).time_s,p.frameMap.get(e.frames[10]).time_s];
      canvas.width=w*dpr;canvas.height=h*dpr;
      const c=canvas.getContext("2d");if(!c)return;c.scale(dpr,dpr);
      function mark(l,r,color,labelY=top,length=h-bottom-top){
        if(!Number.isFinite(l)||!Number.isFinite(r))return;
        c.fillStyle=color;c.fillRect(x(l),labelY,Math.max(1,x(r)-x(l)),length);
      }
      const active=changes.find(e=>e.id===intervalId);
      if(active&&!active.excluded)mark(...bounds(active),"#dbebf2");
      for(const pulse of p.pulses||[])mark(pulse.start_s,pulse.end_s,pulse.suspect?"#f4bdbf9e":"#f2d8b294");
      c.font="10px system-ui";c.lineWidth=1;c.strokeStyle="#e0e7ed";c.fillStyle="#526272";
      for(const v of [lo,(lo+hi)/2,hi]){
        const row=y(v);c.beginPath();c.moveTo(left,row);c.lineTo(w-right,row);c.stroke();
        c.fillText(String(Math.round(v)),3,row+3);
      }
      c.strokeStyle="#2d485c";c.beginPath();
      xs.forEach((t,i)=>{if(i&&t>=xs[i-1])c.lineTo(x(t),y(ys[i]));else c.moveTo(x(t),y(ys[i]));});c.stroke();
      for(const edit of changes)mark(...bounds(edit),edit.excluded?"#aeb8c2":edit.id===intervalId?"#175e7b":"#7d9eae",h-bottom+3,4);
      if(focused){
        c.strokeStyle=focused.kind==="active"?"#a75121":"#087078";c.lineWidth=1.6;c.beginPath();
        c.moveTo(x(focused.time_s),4);c.lineTo(x(focused.time_s),h-bottom+1);c.stroke();
      }
      const ticks=w<440?3:5;c.fillStyle="#526272";
      for(let i=0;i<=ticks;i++){
        const t=t0+(t1-t0)*i/ticks,label=Number(t.toFixed(1))+" s",lw=c.measureText(label).width;
        c.fillText(label,Math.max(4,Math.min(w-lw-2,x(t)-lw/2)),h-2);
      }
      canvas.onclick=event=>{
        const rect=canvas.getBoundingClientRect();
        const t=t0+((event.clientX-rect.left)*w/rect.width-left)*(t1-t0)/(w-left-right);
        const contains=e=>{const [begin,end]=bounds(e);return t>=begin&&t<=end;};
        const pick=(active&&contains(active)?active:changes.find(contains));
        if(pick)onSelect(pick,t);
      };
    }
    function frameText(f){
      return "源帧 "+(f.index+1)+" · "+time(f.time_s);
    }
    function framePanel(label,frame,variant){
      const fig=el("figure","real-figure "+variant),title=el("div","real-figure-title"),
        photo=btn("",()=>{}),image=el("img"),caption=el("figcaption","real-frame-caption");
      photo.className="real-photo";photo.append(image);fig.append(title,photo,caption);
      function update(f,heading=label,timeOffset=null){
        title.textContent=heading;
        image.src=selectedUri(f);image.alt=heading+" "+frameText(f);
        photo.setAttribute("aria-label","放大"+heading);
        photo.onclick=()=>void showZoom(f,heading);
        caption.textContent=frameText(f)+(Number.isFinite(timeOffset)?" · Δt "+time(timeOffset):"");
      }
      update(frame);return {fig,update};
    }
    function editFrame(base,edit,i,value){
      const previous=clone(draft.intervals),id=base.frames[i];
      edit.frames[i]=value;
      if(frameRole(i)==="active")for(const other of localPack.intervals)for(const slot of [0,10])if(other.frames[slot]===id)draft.intervals.find(x=>x.id===other.id).frames[slot]=value;
      try{validateSelection(localPack,draft.intervals);}
      catch(e){draft.intervals=previous;renderDetail();message(e.message);return;}
      for(const interval of draft.intervals){
        const old=previous.find(x=>x.id===interval.id);
        if(!equal(old.frames,interval.frames))interval.checked=false;
      }
      dirty=true;renderDetail(".real-edit-summary");
    }
    function changeInterval(id,slot=5){
      intervalID=id;selectedFrame=slot;editing=false;
      renderDetail('[data-interval-id][aria-current="true"]');
    }
    function renderDetail(focusSelector){
      stopPlayer();observer?.disconnect();frameControls=null;
      const a=selected(),p=localPack;
      if(!owner){detail.replaceChildren(el("section","real-empty","请使用 Research Workspace 账号登录。"));return;}
      if(!a){const empty=el("section","real-empty","没有符合筛选条件的录像。");const msg=el("p","real-feedback");msg.dataset.message="";msg.setAttribute("role","status");empty.append(msg);detail.replaceChildren(empty);return;}
      const header=el("header","real-record"),identity=el("div");
      const facts=el("div","real-record-facts"),m=metadata(a);
      const temperature=p?.temperature_c??m.temperature,distance=p?.distance_cm??m.distance;
      identity.append(el("h2","real-record-name",a.name),facts);
      facts.append(el("span","",batches[batchFor(a)]),el("span","",p?.scene||m.scene));
      if(temperature!=="")facts.append(el("span","","光源 "+temperature+" °C"));
      if(Number.isFinite(p?.planned_distance_cm)&&p.planned_distance_cm!==distance){
        facts.append(el("span","","原始 "+distance+" cm"),el("span","","计划 "+p.planned_distance_cm+" cm 待确认"));
      }else if(distance!=="")facts.append(el("span","",distance+" cm"));
      if(Number.isFinite(p?.duration_s))facts.append(el("span","",Number(p.duration_s.toFixed(2))+" s"));
      const visible=list(),at=visible.findIndex(r=>r.id===a.id),nav=el("div","real-record-nav");
      const prev=btn("‹",()=>next(-1)),later=btn("›",()=>next(1));
      prev.setAttribute("aria-label","上一段录像");later.setAttribute("aria-label","下一段录像");
      prev.disabled=at<=0;later.disabled=at===visible.length-1||!visible.length;
      const status=el("span","real-state",states[a.status]||a.status);status.dataset.status=a.status;
      nav.append(prev,el("span","real-position",at<0?"":(at+1)+" / "+visible.length),later,status);
      header.append(identity,nav);detail.replaceChildren(header);
      if(!p||!draft){
        const empty=el("div","real-empty",loading?"加载授权预览…":"等待载入预览");
        if(!loading)empty.append(btn("重试",()=>void select(a.id,true)));
        const msg=el("p","real-feedback");msg.dataset.message="";empty.append(msg);
        detail.append(empty);return;
      }
      const editable=canEdit(a.project_id),base=p.intervals.find(x=>x.id===intervalID)||p.intervals[0];
      const edit=draft.intervals.find(x=>x.id===base?.id);
      const checked=draft.intervals.filter(x=>x.checked||x.excluded).length;
      const retained=draft.intervals.filter(x=>!x.excluded).length;
      const graph=el("section","real-panel real-signal"),graphHead=el("div","real-section-head"),legend=el("div","real-legend");
      legend.append(el("span","real-legend-pulse","主动脉冲"),el("span","real-legend-window","当前区间"));
      if(p.pulses?.some(x=>x.suspect))legend.append(el("span","real-legend-suspect","疑似开灯 · 待核"));
      graphHead.append(el("h3","","整段信号 · Counts"),legend);
      const canvas=el("canvas","real-curve");
      canvas.setAttribute("aria-label","整段信号曲线，实线为计数值，橙色表示主动脉冲，红色表示疑似开灯待核，蓝色表示当前区间");
      graph.append(graphHead,canvas);detail.append(graph);
      let focusFrame=null;
      const redraw=()=>chart(canvas,p,draft.intervals,base?.id,focusFrame,(selected,t)=>{
        const i=selected.frames.reduce((best,id,j)=>Math.abs(p.frameMap.get(id).time_s-t)<Math.abs(p.frameMap.get(selected.frames[best]).time_s-t)?j:best,0);
        if(selected.id===base?.id&&frameControls){frameControls.pause();frameControls.update(i);}else changeInterval(selected.id,i);
      });
      const tabs=el("div","real-window-tabs");tabs.setAttribute("aria-label","按区间审核");
      for(const [i,interval] of p.intervals.entries()){
        const local=draft.intervals.find(e=>e.id===interval.id),tab=btn("区间 "+(i+1),()=>changeInterval(interval.id));
        tab.dataset.intervalId=interval.id;
        tab.dataset.state=local.excluded?"rejected":local.checked?"accepted":tokens(interval.flags).length?"hold":"pending";
        tab.setAttribute("aria-current",String(interval.id===base?.id));
        tab.append(el("span","real-window-state",local.excluded?"已淘汰":local.checked?"已确认":tokens(interval.flags).length?"有疑点":"待查看"));
        tabs.append(tab);
      }
      if(p.intervals.length)detail.append(tabs);
      if(edit){
        intervalID=base.id;selectedFrame=Math.max(0,Math.min(10,selectedFrame));
        const work=el("section","real-panel real-work"),head=el("div","real-section-head"),
          windowActions=el("div","real-window-actions"),meta=el("div","real-window-meta");
        const idx=p.intervals.indexOf(base),images=edit.frames.map(i=>p.frameMap.get(i));
        meta.append(el("h3","","区间 "+(idx+1)),el("span","real-sub",time(images[0].time_s)+" – "+time(images[10].time_s)));
        const flags=tokens(base.flags);if(flags.length)meta.append(el("span","real-warning",flags.map(flagLabel).join("、")));
        if(edit.excluded)meta.append(el("span","real-warning","区间已淘汰"));
        const keep=btn(edit.checked?"已确认":"确认区间",()=>{edit.checked=true;edit.excluded=false;dirty=true;renderDetail();});
        keep.classList.add("real-confirm-window");keep.disabled=!editable||saving||edit.checked&&!edit.excluded;
        const reject=btn(edit.excluded?"恢复区间":"淘汰区间",()=>{edit.excluded=!edit.excluded;edit.checked=false;dirty=true;renderDetail();});
        reject.disabled=!editable||saving;
        windowActions.append(keep,reject);head.append(meta,windowActions);
        const center=framePanel("被动 P5",images[5],"real-primary-frame");
        const left=framePanel("主动 A0",images[0],"real-active-frame");
        const right=framePanel("主动 A1",images[10],"real-active-frame");
        const monitor=el("div",batchFor(a)==="v2"?"real-monitor real-monitor-v2":"real-monitor");monitor.append(left.fig,center.fig,right.fig);
        const strip=el("div","real-filmstrip");strip.setAttribute("aria-label","区间 11 帧");
        const slotName=i=>i===0?"A0":i===10?"A1":"P"+i;
        const buttons=images.map((frame,i)=>{
          const b=btn("",()=>{pause();update(i);});b.className="real-frame";
          b.dataset.kind=frame.kind;b.setAttribute("aria-label",slotName(i)+" · "+frameText(frame));
          const im=el("img");im.alt="";im.loading="lazy";im.src=selectedUri(frame);
          b.append(im,el("span","",slotName(i)),el("small","",Number(frame.time_s.toFixed(2))+" s"));strip.append(b);
          return b;
        });
        const playTools=el("div","real-play-tools"),play=btn("▶ 播放",()=>togglePlay()),rate=el("select");
        play.setAttribute("aria-pressed","false");rate.setAttribute("aria-label","播放速度");rate.append(opt("1","原速"),opt("2","2×"),opt("4","4×"));
        const inspect=el("span","real-inspector");
        const timestamp=el("p","real-sub real-device-time");
        const editPanel=el("details","real-frame-edit");editPanel.open=editing;editPanel.ontoggle=()=>{editing=editPanel.open;};
        const editSummary=el("summary","real-edit-summary","改帧");
        const editBody=el("div","real-edit-body"),editLabel=el("label","","替换当前帧");
        const options=el("select");options.setAttribute("aria-label","替换当前帧");
        const hint=el("p","real-sub");editLabel.append(options);editBody.append(timestamp,editLabel,hint);editPanel.append(editSummary,editBody);
        playTools.append(play,rate,inspect,editPanel);work.append(head,monitor,strip,playTools);detail.append(work);
        function update(i){
          selectedFrame=i;const f=images[i];focusFrame=f;
          center.update(f,(f.kind==="active"?"当前主动 ":"被动 ")+slotName(i),f.time_s-images[0].time_s);
          buttons.forEach((b,j)=>b.setAttribute("aria-current",String(i===j)));
          inspect.textContent=frameText(f);inspect.title=Number.isSafeInteger(f.timestamp_raw_ms)?"设备时间戳 "+f.timestamp_raw_ms+" ms":"";
          timestamp.textContent=inspect.title;
          editSummary.textContent="改帧 "+slotName(i);
          const choices=candidateList(base,i).filter(index=>p.frameMap.get(index)?.kind===frameRole(i));
          options.replaceChildren(...choices.map(index=>opt(String(index),frameText(p.frameMap.get(index)))));
          options.value=String(f.index);options.disabled=!editable||saving||choices.length<2||edit.excluded;
          options.onchange=()=>{pause();editFrame(base,edit,i,Number(options.value));};
          hint.textContent=choices.length<2?"此槽位没有其他合格帧。":f.kind==="active"?"共享主动端点也会更新相邻区间。":"候选均来自同一槽位。";
          redraw();
        }
        function pause(){stopPlayer();play.textContent="▶ 播放";play.setAttribute("aria-pressed","false");}
        function step(i){
          update(i);
          if(i===10){pause();return;}
          player=setTimeout(()=>step(i+1),Math.max(12,1000*(images[i+1].time_s-images[i].time_s)/Number(rate.value)));
        }
        function togglePlay(){if(player){pause();return;}play.textContent="暂停";play.setAttribute("aria-pressed","true");step(0);}
        frameControls={pause,update,togglePlay,frame:delta=>{
          pause();update(Math.max(0,Math.min(10,selectedFrame+delta)));buttons[selectedFrame].scrollIntoView({block:"nearest",inline:"nearest"});
        },interval:delta=>{const item=p.intervals[idx+delta];if(item)changeInterval(item.id);}};
        update(selectedFrame);
      }else{
        const empty=el("section","real-panel real-empty");
        empty.append(el("h3","","没有候选区间"),el("p","real-sub","查看整段信号和主动候选，可标记待复核或淘汰。"));
        if(p.frames.length){
          const strip=el("div","real-filmstrip real-candidate-strip");
          for(const [i,f] of p.frames.slice(0,24).entries()){
            const suspect=p.pulses?.some(q=>q.frame===f.index&&q.suspect);
            strip.append(framePanel(suspect?"疑似开灯 · 待核":"主动候选 "+(i+1),f,"real-active-frame").fig);
          }
          empty.append(strip);
        }
        detail.append(empty);redraw();
      }
      const extras=el("div","real-extras"),diag=el("details","real-details"),memo=el("details","real-details");
      diag.open=diagnosticOpen;diag.ontoggle=()=>{diagnosticOpen=diag.open;};
      memo.open=noteOpen;memo.ontoggle=()=>{noteOpen=memo.open;};
      const flags=tokens(p.flags),factsList=el("ul","real-facts");
      if(flags.length)factsList.append(el("li","",flags.map(flagLabel).join("、")));
      if(Array.isArray(p.display)&&p.display.length===2&&p.display.every(Number.isFinite))factsList.append(el("li","","全段显示范围 "+p.display.map(Math.round).join("–")+" Counts"));
      if(edit){
        const ts=edit.frames.map(i=>p.frameMap.get(i).time_s),duration=ts[10]-ts[0];
        const delay=Math.max(...ts.map((t,i)=>Math.abs((t-ts[0])/duration-i/10)));
        factsList.append(el("li","","选帧最大时间偏差 "+(delay*100).toFixed(1)+"%"+(delay>.06?" · 时间分布不均":"")));
      }
      if(Number.isFinite(base?.max_off_residual_fraction))factsList.append(el("li","","默认被动帧最大残留估计 "+(100*base.max_off_residual_fraction).toFixed(1)+"%"));
      if(p.review_stage==="provisional")factsList.append(el("li","","初筛版本"));
      diag.append(el("summary","",flags.length?"检测详情 · "+flags.length+" 项标记":"检测详情"),factsList);
      const notes=el("textarea");notes.rows=2;notes.maxLength=3000;notes.value=draft.note;notes.disabled=!editable||saving;
      notes.setAttribute("aria-label","审核备注");notes.placeholder="记录需复看的区间或源帧";
      notes.oninput=()=>{draft.note=notes.value;dirty=true;message("有未保存的编辑。");};
      memo.append(el("summary","",draft.note?"审核备注 · 已填写":"审核备注"),notes);
      extras.append(diag,memo);detail.append(extras);
      const dock=el("div","real-dock"),line=el("div","real-dock-line"),decision=el("div","real-decision"),
        count=el("div","real-decision-count",retained+"/"+p.intervals.length+" 保留 · "+checked+" 已处理"),
        msg=el("p","real-feedback"),foot=el("div","real-dock-foot");
      msg.dataset.message="";msg.setAttribute("role","status");
      for(const [s,label] of [["accepted","整段通过"],["hold","待复核"],["rejected","淘汰录像"],["current","保存编辑"]]){
        const b=btn(label,()=>void save(s==="current"?a.status:s));
        b.dataset.action=s;b.disabled=!editable||saving||s==="accepted"&&p.intervals.length>0&&!retained;
        decision.append(b);
      }
      const undoButton=btn("撤销",()=>void undoLatest());
      undoButton.disabled=!editable||saving||!(undo&&undo.id===a.id);
      const reload=btn("重新读取",()=>{if(!dirty||confirm("放弃未保存编辑并重新读取录像？"))void select(a.id,true);});
      reload.disabled=saving;decision.append(undoButton,reload);
      line.append(count,decision);
      foot.append(msg,el("span","real-key-hint","← → 逐帧 · 空格播放 · [ ] 区间 · J/K 录像 · 1/3/2 判定 · Z 撤销"));
      dock.append(line,foot);detail.append(dock);
      if(saving)message("正在同步审核…");else if(dirty)message("有未保存的编辑。");
      if(typeof window.ResizeObserver==="function"){observer=new window.ResizeObserver(redraw);observer.observe(canvas);}
      if(focusSelector)detail.querySelector(focusSelector)?.focus({preventScroll:true});
    }

    async function sha256(raw){return [...new Uint8Array(await crypto.subtle.digest("SHA-256",raw))].map(x=>x.toString(16).padStart(2,"0")).join("");}
    function packFor(a){
      const path=String(a.preview_path||""),hash=String(a.preview_sha256||"");
      if(!/^[a-f0-9]{64}$/.test(hash)||path!==a.project_id+"/real/"+hash+".bin")throw Error("审核包路径和校验不匹配");
      if(cache.has(hash)){
        const p=cache.get(hash);cache.delete(hash);cache.set(hash,p);return p;
      }
      const p=(async()=>{
        const raw=await storage(path);
        if(raw.byteLength!==Number(a.preview_bytes))throw Error("审核包大小不匹配");
        const expected=await sha256(raw);
        if(expected!==hash)throw Error("审核包校验失败");
        return readPack(raw,a.external_id);
      })();
      cache.set(hash,p);if(cache.size>5)cache.delete(cache.keys().next().value);
      p.catch(()=>{if(cache.get(hash)===p)cache.delete(hash);});return p;
    }
    function fetchReview(id){return api("/rest/v1/workspace_real_reviews?select=asset_id,revision,intervals&asset_id=eq."+encodeURIComponent(id));}
    function installDraft(a,p,reply){
      if(reply?.revision!==undefined&&Number(reply.revision)!==Number(a.revision))throw Error("审核同步中，请重新读取");
      const stored=Array.isArray(reply?.intervals)?reply.intervals:p.intervals.map(x=>({id:x.id,excluded:false,frames:[...x.frames]}));
      const byId=new Map(stored.map(x=>[x.id,x]));
      const intervals=p.intervals.map(base=>{
        const x=byId.get(base.id);
        if(!x)throw Error("审核区间已更新，请重新读取");
        return {id:x.id,excluded:x.excluded,frames:x.frames,checked:x.checked===true};
      });
      validateSelection(p,intervals);baseReview={status:a.status,note:a.note||"",intervals:clone(intervals)};
      draft=clone(baseReview);serverRevision=Number(a.revision);dirty=false;
    }
    function prefetch(){
      if(hidden||!owner||!currentID)return;
      const visible=list(),i=visible.findIndex(x=>x.id===currentID);
      if(i<0)return;
      for(const a of [visible[i+1],visible[i-1]].filter(Boolean))try{void packFor(a).catch(()=>{});}catch{}
    }
    async function select(id,force=false){
      if(saving||!force&&dirty&&currentID!==id&&!confirm("本段还有未保存的编辑。离开此段？"))return;
      if(!force&&id===currentID&&localPack)return;
      const epoch=++token;closeZoom();clearImages();stopPlayer();
      currentID=id||null;intervalID=null;selectedFrame=5;editing=false;diagnosticOpen=false;noteOpen=false;localPack=null;draft=null;dirty=false;
      const a=selected();loading=!!a;renderCatalog();renderDetail();
      if(!a)return;
      try{
        const [p,review]=await Promise.all([packFor(a),fetchReview(id)]);
        if(epoch!==token||hidden||!owner)return;
        localPack=p;installDraft(a,p,review[0]);loading=false;renderDetail();prefetch();
      }catch(e){if(epoch===token){loading=false;renderDetail();message(e.message);}}
    }
    async function commit(a,changes,expected,previous){
      const active=owner,epoch=token;
      validateSelection(localPack,changes.intervals);
      const result=await api("/rest/v1/rpc/workspace_commit_real_review",{method:"POST",body:JSON.stringify({
        p_asset_id:a.id,p_revision:expected,p_status:changes.status,p_note:changes.note||"",p_intervals:changes.intervals
      })});
      if(owner!==active||epoch!==token)return;
      const raw=Array.isArray(result)?result[0]:result;
      const row=raw?.row||raw;
      if(raw?.outcome&&!["saved","ok"].includes(raw.outcome))throw Error("审核记录已被其他会话修改");
      if(!row||Number(row.revision)!==expected+1)throw Error("审核确认失败，请重新读取");
      const updated=selected();
      if(updated&&updated.id===a.id)Object.assign(updated,{status:changes.status,note:changes.note,revision:Number(row.revision),reviewed_at:row.reviewed_at||a.reviewed_at});
      baseReview=clone(changes);draft=clone(changes);serverRevision=Number(row.revision);dirty=false;
      undo=previous?{id:a.id,rev:Number(row.revision),previous}:null;
      saving=false;
      renderCatalog();renderDetail();message("审核已同步。");
    }
    async function save(status){
      const a=selected();if(!a||!draft||saving||!canEdit(a.project_id))return;
      if(status==="accepted"&&draft.intervals.length>0&&!draft.intervals.some(i=>!i.excluded)){message("没有保留区间。请选择待复核或淘汰。");return;}
      if(Number(a.revision)!==serverRevision){message("该录像已有新审核。请重新读取后再提交。");return;}
      const changes={...clone(draft),status};
      if(equal(changes,baseReview)){message("当前审核无改动。");return;}
      saving=true;renderDetail();
      try{await commit(a,changes,serverRevision,clone(baseReview));}
      catch(e){saving=false;renderDetail();message(e.message+"。编辑仍在本页。");}
      finally{saving=false;}
    }
    async function undoLatest(){
      const a=selected();if(!a||!undo||undo.id!==a.id||saving||!canEdit(a.project_id))return;
      if(dirty&&!confirm("当前编辑尚未保存。撤销上一笔会丢弃这些编辑，仍要撤销？"))return;
      if(Number(a.revision)!==undo.rev){message("该录像已有新审核，无法撤销此笔。");return;}
      saving=true;renderDetail();
      try{await commit(a,undo.previous,undo.rev,null);}
      catch(e){saving=false;renderDetail();message(e.message+"。编辑仍在本页。");}
      finally{saving=false;}
    }
    async function poll(force=false){
      if(!owner||hidden||polling||saving)return;
      polling=true;const login=owner;
      try{
        const full=force||Date.now()-lastFull>120000||!newest;
        const fields="id,project_id,external_id,name,category,preview_path,preview_sha256,preview_bytes,preview_uploaded_at,status,note,reviewed_at,revision";
        const since=new Date(Math.max(0,newest-120000)).toISOString();
        const updates=full?"":"&or=(preview_uploaded_at.gte."+encodeURIComponent(since)+",reviewed_at.gte."+encodeURIComponent(since)+")";
        const query="/rest/v1/workspace_assets?select="+fields+"&project_id=eq."+projectId+"&review_batch_id=is.null&preview_path=like.*/real/*&order=name.asc,id.asc"+updates;
        const data=[],pageSize=150;
        for(let offset=0;;offset+=pageSize){
          const page=await api(query+"&limit="+pageSize+"&offset="+offset);
          if(login!==owner||hidden||saving||!Array.isArray(page))return;
          data.push(...page);
          if(page.length<pageSize)break;
        }
        const before=selected(),old=before&&{revision:before.revision,hash:before.preview_sha256};
        const cached=new Map(rows.map(r=>[r.id,r]));
        const now=full?new Map():new Map(cached);
        for(const d of data){
          if(d.preview_path!==d.project_id+"/real/"+d.preview_sha256+".bin")continue;
          const existing=cached.get(d.id);now.set(d.id,existing&&Number(existing.revision)>Number(d.revision)?existing:d);newest=Math.max(newest,Date.parse(d.reviewed_at)||0,Date.parse(d.preview_uploaded_at)||0);
        }
        rows=[...now.values()].sort((a,b)=>a.name.localeCompare(b.name,"zh",{numeric:true}));if(full)lastFull=Date.now();
        if(!activeBatch&&rows.length)activeBatch=rows.some(a=>batchFor(a)==="v2")?"v2":"v1";
        renderCatalog();
        const a=selected();
        if(!a){
          if(full&&before){cache.clear();highCache.clear();void select(list()[0]?.id,true);}
          else if(!dirty)void select(list()[0]?.id);
        }
        else if(old&&(String(old.revision)!==String(a.revision)||old.hash!==a.preview_sha256)){
          if(dirty){message("其他会话已更新此段，保存前请重新读取。");}
          else void select(a.id,true);
        }
      }catch(e){if(login===owner)message(e.message);}
      finally{polling=false;}
    }
    function reset(){++token;stopPlayer();closeZoom();clearImages();rows=[];activeBatch=null;currentID=null;localPack=null;draft=null;undo=null;dirty=false;cache.clear();highCache.clear();newest=0;lastFull=0;search.value="";orderSelect.value="name";for(const filter of filters)filter.value="";renderCatalog();renderDetail();}
    function activate(identity){
      hidden=false;
      if(owner!==identity){owner=identity;reset();}
      if(owner)void poll(true);else renderDetail();
    }
    function deactivate(){hidden=true;stopPlayer();closeZoom();observer?.disconnect();}
    document.addEventListener("keydown",e=>{
      if(hidden||!owner||e.repeat||e.metaKey||e.ctrlKey||e.altKey||document.querySelector("dialog[open]")||/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)||e.target.isContentEditable)return;
      if(e.key===" "&&/BUTTON|SUMMARY|A/.test(e.target.tagName))return;
      const actions={"1":()=>save("accepted"),"2":()=>save("rejected"),"3":()=>save("hold"),
        ArrowLeft:()=>frameControls?.frame(-1),ArrowRight:()=>frameControls?.frame(1),
        " ":()=>frameControls?.togglePlay(),"[":()=>frameControls?.interval(-1),"]":()=>frameControls?.interval(1),
        j:()=>next(1),k:()=>next(-1),z:undoLatest,Z:undoLatest};
      if(actions[e.key]){e.preventDefault();void actions[e.key]();}
    });
    return {activate,deactivate,poll,reset:()=>{owner=null;reset();},dirty:()=>dirty};
  }
  globalThis.RealReview={attach,readPack,validateSelection,catalogMeta};
})();
