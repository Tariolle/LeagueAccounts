import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import puppeteer from 'puppeteer-core'
const root=path.resolve(process.argv[2]||'target/web-demo')
const out=path.resolve(process.argv[3]||'target/teaser-plates')
await fs.mkdir(out,{recursive:true})
const types={'.html':'text/html','.js':'application/javascript','.wasm':'application/wasm','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.otf':'font/otf','.ttf':'font/ttf','.svg':'image/svg+xml'}
const server=http.createServer(async(req,res)=>{
  let rel=new URL(req.url,'http://127.0.0.1').pathname.slice(1)||'index.html'
  const f=path.resolve(root,rel);if(!f.startsWith(root+'/')){res.writeHead(404).end();return}
  try{const b=await fs.readFile(f);res.setHeader('content-type',types[path.extname(f)]||'application/octet-stream');res.end(b)}catch(e){res.writeHead(404).end()}
})
await new Promise(r=>server.listen(0,'127.0.0.1',r))
const browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN||'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu'],headless:true,defaultViewport:{width:1380,height:950,deviceScaleFactor:1}})
try {
 const page=await browser.newPage()
 page.on('pageerror',e=>console.warn(e))
 const errors=[]
 page.on('response',r=>{if(r.status()>=400)errors.push([r.status(),r.url()])})
 const origin='http://127.0.0.1:'+server.address().port
 await page.setRequestInterception(true)
 page.on('request',req=>req.url().startsWith(origin)?req.continue():req.abort())
 await page.goto(origin)
 await page.waitForFunction(()=>document.querySelector('#status').textContent.startsWith('WASM'))
 await new Promise(r=>setTimeout(r,600))
 const surface=await page.$('#surface')
 await surface.screenshot({path:out+'/grid.png'})
 const wait=()=>new Promise(r=>setTimeout(r,450))
 const shot=async(name)=>{await wait();await surface.screenshot({path:out+'/'+name+'.png'})}
 const click=async(x,y)=>{const b=await surface.boundingBox();await page.mouse.click(b.x+x,b.y+y)}
 const search=await page.$('input[aria-label*="Search"]')
 if(!search)throw Error('Missing search field')
 const crop=await surface.boundingBox()
 const detail=async(name)=>{await wait();await page.screenshot({path:out+'/'+name+'.png',clip:{x:crop.x,y:crop.y,width:680,height:440}})}
 await detail('search-empty')
 await search.type('H');await detail('search-h')
 await search.type('ex');await detail('search-hex')
 await search.type('tech');await detail('search-detail')
 await search.focus();await page.keyboard.down('Control');await page.keyboard.press('KeyA');await page.keyboard.up('Control');await page.keyboard.press('Backspace');await wait()
 await click(798,32);await shot('tft')
 await page.click('#mode-panel');await shot('panel')
 if(errors.length)throw Error(JSON.stringify(errors))
 console.log('Captured real browser demo frames:', await page.$eval('#status',e=>e.textContent))
} finally {await browser.close();server.close()}
