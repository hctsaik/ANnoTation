import { defaults, ExtensionParameters } from "./ExtensionParameters";
import type { ExtensionAccessList } from "./ExtensionPanel";
import { useEffect, useRef, useState } from "react";
import { api, type EnhancementOp, type EnhancementStep, type Recipe, type RecipeList, type SavedRecipe } from "./api";

type Operation = { label: string; param?: [key: string, min: number, max: number, step: number, initial: number] };
const operations: Record<EnhancementOp, Operation> = {
  brightness: { label: "亮度", param: ["offset",-100,100,1,0] },
  contrast: { label: "對比", param: ["factor",0,4,0.1,1] },
  saturation: { label: "飽和度", param: ["factor",0,4,0.1,1] },
  sharpness: { label: "銳利度", param: ["factor",0,4,0.1,1] },
  gamma: { label: "Gamma", param: ["gamma",0.1,3,0.1,1] },
  gaussian: { label: "高斯模糊", param: ["radius",0,10,0.5,1] },
  clahe: { label: "CLAHE", param: ["clip_limit",1,8,0.5,2] },
  grayscale: { label: "灰階" }, invert: { label: "反相" }, edges: { label: "邊緣" }, equalize: { label: "亮度均衡" },
};
const empty = (): Recipe => ({ schema:1, name:"", steps:[] });

const presets: {name:string; steps:EnhancementStep[]}[] = [
  {name:"暗部細節", steps:[
    {op:"gamma", enabled:true, params:{gamma:0.65}},
    {op:"contrast", enabled:true, params:{factor:1.2}},
  ]},
  {name:"抑制雜訊", steps:[{op:"gaussian", enabled:true, params:{radius:1}}]},
  {name:"邊緣檢查", steps:[{op:"grayscale", enabled:true, params:{}}, {op:"edges", enabled:true, params:{}}]},
];

export function EnhancementPanel({ manifestId, onDisplay, onRecipes, access={}, openExtensions }: {
  openExtensions?: () => void;
  onRecipes?:(value:SavedRecipe[])=>void;
  access?: ExtensionAccessList;
  manifestId: string; onDisplay?: (selection: {manifest: string; recipe: Recipe} | null) => void;
}) {
  const [list, setList] = useState<RecipeList>();
  const [draft, setDraft] = useState<Recipe>(empty);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [invalid,setInvalid]=useState<Set<number>>(new Set());
  const ids = useRef<number[]>([]);
  const counter = useRef(0);
  const current = list?.recipes.find(row => row.recipe_id === list.display_recipe_id);
  useEffect(() => {
    if (list) onDisplay?.(draft.steps.length || current ? {manifest:manifestId,recipe:draft} : null);
  }, [draft,manifestId,current,list,onDisplay]);

  useEffect(()=>{ if(list) onRecipes?.(list.recipes); },[list,onRecipes]);

  function load(row?: SavedRecipe) {
    const next = row?.recipe ?? empty();
    setInvalid(new Set());
    ids.current = next.steps.map(()=>++counter.current);
    setDraft(next);
    setError("");
  }
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    api.enhancements(manifestId, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setList(data);
      load(data.recipes.find(r=>r.recipe_id===data.display_recipe_id));
    }).catch(reason=>{ if (!controller.signal.aborted) setError(reason.message); });
    return () => controller.abort();
  }, [manifestId,reload]);

  async function select(id: string) {
    if (!list || busy) return;
    setBusy(true);
    try {
      await api.selectEnhancement(manifestId,id || null);
      setList({...list,display_recipe_id:id || null});
      load(list.recipes.find(row=>row.recipe_id===id));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法載入配方。");
    } finally { setBusy(false); }
  }
  async function save(overwrite: boolean) {
    if (!list || busy) return;
    setBusy(true);
    try {
      const row = await api.saveEnhancement(manifestId, { recipe:draft,
        ...(overwrite && current ? { recipe_id:current.recipe_id, version:current.version } : {}) });
      const recipes = overwrite && current ? list.recipes.map(r=>r===current ? row : r) : [...list.recipes,row];
      setList({...list,recipes,display_recipe_id:row.recipe_id});
      load(row);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法保存配方。");
    } finally { setBusy(false); }
  }
  function replace(index: number, step: EnhancementStep) {
    setDraft({...draft,steps:draft.steps.map((s,i)=>i===index?step:s)});
  }
  function move(index: number, to: number) {
    if (to < 0 || to >= draft.steps.length) return;
    const steps = draft.steps.slice();
    steps.splice(to,0,steps.splice(index,1)[0]);
    ids.current.splice(to,0,ids.current.splice(index,1)[0]);
    setDraft({...draft,steps});
  }
  if (!list && !error) return <small>讀取配方中…</small>;
  return <fieldset className="recipe-editor" disabled={busy}>
    {error && <div role="alert">{error} <button type="button" onClick={()=>setReload(v=>v+1)}>重新載入</button></div>}
    {list && <>
      <small>只調整畫布顯示，保留原圖與模型輸入。</small>
      <select aria-label="已存配方" value={current?.recipe_id ?? ""} onChange={e=>void select(e.target.value)}>
        <option value="">未選配方</option>
        {list.recipes.map(r=><option key={r.recipe_id} value={r.recipe_id}>{r.recipe.name} · v{r.version}</option>)}
      </select>
      <input aria-label="配方名稱" placeholder="配方名稱" value={draft.name} onChange={e=>setDraft({...draft,name:e.target.value})}/>
      <small>快速加入步驟 · 可逐步調整</small>
      <div className="flow-presets">
        {presets.map(({name,steps})=><button type="button" key={name}
          disabled={draft.steps.length + steps.length > 16}
          onClick={()=>{
            ids.current.push(...steps.map(()=>++counter.current));
            setDraft({...draft, name:draft.name || name, steps:[...draft.steps, ...steps]});
          }}>{name}</button>)}
      </div>
      <ol>
      {draft.steps.map((step,i)=>{
        const id=ids.current[i];
        const grant = step.op==="python" ? access[step.extension_id] : undefined;
        const plugin = step.op==="python" && grant?.entry?.digest===step.digest ? grant.entry.manifest : null;
        const {label,param}: Operation = step.op==="python"
          ? {label: plugin?.name ?? step.extension_id} : operations[step.op];
        const missing = step.op==="clahe" && !list.clahe_available;
        return <li key={ids.current[i]}>
          <div><label><input type="checkbox" aria-label={`啟用${label}`} checked={step.enabled}
            disabled={missing && !step.enabled} onChange={e=>replace(i,{...step,enabled:e.target.checked})}/> {label}</label>
            <button type="button" aria-label={`上移${label}`} aria-disabled={i===0} onClick={()=>move(i,i-1)}>↑</button>
            <button type="button" aria-label={`下移${label}`} aria-disabled={i===draft.steps.length-1} onClick={()=>move(i,i+1)}>↓</button>
            <button type="button" aria-label={`刪除${label}`} onClick={()=>{
              setInvalid(previous=>{const next=new Set(previous); next.delete(id); return next;});
              ids.current.splice(i,1);
              setDraft({...draft,steps:draft.steps.filter((_,j)=>j!==i)});
            }}>×</button>
          </div>
          {missing && <small>缺少 OpenCV，請安裝或停用這一步。</small>}
          {step.op==="python" && (plugin ?
            <ExtensionParameters schema={plugin.parameters} initial={step.params}
              onChange={params=>{
                setInvalid(previous=>{
                  const next=new Set(previous);
                  if (params) next.delete(id); else next.add(id);
                  return next;
                });
                if (params) replace(i,{...step,params});
              }}/> :
            <small>請在 Python 外掛重新授權相符版本，或停用這一步。</small>)}
          {step.op!=="python" && param && <div>
            <input type="range" aria-label={`${label}參數`} min={param[1]} max={param[2]} step={param[3]}
              disabled={!step.enabled || missing} value={step.params[param[0]]}
              onChange={e=>replace(i,{...step,params:{[param[0]]:e.target.valueAsNumber}})}/>
            <output>{step.params[param[0]]}</output>
          </div>}
        </li>;
      })}
      </ol>
      <select value="" aria-label="新增步驟" disabled={draft.steps.length>=16} onChange={e=>{
        if (e.target.value.startsWith("python:")) {
          const {extension_id,digest,manifest}=access[e.target.value.slice(7)].entry;
          ids.current.push(++counter.current);
          setDraft({...draft,steps:[...draft.steps,{op:"python",enabled:true,extension_id,digest,params:defaults(manifest.parameters)}]});
          return;
        }
        const op=e.target.value as EnhancementOp;
        if (!op) return;
        const param=operations[op].param;
        ids.current.push(++counter.current);
        setDraft({...draft,steps:[...draft.steps,{op,enabled:true,params:param?{[param[0]]:param[4]}:{}}]});
      }}>
        <option value="">＋ 新增步驟 · {draft.steps.length}/16</option>
        {Object.entries(operations).map(([key,op])=>{
          const missing=key==="clahe" && !list.clahe_available;
          return <option key={key} value={key} disabled={missing}>加入 {op.label}{missing?"（需 OpenCV）":""}</option>;
        })}
        {Object.values(access).filter(({entry})=>entry.manifest.kind==="enhance").map(({entry})=>
          <option key={entry.extension_id} value={"python:"+entry.extension_id}>Python · {entry.manifest.name}</option>)}
      </select>
      {openExtensions && <button className="text-action" type="button" onClick={openExtensions}>管理 Python 強化外掛 ↗</button>}
      <div className="recipe-actions">
        <button type="button" className="quiet-button" onClick={()=>void select("")}>重設</button>
        {current && <button type="button" className="quiet-button" disabled={invalid.size>0 || !draft.name.trim()} onClick={()=>void save(false)}>另存新配方</button>}
        <button type="button" className="primary-button" disabled={invalid.size>0 || !draft.name.trim()} onClick={()=>void save(true)}>保存配方</button>
      </div>
    </>}
  </fieldset>;
}
