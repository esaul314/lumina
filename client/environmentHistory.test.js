import test from 'node:test';
import assert from 'node:assert/strict';
import {projectIndoorSparkline, updateIndoorEnvironment} from './src/state/environmentHistory.js';
test('observations preserve explicit, missing and long gaps', () => {
 const observedAt='2026-01-02T00:00:00.000Z', device='env-v1-'+'a'.repeat(64), source='sensor';
 const samples=[[0,20,40,false],[1,30,null,false],[2,null,60,false],[3,40,70,true],[5,50,80,false]].map(([h,temperatureC,humidityPercent,gapBefore])=>({observedAt:new Date(Date.parse('2026-01-01T00:00:00.000Z')+h*3600000).toISOString(),temperatureC,humidityPercent,gapBefore}));
 const environment={enabled:true,stale:false,source,device,observedAt,units:{temperature:'C'},sparkline:{status:'observed',source,device,observedAt,from:'2026-01-01T00:00:00.000Z',to:observedAt,latitude:1,longitude:2,samples}};
 const before=structuredClone(environment);
 const result=projectIndoorSparkline(environment,{location:{lat:1,lon:2}},Date.parse(observedAt));
 assert.equal(result.status,'sparse');
 assert.equal(result.series[0].path,'M2.00,26.00 L6.00,18.00');
 assert.deepEqual(result.series[0].singletons,[{x:14,y:10},{x:22,y:2}]);
 assert.equal(result.series[1].path,'');
 assert.equal(result.series[1].singletons.length,4);
 assert.match(result.summary,/gaps are not interpolated/);
 assert.deepEqual(environment,before);
});

test('connects readings exactly 90 minutes apart but not one millisecond later', () => {
 const observedAt = '2026-01-02T00:00:00.000Z', device = 'env-v1-' + 'b'.repeat(64), source = 'sensor';
 const from = '2026-01-01T00:00:00.000Z';
 const project = interval => {
  const samples = [0, interval].map((offset, index) => ({
   observedAt: new Date(Date.parse(from) + offset).toISOString(),
   temperatureC: index * 20, humidityPercent: index * 100, gapBefore: false
  }));
  return projectIndoorSparkline({
   enabled: true, stale: false, source, device, observedAt, units: { temperature: 'C' },
   sparkline: { status: 'observed', source, device, observedAt, from, to: observedAt, latitude: 1, longitude: 2, samples }
  }, { location: { lat: 1, lon: 2 } }, Date.parse(observedAt));
 };
 const connected = project(90 * 60 * 1000);
 assert.equal(connected.series[0].path, 'M2.00,26.00 L8.00,2.00');
 assert.equal(connected.series[0].singletons.length, 0);
 const separated = project(90 * 60 * 1000 + 1);
 assert.equal(separated.series[0].path, '');
 assert.deepEqual(separated.series[0].singletons, [{ x: 2, y: 26 }, { x: 8.000001111111111, y: 2 }]);
});

test('history stays current at ten minutes and becomes stale immediately afterward', () => {
 const observedAt = '2026-01-02T00:00:00.000Z';
 const device = 'env-v1-' + 'd'.repeat(64), source = 'sensor';
 const from = '2026-01-01T00:00:00.000Z';
 const samples = [0, 1, 3, 4].map((hour, index) => ({
  observedAt: new Date(Date.parse(from) + hour * 3600000).toISOString(),
  temperatureC: 20 + index * 10, humidityPercent: 40 + index * 10, gapBefore: false
 }));
 const current = { enabled: true, stale: false, observedAt, source, device, units: { temperature: 'C' },
  sparkline: { status: 'observed', source, device, observedAt, from, to: observedAt,
   latitude: 1, longitude: 2, samples } };
 const settings = { location: { lat: 1, lon: 2 } };
 const boundary = projectIndoorSparkline(current, settings, Date.parse(observedAt) + 600000);
 assert.equal(boundary.status, 'sparse');
 assert.equal(boundary.series[0].path, 'M2.00,26.00 L6.00,18.00 M14.00,10.00 L18.00,2.00');
 assert.deepEqual(boundary.series[0].singletons, []);
 // Characterize current label behavior separately from path segmentation.
 assert.equal(boundary.text, '4 obs · partial · independent scales');
 assert.equal(boundary.compactText, '4 obs · partial');
 const flagged = { ...current, sparkline: { ...current.sparkline,
  samples: samples.map((sample, index) => index === 2 ? { ...sample, gapBefore: true } : sample) } };
 const flaggedProjection = projectIndoorSparkline(flagged, settings, Date.parse(observedAt) + 600000);
 assert.equal(flaggedProjection.text, '4 obs · partial · gaps · independent scales');
 assert.equal(flaggedProjection.compactText, '4 obs · partial · gaps');
 assert.equal(flaggedProjection.series[0].path, boundary.series[0].path);
 assert.equal(projectIndoorSparkline(current, settings, Date.parse(observedAt) + 600001).status, 'stale');
});

test('projects Fahrenheit and clamps a constant zero-humidity scale', () => {
 const observedAt = '2026-01-02T00:00:00.000Z', from = '2026-01-01T00:00:00.000Z';
 const device = 'env-v1-' + 'c'.repeat(64), source = 'sensor';
 const environment = {
  enabled: true, stale: false, source, device, observedAt, units: { temperature: 'F' },
  sparkline: { status: 'observed', source, device, observedAt, from, to: observedAt,
   latitude: 1, longitude: 2,
   samples: [{ observedAt: from, temperatureC: 0, humidityPercent: 0, gapBefore: false }] }
 };
 const chart = projectIndoorSparkline(environment, { location: { lat: 1, lon: 2 } }, Date.parse(observedAt));
 assert.equal(chart.series[0].observedRange, '32.0–32.0');
 assert.equal(chart.series[0].unit, '°F');
 assert.equal(chart.series[1].scale, '0.0–0.5');
 assert.equal(chart.series[1].count, 1);
});

test('rejects incompatible locations and out-of-order or duplicate samples', () => {
 const observedAt = '2026-01-02T00:00:00.000Z', from = '2026-01-01T00:00:00.000Z';
 const device = 'env-v1-' + 'd'.repeat(64), source = 'sensor';
 const row = at => ({ observedAt: at, temperatureC: 20, humidityPercent: 50, gapBefore: false });
 const environment = {
  enabled: true, stale: false, source, device, observedAt,
  sparkline: { status: 'observed', source, device, observedAt, from, to: observedAt,
   latitude: 1, longitude: 2, samples: [row(from), row('2026-01-01T01:00:00.000Z')] }
 };
 const now = Date.parse(observedAt);
 assert.equal(projectIndoorSparkline(environment, { location: { lat: 2, lon: 2 } }, now).status, 'unavailable');
 for (const samples of [[row(from), row(from)], [...environment.sparkline.samples].reverse()]) {
  assert.equal(projectIndoorSparkline({ ...environment, sparkline: { ...environment.sparkline, samples } },
   { location: { lat: 1, lon: 2 } }, now).status, 'unavailable');
 }
});

test('indoor observation frontier rejects old replies only for a valid same-context timestamp', () => {
 const now = Date.parse('2026-01-02T00:00:00.000Z');
 const base = {enabled:true, stale:false, device:'env-v1-'+'a'.repeat(64), source:'sensor',
  observedAt:'2026-01-01T23:59:00.000Z', sparkline:{status:'unavailable',samples:[]}};
 const older = {...base, observedAt:'2026-01-01T23:58:00.000Z'};
 const current = {...base};
 assert.equal(updateIndoorEnvironment(current, older, now), current);
 for (const latestObservedAt of [null, 'invalid', '2026-01-02T00:01:00.000Z']) {
  const reset = {...base, latestObservedAt};
  assert.notEqual(updateIndoorEnvironment(reset, older, now), reset);
 }
 const differentDevice = {...older, device:'env-v1-'+'b'.repeat(64)};
 assert.notEqual(updateIndoorEnvironment(current, differentDevice, now), current);
});
