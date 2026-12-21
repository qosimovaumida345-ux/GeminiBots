import {describe,expect,it} from 'vitest';
import {geminiKeyPool,groqKeyPool} from '../src/keyPool.js';
import {transcribeAudioViaCloudflare,UZBEK_STT_BIAS_PROMPT,opusSeconds} from '../src/voiceStt.js';
import {ProviderCircuitBreaker,dispatchMultiProviderChat} from '../src/upstreamRouter.js';

const cfg = {GEMINI_API_KEY:'AIza'+'fixture'.repeat(5), GROQ_API_KEY:'gsk_'+'fixture'.repeat(6)};
const clip = {audioBase64:'UklGRg==',format:'wav',hintLang:'auto',deepdive:true};
const mixed="Chrome’ni och, потом scroll down, лекин ёпма";
const transcript=()=>Response.json({candidates:[{content:{parts:[{thought:true,text:'ignored'},{text:mixed}]}}]});

describe('DeepDive routing with controlled HTTP',()=>{
 it.each(['studio','vertex'])('sends multilingual audio to %s before Whisper',async route=>{
  geminiKeyPool.reset();
  const calls:string[]=[];
  const env=route==='vertex'?{...cfg,GEMINI_API_KEY:'AQ.'+'fixture'.repeat(7)}:cfg;
  const out=await transcribeAudioViaCloudflare({...clip,env,fetchFn:async(url,init)=>{
    calls.push(String(url));
    const body=JSON.parse(String(init?.body));
    const parts=body.contents[0].parts;
    expect(parts[0].text).toContain('Primary language hint: uz');
    expect(parts[0].text).toContain('code-switching');
    expect((parts[1].inline_data??parts[1].inlineData).data).toBe(clip.audioBase64);
    return transcript();
  }});
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain(route==='vertex'?'aiplatform.googleapis.com':'generativelanguage.googleapis.com');
  expect(out.result).toMatchObject({provider:'gemini-audio',model:'gemini-3.5-flash-lite',text:mixed});
 });
 it('caches model misses and keeps the endpoint scope',async()=>{
   geminiKeyPool.reset();let misses=0;
   const fetchFn:typeof fetch=async u=>{
     if(String(u).includes('flash-lite')){misses++;return new Response(null,{status:404})}
     return transcript();
   };
   for(let n=0;n<2;n++){
     const r=await transcribeAudioViaCloudflare({...clip,env:cfg,fetchFn});
     expect(r.result?.model).toBe('gemini-3.8-flash');
   }
   expect(misses).toBe(1);
 });
 it('falls back with uz and rejects echoed Whisper prompts',async()=>{
  geminiKeyPool.reset();groqKeyPool.reset();
  let lang:unknown, prompt:unknown;
  const r=await transcribeAudioViaCloudflare({...clip,env:cfg,fetchFn:async(url,init)=>{
    if(String(url).includes('googleapis')) return new Response(null,{status:503});
    const form=init?.body as FormData;
    lang=form.get('language');prompt=form.get('prompt');
    return Response.json({text:UZBEK_STT_BIAS_PROMPT});
  }});
  expect(lang).toBe('uz');expect(prompt).not.toContain('Notepad');expect(r.result).toBeNull();
 });
 it('uses Gemini vision first with a real image part in the request shape',async()=>{
  geminiKeyPool.reset();
  const urls:string[]=[];
  const r=await dispatchMultiProviderChat({
    env:{...cfg,NVIDIA_NIM_API_KEY:'fixture'},breaker:new ProviderCircuitBreaker(),
    requestedModel:'skydive-auto',effectiveEffort:'off',hasImages:true,
    body:{deepdive:true,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/jpeg;base64,AAAA'}}]}]},
    fetchFn:async(url)=>{urls.push(String(url));return Response.json({choices:[{message:{content:'OK'}}]})},
  });
  expect(r.provider).toBe('gemini_free');expect(urls).toHaveLength(1);
  expect(r.upstreamModel).toBe('gemini-3.5-flash-lite');
 });
 it('rejects invalid Opus data for duration accounting',()=>{expect(opusSeconds(Buffer.from('OggS'))).toBeNull()});
});