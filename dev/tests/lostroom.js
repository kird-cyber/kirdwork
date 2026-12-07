// 중계 서버가 방 정보(retained)를 잃어버린 경우에도 「지금 열린 방」 입장 · 코드 입장이 되는지 (2026-12)
// needs: tests/serve.sh (broker on 9001, page on 8765)   run: NODE_PATH=/opt/npm-tools/node_modules node tests/lostroom.js
const { chromium } = require('playwright');
const BASE = 'http://127.0.0.1:8765/index.html?broker=' + encodeURIComponent('ws://127.0.0.1:9001');
let pass = 0, fail = 0; const ok = (c, s) => { console.log((c ? 'PASS ' : 'FAIL ') + s); c ? pass++ : fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await fn()) return true; } catch (e) {} await sleep(200); } return false; }
(async () => {
  const b = await chromium.launch(), errs = [];
  const open = async nick => { const p = await (await b.newContext({ viewport: { width: 1280, height: 800 } })).newPage(); p.on('pageerror', e => errs.push(nick + ': ' + e.message)); await p.goto(BASE); await p.waitForFunction(() => window.__pg && document.getElementById('nickIn')); await p.fill('#nickIn', nick); return p; };
  const scr = p => p.evaluate(() => __pg.screen);
  const H = await open('방장'); await H.click('#createBtn'); await until(async () => (await scr(H)) === 'lobby', 8000);
  await H.check('#pubChk'); const code = await H.evaluate(() => __pg.ON.code);
  // the relay loses the retained room (as a public server sometimes does); the host does not notice
  const wipe = () => H.evaluate(c => __pg.ON.link.mq.publish('kwpg/v1/' + c + '/room', '', true, 1), code);
  await sleep(800); await wipe(); await sleep(500);
  // 1) from the open-room list
  const A = await open('민수');
  ok(await until(() => A.evaluate(c => [...document.querySelectorAll('#roomList .nm span')].some(e => e.textContent.includes(c)), code), 12000), '열린 방 목록에 방이 보임');
  await wipe();
  await A.click('#roomList .rrow:not(.busy) button:not(.watch)');
  ok(await until(async () => (await scr(A)) === 'lobby' && await A.evaluate(() => !!__pg.ON.link.me()), 12000), '방 정보를 잃은 서버에서도 목록의 「입장」으로 들어감');
  ok(!/찾지 못했습니다/.test(await A.textContent('#homeMsg').catch(() => '')), '「방을 찾지 못했습니다」 안 뜸');
  // 2) by code
  await wipe(); await sleep(300);
  const C = await open('지영'); await C.click('#codeCells .cc'); await C.keyboard.type(code); await C.click('#codeBtn');
  ok(await until(async () => (await scr(C)) === 'lobby' && await C.evaluate(() => !!__pg.ON.link.me()), 12000), '코드 입장도 들어감');
  ok(await until(() => H.evaluate(() => __pg.ON.link.room.players.length === 3), 6000), '방장 화면에 3명');
  // 3) a wrong code still says "not found" (after the longer wait)
  const D = await open('철수'); await D.click('#codeCells .cc'); await D.keyboard.type('ZZZZZ'); await D.click('#codeBtn');
  ok(await until(async () => /찾지 못했습니다/.test(await D.textContent('#homeMsg')), 16000), '없는 코드는 여전히 「찾지 못했습니다」');
  // 4) the host puts the room back on the relay by itself (every 30 s)
  await wipe(); await sleep(300);
  // check from outside the page: a plain MQTT client (the game's own mqtt.js) asks the relay for the retained room
  global.WebSocket = require('ws'); const MQ = new Function(require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'mqtt.js'), 'utf8') + ';return createMqtt;')();
  const hasRoom = () => new Promise(res => { const m = MQ('ws://127.0.0.1:9001', { clientId: 'chk' + Math.random() }); m.ready.then(() => { let got = false; m.onMessage = (t, pl) => { if (t.endsWith('/room') && pl) got = true; }; m.subscribe('kwpg/v1/' + code + '/room'); setTimeout(() => { m.close(); res(got); }, 800); }).catch(() => res(false)); });
  ok(!(await hasRoom()), '(지운 직후 서버에 방 정보 없음)');
  const back = await until(hasRoom, 40000);
  ok(back, '방장이 30초 안에 방 정보를 서버에 다시 올림');
  ok(errs.length === 0, '페이지 오류 없음 ' + errs.join(' | '));
  console.log(pass + ' passed, ' + fail + ' failed'); await b.close(); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
