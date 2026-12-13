const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict');
// Run explicitly, under the host's browser CPU cap. Synthetic API and data only.
const {randomUUID}=require('node:crypto'), {createRequire}=require('node:module'), {pathToFileURL}=require('node:url');
const {chromium}=require('@playwright/test');
const root=path.resolve(__dirname,'../client'), clientRequire=createRequire(path.join(root,'package.json'));
const nonce=randomUUID(),html=path.join(root,'.fixture-'+nonce+'.html'),jsx=path.join(root,'.fixture-'+nonce+'.jsx');
const url='https://fixture.invalid/shared', local={url,observedScopeId:'local:A',title:'Fixture'};
const localId='75f2a975-826c-4cb2-8813-f30c94ff7031', otherId='1d850243-3496-41ed-872b-33845b0980e2', feedId='8f2057ee-85c3-4879-a59d-130115a9a52c';
const t=letter=>letter.repeat(64);
const row=(pool,index,letter,score)=>({pool,index,expected:t(letter),savedExpected:t(letter),scoreState:'scored',savedScore:score,membership:'false'});
const view={url,editable:true,reason:'',count:3,rawExpected:t('d'),occurrences:[row('A',0,'a',4),row('A',1,'b',2),row('B',0,'c',8)]};
let currentView=view,mode='new', previewStamp=t('f'), previewStoreRevision='r1', prepares=[],creates=[],moves=[],removes=[],resolves=[];
let server,browser;
(async()=>{
 try {
  fs.writeFileSync(html,'<html><body><div id="root"></div><script type="module" src="/'+path.basename(jsx)+'"></script></body></html>',{flag:'wx'});
  fs.writeFileSync(jsx,"import React,{useState} from 'react';import{createRoot}from'react-dom/client';import ManualFeedCreator from './src/components/remote/ManualFeedCreator.jsx';function Fixture(){const[items,setItems]=useState(["+JSON.stringify(local)+"]);const[active,setActive]=useState(true);window.fixtureSelection=setItems;window.fixtureActive=setActive;return <ManualFeedCreator items={items} active={active}/>;}createRoot(document.getElementById('root')).render(<Fixture/>);",{flag:'wx'});
  const vite=await import(pathToFileURL(path.join(path.dirname(clientRequire.resolve('vite/package.json')),'dist/node/index.js')));
  const react=(await import(pathToFileURL(path.join(path.dirname(clientRequire.resolve('@vitejs/plugin-react')),'index.js')))).default;
  server=await vite.createServer({configFile:false,root,plugins:[react()],logLevel:'error',
    server:{host:'127.0.0.1',port:0,strictPort:true}});
  await server.listen();
  const origin='http://127.0.0.1:'+server.httpServer.address().port;
  const executablePath=process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium-browser') ? '/usr/bin/chromium-browser' : undefined);
  browser=await chromium.launch({...(executablePath ? {executablePath} : {}),headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
  const context=await browser.newContext();
  await context.route('**/*',route=>route.request().url().startsWith(origin+'/') ? route.continue() : route.abort());
  await context.route('**/api/**',async route=>{
    const req=route.request(),u=new URL(req.url()),post=req.method()==='POST'?req.postDataJSON():null;
    let body,status=200;
    if(u.pathname==='/api/admin/photo-occurrence') body=currentView;
    else if(u.pathname==='/api/admin/manual-feeds' && req.method()==='GET') body={capability:'manual-feeds-v1',complete:true,feeds:(mode==='saved' || mode==='saved-google')?[{id:feedId,name:'Fixture feed',memberCount:mode==='saved-google'?3:2,playbackEnabled:false}]:[]};
    else if(u.pathname==='/api/admin/manual-feeds/prepare-local-selection') {
      prepares.push(post);body={capability:'local-selection-v1',reference:{source:'local',id:localId},sourceExpected:t('f')};
    } else if(u.pathname==='/api/admin/manual-feeds/preview') {
      body={capability:'manual-feeds-v1',name:post.name,canCreate:true,reason:null,revision:post.members.some(member=>member.source==='local')?previewStoreRevision+'.'+previewStamp:previewStoreRevision,members:post.members.map(reference=>({status:'resolved',reference}))};
    } else if(u.pathname==='/api/admin/manual-feeds' && req.method()==='POST') {
      creates.push(post);status=201;body={capability:'manual-feeds-v1',id:feedId,name:post.name,playbackEnabled:false,reconciled:false};
    } else if(u.pathname==='/api/admin/manual-feeds/'+feedId+'/playback') {
      body={capability:'manual-feed-playback-v1',id:feedId,enabled:false,revision:'r1'};
    } else if(u.pathname==='/api/admin/manual-feeds/'+feedId && req.method()==='GET') {
      body={capability:'manual-feeds-v1',id:feedId,name:'Fixture feed',members:mode==='saved-google' ? [
        {reference:{source:'google',id:'g1'},status:'resolved',observation:{position:0}},
        {reference:{source:'google',id:'g2'},status:'resolved',observation:{position:1}},
        {reference:{source:'google',id:'g3'},status:'resolved',observation:{position:2}}] : [
        {reference:{source:'local',id:localId},status:'resolved',observation:{pool:'A',position:0}},
        {reference:{source:'local',id:otherId},status:'resolved',observation:{pool:'B',position:0}}]};
    } else if(u.pathname==='/api/admin/manual-feeds/resolve-google-selection') {
      body={capability:'google-selection-v1',members:post.observations.map(item=>({source:'google',id:item.url.endsWith('g2')?'g2':'g1'}))};
    } else if(u.pathname==='/api/admin/manual-feeds/resolve-manual-selection') {
      resolves.push(post);body=mode==='saved-google'
        ? {capability:'manual-selection-v1',reference:{source:'google',id:'g1'},observation:{position:0}}
        : {capability:'manual-selection-v1',reference:{source:'local',id:localId},sourceExpected:t('f'),observation:{pool:'B',position:1}};
    } else if(u.pathname==='/api/admin/manual-feeds/'+feedId+'/members/move') {
      moves.push(post);body={capability:'manual-feed-move-v1',id:feedId,from:1,position:2,total:2,revision:'r2'};
    } else if(u.pathname==='/api/admin/manual-feeds/'+feedId+'/members/remove') {
      removes.push(post);body={capability:'manual-feed-remove-v1',id:feedId,removed:2,total:1,revision:'r2'};
    } else {status=404;body={error:'unexpected fixture request'};}
    await route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
  });
  const page=await context.newPage();
  const pageErrors=[];page.on('pageerror',e=>pageErrors.push(e.message));
  await page.goto(origin+'/'+path.basename(html));await page.getByRole('heading',{name:'Create a manual feed'}).waitFor();
  await page.getByRole('button',{name:'Review matching local rows'}).click();
  await page.getByLabel('Local row').waitFor();
  assert.equal(await page.locator('select option').count(),3,'only the two selected-pool rows plus placeholder');
  assert.match(await page.locator('body').innerText(),/Showing 3 of 3 matching rows/);
  assert.match(await page.locator('body').innerText(),/unreferenced photo is not protected/);
  await page.getByLabel('Local row').selectOption('1');await page.getByLabel('Feed name').fill('Synthetic choice');
  await page.getByRole('button',{name:'Prepare chosen row and preview'}).click();
  await page.getByRole('button',{name:'Discard preview'}).waitFor();
  assert.deepEqual(prepares[0],{scope:'local:A',url,occurrence:{index:1,expected:t('b'),savedExpected:t('b'),rawExpected:t('d')}});
  assert.equal(creates.length,0,'preview is not a feed save');
  await page.evaluate(()=>window.fixtureSelection([{url:'https://fixture.invalid/other',observedScopeId:'local:A'}]));
  await page.evaluate(item=>window.fixtureSelection([item]),local);
  await page.getByText('Selection changed; preview again before saving.').waitFor();
  assert.equal(await page.getByRole('button',{name:'Save manual feed'}).isDisabled(),true,'a preview cannot survive selection ABA');
  await page.getByRole('button',{name:'Discard preview'}).click();
  assert.equal(creates.length,0,'discard never sends create');
  previewStamp=t('e');
  await page.getByRole('button',{name:'Review matching local rows'}).click();await page.getByLabel('Local row').selectOption('1');
  await page.getByRole('button',{name:'Prepare chosen row and preview'}).click();
  await page.getByText(/Local preparation or preview was not confirmed/).waitFor();
  assert.equal(await page.getByRole('button',{name:'Save manual feed'}).count(),0,'a changed source stamp cannot reach save');
  previewStamp=t('f');
  await page.getByRole('button',{name:'Review matching local rows'}).click();await page.getByLabel('Local row').selectOption('1');
  await page.getByRole('button',{name:'Prepare chosen row and preview'}).click();await page.getByRole('button',{name:'Save manual feed'}).click();
  await page.getByText('Synthetic choice saved with playback disabled.').waitFor();assert.equal(creates.length,1);
  await page.getByRole('button',{name:'Review matching local rows'}).click();await page.getByLabel('Local row').waitFor();
  await page.evaluate(()=>window.fixtureSelection([{url:'https://fixture.invalid/other',observedScopeId:'local:A'}]));
  await page.evaluate(item=>window.fixtureSelection([item]),local);
  await page.getByText('Selection changed. Review the local rows again.').waitFor();
  assert.equal(await page.getByLabel('Local row').count(),0,'selection ABA invalidates the row review');
  await page.getByRole('button',{name:'Review matching local rows'}).click();await page.getByLabel('Local row').waitFor();
  await page.evaluate(()=>window.fixtureSelection([]));
  await page.getByText('Selection changed. Review the local rows again.').waitFor();
  assert.deepEqual(pageErrors,[],'clearing the selection does not crash the chooser');
  await page.evaluate(item=>window.fixtureSelection([item]),local);
  currentView={...view,count:25,occurrences:Array.from({length:20},(_,i)=>row('B',i,'a',4))};
  await page.getByRole('button',{name:'Review matching local rows'}).click();await page.getByLabel('Local row').waitFor();
  assert.match(await page.locator('body').innerText(),/Showing 20 of 25/);
  assert.equal(await page.locator('select option').count(),1);
  assert.equal(await page.getByRole('button',{name:'Prepare chosen row and preview'}).isDisabled(),true);
  await page.close();

  mode='saved';currentView=view;
  const p=await context.newPage();await p.goto(origin+'/'+path.basename(html));
  await p.getByRole('heading',{name:'Create a manual feed'}).waitFor();
  await p.evaluate(({feedId,url})=>window.fixtureSelection([{url,observedScopeId:'manual:'+feedId,title:'Fixture',pool:'A'}]),{feedId,url});
  await p.getByLabel('Feed name').fill('Current member copy');
  await p.getByRole('button',{name:'Preview manual feed'}).click();
  await p.getByRole('button',{name:'Save manual feed'}).waitFor();
  assert.equal(await p.getByRole('button',{name:'Save manual feed'}).isDisabled(),true,'copying a stale selection requires confirmation');
  await p.getByLabel('Use the current saved-feed member or members, even if different from the earlier selection').check();
  await p.getByRole('button',{name:'Save manual feed'}).click();
  await p.getByText('Current member copy saved with playback disabled.').waitFor();
  await p.getByText('Saved manual feeds',{exact:true}).click();
  const before=prepares.length;
  await p.getByRole('button',{name:'Review ordering selection in Fixture feed'}).click();
  await p.getByLabel('Move to position').waitFor();
  assert.equal(resolves.length,2,'copy and move each resolve the saved feed member');
  assert(resolves.every(value=>value.includeObservation===true),'display and guard come from one owner response');
  assert.equal(prepares.length,before,'manual-scope review does not assign or require globally unique URL');
  await p.getByLabel('Move to position').fill('2');
  assert.match(await p.locator('body').innerText(),/Earlier selection: A. Current saved-feed member: B, row 2/);
  assert.equal(await p.getByRole('button',{name:'Save photo order'}).isDisabled(),true,'a changed same-URL member requires explicit confirmation');
  await p.getByLabel('Use the current saved-feed member or members, even if different from the earlier selection').check();
  await p.evaluate(()=>window.fixtureSelection([{url:'https://fixture.invalid/other',observedScopeId:'local:A'}]));
  await p.getByText('Selection changed; cancel and review again.').waitFor();
  await p.evaluate(({feedId,url})=>window.fixtureSelection([{url,observedScopeId:'manual:'+feedId,title:'Fixture',pool:'A'}]),{feedId,url});
  await p.getByText('Selection changed; cancel and review again.').waitFor();
  assert.equal(await p.getByRole('button',{name:'Save photo order'}).isDisabled(),true,'membership review cannot survive selection ABA');
  await p.getByRole('button',{name:'Cancel order'}).click();
  await p.getByRole('button',{name:'Review ordering selection in Fixture feed'}).click();
  await p.getByLabel('Move to position').fill('2');
  await p.getByLabel('Use the current saved-feed member or members, even if different from the earlier selection').check();
  await p.getByRole('button',{name:'Save photo order'}).click();
  await p.getByText(/Moved the selected reference to position 2/).waitFor();
  assert.equal(moves.length,1);assert.equal(moves[0].member.id,localId);assert.equal(moves[0].sourceExpected,t('f'));
  await p.close();
  mode='saved-google';
  const g=await context.newPage();await g.goto(origin+'/'+path.basename(html));
  await g.getByRole('heading',{name:'Create a manual feed'}).waitFor();
  await g.evaluate(({feedId})=>window.fixtureSelection([{url:'/api/google-photos/media/g1',observedScopeId:'manual:'+feedId,title:'Fixture',pool:'A'}]),{feedId});
  await g.getByLabel('Feed name').fill('Current Google member');
  await g.getByRole('button',{name:'Preview manual feed'}).click();
  await g.getByRole('button',{name:'Save manual feed'}).waitFor();
  assert.match(await g.locator('body').innerText(),/Earlier selection: A. Current saved-feed member: Google Photos, row 1/);
  assert.equal(await g.getByRole('button',{name:'Save manual feed'}).isDisabled(),true,'a changed source requires explicit confirmation');
  await g.getByLabel('Use the current saved-feed member or members, even if different from the earlier selection').check();
  await g.getByRole('button',{name:'Save manual feed'}).click();
  await g.getByText('Current Google member saved with playback disabled.').waitFor();
  await g.close();

  const m=await context.newPage();await m.goto(origin+'/'+path.basename(html));
  await m.getByRole('heading',{name:'Create a manual feed'}).waitFor();
  await m.evaluate(({feedId})=>window.fixtureSelection([
    {url:'/api/google-photos/media/g1',observedScopeId:'manual:'+feedId,title:'First',pool:'A'},
    {url:'/api/google-photos/media/g2',observedScopeId:'manual:'+feedId,title:'Second',pool:'B'}]),{feedId});
  await m.getByLabel('Feed name').fill('Multiple current members');
  previewStoreRevision='r2';
  await m.getByRole('button',{name:'Preview manual feed'}).click();
  await m.getByText('Preview unavailable. Check the name and photo references, then retry.').waitFor();
  assert.equal(await m.getByRole('button',{name:'Save manual feed'}).count(),0,'a changed feed revision cannot become the multi-item preview');
  previewStoreRevision='r1';
  await m.getByRole('button',{name:'Preview manual feed'}).click();
  await m.getByRole('button',{name:'Save manual feed'}).waitFor();
  assert.match(await m.locator('body').innerText(),/First · Earlier selection: A/);
  assert.match(await m.locator('body').innerText(),/Second · Earlier selection: B/);
  const references=m.getByText('Current Google reference',{exact:true});
  assert.equal(await references.count(),2);await references.nth(0).click();await references.nth(1).click();
  assert.equal(await m.locator('code').nth(0).innerText(),'g1');assert.equal(await m.locator('code').nth(1).innerText(),'g2');
  assert.equal(await m.getByRole('button',{name:'Save manual feed'}).isDisabled(),true,'multi-item current members require confirmation');
  await m.getByLabel('Use the current saved-feed member or members, even if different from the earlier selection').check();
  await m.getByRole('button',{name:'Save manual feed'}).click();
  await m.getByText('Multiple current members saved with playback disabled.').waitFor();
  await m.getByText('Saved manual feeds',{exact:true}).click();
  await m.getByRole('button',{name:'Review removing selection from Fixture feed'}).click();
  await m.getByText(/2 in this feed/).waitFor();
  assert.equal(await m.getByRole('button',{name:'Remove from this feed'}).isDisabled(),true,'multi-item removal requires current-member confirmation');
  await m.getByLabel('Use the current saved-feed member or members, even if different from the earlier selection').check();
  await m.getByRole('button',{name:'Remove from this feed'}).click();
  await m.getByText(/Removed 2 photo references/).waitFor();
  assert.equal(removes.length,1);assert.deepEqual(removes[0].members.map(member=>member.id),['g1','g2']);
  await m.evaluate(({feedId})=>window.fixtureSelection([
    {url:'/api/google-photos/media/g1',observedScopeId:'google-cache',title:'Cache',pool:'Google Photos'},
    {url:'/api/google-photos/media/g2',observedScopeId:'manual:'+feedId,title:'Manual second',pool:'B'}]),{feedId});
  await m.getByLabel('Feed name').fill('Mixed scopes');
  await m.getByRole('button',{name:'Preview manual feed'}).click();
  await m.getByRole('button',{name:'Save manual feed'}).waitFor();
  assert.equal(await m.getByText('Current Google reference',{exact:true}).count(),1);
  await m.getByText('Current Google reference',{exact:true}).click();
  assert.equal(await m.locator('code').innerText(),'g2','manual member follows its original selection index');
  assert.equal(await m.getByRole('button',{name:'Save manual feed'}).isDisabled(),true);
  await m.getByRole('button',{name:'Discard preview'}).click();
  console.log('PASS duplicate local choice: explicit row, preview/cancel/save, ABA, truncation, single/multiple current-source confirmation and saved-feed edits');
 } finally {
  if(browser)await browser.close();if(server)await server.close();
  for(const f of [html,jsx]){try{fs.unlinkSync(f);}catch(e){if(e.code!=='ENOENT'){console.error('Fixture cleanup failed:',e.message);process.exitCode=1;}}}
 }
})().catch(e=>{console.error(e);process.exitCode=1;});
