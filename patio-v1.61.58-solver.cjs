'use strict';
const game=require('./patio-v1.61.57-solver.cjs');
function combine(a,b,w){
  return a.map((p,i)=>p+(b[i]-p)*w);
}
function protectedPolicy(book,v){
  const p=game.policy(book,v);
  const {st,q,raises,price,live,actions}=v;
  const ref=game.scripted(v,'regular');
  if(!st){
    if(q>=.80){
      if(actions.at(-1)===1)return actions.map(a=>Number(a===1));
      return actions.map((a,i)=>a<=1?0:actions[i-1]>1?.7:actions[i+1]>1?.3:1);
    }
    if(!raises){
      if(!price)return p;
      const strength=Math.min(1,Math.max(0,(q-.46-.01*Math.min(5,live-2))/.12));
      return combine(p,ref,.92*(1-strength));
    }
    if(raises===1){
      const weight=q<.60?.94:q<.67?.68:.28;
      return combine(p,ref,weight);
    }
    return combine(p,ref,q<.62?.90:q<.70?.50:.12);
  }
  if(!price)return p;
  return combine(p,ref,q<.65?.92:q<.85?.58:.20);
}
function player(book,shortDefense=true){
  const headsUp=book.seats===2;
  const pools=Array.from({length:3},()=>({events:0,count:0,calls:0}));
  function observe(v,a){
    if(v.st||!v.price)return;
    const deep=v.raises>=2;
    const row=pools[Number(deep)];
    row.count=.995*row.count+1;
    row.events=.995*row.events+Number(deep?a===0:a>1);
    if(v.raises===1){
      pools[2].count=.995*pools[2].count+1;
      pools[2].events=.995*pools[2].events+Number(a>1);
      pools[2].calls=.995*pools[2].calls+Number(a===1);
    }
  }
  function snapshot(){
    const [raises,folds,reraises]=pools;
    const rate=(raises.events+2)/(raises.count+16);
    const fold=(folds.events+10)/(folds.count+20);
    const pressure=Math.min(1,Math.max(0,(rate-.06)/.12))*Math.min(1,raises.count/24);
    const resist=Math.min(1,Math.max(0,((headsUp?.44:.64)-fold)/.18))*Math.min(1,folds.count/24);
    const safety=1-pressure*(1-resist);
    const continued=reraises.events+reraises.calls;
    const margin=headsUp?2.58*Math.sqrt(2*continued):2;
    const supported=reraises.events>=12&&folds.count>=12&&reraises.events>2*reraises.calls+margin;
    const sticky=Math.min(1,Math.max(0,(.44-fold)/.14));
    const short=shortDefense&&book.seats<=3;
    const edge=short&&supported?sticky*pressure:0;
    const trust=short?(raises.count<24?0:1-pressure+edge):1;
    return {rate,fold,pressure,resist,safety,edge,trust};
  }
  function standard(v,state){
    if(v.st&&!v.price)return game.policy(book,v);
    const amount=v.st?1-state.pressure:v.raises?state.safety:state.pressure*(headsUp?state.resist:1);
    if(!amount)return game.policy(book,v);
    const safe=protectedPolicy(book,v);
    return amount===1?safe:combine(game.policy(book,v),safe,amount);
  }
  function decide(v,state){
    if(!state.trust)return game.policy(book,v);
    const safe=standard(v,state);
    const base=state.trust===1?safe:combine(game.policy(book,v),safe,state.trust);
    if(!state.edge||(!v.st&&v.q<.59))return base;
    const value=!v.st||v.q>.75;
    const target=value?v.actions.map((_,i)=>Number(i===v.actions.length-1)):game.scripted(v,'regular');
    return combine(base,target,.85*state.edge);
  }
  function freeze(){
    const state=snapshot();
    return v=>decide(v,state);
  }
  return {act:v=>decide(v,snapshot()),observe,snapshot,freeze};
}
function train(n,iterations,seed){
  const trained=game.train(n,iterations,seed);
  trained.book.seats=n;
  return {...trained,...player(trained.book)};
}
function response(n,iterations,seed,opponent){
  const rand=game.random(seed),book=new Map();
  book.counter=true;
  function visit(d,s,seat){
    if(!s.todo||!(s.active&(1<<seat)))return game.payoff(d,s,seat);
    const v=game.view(d,s);
    if(s.actor!==seat){
      const p=opponent(v);
      let u=rand(),k=0;
      while(k<p.length-1&&(u-=p[k])>=0)k++;
      return visit(d,game.advance(s,v.actions[k]),seat);
    }
    let row=book.get(v.key);
    if(!row){
      row={regret:v.actions.map(()=>0),sum:v.actions.map(()=>0),total:0};
      book.set(v.key,row);
    }
    const mass=row.regret.reduce((a,b)=>a+b,0);
    const p=row.regret.map(x=>mass?x/mass:1/v.actions.length);
    const payoffs=v.actions.map(a=>visit(d,game.advance(s,a),seat));
    const mean=payoffs.reduce((s,x,i)=>s+x*p[i],0);
    for(let i=0;i<p.length;i++){
      row.regret[i]=Math.max(0,row.regret[i]+payoffs[i]-mean);
      row.sum[i]+=p[i];
    }
    row.total++;
    return mean;
  }
  for(let j=0;j<iterations;j++)visit(game.deal(n,rand),game.start(n,[35,50,100][Math.floor(3*rand())]),j%n);
  return v=>game.policy(book,v);
}
const {random,deal,start,payoff,view,advance,play,score,scripted}=game;
function benchmark(n=9,iterations=90000,games=18000,seed=581210){
  if(![n,iterations,games,seed].every(Number.isSafeInteger)||iterations<n||games<2)throw RangeError('benchmark parameters');
  start(n);
  const {book,updates}=train(n,iterations,seed);
  const old=v=>game.policy(book,v);
  const counter=response(n,Math.ceil(iterations/2),seed+69037,old);
  const result={};
  const evaluate=(name,opponent)=>{
    const current=player(book),cards=random(seed+413857),actions=random(seed+552944);
    let total=0,delta=0,sq=0;
    for(let j=0;j<games;j++){
      const hand=deal(n,cards),seat=j%n,s=start(n,[35,50,100][Math.floor(j/n)%3]),draw=actions()*4294967296;
      const prior=play(hand,s,(v,i)=>i===seat?old(v):opponent(v),random(draw));
      const end=play(hand,s,(v,i)=>i===seat?current.act(v):opponent(v),random(draw),(state,v,a)=>{
        if(state.actor!==seat)current.observe(v,a);
      });
      const value=payoff(hand,end,seat),diff=value-payoff(hand,prior,seat);
      total+=value;delta+=diff;sq+=diff*diff;
    }
    result[name]={bbPerHand:total/games,vs57:delta/games,se:Math.sqrt(Math.max(0,sq/games-(delta/games)**2)/(games-1))};
    return current.freeze();
  };
  const learned=evaluate('counter',counter);
  evaluate('retrained',response(n,Math.ceil(iterations/2),seed+817133,learned));
  for(const style of ['pressure','selective','trap'])evaluate(style,v=>scripted(v,style));
  return {n,iterations,games,seed,updates,result};
}
module.exports={random,deal,start,payoff,view,advance,play,score,scripted,train,player,response,benchmark};
if(require.main===module)console.log(JSON.stringify(benchmark(...process.argv.slice(2).map(Number)),null,2));
