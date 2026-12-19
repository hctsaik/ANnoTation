import {useEffect,useRef,useState} from "react";
import {ExtensionParameters,defaults,type Parameters} from "./ExtensionParameters";
import {api,type ExtensionEntry,type ExtensionAccess,type ExtensionTarget,type TrialResult,type ExtensionInput,type ExtensionSource} from "./api";
import {directoryParams,useDirectoryPicker} from "./DirectoryPathField";
import {isNativeAppHost,isDesktopHost,pickPythonInterpreter} from "./host";

import enhance from "./samples/enhance_v1.py?raw";
import predict from "./samples/predict_v1.py?raw";
import inspect from "./samples/inspect_v1.py?raw";

const kinds={enhance:"影像強化",predict:"模型預測",inspect:"品質檢查"};

export type ExtensionAccessList=Record<string,ExtensionAccess>;
export function ExtensionPanel({current,access,onAccess}:{
  current?:ExtensionTarget;access?:ExtensionAccessList;onAccess?:(value:ExtensionAccessList)=>void;
}){
  const [local,setLocal]=useState<ExtensionAccessList>({});
  const grants=access ?? local;
  function update(id:string,grant?:ExtensionAccess){
    const next={...grants};
    if(grant) next[id]=grant;
    else delete next[id];
    setLocal(next);
    onAccess?.(next);
  }
  const [entries,setEntries]=useState<ExtensionEntry[]>([]);
  const [sources,setSources]=useState<ExtensionSource[]>([]);
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const picker=useDirectoryPicker();
  const upload=useRef<HTMLInputElement>(null);
  const edited=useRef(false);

  useEffect(()=>{
    let current=true;
    api.extensions().then(({extensions})=>{
      if(current && !edited.current) setEntries(extensions);
    }).catch(()=>{if(current) setError("無法讀取外掛，請重新開啟設定。");});
    return ()=>{current=false;};
  },[]);

  async function perform(fn:()=>Promise<void>){
    if(busy) return;
    setBusy(true); setError("");
    try {await fn();}
    catch(err){setError(err instanceof Error ? err.message : "請重新選擇外掛。");}
    finally {setBusy(false);}
  }

  async function browse(){
    const dir=await picker.pick("model");
    if(!dir) return;
    setSources([]);
    if(isNativeAppHost() && typeof dir==="string") throw new Error("請重新選擇資料夾並授權。");
    const {sources}=await api.discoverExtensions(directoryParams(dir,"folder_path","folder_grant_id"));
    if(!sources.length) throw new Error("此資料夾沒有可加入的 .py 檔案。");
    setSources(sources);
  }

  async function register(input:ExtensionInput){
    let entry:ExtensionEntry;
    try {entry=await api.registerExtension(input);}
    catch(err){
      if((err as {status?:number}).status!==409) throw err;
      if(!window.confirm("確認更新同名外掛或環境？更新後必須重新授權，舊配方會保留原版本。")) return;
      entry=await api.registerExtension({...input,confirm_update:true});
    }
    edited.current=true;
    update(entry.extension_id);
    setEntries(rows=>[entry,...rows.filter(r=>r.extension_id!==entry.extension_id)]);
    setSources([]);
  }

  async function remove(row:ExtensionEntry){
    if(!window.confirm(`移除「${row.manifest.name}」的登錄及授權？原始檔案會保留。`)) return;
    await api.removeExtension(row.extension_id,row.digest);
    edited.current=true;
    update(row.extension_id);
    setEntries(rows=>rows.filter(r=>r.extension_id!==row.extension_id));
  }

  return <fieldset className="extension-panel" disabled={busy}>
    <legend className="visually-hidden">管理 Python 擴充</legend>
    <div className="extension-actions">
      <input hidden type="file" ref={upload} accept=".py" aria-label="加入 Python 單檔" onChange={event=>{
        const file=event.target.files?.[0];
        event.target.value="";
        if(file) void perform(async()=>register({script_ref:(await api.uploadPythonScript(file)).script_ref}));
      }}/>
      <button type="button" className="quiet-button" onClick={()=>upload.current?.click()}>加入單檔</button>
      {picker.available && <button type="button" className="quiet-button" onClick={()=>void perform(browse)}>選擇外掛資料夾</button>}
    </div>
    <div className="extension-samples">
      <small>下載單檔範例 · 固定框僅供測試</small>
      {Object.entries({enhance,predict,inspect}).map(([name,code])=>
        <a key={name} download={name+"_v1.py"} href={"data:text/plain;charset=utf-8,"+encodeURIComponent(code)}>{name}_v1.py</a>)}
    </div>
    {error && <p role="alert">{error}</p>}
    {sources.map(s=><button key={s.source_id} className="text-action" type="button"
      onClick={()=>void perform(()=>register({source_id:s.source_id}))}>加入 {s.name}</button>)}
    {entries.map(row=><section key={row.extension_id}>
      <div className="extension-actions">
        <strong>{row.manifest.name}</strong>
        <button className="text-action" type="button" aria-label={"移除"+row.manifest.name} onClick={()=>void perform(()=>remove(row))}>移除</button>
      </div>
      <small>{kinds[row.manifest.kind]} · v{row.manifest.version} · {row.environment_label}</small>
      <small title={row.digest}>SHA-256 · {row.digest.slice(0,16)}…</small>
      <RunExtension key={row.digest+row.environment_label} row={row} current={current}
        grant={grants[row.extension_id]?.entry.digest===row.digest ? grants[row.extension_id] : undefined}
        update={g=>update(row.extension_id,g)}
        environment={path=>void perform(()=>register({script_ref:`local-script:${row.digest}.py`,python_path:path}))}/>
    </section>)}
  </fieldset>;
}

function RunExtension({row,current,grant,update,environment}:{
  row:ExtensionEntry;current?:ExtensionTarget;grant?:ExtensionAccess;
  update:(grant?:ExtensionAccess)=>void;environment:(path:string)=>void;
}) {
  const [params,setParams]=useState<Parameters|null>(()=>defaults(row.manifest.parameters));
  const [trust,setTrust]=useState(false);
  const [python,setPython]=useState("");
  const [error,setError]=useState("");
  const [loading,setLoading]=useState(false);
  async function permit(){
    setLoading(true);setError("");
    try{
      if(grant) {
        await api.revokeExtension(grant.permit_id);
        update();
      } else if(trust) {
        const result=await api.authorizeExtension(row.extension_id,row.digest);
        update({entry:row,...result});
      }
      setTrust(false);
    }catch(err){
      if(grant) update();
      setError(err instanceof Error ? err.message : "請重新授權。");
    }finally {setLoading(false);}
  }
  async function pick(){
    try {
      const selected=isDesktopHost() ? await pickPythonInterpreter() : await api.pickLocalFile("interpreter");
      if(selected) setPython(selected);
    }catch{setError("請選擇 Python 執行檔，或輸入環境路徑。");}
  }
  return <>
    <details>
      <summary>Python 環境</summary>
      <label className="field-label">直譯器路徑
        <input value={python} placeholder="留空使用預設環境" onChange={e=>setPython(e.target.value)}/>
      </label>
      <div className="extension-actions">
        <button type="button" className="text-action" onClick={pick}>選擇直譯器</button>
        <button type="button" className="quiet-button" onClick={()=>{setTrust(false);environment(python.trim());}}>切換環境</button>
      </div>
    </details>
    <ExtensionParameters schema={row.manifest.parameters} onChange={setParams}/>
    {!grant && <label className="checkbox-row"><input type="checkbox" checked={trust} onChange={e=>setTrust(e.target.checked)}/>
      我信任這個外掛，允許以本機使用者權限執行</label>}
    <button type="button" className="quiet-button" disabled={loading || (!grant && !trust)}
      onClick={permit}>{grant ? "撤銷許可" : "允許執行"}</button>
    {error && <p role="alert">{error}</p>}
    <Trial key={JSON.stringify([current?.manifest,current?.item,current?.revision,grant?.permit_id,params])}
      grant={grant} current={current} params={params} invalidate={()=>{update();setError("許可或版本已失效，請重新授權。");}}/>
  </>;
}

function Trial({grant,current,params,invalidate}:{
  grant?:ExtensionAccess;current?:ExtensionTarget;params:Parameters|null;invalidate:()=>void;
}) {
  const [result,setResult]=useState<TrialResult>();
  const [url,setUrl]=useState("");
  const [error,setError]=useState("");
  const [running,setRunning]=useState(false);
  const controller=useRef<AbortController|null>(null);
  useEffect(()=>()=>controller.current?.abort(),[]);
  useEffect(()=>{
    if(!result?.image){setUrl("");return;}
    const object=URL.createObjectURL(result.image);
    setUrl(object);
    return ()=>URL.revokeObjectURL(object);
  },[result]);
  async function run(){
    if(!grant || !current || !params || running) return;
    const job=new AbortController();
    controller.current=job;
    setRunning(true);setError("");setResult(undefined);
    try{
      const data=await api.tryExtension(current,grant,params,job.signal);
      if(!job.signal.aborted && data.revision===current.revision) setResult(data);
    } catch(err) {
      if(job.signal.aborted) return;
      if([403,409].includes((err as {status:number}).status)) invalidate();
      else setError(err instanceof Error ? err.message : "試跑失敗，請重試。");
    } finally {if(!job.signal.aborted) setRunning(false);}
  }
  const value=result?.result;
  return <>
    <button className="quiet-button" type="button" disabled={running || !grant || !current || !params}
      onClick={run}>{running?"試跑中…":error?"重新試跑":"試跑目前影像"}</button>
    {!current && <small>請先載入影像並儲存標註。</small>}
    {error && <p role="alert">{error}</p>}
    {value && <div className="trial-result">
      <strong>試跑成功 · 僅供預覽</strong>
      {url && <img alt="外掛強化結果" src={url}/>}
      {value.issues && <p>檢查結果 {value.issues.length} 項</p>}
      {value.issues?.map((issue,i)=><p key={i}>{issue.shape_index!==undefined ? `圖形 ${issue.shape_index+1} · ` : ""}{issue.message}</p>)}
      {value.predictions && <p>偵測結果 {value.predictions.length} 個</p>}
      {(value.predictions ?? (value.classification ? [value.classification] : [])).map((c,i)=>
        <p key={i}>{c.label} · {c.score}</p>)}
      {value.classification===null && <p>無分類結果</p>}
    </div>}
  </>;
}
