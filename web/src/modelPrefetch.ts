/** Memory only. Neither the keys nor their permission identities belong in storage. */
export type PreviewTarget = {
  item_id:string; image_revision:string; revision:string; review_revision:string;
  approved?:boolean; dirty?:boolean;
};
export type PreviewContext = {
  manifest:string; model_digest:string; options:unknown; recipe_digest:string|null;
  generation:number; authorization:string;
};
export function previewKey(context:PreviewContext,target:PreviewTarget) {
  return JSON.stringify([context.manifest, target.item_id, target.image_revision, target.revision,
    target.review_revision, context.model_digest, context.options, context.recipe_digest,
    context.generation, context.authorization]);
}
type Job<T>={key:string; run:()=>Promise<T>};
type Handlers<T>={show:(value:T)=>void; error:(reason:unknown)=>void; cancel?:(reason:unknown)=>boolean};
type Cache<T>={expires:number;value:T};

/** Superseded transports drain before dispatching the next job. Never start a second predictor. */
export class ModelPrefetch<T> {
  private current?:string;
  private handlers?:Handlers<T>;
  private pending:Job<T>[]=[];
  private running?:Job<T>;
  private cache=new Map<string,Cache<T>>();
  private wanted=new Set<string>();
  private epoch=0;
  private foreground?:string;
  private idle=new Set<()=>void>();

  pause() {
    this.current=undefined;
    this.handlers=undefined;
    this.pending=[];
    this.foreground=undefined;
  }
  drain() {
    this.stop();
    return this.running ? new Promise<void>(resolve=>this.idle.add(resolve)) : Promise.resolve();
  }

  constructor(private ttl=14*60*1000,private now=()=>Date.now()) {}

  schedule(context:PreviewContext, ordered:PreviewTarget[], run:(item:PreviewTarget)=>Promise<T>,
           handlers:Handlers<T>,retry=false) {
    const [head,...rest]=ordered;
    if (!head || head.dirty || head.approved) { this.stop(); return; }
    const jobs:Job<T>[]=[];
    const seen=new Set<string>();
    for (const target of [head,...rest]) {
      if (target.dirty || target.approved || seen.has(target.item_id)) continue;
      seen.add(target.item_id);
      jobs.push({key:previewKey(context,target),run:()=>run(target)});
      if(jobs.length===6) break;
    }
    const first=jobs[0].key;
    this.handlers=handlers;
    this.current=first;
    this.wanted=new Set(jobs.map(j=>j.key));
    if (retry || (this.running && !this.wanted.has(this.running.key))) this.epoch++;
    const now=this.now();
    for (const [key,entry] of this.cache)
      if (!this.wanted.has(key) || entry.expires<=now || (retry && key===first)) this.cache.delete(key);
    const cached=this.cache.get(first);
    this.foreground=undefined;
    this.pending=jobs.filter(job=>!this.cache.has(job.key));
    if (cached) { this.foreground=first; handlers.show(cached.value); }
    this.pump();
  }

  stop() {
    this.epoch++;
    this.current=undefined;
    this.handlers=undefined;
    this.foreground=undefined;
    this.wanted.clear();
    this.cache.clear();
    this.pending=[];
  }

  private async pump() {
    if (this.running || !this.pending.length) return;
    const job=this.pending.shift()!;
    this.running=job;
    const epoch=this.epoch;
    const expires=this.now()+this.ttl;
    try {
      const value=await job.run();
      if(epoch!==this.epoch || !this.wanted.has(job.key)) return;
      this.pending=this.pending.filter(j=>j.key!==job.key);
      if (expires<=this.now()) throw new Error("預覽已過期，請重新試跑。");
      this.cache.set(job.key,{value,expires});
      if(job.key===this.current && this.foreground!==job.key) {
        this.foreground=job.key;
        this.handlers?.show(value);
      }
    } catch(reason) {
      if(epoch!==this.epoch) return;
      this.pending=this.pending.filter(j=>j.key!==job.key);
      const cancel=this.handlers?.cancel?.(reason);
      if (cancel || this.current===job.key) this.handlers?.error(reason);
      if (cancel) this.stop();
      else if (this.current===job.key) this.pending=[];
    } finally {
      this.running=undefined;
      if(!this.pending.length) {
        for(const resolve of this.idle) resolve();
        this.idle.clear();
      }
      void this.pump();
    }
  }
}

// Reserve roughly one raster and two working buffers per image. Only predictions are cached.
export function prefetchWindow(items:readonly {width?:number|null;height?:number|null}[]){
  const memory=(navigator as Navigator&{deviceMemory?:number}).deviceMemory??4;
  const budget=Math.min(384,memory*48)*1024*1024;
  let bytes=0,count=0;
  for(const item of items.slice(0,6)){
    bytes+=(item.width||2048)*(item.height||2048)*12;
    if(bytes>budget&&count)break;
    count++;
  }
  return Math.max(1,count);
}
