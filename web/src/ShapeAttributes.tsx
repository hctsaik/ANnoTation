import { useLayoutEffect, useRef, useState } from "react";
import type { Shape } from "./types";

type Scalar = string | number | boolean;
type Field = { name: string; type: string; value: string; added?: boolean };
const reserved = new Set(["constructor", "prototype", "__proto__"]);
function scalar(value: unknown): value is Scalar {
  return typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

export function ShapeAttributes({ shape, apply, close }: {
  shape: Shape; apply: (fields: Partial<Shape>) => boolean; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  const attrs = shape.attributes;
  const editable = attrs === undefined || (!!attrs && typeof attrs === "object" && !Array.isArray(attrs));
  const entries = Object.entries(editable ? attrs ?? {} : {});
  const [fields, setFields] = useState<Field[]>(() => entries.flatMap(([name,value]) =>
    scalar(value) && name.trim() && !reserved.has(name.trim()) ? [{ name, type: typeof value, value: String(value) }] : []));
  const [description, setDescription] = useState(shape.description ?? "");
  const [difficult, setDifficult] = useState(shape.difficult ?? false);
  const [error, setError] = useState("");
  const existing = fields.filter(f => !f.added).length;
  function update(index: number, patch: Partial<Field>) {
    setFields(rows => rows.map((row,i) => i === index ? { ...row, ...patch } : row));
    setError("");
  }
  function save() {
    const patch: Partial<Shape> = {};
    if (description !== (shape.description ?? "")) patch.description = description;
    if (difficult !== (shape.difficult ?? false)) patch.difficult = difficult;
    const values = Object.fromEntries(entries);
    const keys = new Set(Object.keys(values).map(k => k.trim()));
    let changed = false;
    for (const field of fields) {
      const name = field.added ? field.name.trim() : field.name;
      if (field.added) {
        if (!name || reserved.has(name)) return setError("請輸入非空白且非保留字的屬性名稱。");
        if (keys.has(name)) return setError(`屬性名稱「${name}」重複。`);
        keys.add(name);
      }
      let value: Scalar = field.value;
      if (field.type === "boolean") value = field.value === "true";
      if (field.type === "number") {
        value = Number(field.value);
        if (!field.value.trim() || !Number.isFinite(value)) return setError(`「${name}」必須是有限數字。`);
      }
      if (field.added || values[name] !== value) {
        values[name] = value;
        changed = true;
      }
    }
    if (changed) patch.attributes = values;
    if (Object.keys(patch).length && !apply(patch)) return setError("無法更新物件，請先確認選取及鎖定狀態。");
    close();
  }
  return <dialog ref={dialog} className="shape-attributes" aria-label="物件屬性"
    onCancel={e => { e.preventDefault(); close(); }} onKeyDown={e => e.stopPropagation()}>
    <header><strong>物件屬性</strong><span>{shape.label}</span></header>
    <label>描述<textarea value={description} rows={2} onChange={e=>setDescription(e.target.value)} /></label>
    <label><input type="checkbox" checked={difficult} onChange={e=>setDifficult(e.target.checked)} /> 難例</label>
    {fields.map(({name,type,value,added},i) => {
      const label = added ? `新屬性 ${i-existing+1}` : name;
      return <div key={i} className="attribute-line">
        {added ? <input aria-label={`新屬性名稱 ${i-existing+1}`} placeholder="名稱" value={name}
          onChange={e=>update(i,{name:e.target.value})}/> : <span>{name}</span>}
        <select aria-label={`${label} 的型別`} value={type} onChange={e=>update(i,{type:e.target.value,
          value:e.target.value === "boolean" ? "false" : value})}>
          <option value="string">文字</option><option value="number">數字</option><option value="boolean">布林</option>
        </select>
        {type === "boolean" ? <select aria-label={`${label} 的值`} value={value} onChange={e=>update(i,{value:e.target.value})}>
          <option value="true">是</option><option value="false">否</option>
        </select> : <input aria-label={`${label} 的值`} value={value} inputMode={type === "number" ? "decimal" : "text"}
          onChange={e=>update(i,{value:e.target.value})}/>}
        {added && <button type="button" aria-label={`移除${label}`} onClick={()=>setFields(fields.filter((_,j)=>i!==j))}>×</button>}
      </div>;
    })}
    {editable && <button type="button" className="quiet-button" onClick={()=>setFields([...fields,
      { name:"",type:"string",value:"",added:true }])}>新增屬性</button>}
    {entries.filter(([name,v])=>!scalar(v) || !name.trim() || reserved.has(name.trim())).map(([name,v])=>
      <div key={name}><small>{name} · 唯讀</small><pre>{JSON.stringify(v,null,2)}</pre></div>)}
    {!editable && <div><small>原始屬性 · 唯讀</small><pre>{JSON.stringify(attrs,null,2)}</pre></div>}
    {error && <span role="alert">{error}</span>}
    <footer><button className="quiet-button" type="button" onClick={close}>取消</button>
      <button className="primary-button" type="button" onClick={save}>套用</button></footer>
  </dialog>;
}
