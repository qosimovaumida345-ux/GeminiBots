import React, { useEffect, useState } from 'react';
import { StudioSelect } from './StudioSelect';

const storageKey = 'minis.character.1';
const defaults = {
  model: 'B1', revision: 0, size: 156, economy: true, quiet: false, voice: '', language: 'uz',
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
    options.size = Math.max(104, Math.min(172, options.size));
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
  return [settings, (patch: Partial<CharacterSettings>) => {
    const next = { ...settings, ...patch };
    localStorage.setItem(storageKey, JSON.stringify(next));
    set(next);
  }] as const;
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

export function characterFile(bytes?: ArrayBuffer): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('minis-character',1);
    req.onupgradeneeded = () => req.result.createObjectStore('model');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('model',bytes ? 'readwrite' : 'readonly');
      const table = tx.objectStore('model');
      const op = bytes ? table.put(bytes,'custom') : table.get('custom');
      tx.oncomplete = () => {
        db.close();
        const data = bytes || op.result;
        if (data instanceof ArrayBuffer) resolve(data);
        else reject(Error('No imported character'));
      };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

export function CharacterStudio() {
  const [s, patch] = useCharacter();
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [error, setError] = useState('');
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
      options={values.map(value => ({value,label:value}))} /></div>;
  return <details style={{margin:'12px 0'}}>
    <summary>Character Studio · AUTO</summary>
    <div style={{display:'grid',gap:10,gridTemplateColumns:'repeat(auto-fit,minmax(170px,1fr))',paddingTop:12}}>
      {select('Companion','model',['B1','Spark','Custom'])}
      {select('Placement','position',['free','taskbar','window'])}
      {s.position==='window' && select('Seated legs','seat',['swing','crossed'])}
      {select('Gestures','personality',['calm','playful','reserved'])}
      <label>Height · {s.size}px <input type="range" min={104} max={172} value={s.size} onChange={e=>patch({size:+e.target.value})}/></label>
      {([['movement','Animate'],['fullscreen','Hide in fullscreen'],['economy','Low power'],['quiet','Silent replies']] as const).map(([k,label]) =>
        <label key={k}><input type="checkbox" checked={s[k]} onChange={e=>patch({[k]:e.target.checked})}/> {label}</label>)}
      {select('Speech language','language',['uz','ru','en'])}
      <div>Local voice<StudioSelect ariaLabel="Local voice" value={s.voice} onChange={voice=>patch({voice})}
        options={[{value:'',label:'Match language'}, ...voices.map(v=>({value:v.voiceURI,label:v.name+' · '+v.lang}))]}/>
      </div>
      <label>Speech rate · {s.rate}× <input type="range" min=".7" max="1.4" step=".05" value={s.rate} onChange={e=>patch({rate:+e.target.value})}/></label>
      <label>Import rigged GLB · embedded textures, Idle clip
        <input type="file" accept=".glb" onChange={async e => {
          const file = e.currentTarget.files?.[0];
          if (!file) return;
          try {
            if (file.size > 48000000) throw Error();
            const data = await file.arrayBuffer();
            inspectCharacter(data);
            await characterFile(data);
            patch({model:'Custom',revision:Date.now()});
            setError('');
          } catch { setError('Could not import this GLB. Check its rig, embedded assets and 48 MB size limit.'); }
        }}/>
      </label>
    </div>
    {!voices.some(v=>v.lang.toLowerCase().startsWith(s.language)) && <p>No matching local voice. Replies will use subtitles.</p>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
