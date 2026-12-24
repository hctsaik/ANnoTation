import {useEffect,useRef,useState} from "react";
import {api,type AnnotationDetail,type SampleResult} from "./api";
import {BatchPipeline} from "./BatchPipeline";
import {DatasetVersions} from "./DatasetVersions";
import {LabPreview} from "./LabPreview";
import type {Setup} from "./labelPipeline";
import type {PredictionSummary} from "./modelPreview";
import type {Item,Shape} from "./types";
import "./workbench-lab.css";

type Props={mid:string;selected:string;items:Item[];labels:string[];locks:ReadonlySet<string>;setup?:Setup;
  refresh:()=>Promise<void>;close:()=>void;configure:()=>void;navigate:(id:string)=>void;
  apply:(sample:SampleResult)=>void;local:boolean;image:string;detail:AnnotationDetail};
type Tab="pipeline"|"mining"|"compare"|"versions";
const names={pipeline:"批次 SAM",mining:"漏報挖掘",compare:"模型對照",versions:"版本與健檢"};
export function WorkbenchLab(props:Props){
  const {mid,selected,detail}=props;
  const [tab,pick]=useState<Tab>("pipeline");
  const [pending,setPending]=useState(false),[locked,lock]=useState(false);
  const [lower,low]=useState("40"),[upper,high]=useState("60"),[alarm,threshold]=useState("60");
  const [operator,op]=useState<"gt"|"gte">("gt");
  const [limit,setLimit]=useState("200"),[dedup,toggle]=useState(true);
  const [runs,list]=useState<PredictionSummary[]>([]),[run,setRun]=useState(""),[other,setOther]=useState("");
  const [error,fail]=useState(""),[sample,show]=useState<SampleResult>();
  const [sides,compare]=useState<Shape[][]>();
  const modal=useRef<HTMLDialogElement>(null);
  const controller=useRef<AbortController|null>(null);
  const options=runs.map(r=><option key={r.run_id} value={r.run_id}>{r.model_id} · {r.item_count} 張 · {new Date(r.created_at).toLocaleString()}</option>);
  useEffect(()=>{
    const d=modal.current!;d.showModal();
    return ()=>{controller.current?.abort();d.close();};
  },[]);
  useEffect(()=>{
    if(tab!=="mining"&&tab!=="compare")return;
    let live=true;
    api.predictionRuns(mid).then(data=>{
      if(!live)return;
      const rows=data.runs.filter(r=>r.task==="detection");list(rows);setRun(r=>rows.some(p=>p.run_id===r)?r:rows[0]?.run_id??"");
    }).catch(e=>{if(live)fail(String(e));});
    return ()=>{live=false;};
  },[mid,tab]);
  function reset(){fail("");show(undefined);compare(undefined);}
  function discard(){return !locked&&(!pending||window.confirm("將放棄這次尚未儲存的勾選，是否繼續？"));}
  function close(){if(discard())props.close();}
  async function query(){
    reset();lock(true);
    const c=new AbortController();controller.current=c;
    try{
      if(tab==="mining"){
        if(![lower,upper,alarm,limit].every(v=>v.trim())||+lower<0||+lower>+upper||+upper>+alarm||+alarm>100||!Number.isInteger(+limit)||+limit<1||+limit>2000)
          throw new Error("請檢查分數區間與門檻，抽樣張數須為 1–2,000。");
        const result=await api.sampleQueue(mid,{kind:"mixed",limit:+limit,run_id:run,compare_run_id:other||undefined,lower:+lower/100,upper:+upper/100,
          alarm:+alarm/100,operator,seed_item_id:selected,deduplicate:dedup},c.signal);
        show(result);
      }else{
        const rows=await Promise.all([run,other].map(async id=>{
          if(!id)return detail.annotation.shapes;
          const result=await api.predictionDetail(mid,id,selected);
          if(result.image_revision!==detail.image_revision||!["empty","ready"].includes(result.status))throw new Error("此批次沒有可用的同版影像結果，請重新推論。");
          return result.candidates.flatMap(s=>s.points?[{...s,shape_type:s.shape_type??"rectangle",points:s.points}]:[]);
        }));
        compare(rows);
      }
    }catch(e){if(!c.signal.aborted)fail(e instanceof Error?e.message:String(e));}
    finally{controller.current=null;lock(false);}
  }
  return <dialog ref={modal} className="work-lab" aria-label="標註工具箱" onCancel={e=>{e.preventDefault();close();}} onKeyDown={e=>e.stopPropagation()}>
    <header><strong>標註工具箱</strong><small>{props.items.length} 張 · 目前清單</small><button aria-label="關閉標註工具箱" disabled={locked} onClick={close}>×</button></header>
    <div className="lab-body"><nav>{(Object.keys(names) as Tab[]).map(t=>
      <button key={t} disabled={locked||(t==="versions"&&!props.local)} title={t==="versions"&&!props.local?"請從原資料夾進行版本管理":undefined}
        aria-pressed={tab===t} onClick={()=>{if(t!==tab&&discard()){reset();setPending(false);pick(t);}}}>{names[t]}</button>)}</nav>
      {tab==="pipeline"&&<BatchPipeline {...props} pending={setPending} lock={lock} locked={locked}/>}
      {tab==="versions"&&<DatasetVersions {...props} lock={lock} locked={locked}/>}
      {(tab==="mining"||tab==="compare")&&<div className="lab-section">
        <h3>{tab==="mining"?"優先檢查可能漏報的樣本":"同一張影像，同步比對"}</h3>
        <p>{tab==="mining"?"從全資料集的推論紀錄抽樣。門檻附近、模型分歧、LV 離群、與目前影像相似、零候選，目標比例為 40%、25%、15%、10%、10%。缺額由其他來源補足。":"使用已保存的原始候選，包含低於顯示門檻的結果。可選另一批模型或已儲存的人工標註。"}</p>
        {!runs.length&&<p>尚無偵測紀錄。請至 AI 預標註預覽模型，收集下限應低於或等於查詢下限。</p>}
        <fieldset disabled={locked} onChange={reset}>
          <div className="lab-line"><label>模型 A<select aria-label="模型 A" value={run} onChange={e=>setRun(e.target.value)}>{options}</select></label>
            <label>對照<select aria-label="對照批次" value={other} onChange={e=>setOther(e.target.value)}><option value="">{tab==="mining"?"不比較分歧":"人工標註"}</option>{options}</select></label></div>
          {tab==="mining"&&<>
            <div className="lab-line">
              <label>區間下限 %<input type="number" value={lower} min={0} max={100} onChange={e=>low(e.target.value)}/></label>
              <label>區間上限 %<input type="number" value={upper} min={0} max={100} onChange={e=>high(e.target.value)}/></label>
              <label>警報條件<select value={operator} onChange={e=>op(e.target.value as "gt"|"gte")}><option value="gt">大於</option><option value="gte">大於等於</option></select></label>
              <label>門檻 %<input type="number" value={alarm} min={0} max={100} onChange={e=>threshold(e.target.value)}/></label>
              <label>抽樣張數<input type="number" value={limit} min={1} max={2000} onChange={e=>setLimit(e.target.value)}/></label>
            </div>
            <label><input type="checkbox" checked={dedup} onChange={e=>toggle(e.target.checked)}/>略過視覺近似影像 · 同檔內容一律去重</label>
            <p>警報僅依全圖模型分數推算，未核對產線事件。分歧與離群組可能包含已觸發警報的影像。</p>
          </>}
          <div className="lab-line"><button className="lab-primary" disabled={!run||run===other} onClick={()=>void query()}>{tab==="mining"?"產生覆核清單":"比對目前影像"}</button>
          <button onClick={props.configure}>前往 AI 預標註</button></div>
        </fieldset>
        {locked&&<p role="status">正在讀取推論紀錄… {tab==="mining"&&<button onClick={()=>controller.current?.abort()}>停止等候</button>}</p>}
        {error&&<p role="alert">{error}</p>}
        {sample&&<div className="lab-report"><h3>{sample.total} 張待覆核 · 去重 {sample.source.duplicates} 張</h3>
          <div className="lab-numbers">{["門檻附近","模型分歧","離群","相似","零候選"].map((n,i)=><div key={n}>{n}<strong>{sample.source.counts?.[i]??0}</strong></div>)}</div>
          <p>{sample.source.missing?.join(" · ")}　門檻無法判定 {sample.unavailable.length} 張</p>
          {sample.unavailable[0]&&<p>{sample.unavailable[0].reason}</p>}
          <button disabled={!sample.total} className="lab-primary" onClick={()=>props.apply(sample)}>開始逐張覆核 →</button></div>}
        {sides&&<div className="lab-pair">{sides.map((rows,i)=><figure key={i}>
          <LabPreview mid={mid} id={selected} w={detail.item.width!} h={detail.item.height!} shapes={rows} url={props.image} color={i?"#39e6af":"#ffbc61"}/>
          <figcaption>{i?other?"模型 B":"人工標註":"模型 A"} · {rows.length} 個物件</figcaption>
          <small>{rows.map(s=>s.label+(s.score!=null?" "+(s.score*100).toFixed(1)+"%":"")).join("、")}</small>
        </figure>)}</div>}
      </div>}
    </div>
  </dialog>;
}
