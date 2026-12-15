import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcileStatePatch } from './src/state/actionPlans.js';

test('reconciles an independent setting without replacing a newer photo', () => {
  const current={alignTimeOfDay:false,alignWeather:false,activePhoto:{url:'b'},
    config:{alignTimeOfDay:false,alignWeather:false,theme:'newer'}};
  const confirmed={alignTimeOfDay:true,alignWeather:true,activePhoto:{url:'a'}};
  assert.deepEqual(reconcileStatePatch(current,confirmed,{alignWeather:true}),
    {...current,alignWeather:true,config:{...current.config,alignWeather:true}});
  assert.equal(current.alignWeather,false);
});

test('merges only requested widgets and leaves other settings untouched', () => {
  const current={theme:'newer',widgets:{clock:true,weather:false},
    config:{theme:'newer',widgets:{clock:true,weather:false}}};
  const confirmed={theme:'old',widgets:{clock:false,weather:true}};
  assert.deepEqual(reconcileStatePatch(current,confirmed,{widgets:{weather:true}}),
    {...current,widgets:{clock:true,weather:true},config:{...current.config,widgets:{clock:true,weather:true}}});
  assert.deepEqual(reconcileStatePatch(current,{widgets:{}},{widgets:{weather:true}}),current);
});

test('applies a manual location as one setting, never mixed coordinates', () => {
  const current={manualLocation:{lat:3,lon:2,city:'A'},theme:'newer',
    config:{manualLocation:{lat:3,lon:2,city:'A'},theme:'newer'}};
  const confirmed={manualLocation:{lat:4,lon:5,city:'B'},theme:'old'};
  assert.deepEqual(reconcileStatePatch(current,confirmed,{manualLocation:confirmed.manualLocation}),
    {...current,manualLocation:confirmed.manualLocation,config:{...current.config,manualLocation:confirmed.manualLocation}});
  assert.deepEqual(reconcileStatePatch(current,{}, {manualLocation:confirmed.manualLocation}),current);
});

test('keeps existing last-receipt behavior for the same requested setting', () => {
  const first=reconcileStatePatch({slideshowInterval:120000},{slideshowInterval:60000},{slideshowInterval:60000});
  const second=reconcileStatePatch(first,{slideshowInterval:300000},{slideshowInterval:300000});
  assert.equal(second.slideshowInterval,300000);
});

test('treats equal manual location values as the same observation', () => {
  const current={manualLocation:{lat:4,lon:5,city:'B'},
    config:{manualLocation:{lat:4,lon:5,city:'B'}}};
  const confirmed={manualLocation:{lat:4,lon:5,city:'B'}};
  assert.strictEqual(reconcileStatePatch(current,confirmed,{manualLocation:confirmed.manualLocation}),current);
  assert.notStrictEqual(reconcileStatePatch(current,{manualLocation:{lat:6,lon:5,city:'B'}},
    {manualLocation:confirmed.manualLocation}),current);
});

test('reconciles screen intent and its runtime mirror without replacing unrelated observations', () => {
  const current={screensaverActive:false,activePhoto:{url:'new'},runtime:{
    screensaverActive:false,manualOverride:false,browserRunning:false,weather:'new'}};
  const confirmed={screensaverActive:true,activePhoto:{url:'old'},runtime:{
    screensaverActive:true,manualOverride:true,browserRunning:true,weather:'old'}};
  const result=reconcileStatePatch(current,confirmed,{screensaverActive:true});
  assert.deepEqual(result,{...current,screensaverActive:true,
    runtime:{...current.runtime,screensaverActive:true}});
  assert.equal(current.runtime.screensaverActive,false);
  assert.deepEqual(reconcileStatePatch({runtime:{}},confirmed,{screensaverActive:true}),
    {screensaverActive:true,runtime:{}});
});


test('a setting receipt must contain every requested field and widget', async () => {
  const { hasRequestedStateFields } = await import('./src/state/actionPlans.js');
  assert.equal(hasRequestedStateFields({theme:'Zen',widgets:{clock:true}}, {theme:'Zen',widgets:{clock:true}}),true);
  assert.equal(hasRequestedStateFields({theme:'Zen',widgets:{}}, {widgets:{clock:true}}),false);
  assert.equal(hasRequestedStateFields({widgets:{clock:true}}, {theme:'Zen'}),false);
  assert.equal(hasRequestedStateFields(null, {theme:'Zen'}),false);
});
