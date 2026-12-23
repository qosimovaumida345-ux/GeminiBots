import { updateMask } from './companionSurface';
import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { inspectCharacter, type CharacterSettings } from './CharacterStudio';
import { watchMotion, motionFrame, cancelMotion } from '../lib/motionClock';

const gestures = ['Wave','Nod','Shake','Reach','Point','Stretch','Crouch','Jump','Turn','CrossLegs','Celebrate','Run','Laugh','Shy','Confused','Sad','Surprised','Worried','Frustrated','Determined','Delighted','Relaxed'] as const;
type Props = {
  config: CharacterSettings; mood: string; celebrating: boolean; dragging: boolean;
  speaking: boolean; viseme: string; mouthLevel: React.MutableRefObject<number | null>; seated: boolean; walking: boolean; reply: string;
  fallback: React.ReactNode;
};
let owner: HTMLCanvasElement | null = null;
function dispose(root: any) {
  root?.traverse((node: any) => {
    node.geometry?.dispose();
    node.skeleton?.dispose();
    for (const mat of [node.material].flat()) {
      if (!mat) continue;
      for (const item of Object.values(mat) as any[]) {
        if (item?.isTexture) { item.image?.close?.(); item.dispose(); }
      }
      mat.dispose();
    }
  });
}

// Assistant gestures are presentation-only, never executable tool requests.
function gesture(text: string) {
  if (!text.startsWith('{') || text.length > 4096) return '';
  try {
    const p = JSON.parse(text);
    return typeof p.answer === 'string' && gestures.some(v => v === p.gesture) ? String(p.gesture) : '';
  } catch { return ''; }
}
export default function AutoCharacter(props: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const [failed, fail] = useState(false);
  const { model, size, economy, movement } = props.config;
  const orbit = useRef({ angle: 0, target: 0, pointer: -1, x: 0 });
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || owner) return;
    owner = canvas;
    const abort = new AbortController();
    let scene: any, renderer: any, mixer: any, current: any;
    let frame = 0, last = 0, started = 0, blink = 0, transition = '', until = 0;
    let lastReply = latest.current.reply, wasHeld = false, wasSleeping = false, wasSeated = false;
    let impulse = 0;
    let x = 0, y = 0, lookX = 0, lookY = 0, lastMove = 0;
    let unwatch: (() => void) | undefined;
    let redraw: (()=>void) | undefined, resizeObserver: ResizeObserver | undefined;
    const dragView = orbit.current;
    const down = (e: PointerEvent) => {
      if(e.button !== 2 && e.button !== 1) return;
      e.preventDefault(); e.stopPropagation();
      if(e.button===1) {dragView.target=0; redraw?.(); return;}
      dragView.pointer=e.pointerId; dragView.x=e.clientX;
      canvas.dataset.orbiting='true';
      canvas.setPointerCapture(e.pointerId);
    };
    const endView = (e: PointerEvent) => {
      if(dragView.pointer!==e.pointerId) return;
      dragView.pointer=-1;
      delete canvas.dataset.orbiting;
      if(canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    };
    const noMenu = (e: Event) => e.preventDefault();
    const point = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      x = Math.max(-1,Math.min(1,(e.clientX-rect.left)/rect.width*2-1));
      y = Math.max(-1,Math.min(1,(e.clientY-rect.top)/rect.height*2-1));
      if (latest.current.dragging) impulse = THREE.MathUtils.clamp(impulse + e.movementX * .014,-1,1);
      lastMove = performance.now();
      if (dragView.pointer===e.pointerId) {
        if (!(e.buttons&2)) { endView(e); return; }
        dragView.target += (e.clientX-dragView.x)*.018;
        // Normalize both values together to retain the shortest eased rotation.
        if(Math.abs(dragView.target)>Math.PI*4) {
          const turns=Math.trunc(dragView.target/(Math.PI*2))*Math.PI*2;
          dragView.target-=turns; dragView.angle-=turns;
        }
        dragView.x=e.clientX;
        redraw?.();
      }
    };
    const clear = () => { x = y = 0; };
    const start = async () => {
      const asset = await fetch('/companions/B1-AUTO.glb',{signal:abort.signal});
      if (!asset.ok) throw Error('Built-in AUTO asset unavailable');
      const bytes = await asset.arrayBuffer();
      if (abort.signal.aborted) return;
      inspectCharacter(bytes);
      const manager = new THREE.LoadingManager();
      manager.setURLModifier((url:string) => {
        if (!url.startsWith('blob:')) throw Error('External asset blocked');
        return url;
      });
      // The embedded PNG is a blob image. WebView2's fetch-based ImageBitmapLoader
      // uses connect-src, while TextureLoader uses the existing img-src policy.
      const loader = new GLTFLoader(manager);
      loader.register((parser:any) => {
        parser.textureLoader = new THREE.TextureLoader(manager);
        return {name:'MinisEmbeddedImage'};
      });
      const gltf = await loader.parseAsync(bytes,'');
      if (abort.signal.aborted) { dispose(gltf.scene); return; }
      const character = gltf.scene;
      scene = new THREE.Scene();
      scene.add(character);
      if (model==='B1') {
        const body=scene.getObjectByProperty('isSkinnedMesh',true);
        if (!body?.material?.map?.image) throw Error('Missing B1 diffuse texture');
      }
      const box = new THREE.Box3().setFromObject(character);
      const height = box.max.y-box.min.y;
      if (!Number.isFinite(height) || height < .001) throw Error('Invalid model bounds');
      const center = box.getCenter(new THREE.Vector3());
      const half = height*.56;
      const camera = new THREE.OrthographicCamera(-half*.83,half*.83,half,-half,.01,height*10);
      // Leave the jump clearance above the head and keep the soles on the work area.
      camera.position.set(center.x,model==='B1' ? box.min.y+half-height*.006 : center.y,center.z+height*3);
      scene.add(new THREE.HemisphereLight(0xffffff,0xdde5ff,2.3));
      const light = new THREE.DirectionalLight(0xfff4ee,1.5);
      light.position.set(1,3,4);
      scene.add(light);
      renderer = new THREE.WebGLRenderer({canvas,alpha:true,antialias:!economy,powerPreference:'low-power'});
      renderer.setPixelRatio(Math.min(devicePixelRatio,economy ? 1.25 : 2));
      let renderedSize = latest.current.config.size;
      renderer.setSize(Math.round(renderedSize*.83),renderedSize,false);
      mixer = new THREE.AnimationMixer(scene);
      const clips = new Map<string,any>(gltf.animations.map((a:any) => [a.name,a]));
      const faces: any[] = [];
      scene.traverse((n:any) => { if (n.morphTargetDictionary) faces.push(n); });
      const head = scene.getObjectByName('Head');
      // Layer bounded angular springs over the keyed braid and hem motion.
      // Remove our previous offsets before sampling the next pose.
      const springs: { bone:any; base:any; angle:number; speed:number; weight:number; side:number }[] = [];
      if (model === 'B1') scene.traverse((bone:any) => {
        if (!bone.isBone || !/^(Braid(Tip)?|Hem)\.?[LR]$/.test(bone.name)) return;
        springs.push({bone,base:bone.quaternion.clone(),angle:0,speed:0,
          weight:bone.name.includes('Tip') ? 1 : bone.name.startsWith('Hem') ? .35 : .55,
          side:bone.name.endsWith('L') ? 1 : -1});
      });
      const restore = new THREE.Quaternion();
      let tracked = false, previous = '', previewNonce = 0;
      const thumb = document.createElement('canvas');
      thumb.width=32; thumb.height=44;
      const mask = thumb.getContext('2d',{willReadFrequently:true});
      let nextMask=0;
      const render = (now:number, freeze = false) => {
        const p = latest.current;
        const dt = Math.min(.08,Math.max(.001,(now-last)/1000));
        last = now;
        if (!started) { started = now; blink = now + 2300; }
        if (now-lastMove > 1500 || freeze) clear();
        const ease = freeze ? 1 : 1-Math.exp(-10*dt);
        lookX += (x-lookX)*ease;
        lookY += (y-lookY)*ease;
        const sleep = p.mood==='sleeping';
        const cmd = lastReply !== p.reply ? gesture(p.reply) : '';
        lastReply = p.reply;
        if(p.config.previewNonce!==previewNonce) {
          previewNonce=p.config.previewNonce;
          const preview=p.config.previewClip;
          if(Date.now()-previewNonce<3000 && clips.has(preview)) {
            transition=preview;
            until=now+Math.min(5500,Math.max(1500,(clips.get(preview)?.duration||2)*1000));
          }
        }
        if (wasHeld && !p.dragging || wasSleeping && !sleep || wasSeated && !p.seated || cmd) {
          transition = wasHeld ? 'Land' : wasSleeping ? 'Wake' : wasSeated ? 'Stand' : cmd;
          until = now + 1950;
        }
        wasHeld = p.dragging; wasSleeping = sleep; wasSeated = p.seated;
        const requested = freeze ? (p.seated ? 'Sit' : 'Idle') : p.dragging ? 'PickedUp' :
          p.seated ? (p.config.seat==='crossed' ? 'CrossLegs' : 'Sit') : sleep ? 'Sleep' :
          p.mood==='listening' ? 'Listen' : p.speaking ? 'Speak' : p.celebrating ? 'Celebrate' :
          p.mood==='working' || p.mood==='thinking' ? 'Think' :
          now<until ? transition : p.walking ? 'Walk' :
          now-started<1900 && p.config.personality!=='reserved' ? 'Wave' :
          p.config.personality==='playful' && (now-started)%26000>24000 ? 'Stretch' : 'Idle';
        const next = clips.has(requested) ? requested : 'Idle';
        if (previous !== next || freeze) {
          previous = next;
          const action = mixer.clipAction(clips.get(next));
          if (freeze) mixer.stopAllAction();
          else current?.fadeOut(.22);
          current = action.reset().play();
          current.setEffectiveTimeScale(next==='Walk' ? 1.6 : next==='Run' ? 2 : 1);
          if (!freeze && started !== now) current.fadeIn(.22);
        }
        if (tracked) head.quaternion.copy(restore);
        for (const joint of springs) joint.bone.quaternion.copy(joint.base);
        mixer.update(freeze ? 0 : dt);
        const moving = next === 'Walk' || next === 'Run';
        for (const j of springs) {
          j.base.copy(j.bone.quaternion);
          const target = j.weight * (.06*lookX + .15*impulse +
            (moving ? .065*Math.sin(now*.006)*j.side : 0));
          const steps = Math.ceil(dt*90);
          for (let i=0;i<steps;i++) {
            j.speed += (95*(target-j.angle) - 15*j.speed)*dt/steps;
            j.angle = THREE.MathUtils.clamp(j.angle+j.speed*dt/steps,-.18,.18);
          }
          if (freeze) j.speed = j.angle = 0;
          j.bone.rotateZ(j.angle);
        }
        impulse *= Math.exp(-7*dt);
        if (head?.isBone) {
          tracked = true;
          restore.copy(head.quaternion);
          head.rotateY(.12*lookX);
          head.rotateX(.07*lookY);
        }
        if (now > blink + 160) blink = now + 2200 + Math.random()*3000;
        const lid = freeze || sleep ? 0 : Math.max(0,1-Math.abs(now-blink-80)/80);
        const faceGesture = now<until && !clips.has(transition) && !freeze ? transition : '';
        const expression = sleep ? 'Sleep' : p.celebrating ? 'Delighted' : p.mood==='happy' ? 'Happy' :
          p.mood==='error' ? 'Worried' : next==='Listen' ? 'Listening' : next==='Think' ? 'Thinking' :
          p.mood==='waiting' ? 'Curious' : faceGesture || 'Calm';
        const weights: Record<string,number> = { [expression]: sleep ? 1 : .76*(1-lid) };
        for (const side of ['.L','.R']) {
          weights['Blink'+side] = lid;
          weights[(lookX>0?'LookLeft':'LookRight')+side] = sleep ? 0 : Math.abs(lookX)*(1-lid);
          weights[(lookY>0?'LookDown':'LookUp')+side] = sleep ? 0 : Math.abs(lookY)*(1-lid);
        }
        if (p.speaking && !freeze) {
          const level=p.mouthLevel.current;
          if(level!==null) weights.A = Math.max(0,Math.min(1,level))*.90;
          else if(/^[AIUEO]$/.test(p.viseme)) weights[p.viseme] = .82;
        }
        for (const f of faces) for (const [key,index] of Object.entries(f.morphTargetDictionary)) {
          const i = Number(index);
          f.morphTargetInfluences[i] += ((weights[key] || 0) - f.morphTargetInfluences[i]) * (key.startsWith('Blink') ? 1 : ease);
        }
        if(renderedSize!==p.config.size) {
          renderedSize=p.config.size;
          renderer.setSize(Math.round(renderedSize*.83),renderedSize,false);
          nextMask=0;
        }
        // Orbit the camera around the model without rotating the rig or its
        // lights; this keeps desktop/window anchoring intact.
        dragView.angle += (dragView.target-dragView.angle)*(freeze ? 1 : 1-Math.exp(-13*dt));
        const radius=height*3;
        camera.position.x=center.x+radius*Math.sin(dragView.angle);
        camera.position.z=center.z+radius*Math.cos(dragView.angle);
        camera.lookAt(center.x,camera.position.y,center.z);
        renderer.render(scene,camera);
        if (mask && (freeze || now >= nextMask)) {
          updateMask(canvas,mask);
          nextMask=now+145;
        }
      };
      const tick = (now:number) => {
        if (now-last >= (economy || !latest.current.speaking && !latest.current.dragging ? 32 : 15)) render(now);
        frame = motionFrame(tick);
      };
      let manualOnly=false, active=true;
      redraw=()=>{if(manualOnly && active) render(performance.now(),true);};
      resizeObserver=new ResizeObserver(()=>{ redraw?.(); });
      resizeObserver.observe(canvas);
      canvas.addEventListener('pointerdown',down);
      canvas.addEventListener('pointerup',endView);
      canvas.addEventListener('pointercancel',endView);
      canvas.addEventListener('lostpointercapture',endView);
      canvas.addEventListener('contextmenu',noMenu);
      window.addEventListener('pointermove',point,{passive:true});
      document.addEventListener('pointerleave',clear);
      unwatch = watchMotion(canvas,(visible,reduced)=>{
        cancelMotion(frame);
        active=visible;
        manualOnly=reduced || !movement;
        if (!active) { clear(); return; }
        if (manualOnly) render(performance.now(),true);
        else frame = motionFrame(tick);
      });
    };
    void start().catch(() => { if (!abort.signal.aborted) fail(true); });
    return () => {
      owner = null;
      abort.abort();
      unwatch?.();
      resizeObserver?.disconnect();
      canvas.removeEventListener('pointerdown',down);
      canvas.removeEventListener('pointerup',endView);
      canvas.removeEventListener('pointercancel',endView);
      canvas.removeEventListener('lostpointercapture',endView);
      canvas.removeEventListener('contextmenu',noMenu);
      dragView.pointer=-1;
      delete canvas.dataset.orbiting;
      cancelMotion(frame);
      window.removeEventListener('pointermove',point);
      document.removeEventListener('pointerleave',clear);
      mixer?.stopAllAction();
      dispose(scene);
      renderer?.dispose();

    };
  }, [model,economy,movement,failed, !movement && props.seated]);
  if (failed) return <div role="alert" style={{textAlign:'center'}}>
    {props.fallback}
    <button type="button" className="pet-macro-btn" onClick={()=>fail(false)}>Retry AUTO 3D</button>
  </div>;
  return <canvas title="Left drag: move · Right drag: rotate · Wheel: resize · Middle click: reset view" aria-label="AUTO" ref={ref} style={{height:size,width:Math.round(size*.83),touchAction:'none'}}/>;
}
