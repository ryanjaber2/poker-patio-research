'use strict';
const fs=require('node:fs'),path=require('node:path');
const text=fs.readFileSync(path.join(__dirname,'patio-v1.61.57-autoplay.user.js'),'utf8');
function part(a,b){
  const start=text.indexOf(a),end=text.indexOf(b,start);
  if(start<0||end<=start)throw Error(a);
  return text.slice(start,end);
}
const score=new Function(part('function highestRank(','function blocksHigherStraights(')+
  part('function appendKickers(','function rankedCard(')+part('const suitCounts = new Uint8Array(4);','function tallyFlopSplit(')+
  'return scoreRankedSeven;')();
function random(seed){
  let s=seed>>>0||1;
  return ()=>{s^=s<<13;s^=s>>>17;s^=s<<5;return (s>>>0)/4294967296;};
}
const deck=Array.from({length:52},(_,i)=>2+i%13+16*Math.floor(i/13));
const count=new Uint8Array(1024);
for(let i=1;i<count.length;i++)count[i]=count[i>>1]+(i&1);
function next(mask,start){
  const left=mask&(-1<<start);
  const bits=left||mask;
  return 31-Math.clz32(bits&-bits);
}
const preflop=new Map();
function equity(cards){
  const x=cards[0]&15,y=cards[1]&15,h=Math.max(x,y),l=Math.min(x,y);
  const pre=cards.length===2;
  if(pre){
    cards=[h,l+((cards[0]>>4)===(cards[1]>>4)?0:16)];
    const cached=preflop.get(h*32+cards[1]);
    if(cached!==undefined)return cached;
  }
  let seed=17;
  for(const c of cards)seed=(Math.imul(seed,131)+c)|0;
  const rand=random(seed),rest=deck.filter(c=>!cards.includes(c));
  const hero=cards.slice(),other=cards.slice(),fixed=cards.length===7?score(cards):0;
  let wins=0;
  const trials=pre?4096:24;
  for(let j=0;j<trials;j++){
    for(let i=0;i<9-cards.length;i++){
      const k=i+Math.floor(rand()*(rest.length-i)),c=rest[k];
      rest[k]=rest[i];rest[i]=c;
      if(i<2)other[i]=c;
      else hero[cards.length+i-2]=other[cards.length+i-2]=c;
    }
    wins+=1+Math.sign((fixed||score(hero))-score(other));
  }
  const q=wins/(2*trials);
  if(pre)preflop.set(h*32+cards[1],q);
  return q;
}
function deal(n,rand){
  const shuffled=deck.slice();
  for(let i=0;i<2*n+5;i++){
    const j=i+Math.floor(rand()*(52-i)),a=shuffled[j];
    shuffled[j]=shuffled[i];shuffled[i]=a;
  }
  const board=shuffled.slice(2*n,2*n+5),hands=[];
  for(let i=0;i<n;i++){
    const hole=shuffled.slice(2*i,2*i+2);
    hands.push({hole,strength:[],rank:score(hole.concat(board))});
  }
  return {hands,board};
}
function start(n,stack=50){
  if(!Number.isInteger(n)||n<2||n>10||!Number.isFinite(stack)||stack<2)throw RangeError('seats or effective stack');
  const all=(1<<n)-1,paid=Array(n).fill(0);
  paid[0]=.5;paid[1]=1;
  return {n,stack,street:0,paid,level:1,min:1,pot:1.5,active:all,todo:all,actor:2%n,raises:0,aggressor:-1,ratio:0};
}
function payoff(d,s,seat,rake=.04){
  const cost=s.paid[seat];
  if(!(s.active&(1<<seat)))return -cost;
  let winners=0;
  for(let m=s.active;m;m&=m-1){
    const i=next(m,0);
    if(d.hands[i].rank>d.hands[seat].rank)return -cost;
    if(d.hands[i].rank===d.hands[seat].rank)winners++;
  }
  const solo=count[s.active]===1;
  const uncalled=solo?Math.max(0,cost-Math.max(...s.paid.map((x,i)=>i===seat?0:x))):0;
  const fee=!s.street&&solo?0:Math.min(4,rake*(s.pot-uncalled));
  return (s.pot-fee)/winners-cost;
}
function view(d,s){
  const i=s.actor,hand=d.hands[i],st=s.street;
  const q=hand.strength[st]??=equity(hand.hole.concat(d.board.slice(0,[0,3,4,5][st])));
  const cost=s.level-s.paid[i],pot=s.pot+cost,room=s.stack-s.level;
  const actions=cost?[0,1]:[1];
  if(room>0&&s.raises<3){
    const half=Math.min(room,Math.max(s.min,pot*.5)),full=Math.min(room,Math.max(s.min,pot));
    actions.push(1+half);
    if(full>half)actions.push(1+full);
  }
  const live=count[s.active],last=count[s.todo]===1,price=cost/pot;
  const bucket=st===0?q>=.72?6:q>=.64?5:q>=.59?4:q>=.54?3:q>=.49?2:q>=.42?1:0:
    q>=.95?6:q>=.84?5:q>=.7?4:q>=.55?3:q>=.4?2:q>=.25?1:0;
  const k=(((((((st*3+Math.min(live-2,2))*4+s.raises)*4+(price===0?0:price<.23?1:price<.34?2:3))*3+
    (room<pot?0:room<4*pot?1:2))*2+Number(last))*7+bucket)*2+Number(s.aggressor===i))*5+actions.length;
  return {q,actions,key:k*3+Math.min(2,count[s.todo]-1),live,last,price,st,raises:s.raises};
}
function advance(s,a){
  const t={...s},i=s.actor,bit=1<<i;
  t.todo&=~bit;
  if(a===0)t.active&=~bit;
  else{
    const add=a-1,cost=s.level-s.paid[i];
    t.paid=s.paid.slice();
    t.paid[i]=t.level=s.level+add;
    t.pot+=cost+add;
    if(add){
      t.aggressor=i;t.raises++;t.ratio=add/(s.pot+cost);t.min=add;t.raisedLive=count[s.active];
      t.todo=t.active&~bit;
    }
  }
  if(count[t.active]===1)t.todo=0;
  if(t.todo)t.actor=next(t.todo,i+1);
  else if(count[t.active]>1&&t.street<3&&t.level<t.stack){
    t.street++;t.min=1;t.ratio=0;t.raises=0;t.todo=t.active;
    t.actor=next(t.active,t.n===2?1:0);
  }
  return t;
}
function normalize(v){
  let mass=0;
  for(const p of v)mass+=Math.max(0,p);
  return v.map(p=>mass?Math.max(0,p)/mass:1/v.length);
}
function scripted(v,style){
  const tight=style==='selective',trap=style==='trap',pressure=style==='pressure';
  const floor=.31+v.price*.96+.045*Math.min(4,v.live-2)+(tight?.08:0)+(v.raises>=2?.06:0);
  const defend=v.price?1/(1+Math.exp((floor-v.q)*17)):1;
  const aggression=(trap?.26:pressure?.94:.72)/(1+Math.exp((.77+.025*(v.live-2)-v.q)*19));
  const bluff=(pressure?.22:.055)/(v.live-1)*(v.q<.38?1:.2);
  const bet=v.actions.at(-1)>1?Math.min(.96,aggression+bluff):0;
  const share=pressure?.72:trap?.25:.46;
  return v.actions.map((a,i)=>a===0?1-defend:a===1?defend*(1-bet):
    defend*bet*(v.actions[i-1]>1?share:v.actions[i+1]>1?1-share:1));
}
function choose(p,r){
  for(let i=0;i<p.length-1;i++)if((r-=p[i])<0)return i;
  return p.length-1;
}
function policy(book,v){
  const row=book.get(v.key);
  const prior=scripted(v,'regular');
  if(!row||!row.total)return prior;
  const w=row.total/(row.total+(book.counter?12:120));
  return prior.map((p,i)=>(1-w)*p+w*row.sum[i]/row.total);
}
function train(n,iterations,seed,opposition,population){
  const rand=random(seed),book=new Map(),updates=[0,0,0,0];
  const styles=['regular','pressure','selective','trap'];
  book.counter=!!opposition;
  let lineup,frozen;
  function visit(d,s,seat){
    if(!s.todo||!(s.active&(1<<seat)))return payoff(d,s,seat);
    const v=view(d,s),a=v.actions;
    let row=book.get(v.key);
    if(!row){
      row={regret:a.map(()=>0),sum:a.map(()=>0),total:0};
      book.set(v.key,row);
    }
    const p=normalize(row.regret);
    if(s.actor!==seat){
      const other=frozen?policy(frozen,v):lineup[s.actor]?scripted(v,lineup[s.actor]):p;
      return visit(d,advance(s,a[choose(other,rand())]),seat);
    }
    const values=a.map(action=>visit(d,advance(s,action),seat));
    const ev=values.reduce((sum,x,i)=>sum+x*p[i],0);
    for(let i=0;i<p.length;i++){
      row.regret[i]=Math.max(0,row.regret[i]+values[i]-ev);
      row.sum[i]+=p[i];
    }
    row.total++;
    updates[s.street]++;
    return ev;
  }
  for(let j=0;j<iterations;j++){
    frozen=opposition||population?.[Math.floor(rand()*population.length)];
    if(!frozen)lineup=Array.from({length:n},()=>rand()<.65?styles[Math.floor(rand()*4)]:null);
    visit(deal(n,rand),start(n,[35,50,100][Math.floor(rand()*3)]),j%n);
  }
  return {book,updates};
}
function play(d,s,policyFor,rand,watch){
  while(s.todo){
    const v=view(d,s),p=policyFor(v,s.actor);
    const a=v.actions[choose(p,rand())];
    if(watch)watch(s,v,a,p);
    s=advance(s,a);
  }
  return s;
}
function benchmark(n,iterations,games,seed,collect=false,defend=false){
  const initial=train(n,iterations,seed);
  const opponentBook=defend?train(n,Math.ceil(iterations/2),seed+107611,initial.book).book:null;
  const {book,updates}=defend?train(n,iterations,seed+293803,null,
    [opponentBook,opponentBook,initial.book,null,null]):initial;
  const counter=train(n,Math.ceil(iterations/2),seed+813797,book).book;
  const pool={},styles=['self','counter','pressure','selective','trap'],result={},observations={};
  for(const style of styles){
    const rand=random(seed+385597),action=random(seed+62471);
    let total=0,squares=0,delta=0,dsq=0,improvement=0,improvementSq=0;
    const logs=observations[style]={};
    const reach=[0,0,0,0];
    for(let j=0;j<games;j++){
      const seat=j%n,d=deal(n,rand),s=start(n,[35,50,100][Math.floor(j/n)%3]);
      const draw=action()*4294967296;
      const opponent=v=>style==='self'?policy(book,v):style==='counter'?policy(counter,v):scripted(v,style);
      const end=play(d,s,(v,i)=>i===seat?policy(book,v):opponent(v),random(draw),
        (state,v,a,p)=>{
          reach[v.st]++;
          if(state.raises!==2||!v.price||state.level===state.stack)return;
          const index=v.st*2+Number(state.raisedLive>2);
          if(collect&&state.actor!==seat){
            const id=[index,state.actor,state.ratio<=.5?'small':state.ratio<=.8?'medium':'large'].join('/');
            logs[id]=(logs[id]||'')+(a>1?2:a);
          }
          if(state.actor===seat)return;
          const row=pool[index]??=[0,0,0];
          for(let k=0;k<p.length;k++)row[v.actions[k]>1?2:v.actions[k]]+=p[k];
        });
      const earned=payoff(d,end,seat);
      const ref=play(d,s,(v,i)=>i===seat?scripted(v,'regular'):opponent(v),random(draw));
      const diff=earned-payoff(d,ref,seat);
      if(defend){
        const raw=play(d,s,(v,i)=>i===seat?policy(initial.book,v):opponent(v),random(draw));
        const change=earned-payoff(d,raw,seat);
        improvement+=change;improvementSq+=change*change;
      }
      delta+=diff;dsq+=diff*diff;
      total+=earned;squares+=earned*earned;
    }
    const mean=total/games;
    result[style]={mean,se:Math.sqrt(Math.max(0,squares/games-mean*mean)/(games-1)),reach,
      vsRegular:delta/games,pairedSE:Math.sqrt(Math.max(0,dsq/games-(delta/games)**2)/(games-1)),
      vsInitial:improvement/games,changeSE:Math.sqrt(Math.max(0,improvementSq/games-(improvement/games)**2)/(games-1))};
  }
  return {n,iterations,games,states:book.size,updates,pool,result,observations:collect?observations:undefined};
}
module.exports={score,random,deal,start,payoff,view,advance,scripted,policy,train,play,benchmark};
if(require.main===module){
  const [n=9,iterations=30000,games=6000,seed=579012]=process.argv.slice(2).map(Number);
  console.log(JSON.stringify(benchmark(n,iterations,games,seed),null,2));
}
