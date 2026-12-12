'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const decisions = require('../brand/decisions');

test('Additional orders, not redemptions, generate margin. Break-even is not profit.', () => {
  const inputs = {orders:2, margin:12, funded:3, staffing:0};
  const calc = overrides => decisions.sponsorResult({...inputs,...overrides});
  assert.deepEqual(calc({}), {net:12,breakEven:1});
  assert.deepEqual(calc({orders:1}), {net:0,breakEven:1});
  assert.deepEqual(calc({margin:0}), {net:-12,breakEven:null});
  assert.deepEqual(calc({staffing:13}), {net:-1,breakEven:3});
  assert.deepEqual(calc({orders:10,margin:100,funded:10,staffing:1000}), {net:-40,breakEven:11});
  for (const bad of [{orders:''},{orders:11},{margin:-1},{margin:101},{funded:1.2},{funded:11},{staffing:1001},{staffing:NaN}])
    assert.throws(() => calc(bad), RangeError);
});

const frame = {width:1600,height:900,zone:{left:0,top:0,right:1,bottom:1}};
const point = (y,x=.5,near=true) => ({x,y,near});
const step = (previous,now,...points) => decisions.queueStep(previous,{...frame,now,points});

test('Zone boundaries are inclusive; near filter, service row and ghosts are distinct', () => {
  const zone = {left:.1,right:.9,top:.1,bottom:.9};
  const initial = decisions.queueStep(null,{...frame,now:0,zone,points:[point(.1,.1),point(.9,.9),point(.2,.099),point(.5,.4,false)]});
  assert.equal(initial.count,2); assert.equal(initial.waiting,1);
  const gap = step(initial,2000);
  assert.equal(gap.count,0); assert.equal(gap.tracks.length,2);
  assert.equal(step(gap,2001).tracks.length,0);
  assert.equal(step(initial,300,point(.1,.28)).tracks.length,3); // 18% horizontal exceeds 15% diagonal
  assert.equal(step(initial,300,point(.3,.1)).tracks.length,2);
});

test('Only an armed forward crossing counts; jitter and a return cannot count twice', () => {
  let s = null, now = 0;
  for (const y of [.76,.81,.79,.87,.7,.73,.8]) s = step(s,now+=300,point(y));
  assert.equal(s.perMinute,0);
  const once = step(s,now+=300,point(.87));
  assert.equal(once.perMinute,1); assert.equal(s.perMinute,0);
  s = once;
  for (const y of [.81,.7,.73,.8,.87]) s = step(s,now+=300,point(y));
  assert.equal(s.perMinute,1);
  assert.equal(step(s,now+5000,point(.7)).perMinute,0);
  const armed = step(step(null,0,point(.7)),500,point(.73));
  assert.equal(step(armed,2501,point(.87)).perMinute,0);
  const tie = step(armed,1000,point(.87),point(.87));
  assert.equal(tie.count,2); assert.equal(tie.perMinute,1);
  assert.equal(tie.tracks[0].crossed,true);
});

test('Throughput needs a full minute and three recent crossings; exact 60s edge expires', () => {
  for (const n of [2,3]) {
    let s = step(null,0);
    for (const [i,y] of [.70,.73,.80,.87].entries())
      s = step(s,(i+1)*500,...[.2,.5,.8].slice(0,n).map(x=>point(y,x)));
    for (let now=4000;now<60000;now+=2000) s=step(s,now,point(.25));
    assert.equal(s.waitMinutes,null);
    s=step(s,60000,point(.25));
    assert.equal(s.perMinute,n); assert.equal(s.waitMinutes,n===3 ? 1/3 : null);
    assert.equal(step(s,65000,point(.25)).waitMinutes,null);
    assert.equal(step(s,62000).perMinute,0);
  }
});

test('Return trips add the buffer after rounding once, and accept exact equality', () => {
  const trip = minutesLeft => decisions.artistTrip({walk:3, wait:5, service:1, back:3, minutesLeft});
  assert.deepEqual(trip(18), {total:12,required:15,spare:3,fits:true});
  assert.deepEqual(trip(14), {total:12,required:15,spare:-1,fits:false});
  assert.equal(trip(15).fits,true);
  assert.deepEqual(decisions.artistTrip({walk:1.25,wait:2.25,service:.5,back:1.25,minutesLeft:9}),
    {total:5.25,required:9,spare:0,fits:true});
});

const lane = (people,avg=90,tills=1,max=3) => ({people,avg,tills,max});
const rushInputs = {arrivals:26,adoption:100,redemption:100};

test('The same snapshot gives identical independent responses and conserves whole people every minute', () => {
  const main = lane(26), beach = lane(2,70);
  const compare = decisions.createRushComparison({main,beach,walk:2});
  const initial = compare(rushInputs);
  assert.deepEqual(main,lane(26)); assert.deepEqual(beach,lane(2,70));
  main.people = 0; beach.avg = 200;
  assert.deepEqual(compare(rushInputs),initial);
  assert.deepEqual(initial[0].minutes.slice(0,6).map(m=>m.arrivals),[5,5,5,5,6,0]);
  assert.equal(initial[2].minutes[0].moved,5);
  for (const arrivals of [0,26,200]) {
    for (const scenario of compare({...rushInputs,arrivals})) {
      let total = 28, served = 0;
      assert.equal(scenario.minutes.length,15);
      for (const m of scenario.minutes) {
        assert.ok([m.moved,m.served,m.arrivals,m.mainRemaining,m.beachRemaining].every(n=>Number.isInteger(n) && n>=0));
        assert.ok(m.moved<=m.arrivals);
        total += m.arrivals - m.served; served += m.served;
        assert.equal(m.mainRemaining+m.beachRemaining,total);
      }
      assert.equal(scenario.served,served); assert.equal(scenario.remaining,total);
      assert.equal(scenario.served+scenario.remaining,28+arrivals);
    }
  }
  for (const bad of [{arrivals:201},{arrivals:NaN},{adoption:-1},{redemption:101},{adoption:2.5}])
    assert.throws(()=>compare({...rushInputs,...bad}), RangeError);
});

test('Redirects respect both percentages, the walking threshold and equalization without a forced minimum', () => {
  const compare = walk => decisions.createRushComparison({main:lane(0,60,1,1),beach:lane(0,60),walk});
  const [base,extra,redirect] = compare(1)(rushInputs);
  assert.deepEqual(extra,base);
  assert.equal(redirect.minutes[0].moved,2);
  assert.equal(redirect.minutes[0].mainWait,3); assert.equal(redirect.minutes[0].beachWait,2);
  assert.equal(compare(5)(rushInputs)[2].minutes[0].moved,0);
  for (const controls of [{adoption:0},{redemption:0},{adoption:10,redemption:10}]) {
    const [,extra,redirect] = compare(0)({...rushInputs,...controls});
    assert.deepEqual(redirect,extra);
  }
});

test('Fractional service carries while busy but no idle capacity is banked', () => {
  const compare = decisions.createRushComparison({main:lane(0,90),beach:lane(0),walk:1});
  const [base,extra] = compare({...rushInputs,arrivals:1});
  assert.equal(base.minutes[4].mainRemaining,1);
  assert.equal(base.minutes[5].served,1);
  assert.equal(extra.minutes[4].served,1);
  assert.equal(base.peakWait,1.5);
  assert.deepEqual(compare({...rushInputs,arrivals:5})[0].minutes.slice(0,3).map(m=>m.served),[0,1,1]);
});
