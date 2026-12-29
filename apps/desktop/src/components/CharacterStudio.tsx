import React, { useCallback, useEffect, useState } from 'react';
import { StudioSelect } from './StudioSelect';
import { AUTO_EXTRA_POSES, AUTO_POSE_CATALOG } from '../lib/autoPoses';

const storageKey = 'minis.character.1';
export const CHARACTER_MIN_SIZE = 104;
export const CHARACTER_MAX_SIZE = 300;
export function characterSize(value: number) {
  return Math.round(Math.max(CHARACTER_MIN_SIZE, Math.min(CHARACTER_MAX_SIZE, Number.isFinite(value) ? value : 224)));
}
export const CHARACTER_CLIPS = ['Idle','Wave','Nod','Shake','Celebrate','Reach','Point','Stretch','Walk','Run','Sit','Crouch','Jump','Sleep','Think','Listen','Speak','PickedUp','Land','Turn','Wake','Stand','CrossLegs'] as const;
export const ALL_CHARACTER_CLIPS = [...AUTO_EXTRA_POSES, ...CHARACTER_CLIPS] as const;
const defaults = {
  model: 'B1', revision: 0, size: 224, previewClip: 'Wave', previewNonce: 0, resetViewNonce: 0, economy: true, quiet: false, voice: '', language: 'uz',
  rate: 1, position: 'free', seat: 'swing', movement: true, fullscreen: true, personality: 'calm',
};
export type CharacterSettings = typeof defaults;
export function readCharacter(): CharacterSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || '{}');
    const options = { ...defaults };
    for (const k of Object.keys(options) as (keyof CharacterSettings)[]) {
      if (typeof saved[k] === typeof options[k]) Object.assign(options, { [k]: saved[k] });
    }
    // Older profiles can contain Custom. Leave their IndexedDB data intact.
    if (options.model !== 'Spark') options.model = 'B1';
    options.size = characterSize(options.size);
    options.rate = Math.max(.7, Math.min(1.4, options.rate));
    return options;
  } catch { return defaults; }
}
export function useCharacter() {
  const [settings, set] = useState(readCharacter);
  useEffect(() => {
    const changed = (e: StorageEvent) => { if (e.key === storageKey) set(readCharacter()); };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, []);
  const patch = useCallback((changes: Partial<CharacterSettings>) => {
    // Read the latest stored state, including rapid wheel input and other windows.
    const next = { ...readCharacter(), ...changes };
    next.size = characterSize(next.size);
    localStorage.setItem(storageKey, JSON.stringify(next));
    set(next);
  }, []);
  return [settings, patch] as const;
}

// Only GLB 2 files using the embedded companion clip convention. Never resolve
// arbitrary texture locations or external buffers from a supplied asset.
export function inspectCharacter(bytes: ArrayBuffer) {
  const h = new DataView(bytes);
  if (bytes.byteLength > 48000000 || h.getUint32(0,true) !== 0x46546c67 ||
      h.getUint32(4,true) !== 2 || h.getUint32(8,true) !== bytes.byteLength ||
      h.getUint32(16,true) !== 0x4e4f534a || h.getUint32(12,true) > 4000000) throw Error('Invalid GLB');
  const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes,20,h.getUint32(12,true))));
  if (!doc.skins?.length || !doc.animations?.some((a: {name:string}) => a.name === 'Idle') ||
      doc.buffers?.length !== 1 || doc.buffers[0].uri != null ||
      doc.images?.some((i: {uri?:string; bufferView?:number}) => i.uri != null || !Number.isInteger(i.bufferView)) ||
      doc.extensionsRequired?.some((x:string) => x !== 'KHR_materials_unlit')) throw Error('Unsupported companion');
}

export function CharacterStudio() {
  const [s, patch] = useCharacter();
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  useEffect(() => {
    const synth = window.speechSynthesis;
    if (!synth) return;
    const sync = () => setVoices(synth.getVoices().filter(v => v.localService));
    sync();
    synth.addEventListener('voiceschanged',sync);
    return () => synth.removeEventListener('voiceschanged',sync);
  }, []);
  const select = (label: string, field: 'model'|'language'|'position'|'personality'|'seat', values: string[]) =>
    <div>{label}<StudioSelect ariaLabel={label} value={s[field]} onChange={value => patch({[field]:value})}
      options={values.map(value => ({value,label:value==='B1' ? 'AUTO · B1' : value}))} /></div>;
  const catalogLabels = new Map<string, string>(AUTO_POSE_CATALOG.map((pose) => [pose.id, pose.label]));
  const previewOptions = [
    ...AUTO_EXTRA_POSES.map((id) => ({ value: id, label: catalogLabels.get(id) ?? id })),
    ...CHARACTER_CLIPS.map((value) => ({ value, label: value })),
  ];
  return <details style={{margin:'12px 0'}}>
    <summary>Character Studio · AUTO</summary>
    <div style={{display:'grid',gap:10,gridTemplateColumns:'repeat(auto-fit,minmax(170px,1fr))',paddingTop:12}}>
      {select('Companion','model',['B1','Spark'])}
      {select('Placement','position',['free','taskbar','window'])}
      {s.position==='window' && select('Seated legs','seat',['swing','crossed'])}
      {select('Gestures','personality',['calm','playful','reserved'])}
      {s.model==='B1' && <div>Preview animation<StudioSelect ariaLabel="Preview animation" value={s.previewClip}
        onChange={value=>patch({previewClip:value})} options={previewOptions}/>
        <div style={{display:'flex',gap:6,flexWrap:'wrap',marginTop:6}}>
          <button type="button" className="pill-btn" onClick={()=>patch({previewNonce:Date.now()})}>Play animation</button>
          <button type="button" className="pill-btn" onClick={()=>patch({resetViewNonce:Date.now()})}>Center view</button>
        </div>
      </div>}
      <label>Height · {s.size}px <input type="range" min={CHARACTER_MIN_SIZE} max={CHARACTER_MAX_SIZE} value={s.size} onChange={e=>patch({size:+e.target.value})}/></label>
      {([['movement','Animate'],['fullscreen','Hide in fullscreen'],['economy','Low power'],['quiet','Silent replies']] as const).map(([k,label]) =>
        <label key={k}><input type="checkbox" checked={s[k]} onChange={e=>patch({[k]:e.target.checked})}/> {label}</label>)}
      {select('Speech language','language',['uz','ru','en'])}
      <div>Reply voice<StudioSelect ariaLabel="Reply voice" value={s.voice} onChange={voice=>patch({voice})}
        options={[{value:'',label:'Subtitles only'}, ...voices.map(v=>({value:v.voiceURI,label:v.name+' · '+v.lang}))]}/>
      </div>
      <label>Speech rate · {s.rate}× <input type="range" min=".7" max="1.4" step=".05" value={s.rate} onChange={e=>patch({rate:+e.target.value})}/></label>
    </div>
    {s.model==='B1' && <p>Left-drag to move AUTO, right-drag to rotate, wheel to resize, middle-click to reset view. Hover and press Hear AUTO for the included Uzbek introduction. Replies use subtitles unless you choose a local voice.</p>}
    {s.voice && !voices.some(v=>v.voiceURI===s.voice) && <p>Selected voice unavailable. Replies will use subtitles.</p>}
    <small>Holly by agra_aoe · CC BY 4.0 · rigged and animated for Gemini Minis</small>
  </details>;
}
