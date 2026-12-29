import {describe,expect,it,vi} from 'vitest';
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
 it('rotates at most 2 DeepDive Gemini keys on 429 and stops on 403',async()=>{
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
   expect(seen).toHaveLength(2);
   expect(out).toMatchObject({result:null,status:403});
 });
 it('does not rotate accounts when DeepDive Gemini is forbidden',async()=>{
  geminiKeyPool.reset();
  const k1='AQ.'+'k1'.repeat(16), k2='AQ.'+'k2'.repeat(16), k3='AQ.'+'k3'.repeat(16), k4='AIza'+'k4'.repeat(15);
  const seen:string[]=[];
  const out=await transcribeAudioViaGemini({
    ...clip,
    env:{GEMINI_API_KEYS:`${k1},${k2},${k3},${k4}`},
    fetchFn:async(_url,init)=>{
      const key=new Headers(init?.headers).get('x-goog-api-key')??'';
      seen.push(key);
      if(seen.length===1) return new Response('forbidden',{status:403});
      if(seen.length===2) return new Response('forbidden',{status:403});
      if(seen.length===3) return new Response('rate limit',{status:429});
      return transcript();
    },
  });
   expect(seen).toHaveLength(1);
   expect(out).toMatchObject({result:null,status:403});
 });
 it('injects spokenLanguages into Gemini auto-detect prompt and leaves Groq unlocked for multilingual speech',async()=>{
  geminiKeyPool.reset();groqKeyPool.reset();
  let geminiPrompt='';
  let groqLang:unknown='UNSET';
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
  expect(geminiPrompt).toContain('Auto-detect Uzbek');
  expect(geminiPrompt).toContain('Usual spoken languages in priority order: Uzbek (Latin or Cyrillic), Russian.');
  expect(groqLang).toBeNull();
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
 it('ranks cloudflare_ai -> groq_free -> gemini_free for DeepDive when all three are configured',async()=>{
  groqKeyPool.reset();geminiKeyPool.reset();
  const r=await dispatchMultiProviderChat({
    env:{...cfg,CLOUDFLARE_ACCOUNT_ID:'acc_test',CLOUDFLARE_API_TOKEN:'cf_test'},
    breaker:new ProviderCircuitBreaker(),
    requestedModel:'skydive-auto',
    effectiveEffort:'off',
    hasImages:true,
    body:{deepdive:true,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/jpeg;base64,AAAA'}}]}]},
    fetchFn:async(url)=>{
      expect(String(url)).toContain('api.cloudflare.com');
      return Response.json({choices:[{message:{content:'OK'},finish_reason:'stop'}]});
    },
  });
  expect(r.provider).toBe('cloudflare_ai');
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
 it('enables groq_free vision+tools for DeepDive and keeps cloudflare_ai ranked ahead of groq_free',async()=>{
  groqKeyPool.reset();
  const r=await dispatchMultiProviderChat({
    env:{GROQ_API_KEY:cfg.GROQ_API_KEY},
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
 it('falls back across cloudflare_ai models (gemma-4 -> llama-4-scout) on 503 during rapid DeepDive vision turns',async()=>{
  groqKeyPool.reset();geminiKeyPool.reset();
  const breaker=new ProviderCircuitBreaker();
  const calls:Array<{url:string;model:string;hasKwargs:boolean}>=[];
  const r=await dispatchMultiProviderChat({
    env:{...cfg,CLOUDFLARE_ACCOUNT_ID:'acc_test',CLOUDFLARE_API_TOKEN:'cf_test'},
    breaker,
    requestedModel:'skydive-auto',
    effectiveEffort:'off',
    hasImages:true,
    body:{deepdive:true,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/jpeg;base64,AAAA'}}]}]},
    fetchFn:async(url,init)=>{
      const body=JSON.parse(String(init?.body||'{}'));
      calls.push({url:String(url),model:body.model,hasKwargs:'chat_template_kwargs' in body});
      if(body.model==='@cf/google/gemma-4-26b-a4b-it'){
        return new Response('overloaded',{status:503});
      }
      return Response.json({choices:[{message:{content:'scout ok'},finish_reason:'stop'}]});
    },
  });
  expect(r.upstreamResp?.status).toBe(200);
  expect(r.provider).toBe('cloudflare_ai');
  expect(r.upstreamModel).toBe('@cf/meta/llama-4-scout-17b-16e-instruct');
  expect(r.failoverCount).toBe(1);
  expect(breaker.isOpen('cloudflare_ai')).toBe(false);
  expect(calls).toEqual([
    {
      url:'https://api.cloudflare.com/client/v4/accounts/acc_test/ai/v1/chat/completions',
      model:'@cf/google/gemma-4-26b-a4b-it',
      hasKwargs:true,
    },
    {
      url:'https://api.cloudflare.com/client/v4/accounts/acc_test/ai/v1/chat/completions',
      model:'@cf/meta/llama-4-scout-17b-16e-instruct',
      hasKwargs:false,
    },
  ]);
 });
 it('advances rapid DeepDive vision failover on 503/504/429 without blocking healthy providers',async()=>{
  groqKeyPool.reset();geminiKeyPool.reset();
  const breaker=new ProviderCircuitBreaker();
  const seen:Array<{host:string;model:string}>=[];
  const env={
    ...cfg,
    CLOUDFLARE_ACCOUNT_ID:'acc_test',
    CLOUDFLARE_API_TOKEN:'cf_test',
    ZAI_API_KEY:'zai_fixture',
    DEEPDIVE_ZAI_VERIFIED:'1',
    NVIDIA_NIM_API_KEY:'nvapi_fixture',
    OPENCODE_API_KEY:'oc_fixture',
  };
  const visionBody={deepdive:true,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/jpeg;base64,AAAA'}}]}]};

  const r1=await dispatchMultiProviderChat({
    env,breaker,requestedModel:'skydive-auto',effectiveEffort:'off',hasImages:true,body:visionBody,
    fetchFn:async(url,init)=>{
      const u=String(url);
      const parsed=JSON.parse(String(init?.body||'{}'));
      const model=u.includes('googleapis.com')?'gemini-3.5-flash-lite':String(parsed.model||'');
      seen.push({host:new URL(u).hostname,model});
      if(u.includes('api.cloudflare.com')){
        return new Response('cf fail',{status:model==='@cf/google/gemma-4-26b-a4b-it'?503:504});
      }
      if(u.includes('api.groq.com')){
        return new Response('rate limited',{status:429,headers:{'retry-after':'10'}});
      }
      return Response.json({candidates:[{content:{parts:[{text:'gemini ok'}]}}],usageMetadata:{promptTokenCount:1,candidatesTokenCount:1,totalTokenCount:2}});
    },
  });
  expect(r1.upstreamResp?.status).toBe(200);
  expect(r1.provider).toBe('gemini_free');
  expect(r1.upstreamModel).toBe('gemini-3.5-flash-lite');
  expect(r1.failoverCount).toBe(3);
  expect(seen).toEqual([
    {host:'api.cloudflare.com',model:'@cf/google/gemma-4-26b-a4b-it'},
    {host:'api.cloudflare.com',model:'@cf/meta/llama-4-scout-17b-16e-instruct'},
    {host:'api.groq.com',model:'qwen/qwen3.8-27b'},
    {host:'generativelanguage.googleapis.com',model:'gemini-3.5-flash-lite'},
  ]);
  expect(breaker.isOpen('groq_free')).toBe(true);
  expect(breaker.isOpen('cloudflare_ai')).toBe(false);
  expect(breaker.isOpen('gemini_free')).toBe(false);
  expect(breaker.isOpen('nvidia_nim')).toBe(false);

  // Fresh breaker: 429 on cloudflare_ai skips second CF model immediately and advances
  // through groq_free (503) -> gemini_free (504) -> zai_free (503) -> nvidia_nim (200).
  // opencode remains excluded on deepdive turns.
  groqKeyPool.reset();geminiKeyPool.reset();
  const breaker2=new ProviderCircuitBreaker();
  const seenHosts:string[]=[];
  const r2=await dispatchMultiProviderChat({
    env,breaker:breaker2,requestedModel:'skydive-auto',effectiveEffort:'off',hasImages:true,body:visionBody,
    fetchFn:async(url)=>{
      const u=String(url);
      const host=new URL(u).hostname;
      seenHosts.push(host);
      if(u.includes('api.cloudflare.com')) return new Response('cf 429',{status:429});
      if(u.includes('api.groq.com')) return new Response('groq 503',{status:503});
      if(u.includes('googleapis.com')) return new Response('gem 504',{status:504});
      if(u.includes('api.z.ai')) return new Response('zai 503',{status:503});
      return Response.json({choices:[{message:{content:'nim ok'},finish_reason:'stop'}]});
    },
  });
  expect(r2.upstreamResp?.status).toBe(200);
  expect(r2.provider).toBe('nvidia_nim');
  expect(seenHosts).toEqual([
    'api.cloudflare.com',
    'api.groq.com',
    'generativelanguage.googleapis.com',
    'api.z.ai',
    'integrate.api.nvidia.com',
  ]);
  expect(breaker2.isOpen('cloudflare_ai')).toBe(true);
  expect(breaker2.isOpen('groq_free')).toBe(false);
  expect(breaker2.isOpen('gemini_free')).toBe(false);
  expect(breaker2.isOpen('zai_free')).toBe(false);
  expect(breaker2.isOpen('nvidia_nim')).toBe(false);
 });
 it('uses 18s dispatch deadline and 6.5s per-attempt timeout on rapid DeepDive turns',async()=>{
  const timeouts:number[]=[];
  const realSetTimeout=globalThis.setTimeout;
  const timeoutSpy=vi.spyOn(globalThis,'setTimeout').mockImplementation(((fn:TimerHandler,ms?:number,...args:any[])=>{
    if(typeof ms==='number') timeouts.push(ms);
    return realSetTimeout(fn,ms,...args);
  }) as typeof setTimeout);
  let now=1_800_000_000_000;
  let calls=0;
  const nowSpy=vi.spyOn(Date,'now').mockImplementation(()=>now);
  try{
    const r=await dispatchMultiProviderChat({
      env:{CLOUDFLARE_ACCOUNT_ID:'acc_test',CLOUDFLARE_API_TOKEN:'cf_test'},
      breaker:new ProviderCircuitBreaker(),
      requestedModel:'skydive-auto',
      effectiveEffort:'off',
      hasImages:true,
      nowMs:now,
      body:{deepdive:true,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/jpeg;base64,AAAA'}}]}]},
      fetchFn:async()=>{
        calls++;
        if(calls===1){
          now+=16_000;
          return new Response('transient 503',{status:503});
        }
        return Response.json({choices:[{message:{content:'within 18s deadline'},finish_reason:'stop'}]});
      },
    });
    expect(r.upstreamResp?.status).toBe(200);
    expect(calls).toBe(2);
    expect(r.upstreamModel).toBe('@cf/meta/llama-4-scout-17b-16e-instruct');
    expect(timeouts).toContain(6500);
    expect(timeouts).toContain(2000);
  }finally{
    timeoutSpy.mockRestore();
    nowSpy.mockRestore();
  }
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
 it('bounds a slow Gemini request without sending the clip to a second account',async()=>{
   geminiKeyPool.reset();
   const k1='AQ.'+'slow'.repeat(8), k2='AIza'+'fast'.repeat(8);
   const started:string[]=[];
   let abortedSlow=false;
   const t0=Date.now();
   const out=await transcribeAudioViaGemini({
     ...clip,
     hintLang:'uz',
     spokenLanguages:['uz','en'],
    deadline:Date.now()+650,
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
   expect(started).toHaveLength(1);
   expect(abortedSlow).toBe(true);
   expect(elapsed).toBeGreaterThanOrEqual(500);
   expect(elapsed).toBeLessThan(3000);
   expect(out.result).toBeNull();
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