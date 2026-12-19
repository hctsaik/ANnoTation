import { useEffect, useRef, useState, type PointerEvent } from "react";

type Point = { x: number; y: number };
const target = { x: 225, y: 60, width: 52, height: 52 };

export function FirstRunPractice({ onStart, disabled, canPick }: {
  onStart: () => void; disabled: boolean; canPick: boolean;
}) {
  const start = useRef<(Point & {pointer:number}) | null>(null);
  const [corner,setCorner] = useState<Point>();
  const [box, setBox] = useState<typeof target>();
  const [step, setStep] = useState(0);
  const [retry, setRetry] = useState(false);
  const [guided, setGuided] = useState(false);
  useEffect(()=>{
    if (step!==0) return;
    function choose(e:KeyboardEvent) {
      if (e.key==="1" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing &&
        (e.target===document.body || (e.target instanceof Element && e.target.closest(".first-practice, .practice-return")))) setStep(1);
    }
    document.addEventListener("keydown",choose);
    return ()=>document.removeEventListener("keydown",choose);
  },[step]);
  function point(e: PointerEvent<HTMLDivElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(420, Math.max(0, (e.clientX-r.left)*420/r.width)),
      y: Math.min(176, Math.max(0, (e.clientY-r.top)*176/r.height)),
    };
  }
  function draw(e: PointerEvent<HTMLDivElement>) {
    const drag = start.current;
    if (!drag || drag.pointer!==e.pointerId) return;
    const a = corner ?? drag;
    const b = point(e);
    const rect = { x: Math.min(a.x,b.x), y: Math.min(a.y,b.y), width: Math.abs(b.x-a.x), height: Math.abs(b.y-a.y) };
    setBox(rect);
    if (e.type === "pointerup") {
      start.current = null;
      if (!corner && rect.width<3 && rect.height<3) {
        setCorner(a);
        setBox(undefined);
        return;
      }
      setCorner(undefined);
      const valid = rect.x <= 232 && rect.y <= 67 && rect.x+rect.width >= 270 && rect.y+rect.height >= 105
        && rect.width <= 130 && rect.height <= 130;
      setRetry(!valid);
      if (valid) setStep(2);
    }
  }
  function reset() {
    start.current=null; setCorner(undefined); setStep(0); setBox(undefined); setRetry(false); setGuided(false);
  }
  return <div className="first-practice">
    <div className="practice-steps">{["選類別","畫框","確認"].map((name,i)=>
      <span key={i} aria-current={step===i?"step":undefined} data-done={step>i}><b>{step>i?"✓":i+1}</b>{name}</span>)}</div>
    <div className="practice-frame" data-drawing={step===1}
      onPointerDown={e=>{
        if (step!==1 || !e.isPrimary || e.button!==0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current={...point(e),pointer:e.pointerId};
        setRetry(false); setBox(undefined);
      }} onPointerMove={draw} onPointerUp={draw}
      onPointerCancel={e=>{
        if (start.current?.pointer===e.pointerId) {start.current=null;setBox(undefined);}
      }}>
      <svg viewBox="0 0 420 176" role="img" aria-label="練習影像，請框住右側的橘色圓點">
      <defs>
        <pattern id="practice-grid" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="8" cy="8" r=".8" fill="#c4d1e3"/></pattern>
        <linearGradient id="practice-metal" x2="1" y2="1"><stop stopColor="#496078"/><stop offset="1" stopColor="#1d314d"/></linearGradient>
      </defs>
      <rect width="420" height="176" fill="url(#practice-grid)"/>
      <rect x="78" y="25" width="264" height="132" rx="18" fill="#c3d0df"/>
      <rect x="78" y="20" width="264" height="132" rx="18" fill="url(#practice-metal)"/>
      {[102,318].flatMap(x=>[43,129].map(y=><circle key={x+"-"+y} cx={x} cy={y} r="7" fill="#e6edf7" stroke="#12263c" strokeWidth="3"/>))}
      {[133,147,161,175].map(x=><rect key={x} x={x} y="58" width="6" height="56" rx="3" fill="#162941"/>)}
      <circle cx="251" cy="86" r="21" fill="#ffad3b" stroke="#ffcc6c" strokeWidth="2"/>
      {step===1 && !box && <rect {...target} fill="none" stroke="white" strokeDasharray="4 4" strokeWidth="1.5"/>}
      {corner && <circle cx={corner.x} cy={corner.y} r="3" fill="#67ecff" stroke="#14324a"/>}
      {box && <rect {...box} fill="#65ddff15" stroke={retry?"#ff9181":"#67ecff"} strokeWidth="2"/>}
      {step>=2 && box && <g transform={`translate(${box.x},${Math.max(0,box.y-19)})`}><rect width="52" height="19" fill="#67ecff"/><text x="5" y="14" fontSize="12" fontWeight="700" fill="#103349">defect</text></g>}
      </svg>
    </div>
    <p aria-live="polite">{corner ? "已定位第一個角，請再點對角完成框選。" : retry ? "請貼近橘色圓點，完整框住它，再試一次。" :
      ["先選擇瑕疵類別 defect，也可以按 1。","沿虛線拖曳或點兩個對角，框住橘色圓點。","確認類別和框的位置正確。","練習完成。實際標注時，按「保存並下一張」繼續。"][step]}</p>
    <div className="practice-actions">
      {step===0 && <button type="button" className="primary-button" onClick={()=>setStep(1)}><kbd>1</kbd> defect</button>}
      {step===1 && <button type="button" className="secondary-button" onClick={()=>{start.current=null;setCorner(undefined);setBox(target);setStep(2);setRetry(false);setGuided(true);}}>顯示範例框</button>}
      {step===2 && <button type="button" className="primary-button" onClick={()=>setStep(3)}>{guided?"看懂了":"確認練習框"}</button>}
      {step===3 && <button type="button" className="primary-button" disabled={disabled} onClick={onStart}>{canPick?"選擇我的資料夾":"填入資料夾路徑"}</button>}
      {step>0 && <button className="text-action" type="button" onClick={reset}>重新練習</button>}
    </div>
  </div>;
}
