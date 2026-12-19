import { useEffect, useState } from "react";
import { AnnotationCanvas } from "./AnnotationCanvas";
import type { Annotation } from "./types";
import "./cv-review-editor.css";

type Task = {adding:boolean; taskId:string; url:string; labels:string[]; annotation:Annotation};

const focusCanvas = () => true;

function reply(type:string, payload:object = {}) {
  window.parent.postMessage({type:"NATIVEAPP_CV_" + type, ...payload}, "*");
}

// This view only edits the supplied object. It never opens a dataset or writes to the user's files.
export function CvReviewEditor() {
  const [task,setTask] = useState<Task | null>(null);
  const [error,setError] = useState("");
  const [saving,setSaving] = useState(false);
  const [label,setLabel] = useState("");
  useEffect(() => {
    let url = "";
    let id = "";
    function receive(event:MessageEvent) {
      if (event.source !== window.parent || !["null","file://"].includes(event.origin)) return;
      const d = event.data;
      if (d?.type === "NATIVEAPP_CV_RETURN_RESULT" && d.taskId === id && !d.ok) {
        setSaving(false);
        setError(d.error);
      }
      if (d?.type !== "NATIVEAPP_CV_TASK" || id || !(d.image instanceof Blob) ||
          !Array.isArray(d.annotation?.shapes) || !Array.isArray(d.labels) || !/^[a-f0-9]{32}$/.test(d.taskId)) return;
      id = d.taskId;
      url = URL.createObjectURL(d.image);
      const incoming = d.annotation.shapes[0]?.label;
      const labels = [...new Set<string>([incoming,...d.labels].filter(Boolean))];
      setTask({adding:!incoming,taskId:id,url,labels:labels.length ? labels : ["object"],annotation:d.annotation});
      reply("TASK_READY",{taskId:id,ok:true});
    }
    window.addEventListener("message",receive);
    reply("READY");
    return () => {
      window.removeEventListener("message",receive);
      if (url) URL.revokeObjectURL(url);
    };
  },[]);
  function save() {
    if (!task || saving) return;
    if (!task.annotation.shapes.length && task.adding) { setError("請先畫框，或取消補標。"); return; }
    if (!task.annotation.shapes.length && !window.confirm("這次結果沒有物件。要送回空白結果供 Viewer 確認嗎？")) return;
    setSaving(true);
    reply("RETURN",{taskId:task.taskId,annotation:task.annotation});
  }
  useEffect(() => {
    function key(e:KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase()==="s") { e.preventDefault(); if (!e.repeat) save(); }
    }
    window.addEventListener("keydown",key);
    return () => window.removeEventListener("keydown",key);
  });
  if (!task) return <p role="status">正在接收 Viewer 影像…</p>;
  return <div className="cv-edit">
    <div className="cv-edit-head">
      <strong>{task.annotation.shapes.length} 個物件</strong>
      <form onSubmit={e=>{
        e.preventDefault();
        const value=label.trim();
        if (!value) return;
        setTask({...task,labels:[...new Set([...task.labels,value])]});
        setLabel("");
      }}>
        <input value={label} onChange={e=>setLabel(e.target.value)} placeholder="新增類別名稱" aria-label="新增類別名稱" maxLength={255}/>
        <button disabled={!label.trim()}>加入類別</button>
      </form>
      {error && <span role="alert">{error}</span>}
      <button className="cv-edit-save" disabled={saving} type="button" onClick={save}>儲存並返回 Viewer　⌘S</button>
    </div>
    <AnnotationCanvas itemKey={task.taskId} imageUrl={task.url} annotation={task.annotation} labels={task.labels}
      initialLabel={task.labels[0]} takeInitialFocus={focusCanvas} onChange={annotation=>setTask({...task,annotation})} />
  </div>;
}
