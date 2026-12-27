/* global __dirname, process, URL, console, document, window, Node, Buffer, fetch, MutationObserver */
// Synthetic Gallery interaction; no real provider, user files or display.
const assert=require('node:assert/strict'),fs=require('node:fs'),http=require('node:http'),os=require('node:os'),path=require('node:path');
const {createRequire}=require('node:module'),{pathToFileURL}=require('node:url'),{randomUUID}=require('node:crypto');
const {chromium,expect}=require('@playwright/test');
const {galleryPageRequest,projectPermanentGallery}=require('../server/domain/permanentGallery.js');
const client=path.resolve(__dirname,'../client'),clientRequire=createRequire(path.join(client,'package.json'));
const localId='00000000-0000-4000-8000-000000000101',googleId='synthetic-google-'+ 'x'.repeat(300);
const shared='/api/google-photos/media/'+googleId+'?w=2560&h=1440';
const comparisonProbe=['compare','compare-missing','compare-redirect','compare-large','compare-hold','compare-unsupported','compare-cors','review-focus','saved-preview','saved-scores'].includes(process.env.LUMINA_LINK_RACE_PROBE);
const savedPreviewProbe=process.env.LUMINA_LINK_RACE_PROBE==='saved-preview';
const savedScoreProbe=process.env.LUMINA_LINK_RACE_PROBE==='saved-scores';
let localUrl=shared;
const localPng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNw6TjzHwAFRAKYH64YhwAAAABJRU5ErkJggg==','base64');
const collections={A:[{url:localUrl,title:'Local fixture',loved:true,localReferenceId:localId}]};
const googlePhotos=[{id:googleId,url:shared,title:'Google fixture',source:'google_photos',loved:true}];
const hex=letter=>letter.repeat(64);
let restartRequired=false, holdRestart=false, releaseRestart=null, prepared=false, links=[], requests=[], saveCount=0, deleteCount=0, loseAcknowledgement=false, loseUnlinkAcknowledgement=false, losePrepareAcknowledgement=false, mismatchPreview=false, sourceStatus='needs-review', failStatus=false, failList=false, holdList=false, releaseList=null, revision=null;
const savedAttempts=new Map();
let holdSavedReview=false,releaseSavedReview=null,savedReviewChanged=false;
let holdGallery=false,releaseGallery=null,failGallery=false;
const heldSavedReviews=[],heldSavedScores=[];
let holdSavedScore=false,savedScoreChanged=false,localScore={state:'scored',value:8},googleScore={state:'unrated',value:null};
if(savedPreviewProbe || savedScoreProbe) {revision=randomUUID();links=[{id:'00000000-0000-4000-8000-000000000202',local:{source:'local',id:localId},google:{source:'google',id:googleId}}];}
let loseDuplicateAcknowledgement=process.env.LUMINA_LINK_RACE_PROBE==='duplicate-retry';
let vite,browser,dir,imageServer,imageOrigin,holdStatus=false,releaseStatus=null,holdPreview=false,releasePreview=null,releaseLocal=null,localImageRequests=0,redirectTargetHits=0,failGoogleThumbnail=process.env.LUMINA_LINK_RACE_PROBE==='compare-missing';
const localFetches=[],localResponses=[];
(async()=>{
 try {
  dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-link-ui-'));
  const component=path.join(client,'src/components/remote/PermanentGallery.jsx');
  const stateModule=path.join(client,'src/state/permanentGallery.js');
  fs.writeFileSync(path.join(dir,'index.html'),'<div id="root"></div><script type="module" src="/fixture.jsx"></script>');
  fs.writeFileSync(path.join(dir,'fixture.jsx'),`import React,{useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
globalThis.__fixtureFlushSync=flushSync;
import PermanentGallery from '/@fs/${component}';
import {emptyPhotoLinkSession} from '/@fs/${stateModule}';
function Fixture(){const comments=useState([]),curation=useState([]),recovery=useState(null),pending=useRef(false),links=useState(emptyPhotoLinkSession),linkPending=useRef(false),[show,setShow]=useState(true);
return <><button onClick={()=>setShow(!show)}>Toggle Gallery fixture</button>{show && <PermanentGallery commentSession={comments} curationSession={curation} recoverySession={recovery} recoveryPending={pending} linkSession={links} linkPending={linkPending} selectedCategories={[]} fallbackCategory="A"/>}</>;}
createRoot(document.getElementById('root')).render(<Fixture/>);`);
  const viteModule=await import(pathToFileURL(path.join(path.dirname(clientRequire.resolve('vite/package.json')),'dist/node/index.js')));
  const react=(await import(pathToFileURL(path.join(path.dirname(clientRequire.resolve('@vitejs/plugin-react')),'index.js')))).default;
  const reactDir=path.dirname(clientRequire.resolve('react/package.json')),domDir=path.dirname(clientRequire.resolve('react-dom/package.json'));
  vite=await viteModule.createServer({configFile:false,root:dir,cacheDir:path.join(dir,'.vite'),plugins:[react()],logLevel:'error',
    resolve:{alias:[{find:/^react$/,replacement:path.join(reactDir,'index.js')},
      {find:/^react\/jsx-runtime$/,replacement:path.join(reactDir,'jsx-runtime.js')},
      {find:/^react\/jsx-dev-runtime$/,replacement:path.join(reactDir,'jsx-dev-runtime.js')},
      {find:/^react-dom\/client$/,replacement:path.join(domDir,'client.js')},
      {find:/^react-dom$/,replacement:path.join(domDir,'index.js')}]},
    server:{host:'127.0.0.1',port:0,strictPort:true,fs:{allow:[dir,client,path.dirname(reactDir)]}}});
  await vite.listen();const origin='http://127.0.0.1:'+vite.httpServer.address().port;
  if(comparisonProbe && process.env.LUMINA_LINK_RACE_PROBE!=='compare-unsupported') {
    imageServer=http.createServer((req,res)=>{
      if(req.url==='/redirect-target') {
        redirectTargetHits++;res.writeHead(200,{'Access-Control-Allow-Origin':origin,'Content-Type':'image/png'});res.end(localPng);return;
      }
      localImageRequests++;
      const isFetch=req.headers['sec-fetch-dest']==='empty';
      if(isFetch) localFetches.push({hasCookie:Boolean(req.headers.cookie),hasAuthorization:Boolean(req.headers.authorization)});
      const headers={'Cache-Control':'no-store','Content-Type':'image/png',
        ...(!(isFetch && process.env.LUMINA_LINK_RACE_PROBE==='compare-cors')
          ? {'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Credentials':'true'} : {})};
      if(isFetch && process.env.LUMINA_LINK_RACE_PROBE==='compare-hold') {
        releaseLocal=()=>{if(!res.destroyed && !res.writableEnded){res.writeHead(200,headers);res.end(localPng);}};return;
      }
      if(isFetch && process.env.LUMINA_LINK_RACE_PROBE==='compare-redirect') {
        res.writeHead(302,{...headers,Location:imageOrigin+'/redirect-target'});res.end();return;
      }
      res.writeHead(200,headers);
      if(isFetch && process.env.LUMINA_LINK_RACE_PROBE==='compare-large') {res.write(Buffer.alloc(2*1024*1024+1));res.end();}
      else res.end(localPng);
    });
    await new Promise(resolve=>imageServer.listen(0,'127.0.0.1',resolve));
    imageOrigin='http://127.0.0.1:'+imageServer.address().port;
    localUrl=imageOrigin+'/local.png';collections.A[0].url=localUrl;
  }
  const executablePath=process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium-browser')?'/usr/bin/chromium-browser':undefined);
  browser=await chromium.launch({...(executablePath?{executablePath}:{}),headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
  const width=Number(process.env.LUMINA_LINK_TEST_WIDTH || 375);
  assert.ok([320,375].includes(width));
  const context=await browser.newContext({viewport:{width,height:850}});
  await context.route('**/*',route=>{
    const target=new URL(route.request().url());
    return target.origin===origin || target.origin===imageOrigin ? route.continue() : route.abort();
  });
  if(imageOrigin) await context.addCookies([{name:'preview-canary',value:'fixture-only',url:imageOrigin}]);
  await context.route('**/api/**',async route=>{
    const req=route.request(),url=new URL(req.url());
    if (url.origin!==origin) {await route.abort();return;}
    const method=req.method(),body=method==='POST'||method==='DELETE'?req.postDataJSON():null;
    if (!url.pathname.startsWith('/api/')) {await route.continue();return;}
    requests.push({path:url.pathname,method,body});let result,status=200;
    if(url.pathname==='/api/admin/permanent-gallery') {
      if(holdGallery){holdGallery=false;await new Promise(resolve=>{releaseGallery=resolve;});releaseGallery=null;}
      if(failGallery){status=503;result={error:'Synthetic gallery unavailable'};}
      else {const query=galleryPageRequest(Object.fromEntries(url.searchParams));result=projectPermanentGallery({...query,collections,googlePhotos});}
    } else if(url.pathname.startsWith('/api/google-photos/')) {
      if(failGoogleThumbnail && url.pathname.startsWith('/api/google-photos/thumbnail/')) {
        await route.fulfill({status:404,contentType:'text/plain',body:'Synthetic thumbnail unavailable'});return;
      }
      await route.fulfill({status:200,...(comparisonProbe?{headers:{'Cache-Control':'no-store'}}:{}),contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'});return;
    } else if(url.pathname==='/api/admin/manual-feeds/prepare-local-selection') {
      if(restartRequired) {
        if(holdRestart){holdRestart=false;await new Promise(resolve=>{releaseRestart=resolve;});releaseRestart=null;}
        await route.fulfill({status:503,contentType:'application/json',headers:{'X-Lumina-Local-Reference':'restart-required'},
          body:JSON.stringify({code:'local-reference-restart-required',error:'PRIVATE-INTERNAL-DETAIL'})});return;
      }
      if(body.existingOnly && !prepared){status=409;result={error:'No existing reference'};}
      else {
        if(!body.existingOnly)prepared=true;
        if(!body.existingOnly && losePrepareAcknowledgement){losePrepareAcknowledgement=false;await route.abort('failed');return;}
        result={capability:'local-selection-v1',reference:{source:'local',id:localId},sourceExpected:hex('a')};
      }
    } else if(url.pathname==='/api/admin/manual-feeds/resolve-google-selection') result={capability:'google-selection-v1',members:[{source:'google',id:googleId}]};
    else if(url.pathname==='/api/admin/photo-links/preview') {
      if(holdPreview){holdPreview=false;await new Promise(resolve=>{releasePreview=resolve;});releasePreview=null;}
      result={capability:'photo-link-preview-v1',status:'ready',revision,localExpected:hex(mismatchPreview?'d':'a'),googleExpected:hex('b'),sourcePairFingerprint:hex('c'),descriptions:{local:{title:'Local fixture',pool:'A'},google:{title:'Google fixture'}}};
    }
    else if(url.pathname==='/api/admin/photo-links' && method==='GET') {
      if(holdList){holdList=false;await new Promise(resolve=>{releaseList=resolve;});releaseList=null;}
      if(failList){status=503;result={error:'Synthetic list unavailable'};}
      else result={capability:'photo-links-v1',revision,links};
    }
    else if(url.pathname==='/api/admin/photo-links' && method==='POST') {
      saveCount++;const existing=links.find(item=>item.id===body.link.id);
      if(existing) {
        assert.deepEqual(body,savedAttempts.get(body.link.id),'retry uses the identical request');
        result={capability:'photo-link-save-v1',id:body.link.id,status:'existing',revision};
      } else {
        assert.equal(body.expected,revision,'new link uses the reviewed revision');
        const duplicate=['duplicate','duplicate-retry'].includes(process.env.LUMINA_LINK_RACE_PROBE) && links.some(item=>
          item.local.id===body.link.local.id && item.google.id===body.link.google.id);
        if(duplicate) {
          if(loseDuplicateAcknowledgement){loseDuplicateAcknowledgement=false;await route.abort('failed');return;}
          status=409;result={code:'duplicate',error:'SYNTHETIC-PRIVATE-ERROR'};
        }
        else {
          links=[...links,{id:body.link.id,local:body.link.local,google:body.link.google}];savedAttempts.set(body.link.id,body);
          revision=randomUUID();
          if(loseAcknowledgement){loseAcknowledgement=false;await route.abort('failed');return;}
          status=201;result={capability:'photo-link-save-v1',id:body.link.id,status:'created',revision};
        }
      }
    } else if(url.pathname.startsWith('/api/admin/photo-links/') && url.pathname.endsWith('/review') && method==='POST') {
      if(holdSavedReview){holdSavedReview=false;await new Promise(resolve=>{releaseSavedReview=resolve;heldSavedReviews.push(resolve);});releaseSavedReview=null;}
      const id=url.pathname.split('/').at(-2),item=links.find(link=>link.id===id);
      if(!item || body.expected!==revision || savedReviewChanged){status=409;result={code:'source-changed',error:'PRIVATE-SYNTHETIC-ERROR'};}
      else result={capability:'photo-link-saved-review-v1',id,status:'ready',
        descriptions:{local:{title:'Local fixture',pool:'A'},google:{title:'Google fixture'}},previews:{local:localUrl,google:shared}};
    } else if(url.pathname.startsWith('/api/admin/photo-links/') && url.pathname.endsWith('/compare-scores') && method==='POST') {
      if(holdSavedScore){holdSavedScore=false;await new Promise(resolve=>{heldSavedScores.push(resolve);});}
      const id=url.pathname.split('/').at(-2),item=links.find(link=>link.id===id);
      if(!item || body.expected!==revision || savedScoreChanged){status=409;result={code:'source-changed',error:'PRIVATE-SYNTHETIC-ERROR'};}
      else result={capability:'photo-link-scores-v1',id,status:'ready',
        descriptions:{local:{title:'Local fixture',pool:'A'},google:{title:'Google fixture'}},
        scores:{local:localScore,google:googleScore}};
    } else if(url.pathname.startsWith('/api/admin/photo-links/') && url.pathname.endsWith('/status') && method==='GET') {
      if(holdStatus){holdStatus=false;await new Promise(resolve=>{releaseStatus=resolve;});releaseStatus=null;}
      if(failStatus){status=503;result={error:'Synthetic source status unavailable'};}
      else {
        const id=url.pathname.split('/').at(-2),item=links.find(link=>link.id===id);assert.ok(item);
        const descriptions=sourceStatus==='observed' ? {local:{title:item.local.id===localId?'Local fixture':'Other local',pool:'A'},
          google:{title:item.local.id===localId?'Google fixture':'Other Google'}} : null;
        result={capability:'photo-link-status-v1',id,status:sourceStatus,descriptions};
      }
    } else if(url.pathname.startsWith('/api/admin/photo-links/') && method==='DELETE') {
      const id=url.pathname.split('/').pop();deleteCount++;assert.equal(body.expected,revision);
      assert.ok(links.some(link=>link.id===id));links=links.filter(link=>link.id!==id);revision=randomUUID();
      if(loseUnlinkAcknowledgement){loseUnlinkAcknowledgement=false;await route.abort('failed');return;}
      result={capability:'photo-link-remove-v1',id:url.pathname.split('/').pop(),status:'removed',revision};
    } else {status=503;result={error:'Synthetic endpoint unavailable'};}
    await route.fulfill({status,contentType:'application/json',body:JSON.stringify(result)});
  });
  const page=await context.newPage(), errors=[], duplicateKeyWarnings=[], thumbnailAttempts=[];
  page.on('request',request=>{if(request.url().startsWith(origin+'/api/google-photos/thumbnail/'))thumbnailAttempts.push(request.url());});
  if(comparisonProbe) await page.addInitScript(({source})=>{
    const created=URL.createObjectURL.bind(URL),revoked=URL.revokeObjectURL.bind(URL),originalFetch=globalThis.fetch;
    globalThis.__previewObjects={created:[],revoked:[],aborts:0,localFetchAttempts:0,fetchAttempts:[],ignoreSavedReviewAbort:false,lateSavedReviewResponses:0,ignoreSavedScoreAbort:false,lateSavedScoreResponses:0};
    URL.createObjectURL=value=>{const url=created(value);globalThis.__previewObjects.created.push(url);return url;};
    URL.revokeObjectURL=url=>{globalThis.__previewObjects.revoked.push(url);return revoked(url);};
    globalThis.fetch=(input,options)=>{
      let target=typeof input==='string' ? input : input?.url ?? String(input);
      try {target=new URL(target,globalThis.location.href).href;} catch {target=String(target);}
      globalThis.__previewObjects.fetchAttempts.push(target);
      if(input===source) {
        globalThis.__previewObjects.localFetchAttempts++;
        if(options?.signal) options.signal.addEventListener('abort',()=>{globalThis.__previewObjects.aborts++;},{once:true});
      }
      if(globalThis.__previewObjects.ignoreSavedReviewAbort && target.endsWith('/review')) {
        const unabortable={...options};delete unabortable.signal;
        return originalFetch(input,unabortable).then(response=>{
          const read=response.json.bind(response);
          response.json=async()=>{const data=await read();globalThis.__previewObjects.lateSavedReviewResponses++;return data;};
          return response;
        });
      }
      if(globalThis.__previewObjects.ignoreSavedScoreAbort && target.endsWith('/compare-scores')) {
        const unabortable={...options};delete unabortable.signal;
        return originalFetch(input,unabortable).then(response=>{
          const read=response.json.bind(response);
          response.json=async()=>{const data=await read();globalThis.__previewObjects.lateSavedScoreResponses++;return data;};
          return response;
        });
      }
      return originalFetch(input,options);
    };
  },{source:localUrl});
  if(process.env.LUMINA_LINK_RACE_PROBE==='filter-focus') await page.addInitScript(()=>{
    const original=globalThis.fetch;globalThis.__galleryIgnoreAbort=false;globalThis.__galleryBodies=[];
    globalThis.fetch=(input,options)=>{
      const url=new URL(typeof input==='string' ? input : input.url,globalThis.location.href);
      const gallery=url.pathname==='/api/admin/permanent-gallery';
      const next=gallery && globalThis.__galleryIgnoreAbort ? {...options,signal:undefined} : options;
      return original(input,next).then(response=>{
        if(gallery){const read=response.json.bind(response);response.json=async()=>{const body=await read();globalThis.__galleryBodies.push(url.searchParams.get('score'));return body;};}
        return response;
      });
    };
  });
  if(process.env.LUMINA_LINK_WITHOUT_RANDOM_UUID==='1')
    await page.addInitScript(()=>Object.defineProperty(globalThis.crypto,'randomUUID',{value:undefined,configurable:true}));
  page.on('pageerror',e=>{errors.push(e.message);console.error('BROWSER_ERROR',e.message);});
  page.on('console',message=>{
    if(message.type()!=='error')return;
    const text=message.text();
    if(text.includes('Encountered two children with the same key'))duplicateKeyWarnings.push(text);
    console.error('BROWSER_CONSOLE',text);
  });
  page.on('response',response=>{
    if(response.url()===localUrl && response.request().resourceType()==='fetch') localResponses.push(response.headers());
    if(response.status()>=400)console.error('BROWSER_RESPONSE',response.status(),new URL(response.url()).pathname);
  });
  await page.goto(origin+'/');
  if(process.env.LUMINA_LINK_RACE_PROBE==='compare') {
    await page.evaluate(async url=>{const response=await fetch(url,{mode:'cors',credentials:'include',cache:'no-store'});await response.blob();},localUrl);
    assert.deepEqual(localFetches.at(-1),{hasCookie:true,hasAuthorization:false},'synthetic canary is sent when credentials are included');
  }
  if(process.env.LUMINA_LINK_RACE_PROBE==='origin-check') {
    const foreign='https://outside.fixture.invalid/nested/api/probe';
    const failed=page.waitForEvent('requestfailed',{predicate:request=>request.url()===foreign});
    await page.evaluate(url=>fetch(url,{mode:'no-cors'}).catch(()=>null),foreign);
    assert.equal((await failed).failure()?.errorText,'net::ERR_FAILED','foreign API-shaped requests must be aborted');
    await context.close();console.log('Foreign API-shaped request aborted.');return;
  }
  await page.getByRole('button',{name:'Gallery',exact:true}).click();
  const gallery=page.locator('.permanent-gallery');
  if(process.env.LUMINA_LINK_RACE_PROBE==='filter-focus') {
    const browserArea=gallery.locator('.permanent-gallery-browser');
    await expect(browserArea).toHaveAttribute('aria-busy','false');
    const filters=gallery.locator('.gallery-filters > summary'),options=gallery.locator('.gallery-options > summary');
    await filters.click();const score=gallery.getByLabel('Saved score',{exact:true});
    await score.focus();holdGallery=true;await score.selectOption('unrated');
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);
    await options.focus();await expect(options).toBeFocused();
    releaseGallery();await expect(browserArea).toHaveAttribute('aria-busy','false');
    await page.waitForTimeout(350);
    console.log('FOCUS_AFTER_HELD_READ',JSON.stringify(await page.evaluate(()=>({tag:document.activeElement?.tagName,text:document.activeElement?.textContent?.trim(),label:document.activeElement?.getAttribute('aria-label')}))));
    await expect(options).toBeFocused();
    await score.focus();holdGallery=true;await score.selectOption('any');
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);releaseGallery();
    await expect(browserArea).toHaveAttribute('aria-busy','false');
    await expect(gallery.getByRole('heading',{name:'Gallery results'})).toBeFocused();
    await score.focus();failGallery=true;holdGallery=true;await score.selectOption('unrated');
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);
    await options.focus();releaseGallery();await expect(browserArea).toHaveAttribute('aria-busy','false');
    await expect(gallery).toContainText('Permanent collection could not be loaded.');await page.waitForTimeout(350);
    await expect(options).toBeFocused();
    failGallery=false;await score.focus();holdGallery=true;await score.selectOption('any');
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);releaseGallery();
    await expect(browserArea).toHaveAttribute('aria-busy','false');
    await expect(gallery.getByRole('heading',{name:'Gallery results'})).toBeFocused();
    await page.evaluate(()=>{globalThis.__galleryIgnoreAbort=true;});
    await score.focus();holdGallery=true;await score.selectOption('1');
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);const oldRead=releaseGallery;
    holdGallery=true;await score.selectOption('any');
    await expect.poll(()=>typeof releaseGallery==='function' && releaseGallery!==oldRead).toBe(true);const newRead=releaseGallery;
    await options.focus();const bodies=await page.evaluate(()=>globalThis.__galleryBodies.length);oldRead();
    await expect.poll(()=>page.evaluate(()=>globalThis.__galleryBodies.length)).toBeGreaterThan(bodies);
    assert.equal(await page.evaluate(()=>globalThis.__galleryBodies.at(-1)),'1','obsolete body was read');
    await expect(browserArea).toHaveAttribute('aria-busy','true');await expect(options).toBeFocused();
    newRead();await expect(browserArea).toHaveAttribute('aria-busy','false');await page.waitForTimeout(350);
    await expect(gallery.getByRole('button',{name:'Open Local fixture',exact:true})).toBeVisible();
    await expect(options).toBeFocused();
    await score.focus();holdGallery=true;await score.selectOption('unrated');
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);
    await gallery.getByLabel('Minimum saved score',{exact:true}).focus();await score.focus();
    releaseGallery();await expect(browserArea).toHaveAttribute('aria-busy','false');await page.waitForTimeout(350);
    await expect(score).toBeFocused();
    await score.focus();holdGallery=true;await score.selectOption('any');
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);
    await score.evaluate(element=>element.blur());await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('BODY');
    await score.focus();releaseGallery();await expect(browserArea).toHaveAttribute('aria-busy','false');await page.waitForTimeout(350);
    await expect(score).toBeFocused();
    await score.focus();holdGallery=true;
    await score.evaluate(element=>{element.value='unrated';element.dispatchEvent(new window.Event('change',{bubbles:true}));document.querySelector('[aria-label="Minimum saved score"]').focus();element.focus();});
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);releaseGallery();
    await expect(browserArea).toHaveAttribute('aria-busy','false');await page.waitForTimeout(350);await expect(score).toBeFocused();
    // A deliberate blur and return in the submit tick must cancel the pending focus intent.
    const searchButton=gallery.getByRole('button',{name:'Search images',exact:true});
    await searchButton.focus();holdGallery=true;
    await searchButton.evaluate(element=>{element.click();element.blur();element.focus();});
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);releaseGallery();
    await expect(browserArea).toHaveAttribute('aria-busy','false');await page.waitForTimeout(350);
    await expect(searchButton).toBeFocused();
    await searchButton.focus();holdGallery=true;
    await searchButton.evaluate(element=>{element.click();element.blur();});
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);releaseGallery();
    await expect(browserArea).toHaveAttribute('aria-busy','false');await page.waitForTimeout(350);
    await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('BODY');
    await options.focus();await options.press('Enter');const refresh=gallery.getByRole('button',{name:'Refresh collection',exact:true});
    await refresh.focus();holdGallery=true;
    await refresh.evaluate(element=>{element.click();element.blur();element.focus();});
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);await expect(refresh).toBeDisabled();
    await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('BODY');
    releaseGallery();await expect(browserArea).toHaveAttribute('aria-busy','false');await page.waitForTimeout(350);
    await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('BODY');
    // A same-tick deliberate blur must not be confused with the later disable.
    await refresh.focus();holdGallery=true;
    await refresh.evaluate(element=>{element.click();element.blur();});
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);await expect(refresh).toBeDisabled();
    await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('BODY');
    releaseGallery();await expect(browserArea).toHaveAttribute('aria-busy','false');await page.waitForTimeout(350);
    await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('BODY');
    await refresh.focus();holdGallery=true;await refresh.press('Enter');
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);await expect(refresh).toBeDisabled();
    await expect(gallery.getByRole('heading',{name:'Gallery results'})).toBeFocused();
    releaseGallery();await expect(browserArea).toHaveAttribute('aria-busy','false');
    await expect(gallery.getByRole('heading',{name:'Gallery results'})).toBeFocused();
    await refresh.focus();holdGallery=true;await refresh.press('Enter');
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);await options.focus();releaseGallery();
    await expect(browserArea).toHaveAttribute('aria-busy','false');await page.waitForTimeout(350);await expect(options).toBeFocused();
    // Simulate a pointer activation that leaves focus on the document body.
    await options.evaluate(element=>element.blur());await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('BODY');
    holdGallery=true;await refresh.evaluate(element=>element.click());await expect.poll(()=>typeof releaseGallery==='function').toBe(true);
    const search=gallery.getByRole('searchbox',{name:'Search images'});await search.focus();await search.evaluate(element=>element.blur());
    await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('BODY');
    releaseGallery();await expect(browserArea).toHaveAttribute('aria-busy','false');await page.waitForTimeout(350);
    await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('BODY');
    // Open a quick editor, then blur a pagination trigger before its loading commit.
    collections.A.push(...Array.from({length:25},(_,index)=>({
      url:'/api/google-photos/media/synthetic-page-'+index,title:'Synthetic page '+index,loved:true
    })));
    await refresh.click();await expect(browserArea).toHaveAttribute('aria-busy','false');
    const next=gallery.getByRole('button',{name:'Next page',exact:true});await expect(next).toBeEnabled();
    await gallery.getByRole('button',{name:/^Rating options for Local fixture/}).click();
    await expect(gallery.getByRole('region',{name:'Quick photo rating'})).toBeVisible();
    await next.focus();holdGallery=true;await next.evaluate(element=>{element.click();element.blur();});
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);await expect(next).toBeDisabled();
    await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('BODY');
    releaseGallery();await expect(browserArea).toHaveAttribute('aria-busy','false');await page.waitForTimeout(350);
    await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('BODY');
    await search.fill('Unapplied synthetic search');
    const reset=gallery.getByRole('button',{name:'Reset search and filters',exact:true});
    await expect(reset).toBeVisible();await reset.focus();holdGallery=true;
    await reset.evaluate(element=>{element.click();element.blur();});
    await expect.poll(()=>typeof releaseGallery==='function').toBe(true);
    await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('BODY');
    releaseGallery();await expect(browserArea).toHaveAttribute('aria-busy','false');await page.waitForTimeout(350);
    await expect.poll(()=>page.evaluate(()=>document.activeElement?.tagName)).toBe('BODY');
    assert.equal(requests.filter(item=>item.method!=='GET').length,0,'filter review sends no writes');
    assert.deepEqual(errors,[]);await context.close();console.log('Gallery filter focus intent preserved.');return;
  }
  if(savedScoreProbe) {
    const panel=gallery.locator('.gallery-photo-links');await panel.locator('summary').click();
    await panel.getByRole('button',{name:'Show saved links',exact:true}).click();
    const row=panel.getByRole('listitem').first(),compare=row.getByRole('button',{name:'Compare saved scores',exact:true});
    const list=panel.getByRole('button',{name:'Show saved links',exact:true});
    const scoreReads=()=>requests.filter(item=>item.path.endsWith('/compare-scores') && item.method==='POST');
    const previewReads=()=>requests.filter(item=>item.path.endsWith('/review') && item.method==='POST');
    const before={local:localFetches.length,thumb:thumbnailAttempts.length};
    await expect(compare).toBeVisible();
    await expect(row.getByRole('region',{name:'Saved score comparison'})).toHaveCount(0);
    await compare.focus();
    await panel.evaluate(element=>{const stale=Array.from(element.querySelectorAll('button')).find(button=>button.textContent.trim()==='Compare saved scores');
      element.open=false;element.open=true;stale.click();});
    await expect(compare).toBeVisible();await page.waitForTimeout(250);
    assert.equal(scoreReads().length,0,'a stale same-tick comparison click sends no read');
    assert.equal(await page.evaluate(()=>Boolean(document.activeElement?.isConnected)),true,'focus does not remain on a detached control');
    const status=row.locator('div > span[role="status"]');
    await expect(status).toHaveText('');await status.evaluate(element=>{element.__persistentScoreStatus=true;});
    await page.evaluate(()=>{globalThis.__previewObjects.ignoreSavedScoreAbort=true;});
    holdSavedScore=true;await compare.focus();await page.keyboard.press('Enter');
    await expect.poll(()=>heldSavedScores.length).toBe(1);
    await expect(status).toHaveText('Checking saved scores…');
    const close=row.getByRole('button',{name:'Close score comparison',exact:true});
    await expect(close).toBeFocused();await expect(close).toHaveAccessibleDescription('Checking saved scores…');await expect(list).toHaveAttribute('aria-disabled','true');
    assert.equal(scoreReads().length,1);assert.equal(scoreReads()[0].body.expected,revision);
    heldSavedScores[0]();
    await expect(status).toHaveText('Saved scores ready to compare.');
    await expect(row).toContainText('Saved score in local record: 8 / 10');
    await expect(row).toContainText('Saved score in Lumina’s Google cache: Unrated');
    assert.equal(await status.evaluate(element=>element.__persistentScoreStatus),true,'status node persists');
    await expect(close).toBeFocused();await expect(list).toHaveAttribute('aria-disabled','false');
    await close.click();holdSavedScore=true;
    await compare.evaluate(button=>{button.click();button.click();});
    await expect.poll(()=>heldSavedScores.length).toBe(2);
    assert.equal(scoreReads().length,2,'same-tick activation sends only one read');await close.click();
    holdSavedScore=true;await compare.click();await expect.poll(()=>heldSavedScores.length).toBe(3);
    const priorListReads=requests.filter(item=>item.path==='/api/admin/photo-links' && item.method==='GET').length;
    heldSavedScores[1]();await expect.poll(()=>page.evaluate(()=>globalThis.__previewObjects.lateSavedScoreResponses)).toBe(2);
    await expect(status).toHaveText('Checking saved scores…');await expect(list).toHaveAttribute('aria-disabled','true');
    await list.evaluate(button=>button.click());
    assert.equal(requests.filter(item=>item.path==='/api/admin/photo-links' && item.method==='GET').length,priorListReads,'old reply cannot release newer read');
    heldSavedScores[2]();await expect(status).toHaveText('Saved scores ready to compare.');
    await close.click();holdSavedScore=true;await compare.click();await expect.poll(()=>heldSavedScores.length).toBe(4);
    await panel.evaluate(element=>{element.open=false;element.open=true;});
    await expect(compare).toBeVisible();heldSavedScores[3]();
    await expect.poll(()=>page.evaluate(()=>globalThis.__previewObjects.lateSavedScoreResponses)).toBe(4);
    await expect(status).toHaveText('');await expect(list).toHaveAttribute('aria-disabled','false');
    savedScoreChanged=true;await compare.click();
    await expect(status).toHaveText('Saved scores could not be compared. Show saved links and check the sources again.');
    await expect(row).not.toContainText('PRIVATE-SYNTHETIC-ERROR');
    await close.click();savedScoreChanged=false;googleScore={state:'unknown',value:null};
    await compare.click();await expect(row).toContainText('Saved score in Lumina’s Google cache: Unknown (invalid saved value)');
    await close.click();localScore={state:'scored',value:'8'};await compare.click();
    await expect(status).toHaveText('Saved scores could not be compared. Show saved links and check the sources again.');
    await close.click();localScore={state:'scored',value:8};googleScore={state:'unrated',value:null};
    await page.clock.install({time:new Date('2026-01-01T00:00:00Z')});
    await page.clock.pauseAt(new Date('2026-01-01T00:01:00Z'));
    holdSavedScore=true;await compare.click();await expect.poll(()=>heldSavedScores.length).toBe(5);
    await page.clock.fastForward(14999);await expect(status).toHaveText('Checking saved scores…');
    await page.clock.fastForward(2);
    await expect(status).toHaveText('Saved scores could not be compared. Show saved links and check the sources again.');
    await expect(list).toHaveAttribute('aria-disabled','false');
    const lateBefore=await page.evaluate(()=>globalThis.__previewObjects.lateSavedScoreResponses);
    heldSavedScores[4]();await expect.poll(()=>page.evaluate(()=>globalThis.__previewObjects.lateSavedScoreResponses)).toBe(lateBefore+1);
    await expect(status).toHaveText('Saved scores could not be compared. Show saved links and check the sources again.');
    await close.click();
    await page.evaluate(()=>{const original=globalThis.setTimeout;globalThis.__restoreScoreTimeout=()=>{globalThis.setTimeout=original;};
      globalThis.setTimeout=(fn,delay,...args)=>{if(delay===15000){globalThis.__lateScoreTimer=()=>fn(...args);return -1;}return original(fn,delay,...args);};});
    holdSavedScore=true;await compare.click();await expect.poll(()=>heldSavedScores.length).toBe(6);
    await page.clock.fastForward(15001);heldSavedScores[5]();
    await expect(status).toHaveText('Saved scores could not be compared. Show saved links and check the sources again.');
    await expect(list).toHaveAttribute('aria-disabled','false');
    await page.evaluate(()=>{globalThis.__lateScoreTimer();globalThis.__restoreScoreTimeout();});
    await expect(status).toHaveText('Saved scores could not be compared. Show saved links and check the sources again.');
    await page.clock.resume();await close.click();
    links=[links[0],...Array.from({length:20},(_,index)=>({id:randomUUID(),local:{source:'local',id:randomUUID()},google:{source:'google',id:'page-score-'+index}}))];
    revision=randomUUID();await list.click();await expect(panel.getByText('21 saved links.',{exact:true})).toBeVisible();
    holdSavedScore=true;await compare.click();await expect.poll(()=>heldSavedScores.length).toBe(7);await close.click();
    await panel.getByRole('button',{name:'Next links',exact:true}).click();
    const pageLateBefore=await page.evaluate(()=>globalThis.__previewObjects.lateSavedScoreResponses);
    heldSavedScores[6]();await expect.poll(()=>page.evaluate(()=>globalThis.__previewObjects.lateSavedScoreResponses)).toBe(pageLateBefore+1);
    await expect(panel.getByRole('list',{name:'Saved photo links'}).getByRole('listitem')).toHaveCount(1);
    await expect(status).toHaveText('');await expect(list).toHaveAttribute('aria-disabled','false');
    await panel.getByRole('button',{name:'Previous links',exact:true}).click();await expect(status).toHaveText('');
    assert.equal(scoreReads().length,10,'only deliberate comparisons are sent');
    assert.equal(previewReads().length,0,'score comparison never requests preview addresses');
    assert.deepEqual({local:localFetches.length,thumb:thumbnailAttempts.length},before,'score comparison does not load images');
    const previewToggle=row.getByRole('button',{name:'Review saved pair',exact:true});
    const previewRegion=row.getByRole('region',{name:'Saved link source preview'});
    await page.evaluate(()=>{globalThis.__previewObjects.ignoreSavedReviewAbort=true;});
    holdSavedScore=true;await compare.click();await expect.poll(()=>heldSavedScores.length).toBe(8);await close.click();
    holdSavedReview=true;await previewToggle.click();await expect.poll(()=>typeof releaseSavedReview==='function').toBe(true);
    const crossScoreBefore=await page.evaluate(()=>globalThis.__previewObjects.lateSavedScoreResponses);
    heldSavedScores[7]();await expect.poll(()=>page.evaluate(()=>globalThis.__previewObjects.lateSavedScoreResponses)).toBe(crossScoreBefore+1);
    await expect(previewRegion).toContainText('Checking current source records');await expect(list).toHaveAttribute('aria-disabled','true');
    releaseSavedReview();await expect(previewRegion).toContainText('Current local record');
    await row.getByRole('button',{name:'Close saved pair review',exact:true}).click();
    holdSavedReview=true;await previewToggle.click();await expect.poll(()=>typeof releaseSavedReview==='function').toBe(true);
    const oldPreview=releaseSavedReview;await row.getByRole('button',{name:'Close saved pair review',exact:true}).click();
    holdSavedScore=true;await compare.click();await expect.poll(()=>heldSavedScores.length).toBe(9);
    const crossPreviewBefore=await page.evaluate(()=>globalThis.__previewObjects.lateSavedReviewResponses);
    oldPreview();await expect.poll(()=>page.evaluate(()=>globalThis.__previewObjects.lateSavedReviewResponses)).toBe(crossPreviewBefore+1);
    await expect(status).toHaveText('Checking saved scores…');await expect(list).toHaveAttribute('aria-disabled','true');
    heldSavedScores[8]();await expect(status).toHaveText('Saved scores ready to compare.');await close.click();
    await expect(row.getByRole('region',{name:'Saved score comparison'})).toHaveCount(0);
    assert.equal(scoreReads().length,12);assert.equal(previewReads().length,2,'only deliberately opened previews are read');
    assert.deepEqual({local:localFetches.length,thumb:thumbnailAttempts.length},before,'cross-control reads do not load images');
    assert.equal(saveCount,0);assert.equal(deleteCount,0);assert.deepEqual(errors,[]);
    assert.deepEqual(duplicateKeyWarnings,[],'score and preview controls have distinct component keys');
    await context.close();console.log('Saved-score comparison and cancellation passed.');return;
  }
  if(savedPreviewProbe) {
    const panel=gallery.locator('.gallery-photo-links');await panel.locator('summary').click();
    await panel.getByRole('button',{name:'Show saved links',exact:true}).click();
    const row=panel.getByRole('listitem').first();
    const toggle=row.getByRole('button',{name:'Review saved pair',exact:true});
    await expect(toggle).toBeVisible();
    const reviews=()=>requests.filter(item=>item.path.endsWith('/review') && item.method==='POST');
    const thumbs=()=>requests.filter(item=>item.path.startsWith('/api/google-photos/thumbnail/'));
    const before={local:localFetches.length,thumb:thumbs().length};
    assert.equal(reviews().length,0,'listing does not request a saved-pair review');
    await panel.evaluate(element=>{const stale=Array.from(element.querySelectorAll('button')).find(button=>button.textContent.trim()==='Review saved pair');
      element.open=false;element.open=true;stale.click();});
    await expect(toggle).toBeVisible();await page.waitForTimeout(250);
    assert.equal(reviews().length,0,'a stale same-tick review click sends no address-bearing read');
    const review=row.getByRole('region',{name:'Saved link source preview'});
    const liveStatus=row.locator('section [role="status"]');
    await expect(review).toHaveCount(0);
    await expect(liveStatus).toHaveCount(1);await expect(liveStatus).toHaveText('');
    await liveStatus.evaluate(element=>{element.__fixturePersistentStatus='initial';});
    holdSavedReview=true;await toggle.focus();await page.keyboard.press('Enter');
    await expect.poll(()=>typeof releaseSavedReview==='function').toBe(true);
    await expect(liveStatus).toHaveText('Checking current source records…');
    await expect(row.getByRole('button',{name:'Close saved pair review',exact:true})).toHaveAccessibleDescription('Checking current source records…');
    assert.equal(await liveStatus.evaluate(element=>element.__fixturePersistentStatus),'initial','loading updates the existing live region');
    releaseSavedReview();
    await expect(review).toContainText('Current local record: Local fixture · A. Current Google record: Google fixture.');
    await expect(liveStatus).toHaveText('Saved pair ready for review.');
    await expect(row.getByRole('button',{name:'Close saved pair review',exact:true})).toHaveAccessibleDescription('');
    assert.equal(await liveStatus.evaluate(element=>element.__fixturePersistentStatus),'initial','success updates the same live region');
    await expect(row.getByRole('button',{name:'Close saved pair review',exact:true})).toBeFocused();
    assert.equal(reviews().length,1);assert.equal(reviews()[0].body.expected,revision);
    assert.deepEqual({local:localFetches.length,thumb:thumbs().length},before,'review does not load images');
    const show=review.getByRole('button',{name:'Show linked previews',exact:true});
    for(const button of [row.getByRole('button',{name:'Close saved pair review',exact:true}),show]) {
      const box=await button.boundingBox();assert.ok(box && box.width>=44 && box.height>=44,'review controls have 44px targets');
    }
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),true,'review has no horizontal overflow');
    await show.focus();await page.keyboard.press('Enter');
    await expect(review.getByAltText('Linked local preview')).toBeVisible();
    const googlePreview=review.getByAltText('Linked google preview');
    await expect(googlePreview).toBeVisible();
    await expect(googlePreview).toHaveAttribute('src','/api/google-photos/thumbnail/'+googleId);
    await expect.poll(()=>googlePreview.evaluate(image=>image.complete && image.naturalWidth>0)).toBe(true);
    assert.deepEqual(localFetches.at(-1),{hasCookie:false,hasAuthorization:false});
    assert.equal(saveCount,0);assert.equal(deleteCount,0);
    assert.equal(requests.filter(item=>item.path.startsWith('/api/google-photos/media/')).length,0,'preview never calls provider media');
    const readsBeforeClose=localFetches.length;
    await row.evaluate(element=>{
      const buttons=Array.from(element.querySelectorAll('button'));
      const close=buttons.find(button=>button.textContent.trim()==='Close saved pair review');
      const hide=buttons.find(button=>button.textContent.trim()==='Hide linked previews');
      if(!close || !hide) throw new Error('close/hide race controls missing');
      close.click();hide.click();
    });
    await expect(review).toHaveCount(0);
    await row.getByRole('button',{name:'Review saved pair',exact:true}).click();
    await expect(review).toContainText('Current local record: Local fixture · A. Current Google record: Google fixture.');
    await expect(show).toBeVisible();
    await expect(review.getByAltText('Linked local preview')).toHaveCount(0);
    await expect(review.getByAltText('Linked google preview')).toHaveCount(0);
    assert.equal(localFetches.length,readsBeforeClose,'reopening after same-tick close/hide requires fresh image consent');
    await show.click();
    await expect(review.getByAltText('Linked local preview')).toBeVisible();
    const readsBeforeImmediateReopen=localFetches.length;
    await row.evaluate(element=>{
      const buttons=Array.from(element.querySelectorAll('button'));
      const close=buttons.find(button=>button.textContent.trim()==='Close saved pair review');
      const hide=buttons.find(button=>button.textContent.trim()==='Hide linked previews');
      if(!close || !hide) throw new Error('close/reopen/hide race controls missing');
      close.click();close.click();hide.click();
    });
    await expect(review).toContainText('Current local record: Local fixture · A. Current Google record: Google fixture.');
    await expect(show).toBeVisible();
    await expect(review.getByAltText('Linked local preview')).toHaveCount(0);
    await expect(review.getByAltText('Linked google preview')).toHaveCount(0);
    assert.equal(localFetches.length,readsBeforeImmediateReopen,'a stale click cannot opt in to a same-task reopened review');
    const attemptsBeforeDisclosure=await page.evaluate(()=>globalThis.__previewObjects.localFetchAttempts);
    const thumbnailsBeforeDisclosure=thumbnailAttempts.length;
    const transientSavedThumbnails=await panel.evaluate(element=>{
      const show=Array.from(element.querySelectorAll('button')).find(button=>button.textContent.trim()==='Show linked previews');
      if(!show) throw new Error('disclosure/show race control missing');
      const audit=new MutationObserver(()=>{});audit.observe(element,{childList:true,subtree:true});
      globalThis.__fixtureFlushSync(()=>{element.open=false;element.open=true;show.click();});
      const added=audit.takeRecords().flatMap(record=>Array.from(record.addedNodes));audit.disconnect();
      return added.flatMap(node=>node.nodeType===Node.ELEMENT_NODE?[node,...node.querySelectorAll('img')]:[])
        .filter(node=>node.tagName==='IMG' && (node.getAttribute('src')||'').startsWith('/api/google-photos/thumbnail/')).length;
    });
    await expect(review).toHaveCount(0);await page.waitForTimeout(150);
    assert.equal(transientSavedThumbnails,0,'a stale saved Show click cannot create a Google thumbnail');
    assert.equal(thumbnailAttempts.length,thumbnailsBeforeDisclosure,'a stale saved Show click cannot request a Google thumbnail');
    assert.equal(await page.evaluate(()=>globalThis.__previewObjects.localFetchAttempts),attemptsBeforeDisclosure,
      'a close/reopen disclosure cannot make an old Show click load an image');
    const listControl=panel.getByRole('button',{name:'Show saved links',exact:true});
    await listControl.click();await expect(review).toHaveCount(0);
    await row.getByRole('button',{name:'Review saved pair',exact:true}).click();
    await expect(review).toContainText('Current local record: Local fixture · A. Current Google record: Google fixture.');
    const readsBeforeStatus=localFetches.length;
    await row.evaluate(element=>{
      const buttons=Array.from(element.querySelectorAll('button'));
      const status=buttons.find(button=>button.textContent.trim()==='Check source status');
      const showPreview=buttons.find(button=>button.textContent.trim()==='Show linked previews');
      status.click();showPreview.click();
    });
    await expect(row.getByText(/Needs review: a source changed or is unavailable/)).toBeVisible();
    await expect(review).toHaveCount(0);assert.equal(localFetches.length,readsBeforeStatus,'same-tick stale preview sends no local read');
    await page.evaluate(()=>{globalThis.__previewObjects.ignoreSavedReviewAbort=true;});
    holdSavedReview=true;await row.getByRole('button',{name:'Review saved pair',exact:true}).click();
    await expect.poll(()=>typeof releaseSavedReview==='function').toBe(true);
    const listReads=()=>requests.filter(item=>item.path==='/api/admin/photo-links' && item.method==='GET').length;
    const priorListReads=listReads();
    await expect(listControl).toHaveAttribute('aria-disabled','true');
    await listControl.evaluate(button=>button.click());assert.equal(listReads(),priorListReads,'a held review blocks overlapping list reads');
    await gallery.getByRole('button',{name:'Open Local fixture',exact:true}).click();
    await expect(page.getByRole('button',{name:'Use this observation for a link',exact:true})).toBeDisabled();
    await page.getByRole('button',{name:'Back to Gallery',exact:true}).click();
    await row.getByRole('button',{name:'Close saved pair review',exact:true}).click();
    await expect(listControl).toHaveAttribute('aria-disabled','false');
    const releaseOld=releaseSavedReview;holdSavedReview=true;
    await row.getByRole('button',{name:'Review saved pair',exact:true}).click();
    await expect.poll(()=>typeof releaseSavedReview==='function' && releaseSavedReview!==releaseOld).toBe(true);
    const releaseNew=releaseSavedReview;releaseOld();
    await expect.poll(()=>page.evaluate(()=>globalThis.__previewObjects.lateSavedReviewResponses)).toBe(1);
    await page.waitForTimeout(250);await expect(review).toContainText('Checking current source records');
    await expect(listControl).toHaveAttribute('aria-disabled','true');
    await listControl.evaluate(button=>button.click());assert.equal(listReads(),priorListReads,'an old reply cannot release a newer review');
    releaseNew();await expect.poll(()=>page.evaluate(()=>globalThis.__previewObjects.lateSavedReviewResponses)).toBe(2);
    await expect(review).toContainText('Current local record: Local fixture · A. Current Google record: Google fixture.');
    await row.getByRole('button',{name:'Close saved pair review',exact:true}).click();
    const failureStatus=row.locator('section [role="status"]');
    await expect(failureStatus).toHaveText('');
    await failureStatus.evaluate(element=>{element.__fixturePersistentStatus='failure';});
    savedReviewChanged=true;holdSavedReview=true;
    await row.getByRole('button',{name:'Review saved pair',exact:true}).click();
    await expect.poll(()=>typeof releaseSavedReview==='function').toBe(true);
    await expect(failureStatus).toHaveText('Checking current source records…');
    assert.equal(await failureStatus.evaluate(element=>element.__fixturePersistentStatus),'failure','failure read keeps the same live region');
    releaseSavedReview();
    await expect(row.getByText(/could not be reviewed/i)).toBeVisible();
    await expect(failureStatus).toHaveText('This saved pair could not be reviewed. Show saved links and check the sources again.');
    assert.equal(await failureStatus.evaluate(element=>element.__fixturePersistentStatus),'failure','failure updates the same live region');
    await expect(row).not.toContainText('PRIVATE-SYNTHETIC-ERROR');
    await row.getByRole('button',{name:'Close saved pair review',exact:true}).click();
    savedReviewChanged=false;holdSavedReview=true;
    await row.getByRole('button',{name:'Review saved pair',exact:true}).click();
    await expect.poll(()=>typeof releaseSavedReview==='function').toBe(true);
    await panel.evaluate(element=>{element.open=false;element.open=true;});
    await expect(row.getByRole('button',{name:'Review saved pair',exact:true})).toBeVisible();
    releaseSavedReview();await expect.poll(()=>page.evaluate(()=>globalThis.__previewObjects.lateSavedReviewResponses)).toBe(4);
    await page.waitForTimeout(250);await expect(review).toHaveCount(0);
    await expect(listControl).toHaveAttribute('aria-disabled','false');
    holdSavedReview=true;await row.getByRole('button',{name:'Review saved pair',exact:true}).click();
    await expect.poll(()=>typeof releaseSavedReview==='function').toBe(true);
    await page.getByRole('button',{name:'Toggle Gallery fixture',exact:true}).click();await expect(gallery).toHaveCount(0);
    releaseSavedReview();await expect.poll(()=>page.evaluate(()=>globalThis.__previewObjects.lateSavedReviewResponses)).toBe(5);
    await page.getByRole('button',{name:'Toggle Gallery fixture',exact:true}).click();
    await page.getByRole('button',{name:'Gallery',exact:true}).click();await gallery.locator('.gallery-photo-links > summary').click();
    await expect(gallery.getByRole('button',{name:'Show saved links',exact:true})).toHaveAttribute('aria-disabled','false');
    await gallery.getByRole('button',{name:'Show saved links',exact:true}).click();
    assert.equal(reviews().length,9,'no automatic review retry');assert.equal(saveCount,0);assert.equal(deleteCount,0);
    assert.deepEqual(errors,[]);await context.close();console.log('Saved link explicit pair preview and cancellation passed.');return;
  }
  const toolbar=gallery.locator('.gallery-toolbar');
  await expect(gallery.getByRole('button',{name:'Clear selection',exact:true})).toHaveCount(0);
  for(const name of ['Sort & filters','More options','Photo links']) {
    const summary=toolbar.getByText(name,{exact:true});await expect(summary).toBeVisible();
    const box=await summary.boundingBox();assert.ok(box && box.width>=44 && box.height>=44,`${name} has a 44px target`);
  }
  assert.equal(await toolbar.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true,'toolbar does not overflow');
  const summaries=toolbar.locator(':scope > details > summary');
  const sameRow=async()=>{
    const boxes=await summaries.evaluateAll(nodes=>nodes.map(node=>{
      const box=node.getBoundingClientRect();
      const text=[node,...node.querySelectorAll('*')].flatMap(element=>[...element.childNodes])
        .filter(child=>child.nodeType===Node.TEXT_NODE && child.textContent.trim());
      const rects=text.map(child=>{const range=document.createRange();range.selectNodeContents(child);return [...range.getClientRects()];});
      const inside=rect=>rect.left>=box.left-1 && rect.right<=box.right+1 && rect.top>=box.top-1 && rect.bottom<=box.bottom+1;
      const textFits=rects.length>0 && rects.every(group=>group.length>0 && group.every(inside));
      return {top:box.top,width:box.width,height:box.height,textFits};
    }));
    assert.equal(boxes.length,3);assert.ok(boxes.every(box=>box.width>=44 && box.height>=44 && box.textFits),'toolbar labels and targets fit');
    assert.ok(Math.max(...boxes.map(box=>box.top))-Math.min(...boxes.map(box=>box.top))<2,'closed toolbar controls share one row');
    assert.equal(await toolbar.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true,'toolbar does not overflow with filters');
  };
  await sameRow();
  const filterSummary=toolbar.locator('.gallery-filters > summary');await filterSummary.press('Enter');
  await gallery.getByLabel('Saved score',{exact:true}).selectOption('unrated');await expect(filterSummary).toContainText('(1)');
  await filterSummary.press('Enter');await expect(filterSummary).toContainText('(1)');await sameRow();
  await filterSummary.press('Enter');await gallery.getByLabel('Saved score',{exact:true}).selectOption('any');await filterSummary.press('Enter');
  const linkSummary=toolbar.getByText('Photo links',{exact:true}),linkDetails=toolbar.locator('.gallery-photo-links');
  await filterSummary.focus();await page.keyboard.press('Tab');await expect(toolbar.locator('.gallery-options > summary')).toBeFocused();
  await page.keyboard.press('Tab');await expect(linkSummary).toBeFocused();await page.keyboard.press('Enter');
  await expect(linkDetails).toHaveJSProperty('open',true);await expect(linkSummary).toBeFocused();
  await page.keyboard.press('Tab');await expect(gallery.getByRole('button',{name:'Show saved links',exact:true})).toBeFocused();
  await page.keyboard.press('Shift+Tab');await expect(linkSummary).toBeFocused();await page.keyboard.press('Enter');
  await expect(linkDetails).toHaveJSProperty('open',false);await expect(linkSummary).toBeFocused();
  await page.keyboard.press('Tab');await expect(gallery.getByRole('button',{name:'Review selection',exact:true})).toBeFocused();
  await gallery.getByLabel('Library',{exact:true}).selectOption('local:A');
  const selection=gallery.getByRole('checkbox',{name:'Select Local fixture',exact:true});await selection.check();
  const clear=gallery.getByRole('button',{name:'Clear selection',exact:true});await expect(clear).toBeVisible();await clear.click();
  await expect(gallery.getByRole('button',{name:'Review selection',exact:true})).toBeFocused();
  await expect(clear).toHaveCount(0);await expect(selection).not.toBeChecked();
  await gallery.getByRole('button',{name:'Open Local fixture',exact:true}).click();
  await page.getByRole('button',{name:'Use this observation for a link',exact:true}).click({timeout:5000});
  await page.getByRole('button',{name:'Back to Gallery',exact:true}).click();
  await gallery.getByLabel('Library',{exact:true}).selectOption('google-cache');
  await gallery.getByRole('button',{name:'Open Google fixture',exact:true}).click();
  await page.getByRole('button',{name:'Use this observation for a link',exact:true}).click();
  await page.getByRole('button',{name:'Back to Gallery',exact:true}).click();
  await gallery.getByText('Photo links',{exact:true}).click();
  await expect(gallery.locator('.gallery-photo-links')).toContainText('Local: Local fixture · A');
  await expect(gallery.locator('.gallery-photo-links')).toContainText('Google: Google fixture');
  assert.deepEqual(duplicateKeyWarnings,[],'inspector sibling keys are unique');
  if(process.env.LUMINA_LINK_RACE_PROBE==='restart') {
    const panel=gallery.locator('.gallery-photo-links');
    const attempts=()=>requests.filter(item=>item.path==='/api/admin/manual-feeds/prepare-local-selection');
    restartRequired=true;
    await gallery.getByRole('button',{name:'Check local reference',exact:true}).click();
    await expect(panel).toContainText('Local collection saves are paused. Preserve drafts, check storage, and restart Lumina before reviewing again.');
    await expect(panel).not.toContainText('PRIVATE-INTERNAL-DETAIL');
    assert.equal(attempts().length,1);
    restartRequired=false;
    await gallery.getByRole('button',{name:'Check local reference',exact:true}).click();
    await expect(panel).toContainText('No safe existing local reference was confirmed.');
    restartRequired=true;
    await gallery.getByRole('button',{name:'Prepare local reference',exact:true}).click();
    await expect(panel.getByRole('alert')).toContainText('Local collection saves are paused. Preserve drafts, check storage, and restart Lumina before reviewing again.');
    await expect(panel).not.toContainText('PRIVATE-INTERNAL-DETAIL');
    assert.equal(attempts().length,3);
    holdRestart=true;
    await gallery.getByRole('button',{name:'Check local reference',exact:true}).click();
    await expect.poll(()=>typeof releaseRestart==='function',{timeout:10000}).toBe(true);
    await expect(panel.getByRole('alert')).toHaveCount(0);
    releaseRestart();
    await expect(panel.getByRole('alert')).toContainText('Local collection saves are paused. Preserve drafts, check storage, and restart Lumina before reviewing again.');
    await expect(panel).not.toContainText('PRIVATE-INTERNAL-DETAIL');
    assert.equal(attempts().length,4);
    assert.deepStrictEqual(attempts().map(({body})=>body.existingOnly),[true,true,undefined,true]);
    await expect(panel).toContainText('Local: Local fixture · A');await expect(panel).toContainText('Google: Google fixture');
    assert.equal(requests.filter(item=>item.path==='/api/admin/photo-links' && item.method==='POST').length,0);
    await page.waitForTimeout(300);assert.equal(attempts().length,4,'no automatic preparation replay');
    assert.deepEqual(errors,[]);await context.close();console.log('Restart-required guidance and retained draft passed.');return;
  }
  if(process.env.LUMINA_LINK_RACE_PROBE==='draft') {
    const before=requests.filter(item=>item.path==='/api/admin/photo-links' && item.method==='GET').length;
    await gallery.locator('.gallery-photo-links').evaluate(root=>{
      Array.from(root.querySelectorAll('button')).find(button=>button.textContent.trim()==='Remove local choice').click();
      Array.from(root.querySelectorAll('button')).find(button=>button.textContent.trim()==='Show saved links').click();
    });
    await expect(gallery.getByRole('button',{name:'Show saved links',exact:true})).toBeEnabled({timeout:5000});
    await expect(gallery.locator('.gallery-photo-links')).toContainText('Local: Not selected');
    await expect(gallery.getByText('Saved links loaded.',{exact:true})).toBeVisible();
    assert.equal(requests.filter(item=>item.path==='/api/admin/photo-links' && item.method==='GET').length,before+1);
    assert.deepEqual(errors,[]);await context.close();console.log('Same-tick draft and list probe passed.');return;
  }
  if(process.env.LUMINA_LINK_RACE_PROBE==='capture') {
    await gallery.getByRole('button',{name:'Remove Google choice',exact:true}).click();
    await expect(gallery.locator('.gallery-photo-links')).toContainText('Google: Not selected');
    holdList=true;await gallery.getByRole('button',{name:'Show saved links',exact:true}).click();
    await expect.poll(()=>typeof releaseList==='function',{timeout:15000}).toBe(true);
    await gallery.getByRole('button',{name:'Open Google fixture',exact:true}).click();
    const capture=page.getByRole('button',{name:'Use this observation for a link',exact:true});
    await expect(capture).toBeDisabled();releaseList();
    await expect(capture).toBeEnabled({timeout:10000});await capture.click();
    await page.getByRole('button',{name:'Back to Gallery',exact:true}).click();
    await expect(gallery.locator('.gallery-photo-links')).toContainText('Google: Google fixture');
    assert.deepEqual(errors,[]);await context.close();console.log('Capture re-enabled and updated the draft after read.');return;
  }
  await gallery.getByRole('button',{name:'Check local reference',exact:true}).click();
  await expect(gallery.getByText(/No safe existing local reference/)).toBeVisible();
  assert.equal(requests.filter(x=>x.path.endsWith('/prepare-local-selection')&&!x.body.existingOnly).length,0);
  losePrepareAcknowledgement=true;
  await gallery.getByRole('button',{name:'Prepare local reference',exact:true}).click();
  await expect(gallery.getByText(/Preparation was not confirmed/)).toBeVisible();
  assert.equal(requests.filter(x=>x.path.endsWith('/prepare-local-selection')&&!x.body.existingOnly).length,1);
  await gallery.getByRole('button',{name:'Check saved links',exact:true}).click();
  await expect(gallery.getByText(/Local reference preparation is still unconfirmed/)).toBeVisible();
  assert.equal(requests.filter(x=>x.path.endsWith('/prepare-local-selection')&&!x.body.existingOnly).length,1);
  await gallery.getByRole('button',{name:'Check local reference',exact:true}).click();
  await expect(gallery.getByText('Local reference checked. No link saved.',{exact:true})).toBeVisible();
  mismatchPreview=true;
  await gallery.getByRole('button',{name:'Review pair',exact:true}).click();
  await expect(gallery.getByText(/The pair could not be safely reviewed/)).toBeVisible();assert.equal(saveCount,0);
  mismatchPreview=false;
  await gallery.getByRole('button',{name:'Check local reference',exact:true}).click();
  const localFetchesBeforeReview=localFetches.length;
  const localFetchAttemptsBeforeReview=comparisonProbe
    ? await page.evaluate(()=>globalThis.__previewObjects.localFetchAttempts) : 0;
  const pairButton=gallery.getByRole('button',{name:'Review pair',exact:true});
  if(comparisonProbe) {await pairButton.focus();await page.keyboard.press('Enter');} else await pairButton.click();
  await expect(gallery.getByRole('region',{name:'Review photo link'})).toContainText('Current local record: Local fixture · A. Current Google record: Google fixture.');
  if(comparisonProbe) {
    const review=gallery.getByRole('region',{name:'Review photo link'});
    if(process.env.LUMINA_LINK_RACE_PROBE==='review-focus') {
      const previews=()=>requests.filter(item=>item.path==='/api/admin/photo-links/preview').length;
      const before=previews();holdPreview=true;await pairButton.focus();await page.keyboard.press('Enter');
      await expect.poll(()=>typeof releasePreview==='function').toBe(true);
      await expect(pairButton).toHaveAttribute('aria-disabled','true');await expect(pairButton).toBeFocused();
      await page.keyboard.press('Enter');await pairButton.evaluate(button=>button.click());
      assert.equal(previews(),before+1,'busy review cannot issue another request');
      const other=gallery.getByRole('button',{name:'Show saved links',exact:true});await other.focus();
      releasePreview();await expect(pairButton).toHaveAttribute('aria-disabled','false');await expect(other).toBeFocused();
      assert.equal(previews(),before+1);assert.equal(saveCount,0);assert.equal(deleteCount,0);assert.deepEqual(errors,[]);
      await context.close();console.log('Review-pair focus and overlap guard passed.');return;
    }
    const localUnavailable=['compare-redirect','compare-large','compare-unsupported','compare-cors'].includes(process.env.LUMINA_LINK_RACE_PROBE);
    const noLocalFetch=process.env.LUMINA_LINK_RACE_PROBE==='compare-unsupported';
    const mediaRequests=()=>requests.filter(item=>item.path.startsWith('/api/google-photos/media/')).length;
    const thumbRequests=()=>requests.filter(item=>item.path.startsWith('/api/google-photos/thumbnail/')).length;
    const mutations=()=>requests.filter(item=>item.method!=='GET').length;
    const initial={local:localImageRequests,media:mediaRequests(),thumb:thumbRequests(),writes:mutations()};
    assert.equal(localFetches.length,localFetchesBeforeReview,'opening review does not fetch a local preview');
    await expect(pairButton).toBeFocused();
    await expect(review.getByLabel('I identify these observations as the same photo')).not.toBeChecked();
    await expect(review.getByRole('button',{name:'Save link',exact:true})).toBeDisabled();
    await expect(review.locator('img')).toHaveCount(0);
    await page.waitForTimeout(150);
    assert.deepEqual({local:localImageRequests,media:mediaRequests(),thumb:thumbRequests(),writes:mutations()},initial,
      'review does not automatically load previews or write');
    const show=review.getByRole('button',{name:'Show selected previews',exact:true});
    const initialObjects=await page.evaluate(()=>globalThis.__previewObjects.created.length);
    const fetchesBeforeShow=await page.evaluate(()=>globalThis.__previewObjects.fetchAttempts.length);
    await show.evaluate(button=>{button.click();button.click();});
    await expect(review.locator('button[aria-expanded]')).toHaveAttribute('aria-expanded','false');
    await expect(review.locator('img')).toHaveCount(0);
    assert.equal(await page.evaluate(()=>globalThis.__previewObjects.localFetchAttempts),localFetchAttemptsBeforeReview,
      'two same-task toggles leave previews closed without starting a local read');
    if(process.env.LUMINA_LINK_RACE_PROBE==='compare') {
      const thumbnailsBeforeDisclosure=thumbnailAttempts.length;
      const transientSelectedThumbnails=await linkDetails.evaluate(element=>{
        const show=Array.from(element.querySelectorAll('button')).find(button=>button.textContent.trim()==='Show selected previews');
        if(!show) throw new Error('selected disclosure/show race control missing');
        const audit=new MutationObserver(()=>{});audit.observe(element,{childList:true,subtree:true});
        globalThis.__fixtureFlushSync(()=>{element.open=false;element.open=true;show.click();});
        const added=audit.takeRecords().flatMap(record=>Array.from(record.addedNodes));audit.disconnect();
        return added.flatMap(node=>node.nodeType===Node.ELEMENT_NODE?[node,...node.querySelectorAll('img')]:[])
          .filter(node=>node.tagName==='IMG' && (node.getAttribute('src')||'').startsWith('/api/google-photos/thumbnail/')).length;
      });
      await expect(review.getByRole('button',{name:'Show selected previews',exact:true})).toBeVisible();await page.waitForTimeout(150);
      assert.equal(transientSelectedThumbnails,0,'a stale selected Show click cannot create a Google thumbnail');
      assert.equal(thumbnailAttempts.length,thumbnailsBeforeDisclosure,'a stale selected Show click cannot request a Google thumbnail');
      assert.equal(await page.evaluate(()=>globalThis.__previewObjects.localFetchAttempts),localFetchAttemptsBeforeReview,
        'a close/reopen disclosure cannot make an old selected Show click load an image');
    }
    await show.focus();await page.keyboard.press('Enter');
    await expect(review.getByRole('button',{name:'Hide selected previews',exact:true})).toBeFocused();
    if(noLocalFetch) {
      assert.equal(localFetches.length,localFetchesBeforeReview,'unsupported local address sends no server request');
      assert.equal(await page.evaluate(()=>globalThis.__previewObjects.localFetchAttempts),localFetchAttemptsBeforeReview,
        'unsupported local address does not attempt fetch');
    }
    else {
      await expect.poll(()=>localFetches.length).toBe(localFetchesBeforeReview+1);
      assert.deepEqual(localFetches.at(-1),{hasCookie:false,hasAuthorization:false},'local preview omits credentials');
    }
    if(process.env.LUMINA_LINK_RACE_PROBE==='compare-hold') {
      await expect.poll(()=>typeof releaseLocal==='function').toBe(true);
      await expect(review.getByText('Loading local preview…',{exact:true})).toBeVisible();
      await linkSummary.click();await expect(linkDetails).toHaveJSProperty('open',false);
      await expect.poll(()=>page.evaluate(()=>globalThis.__previewObjects.aborts)).toBe(1);
      releaseLocal();await page.waitForTimeout(150);
      await linkSummary.click();await expect(linkDetails).toHaveJSProperty('open',true);
      await expect(review.getByRole('button',{name:'Show selected previews',exact:true})).toBeVisible();
      await expect(review.locator('img')).toHaveCount(0);
      releaseLocal=null;
      await review.getByRole('button',{name:'Show selected previews',exact:true}).click();
      await expect.poll(()=>typeof releaseLocal==='function').toBe(true);
      await expect(review.getByText('Loading local preview…',{exact:true})).toBeVisible();
      await linkDetails.evaluate(root=>{root.open=false;root.open=true;});
      await expect.poll(()=>page.evaluate(()=>globalThis.__previewObjects.aborts)).toBe(2);
      releaseLocal();await page.waitForTimeout(150);
      await expect(review.getByRole('button',{name:'Show selected previews',exact:true})).toBeVisible();
      await expect(review.locator('img')).toHaveCount(0);assert.equal(saveCount,0);assert.equal(deleteCount,0);
      assert.equal(mutations(),initial.writes);assert.deepEqual(errors,[]);
      await context.close();console.log('Held local preview cancelled on disclosure close.');return;
    }
    if(localUnavailable) {
      await expect(review.getByText('Local preview unavailable.',{exact:true})).toBeVisible();
      if(noLocalFetch) assert.deepEqual(await page.evaluate(index=>globalThis.__previewObjects.fetchAttempts.slice(index),fetchesBeforeShow),[],
        'unsupported local address causes no fetch, including rewritten or Request inputs');
      assert.equal(await page.evaluate(()=>globalThis.__previewObjects.created.length),initialObjects,
        'unavailable local preview creates no object URL');
      if(process.env.LUMINA_LINK_RACE_PROBE==='compare-redirect')
        assert.equal(redirectTargetHits,0,'redirect target is not requested');
      if(process.env.LUMINA_LINK_RACE_PROBE==='compare-large') {
        await expect.poll(()=>localResponses.length).toBeGreaterThan(0);
        assert.equal(Object.hasOwn(localResponses.at(-1),'content-length'),false,'oversized response has no declared length');
      }
    } else {
      const localPreview=review.getByAltText('Selected local preview');
      await expect(localPreview).toBeVisible();await expect(localPreview).toHaveAttribute('src',/^blob:/);
      await expect.poll(()=>localPreview.evaluate(image=>image.naturalWidth)).toBeGreaterThan(0);
    }
    if(failGoogleThumbnail) {
      await expect(review.getByText('Google preview unavailable.',{exact:true})).toBeVisible();
      await expect.poll(thumbRequests).toBeGreaterThan(initial.thumb);
    } else {
      const googlePreview=review.getByAltText('Selected google preview');
      await expect(googlePreview).toBeVisible();
      await expect(googlePreview).toHaveAttribute('src','/api/google-photos/thumbnail/'+googleId);
      await expect.poll(()=>googlePreview.evaluate(image=>image.naturalWidth)).toBeGreaterThan(0);
    }
    await page.waitForTimeout(150);
    assert.equal(mediaRequests(),initial.media,'preview never falls back to Google full media');
    assert.equal(mutations(),initial.writes,'showing previews sends no write');
    assert.equal(await review.evaluate(node=>node.scrollWidth<=node.clientWidth+1),true,'comparison does not overflow');
    const displayedLocal=localUnavailable?null:await review.getByAltText('Selected local preview').getAttribute('src');
    await review.getByRole('button',{name:'Hide selected previews',exact:true}).click();
    await expect(review.locator('img')).toHaveCount(0);
    if(displayedLocal) await expect.poll(()=>page.evaluate(url=>globalThis.__previewObjects.revoked.includes(url),displayedLocal)).toBe(true);
    await review.getByRole('button',{name:'Show selected previews',exact:true}).click();
    if(localUnavailable)
      await expect(review.getByText('Local preview unavailable.',{exact:true})).toBeVisible();
    else await expect(review.getByAltText('Selected local preview')).toBeVisible();
    await linkSummary.click();await expect(linkDetails).toHaveJSProperty('open',false);
    await expect(linkDetails.locator('section[aria-label="Review photo link"] img')).toHaveCount(0);
    const beforeReopen=localFetches.length;
    await linkSummary.click();await expect(linkDetails).toHaveJSProperty('open',true);
    await expect(review.getByRole('button',{name:'Show selected previews',exact:true})).toBeVisible();
    await expect(review.locator('img')).toHaveCount(0);assert.equal(localFetches.length,beforeReopen);
    await review.getByRole('button',{name:'Show selected previews',exact:true}).click();
    if(localUnavailable)
      await expect(review.getByText('Local preview unavailable.',{exact:true})).toBeVisible();
    else await expect(review.getByAltText('Selected local preview')).toBeVisible();
    if(process.env.LUMINA_LINK_RACE_PROBE==='compare') {
      await linkDetails.evaluate(root=>{const summary=root.querySelector(':scope > summary');summary.click();summary.click();});
      await expect(linkDetails).toHaveJSProperty('open',true);
      await expect(review.getByRole('button',{name:'Show selected previews',exact:true})).toBeVisible();
      await expect(review.locator('img')).toHaveCount(0);
      await review.getByRole('button',{name:'Show selected previews',exact:true}).click();
      await expect(review.getByAltText('Selected local preview')).toBeVisible();
      await linkDetails.evaluate(root=>{root.open=false;root.open=true;});
      await expect(review.getByRole('button',{name:'Show selected previews',exact:true})).toBeVisible();
      await expect(review.locator('img')).toHaveCount(0);
    }
    assert.equal(saveCount,0);assert.equal(deleteCount,0);
    const beforeList=localFetches.length;
    await gallery.getByRole('button',{name:'Show saved links',exact:true}).click();
    await expect(review.getByRole('button',{name:'Show selected previews',exact:true})).toBeVisible();
    await expect(review.locator('img')).toHaveCount(0);
    const afterList={local:localImageRequests,media:mediaRequests(),thumb:thumbRequests()};
    await page.waitForTimeout(150);
    assert.deepEqual({local:localImageRequests,media:mediaRequests(),thumb:thumbRequests()},afterList,
      'a new review does not automatically reload previews');
    assert.equal(localFetches.length,beforeList,'a new review does not fetch a local preview');
    assert.equal(mutations(),initial.writes);assert.deepEqual(errors,[]);
    await context.close();console.log('Selected-pair opt-in preview passed.');return;
  }
  await gallery.getByLabel('I identify these observations as the same photo').check();
  await gallery.getByRole('button',{name:'Save link',exact:true}).click();
  await expect(gallery.getByText('Link saved.',{exact:true})).toBeVisible();assert.equal(saveCount,1);
  if(['duplicate','duplicate-retry'].includes(process.env.LUMINA_LINK_RACE_PROBE)) {
    const panel=gallery.locator('.gallery-photo-links');
    await gallery.getByRole('button',{name:'Review pair',exact:true}).click();
    await expect(gallery.getByRole('region',{name:'Review photo link'})).toBeVisible();
    await gallery.getByLabel('I identify these observations as the same photo').check();
    await gallery.getByRole('button',{name:'Save link',exact:true}).click();
    if(process.env.LUMINA_LINK_RACE_PROBE==='duplicate-retry') {
      const retry=gallery.getByRole('button',{name:'Retry identical save',exact:true});
      await expect(panel).toContainText('Link save was not confirmed and may have completed.');
      await expect(retry).toBeVisible();assert.equal(saveCount,2);
      await page.waitForTimeout(300);assert.equal(saveCount,2,'no automatic replay after the lost response');
      const rejected=page.waitForResponse(response=>response.url().endsWith('/api/admin/photo-links') && response.status()===409);
      await retry.click();await rejected;await expect(retry).toBeVisible();
      await expect(panel).toContainText('Link save was not confirmed and may have completed.');
      await expect(panel).not.toContainText('These source references already have a saved link.');
      const saves=requests.filter(item=>item.path==='/api/admin/photo-links' && item.method==='POST');
      assert.equal(saveCount,3);assert.deepEqual(saves[1].body,saves[2].body,'only the exact attempt is retried');
    } else {
      await expect(panel).toContainText('These source references already have a saved link. Show saved links to review it.');
      assert.equal(saveCount,2);await page.waitForTimeout(300);assert.equal(saveCount,2,'no automatic replay');
    }
    await expect(panel).not.toContainText('SYNTHETIC-PRIVATE-ERROR');
    await expect(panel).toContainText('Local: Local fixture · A');await expect(panel).toContainText('Google: Google fixture');
    assert.equal(links.length,1);
    const listButton=process.env.LUMINA_LINK_RACE_PROBE==='duplicate-retry'?'Check saved links':'Show saved links';
    await gallery.getByRole('button',{name:listButton,exact:true}).click();
    await expect(panel).toContainText('1 saved link.');
    assert.equal(requests.filter(item=>item.method!=='GET' && /photo-(comment|curation)/.test(item.path)).length,0);
    assert.deepEqual(errors,[]);await context.close();console.log('Duplicate-pair guidance passed.');return;
  }
  const selectedId=links[0].id, otherId=randomUUID();
  links.push({id:otherId,local:{source:'local',id:'00000000-0000-4000-8000-000000000303'},google:{source:'google',id:'other-google'}});
  revision=randomUUID();
  if(process.env.LUMINA_LINK_RACE_PROBE==='list-focus') {
    const listButton=gallery.getByRole('button',{name:/^(Show|Check) saved links$/});
    const listReads=()=>requests.filter(item=>item.method==='GET' && item.path==='/api/admin/photo-links').length;
    const startHeldList=async()=>{
      const before=listReads();holdList=true;await listButton.scrollIntoViewIfNeeded();await listButton.focus();await expect(listButton).toBeFocused();
      await page.keyboard.press('Enter');await expect.poll(()=>typeof releaseList==='function',{timeout:15000}).toBe(true);
      await expect(listButton).toBeFocused();await expect(listButton).toBeDisabled();await expect(listButton).toHaveCSS('opacity','0.45');
      await page.keyboard.press('Enter');await listButton.evaluate(button=>button.click());await page.waitForTimeout(200);
      assert.equal(listReads(),before+1,'busy keyboard and programmatic activation do not repeat the list read');
    };
    await startHeldList();releaseList();await expect(listButton).toBeEnabled();await expect(listButton).toBeFocused();
    await expect(gallery.getByText('2 saved links.',{exact:true})).toBeVisible();
    failList=true;await startHeldList();releaseList();await expect(listButton).toBeEnabled();await expect(listButton).toBeFocused();
    await expect(gallery.getByText(/Saved links could not be read. No change was made/)).toBeVisible();
    failList=false;await startHeldList();const library=gallery.getByLabel('Library',{exact:true});await library.focus();
    await expect(library).toBeFocused();releaseList();await expect(listButton).toBeEnabled();await expect(library).toBeFocused();
    loseAcknowledgement=true;await gallery.getByRole('button',{name:'Review pair',exact:true}).click();
    await gallery.getByLabel('I identify these observations as the same photo').check();
    await gallery.getByRole('button',{name:'Save link',exact:true}).click();
    await expect(gallery.getByText(/Link save was not confirmed/)).toBeVisible();
    await expect(listButton).toHaveText('Check saved links');const savesBefore=saveCount;
    await startHeldList();await expect(listButton).toHaveText('Check saved links');releaseList();
    await expect(listButton).toBeEnabled();await expect(listButton).toBeFocused();await expect(listButton).toHaveText('Check saved links');
    await page.waitForTimeout(200);assert.equal(saveCount,savesBefore,'checking an uncertain save does not replay it');
    assert.deepEqual(errors,[]);await context.close();console.log('Saved-link list focus and busy guard passed.');return;
  }
  await gallery.getByRole('button',{name:'Show saved links',exact:true}).click();
  const selectedRow=gallery.getByRole('list',{name:'Saved photo links'}).getByRole('listitem').filter({hasText:localId});
  if(process.env.LUMINA_LINK_RACE_PROBE==='status-focus') {
    const check=selectedRow.getByRole('button',{name:'Check source status',exact:true});
    const other=gallery.getByRole('list',{name:'Saved photo links'}).getByRole('listitem')
      .filter({hasText:'00000000-0000-4000-8000-000000000303'}).getByRole('button',{name:'Check source status',exact:true});
    const statusRequests=()=>requests.filter(item=>item.method==='GET' && item.path.startsWith('/api/admin/photo-links/') && item.path.endsWith('/status')).length;
    const startHeldRead=async()=>{
      const before=statusRequests();holdStatus=true;await check.scrollIntoViewIfNeeded();await check.focus();await expect(check).toBeFocused();
      await page.keyboard.press('Enter');await expect.poll(()=>typeof releaseStatus==='function',{timeout:15000}).toBe(true);
      await expect(check).toBeFocused();await expect(check).toBeDisabled();await expect(other).toBeDisabled();
      await expect(check).toHaveCSS('opacity','0.45');
      await page.keyboard.press('Enter');await other.evaluate(button=>button.click());await page.waitForTimeout(200);
      assert.equal(statusRequests(),before+1,'busy keyboard and other-row activation do not repeat the read');
    };
    await startHeldRead();releaseStatus();await expect(check).toBeEnabled();
    await expect(check).toBeFocused();await expect(selectedRow.getByText(/Needs review: a source changed or is unavailable/)).toBeVisible();
    failStatus=true;await startHeldRead();releaseStatus();await expect(check).toBeEnabled();
    await expect(check).toBeFocused();await expect(gallery.getByText(/Source status could not be checked/)).toBeVisible();
    failStatus=false;await startHeldRead();const library=gallery.getByLabel('Library',{exact:true});await library.focus();
    await expect(library).toBeFocused();releaseStatus();await expect(check).toBeEnabled();await expect(library).toBeFocused();
    assert.deepEqual(errors,[]);await context.close();console.log('Source-status focus and busy guard passed.');return;
  }
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth),true,'long source references do not overflow');
  await selectedRow.getByRole('button',{name:'Check source status',exact:true}).click({timeout:5000});
  await expect(gallery.getByText(/Needs review: a source changed or is unavailable/)).toBeVisible();
  sourceStatus='observed';
  await selectedRow.getByRole('button',{name:'Check source status',exact:true}).click();
  await expect(selectedRow.getByText(/Sources observed at the last check/)).toBeVisible();
  await selectedRow.getByRole('button',{name:'Review unlink',exact:true}).click();
  await expect(selectedRow.getByText(/Last checked local: Local fixture · A. Google: Google fixture/)).toBeVisible();
  const deletesBeforeCancel=deleteCount;
  await selectedRow.evaluate(row=>{
    const buttons=Array.from(row.querySelectorAll('button'));
    const cancel=buttons.find(button=>button.textContent.trim()==='Cancel unlink');
    const confirm=buttons.find(button=>button.textContent.trim()==='Confirm unlink');
    cancel.click();confirm.click();
  });
  await expect(selectedRow.getByRole('button',{name:'Confirm unlink',exact:true})).toHaveCount(0);
  await page.waitForTimeout(500);
  assert.equal(deleteCount,deletesBeforeCancel,'same-tick cancel prevents unlink');
  await selectedRow.getByRole('button',{name:'Review unlink',exact:true}).click();
  await gallery.getByRole('button',{name:'Show saved links',exact:true}).click();
  await expect(selectedRow.getByRole('button',{name:'Confirm unlink',exact:true})).toHaveCount(0);
  await selectedRow.getByRole('button',{name:'Check source status',exact:true}).click();
  await selectedRow.getByRole('button',{name:'Review unlink',exact:true}).click();
  await selectedRow.getByRole('button',{name:'Cancel unlink',exact:true}).click();
  failStatus=true;
  await selectedRow.getByRole('button',{name:'Check source status',exact:true}).click();
  await expect(gallery.getByText(/Source status could not be checked/)).toBeVisible();
  await expect(selectedRow.getByText(/Sources observed at the last check/)).toHaveCount(0);
  failStatus=false;
  await selectedRow.getByRole('button',{name:'Review unlink',exact:true}).click();
  await expect(selectedRow.getByRole('button',{name:'Confirm unlink',exact:true})).toBeDisabled();
  await selectedRow.getByLabel('I verified these exact source reference IDs').check();
  await selectedRow.getByRole('button',{name:'Confirm unlink',exact:true}).click();
  await expect(gallery.getByText('Link removed.',{exact:true})).toBeVisible();
  assert.deepEqual(links.map(link=>link.id),[otherId],'only the reviewed link was removed');
  assert.ok(requests.some(item=>item.method==='DELETE' && item.path.endsWith('/'+selectedId)));
  loseAcknowledgement=true;
  await gallery.getByRole('button',{name:'Review pair',exact:true}).click();
  await expect(gallery.getByRole('region',{name:'Review photo link'})).toContainText('Current local record: Local fixture · A. Current Google record: Google fixture.');
  await gallery.getByLabel('I identify these observations as the same photo').check();
  await gallery.getByRole('button',{name:'Save link',exact:true}).click();
  await expect(gallery.getByText(/Link save was not confirmed/)).toBeVisible();assert.equal(saveCount,2);
  await page.getByRole('button',{name:'Toggle Gallery fixture',exact:true}).click();
  await page.getByRole('button',{name:'Toggle Gallery fixture',exact:true}).click();
  await expect(gallery.getByText(/A photo-link action is unconfirmed and may have completed/)).toBeVisible();
  await page.getByRole('button',{name:'Gallery',exact:true}).click();
  await gallery.getByText('Photo links',{exact:true}).click();
  await expect(gallery.getByText(/Link save was not confirmed/)).toBeVisible();
  failList=true;
  await gallery.getByRole('button',{name:'Check saved links',exact:true}).click();
  await expect(gallery.getByText(/earlier change is still unconfirmed and may have completed/)).toBeVisible();
  failList=false;holdList=true;
  await gallery.getByRole('button',{name:'Check saved links',exact:true}).click();
  await expect.poll(()=>typeof releaseList==='function',{timeout:15000}).toBe(true);
  await expect(gallery.getByRole('button',{name:'Dismiss uncertainty after review'})).toBeDisabled();
  await page.getByRole('button',{name:'Toggle Gallery fixture',exact:true}).click();
  await page.getByRole('button',{name:'Toggle Gallery fixture',exact:true}).click();
  await expect(gallery.getByText(/A photo-link action is unconfirmed and may have completed/)).toBeVisible();
  releaseList();
  await page.getByRole('button',{name:'Gallery',exact:true}).click();
  await gallery.getByText('Photo links',{exact:true}).click();
  await expect(gallery.getByText(/Matching link is present, but the exact source observation is not confirmed/)).toBeVisible();
  await selectedRow.getByRole('button',{name:'Check source status',exact:true}).click();
  await expect(gallery.getByText(/Matching link is present, but the exact source observation is not confirmed/)).toBeVisible();
  assert.equal(saveCount,2,'no automatic replay');
  await gallery.getByRole('button',{name:'Retry identical save',exact:true}).click();
  await expect(gallery.getByText(/The identical link is present/)).toBeVisible();assert.equal(saveCount,3,'only explicit retry sends again');
  const saves=requests.filter(item=>item.path==='/api/admin/photo-links' && item.method==='POST');
  assert.deepEqual(saves[1].body,saves[2].body,'the retry preserves the exact request');
  await gallery.getByRole('button',{name:'Show saved links',exact:true}).click();
  await selectedRow.getByRole('button',{name:'Review unlink',exact:true}).click();
  await selectedRow.getByLabel('I verified these exact source reference IDs').check();
  loseUnlinkAcknowledgement=true;
  await selectedRow.getByRole('button',{name:'Confirm unlink',exact:true}).click();
  await expect(gallery.getByText(/Link removal was not confirmed/)).toBeVisible();
  await gallery.getByRole('button',{name:'Check saved links',exact:true}).click();
  await expect(gallery.getByText(/removal outcome is not established/)).toBeVisible();
  assert.equal(deleteCount,2,'an unconfirmed unlink is never replayed automatically');
  await gallery.getByRole('button',{name:'Dismiss uncertainty after review',exact:true}).click();
  assert.deepEqual(links.map(link=>link.id),[otherId]);
  links=Array.from({length:21},(_,index)=>({id:randomUUID(),local:{source:'local',id:randomUUID()},google:{source:'google',id:`page-${index}`}}));revision=randomUUID();
  await gallery.getByRole('button',{name:'Show saved links',exact:true}).click();
  await expect(gallery.getByText('21 saved links.',{exact:true})).toBeVisible();
  await gallery.getByRole('button',{name:'Next links',exact:true}).click();
  await expect(gallery.getByRole('list',{name:'Saved photo links'}).getByRole('listitem')).toHaveCount(1);
  links=links.slice(0,20);revision=randomUUID();
  await gallery.getByRole('button',{name:'Show saved links',exact:true}).click();
  await expect(gallery.getByRole('list',{name:'Saved photo links'}).getByRole('listitem')).toHaveCount(20);
  await expect(gallery.getByRole('button',{name:'Previous links',exact:true})).toBeDisabled();
  assert.equal(requests.filter(item=>item.method!=='GET' && /photo-(comment|curation)/.test(item.path)).length,0,'linking never writes notes or ratings');
  assert.deepEqual(errors,[]);await context.close();
  console.log('Synthetic Gallery link, unlink and uncertain-save journeys passed.');
 } finally {
  if(releaseRestart)releaseRestart();
  if(releaseList)releaseList();
  if(releaseStatus)releaseStatus();
  if(releasePreview)releasePreview();
  heldSavedReviews.forEach(release=>release());
  heldSavedScores.forEach(release=>release());
  if(releaseLocal)releaseLocal();
  if(browser)await browser.close();if(imageServer)await new Promise(resolve=>imageServer.close(resolve));if(vite)await vite.close();if(dir)fs.rmSync(dir,{recursive:true,force:true});
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
