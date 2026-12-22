import {describe,expect,it} from 'vitest';
import {geminiKeyPool,groqKeyPool} from '../src/keyPool.js';
import {
  DEEPDIVE_FLASH,
  DEEPDIVE_STT_FLASH,
  openAiChatBodyToGeminiGenerateContent,
} from '../src/vertexExpress.js';
import {
  isLikelyWhisperHallucination,
  normalizeUzbekTranscript,
  transcribeAudioViaCloudflare,
  transcribeAudioViaGemini,
  UZBEK_STT_BIAS_PROMPT,
  opusSeconds,
} from '../src/voiceStt.js';
import {ProviderCircuitBreaker,dispatchMultiProviderChat} from '../src/upstreamRouter.js';

const cfg = {GEMINI_API_KEY:'AIza'+'fixture'.repeat(5), GROQ_API_KEY:'gsk_'+'fixture'.repeat(6)};
const clip = {audioBase64:'UklGRg==',format:'wav',hintLang:'auto',deepdive:true};
const mixed="Chrome’ni och, потом scroll down, лекин ёпма";
const transcript=()=>Response.json({candidates:[{content:{parts:[{thought:true,text:'ignored'},{text:mixed}]}}]});

describe('DeepDive routing with controlled HTTP',()=>{
 it.each(['studio','vertex'])('sends multilingual audio to %s gemini-3.5-flash-lite first with MINIMAL thinking and auto-detect prompt',async route=>{
  geminiKeyPool.reset();
  expect(DEEPDIVE_STT_FLASH).toEqual(['gemini-3.5-flash-lite','gemini-3.8-flash']);
  expect(DEEPDIVE_FLASH).toEqual(['gemini-3.5-flash-lite','gemini-3.8-flash']);
  const calls:string[]=[];
  const env=route==='vertex'?{...cfg,GEMINI_API_KEY:'AQ.'+'fixture'.repeat(7)}:cfg;
  const out=await transcribeAudioViaCloudflare({...clip,env,fetchFn:async(url,init)=>{
    calls.push(String(url));
    const body=JSON.parse(String(init?.body));
    const parts=body.contents[0].parts;
    expect(parts[0].text).not.toContain('Primary language hint: uz');
    expect(parts[0].text).toContain('Auto-detect Uzbek');
    expect(parts[0].text).toContain('code-switching');
    expect(parts[0].text).toContain('uz-UZ');
    expect(parts[0].text).toContain('NEVER substitute Turkish');
    expect(parts[0].text).toContain('Preserve app names');
    expect(parts[0].text).toContain('[noise]');
    expect(body.generationConfig).toEqual({temperature:0,thinkingConfig:{thinkingLevel:'MINIMAL'}});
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
     if(String(u).includes('gemini-3.5-flash-lite')){misses++;return new Response(null,{status:404})}
     return transcript();
   };
   for(let n=0;n<2;n++){
     const r=await transcribeAudioViaCloudflare({...clip,env:cfg,fetchFn});
     expect(r.result?.model).toBe('gemini-3.8-flash');
   }
   expect(misses).toBe(1);
 });
 it.each(['thinkingConfig','thinkingLevel'])('retries once on the same model/key when HTTP 400 mentions %s',async field=>{
   geminiKeyPool.reset();
   const calls:Array<{url:string;key:string|null;genCfg:any}>=[];
   const out=await transcribeAudioViaGemini({
     ...clip,
     env:cfg,
     fetchFn:async(url,init)=>{
       const body=JSON.parse(String(init?.body));
       const headers=new Headers(init?.headers);
       calls.push({url:String(url),key:headers.get('x-goog-api-key'),genCfg:body.generationConfig});
       if(calls.length===1){
         return new Response(JSON.stringify({error:{message:`Unknown field: ${field}`}}),{status:400});
       }
       return transcript();
     },
   });
   expect(out.result).toMatchObject({provider:'gemini-audio',model:'gemini-3.5-flash-lite',text:mixed});
   expect(calls).toHaveLength(2);
   expect(calls[0].url).toBe(calls[1].url);
   expect(calls[0].url).toContain('gemini-3.5-flash-lite');
   expect(calls[0].key).toBe(cfg.GEMINI_API_KEY);
   expect(calls[1].key).toBe(cfg.GEMINI_API_KEY);
   expect(calls[0].genCfg).toEqual({temperature:0,thinkingConfig:{thinkingLevel:'MINIMAL'}});
   expect(calls[1].genCfg).toEqual({temperature:0});
 });
 it('sets model-aware thinkingConfig in openAiChatBodyToGeminiGenerateContent (MINIMAL for lite, LOW for gemini-3.8-flash)',()=>{
   const base={messages:[{role:'user',content:'hi'}]};
   expect(openAiChatBodyToGeminiGenerateContent(base).generationConfig).toBeUndefined();
   expect(openAiChatBodyToGeminiGenerateContent({...base,reasoning_effort:'off'}).generationConfig).toEqual({
     thinkingConfig:{thinkingLevel:'MINIMAL'},
   });
   expect(openAiChatBodyToGeminiGenerateContent({...base,deepdive:true},{model:'gemini-3.5-flash-lite'}).generationConfig).toEqual({
     thinkingConfig:{thinkingLevel:'MINIMAL'},
   });
   expect(openAiChatBodyToGeminiGenerateContent({...base,deepdive:true},{model:'gemini-3.8-flash'}).generationConfig).toEqual({
     thinkingConfig:{thinkingLevel:'LOW'},
   });
 });
 it('normalizes Turkish diacritic leaks only for Uzbek words while keeping Cyrillic and English verbatim',()=>{
   expect(normalizeUzbekTranscript("Ğayrat, Şahar çoy içdı, İsh yaxşı — потом Chrome scroll down, Roblox", 'uz-UZ'))
     .toBe("G'ayrat, Shahar choy ichdi, Ish yaxshi — потом Chrome scroll down, Roblox");
   expect(normalizeUzbekTranscript("oğil, çiqiştı", 'auto')).toBe("og'il, chiqishti");
   expect(normalizeUzbekTranscript("Teşekkürler, потом", 'ru')).toBe("Teşekkürler, потом");
   // Mixed Cyrillic token stays untouched
   expect(normalizeUzbekTranscript("приветş", 'uz')).toBe("приветş");
 });
 it('rejects Turkish and Uzbek silence hallucinations across providers before diacritic rewriting',async()=>{
   const phrases=[
     'abone ol',
     'Abone olun!',
     'izlediğiniz için teşekkürler',
     'İZLEDİĞİNİZ İÇİN TEŞEKKÜRLER',
     'teşekkürler.',
     "obuna bo'ling",
     'Obuna bo‘ling',
     'obuna boling',
     "e'tiboringiz uchun rahmat",
     'etiboringiz uchun rahmat',
   ];
   for(const p of phrases){
     expect(isLikelyWhisperHallucination(p, 16_000)).toBe(true);
   }
   geminiKeyPool.reset();groqKeyPool.reset();
   const r=await transcribeAudioViaCloudflare({
     ...clip,
     env:{...cfg,CLOUDFLARE_ACCOUNT_ID:'acc_test',CLOUDFLARE_API_TOKEN:'cf_test'},
     fetchFn:async(url)=>{
       const u=String(url);
       if(u.includes('googleapis')){
         return Response.json({candidates:[{content:{parts:[{text:'izlediğiniz için teşekkürler'}]}}]})
       }
       if(u.includes('groq')){
         return Response.json({text:'Teşekkürler!'});
       }
       return Response.json({result:{text:"Obuna bo'ling"}});
     },
   });
   expect(r.result).toBeNull();
 });
 it('normalizes Turkish leaks in DeepDive Gemini, Groq, and Cloudflare transcripts',async()=>{
   geminiKeyPool.reset();groqKeyPool.reset();
   const leaked="Çiqiştı, потом Chrome’da";
   const fixed="Chiqishti, потом Chrome’da";
   const gem=await transcribeAudioViaCloudflare({...clip,env:cfg,fetchFn:async()=>Response.json({
     candidates:[{content:{parts:[{text:leaked}]}}],
   })});
   expect(gem.result?.text).toBe(fixed);
   const groq=await transcribeAudioViaCloudflare({...clip,env:{GROQ_API_KEY:cfg.GROQ_API_KEY},fetchFn:async()=>Response.json({text:leaked})});
   expect(groq.result?.text).toBe(fixed);
   const cf=await transcribeAudioViaCloudflare({...clip,env:{CLOUDFLARE_ACCOUNT_ID:'acc',CLOUDFLARE_API_TOKEN:'tok'},fetchFn:async()=>Response.json({result:{text:leaked}})});
   expect(cf.result?.text).toBe(fixed);
 });
 it('falls back without forcing uz on auto and rejects echoed Whisper prompts',async()=>{
  geminiKeyPool.reset();groqKeyPool.reset();
  let lang:unknown, prompt:unknown;
  const r=await transcribeAudioViaCloudflare({...clip,env:cfg,fetchFn:async(url,init)=>{
    if(String(url).includes('googleapis')) return new Response(null,{status:503});
    const form=init?.body as FormData;
    lang=form.get('language');prompt=form.get('prompt');
    return Response.json({text:UZBEK_STT_BIAS_PROMPT});
  }});
  expect(lang).toBeNull();expect(prompt).toBeNull();expect(r.result).toBeNull();
 });
 it('fails over DeepDive Gemini STT across >= 3 keys on 429/403',async()=>{
  geminiKeyPool.reset();
  const k1='AQ.'+'key1'.repeat(8), k2='AIza'+'key2'.repeat(8), k3='AIza'+'key3'.repeat(8);
  const seen:string[]=[];
  const out=await transcribeAudioViaGemini({
    ...clip,
    env:{GEMINI_API_KEYS:`${k1},${k2},${k3}`},
    fetchFn:async(_url,init)=>{
      const key=new Headers(init?.headers).get('x-goog-api-key')??'';
      seen.push(key);
      if(seen.length===1) return new Response('rate limit',{status:429});
      if(seen.length===2) return new Response('forbidden',{status:403});
      return transcript();
    },
  });
  expect(seen).toEqual([k1,k2,k3]);
  expect(out.result).toMatchObject({provider:'gemini-audio',model:'gemini-3.5-flash-lite',text:mixed});
 });
 it('fails over DeepDive Gemini STT across 4 keys (3 AQ. + 1 AIza) on 429/403/429',async()=>{
  geminiKeyPool.reset();
  const k1='AQ.'+'k1'.repeat(16), k2='AQ.'+'k2'.repeat(16), k3='AQ.'+'k3'.repeat(16), k4='AIza'+'k4'.repeat(15);
  const seen:string[]=[];
  const out=await transcribeAudioViaGemini({
    ...clip,
    env:{GEMINI_API_KEYS:`${k1},${k2},${k3},${k4}`},
    fetchFn:async(_url,init)=>{
      const key=new Headers(init?.headers).get('x-goog-api-key')??'';
      seen.push(key);
      if(seen.length===1) return new Response('rate limit',{status:429});
      if(seen.length===2) return new Response('forbidden',{status:403});
      if(seen.length===3) return new Response('rate limit',{status:429});
      return transcript();
    },
  });
  expect(seen).toEqual([k1,k2,k3,k4]);
  expect(out.result).toMatchObject({provider:'gemini-audio',model:'gemini-3.5-flash-lite',text:mixed});
 });
 it('injects spokenLanguages into Gemini prompt and sends primary hintLang to Groq fallback',async()=>{
  geminiKeyPool.reset();groqKeyPool.reset();
  let geminiPrompt='';
  let groqLang:unknown=null;
  const out=await transcribeAudioViaCloudflare({
    ...clip,
    hintLang:'uz',
    spokenLanguages:['uz','ru'],
    env:cfg,
    fetchFn:async(url,init)=>{
      if(String(url).includes('googleapis')){
        const body=JSON.parse(String(init?.body));
        geminiPrompt=String(body.contents?.[0]?.parts?.[0]?.text??'');
        return new Response('unavailable',{status:503});
      }
      const form=init?.body as FormData;
      groqLang=form.get('language');
      return Response.json({text:"Chrome'ni och"});
    },
  });
  expect(geminiPrompt).toContain('Usual spoken languages in priority order: Uzbek (Latin or Cyrillic), Russian.');
  expect(groqLang).toBe('uz');
  expect(out.result).toMatchObject({provider:'groq-whisper',text:"Chrome'ni och"});
 });
 it('uses Gemini native generateContent with MINIMAL thinking and retries 400 without thinkingConfig',async()=>{
  geminiKeyPool.reset();
  const calls:Array<{url:string;genCfg:any}>=[];
  const r=await dispatchMultiProviderChat({
    env:{GEMINI_API_KEY:cfg.GEMINI_API_KEY,NVIDIA_NIM_API_KEY:'fixture'},breaker:new ProviderCircuitBreaker(),
    requestedModel:'skydive-auto',effectiveEffort:'off',hasImages:true,
    body:{deepdive:true,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/jpeg;base64,AAAA'}}]}]},
    fetchFn:async(url,init)=>{
      const body=JSON.parse(String(init?.body));
      calls.push({url:String(url),genCfg:body.generationConfig});
      if(calls.length===1){
        return new Response(JSON.stringify({error:{message:'Unknown field: thinkingConfig'}}),{status:400});
      }
      return Response.json({candidates:[{content:{parts:[{text:'OK'}]}}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:2,totalTokenCount:12}});
    },
  });
  expect(r.provider).toBe('gemini_free');
  expect(r.upstreamModel).toBe('gemini-3.5-flash-lite');
  expect(calls).toHaveLength(2);
  expect(calls[0].url).toContain('generativelanguage.googleapis.com');
  expect(calls[0].url).toContain('gemini-3.5-flash-lite:generateContent');
  expect(calls[0].genCfg).toEqual({thinkingConfig:{thinkingLevel:'MINIMAL'}});
  expect(calls[1].genCfg).toBeUndefined();
  const data=await r.upstreamResp?.json();
  expect(data?.choices?.[0]?.message?.content).toBe('OK');
 });
 it('ranks groq_free -> cloudflare_ai -> gemini_free for DeepDive when all three are configured',async()=>{
  groqKeyPool.reset();geminiKeyPool.reset();
  const r=await dispatchMultiProviderChat({
    env:{...cfg,CLOUDFLARE_ACCOUNT_ID:'acc_test',CLOUDFLARE_API_TOKEN:'cf_test'},
    breaker:new ProviderCircuitBreaker(),
    requestedModel:'skydive-auto',
    effectiveEffort:'off',
    hasImages:true,
    body:{deepdive:true,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/jpeg;base64,AAAA'}}]}]},
    fetchFn:async(url)=>{
      expect(String(url)).toContain('api.groq.com');
      return Response.json({choices:[{message:{content:'OK'},finish_reason:'stop'}]});
    },
  });
  expect(r.provider).toBe('groq_free');
 });
 it('disables hidden thinking on Cloudflare Workers AI gemma-4 for DeepDive and retries cleanly on 400',async()=>{
  const calls:Array<{model:string;kwargs:any}>=[];
  const r=await dispatchMultiProviderChat({
    env:{CLOUDFLARE_ACCOUNT_ID:'acc_test',CLOUDFLARE_API_TOKEN:'cf_test'},
    breaker:new ProviderCircuitBreaker(),
    requestedModel:'skydive-auto',
    effectiveEffort:'off',
    hasImages:true,
    body:{deepdive:true,messages:[{role:'user',content:'2+2'}]},
    fetchFn:async(_url,init)=>{
      const body=JSON.parse(String(init?.body));
      calls.push({model:body.model,kwargs:body.chat_template_kwargs});
      if(calls.length===1){
        return new Response(JSON.stringify({error:{message:'Unsupported field: chat_template_kwargs'}}),{status:400});
      }
      return Response.json({choices:[{message:{content:'4'},finish_reason:'stop'}]});
    },
  });
  expect(r.provider).toBe('cloudflare_ai');
  expect(r.upstreamModel).toBe('@cf/google/gemma-4-26b-a4b-it');
  expect(calls).toEqual([
    {model:'@cf/google/gemma-4-26b-a4b-it',kwargs:{enable_thinking:false}},
    {model:'@cf/google/gemma-4-26b-a4b-it',kwargs:undefined},
  ]);
 });
 it('records gemini_free 404 health when both DeepDive Flash routes are missing in cache',async()=>{
  geminiKeyPool.reset();
  const breaker=new ProviderCircuitBreaker();
  const mockFetch:typeof fetch=async u=>{
    if(String(u).includes('googleapis.com')) return new Response('not found',{status:404});
    return Response.json({choices:[{message:{content:'4'},finish_reason:'stop'}]});
  };
  for(let i=0;i<2;i++){
    const r=await dispatchMultiProviderChat({
      env:{GEMINI_API_KEY:cfg.GEMINI_API_KEY},
      breaker,
      requestedModel:'skydive-auto',
      effectiveEffort:'off',
      hasImages:true,
      body:{deepdive:true,messages:[{role:'user',content:'2+2'}]},
      fetchFn:mockFetch,
    });
    if(i===0) expect(r.provider).toBe('gemini_free');
  }
  const gemHealth=breaker.getHealthReport({GEMINI_API_KEY:cfg.GEMINI_API_KEY}).find(p=>p.provider==='gemini_free');
  expect(gemHealth?.last_status).toBe(404);
  expect(gemHealth?.fail_count).toBeGreaterThanOrEqual(1);
 });
 it('enables groq_free vision+tools for DeepDive and ranks it ahead of cloudflare_ai',async()=>{
  groqKeyPool.reset();
  const r=await dispatchMultiProviderChat({
    env:{GROQ_API_KEY:cfg.GROQ_API_KEY,CLOUDFLARE_ACCOUNT_ID:'acc_test',CLOUDFLARE_API_TOKEN:'cf_test'},
    breaker:new ProviderCircuitBreaker(),
    requestedModel:'skydive-auto',
    effectiveEffort:'off',
    hasImages:true,
    body:{deepdive:true,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/jpeg;base64,AAAA'}}]}]},
    fetchFn:async(url)=>{
      expect(String(url)).toContain('api.groq.com');
      return Response.json({choices:[{message:{content:'OK'},finish_reason:'stop'}]});
    },
  });
  expect(r.provider).toBe('groq_free');
  expect(r.upstreamModel).toBe('qwen/qwen3.8-27b');
 });
 it('does not commit rapid/off stream on reasoning-only deltas before visible content or tool call',async()=>{
  const enc=new TextEncoder();
  const r=await dispatchMultiProviderChat({
    env:{CLOUDFLARE_ACCOUNT_ID:'acc_test',CLOUDFLARE_API_TOKEN:'cf_test'},
    breaker:new ProviderCircuitBreaker(),
    requestedModel:'skydive-auto',
    effectiveEffort:'off',
    hasImages:true,
    firstOutputTimeoutMs:250,
    body:{deepdive:true,stream:true,messages:[{role:'user',content:'hi'}]},
    fetchFn:async()=>{
      const stream=new ReadableStream<Uint8Array>({
        start(c){
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"reasoning_content":"still thinking"}}]}\n\n'));
          c.enqueue(enc.encode('data: [DONE]\n\n'));
          c.close();
        },
      });
      return new Response(stream,{headers:{'Content-Type':'text/event-stream'}});
    },
  });
  expect(r.upstreamResp?.ok).toBe(false);
 });
 it('aborts hung mid-stream SSE reads after streamIdleTimeoutMs',async()=>{
  const enc=new TextEncoder();
  const r=await dispatchMultiProviderChat({
    env:{CLOUDFLARE_ACCOUNT_ID:'acc_test',CLOUDFLARE_API_TOKEN:'cf_test'},
    breaker:new ProviderCircuitBreaker(),
    requestedModel:'skydive-auto',
    effectiveEffort:'off',
    hasImages:true,
    firstOutputTimeoutMs:500,
    streamIdleTimeoutMs:60,
    body:{deepdive:true,stream:true,messages:[{role:'user',content:'hi'}]},
    fetchFn:async()=>{
      const stream=new ReadableStream<Uint8Array>({
        start(c){
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'));
          // Intentionally never enqueue another chunk or close stream.
        },
      });
      return new Response(stream,{headers:{'Content-Type':'text/event-stream'}});
    },
  });
  expect(r.upstreamResp?.ok).toBe(true);
  const reader=r.upstreamResp!.body!.getReader();
  const first=await reader.read();
  expect(first.done).toBe(false);
  await expect(reader.read()).rejects.toThrow(/AI stream idle timed out/i);
 });
 it('hedges slow Gemini STT keys so a hanging key does not stall Uzbek transcription',async()=>{
   geminiKeyPool.reset();
   const k1='AQ.'+'slow'.repeat(8), k2='AIza'+'fast'.repeat(8);
   const started:string[]=[];
   let abortedSlow=false;
   const t0=Date.now();
   const out=await transcribeAudioViaGemini({
     ...clip,
     hintLang:'uz',
     spokenLanguages:['uz','en'],
     deadline:Date.now()+5500,
     env:{GEMINI_API_KEYS:`${k1},${k2}`},
     fetchFn:async(_url,init)=>{
       const key=new Headers(init?.headers).get('x-goog-api-key')??'';
       started.push(key);
       if(key===k1){
         return await new Promise<Response>((_resolve,reject)=>{
           init?.signal?.addEventListener('abort',()=>{
             abortedSlow=true;
             reject(new DOMException('aborted','AbortError'));
           },{once:true});
         });
       }
       await new Promise(r=>setTimeout(r,20));
       return Response.json({candidates:[{content:{parts:[{text:'Ey DeepDive, Telegramni ochvor.'}]}}]});
     },
   });
   const elapsed=Date.now()-t0;
   expect(started).toEqual([k1,k2]);
   expect(abortedSlow).toBe(true);
   expect(elapsed).toBeGreaterThanOrEqual(1700);
   expect(elapsed).toBeLessThan(3000);
   expect(out.result).toMatchObject({provider:'gemini-audio',model:'gemini-3.5-flash-lite',text:'Ey DeepDive, Telegramni ochvor.'});
 });
 it('rejects wrong-script Groq Whisper output when Uzbek is requested',async()=>{
   geminiKeyPool.reset();groqKeyPool.reset();
   const out=await transcribeAudioViaCloudflare({
     ...clip,
     hintLang:'uz',
     spokenLanguages:['uz'],
     env:{GROQ_API_KEY:cfg.GROQ_API_KEY},
     fetchFn:async()=>Response.json({text:'ای جیب دایو تیلگرام ماجور'}),
   });
   expect(out.result).toBeNull();
 });
 it('routes pure EN/RU DeepDive speech to Groq first to preserve Gemini RPM for Uzbek',async()=>{
   geminiKeyPool.reset();groqKeyPool.reset();
   const seen:string[]=[];
   const out=await transcribeAudioViaCloudflare({
     ...clip,
     hintLang:'en',
     spokenLanguages:['en'],
     env:cfg,
     fetchFn:async(url)=>{
       seen.push(String(url));
       return Response.json({text:'Open Roblox'});
     },
   });
   expect(seen).toHaveLength(1);
   expect(seen[0]).toContain('api.groq.com');
   expect(out.result).toMatchObject({provider:'groq-whisper',text:'Open Roblox'});
 });
 it('rejects invalid Opus data for duration accounting',()=>{expect(opusSeconds(Buffer.from('OggS'))).toBeNull()});
});