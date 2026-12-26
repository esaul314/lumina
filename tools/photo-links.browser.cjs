/* global __dirname, process, URL, console, document, Node */
// Synthetic Gallery interaction; no real provider, user files or display.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createRequire}=require('node:module'),{pathToFileURL}=require('node:url'),{randomUUID}=require('node:crypto');
const {chromium,expect}=require('@playwright/test');
const {galleryPageRequest,projectPermanentGallery}=require('../server/domain/permanentGallery.js');
const client=path.resolve(__dirname,'../client'),clientRequire=createRequire(path.join(client,'package.json'));
const localId='00000000-0000-4000-8000-000000000101',googleId='synthetic-google-'+ 'x'.repeat(300);
const shared='/api/google-photos/media/'+googleId+'?w=2560&h=1440';
const collections={A:[{url:shared,title:'Local fixture',loved:true,localReferenceId:localId}]};
const googlePhotos=[{id:googleId,url:shared,title:'Google fixture',source:'google_photos',loved:true}];
const hex=letter=>letter.repeat(64);
let restartRequired=false, holdRestart=false, releaseRestart=null, prepared=false, links=[], requests=[], saveCount=0, deleteCount=0, loseAcknowledgement=false, loseUnlinkAcknowledgement=false, losePrepareAcknowledgement=false, mismatchPreview=false, sourceStatus='needs-review', failStatus=false, failList=false, holdList=false, releaseList=null, revision=null;
const savedAttempts=new Map();
let loseDuplicateAcknowledgement=process.env.LUMINA_LINK_RACE_PROBE==='duplicate-retry';
let vite,browser,dir,holdStatus=false,releaseStatus=null;
(async()=>{
 try {
  dir=fs.mkdtempSync(path.join(os.tmpdir(),'lumina-link-ui-'));
  const component=path.join(client,'src/components/remote/PermanentGallery.jsx');
  const stateModule=path.join(client,'src/state/permanentGallery.js');
  fs.writeFileSync(path.join(dir,'index.html'),'<div id="root"></div><script type="module" src="/fixture.jsx"></script>');
  fs.writeFileSync(path.join(dir,'fixture.jsx'),`import React,{useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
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
  const executablePath=process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium-browser')?'/usr/bin/chromium-browser':undefined);
  browser=await chromium.launch({...(executablePath?{executablePath}:{}),headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
  const width=Number(process.env.LUMINA_LINK_TEST_WIDTH || 375);
  assert.ok([320,375].includes(width));
  const context=await browser.newContext({viewport:{width,height:850}});
  await context.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());
  await context.route('**/api/**',async route=>{
    const req=route.request(),url=new URL(req.url()),method=req.method(),body=method==='POST'||method==='DELETE'?req.postDataJSON():null;
    if (!url.pathname.startsWith('/api/')) {await route.continue();return;}
    requests.push({path:url.pathname,method,body});let result,status=200;
    if(url.pathname==='/api/admin/permanent-gallery') {
      const query=galleryPageRequest(Object.fromEntries(url.searchParams));
      result=projectPermanentGallery({...query,collections,googlePhotos});
    } else if(url.pathname.startsWith('/api/google-photos/')) {
      await route.fulfill({status:200,contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'});return;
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
    else if(url.pathname==='/api/admin/photo-links/preview') result={capability:'photo-link-preview-v1',status:'ready',revision,localExpected:hex(mismatchPreview?'d':'a'),googleExpected:hex('b'),sourcePairFingerprint:hex('c'),descriptions:{local:{title:'Local fixture',pool:'A'},google:{title:'Google fixture'}}};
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
  const page=await context.newPage(), errors=[], duplicateKeyWarnings=[];
  if(process.env.LUMINA_LINK_WITHOUT_RANDOM_UUID==='1')
    await page.addInitScript(()=>Object.defineProperty(globalThis.crypto,'randomUUID',{value:undefined,configurable:true}));
  page.on('pageerror',e=>{errors.push(e.message);console.error('BROWSER_ERROR',e.message);});
  page.on('console',message=>{
    if(message.type()!=='error')return;
    const text=message.text();
    if(text.includes('Encountered two children with the same key'))duplicateKeyWarnings.push(text);
    console.error('BROWSER_CONSOLE',text);
  });
  page.on('response',response=>{if(response.status()>=400)console.error('BROWSER_RESPONSE',response.status(),new URL(response.url()).pathname);});
  await page.goto(origin+'/');await page.getByRole('button',{name:'Gallery',exact:true}).click();
  const gallery=page.locator('.permanent-gallery');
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
  await gallery.getByRole('button',{name:'Review pair',exact:true}).click();
  await expect(gallery.getByRole('region',{name:'Review photo link'})).toContainText('Current local record: Local fixture · A. Current Google record: Google fixture.');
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
  if(browser)await browser.close();if(vite)await vite.close();if(dir)fs.rmSync(dir,{recursive:true,force:true});
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
