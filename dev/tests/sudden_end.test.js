// 서든데스로 팀이 전멸하면 그 턴이 시작될 때 바로 판정 (2026-11): 2팀 · 동시 전멸 · 3팀(한 팀 탈락 후 계속 → 마지막에 종료)
// run: node tests/sudden_end.test.js
const fs=require('fs'),path=require('path'),SRC=path.join(__dirname,'..','src');
const A=new Function(['config.js','core.js','mapgen.js','sim.js','bot.js'].map(f=>fs.readFileSync(path.join(SRC,f),'utf8')).join('\n')+';return {CONFIG,createMatch,step,cmdTimeout,cmdPass,curTank};')();
let ok=0,bad=0;const chk=(c,s)=>{console.log((c?'PASS ':'FAIL ')+s);c?ok++:bad++;};
function mk(teams){const m=A.createMatch({seed:3,mapId:'ridge',players:teams.map((t,i)=>({id:'p'+i,nick:'p'+i,team:t,tankId:'rookie'}))});let g=0;while(m.phase!=='aim'&&g++<9000)A.step(m);m.events.length=0;return m;}
// run until the next turn starts with sudden death on and a chosen hp setup
function next(m,setup){m.suddenOn=true;m.clock=999*120;setup(m);const t0=m.turnNo;A.cmdPass(m,100);let g=0;const ev=[];while(m.phase!=='aim'&&m.phase!=='over'&&g++<20000){A.step(m);ev.push(...m.events);m.events.length=0;}return {t0,ev};}
{ // 2 teams: the next tank's enemies have little hp, it has plenty -> over at once, no aim phase
  const m=mk(['red','blue','red','blue']);
  const nxt=()=>m.tanks.filter(t=>t.alive&&t.idx!==m.cur).sort((a,b)=>a.delay-b.delay||a.idx-b.idx)[0];
  const r=next(m,m=>{const n=nxt();for(const o of m.tanks){o.hp=o.team===n.team?o.maxhp:10;}});
  chk(m.phase==='over','2팀: 서든데스로 상대 전멸 → 그 턴 시작 때 바로 종료 (phase '+m.phase+')');
  chk(m.winner===m.tanks.find(t=>t.alive).team&&m.tanks.filter(t=>t.alive).every(t=>t.team===m.winner),'2팀: 살아남은 팀 승리 '+m.winner);
  chk(r.ev.some(e=>e.type==='over')&&!r.ev.some(e=>e.type==='teamOut'),'2팀: over 이벤트 · teamOut 없음');
}
{ // 2 teams: both wiped by the same sudden-death tick -> tiebreak at once
  const m=mk(['red','blue']); m.tanks[0].st.dealt=300; m.tanks[1].st.dealt=100;
  next(m,m=>{for(const o of m.tanks)o.hp=10;});
  chk(m.phase==='over'&&m.winner==='red'&&m.tiebreak&&m.tiebreak.red===300,'2팀 동시 전멸: 바로 종료 · 준 피해 많은 레드 승 ('+m.winner+')');
}
{ // 3 teams: one team wiped, two left -> teamOut now, this turn goes on (aim)
  const m=mk(['red','blue','green','red','blue','green']);
  const nxt=()=>m.tanks.filter(t=>t.alive&&t.idx!==m.cur).sort((a,b)=>a.delay-b.delay||a.idx-b.idx)[0];
  let victim;
  const r=next(m,m=>{const n=nxt();victim=['red','blue','green'].find(k=>k!==n.team);for(const o of m.tanks)o.hp=o.team===victim?10:o.maxhp;});
  chk(m.phase==='aim'&&!m.tanks.some(t=>t.alive&&t.team===victim),'3팀: 한 팀 전멸 → 경기 계속, 이번 턴 그대로 진행 (phase '+m.phase+')');
  chk(r.ev.some(e=>e.type==='teamOut'&&e.team===victim&&e.left===2),'3팀: 그 자리에서 「'+victim+' 탈락 · 2팀 남음」');
  const cur=A.curTank(m).team;
  // next turn: the other remaining team is wiped -> over at once
  const r2=next(m,m=>{for(const o of m.tanks)if(o.alive)o.hp=o.team===cur?o.maxhp:10;});
  const nowTeam=m.tanks.filter(t=>t.alive).map(t=>t.team);
  chk(m.phase==='over'&&new Set(nowTeam).size===1&&m.winner===nowTeam[0],'3팀: 남은 두 팀 중 하나 전멸 → 바로 종료 · 승리 '+m.winner);
  chk(m.rank&&m.rank.length===3&&m.rank[2]===victim,'3팀: 순위 '+(m.rank||[]).join(' > '));
  chk(!r2.ev.some(e=>e.type==='teamOut'),'3팀: 마지막 탈락은 teamOut 없이 over');
}
console.log(ok+' passed, '+bad+' failed'); if(bad) process.exitCode=1;
