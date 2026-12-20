import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { request } from "./api";
import "./project-board.css";

type Catalog = {projects:{id:string;name:string;labels:string[]}[]; members:Record<string,string>};
type Task = {manifest:string;item:string;id:string;origin:string;note:string;done:number};
type Board = {
  sources:{manifest:string;name:string;origin:string;unavailable?:string;total:number;rows:{item:string;kind:string;name:string}[]}[];
  tasks:Task[];
};
const empty:string[] = [];
const message = (e:unknown) => e instanceof Error ? e.message : "讀取專案失敗";
export function updateProject(body:object, path = "") {
  return request<{project:string}>("/api/projects"+path,{method:"POST",body:JSON.stringify(body)});
}
export function useProjects(manifest:string) {
  const [data,setData] = useState<Catalog>({projects:[],members:{}});
  const refresh = useCallback(async () => {
    const next = await request<Catalog>("/api/projects");
    setData(next);
    return next;
  },[]);
  useEffect(() => { if (manifest) void refresh().catch(() => {}); },[manifest,refresh]);
  const current = data.projects.find(p=>p.id === data.members[manifest]);
  return {data,current,labels:current?.labels ?? empty,refresh};
}

type Props = {projects:ReturnType<typeof useProjects>;manifest:string;item:string;version?:string;disabled:boolean;
  onOpen:()=>Promise<void>;onNavigate:(manifest:string,item:string)=>void;onSegment?:()=>void;onReturn?:()=>void};
export function ProjectBoard(props:Props) {
  const [open,setOpen] = useState(false);
  return <>
    <button className="project-open" type="button" disabled={props.disabled} onClick={()=>setOpen(true)}
      title={props.projects.current?.name ?? "整合資料集、共用類別與跨 App 待辦"}>專案待辦</button>
    {open && createPortal(<ProjectDialog {...props} close={()=>setOpen(false)}/>,document.body)}
  </>;
}
function ProjectDialog({projects,manifest,item,version,disabled,onOpen,onNavigate,onSegment,onReturn,close}:Props & {close:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [pid,setPid] = useState(projects.current?.id ?? "");
  const [name,setName] = useState("");
  const [labels,setLabels] = useState("");
  const [editing,setEditing] = useState(false);
  const [note,setNote] = useState("");
  const [filter,setFilter] = useState("待處理");
  const [limit,setLimit] = useState(50);
  const [query,setQuery] = useState("");
  const [board,setBoard] = useState<Board>();
  const [pending,setPending] = useState(true);
  const [error,setError] = useState("");
  const current = projects.data.projects.find(p=>p.id===pid);
  const linked = !!pid && projects.data.members[manifest]===pid;
  const busy = pending || disabled;

  async function load(id:string) {
    setBoard(undefined);
    setPid(id);
    setEditing(false);
    setQuery(""); setLimit(50); setFilter("待處理");
    if (id) setBoard(await request<Board>("/api/projects/"+id));
  }
  async function run(fn:()=>Promise<void>) {
    setError(""); setPending(true);
    try { await fn(); } catch (e) { setError(message(e)); }
    finally { setPending(false); }
  }
  useEffect(()=>{
    const el = dialog.current!;
    el.showModal();
    void run(async()=>{
      const [catalog] = await Promise.all([projects.refresh(),onOpen()]);
      await load(catalog.members[manifest] || catalog.projects[0]?.id || "");
    });
    return ()=>el.close();
  },[]);
  function change(body:object) {
    void run(async()=>{
      const result = await updateProject({manifest, ...(pid ? {project:pid}:{}), ...body});
      await projects.refresh();
      setNote("");
      await load(result.project);
    });
  }
  function navigate(mid:string,iid:string,task?:Task) {
    void run(async()=>{
      if (task) await updateProject({action:"open",manifest:mid,item:iid,project:pid,id:task.id});
      close(); onNavigate(mid,iid);
    });
  }
  const rows = board?.sources.flatMap(src => src.rows.map(r => ({...r,src}))) ?? [];
  const index = new Map(rows.map(r=>[r.src.manifest+":"+r.item,r]));
  const shown = rows.filter(r=>(filter==="全部" || (filter==="待處理" ? r.kind!=="完成" : r.kind===filter))
    && (r.name+" "+r.src.name).toLowerCase().includes(query.trim().toLowerCase()));
  const source = board?.sources.find(s=>s.manifest===manifest);
  return <dialog className="project-dialog" ref={dialog} aria-label="專案待辦" onCancel={e=>{e.preventDefault();if(!pending)close();}}
    onKeyDown={e=>e.stopPropagation()}>
    <header><strong>專案待辦</strong>
      <select aria-label="切換專案" value={pid} disabled={busy} onChange={e=>{const next=e.target.value;setName("");setLabels("");void run(()=>load(next));}}>
        {projects.data.projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
        {!projects.current && <option value="">＋ 建立專案</option>}
      </select>
      {current && linked && <button disabled={busy} onClick={()=>{setEditing(!editing);setName(current.name);setLabels(current.labels.join("、"));}}>專案設定</button>}
      <button className="project-close" disabled={pending} onClick={close} aria-label="關閉專案待辦">×</button>
    </header>
    {error && <p role="alert">{error}</p>}
    {pending && <p role="status">正在更新專案…</p>}
    {(!pid || editing) && <form onSubmit={e=>{e.preventDefault();change({action:pid?"edit":"create",name,labels:labels.split(/[,，、]/).map(v=>v.trim()).filter(Boolean)});}}>
      <label>專案名稱<input required value={name} maxLength={128} onChange={e=>setName(e.target.value)} placeholder="例如 外觀瑕疵"/></label>
      <label>共用類別<input value={labels} onChange={e=>setLabels(e.target.value)} placeholder="選填，用逗號分隔"/></label>
      <button className="accent" disabled={busy || !name.trim()}>{pid?"儲存設定":"建立並加入目前資料集"}</button>
    </form>}
    {board && <>
      <section><h3>資料集 · {board.sources.length} 組</h3>
        {board.sources.map(s=><div className="project-line" key={s.manifest}>
          <span>{s.origin}</span><b>{s.name}</b><small>{s.unavailable || s.total+" 張"}</small>
          {s.manifest===manifest?<small>目前資料集</small>:<button disabled={busy} onClick={()=>navigate(s.manifest,"")}>開啟資料集</button>}
          {editing && s.manifest===manifest && <button disabled={busy} onClick={()=>change({action:"detach"})}>解除連結</button>}
        </div>)}
        {!linked && (!projects.current?<button disabled={busy} onClick={()=>change({action:"attach"})}>加入目前資料集</button>:<small>目前資料集已加入其他專案。可先在原專案設定解除連結。</small>)}
        {current?.labels.length ? <p>共用類別　{current.labels.join("、")}</p> : null}
      </section>
      <section><h3>跨 App 待辦 · {board.tasks.filter(t=>!t.done).length} 件未完成</h3>
        {linked && <form onSubmit={e=>{e.preventDefault();change({action:"task",item,image_version:version,origin:source?.origin||"Annotation",note});}}>
          <input aria-label="目前圖片待辦" disabled={!version} placeholder="目前圖片的待辦，重填可更新內容" value={note} maxLength={500} onChange={e=>setNote(e.target.value)}/>
          <button className="accent" disabled={busy || !version || !note.trim()}>加入待辦</button>
          {onSegment && <button type="button" disabled={busy} onClick={()=>{close();onSegment();}}>交給 Segmentation</button>}
          {onReturn && <button type="button" disabled={busy} onClick={()=>{close();onReturn();}}>保存並返回 LV</button>}
        </form>}
        {board.tasks.map(t=>{
          const row = index.get(t.manifest+":"+t.item);
          return <div key={t.id} className="project-line" data-done={!!t.done}>
            <span>{t.origin}</span><b>{t.note}<small>　{row?.name ?? "請先核對來源"}</small></b>
            <button disabled={busy || !row} onClick={()=>navigate(t.manifest,t.item,t)}>開啟圖片</button>
            <button disabled={busy || !row} onClick={()=>change({action:"complete",id:t.id,manifest:t.manifest,item:t.item,done:!t.done})}>{t.done?"重新開啟":"完成待辦"}</button>
          </div>;
        })}
        <small>待辦獨立於標註與審核。Viewer 預覽副本只保存在本機，原圖不會被修改。</small>
      </section>
      <section><h3>圖片進度 · {rows.filter(r=>r.kind==="完成").length} / {rows.length} 已完成</h3>
        <div className="project-line">
          <select aria-label="圖片狀態" value={filter} onChange={e=>{setFilter(e.target.value);setLimit(50);}}>
            {["待處理","標註","複查","修正","檔案異常","完成","全部"].map(f=><option key={f}>{f}</option>)}
          </select>
          <input aria-label="搜尋圖片" placeholder="搜尋資料集或檔名" value={query} onChange={e=>{setQuery(e.target.value);setLimit(50);}}/>
          <small>{shown.length} 張</small>
        </div>
        {shown.slice(0,limit).map(r=><div className="project-line" key={r.src.manifest+":"+r.item}>
          <span>{r.kind}</span><b>{r.name}</b><small>{r.src.name}</small>
          <button disabled={busy || r.kind==="檔案異常"} onClick={()=>navigate(r.src.manifest,r.item)}>前往</button>
        </div>)}
        {shown.length>limit && <button onClick={()=>setLimit(limit+50)}>顯示更多</button>}
      </section>
    </>}
  </dialog>;
}
