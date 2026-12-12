'use strict';

const QWatchDecisions = (() => {
  function integer(value, max) {
    if (!Number.isInteger(value) || value < 0 || value > max) throw new RangeError('Outside the allowed range');
  }

  function sponsorResult({orders, margin, funded, staffing}) {
    integer(orders, 10); integer(margin, 100); integer(funded, 10); integer(staffing, 1000);
    const cost = 4 * funded + staffing;
    return {net:orders * margin - cost, breakEven:margin ? Math.ceil(cost / margin) : null};
  }

  function inZone({x,y,near}, zone) {
    return near && x >= zone.left && x <= zone.right && y >= zone.top && y <= zone.bottom;
  }

  function queueStep(previous, {now, zone, points, width, height}) {
    if (previous && now - previous.lastAt >= 5000) previous = null;
    const startedAt = previous?.startedAt ?? now;
    const crossings = previous ? previous.crossings.filter(at => at > now - 60000) : [];
    const prior = previous ? previous.tracks.filter(t => now - t.at <= 2000) : [];
    const current = points.filter(p => inZone(p, zone));
    const candidates = [], limit = .15 * Math.hypot(width,height);
    for (let i = 0; i < prior.length; i++) {
      for (let j = 0; j < current.length; j++) {
        const distance = Math.hypot((current[j].x-prior[i].x)*width, (current[j].y-prior[i].y)*height);
        if (distance <= limit) candidates.push({i,j,distance});
      }
    }
    candidates.sort((a,b) => a.distance-b.distance || a.i-b.i || a.j-b.j);
    const matches = new Map(), used = new Set();
    for (const {i,j} of candidates) {
      if (!matches.has(i) && !used.has(j)) { matches.set(i,j); used.add(j); }
    }
    let waiting = 0;
    function sight({x,y}, old) {
      const level = (y-zone.top)/(zone.bottom-zone.top);
      if (level < .8) waiting++;
      const above = level < .75 ? (old?.above || 0) + 1 : 0;
      const ready = above >= 2 || !!old?.ready;
      let crossed = !!old?.crossed;
      if (ready && !crossed && level > .85) { crossings.push(now); crossed = true; }
      return {x,y,at:now,above,ready,crossed};
    }
    // Keep prior order for deterministic tie breaks. Unmatched tracks don't add occupancy.
    const tracks = prior.map((t,i) => matches.has(i) ? sight(current[matches.get(i)],t) : t);
    current.forEach((point,j) => { if (!used.has(j)) tracks.push(sight(point)); });
    const perMinute = crossings.length;
    const waitMinutes = now-startedAt >= 60000 && perMinute >= 3 ? waiting/perMinute : null;
    return {tracks,crossings,startedAt,lastAt:now,count:current.length,waiting,perMinute,waitMinutes};
  }

  function artistTrip({walk,wait,service,back,minutesLeft}) {
    const total = walk + wait + service + back;
    const required = Math.ceil(total) + 3;
    const spare = minutesLeft - required;
    return {total,required,spare,fits:spare >= 0};
  }

  function createRushComparison({main, beach, walk}) {
    const snapshot = ({people,avg,tills,max}) => ({people,avg,tills,max});
    const startMain = snapshot(main), startBeach = snapshot(beach);
    function serve(lane) {
      lane.credit += 60 * lane.tills;
      const served = Math.min(lane.people, Math.floor(lane.credit / lane.avg));
      lane.people -= served;
      lane.credit = lane.people ? lane.credit - served * lane.avg : 0;
      return served;
    }
    return function compareRush({arrivals, adoption, redemption}) {
      integer(arrivals,200); integer(adoption,100); integer(redemption,100);
      return [0,1,2].map(strategy => {
        const a = {...startMain,credit:0}, b = {...startBeach,credit:0};
        if (strategy) a.tills = Math.min(a.max,a.tills+1);
        const km = a.avg/(60*a.tills), kb = b.avg/(60*b.tills);
        let peakWait = 0, served = 0, arrived = 0;
        const minutes = [];
        for (let i=1; i<=15; i++) {
          const cumulative = Math.floor(arrivals * Math.min(i,5)/5);
          const incoming = cumulative - arrived;
          arrived = cumulative;
          a.people += incoming;
          const gap = a.people*km - b.people*kb;
          const moved = strategy === 2 && gap > walk ? Math.min(
            Math.floor(incoming*adoption*redemption/10000), Math.max(0, Math.floor(gap/(km+kb)))) : 0;
          a.people -= moved; b.people += moved;
          const mainWait = a.people*km, beachWait = b.people*kb;
          peakWait = Math.max(peakWait,mainWait,beachWait);
          const orders = serve(a) + serve(b);
          served += orders;
          minutes.push({arrivals:incoming, moved, mainWait, beachWait, mainRemaining:a.people,
            beachRemaining:b.people, served:orders});
        }
        return {peakWait,served,remaining:a.people+b.people,minutes};
      });
    };
  }

  return {sponsorResult, inZone, queueStep, artistTrip, createRushComparison};
})();

if (typeof module !== 'undefined') module.exports = QWatchDecisions;
