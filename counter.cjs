'use strict';
const fs=require('node:fs'),assert=require('node:assert/strict'),{Worker,workerData,parentPort}=require('node:worker_threads');
const root=__dirname+'/patio-v1.61.',previous=root+'57-',prefix=root+'58-';
const game=require(previous+'solver.cjs'),release=require('./results.json');
const hash=f=>require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const diagnostic=process.argv.includes('diagnose');
const prior=v=>game.scripted(v,'regular');
function statistic(){
  let sum=0,sq=0,n=0;
  return {add(x){n++;sum+=x;sq+=x*x;},read(){
    const mean=sum/n,se=Math.sqrt(Math.max(0,sq/n-mean*mean)/(n-1));
    return {n,mean,se};
  }};
}
function matches(n,seed,games,players,opponent,learner){
  const deal=game.random(seed),draw=game.random(seed+139087),keys=Object.keys(players),stats=keys.map(statistic);
  const counts=Array.from({length:6},()=>[0,0,0]);
  for(let j=0;j<games;j++){
    const hand=game.deal(n,deal),seat=j%n,stack=[35,50,100][Math.floor(j/n)%3],state=game.start(n,stack);
    const action=draw()*4294967296;
    let base;
    for(const [k,key] of keys.entries()){
      const end=game.play(hand,state,(v,i)=>i===seat?players[key](v):opponent(v,i,j),game.random(action),k?key==='act'&&learner?(s,v,a)=>{
        if(s.actor!==seat)learner.observe(v,a);
      }:null:(s,v,a)=>{
        if(s.actor!==seat)counts[v.st?3+Math.min(2,v.raises):Math.min(2,v.raises)][a>1?2:a]++;
      });
      const paid=game.payoff(hand,end,seat);
      if(!k)base=paid;
      stats[k].add(k?paid-base:paid);
    }
  }
  return {...Object.fromEntries(keys.map((key,i)=>[key,stats[i].read()])),counts};
}
function diagnose(n){
  const seed=1729374+n*87109;
  const {book}=game.train(n,55000,seed);
  const counter=game.train(n,35000,seed+13921,book).book;
  const old=v=>game.policy(book,v);
  const players={old,prior};
  const masks={
    pre:v=>!v.st,flop:v=>v.st===1,turn:v=>v.st===2,river:v=>v.st===3,
    open:v=>!v.st&&!v.raises,vsOpen:v=>!v.st&&v.raises===1,vsThree:v=>!v.st&&v.raises>1,
    bet:v=>v.st&&!v.price,call:v=>v.st&&v.price,weakOpen:v=>!v.st&&!v.raises&&v.q<.55,
    weakPost:v=>v.st&&v.q<.55,strongPost:v=>v.st&&v.q>=.75
  };
  for(const [k,f] of Object.entries(masks))players[k]=v=>f(v)?prior(v):old(v);
  return {n,counter:matches(n,seed+213510,21000,players,v=>game.policy(counter,v)),
    pressure:matches(n,seed+124217,9000,players,v=>game.scripted(v,'pressure'))};
}
const candidate=require(prefix+'solver.cjs');
function runTrial(n,seed,it,games){
  const {book,updates}=candidate.train(n,it,seed);
  assert(updates.every(x=>x>0));
  const old=v=>game.policy(book,v);
  const counter=game.train(n,Math.ceil(it/2),seed+69037,book).book;
  const fresh=candidate.response(n,Math.ceil(it/2),seed+69037,candidate.player(book,false).freeze());
  const opponents={counter:v=>game.policy(counter,v),fresh,self:old,pressure:v=>game.scripted(v,'pressure'),
    selective:v=>game.scripted(v,'selective'),trap:v=>game.scripted(v,'trap')};
  const cycle=[opponents.counter,opponents.trap,opponents.self,opponents.pressure,opponents.fresh,opponents.selective];
  opponents.mixed=(v,i,j)=>cycle[(i+Math.floor(j/480))%cycle.length](v);
  opponents.switch=(v,i,j)=>cycle[Math.floor(j/300)%cycle.length](v);
  const verify=game.random(seed+319551);
  const unit=candidate.player(book),observer=candidate.player(book);
  if(n<=3){
    const faced={st:0,price:.25,raises:1};
    const random=game.random(seed+5206);
    for(let i=0;i<24;i++){
      const s=game.start(n),d=game.deal(n,random);
      game.play(d,s,v=>{
        const p=observer.act(v);
        assert.deepEqual(p,old(v));
        return p;
      },random);
      observer.observe(faced,i%2?1:2);
    }
    for(let j=0;j<160;j++){
      observer.observe(faced,j%2?1:2);
      observer.observe({...faced,raises:2},1);
    }
    assert.equal(observer.snapshot().trust,0);
    for(let j=0;j<300;j++)observer.observe(faced,2);
    assert.equal(observer.snapshot().edge,1);
    for(let j=0;j<300;j++)observer.observe(faced,1);
    assert.equal(observer.snapshot().edge,0);
  }
  const clean=candidate.player(book);
  for(let j=0;j<120;j++){
    const d=game.deal(n,verify);
    game.play(d,game.start(n),v=>unit.act(v),verify,(s,v,a,p)=>{
      assert.equal(p.length,v.actions.length);
      assert(p.every(x=>Number.isFinite(x)&&x>=0&&x<=1));
      assert(Math.abs(p.reduce((x,y)=>x+y,0)-1)<1e-9);
      const snapshot=unit.freeze();
      assert.deepEqual(p,snapshot(v));
      unit.observe(v,a);
      assert.deepEqual(p,snapshot(v));
    });
  }
  assert.deepEqual(clean.snapshot(),candidate.player(book).snapshot());
  assert.equal(clean.snapshot().pressure,0);
  const stats={};
  for(const [style,opp] of Object.entries(opponents)){
    const learner=candidate.player(book);
    stats[style]=matches(n,seed+413857,games,{old,act:learner.act},opp,learner);
    stats[style].read=learner.snapshot();
    if(style==='counter'||style==='fresh'){
      const counter2=candidate.response(n,Math.ceil(it/2),seed+817133,learner.freeze());
      const test=candidate.player(book);
      stats[style+'2']=matches(n,seed+41093,games,{old,act:test.act},counter2,test);
      stats[style+'2'].read=test.snapshot();
    }
  }
  return {n,seed,it,games,updates,stats};
}
function validate(n){
  const smoke=candidate.benchmark(n,500,90,72001+n);
  assert(Object.values(smoke.result).every(x=>Number.isFinite(x.vs57)));
  return [23597411,62740933,127915783].map(seed=>runTrial(n,seed+n*30493,90000,27000));
}
function finish(tables){
  const runs=tables.flat(),styles=Object.keys(runs[0].stats);
  const summarize=(trials,style)=>{
    const data=trials.map(x=>x.stats[style]);
    const avg=f=>data.reduce((s,t)=>s+f(t),0)/data.length;
    const delta=avg(x=>x.act.mean),baseline=avg(x=>x.old.mean);
    const se=Math.sqrt(avg(x=>x.act.se**2)/data.length);
    return {baseline,bbPerHand:baseline+delta,delta,se,lower:delta-1.96*se,upper:delta+1.96*se};
  };
  const summary=Object.fromEntries(styles.map(k=>[k,summarize(runs,k)]));
  const bySeats=tables.map(set=>({n:set[0].n,...Object.fromEntries(styles.map(k=>[k,summarize(set,k)]))}));
  const regressions=bySeats.flatMap(t=>styles.filter(s=>t[s].upper<0).map(s=>[t.n,s,t[s].delta]));
  const diagnosis=fs.existsSync(__dirname+'/diagnosis.json')?require('./diagnosis.json'):release.diagnosis;
  const comparisons=runs.reduce((s,x)=>s+x.games*styles.length,0);
  const replay=tables[0].replay;
  const report={version:'1.61.58',solver:hash(prefix+'solver.cjs'),test:hash(__filename),engine:release.engine,replay,shortHoldout:tables.slice(0,2).map(t=>t.holdout),
    unchangedUserScript:release.unchangedUserScript,comparisons,summary,bySeats,regressions,
    assumptions:[
      'Offline paired comparison against v1.61.57 with common cards, seat, stack and random stream. Styles reuse deals. Positive delta favors v1.61.58.',
      'Stacks 35/50/100 BB, 4% rake capped at 4 BB, no flop no drop. Equal stacks and the same action and equity abstractions as v1.61.57.',
      'Counter trains against v57, also the new short-handed cold start. Fresh trains against the previous experimental v58 cold policy. Suffix 2 trains against a frozen read after the corresponding first matchup, then tests on separate deals with reset memory.',
      'Self uses v57. Mixed rotates different opponents by seat every 480 hands. Switch changes all opponents every 300 hands.',
      'Estimates average equal-length runs. Paired hand errors condition on learned policies and ignore serial dependence. Individual training seeds are included. No equilibrium or human win rate inferred.',
      'Diagnosis reports v57 absolute EV under old and paired deltas when each indicated decision group is replaced by the regular prior.',
      'Short-table study uses a fixed read without short defense. Each intervention is relative to fixed. Final tests use fresh seeds and live simulated observations.'
    ],diagnosis,shortStudy:fs.existsSync(__dirname+'/short.json')?require('./short.json'):release.shortStudy,runs};
  fs.writeFileSync(__dirname+'/replay.json',JSON.stringify(report,null,2)+'\n');
  assert(bySeats.every(t=>t.counter.delta>0));
  assert(styles.every(k=>summary[k].upper>=0));
  assert(replay.stats.counter2.act.mean>=-.01);
}
function shortStudy(n){
  const seed=65837112+n*711908;
  const {book}=candidate.train(n,90000,seed);
  const counter=game.train(n,45000,seed+69037,book).book;
  const target=v=>game.policy(counter,v),old=v=>game.policy(book,v);
  const player=candidate.player(book,false);
  matches(n,seed+158419,2100,{old,act:player.act},target,player);
  const fixed=player.freeze();
  const players={fixed,prior,post:v=>v.st?prior(v):fixed(v),pre:v=>v.st?fixed(v):prior(v)};
  for(const threshold of [.54,.59,.63]){
    const attack=v=>{
      const k=v.q>=threshold?v.actions.length-1:v.actions.indexOf(1);
      return v.actions.map((_,i)=>Number(i===k));
    };
    players['big'+threshold]=v=>!v.st&&v.q>=threshold?attack(v):fixed(v);
    players['flat'+threshold]=v=>!v.st&&v.q>=.48?attack(v):fixed(v);
    players['fold'+threshold]=v=>!v.st&&v.price&&v.q<threshold?v.actions.map(a=>Number(!a)):fixed(v);
  }
  players.strong=v=>v.st&&v.q>.75?v.actions.map((_,i)=>Number(i===v.actions.length-1)):fixed(v);
  return matches(n,seed+611323,42000,players,target);
}
async function main(){
  assert.equal(hash(previous+'solver.cjs'),release.engine);
  assert.equal(hash(previous+'autoplay.user.js'),release.unchangedUserScript);
  const study=process.argv.includes('short');
  const tables=await Promise.all(Array.from({length:study?2:9},(_,i)=>new Promise((resolve,reject)=>{
    new Worker(__filename,{workerData:{n:i+2,diagnostic,study}}).once('message',resolve).once('error',reject);
  })));
  if(study)return fs.writeFileSync(__dirname+'/short.json',JSON.stringify(tables));
  if(diagnostic)fs.writeFileSync(__dirname+'/diagnosis.json',JSON.stringify(tables));
  else finish(tables);
}
if(parentPort){
  const result=workerData.study?shortStudy(workerData.n):workerData.diagnostic?diagnose(workerData.n):validate(workerData.n);
  if(!workerData.study&&!workerData.diagnostic&&workerData.n===2)result.replay=runTrial(2,102352823+2*30493,90000,27000);
  if(!workerData.study&&!workerData.diagnostic&&workerData.n<=3)result.holdout=runTrial(workerData.n,156019311+workerData.n*30493,90000,27000);
  parentPort.postMessage(result);
}
else main().catch(e=>{console.error(e);process.exitCode=1;});
