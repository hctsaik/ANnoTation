import {useEffect,useRef,useState} from "react";
import {api,request} from "./api";
import type {Item} from "./types";
import {initialFlow,mergeRows,processImage,signature,type Flow,type Result,type Setup} from "./labelPipeline";
import {LabPreview} from "./LabPreview";
import {preferences} from "./preferences";

type Props={mid:string;items:Item[];selected:string;labels:string[];locks:ReadonlySet<string>;setup?:Setup;configure:()=>void;
  refresh:()=>Promise<void>;lock:(v:boolean)=>void;locked:boolean;pending:(v:boolean)=>void};
function load(key:string):Flow[]{
  try{
    const raw=JSON.parse(preferences.getItem(key)??"[]");
    return Array.isArray(raw)?raw.filter(f=>f&&typeof f.name==="string"&&typeof f.label==="string"):[];
  }catch{return [];}
}
export function BatchPipeline({mid,items,selected,labels,locks,setup,configure,refresh,lock,locked,pending}:Props){
  const key="annotation-studio:"+mid+":pipelines";
  const [saved,store]=useState(()=>load(key));
  const [flow,setFlow]=useState(initialFlow);
  const [results,update]=useState<Result[]>([]);
  const [status,say]=useState(""),[errors,warn]=useState("");
  const [keep,setKeep]=useState(false),[confirm,ask]=useState(false);
  const [problems,only]=useState(false),[page,setPage]=useState(0);
  const [progress,setProgress]=useState(0);
  const [offset,setOffset]=useState(0);
  const start=offset>=items.length?0:offset;
  const batch=items.slice(start,start+500);
  const control=useRef<AbortController|null>(null);
  const active=results.filter(r=>!r.done&&r.rows.some(row=>row.checked&&row.shape));
  const attention=results.filter(r=>r.rows.some(row=>row.warnings.length)||r.note);
  const visible=problems?attention:results;
  const ready=(!flow.model||!!setup)&&!!(flow.sam||flow.model)&&Number.isFinite(flow.min)&&flow.min>=0&&flow.min<=100&&Number.isFinite(flow.area)&&flow.area>=0;
  const pinned=flow.model&&flow.signature&&(!setup||flow.signature!==signature(setup));
  useEffect(()=>()=>control.current?.abort(),[]);
  useEffect(()=>pending(!!active.length),[active.length,pending]);
  function edit(changes:Partial<Flow>){
    if(Object.keys(changes).some(k=>k!=="name")){
      update([]);say("");setProgress(0);setPage(0);only(false);
    }
    setFlow(f=>({...f,...changes}));warn("");
  }
  async function save(){
    lock(true);warn("");
    try{
      const digest=flow.model&&setup?(await api.prefetchContext(mid,{...setup,item_ids:[selected]},new AbortController().signal)).model_digest:undefined;
      const bound={...flow,digest,signature:flow.model&&setup?signature(setup):undefined};
      const next=[bound,...saved.filter(f=>f.name!==flow.name)].slice(0,16);
      preferences.setItem(key,JSON.stringify(next));store(next);setFlow(bound);say("流程已儲存。模型與配方需符合指紋，Python 授權不會保存在流程內。");
    }catch(e){warn(String(e));}finally{lock(false);}
  }
  async function run(list:Item[]){
    if(!list.length||locked)return;
    const ctrl=new AbortController();control.current=ctrl;
    lock(true);update([]);warn("");only(false);setProgress(0);setPage(0);
    let bytes=0;
    const batchRun:{token?:string}={};
    try{
      for(const [i,item] of list.entries()){
        const progress=(s:string)=>say(`${i+1} / ${list.length} · ${item.name} · ${s}`);
        progress("準備中");
        try{
          const row=await processImage(mid,item,flow,setup,locks,labels,ctrl.signal,progress,batchRun);
          ctrl.signal.throwIfAborted();
          bytes+=JSON.stringify(row).length;
          if(bytes>64*1024*1024){warn("已達 64 MiB 預覽上限，請先覆核再縮小批次。");break;}
          update(prev=>[...prev,row]);
        }catch(e){
          if(ctrl.signal.aborted)break;
          update(prev=>[...prev,{id:item.item_id,name:item.name,width:1,height:1,rows:[],ms:0,revision:"",note:String(e)}]);
          if((e as {status?:number}).status===403){warn("授權已失效，請重新授權後續跑。");break;}
        }
        setProgress(i+1);
      }
      say(ctrl.signal.aborted?"已停止，保留已完成預覽。":"預覽結束，尚未寫入。請勾選要採用的候選。");
    }finally{lock(false);control.current=null;}
  }
  async function apply(){
    lock(true);ask(false);warn("");
    let count=0;
    try{
      for(const r of active){
        try{
          const d=await api.detail(mid,r.id);
          const annotation=mergeRows(d,r,keep);
          const result=await request<{saved:boolean}>(`/api/manifests/${encodeURIComponent(mid)}/items/${encodeURIComponent(r.id)}/save-reviewed`,{
            method:"POST",body:JSON.stringify({annotation,revision:r.revision,work_revision:r.work})});
          if(!result.saved)throw new Error("未確認儲存");
          count++;update(prev=>prev.map(p=>p===r?{...p,done:true,note:undefined}:p));
        }catch(e){update(prev=>prev.map(p=>p===r?{...p,note:String(e)}:p));}
      }
      say(`已儲存 ${count} 張，失敗 ${active.length-count} 張。`);
      if(count)await refresh();
    }finally{lock(false);}
  }
  const filter=<div className="lab-step" key="filter"><label><input type="checkbox" checked={flow.filter} onChange={e=>edit({filter:e.target.checked})}/>候選篩選</label>
    {flow.filter&&<div className="lab-line">
      <label>最低分數 % <input type="number" min="0" max="100" value={flow.min} onChange={e=>edit({min:e.target.valueAsNumber})}/></label>
      <label>最小面積 px² <input type="number" min="0" value={flow.area} onChange={e=>edit({area:e.target.valueAsNumber})}/></label>
      <input placeholder="類別，留空表示全部" aria-label="流程類別" value={flow.label} onChange={e=>edit({label:e.target.value})}/>
      {flow.sam&&<button onClick={()=>edit({after:!flow.after})}>{flow.after?"移到 SAM 前":"移到 SAM 後"}</button>}</div>}
    </div>;
  const single=items.filter(i=>i.item_id===selected);
  return <div className="lab-section">
    <h3>批次 SAM 與 AI 流程</h3>
    <p>依目前影像清單處理，每批最多 500 張。原圖維持不變，已確認、排除與鎖定的物件會跳過。</p>
    <fieldset disabled={locked||!!active.length||confirm}>
      <div className="lab-line"><select aria-label="載入流程" value="" onChange={e=>{if(e.target.value){update([]);say("");warn("");setFlow(saved[Number(e.target.value)]);}}}>
        <option value="">載入我的流程</option>{saved.map((s,i)=><option key={s.name} value={i}>{s.name}</option>)}</select>
        <input aria-label="流程名稱" maxLength={50} value={flow.name} onChange={e=>edit({name:e.target.value})}/>
        <button disabled={!ready||!flow.name.trim()} onClick={()=>void save()}>儲存流程</button></div>
      <div className="lab-steps">
        <div className="lab-step"><label><input type="checkbox" checked={flow.model} onChange={e=>edit({model:e.target.checked,digest:undefined,signature:undefined})}/>使用 AI 預框</label>
          {flow.model?<div className="lab-line"><small>{setup?`${setup.inference_recipe?"影像強化配方 → ":"原圖 → "}${setup.model_name||setup.provider} · ${Number((setup.confidence*100).toFixed(1))}%`:"尚未選擇可用的偵測模型"}</small><button onClick={configure}>設定模型與配方 ↗</button></div>:<small>使用已儲存的矩形框</small>}
        </div>
        {(!flow.sam||!flow.after)&&filter}
        <div className="lab-step"><label><input type="checkbox" checked={flow.sam} onChange={e=>edit({sam:e.target.checked})}/>SAM 精修</label>
          <small>{flow.sam?"使用框提示，檢查破碎、面積與越界":"保留模型矩形"}</small></div>
        {flow.sam&&flow.after&&filter}
      </div>
      {pinned&&<p role="alert">模型設定或配方已變更，請重新核對並儲存流程。</p>}
      <div className="lab-line">{items.length>500&&<select aria-label="選擇批次範圍" value={start} onChange={e=>{setOffset(Number(e.target.value));update([]);say("");}}>
        {Array.from({length:Math.ceil(items.length/500)},(_,i)=><option key={i} value={i*500}>第 {i*500+1}–{Math.min(items.length,i*500+500)} 張</option>)}
      </select>}<button disabled={!ready||!!pinned||!single.length} onClick={()=>void run(single)}>單張試跑</button>
        <button className="lab-primary" disabled={!ready||!!pinned||!items.length} onClick={()=>void run(batch)}>預覽{start?"本批":"前"} {batch.length} 張</button>
        {!!attention.length&&<button disabled={!ready||!!pinned} onClick={()=>void run(items.filter(i=>attention.some(r=>!r.done&&r.id===i.item_id)))}>重試異常影像</button>}</div>
    </fieldset>
    <div className="lab-line"><span role="status">{status}</span>{control.current&&<button onClick={()=>control.current?.abort()}>停止處理</button>}</div>
    {errors&&<p role="alert">{errors}</p>}
    {!!results.length&&<>
      <div className="lab-line"><strong>已處理 {progress} 張</strong><button aria-pressed={problems} onClick={()=>{only(!problems);setPage(0);}}>需檢查 {attention.length} 張</button>
        <button disabled={locked||confirm} onClick={()=>update(prev=>prev.map(r=>r.done||r.note?r:{...r,rows:r.rows.map(c=>({...c,checked:!!c.shape&&!c.warnings.length}))}))}>勾選無異常候選</button>
        <button disabled={locked||confirm} onClick={()=>update(prev=>prev.map(r=>({...r,rows:r.rows.map(c=>({...c,checked:false}))})))}>取消勾選</button>
        {!flow.model&&<label><input type="checkbox" checked={keep} disabled={locked||confirm} onChange={e=>setKeep(e.target.checked)}/>另保留原框</label>}
        <button className="lab-primary" disabled={locked||!active.length||confirm} onClick={()=>ask(true)}>採用 {active.length} 張…</button></div>
      {confirm&&<div className="lab-confirm">{flow.model||keep?"將追加候選":"將以遮罩取代勾選的矩形，原框座標附在遮罩內"}，逐張保存，未勾選的物件維持原狀。
        <button onClick={()=>ask(false)}>取消</button><button onClick={()=>void apply()}>確認儲存</button></div>}
      <div className="lab-cards">{visible.slice(page,page+8).map(r=><article key={r.id}>
        <strong>{r.name} · {r.done?"已儲存":r.ms+" ms"}</strong>
        {!!r.rows.length&&<LabPreview mid={mid} id={r.id} w={r.width} h={r.height} shapes={r.rows.flatMap(c=>[c.source,...(c.shape&&c.shape!==c.source?[c.shape]:[])])}/>}
        {r.note&&<small>{r.note}</small>}
        {r.rows.map((c,index)=><label key={index}><input type="checkbox" disabled={locked||confirm||!c.shape||r.done} checked={c.checked}
          onChange={()=>update(prev=>prev.map(p=>p!==r?p:{...r,rows:r.rows.map(x=>x===c?{...c,checked:!c.checked}:x)}))}/>
          {c.source.label} {c.source.score!=null&&Math.round(c.source.score*100)+"%"} <em>{c.warnings.join("、")}</em></label>)}
      </article>)}</div>
      {visible.length>8&&<div className="lab-line"><button disabled={!page} onClick={()=>setPage(page-8)}>上一頁</button>{page+1}–{Math.min(visible.length,page+8)} / {visible.length}<button disabled={page+8>=visible.length} onClick={()=>setPage(page+8)}>下一頁</button></div>}
    </>}
  </div>;
}
