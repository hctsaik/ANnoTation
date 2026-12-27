import { RecipeOutput, type RecipeTarget } from "./RecipeOutput";
import { defaults, ExtensionParameters } from "./ExtensionParameters";
import type { ExtensionAccessList } from "./ExtensionPanel";
import { useEffect, useRef, useState } from "react";
import { api, type EnhancementOp, type EnhancementStep, type Recipe, type RecipeList, type SavedRecipe } from "./api";

const pixels = {left:"左", top:"上", right:"右", bottom:"下", width:"寬", height:"高"};
type Operation = { label: string; fields?: (keyof typeof pixels)[]; param?: [key: string, min: number, max: number, step: number, initial: number] };
const operations: Record<EnhancementOp, Operation> = {
  brightness: { label: "亮度", param: ["offset",-100,100,1,0] },
  contrast: { label: "對比", param: ["factor",0,4,0.1,1] },
  saturation: { label: "飽和度", param: ["factor",0,4,0.1,1] },
  sharpness: { label: "銳利度", param: ["factor",0,4,0.1,1] },
  gamma_inverse: { label: "Gamma（1/g）", param: ["gamma",0.1,3,0.1,1] },
  gamma: { label: "Gamma（g）", param: ["gamma",0.1,3,0.1,1] },
  crop: { label:"裁切", fields:["left","top","width","height"] },
  resize: { label:"縮放", fields:["width","height"] },
  pad: { label:"補邊", fields:["left","top","right","bottom"] },
  gaussian: { label: "高斯模糊", param: ["radius",0,10,0.5,1] },
  clahe: { label: "CLAHE", param: ["clip_limit",1,8,0.5,2] },
  grayscale: { label: "灰階" }, invert: { label: "反相" }, edges: { label: "邊緣" }, equalize: { label: "亮度均衡" },
};
const empty = (): Recipe => ({ schema:2, name:"", steps:[] });
const noAccess: ExtensionAccessList = {};
function versioned(step: EnhancementStep, schema: Recipe["schema"]): EnhancementStep {
  return schema === 2 ? { ...step, version:1 } : step;
}

// The service checks these limits again for each actual image in a batch.
function geometry(steps: EnhancementStep[], target?: RecipeTarget) {
  let width = target?.width, height = target?.height;
  for (const [i, step] of steps.entries()) {
    if (step.op === "python") continue;
    const fields = operations[step.op].fields;
    if (!fields) continue;
    const p = step.params;
    const error = (message: string) => ({width,height,error:`第 ${i+1} 步${message}`});
    if (fields.some(k => !Number.isInteger(p[k]) || p[k] > 16384 || p[k] < (k==="width" || k==="height" ? 1 : 0))) {
      return error("請輸入整數像素，寬高至少 1，偏移至少 0，最大 16384。");
    }
    if (!step.enabled) continue;
    if (step.op === "crop" && ((width && p.left + p.width > width) || (height && p.top + p.height > height))) {
      return error("裁切超出本步驟的影像範圍。");
    }
    if (step.op === "pad") {
      if (width) width += p.left + p.right;
      if (height) height += p.top + p.bottom;
    } else {
      width = p.width;
      height = p.height;
    }
    if (width && height && (width > 16384 || height > 16384 || width * height > 32 * 1024 * 1024)) {
      return error("輸出過大，請縮小尺寸。");
    }
  }
  return {width,height,error:""};
}

const presets: {name:string; steps:EnhancementStep[]}[] = [
  {name:"暗部細節", steps:[
    {op:"gamma", enabled:true, params:{gamma:0.7}},
    {op:"contrast", enabled:true, params:{factor:1.2}},
  ]},
  {name:"抑制雜訊", steps:[{op:"gaussian", enabled:true, params:{radius:1}}]},
  {name:"邊緣檢查", steps:[{op:"grayscale", enabled:true, params:{}}, {op:"edges", enabled:true, params:{}}]},
];

export function EnhancementPanel({ manifestId, onDisplay, onRecipes, access=noAccess, openExtensions, target, previewPaused }: {
  previewPaused?: string;
  target?: RecipeTarget;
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
  const output = geometry(draft.steps, target);
  const blocked = invalid.size > 0 || !!output.error;
  const copy = current?.recipe.schema === 1 && draft.schema === 2;
  useEffect(() => {
    if (list) onDisplay?.(!blocked && (draft.steps.length || current) ? {manifest:manifestId,recipe:draft} : null);
  }, [draft,manifestId,current,list,onDisplay,blocked]);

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
    if (!list || busy || blocked || !draft.name.trim()) return;
    if (copy) overwrite = false;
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
      <small>僅預覽，不影響原圖與模型輸入。</small>
      <select aria-label="已存配方" value={current?.recipe_id ?? ""} onChange={e=>void select(e.target.value)}>
        <option value="">未選配方</option>
        {list.recipes.map(r=><option key={r.recipe_id} value={r.recipe_id}>{r.recipe.name} · v{r.version}</option>)}
      </select>
      <input aria-label="配方名稱" placeholder="配方名稱" value={draft.name} onChange={e=>setDraft({...draft,name:e.target.value})}/>
      <div className="recipe-format">
        <small>配方格式 {draft.schema} · {draft.schema===1 ? "舊版重播" : "RGB 8-bit"}</small>
        {draft.schema===1 && <button className="text-action" type="button" disabled={blocked} onClick={()=>{
          setDraft({...draft,schema:2,name:draft.name+" 副本",steps:draft.steps.map(step=>versioned(step,2))});
          setError("");
        }}>建立新版副本</button>}
      </div>
      {copy && <small>保留原運算與 Gamma 定義。保存後會另建配方，原版仍可重播。</small>}
      {draft.schema===1 && <small>使用新版副本可加入 1/g、裁切、縮放與補邊。</small>}
      <div className="flow-presets">
        {presets.map(({name,steps})=><button type="button" key={name}
          disabled={draft.steps.length + steps.length > 16}
          onClick={()=>{
            ids.current.push(...steps.map(()=>++counter.current));
            const additions = steps.map(step => versioned(draft.schema===2 && step.op==="gamma"
              ? {...step,op:"gamma_inverse",params:{gamma:1.5}} : step,draft.schema));
            setDraft({...draft, name:draft.name || name, steps:[...draft.steps, ...additions]});
          }}>{name}</button>)}
      </div>
      <ol>
      {draft.steps.map((step,i)=>{
        const id=ids.current[i];
        const grant = step.op==="python" ? access[step.extension_id] : undefined;
        const plugin = step.op==="python" && grant?.entry?.digest===step.digest ? grant.entry.manifest : null;
        const {label,param,fields}: Operation = step.op==="python"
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
          {(step.op==="gamma" || step.op==="gamma_inverse") &&
            <small>{step.op==="gamma" ? "Annotation 舊定義 · 大於 1 變暗" : "Viewer 定義 · 大於 1 變亮"}</small>}
          {step.op!=="python" && fields && <>
            <small>{step.op==="crop" ? "左上偏移與尺寸（px）" : step.op==="pad" ? "四邊補黑（px）" : "輸出尺寸（px）"}</small>
            <div className="recipe-geometry">
              {fields.map(k=><label key={k}>{pixels[k]}
                <input type="number" min={k==="width" || k==="height" ? 1 : 0} max={16384} step={1}
                  aria-label={label+pixels[k]} value={Number.isFinite(step.params[k]) ? step.params[k] : ""}
                  onChange={e=>replace(i,{...step,params:{...step.params,[k]:e.target.valueAsNumber}})} />
              </label>)}
            </div>
          </>}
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
          setDraft({...draft,steps:[...draft.steps,versioned({op:"python",enabled:true,extension_id,digest,params:defaults(manifest.parameters)},draft.schema)]});
          return;
        }
        const op=e.target.value as EnhancementOp;
        if (!op) return;
        const {param, fields}=operations[op];
        const params:Record<string,number> = param ? {[param[0]]:param[4]} : {};
        for (const k of fields ?? []) params[k] = k==="width" || k==="height" ? output[k] || 1 : 0;
        ids.current.push(++counter.current);
        setDraft({...draft,steps:[...draft.steps,versioned({op,enabled:true,params},draft.schema)]});
      }}>
        <option value="">＋ 新增步驟 · {draft.steps.length}/16</option>
        {Object.entries(operations).map(([key,op])=>{
          if (draft.schema===1 && (key==="gamma_inverse" || op.fields)) return null;
          const missing=key==="clahe" && !list.clahe_available;
          return <option key={key} value={key} disabled={missing}>加入 {op.label}{missing?"（需 OpenCV）":""}</option>;
        })}
        {Object.values(access).filter(({entry})=>entry.manifest.kind==="enhance").map(({entry})=>
          <option key={entry.extension_id} value={"python:"+entry.extension_id}>Python · {entry.manifest.name}</option>)}
      </select>
      {openExtensions && <button className="text-action" type="button" onClick={openExtensions}>管理 Python 強化外掛 ↗</button>}
      {output.error && <small role="alert">{output.error}</small>}
      {previewPaused && <small role="status">{previewPaused}</small>}
      {!previewPaused && !blocked && target?.revision && draft.steps.some(s=>s.enabled) && <RecipeOutput
        manifest={manifestId} target={target} recipe={draft} access={access}
        labels={draft.steps.map(s=>s.op==="python" ? s.extension_id : operations[s.op].label)} />}
      <div className="recipe-actions">
        <button type="button" className="quiet-button" onClick={()=>void select("")}>重設</button>
        {current && !copy && <button type="button" className="quiet-button" disabled={blocked || !draft.name.trim()} onClick={()=>void save(false)}>另存新配方</button>}
        <button type="button" className="primary-button" disabled={blocked || !draft.name.trim()} onClick={()=>void save(true)}>保存配方</button>
      </div>
    </>}
  </fieldset>;
}
