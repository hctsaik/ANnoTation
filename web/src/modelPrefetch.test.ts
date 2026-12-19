import {expect,it,vi} from "vitest";
import {ModelPrefetch,previewKey,type PreviewTarget} from "./modelPrefetch";
const ctx={manifest:"m",model_digest:"model",options:{floor:.1},recipe_digest:null,generation:1,authorization:"grant"};
const items:PreviewTarget[]=Array.from({length:12},(_,i)=>({item_id:String(i),revision:"r",image_revision:"i",review_revision:"w"}));
function harness() {
  let now=0;
  const queue=new ModelPrefetch<string>(100,()=>now);
  const jobs:{id:string;resolve:(s:string)=>void;reject:(e:string)=>void}[]=[];
  const run=vi.fn((t:PreviewTarget)=>new Promise<string>((resolve,reject)=>jobs.push({id:t.item_id,resolve,reject})));
  const handlers={show:vi.fn(),error:vi.fn(),cancel:(s:unknown)=>s==="revoked"};
  async function finish(index:number) { jobs[index].resolve(jobs[index].id);await Promise.resolve(); }
  return {queue,jobs,run,handlers,finish,expire:()=>{now+=101;}};
}
it("AI-3b uses one worker and five eligible lookahead slots, never drafts or approved images",async()=>{
  const {queue,jobs,run,handlers,finish}=harness();
  queue.schedule(ctx,[items[0],{...items[1],dirty:true},{...items[2],approved:true},...items.slice(3)],run,handlers);
  for(let i=0;i<6;i++){expect(jobs).toHaveLength(i+1); await finish(i);}
  expect(jobs.map(j=>j.id)).toEqual(["0","3","4","5","6","7"]);
  expect(handlers.show.mock.calls).toEqual([["0"]]);
  queue.schedule(ctx,items.slice(5),run,handlers);
  expect(handlers.show).toHaveBeenLastCalledWith("5");
  expect(jobs.at(-1)?.id).toBe("8");
});
it("AI-3b drains old work and picks the latest foreground after rapid navigation or reorder",async()=>{
  const {queue,jobs,run,handlers,finish}=harness();
  queue.schedule(ctx,items,run,handlers);
  queue.schedule(ctx,items.slice(1),run,handlers);
  queue.schedule({...ctx,generation:2},[items[7],items[3]],run,handlers);
  expect(jobs).toHaveLength(1);
  await finish(0); expect(handlers.show).not.toHaveBeenCalled();
  expect(jobs[1].id).toBe("7");
  await finish(1);expect(handlers.show).toHaveBeenCalledWith("7");
  queue.stop();await finish(2);
  expect(handlers.show).toHaveBeenCalledTimes(1);
});
it("AI-3b promotes a pending image, expires hits, stops on revoked trust and retries foreground",async()=>{
  const {queue,jobs,run,handlers,finish,expire}=harness();
  queue.schedule(ctx,items,run,handlers);
  await finish(0);queue.schedule(ctx,items.slice(1),run,handlers);
  await finish(1);expect(handlers.show).toHaveBeenLastCalledWith("1");
  expect(jobs[2].id).toBe("2");
  expire();queue.schedule(ctx,items.slice(1),run,handlers);
  await finish(2);expect(jobs[3].id).toBe("1");
  jobs[3].reject("revoked");await Promise.resolve();
  expect(handlers.error).toHaveBeenCalledWith("revoked");expect(jobs).toHaveLength(4);
  queue.schedule(ctx,[items[1]],run,handlers,true);
  await finish(4);expect(handlers.show).toHaveBeenCalledTimes(3);
});
it("AI-3b invalidates every source, permission and version component",()=>{
  const key=previewKey(ctx,items[0]);
  for(const field of Object.keys(ctx)) expect(previewKey({...ctx,[field]:"changed"},items[0])).not.toBe(key);
  for(const field of Object.keys(items[0])) expect(previewKey(ctx,{...items[0],[field]:"changed"})).not.toBe(key);
});
