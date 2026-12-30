// Render the actual React mark at each shell scale. ICO entries are RGBA PNGs.
import { buildSync } from 'esbuild';
import { chromium } from 'playwright';
import { writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const app = fileURLToPath(new URL('../apps/desktop/',import.meta.url));
const {outputFiles} = buildSync({
  entryPoints:[join(app,'src/components/SkydiveEmblem.tsx')],
  bundle:true, platform:'node', format:'cjs', external:['react'], write:false,
});
const component = {exports:{}};
new Function('require', 'module', outputFiles[0].text)(createRequire(import.meta.url),component);
const browser = await chromium.launch({headless:true,
  ...(!existsSync(chromium.executablePath()) && process.platform==='win32' ? {channel:'chrome'} : {})});
try {
  const page=await browser.newPage({viewport:{width:256,height:256}});
  const sizes=[16,20,24,32,40,48,64,96,128,256];
  const entries=Buffer.alloc(6+16*sizes.length);
  entries.writeUInt16LE(1,2);
  entries.writeUInt16LE(sizes.length,4);
  const pngs=[];
  let offset=entries.length;
  for(const [i,size] of sizes.entries()){
    const svg=renderToStaticMarkup(React.createElement(component.exports.DeepDiveEmblem,{size,active:true}));
    await page.setContent('<style>body{margin:0}svg{display:block}</style>'+svg);
    const png=await page.screenshot({clip:{x:0,y:0,width:size,height:size},omitBackground:true});
    if(png.readUInt32BE(16)!==size || png.readUInt32BE(20)!==size || png[25]!==6) throw Error('Expected square RGBA icon');
    const p=6+i*16;
    entries[p]=entries[p+1]=size%256;
    entries.writeUInt16LE(1,p+4);
    entries.writeUInt16LE(32,p+6);
    entries.writeUInt32LE(png.length,p+8);
    entries.writeUInt32LE(offset,p+12);
    offset+=png.length;
    pngs.push(png);
  }
  const icons=join(app,'src-tauri/icons');
  writeFileSync(join(icons,'deepdive.ico'),Buffer.concat([entries,...pngs]));
  writeFileSync(join(icons,'deepdive.png'),pngs.at(-1));
  console.log('DeepDive ICO',sizes.join(','),'bytes',offset);
}finally{ await browser.close(); }
