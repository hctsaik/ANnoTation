import {useId,useState} from "react";
import type {ParameterSpec} from "./api";

export type Parameters = Record<string,number|string|boolean>;

export function defaults(schema:Record<string,ParameterSpec>):Parameters {
  return Object.fromEntries(Object.entries(schema).map(([key,rule])=>[key,rule.default]));
}

export function ExtensionParameters({schema,onChange,initial}:{
  schema:Record<string,ParameterSpec>;
  onChange?:(params:Parameters|null)=>void;
  initial?:Parameters;
}) {
  const prefix=useId();
  const [values,setValues]=useState(()=>initial ?? defaults(schema));
  const [errors,setErrors]=useState<Record<string,string>>({});
  function update(key:string,value:Parameters[string],error=""){
    const next={...values,[key]:value};
    const messages={...errors,[key]:error};
    setValues(next);setErrors(messages);
    onChange?.(Object.values(messages).some(Boolean) ? null : next);
  }
  return <div className="extension-parameters" onKeyDown={event=>event.stopPropagation()}>
    {Object.entries(schema).map(([key,spec])=>{
      const id=prefix+key;
      return <div key={key}>
        <label htmlFor={id}>{key}</label>
        {spec.type==="boolean" ?
          <input type="checkbox" id={id} checked={values[key]===true} onChange={e=>update(key,e.target.checked)}/>
        : spec.type==="enum" ?
          <select id={id} value={String(values[key])} onChange={e=>update(key,e.target.value)}>
            {spec.choices.map(option=><option key={option}>{option}</option>)}
          </select>
        : <input type="number" required id={id} min={spec.min} max={spec.max} step={spec.step}
            aria-invalid={!!errors[key]} aria-describedby={errors[key] ? id+"-error" : undefined}
            defaultValue={Number(values[key])} onChange={event=>{
              const input=event.currentTarget;
              const valid=input.validity.valid && (spec.type!=="integer" || Number.isInteger(input.valueAsNumber));
              update(key,input.valueAsNumber,valid ? "" : `${key} 須為 ${spec.min}～${spec.max}，步進 ${spec.step}。`);
            }}/>}
        {errors[key] && <span role="alert" id={id+"-error"}>{errors[key]}</span>}
      </div>;
    })}
  </div>;
}
