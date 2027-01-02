// The line between two phones that play Rumble Park together (grown out of Crystal Valley). The game only sees window.Together: start, quick, say, send, take, state.
// The free relays bring the two phones together; then they talk directly when their networks allow it, because that is several times faster.
import { openRoom, openHall, newCode, readCode } from './net.js';
import { Seat, QUIET } from './seat.js';

const GAME = 'rumblepark', HELLO = 700, SLOW = 90, MOST = 200;		// ms between greetings; ms between packets when they go through the relays; packets kept for the game
const PROBE = 200, DOUBT = 700, DEAD = 4000;		// ms between questions on the direct line; without an answer for so long the relays carry the game too; for so long the line is given up
const now = () => performance.now();
let room = null, seat = null, code = '', about = '', theirs = '', inbox = [], timer = 0, trip = 0, echo = null, sentAt = 0, pc = null, direct = null, tries = 0, signs = [], seen = -1, late = null, quick = false;
let hall = null, again = 0;
// Only for tests: window.badLine = { wait, uneven, loss } makes the line as bad as a phone in a train.
const via = f => { const b = window.badLine; if (!b) return f(); if (Math.random() >= b.loss) setTimeout(() => { try { f(); } catch {} }, b.wait + Math.random() * b.uneven); };
let asker = 0, asked = 0, answered = 0, relayed = 0, misses = 0, called = -Infinity;

const open = () => direct?.readyState === 'open';
// A dead line can say "open" for a long time. Only an answer proves that both ways work.
const good = () => open() && now() - answered < DOUBT;
const linked = () => !!seat && seat.linked(now());

function hear(m) {
  if (!seat || !seat.admit(m, now())) return;
  relayed = now();
  if (seat.newcomer) { hangUp(); theirs = ''; inbox = []; seen = -1; tries = Math.random() * 1e9 | 0; misses = 0; called = -Infinity; }		// never the number of an older call: a friend may come back
  if (m.bye) { hangUp(); called = -Infinity; return; }
  if (typeof m.about === 'string') theirs = m.about.slice(0, 6000);
  if (typeof m.game === 'string') keep(m.game);
  if (Number.isFinite(m.ping)) echo = { t: m.ping, at: now() };
  if (Number.isFinite(m.pong) && !good()) { const t = now() - m.pong; if (t >= 0 && t < 5000) trip = trip ? trip * 0.7 + t * 0.3 : t; }
  if (Array.isArray(m.signs)) learn(m.signs, m.call);
}
function keep(text) { inbox.push(text); if (inbox.length > MOST) inbox.shift(); }

function hello() {
  if (!room) return;
  const m = { ...seat.greet(), about, ping: now() };
  if (echo) m.pong = echo.t + (now() - echo.at);
  if (signs.length && !open()) { m.signs = signs; m.call = tries; }
  room.send(m);
  if (seat.seat === 0 && linked() && !open() && now() - called > (misses < 3 ? 12000 : 60000)) call();		// never stops trying: the phone may be in another network by now
}

// Talking directly. Seat 0 calls, seat 1 answers. All signs are sent with every greeting until the line stands, so a lost message does not matter.
function line() {
  hangUp(); signs = []; seen = -1;
  pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
  const me = pc;
  pc.onicecandidate = e => { if (me === pc && e.candidate && signs.length < 30) signs.push({ ice: e.candidate.toJSON() }); };
  pc.ondatachannel = e => { if (me === pc) take(e.channel); };
  return pc;
}
// The way there and back must be measured on the line that the game uses: the relays are ten times slower.
function probe() {
  const t = now(), gap = t - asked; asked = t; if (!open()) return;
  if (gap > 1000) answered += gap;		// this phone itself stood still: no reason to doubt the line
  if (t - answered > DEAD && relayed - answered > DEAD - 1000) { hangUp(); called = -Infinity; hello(); return; }		// the friend is there, but not on this line: call again
  direct.send('?' + t);
}
function measured(sent) { if (!good()) quick = false; answered = now(); misses = 0; const t = now() - sent; if (t >= 0 && t < 5000) { trip = quick ? trip * 0.7 + t * 0.3 : t; quick = true; } }
function take(channel) {
  direct = channel; quick = false; channel.onopen = () => { if (channel !== direct) return; answered = now(); for (let i = 0; i < 4; ++i) setTimeout(probe, i * 120); };
  channel.onmessage = e => { if (channel !== direct || typeof e.data !== 'string' || e.data.length > 20000 || !seat) return; seat.heard = now(); const c = e.data[0]; if (c === '?') { if (open()) direct.send('!' + e.data.slice(1)); } else if (c === '!') measured(+e.data.slice(1)); else keep(e.data); };
  channel.onclose = () => { if (channel === direct) hangUp(); };
}
async function call() {
  ++tries; ++misses; called = now();
  try {
    const me = line(); take(me.createDataChannel('game', { ordered: false, maxRetransmits: 0 }));
    const offer = await me.createOffer(); await me.setLocalDescription(offer); if (me === pc) signs.unshift({ sdp: { type: offer.type, sdp: offer.sdp } });
  } catch { hangUp(); }
}
async function learn(list, number) {
  try {
    if (seat.seat === 1 && list[0]?.sdp?.type === 'offer' && number !== tries) {
      tries = number; const me = line(); await me.setRemoteDescription(list[0].sdp); if (me !== pc) return;
      const answer = await me.createAnswer(); await me.setLocalDescription(answer); if (me === pc) signs.unshift({ sdp: { type: answer.type, sdp: answer.sdp } });
    }
    if (seat.seat === 0 && number !== tries) return;
    if (seat.seat === 0 && list[0]?.sdp?.type === 'answer' && pc && pc.signalingState === 'have-local-offer') await pc.setRemoteDescription(list[0].sdp);
    if (!pc?.remoteDescription) return;
    for (let i = Math.max(1, seen + 1); i < list.length && i < 31; ++i) { seen = i; if (list[i]?.ice) await pc.addIceCandidate(list[i].ice); }
  } catch { /* the relays go on */ }
}
function hangUp() { const p = pc, d = direct; pc = direct = null; signs = []; try { d?.close(); p?.close(); } catch {} }

window.Together = {
  // seat 0 makes a room and gets its code back; seat 1 comes in with a code. Empty: the code is not a code
  // id: who I was in this room before, to get the same place back
  start(which, text, id) {
    const c = which === 0 && !text ? newCode() : readCode(text); if (!c) return '';
    this.stop(); code = c; seat = new Seat({ seat: which, id: id || crypto.randomUUID() }); tries = Math.random() * 1e9 | 0; room = openRoom(GAME, code, which, hear);
    timer = setInterval(hello, HELLO); asked = now(); asker = setInterval(probe, PROBE); return code;
  },
  // looks for any other player with the same tag; the two meet in a room by themselves
  quick(tag) { this.stop(); hall = openHall(GAME, tag, (c, which) => { hall = null; this.start(which, c); again = setTimeout(() => { if (seat && seat.peer === null) this.quick(tag); }, 8000); }); },		// nobody came: look again
  id: () => seat ? seat.id : '', lock() { if (seat) seat.locked = true; },
  seat: () => seat ? seat.seat : -1, full: () => hall ? hall.others : 0,
  stop() { clearTimeout(again); hall?.close(); hall = null; if (!room) return; room.send({ id: seat.id, bye: true }); const r = room; setTimeout(() => r.close(), 400); clearInterval(timer); clearInterval(asker); clearTimeout(late); late = null; hangUp(); room = seat = null; code = about = theirs = ''; inbox = []; trip = 0; tries = misses = 0; called = -Infinity; echo = null; },
  say(text) { if (about !== text) { about = text; hello(); } },			// what the friend must always know: hero, place, start number
  heard: () => theirs,
  send(text) {
    if (!linked()) return;
    if (open() && direct.bufferedAmount < 60000) { const d = direct; via(() => { if (d.readyState === 'open') d.send(text); }); }
    if (good()) return;
    clearTimeout(late); const go = () => { late = null; sentAt = now(); via(() => seat && room?.send({ ...seat.greet(), game: text })); };		// only the newest: it holds everything the friend may miss
    const wait = SLOW - (now() - sentAt); if (wait <= 0) go(); else late = setTimeout(go, wait);
  },
  // the phone's own menu for sending; without one the link is copied
  share() { const url = this.link(); if (!code) return; const copy = () => navigator.clipboard?.writeText(url).catch(() => {}); if (navigator.share) navigator.share({ url }).catch(e => { if (e?.name !== 'AbortError') copy(); }); else copy(); },
  take: () => inbox.shift() ?? '',
  state: () => !room ? hall ? hall.online ? 7 : 8 : 0 : seat.full ? 4 : seat.left ? 6 : !linked() ? (seat.peer && !seat.left ? 5 : 1) : good() ? 3 : 2,		// 0 alone, 1 waits for a friend, 2 through the relays, 3 directly, 4 the room is full, 5 the friend is away, 6 the friend has left, 7 looks for anybody, 8 the same but not connected yet
  trip: () => Math.round(trip), code: () => code, link: () => location.origin + location.pathname + '?with=' + code, 
  // the code in the link, once: after a reload the old room is not looked for again
  asked() { const q = new URLSearchParams(location.search), c = readCode(q.get('with')) ?? ''; if (q.has('with')) { q.delete('with'); const rest = q.toString().replace(/=(?=&|$)/g, ''); history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash); } return c; },
};
addEventListener('pagehide', () => window.Together.stop());
