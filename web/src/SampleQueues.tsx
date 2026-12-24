import {useLayoutEffect,useEffect,useMemo,useRef,useState} from "react";
import {api,type QueueKind,type SampleQuery,type SampleResult} from "./api";
import type {PredictionSummary} from "./modelPreview";

const kinds:Record<QueueKind,string>={
  mixed:"智慧抽樣",near_threshold:"依規則未警報",empty_run:"零候選",unlabeled:"未標註",
  possible_false_negative:"可能漏檢",possible_false_positive:"可能誤報",possible_missing_label:"可能漏標",
  disagreement:"模型分歧",rare:"稀有類別",similar:"LV 相似圖",outlier:"LV 離群圖",
};
const percent=(n:number)=>Number((n*100).toPrecision(12))+"%";
const valid=(v:string)=>v.trim()!=="" && Number(v)>=0 && Number(v)<=100;
type Props={
  manifest:string;selected:string;items:readonly {item_id:string;name:string}[];
  active?:SampleResult;onApply:(result?:SampleResult)=>void;
};
type Match=SampleResult["matches"][number];

export function queueReason({reason,evidence:e}:Match){
  if(e.highest!==undefined) return e.count+" 個命中 · 最高 "+percent(e.highest)+" · 距門檻 "+percent(e.gap!);
  if(e.counts) return Object.entries(e.counts).map(([k,n])=>k+" "+n+" 張").join(" · ");
  if(e.distance!==undefined) return "距離 "+e.distance;
  if(e.score!==undefined) return "離群分數 "+e.score;
  if(e.differences) return e.differences.length+" 處模型分歧";
  if(e.issues) return reason+" × "+e.issues.length;
  return reason;
}

function Evidence({match}:{match:Match}){
  const e=match.evidence;
  return <div className="sample-evidence">{queueReason(match)}
    {e.issues?.map(i=><div key={i.issue_id}>{i.labels.join(", ")} · {i.shape_indices.map(n=>"物件 "+(n+1)).join(", ")}
      {i.evidence.candidate_id && "候選 "+i.evidence.candidate_id+" "+percent(Number(i.evidence.score))}</div>)}
    {e.differences?.map(({a,b,iou},n)=><div key={n}>
      {[a,b].map((box,k)=><div key={k}>{k?"B":"A"} · {box?box.label+" "+percent(box.score)+" ["+box.bounds.join(", ")+"]":"未配對"}</div>)}
      {iou!==undefined && "IoU "+iou.toFixed(3)}</div>)}
  </div>;
}

function Summary({active,items,selected}:{active:SampleResult;items:Props["items"];selected:string}){
  const names=useMemo(()=>new Map(items.map(i=>[i.item_id,i.name])),[items]);
  const s=active.source;
  const current=active.matches.find(i=>i.item_id===selected);
  const floors=(values:number[]=[])=>values.length?values.map(percent).join("、"):"未知";
  return <div className="sample-summary">
    <strong>{kinds[s.kind]} · 全集命中 {active.total} 張</strong>
    {s.counts && <div>門檻附近／分歧／離群／相似／零候選<br/>{s.counts.join(" · ")}，排除重複 {s.duplicates} 張
      <small>{s.missing?.join(" · ")}</small></div>}
    {s.model_id && <div>{s.model_id} · {s.run_id} · 保留下限 {floors(s.floors)}</div>}
    {s.compare && <div>{s.compare.model_id} · {s.compare_run_id} · 保留下限 {floors(s.compare.floors)}</div>}
    {(s.kind==="near_threshold"||s.kind==="mixed") ? <div>{percent(s.lower!)}～{percent(s.upper!)} · 任一物件 {s.operator==="gt"?">":"≥"} {percent(s.alarm!)} 即警報
      <small>依全圖所有類別推算，未核對產線事件。</small></div> :
      s.alarm!==undefined && <div>比較分數 ≥ {percent(s.alarm)}</div>}
    {s.method && <div>{s.method} · {s.batch_id ?? names.get(s.seed_item_id??"")} {s.partial && "僅搜尋已配對的 "+s.covered+" 張"}</div>}
    {current && <Evidence match={current}/>}
    <details><summary>無法判定 {active.unavailable.length} 張</summary>
      {active.unavailable.map(i=><div key={i.item_id}>{names.get(i.item_id)} · {i.reason}</div>)}
    </details>
  </div>;
}

export function SampleQueues({manifest,items,selected,active,onApply}:Props){
  const [open,setOpen]=useState(false);
  const [kind,setKind]=useState<QueueKind>("near_threshold");
  const [runs,setRuns]=useState<PredictionSummary[]>([]);
  const [run,setRun]=useState("");
  const [other,setOther]=useState("");
  const [lower,setLower]=useState("40"),[upper,setUpper]=useState("60"),[alarm,setAlarm]=useState("60");
  const [op,setOp]=useState<"gt"|"gte">("gt");
  const [count,setCount]=useState("5");
  const [error,setError]=useState(""),[loading,setLoading]=useState(false);
  const [missing,setMissing]=useState<QueueKind>();
  const [refresh,setRefresh]=useState(0);
  const currentApply=useRef(onApply);
  useLayoutEffect(()=>{currentApply.current=onApply;},[onApply]);
  const pending=useRef<AbortController|undefined>(undefined);
  const near=kind==="near_threshold", compare=kind==="disagreement";
  const model=near || compare || kind.startsWith("possible_") || kind==="empty_run";
  const numeric=kind==="outlier" || kind==="rare";
  useEffect(()=>()=>pending.current?.abort(),[manifest]);
  useEffect(()=>{
    if(!open || !model) return;
    let current=true;
    api.predictionRuns(manifest).then(data=>{
      if(current) setRuns(data.runs.filter(r=>r.task==="detection"));
    }).catch(()=>{if(current)setError("無法讀取偵測批次，請更新清單。");});
    return ()=>{current=false;};
  },[manifest,open,model,refresh]);
  function cancel(){pending.current?.abort();setLoading(false);}
  async function apply(){
    const body:SampleQuery={kind};
    cancel();setError("");
    if(model){
      if(!runs.some(r=>r.run_id===run)) return setError("請先選擇偵測批次。");
      body.run_id=run;
      if(compare){
        if(other===run || !runs.some(r=>r.run_id===other)) return setError("請選擇另一個模型的批次。");
        body.compare_run_id=other;
      }
      if(kind!=="empty_run"){
        if(!valid(alarm)) return setError("門檻須介於 0～100%。");
        body.alarm=Number(alarm)/100;
      }
      if(near){
        if(!valid(lower)||!valid(upper)||Number(lower)>Number(upper)||Number(upper)>Number(alarm))
          return setError("請輸入 0 ≤ 下限 ≤ 上限 ≤ 警報門檻 ≤ 100%。");
        Object.assign(body,{lower:Number(lower)/100,upper:Number(upper)/100,operator:op});
      }
    }else if(numeric){
      if(!Number.isSafeInteger(Number(count))||Number(count)<1) return setError("張數請輸入正整數。");
      body[kind==="rare"?"rare_max_images":"limit"]=Number(count);
    }else if(kind==="similar"){
      if(!selected) return setError("請先選取參考圖。");
      body.seed_item_id=selected;
    }
    const request=new AbortController();
    pending.current=request;setLoading(true);
    try{
      const result=await api.sampleQueue(manifest,body,request.signal);
      if(request.signal.aborted) return;
      if(result.source.disabled){setMissing(kind);setError(result.source.disabled);return;}
      currentApply.current(result);
    }catch(e){if(!request.signal.aborted)setError(e instanceof Error?e.message:"查詢失敗。");}
    finally{if(!request.signal.aborted)setLoading(false);}
  }
  const options=runs.map(r=><option key={r.run_id} value={r.run_id}>{r.model_id} · {r.created_at} · {r.run_id}</option>);
  return <section className="sample-queues" aria-label="樣本佇列">
    <div><button type="button" className="text-action" aria-expanded={open} onClick={()=>setOpen(!open)}>樣本佇列</button>
      {active && <button type="button" className="text-action" onClick={()=>{cancel();setError("");onApply();}}>退出佇列</button>}</div>
    {active && <small>{kinds[active.source.kind]} · 已暫停物件分數篩選</small>}
    {open && <div className="sample-options">
      <select aria-label="佇列類型" value={kind} onChange={e=>{cancel();setKind(e.target.value as QueueKind);setError("");}}>
        {Object.entries(kinds).filter(([key])=>key!=="mixed").map(([k,title])=><option key={k} value={k}>{title}</option>)}</select>
      {model && <><select aria-label="推論批次" value={run} onChange={e=>setRun(e.target.value)}>
        <option value="">選擇偵測批次</option>{options}</select>
        {!runs.length && <small>尚無偵測批次。可在 AI 面板手動推論，保留下限請設在查詢下限或更低。</small>}
        {compare && <select aria-label="比較批次" value={other} onChange={e=>setOther(e.target.value)}>
          <option value="">另一模型的批次</option>{options}</select>}
        {near && <div className="sample-fields">
          <label>區間下限 %<input type="number" value={lower} onChange={e=>setLower(e.target.value)}/></label>
          <label>區間上限 %<input type="number" value={upper} onChange={e=>setUpper(e.target.value)}/></label></div>}
        {kind!=="empty_run" && <div className="sample-fields">
          {near && <label>警報條件<select value={op} onChange={e=>setOp(e.target.value as typeof op)}>
            <option value="gt">大於 &gt;</option><option value="gte">至少 ≥</option></select></label>}
          <label>{near?"警報門檻 %":"比較下限 ≥ %"}<input type="number" value={alarm} onChange={e=>setAlarm(e.target.value)}/></label></div>}
      </>}
      {numeric && <label>{kind==="rare"?"每類最多張數":"取前幾張"}<input type="number" value={count} onChange={e=>setCount(e.target.value)}/></label>}
      {kind==="similar" && <small>以目前影像為參考，只搜尋 LV 已提供的配對。</small>}
      <div className="sample-fields"><button type="button" className="primary-button" disabled={missing===kind} onClick={()=>void apply()}>套用佇列</button>
        {(model || missing===kind) && <button type="button" className="quiet-button" onClick={()=>{setMissing(undefined);setError("");setRefresh(n=>n+1);}}>更新來源</button>}</div>
      {loading && <button type="button" onClick={cancel}>查詢中，取消</button>}
      {error && <div role="alert">{error}</div>}
      {active && <Summary active={active} items={items} selected={selected}/>}
    </div>}
  </section>;
}
