import {useEffect,useRef,useState} from "react";
import {api,type QualityIssue,type QualityRow,type QualityRequest} from "./api";
import {ExtensionParameters,defaults,type Parameters} from "./ExtensionParameters";
import type {ExtensionAccessList} from "./ExtensionPanel";
import type {PredictionSummary} from "./modelPreview";
import type {Item} from "./types";

type Props={
  manifest:string;items:Item[];selected:string;version?:string;shapeIds:readonly string[];
  access?:ExtensionAccessList;blocked:boolean;flagBlocked?:boolean;
  navigate:(id:string)=>void;locate:(id:string)=>void;flag:()=>void;
};
const captions={geometry:"幾何",model:"模型比較",lv:"LV 相似圖",extension:"檢查外掛"};
const errorText=(reason:unknown)=>reason instanceof Error ? reason.message : "檢查失敗，請重試。";

export function QualityPanel({manifest,items,selected,version,shapeIds,access={},blocked,flagBlocked,navigate,locate,flag}:Props){
  const [rules,setRules]=useState(["geometry"]);
  const [rows,setRows]=useState<QualityRow[]>([]);
  const [total,setTotal]=useState(0);
  const [running,setRunning]=useState(false);
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState("");
  const [min,setMin]=useState("3");
  const [overlap,setOverlap]=useState("90");
  const [score,setScore]=useState("");
  const [run,setRun]=useState("");
  const [runs,setRuns]=useState<PredictionSummary[]>([]);
  const [ext,setExt]=useState("");
  const [params,setParams]=useState<Parameters|null>({});
  const [pending,setPending]=useState<{row:QualityRow;index:number;from:string}>();
  const controller=useRef<AbortController | undefined>(undefined);
  const names=useRef(new Map<string,string>());
  const model=rules.includes("model");
  const inspect=rules.includes("extension");
  const grant=access[ext];
  useEffect(()=>{
    if(!model) return;
    let current=true;
    api.predictionRuns(manifest).then(data=>{if(current) setRuns(data.runs.filter(r=>r.task==="detection"));})
      .catch(e=>{if(current) setError(errorText(e));});
    return ()=>{current=false;};
  },[manifest,model]);
  useEffect(()=>()=>controller.current?.abort(),[manifest]);
  useEffect(()=>{
    if(!pending) return;
    const {row,index,from}=pending;
    if(selected!==row.item_id) {
      if(selected!==from) setPending(undefined);
      return;
    }
    if(!version || blocked) return;
    const id=shapeIds[index];
    if(version!==row.work_revision || !id) {
      setPending(undefined);setError("標註版本已變更，請重新檢查。");return;
    }
    const check=new AbortController();
    api.detail(manifest,selected,check.signal).then(detail=>{
      if(check.signal.aborted) return;
      setPending(undefined);
      if(detail.work_revision===version && detail.annotation.shapes[index]) locate(id);
      else setError("標註版本已變更，請重新檢查。");
    }).catch(e=>{if(!check.signal.aborted){setPending(undefined);setError(errorText(e));}});
    return ()=>check.abort();
  },[pending,manifest,selected,version,shapeIds,blocked,locate]);
  function cancel(){
    controller.current?.abort();setRunning(false);
  }
  const validPct=(s:string)=>s.trim()!=="" && Number(s)>=0 && Number(s)<=100;
  const valid=rules.length>0 && (!model || (run && validPct(score))) &&
    (!rules.includes("geometry") || (Number(min)>0 && Number.isFinite(Number(min)) && validPct(overlap))) &&
    (!inspect || (grant && params));
  async function start(ids:string[]){
    if(!valid || !ids.length || blocked || running) return;
    controller.current?.abort();
    const job=new AbortController();
    controller.current=job;
    const body:Omit<QualityRequest,"item_ids">={rules,params:{
      ...(rules.includes("geometry") ? {min_side_px:Number(min),overlap_iou:Number(overlap)/100} : {}),
      ...(model ? {model_min_score:Number(score)/100} : {})},
      ...(model ? {run_id:run}:{}),
      ...(inspect && grant && params ? {extension:{extension_id:ext,digest:grant.entry.digest,permit_id:grant.permit_id,params}}:{})};
    names.current=new Map(items.map(item=>[item.item_id,item.name]));
    setRows([]);setTotal(ids.length);setError("");setRunning(true);setPending(undefined);
    try {
      for(let i=0;i<ids.length && !job.signal.aborted;i+=100){
        const batch=ids.slice(i,i+100);
        const result=await api.qualityCheck(manifest,{...body,item_ids:batch},job.signal);
        if(job.signal.aborted) return;
        if(result.items.length!==batch.length || result.items.some((r,n)=>r.item_id!==batch[n]))
          throw new Error("檢查結果與清單不符，請重試。");
        setRows(old=>old.concat(result.items));
        if(i+100<ids.length) await new Promise(resolve=>setTimeout(resolve,350));
      }
    } catch(e){if(!job.signal.aborted) setError(errorText(e));}
    finally{if(!job.signal.aborted) setRunning(false);}
  }
  async function dismiss(row:QualityRow,issue:QualityIssue){
    if(!row.work_revision || saving) return;
    setSaving(true);setError("");
    try {
      const update=await api.qualityDisposition(manifest,row.item_id,issue.issue_id,row.work_revision,!issue.dismissed);
      setRows(list=>list.map(r=>r===row?{...r,issues:r.issues.map(i=>i.issue_id===update.issue_id?{...i,dismissed:update.dismissed}:i)}:r));
    } catch(e){setError(errorText(e));}finally{setSaving(false);}
  }
  return <section className="quality-panel" aria-label="品質檢查">
    <fieldset disabled={blocked || running || saving}>
      <legend>唯讀檢查</legend>
      {Object.entries(captions).map(([key,text])=><label key={key}><input type="checkbox" checked={rules.includes(key)}
        onChange={e=>setRules(e.target.checked?[...rules,key]:rules.filter(k=>k!==key))}/>{text}</label>)}
      {rules.includes("geometry") && <>
        <label>最短邊 px<input type="number" min="0" value={min} onChange={e=>setMin(e.target.value)}/></label>
        <label>重疊 IoU %<input type="number" min="0" max="100" value={overlap} onChange={e=>setOverlap(e.target.value)}/></label>
      </>}
      {model && <><select aria-label="檢查批次" value={run} onChange={e=>setRun(e.target.value)}>
        <option value="">選擇偵測批次</option>
        {runs.map(r=><option key={r.run_id} value={r.run_id}>{r.model_id} · {r.created_at}</option>)}
      </select><label>比較門檻 %<input type="number" min="0" max="100" value={score} onChange={e=>setScore(e.target.value)}/></label></>}
      {inspect && <><select aria-label="選擇檢查外掛" value={ext} onChange={e=>{
        setExt(e.target.value);setParams(defaults(access[e.target.value]?.entry?.manifest.parameters ?? {}));
      }}><option value="">請先授權 inspect 外掛</option>
        {Object.values(access).filter(g=>g.entry.manifest.kind==="inspect").map(({entry})=>
          <option key={entry.extension_id} value={entry.extension_id}>{entry.manifest.name}</option>)}</select>
        {grant && <ExtensionParameters key={ext} schema={grant.entry.manifest.parameters} onChange={setParams}/>}</>}
      <button type="button" className="quiet-button" disabled={!valid || !selected} onClick={()=>void start([selected])}>檢查此圖</button>
      <button type="button" className="primary-button" disabled={!valid || !items.length}
        onClick={()=>void start(items.map(i=>i.item_id))}>檢查清單 {items.length} 張</button>
    </fieldset>
    {blocked && <small>請先完成操作並儲存草稿。</small>}
    {!!total && <div role="status">已檢查 {rows.length} / {total} · 未完成 {total-rows.length}
      {running && <button type="button" className="text-action" onClick={cancel}>取消檢查</button>}</div>}
    {error && <p role="alert">{error}</p>}
    {!!rows.length && !rows.some(r=>r.issues.length || r.status!=="complete") && <p>已檢查的影像未發現問題。</p>}
    {rows.filter(r=>r.issues.length || r.status!=="complete").map(row=>
      <article key={row.item_id}><strong>{names.current.get(row.item_id) ?? row.item_id}</strong>
        {Object.entries(row.unavailable_rules).map(([key,reason])=><p key={key}>{row.status==="error"?"讀取錯誤":"未涵蓋"} · {reason}</p>)}
        {row.issues.map(issue=><div key={issue.issue_id}>
          <p>{issue.dismissed?"已忽略 · ":""}{issue.message}</p>
          <small>{Object.entries(issue.evidence).filter(([k])=>!k.endsWith("revision")).map(([k,v])=>k+" "+v).join(" · ")}</small>
          {issue.shape_indices.map(index=><button type="button" key={index} className="text-action" disabled={blocked}
            onClick={()=>{setError("");setPending({row,index,from:selected});if(selected!==row.item_id)navigate(row.item_id);}}>定位物件 {index+1}</button>)}
          {!issue.shape_indices.length && <button type="button" className="text-action" disabled={blocked} onClick={()=>navigate(row.item_id)}>前往影像</button>}
          <button type="button" className="text-action" disabled={blocked || saving} onClick={()=>void dismiss(row,issue)}>{issue.dismissed?"還原提示":"忽略提示"}</button>
        </div>)}
        {row.issues.length>0 && <button type="button" className="quiet-button" disabled={flagBlocked || blocked ||
          selected!==row.item_id || version!==row.work_revision} onClick={flag}>轉待確認</button>}
      </article>)}
  </section>;
}
