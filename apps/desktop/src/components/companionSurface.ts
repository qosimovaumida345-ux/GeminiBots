import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { isTauriEnvironment } from '../lib/runtime';
import type { CharacterSettings } from './CharacterStudio';

type Rect = [number,number,number,number];
const masks = new WeakMap<HTMLCanvasElement,Rect[]>();
// Read just a thumbnail of our own transparent canvas after drawing it.
// No desktop or other window pixels are captured.
export function updateMask(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
  const w = ctx.canvas.width, h = ctx.canvas.height;
  ctx.clearRect(0,0,w,h);
  ctx.drawImage(canvas,0,0,w,h);
  const pixels = ctx.getImageData(0,0,w,h).data;
  const rows: Rect[] = [];
  for (let y=0;y<h;y++) {
    let left=w, right=-1;
    for (let x=0;x<w;x++) if (pixels[(y*w+x)*4+3]>20) {
      left=Math.min(left,x); right=x;
    }
    if (right>=left) rows.push([(left-1)/w,(y-1)/h,(right+2)/w,(y+2)/h]);
  }
  if (rows.length) masks.set(canvas,rows);
}

export function useCompanionSurface(active:boolean, config:CharacterSettings, dragging:boolean, idle:boolean) {
  const [state,set] = useState({hidden:false,seated:false,walking:false});
  useEffect(()=>{
    if (!active || !isTauriEnvironment()) {
      set({hidden:false,seated:false,walking:false});
      return;
    }
    let disposed=false, timer=0, signature='', hidden=false, seated=false;
    let last=performance.now();
    const loop=async()=>{
      const stage=document.querySelector<HTMLElement>('.pet-stage');
      if (!stage || disposed) return;
      const d=devicePixelRatio, regions: Rect[]=[];
      const canvas=stage.querySelector('canvas');
      const mask=canvas && masks.get(canvas);
      const add=(r:DOMRect, [x,y,x2,y2]:Rect=[0,0,1,1])=>{
        regions.push([Math.floor((r.x+x*r.width)*d),Math.floor((r.y+y*r.height)*d),
          Math.ceil((r.x+x2*r.width)*d),Math.ceil((r.y+y2*r.height)*d)]);
      };
      let anchor=0;
      if (canvas && mask) {
        const r=canvas.getBoundingClientRect();
        anchor=Math.round(d*(r.y+r.height*.735));
        if(canvas.dataset.orbiting==='true') add(r);
        else mask.forEach(row=>add(r,row));
      } else {
        const body=stage.querySelector('.pet-character-wrap');
        if (body) add(body.getBoundingClientRect());
      }
      stage.querySelectorAll<HTMLElement>(':scope > :not(.pet-character-wrap)').forEach(el=>{
        const style=getComputedStyle(el);
        if (el.offsetWidth && style.visibility!=='hidden' && style.pointerEvents!=='none' && style.opacity!=='0') add(el.getBoundingClientRect());
      });
      if (hidden) regions.splice(0,regions.length,[0,0,0,0]);
      const key=JSON.stringify(regions);
      const now=performance.now();
      const walking=config.position==='taskbar' && idle && config.movement && !dragging && !hidden &&
        !matchMedia('(prefers-reduced-motion: reduce)').matches && document.documentElement.dataset.reducedMotion!=='true';
      const phase=Number(stage.dataset.walk || Math.PI/2) + (walking ? Math.min(now-last,250)/11500 : 0);
      stage.dataset.walk=String(phase);
      last=now;
      try {
        const [visible,full,sit]=await invoke<[boolean,boolean,boolean]>('companion_surface',{
          placement:dragging ? 'free' : config.position, anchor, hideFull:config.fullscreen,
          walk:config.position==='window'?680:Math.round(500+410*Math.cos(phase)),
          regions:key===signature ? null : regions,
        });
        if (disposed) return;
        signature=key;
        hidden=full || !visible;
        seated=sit;
        set(old=>old.hidden===hidden && old.seated===seated && old.walking===walking ?
          old : {hidden,seated,walking});
      } catch {
        if (disposed) return;
        signature='';
      }
      timer=window.setTimeout(loop,hidden?500:walking || seated ? 65 : 180);
    };
    void loop();
    return ()=>{
      disposed=true;
      window.clearTimeout(timer);
      void invoke('companion_surface',{placement:'free',walk:0,anchor:0,regions:[],hideFull:false})
        .catch(()=>undefined);
    };
  },[active,config,dragging,idle]);
  return state;
}
