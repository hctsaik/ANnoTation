import {useEffect,useState} from "react";
import {api,request} from "./api";
import type {Item,Shape} from "./types";
import {LabPreview} from "./LabPreview";

type Summary={id:string;name:string;model:string;created:string;images:number;objects:number};
type Row={id:string;locked?:boolean;name:string;annotation_hash?:string;sha256?:string;work_revision?:string;count:number;labels:Record<string,number>;split:string;warnings:string[];state?:string;classification?:string};
type Report={rows:Row[]};
type Diff={a:Shape[];b:Shape[];w:number;h:number;id:string};
export function changes(a:Row[],b:Row[]){
  const old=new Map(a.map(r=>[r.id,r]));
  const results:Row[]=[];
  for(const r of b){
    const other=old.get(r.id);
    if(!other||other.annotation_hash!==r.annotation_hash||other.sha256!==r.sha256||other.classification!==r.classification||other.state!==r.state) results.push(r);
    old.delete(r.id);
  }
  return [...results,...old.values()];
}
export function DatasetVersions({mid,items,selected,refresh,navigate,lock,locked,locks}:{mid:string;locks:ReadonlySet<string>;items:Item[];selected:string;refresh:()=>Promise<void>;navigate:(id:string)=>void;lock:(v:boolean)=>void;locked:boolean}){
  const [versions,setVersions]=useState<Summary[]>([]);
  const [a,setA]=useState(""),[b,setB]=useState("");
  const [name,setName]=useState(""),[model,setModel]=useState("");
  const [base,setBase]=useState<Row[]>([]),[data,setData]=useState<Row[]>([]);
  const [show,setShow]=useState<"all"|"diff"|"warn">("warn");
  const [msg,setMsg]=useState(""),[error,setError]=useState("");
  const [preview,setPreview]=useState<Diff>();
  const [limit,more]=useState(60);
  const [confirm,setConfirm]=useState<Row[]>([]);
  const call=<T,>(action:string,body:object={},signal?:AbortSignal)=>request<T>(`/api/manifests/${encodeURIComponent(mid)}/versions/${action}`,{method:"POST",body:JSON.stringify(body),signal});
  useEffect(()=>{
    const c=new AbortController();
    void call<{versions:Summary[]}>("list",{},c.signal).then(r=>{if(!c.signal.aborted)setVersions(r.versions);})
      .catch(e=>{if(!c.signal.aborted)setError(String(e));});
    return ()=>c.abort();
  },[mid]);
  function clear(){setData([]);setBase([]);setPreview(undefined);setConfirm([]);setMsg("");setError("");more(60);}
  async function run(fn:()=>Promise<void>){
    setError("");setMsg("");lock(true);
    try{await fn();}catch(e){setError(e instanceof Error?e.message:String(e));}finally{lock(false);}
  }
  const report=(version:string)=>call<Report>(version?"report":"check",{version});
  const load=async()=>{
    clear();
    setBase(a?(await report(a)).rows:[]);
    setData((await report(b)).rows);setShow(a?"diff":"warn");
  };
  const create=async()=>{
    const result=await call<Report & {version:Summary}>("create",{name,model});
    clear();setVersions(list=>[result.version,...list]);setName("");setModel("");
    setData(result.rows);setA("");setB(result.version.id);setShow("all");setMsg("已建立快照，沒有複製原圖。");
  };
  const diff=changes(base,data),issues=data.filter(d=>d.warnings.length);
  const visible=show==="warn"?issues:show==="diff"?diff:data;
  const previous=new Map(base.map(r=>[r.id,r]));
  const distribution=new Map<string,number>();
  for(const r of data)if(r.state!=="excluded"){
    for(const [label,count] of Object.entries(r.labels))distribution.set(label,(distribution.get(label)??0)+count);
  }
  const sorted=[...distribution.entries()].sort((a,b)=>a[1]-b[1]);
  const eligible=(row:Row)=>{
    const old=previous.get(row.id);
    return !b && !!old && !old.locked && !row.locked &&
      ![...Object.keys(old.labels),...Object.keys(row.labels)].some(label=>locks.has(label)) && !!row.work_revision && old.sha256===row.sha256 && old.annotation_hash!==row.annotation_hash &&
      !["verified","negative","excluded"].includes(row.state??"")&&!row.warnings.some(w=>w.includes("共用"));
  };
  const candidates=diff.filter(eligible);
  async function restore(){
    let n=0;
    const failures:string[]=[];
    for(const row of confirm){
      try{
        await call("restore",{version:a,item:row.id,expected_work_revision:row.work_revision});n++;
      }catch(e){failures.push(row.name+" · "+String(e));}
    }
    setConfirm([]);await refresh();await load();
    setMsg(`已還原 ${n} 張，失敗 ${failures.length} 張。`);setError(failures.slice(0,3).join("、"));
  }
  async function compare(id:string){
    const detail=await api.detail(mid,id);
    const shapes=async(version:string)=>version?(await call<{annotation:{shapes:Shape[]}}>("document",{version,item:id})).annotation.shapes:detail.annotation.shapes;
    setPreview({id,a:a?await shapes(a):[],b:await shapes(b),w:detail.item.width!,h:detail.item.height!});
  }
  function download(){
    const url=URL.createObjectURL(new Blob([JSON.stringify({dataset:mid,version:versions.find(v=>v.id===b)??"live",rows:data},null,2)],{type:"application/json"}));
    const link=document.createElement("a");link.download="training-split-"+(b||mid)+".json";link.href=url;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  const options=versions.map(v=><option key={v.id} value={v.id}>{v.name} · {v.images} 張 · {new Date(v.created).toLocaleString()} {v.model}</option>);
  return <div className="lab-section">
    <h3>資料版本與訓練前健檢</h3>
    <p>僅記錄標註、影像雜湊、審核狀態與分組。沿用 train／val／test 目錄，未分組的影像按內容固定分配約 80／10／10%。</p>
    <fieldset disabled={locked||!!confirm.length}>
      <div className="lab-line"><input aria-label="版本名稱" placeholder="版本名稱，例如 V1.1" value={name} maxLength={80} onChange={e=>setName(e.target.value)}/>
      <input placeholder="模型版本或訓練備註" aria-label="模型版本或訓練備註" value={model} maxLength={160} onChange={e=>setModel(e.target.value)}/>
      <button className="lab-primary" disabled={!name.trim()} onClick={()=>void run(create)}>建立快照</button></div>
      <div className="lab-line"><select aria-label="原版本" value={a} onChange={e=>{clear();setA(e.target.value);}}><option value="">只做健檢</option>{options}</select>
        <span>→</span><select aria-label="目標版本" value={b} onChange={e=>{clear();setB(e.target.value);}}><option value="">目前資料集</option>{options}</select>
        <button disabled={!!a&&a===b} onClick={()=>void run(load)}>{a?"比對版本":"開始健檢"}</button></div>
      {!!data.length&&<>
        {!!sorted.length&&<details><summary>類別分布 · {sorted.length} 類 · 最少 {sorted[0][1]} 個，最多 {sorted.at(-1)![1]} 個</summary>
        <p>{sorted.map(([label,count])=>(label||"缺少類別")+" × "+count).join("　")}</p></details>}
        <div className="lab-line"><button aria-pressed={show==="all"} onClick={()=>setShow("all")}>全部 {data.length}</button>
        <button aria-pressed={show==="warn"} onClick={()=>setShow("warn")}>需檢查 {issues.length}</button>
        {a&&<button aria-pressed={show==="diff"} onClick={()=>setShow("diff")}>有變動 {diff.length}</button>}
        <button onClick={download}>下載分組與健檢 JSON</button>
        {!!candidates.length&&<button onClick={()=>setConfirm(candidates)}>還原可用差異 {candidates.length} 張…</button>}</div>
        {preview&&<div className="lab-pair">{[preview.a,preview.b].map((shapes,i)=><figure key={i}>
          <LabPreview mid={mid} id={preview.id} w={preview.w} h={preview.h} shapes={shapes} color={i?"#39e6af":"#ffbf67"}/>
          <figcaption>{i?"目標":"原版本"} · {shapes.length} 個物件</figcaption></figure>)}</div>}
        {!visible.length&&<p>{show==="warn"?"本次檢查未發現已知問題。":"這兩個版本沒有差異。"}</p>}
        {visible.slice(0,limit).map(r=><div className="lab-row" key={r.id}>
          <div><strong>{r.name}</strong><small>{r.split} · {a?(previous.get(r.id)?.count??"—")+" → ":""}{r.count} 個物件 · {Object.keys(r.labels).join("、")} {r.warnings.join("、")}</small></div>
          {a&&previous.has(r.id)&&<button onClick={()=>void run(()=>compare(r.id))}>對照</button>}
          {eligible(r)&&<button onClick={()=>setConfirm([r])}>還原…</button>}
          {items.some(i=>i.item_id===r.id)&&<button onClick={()=>navigate(r.id)}>{r.id===selected?"回到本圖":"開啟"}</button>}</div>)}
        {visible.length>limit&&<button onClick={()=>more(limit+60)}>更多影像</button>}
      </>}
    </fieldset>
    {!!confirm.length&&<div className="lab-confirm" role="alert">將逐張覆寫 {confirm.length} 張影像的圖形與旗標。分類及審核紀錄不會從快照回寫。已變更或受保護的項目會略過，成功的項目會保留。
      <div className="lab-line"><button disabled={locked} onClick={()=>setConfirm([])}>取消</button><button disabled={locked} onClick={()=>void run(restore)}>確認還原 {confirm.length} 張</button></div></div>}
    {locked&&<p role="status">正在處理版本資料…</p>}{msg&&<p role="status">{msg}</p>}{error&&<p role="alert">{error}</p>}
  </div>;
}
