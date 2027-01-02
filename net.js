// Two phones, any network, no server of our own: every message goes through free public relays (MQTT over a secure web socket).
// All relays are used at once and the first copy wins, so one of them being down does not matter.
const RELAYS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
const text = new TextEncoder(), untext = new TextDecoder();

const str = s => { const b = text.encode(s); return [b.length >> 8, b.length & 255, ...b]; };
function packet(head, body) {
  const size = []; let n = body.length;
  do { size.push((n & 127) | (n > 127 ? 128 : 0)); n >>= 7; } while (n);
  return new Uint8Array([head, ...size, ...body]);
}

// One relay. Keeps itself connected until closed.
function relay(url, topicIn, onText, onChange) {
  let ws = null, open = false, over = false, wait = 1000, beat, again, drop, heard = 0, buf = new Uint8Array(0);
  const connect = () => {
    clearTimeout(again); if (over) return;
    try { ws = new WebSocket(url, 'mqtt'); } catch { ws = null; again = setTimeout(connect, wait); return; }
    ws.binaryType = 'arraybuffer'; buf = new Uint8Array(0);
    const me = ws, giveUp = setTimeout(() => lost(), 9000);
    // a dead line can take minutes to say so by itself, so this does not wait for the browser's own close event
    const lost = drop = () => {
      clearTimeout(giveUp); if (me !== ws) return;
      ws = null; open = false; clearInterval(beat); me.close(); onChange();
      again = setTimeout(connect, wait); wait = Math.min(wait * 1.7, 12000);
    };
    ws.onopen = () => ws.send(packet(0x10, [...str('MQTT'), 4, 2, 0, 40, ...str('hd' + Math.random().toString(36).slice(2, 14))]));
    ws.onmessage = e => {
      if (me !== ws) return; heard = Date.now();
      const more = new Uint8Array(e.data), all = new Uint8Array(buf.length + more.length); all.set(buf); all.set(more, buf.length); buf = all;
      for (;;) {
        let size = 0, k = 1, shift = 0, b;
        do { if (k >= buf.length) return; b = buf[k++]; size |= (b & 127) << shift; shift += 7; } while (b & 128 && shift < 28);
        if (size > 20000) return lost();
        if (buf.length < k + size) return;
        const kind = buf[0] >> 4, body = buf.slice(k, k + size); buf = buf.slice(k + size);
        if (kind === 2) {
          if (body[1] !== 0) return lost();
          clearTimeout(giveUp); open = true; wait = 1000;
          ws.send(packet(0x82, [0, 1, ...str(topicIn), 0])); 
          beat = setInterval(() => { if (Date.now() - heard > 50000) lost(); else ws.send(new Uint8Array([0xc0, 0])); }, 20000);
        } else if (kind === 9) onChange();
        else if (kind === 3) onText(untext.decode(body.slice(2 + (body[0] << 8 | body[1]))));
      }
    };
    ws.onclose = lost;
  };
  connect();
  return {
    get open() { return open; },
    send(topic, s) { if (open && ws.readyState === 1) ws.send(packet(0x30, [...str(topic), ...text.encode(s)])); },
    // the phone was asleep or changed networks: ask for a sign of life now, and start afresh without one
    wake() {
      if (!open) { wait = 1000; if (!ws && !over) connect(); return; }
      const me = ws, t = Date.now(); if (me.readyState === 1) me.send(new Uint8Array([0xc0, 0]));
      setTimeout(() => { if (me === ws && !over && heard < t) { wait = 200; drop(); } }, 3000);
    },
    close() { over = true; clearInterval(beat); clearTimeout(again); ws?.close(); },
  };
}

// The line between the two seats of a room. Messages are always the whole state, so losing some is harmless.
// game: a short name of your own, so that two games never share a room.
export function openRoom(game, code, seat, onMessage, onChange = () => {}) {
  const base = `${game}/v1/${code}/`, last = new Map();
  let count = 0;
  const heard = raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !Number.isFinite(m.at) || m.at <= (last.get(m.id) ?? 0)) return;
    if (last.size > 20 && !last.has(m.id)) return;
    last.set(m.id, m.at); onMessage(m);
  };
  const lines = RELAYS.map(url => relay(url, base + (1 - seat), heard, onChange));
  const wake = () => lines.forEach(l => l.wake());
  addEventListener('online', wake);
  return {
    get online() { return lines.some(l => l.open); },
    send(m) { const at = Math.max(Date.now(), count + 1); count = at; const s = JSON.stringify({ ...m, at }); for (const l of lines) l.send(base + seat, s); },
    wake,
    close() { removeEventListener('online', wake); lines.forEach(l => l.close()); },
  };
}

const LETTERS = 'ABCDEFGHJKLMNPQRSTWXYZ23456789';		// no I, O, 0, 1, and no U and V: the font of the game draws those two alike
export const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), n => LETTERS[n % LETTERS.length]).join('');
export const readCode = s => { const c = String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, ''); return c.length === 6 && [...c].every(l => LETTERS.includes(l)) ? c : null; };

// The hall where strangers look for each other (quick match): everybody hears everybody. Only chance numbers are said here, nothing about the player.
// The smaller number asks and the bigger one agrees. Then both lock; a lock holds for one partner only, and they leave together once each has seen the lock of the other.
// Both work out the same room code from the two numbers.
export function openHall(game, tag, onPair) {
  const id = newCode() + newCode(), topic = `${game}/v1/hall/${tag}`, others = new Map(), now = () => performance.now(); let want = '', lock = '', since = 0, done = false, shut = false, count = 0;
  const say = off => { const at = count = Math.max(Date.now(), count + 1), s = JSON.stringify({ id, want, lock, at, ...(off && { off }) }); for (const l of lines) l.send(topic, s); };
  const look = () => {
    const t = now(), was = want + lock; for (const [k, o] of others) if (t - o.heard > 3500) others.delete(k);
    if (done) return; const at = k => others.get(k), mine = o => !o.lock || o.lock === id;
    if (lock && (!at(lock) || !mine(at(lock)) || t - since > 5000)) { if (at(lock)) at(lock).no = t; lock = want = ''; }
    const sure = !lock && [...others.keys()].find(k => at(k).lock === id); if (sure) { want = lock = sure; since = t; }		// somebody already counts on me: that comes first
    if (!lock) {
      const list = [...others.keys()].filter(k => mine(at(k)) && !(t - at(k).no < 4000)).sort(), asks = list.find(k => k < id && at(k).want === id), free = list.find(k => k > id && (!at(k).want || at(k).want === id));
      const pick = asks ?? (list.includes(want) && want > id && (!at(want).want || at(want).want === id || at(want).want > id) ? want : free) ?? '';
      if (pick !== want) { want = pick; since = t; } else if (want && t - since > 5000) { at(want).no = t; want = ''; }
      if (want && at(want).want === id) { lock = want; since = t; }
    }
    if (lock && at(lock).lock === id) { done = true; const [a, b] = [id, lock].sort(), n = (c, i) => LETTERS.indexOf(c[i]); setTimeout(close, 6000); onPair(Array.from({ length: 6 }, (_, i) => LETTERS[(n(a, i) + n(b, i) * 7 + n(a, i + 6) * 3 + n(b, i + 6) * 5) % LETTERS.length]).join(''), id === a ? 0 : 1); }
    if (was !== want + lock || done) say();
  };
  const word = w => typeof w === 'string' ? w.slice(0, 12) : '';
  const heard = raw => {
    let m; try { m = JSON.parse(raw); } catch { return; } if (!m || typeof m.id !== 'string' || m.id.length !== 12 || m.id === id || ![...m.id].every(l => LETTERS.includes(l)) || !Number.isFinite(m.at)) return;
    const o = others.get(m.id); if (!o && others.size > 200 || o && m.at <= o.at) return; if (m.off) others.delete(m.id); else others.set(m.id, { no: o?.no, want: word(m.want), lock: word(m.lock), at: m.at, heard: now() }); look();
  };
  const lines = RELAYS.map(url => relay(url, topic, heard, () => {})), timer = setInterval(() => { look(); say(); }, 800);
  const close = () => { if (shut) return; shut = true; clearInterval(timer); if (!done) say(true); setTimeout(() => lines.forEach(l => l.close()), 300); };
  return { close: () => { if (!done) close(); }, get online() { return lines.some(l => l.open); }, get others() { return others.size; } };
}
