import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getPhotoCropDimensions } from './src/state/photoCrop.js';

test('crop geometry interpolates contain, cover and extra zoom', () => {
  const cases = [
    [{imageRatio:1,frameWidth:1600,frameHeight:900,cropPercent:0},{width:900,height:900}],
    [{imageRatio:1,frameWidth:1600,frameHeight:900,cropPercent:50},{width:1250,height:1250}],
    [{imageRatio:1,frameWidth:1600,frameHeight:900,cropPercent:100},{width:1600,height:1600}],
    [{imageRatio:1,frameWidth:1600,frameHeight:900,cropPercent:200},{width:2300,height:2300}],
    [{imageRatio:2,frameWidth:1600,frameHeight:900,cropPercent:0},{width:1600,height:800}],
    [{imageRatio:2,frameWidth:1600,frameHeight:900,cropPercent:50},{width:1700,height:850}],
    [{imageRatio:2,frameWidth:1600,frameHeight:900,cropPercent:100},{width:1800,height:900}],
    [{imageRatio:2,frameWidth:1600,frameHeight:900,cropPercent:200},{width:2000,height:1000}],
    [{imageRatio:0.5,frameWidth:936,frameHeight:1048,cropPercent:50},{width:730,height:1460}],
    [{imageRatio:16/9,frameWidth:1600,frameHeight:900,cropPercent:200},{width:1600,height:900}],
    [{imageRatio:2,frameWidth:100.5,frameHeight:50,cropPercent:100},{width:100.5,height:50.25}]
  ];
  cases.forEach(([input,expected])=>assert.deepEqual(getPhotoCropDimensions(input),expected));
});

// Preserve the arithmetic order formerly repeated in the five views.
const previousDimensions = ({imageRatio,frameWidth,frameHeight,cropPercent}) => {
  const frameRatio=frameWidth/frameHeight;
  let width,height;
  if (imageRatio<frameRatio) {
    const contain=frameHeight, cover=frameWidth/imageRatio;
    height=contain+(cover-contain)*(cropPercent/100);
    width=height*imageRatio;
  } else {
    const contain=frameWidth, cover=frameHeight*imageRatio;
    width=contain+(cover-contain)*(cropPercent/100);
    height=width/imageRatio;
  }
  return {width,height};
};

test('shared geometry retains the previous arithmetic for varied inputs', () => {
  const ratios=[0,0.5,1,16/9,2,Infinity,NaN];
  const widths=[0,1,100.5,320,1920], heights=[0,1,50,180,1080];
  const crops=[undefined,null,-1,0,50.5,'50',100,200,Infinity,NaN];
  const cases=ratios.flatMap(imageRatio=>widths.flatMap(frameWidth=>heights.flatMap(frameHeight=>
    crops.map(cropPercent=>({imageRatio,frameWidth,frameHeight,cropPercent})))));
  cases.forEach(input=>assert.deepEqual(getPhotoCropDimensions(input),previousDimensions(input)));
});
