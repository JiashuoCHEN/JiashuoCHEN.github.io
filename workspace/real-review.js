"use strict";
(() => {
  const states={pending:"待审核",accepted:"通过",rejected:"淘汰",hold:"待复核"};
  const mimeTypes=new Set(["image/webp","image/jpeg","image/png"]);
  const clone=x=>JSON.parse(JSON.stringify(x));
  const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const tokens=x=>Array.isArray(x)?x.filter(v=>typeof v==="string"):[];
  const time=(seconds)=>Number.isFinite(seconds)?Number(seconds).toFixed(3)+" s":"—";
  const sourcePattern=/^(.*?)?(\d{3})_(\d{2})-(\d+)$/;
  const frameRole=i=>i===0||i===10?"active":"passive";
  function catalogMeta(a) {
    const [scene,flags=""]=String(a.category||"").split("|"),m=sourcePattern.exec(a.external_id||a.name);
    const label=scene||m?.[1]||"未分类";
    return {scene:label,sceneKey:label.toLocaleLowerCase("en-US"),temperature:m?.[2]||"",distance:m?.[3]||"",flags:flags.split(",").filter(Boolean)};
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
      if(!base||ids.has(edit.id)||typeof edit.excluded!=="boolean"||!Array.isArray(edit.frames)||edit.frames.length!==11)throw Error("区间编辑格式错误");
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
    root.innerHTML='<aside class="real-browser"><div class="real-filter"><label>查找录像<input type="search" placeholder="场景或编号"></label><label>场景<select data-key="scene"></select></label><label>温度<select data-key="temperature"></select></label><label>距离<select data-key="distance"></select></label><label>异常<select data-key="flags"></select></label><label>进度<select data-key="status"></select></label></div><p class="real-sub" data-count></p><div class="real-catalog" data-catalog></div></aside><article class="real-detail" data-detail></article><dialog data-zoom><button class="btn" data-dismiss>关闭</button><img class="real-zoom-img" alt="审核预览按需放大"></dialog>';
    const catalog=find("[data-catalog]"),detail=find("[data-detail]"),summary=find("[data-count]"),search=find("input");
    const zoom=find("[data-zoom]"),zoomImage=zoom.querySelector("img");
    let owner=null,rows=[],currentID=null,intervalID=null,token=0,zoomToken=0,selectedFrame=0,loading=false,saving=false,dirty=false,serverRevision=null,undo=null,player=null,hidden=true,polling=false,newest=0,lastFull=0,localPack=null,baseReview=null,draft=null;
    const cache=new Map(),highCache=new Map(),urls=new Map(),filters=[...root.querySelectorAll("[data-key]")];
    const selected=()=>rows.find(r=>r.id===currentID);
    function el(tag,cls,content){const n=document.createElement(tag);if(cls)n.className=cls;if(content!==undefined)n.textContent=String(content);return n;}
    function btn(label,action){const b=el("button","btn",label);b.type="button";b.onclick=action;return b;}
    function opt(value,label){const o=el("option","",label);o.value=value;return o;}
    function clearImages(){for(const url of urls.values())URL.revokeObjectURL(url);urls.clear();}
    function stopPlayer(){clearTimeout(player);player=null;}
    function closeZoom(){++zoomToken;zoomImage.removeAttribute("src");if(zoom.open)zoom.close();}
    find("[data-dismiss]").onclick=closeZoom;zoom.addEventListener("close",()=>{if(!zoom.open){++zoomToken;zoomImage.removeAttribute("src");}});
    function message(s){const n=find("[data-message]");if(n)n.textContent=s;}
    function selectedUri(f,high=false){
      const b=(high&&f.high)||f,k=f.index+(high&&f.high?"-high":"");
      if(!urls.has(k))urls.set(k,URL.createObjectURL(new Blob([localPack.raw.slice(localPack.start+b.offset,localPack.start+b.offset+b.length)],{type:b.mime})));
      return urls.get(k);
    }
    async function showZoom(f){
      const a=selected(),p=localPack,epoch=token,ticket=++zoomToken;
      zoomImage.src=selectedUri(f,!p.high_sha256);zoom.showModal();
      if(!a||!f.high||!p.high_sha256)return;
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
      }catch(e){if(epoch===token&&ticket===zoomToken)message(e.message+"。仍可查看轻量预览。");}
    }
    function metadata(a){return catalogMeta(a);}
    function list(){
      const q=search.value.trim().toLowerCase();
      return rows.filter(r=>{
        const m=metadata(r);
        return (!q||(r.name+" "+r.external_id+" "+m.scene).toLowerCase().includes(q))&&filters.every(x=>{
          if(!x.value)return true;
          if(x.dataset.key==="status")return x.value===r.status;
          const value=x.dataset.key==="scene"?m.sceneKey:m[x.dataset.key];
          return Array.isArray(value)?value.includes(x.value):value===x.value;
        });
      });
    }
    function renderCatalog(){
      for(const select of filters){
        const key=select.dataset.key,value=select.value;
        const scenes=new Map(rows.map(r=>{const m=metadata(r);return [m.sceneKey,m.scene];}));
        const values=key==="status"?Object.keys(states):key==="scene"?[...scenes.keys()].sort():[...new Set(rows.flatMap(r=>metadata(r)[key]).filter(Boolean))].sort((a,b)=>String(a).localeCompare(String(b),"zh",{numeric:true}));
        select.replaceChildren(opt("","全部"),...values.map(v=>opt(v,key==="status"?states[v]:key==="scene"?scenes.get(v):v+(key==="temperature"?" °C":key==="distance"?" cm":""))));
        if(values.includes(value))select.value=value;
      }
      const visible=list();
      summary.textContent=rows.length?rows.filter(a=>["accepted","rejected","hold"].includes(a.status)).length+" / "+rows.length+" 已审核 · "+visible.length+" 项显示":owner?"暂无授权录像":"登录后查看授权录像";
      catalog.replaceChildren(...visible.map(a=>{
        const b=btn(a.name,()=>void select(a.id));b.setAttribute("aria-current",String(a.id===currentID));
        b.append(el("small","real-sub",(states[a.status]||a.status)+" · "+metadata(a).scene));return b;
      }));
    }
    function next(step){
      const visible=list(),at=visible.findIndex(x=>x.id===currentID);
      const a=visible[at<0?(step>0?0:visible.length-1):at+step];
      if(a)void select(a.id);
    }
    for(const x of [search,...filters])x.addEventListener(x===search?"input":"change",()=>{renderCatalog();if(!list().some(a=>a.id===currentID)&&!dirty)void select(list()[0]?.id);});
    function drawCurve(canvas,p,changes){
      const width=canvas.width=840,height=canvas.height=170,c=canvas.getContext("2d");if(!c)return;
      const xs=p.curve?.time_s||[],ys=p.curve?.signal||[];if(xs.length<2)return;
      let lo=Infinity,hi=-Infinity;
      for(const y of ys){lo=Math.min(lo,y);hi=Math.max(hi,y);}
      let first=Infinity,last=-Infinity;for(const t of xs){first=Math.min(first,t);last=Math.max(last,t);}
      const x=t=>46+(width-65)*(t-first)/Math.max(.001,last-first);
      const y=v=>height-25-(height-39)*(v-lo)/Math.max(.001,hi-lo);
      c.fillStyle="#253a47";c.font="12px system-ui";c.fillText(String(hi.toPrecision(4)),3,16);c.fillText(String(lo.toPrecision(4)),3,height-22);c.fillText(time(first),46,height-5);c.fillText(time(last),width-105,height-5);
      const mark=(from,to,color)=>{if(Number.isFinite(from)&&Number.isFinite(to)){c.fillStyle=color;c.fillRect(x(from),11,Math.max(1,x(to)-x(from)),height-34);}};
      for(const i of p.pulses||[])mark(i.start_s,i.end_s,i.suspect?"rgba(169,37,18,.34)":"rgba(222,103,47,.24)");
      for(const interval of p.intervals){
        const edit=changes.find(i=>i.id===interval.id);if(!edit||edit.excluded)continue;
        mark(p.frameMap.get(edit.frames[0]).time_s,p.frameMap.get(edit.frames[10]).time_s,"rgba(14,117,116,.10)");
      }
      c.strokeStyle="#195469";c.beginPath();xs.forEach((t,i)=>{if(i&&t>=xs[i-1])c.lineTo(x(t),y(ys[i]));else c.moveTo(x(t),y(ys[i]));});c.stroke();
      for(const edit of changes.filter(i=>!i.excluded))for(const index of edit.frames){
        const f=p.frameMap.get(index);c.fillStyle=f.kind==="active"?"#b44214":"#116e68";c.fillRect(x(f.time_s)-1,9,2,9);
      }
    }
    function caption(f){
      const raw=Number.isSafeInteger(f.timestamp_raw_ms)?" · 设备时间戳 "+f.timestamp_raw_ms+" ms":"";
      return (f.kind==="active"?"主动":"被动")+" · 原帧 "+f.index+" · "+time(f.time_s)+raw;
    }
    function figure(f){
      const q=el("figure"),im=el("img");
      if(f){im.loading="lazy";im.alt=caption(f);im.src=selectedUri(f);im.onclick=()=>showZoom(f);}
      q.append(im,el("figcaption","real-sub",f?caption(f):"无可用预览"));return q;
    }
    function editFrame(base,edit,i,value){
      const previous=clone(draft.intervals),id=base.frames[i];
      edit.frames[i]=value;
      if(frameRole(i)==="active")for(const other of localPack.intervals)for(const slot of [0,10])if(other.frames[slot]===id)draft.intervals.find(x=>x.id===other.id).frames[slot]=value;
      try{validateSelection(localPack,draft.intervals);}
      catch(e){draft.intervals=previous;renderDetail();message(e.message);return;}
      dirty=true;renderDetail();
    }
    function renderDetail(){
      stopPlayer();const a=selected(),p=localPack;
      if(!owner){detail.replaceChildren(el("h2","","TIP Real 真实数据审核"),el("p","real-sub","请使用 Research Workspace 账号登录。"));return;}
      if(!a){detail.replaceChildren(el("h2","","没有匹配录像"),el("p","real-sub","当前筛选下无录像。处理完成的新录像会自动出现。"));return;}
      const status=el("p","real-sub");status.dataset.message="";
      const header=el("div","real-toolbar");header.append(btn("← 上一段",()=>next(-1)),btn("下一段 →",()=>next(1)),el("span","real-sub",states[a.status]||a.status));
      detail.replaceChildren(header,el("h2","",a.name),status);
      if(!p||!draft){status.textContent=loading?"正在读取已授权预览…":"未加载。";return;}
      const available=canEdit(a.project_id);
      detail.append(el("p","real-sub",[p.scene,Number.isFinite(p.temperature_c)?p.temperature_c+" °C":null,
        Number.isFinite(p.distance_cm)?p.distance_cm+" cm":null,p.source_number?"原始编号 "+p.source_number:null,
        "录像 "+time(p.duration_s),p.intervals.length+" 个区间",p.review_stage==="provisional"||p.status==="provisional"?"初筛待复核":["automatic","algorithm_checked"].includes(p.review_stage)?"自动筛选已复核":null].filter(Boolean).join(" · ")));
      const notes=tokens(p.flags);
      if(notes.length)detail.append(el("p","real-flags","异常标记　"+notes.join("、")));
      const curve=el("div","real-card"),canvas=el("canvas","real-curve");
      canvas.setAttribute("aria-label","完整录像信号，橙色标出主动脉冲，绿色标出当前选帧");
      const ranges=Array.isArray(p.display)&&p.display.length===2&&p.display.every(Number.isFinite)?" · 序列统一存储值范围 "+p.display.join("–"):"";
      curve.append(el("h3","","完整录像信号"),canvas,el("p","real-sub","橙色为主动脉冲，绿色为纳入预览的区间。"+ranges+(p.curve?.signal_label?" · "+p.curve.signal_label:"")));detail.append(curve);
      drawCurve(canvas,p,draft.intervals);
      const layers=el("div","real-layers");detail.append(layers);
      const base=p.intervals.find(x=>x.id===intervalID)||p.intervals[0],edit=draft.intervals.find(x=>x.id===base?.id);
      if(edit){
        intervalID=base.id;
        const card=el("section","real-card"),nav=el("div","real-toolbar"),selectInterval=el("select");
        selectInterval.setAttribute("aria-label","选择有效区间");selectInterval.append(...p.intervals.map(x=>opt(x.id,"区间 "+x.id+(draft.intervals.find(a=>a.id===x.id)?.excluded?"（已淘汰）":""))));
        selectInterval.value=base.id;selectInterval.onchange=()=>{intervalID=selectInterval.value;selectedFrame=0;renderDetail();};
        const exclude=el("input");exclude.type="checkbox";exclude.checked=edit.excluded;exclude.disabled=!available||saving;
        exclude.onchange=()=>{edit.excluded=exclude.checked;dirty=true;renderDetail();};
        const exclusion=el("label");exclusion.append(exclude," 淘汰该区间");
        nav.append(selectInterval,exclusion,el("span","real-sub","区间 "+time(p.frameMap.get(edit.frames[0]).time_s)+" 至 "+time(p.frameMap.get(edit.frames[10]).time_s)));
        const imgs=edit.frames.map(i=>p.frameMap.get(i));
        const comparison=el("div","real-dual"),passive=imgs[1];comparison.append(figure(imgs[0]),figure(passive));
        card.append(nav,el("h3","","主动与被动对照"),comparison,el("h3","","区间顺序与原始时间"));
        if(tokens(base.flags).length)card.append(el("p","real-flags","区间异常　"+tokens(base.flags).join("、")));
        const strip=el("div","real-thumbs"),playback=el("div","real-playback"),playerFigure=figure(imgs[selectedFrame]),play=el("div","real-toolbar");
        const rate=el("select");rate.append(opt("1","原始时间"),opt("2","2×"),opt("4","4×"));rate.setAttribute("aria-label","播放速度");
        const update=i=>{
          selectedFrame=i;const f=imgs[i],im=playerFigure.querySelector("img");
          im.src=selectedUri(f);im.alt=caption(f);im.onclick=()=>showZoom(f);
          playerFigure.querySelector("figcaption").textContent=caption(f);
          [...strip.children].forEach((n,k)=>n.setAttribute("aria-current",String(i===k)));
        };
        const step=i=>{
          update(i);if(i<imgs.length-1)player=setTimeout(()=>step(i+1),Math.max(12,1000*(imgs[i+1].time_s-imgs[i].time_s)/Number(rate.value)));
          else player=null;
        };
        play.append(btn("播放区间",()=>{stopPlayer();step(0);}),btn("暂停",stopPlayer),rate);
        playback.append(play,playerFigure);
        imgs.forEach((f,i)=>{
          const cell=el("div","real-thumb"),b=btn(String(i+1).padStart(2,"0")+" · "+(frameRole(i)==="active"?"主动":"被动"),()=>{stopPlayer();update(i);});
          const im=el("img");im.src=selectedUri(f);im.loading="lazy";im.alt=caption(f);b.prepend(im);
          const ts=el("span","real-sub",caption(f));cell.append(b,ts);
          cell.setAttribute("aria-current",String(i===selectedFrame));
          const alternatives=candidateList(base,i).filter(index=>p.frameMap.get(index)?.kind===frameRole(i));
          const chooser=el("select");chooser.setAttribute("aria-label","替换第 "+(i+1)+" 帧");
          chooser.append(...alternatives.map(index=>opt(String(index),"帧 "+index+" · "+time(p.frameMap.get(index).time_s))));
          chooser.value=String(f.index);chooser.disabled=!available||saving||alternatives.length<2;
          chooser.title=alternatives.length<2?"暂无通过筛查的替换候选":"固定槽位内的可选原始帧";
          chooser.onchange=()=>editFrame(base,edit,i,Number(chooser.value));cell.append(chooser);strip.append(cell);
        });
        card.append(strip,playback);layers.append(card);
      }else{
        const empty=el("section","real-card");empty.append(el("p","real-sub","该录像没有合格区间。可核对曲线、主动脉冲及异常。"));
        if(p.frames.length){const keyframes=el("div","real-thumbs");for(const f of p.frames.slice(0,24))keyframes.append(figure(f));empty.append(keyframes);}
        layers.append(empty);
      }
      const controls=el("div","real-card real-controls"),col=el("div"),actions=el("div","real-toolbar"),notesBox=el("textarea");
      notesBox.rows=2;notesBox.maxLength=3000;notesBox.value=draft.note;notesBox.disabled=!available||saving;notesBox.setAttribute("aria-label","审核备注");
      notesBox.placeholder="备注";notesBox.oninput=()=>{draft.note=notesBox.value;dirty=true;};
      for(const [s,label] of [["accepted","1 通过"],["rejected","2 淘汰"],["hold","3 待复核"],[a.status,"保存编辑"]]){
        const b=btn(label,()=>void save(s));b.disabled=!available||saving||s==="accepted"&&!draft.intervals.some(i=>!i.excluded);actions.append(b);
      }
      const undoButton=btn("Z 撤销",()=>void undoLatest());undoButton.disabled=!available||saving||!(undo&&undo.id===a.id);actions.append(undoButton);
      const discard=btn("重新读取",()=>void select(a.id,true));discard.disabled=saving;actions.append(discard);
      col.append(el("h3","","审核"),actions,el("p","real-sub","← / → 切换录像 · Z 撤销上一笔 · 原帧编号按 0 起算。"));
      controls.append(col,notesBox);layers.append(controls);
      if(dirty)status.textContent="有未保存的编辑。";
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
      const intervals=Array.isArray(reply?.intervals)?reply.intervals:p.intervals.map(x=>({id:x.id,excluded:false,frames:[...x.frames]}));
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
      currentID=id||null;intervalID=null;selectedFrame=0;localPack=null;draft=null;dirty=false;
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
      Object.assign(a,{status:changes.status,note:changes.note,revision:Number(row.revision),reviewed_at:row.reviewed_at||a.reviewed_at});
      baseReview=clone(changes);draft=clone(changes);serverRevision=Number(row.revision);dirty=false;
      undo=previous?{id:a.id,rev:Number(row.revision),previous}:null;
      saving=false;
      renderCatalog();renderDetail();message("审核已同步。");
    }
    async function save(status){
      const a=selected();if(!a||!draft||saving||!canEdit(a.project_id))return;
      if(status==="accepted"&&!draft.intervals.some(i=>!i.excluded)){message("没有保留区间。请选择待复核或淘汰。");return;}
      if(Number(a.revision)!==serverRevision){message("该录像已有新审核。请重新读取后再提交。");return;}
      saving=true;
      const changes={...clone(draft),status};
      if(equal(changes,baseReview)){saving=false;message("当前审核无改动。");return;}
      try{await commit(a,changes,serverRevision,clone(baseReview));}
      catch(e){message(e.message+"。编辑仍在本页。");}
      finally{saving=false;}
    }
    async function undoLatest(){
      const a=selected();if(!a||!undo||undo.id!==a.id||saving||!canEdit(a.project_id))return;
      if(dirty&&!confirm("当前编辑尚未保存。撤销上一笔会丢弃这些编辑，仍要撤销？"))return;
      if(Number(a.revision)!==undo.rev){message("该录像已有新审核，无法撤销此笔。");return;}
      saving=true;try{await commit(a,undo.previous,undo.rev,null);}
      catch(e){message(e.message);}
      finally{saving=false;}
    }
    async function poll(force=false){
      if(!owner||hidden||polling||saving)return;
      polling=true;const login=owner;const before=selected();const old=before&&{revision:before.revision,hash:before.preview_sha256};
      try{
        const full=force||Date.now()-lastFull>120000||!newest;
        const fields="id,project_id,external_id,name,category,preview_path,preview_sha256,preview_bytes,preview_uploaded_at,status,note,reviewed_at,revision";
        const since=new Date(Math.max(0,newest-120000)).toISOString();
        const updates=full?"":"&or=(preview_uploaded_at.gte."+encodeURIComponent(since)+",reviewed_at.gte."+encodeURIComponent(since)+")";
        const data=await api("/rest/v1/workspace_assets?select="+fields+"&project_id=eq."+projectId+"&review_batch_id=is.null&preview_path=like.*/real/*&order=name.asc,id.asc&limit=150"+updates);
        if(login!==owner||hidden||!Array.isArray(data))return;
        const now=new Map(full?[]:rows.map(r=>[r.id,r]));
        for(const d of data){
          if(d.preview_path!==d.project_id+"/real/"+d.preview_sha256+".bin")continue;
          now.set(d.id,d);newest=Math.max(newest,Date.parse(d.reviewed_at)||0,Date.parse(d.preview_uploaded_at)||0);
        }
        rows=[...now.values()].sort((a,b)=>a.name.localeCompare(b.name,"zh",{numeric:true}));if(full)lastFull=Date.now();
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
    function reset(){++token;stopPlayer();closeZoom();clearImages();rows=[];currentID=null;localPack=null;draft=null;undo=null;dirty=false;cache.clear();highCache.clear();newest=0;lastFull=0;renderCatalog();renderDetail();}
    function activate(identity){
      hidden=false;
      if(owner!==identity){owner=identity;reset();}
      if(owner)void poll(true);else renderDetail();
    }
    function deactivate(){hidden=true;stopPlayer();closeZoom();}
    document.addEventListener("keydown",e=>{
      if(hidden||!owner||e.repeat||e.metaKey||e.ctrlKey||e.altKey||document.querySelector("dialog[open]")||/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)||e.target.isContentEditable)return;
      const actions={"1":()=>save("accepted"),"2":()=>save("rejected"),"3":()=>save("hold"),ArrowLeft:()=>next(-1),ArrowRight:()=>next(1),z:undoLatest,Z:undoLatest};
      if(actions[e.key]){e.preventDefault();void actions[e.key]();}
    });
    return {activate,deactivate,poll,reset:()=>{owner=null;reset();},dirty:()=>dirty};
  }
  globalThis.RealReview={attach,readPack,validateSelection,catalogMeta};
})();
