// Reads the draft from a screen capture of the Dota 2 window.
// The user marks the Radiant and Dire portrait rows once (calibration); every
// second the page crops the 10 slots and compares each with the hero portraits.
// Nothing leaves the browser: frames are only drawn to an offscreen canvas.
{
const $ = i => document.getElementById(i);
const FW = 16, FH = 9;          // feature grid
const CROP = 0.08;              // inner margin ignored on both sides (frames, shadows)
const MIN_SIM = 0.62;           // below this a slot counts as unknown
const MIN_GAP = 0.04;           // best must beat the runner-up by this much
const EMPTY_STD = 14;           // flat dark slot = nobody picked yet
const KEY = 'dpick-capture';
const VIEW = 0.3;               // calibration shows the top 30% of the screen, where the hero bar is

let templates = null;           // [{id, v}]
let stream = null, video = null, timer = 0;
let cal = null;
const last = {};                // slot -> id seen in the previous frame
const small = Object.assign(document.createElement('canvas'), {width: FW, height: FH});
const sctx = small.getContext('2d', {willReadFrequently: true});
sctx.imageSmoothingQuality = 'high';
const frame = document.createElement('canvas');
const fctx = frame.getContext('2d', {willReadFrequently: true});

try { cal = JSON.parse(localStorage.getItem(KEY) || 'null') } catch (e) {}

// Mean-centred, unit-length colour vector of a region: brightness and contrast
// changes (dimmed unlocked slots, HDR, gamma) barely move the cosine similarity.
function feature(src, x, y, w, h) {
  const cx = w * CROP, cy = h * CROP;
  sctx.drawImage(src, x + cx, y + cy, w - 2 * cx, h - 2 * cy, 0, 0, FW, FH);
  const d = sctx.getImageData(0, 0, FW, FH).data;
  const v = new Float32Array(FW * FH * 3);
  let k = 0, sum = 0;
  for (let i = 0; i < d.length; i += 4) { v[k++] = d[i]; v[k++] = d[i + 1]; v[k++] = d[i + 2] }
  for (const a of v) sum += a;
  const mean = sum / v.length;
  let sq = 0;
  for (let i = 0; i < v.length; i++) { v[i] -= mean; sq += v[i] * v[i] }
  const std = Math.sqrt(sq / v.length);
  const n = Math.sqrt(sq) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return {v, std};
}

async function loadTemplates(heroes) {
  if (templates) return templates;
  const load = h => new Promise(ok => {
    const im = new Image();
    im.onload = () => ok({id: h.id, v: feature(im, 0, 0, im.naturalWidth, im.naturalHeight).v});
    im.onerror = () => ok(null);
    im.src = 'portraits/' + h.id + '.jpg';
  });
  templates = (await Promise.all(heroes.map(load))).filter(Boolean);
  return templates;
}

// A hand-drawn calibration box is never exact, so each slot is also tried
// slightly shifted and scaled; the placement that matches some hero best wins.
const SHIFTS = [];
for (const dx of [-0.06, 0, 0.06]) for (const dy of [-0.1, 0, 0.1]) for (const s of [0.94, 1]) SHIFTS.push([dx, dy, s]);

function match(f) {
  let best = -1, second = -1, id = 0;
  for (const t of templates) {
    let s = 0;
    for (let i = 0; i < t.v.length; i++) s += t.v[i] * f.v[i];
    if (s > best) { second = best; best = s; id = t.id } else if (s > second) second = s;
  }
  return {id, best, second};
}

function classify(src, x, y, w, h) {
  const centre = feature(src, x, y, w, h);
  if (centre.std < EMPTY_STD) return {id: 0, sim: 0, empty: true};
  let top = match(centre);
  const sure = m => m.best >= MIN_SIM + 0.1 && m.best - m.second >= MIN_GAP * 2;
  if (!sure(top)) for (const [dx, dy, s] of SHIFTS) {
    const sw = w * s, sh = h * s;
    const m = match(feature(src, x + dx * w + (w - sw) / 2, y + dy * h + (h - sh) / 2, sw, sh));
    if (!top || m.best > top.best) top = m;
  }
  return top.best >= MIN_SIM && top.best - top.second >= MIN_GAP ? {id: top.id, sim: top.best} : {id: 0, sim: top.best};
}

// rects are fractions of the frame: [x, y, w, h] around 5 portraits each
function readSlots(src, W, H, c) {
  const out = [];
  for (const side of ['rad', 'dire']) {
    const [x, y, w, h] = c[side];
    const sw = w * W / 5;
    for (let k = 0; k < 5; k++) out.push(classify(src, x * W + k * sw, y * H, sw, h * H));
  }
  return out; // 0-4 Radiant left to right, 5-9 Dire left to right
}

function toDraft(slots, c) {
  const mine = c.side === 'rad' ? slots.slice(0, 5) : slots.slice(5);
  const theirs = c.side === 'rad' ? slots.slice(5) : slots.slice(0, 5);
  return {
    al: mine.filter((s, k) => k !== c.me - 1 && s.id).map(s => s.id),
    en: theirs.filter(s => s.id).map(s => s.id),
    seen: slots.filter(s => s.id).length,
  };
}

function status(t) { $('capSt').textContent = t }

function tick() {
  if (!video || video.readyState < 2) return;
  const W = video.videoWidth, H = video.videoHeight;
  if (frame.width !== W) { frame.width = W; frame.height = H }
  fctx.drawImage(video, 0, 0);
  const slots = readSlots(frame, W, H, cal);
  // a hero must show up in two frames in a row before it is taken
  const stable = slots.map((s, k) => { const ok = s.id && last[k] === s.id; last[k] = s.id; return ok ? s : {id: 0} });
  const d = toDraft(stable, cal);
  window.picker.setDraft(d.en, d.al);
  status(`Считываю экран: соперников ${d.en.length}, союзников ${d.al.length}`);
}

async function start() {
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({video: {frameRate: 2}, audio: false});
  } catch (e) {
    status('Доступ к экрану не дан');
    return;
  }
  video = Object.assign(document.createElement('video'), {muted: true, playsInline: true, srcObject: stream});
  await video.play();
  stream.getVideoTracks()[0].addEventListener('ended', stop);
  status('Загружаю портреты героев…');
  await loadTemplates(window.picker.heroes);
  $('capGo').hidden = true; $('capStop').hidden = false; $('capCal').hidden = false;
  if (!cal) return calibrate();
  timer = setInterval(tick, 1000);
  tick();
}

function stop() {
  clearInterval(timer); timer = 0;
  stream?.getTracks().forEach(t => t.stop());
  stream = video = null;
  $('capGo').hidden = false; $('capStop').hidden = true; $('capCal').hidden = true;
  status('Захват остановлен. Пики можно поправить вручную.');
}

// ---- calibration: drag a box around each team's five portraits ----
function calibrate() {
  clearInterval(timer); timer = 0;
  const dlg = $('calib'), cv = $('calCv'), ctx = cv.getContext('2d');
  const W = video.videoWidth, H = video.videoHeight;
  frame.width = W; frame.height = H;
  fctx.drawImage(video, 0, 0);
  cv.width = W; cv.height = Math.round(H * VIEW);
  const draft = {rad: cal?.rad, dire: cal?.dire};
  let step = draft.rad ? 'done' : 'rad', drag = null;
  $('calSide').value = cal?.side || 'rad';
  $('calMe').value = String(cal?.me || 1);

  const text = {
    rad: 'Шаг 1 из 2. Обведи рамкой 5 портретов Radiant (левая группа в верхней полосе).',
    dire: 'Шаг 2 из 2. Обведи рамкой 5 портретов Dire (правая группа).',
    done: 'Проверь: каждая из 10 ячеек должна попадать на один портрет. Если нет — нажми «Заново».',
  };
  function draw() {
    ctx.drawImage(frame, 0, 0, W, cv.height, 0, 0, W, cv.height);
    ctx.lineWidth = Math.max(2, W / 600);
    for (const [side, col] of [['rad', '#68b043'], ['dire', '#d0442f']]) {
      const r = drag?.side === side ? drag.r : draft[side];
      if (!r) continue;
      const [x, y, w, h] = [r[0] * W, r[1] * H, r[2] * W, r[3] * H];
      ctx.strokeStyle = col;
      ctx.strokeRect(x, y, w, h);
      for (let k = 1; k < 5; k++) { ctx.beginPath(); ctx.moveTo(x + k * w / 5, y); ctx.lineTo(x + k * w / 5, y + h); ctx.stroke() }
    }
    $('calTxt').textContent = text[step];
    $('calSave').disabled = step !== 'done';
    // live preview of what the slots read as right now
    if (step === 'done') {
      const slots = readSlots(frame, W, H, draft);
      const name = id => window.picker.byId[id]?.n || '—';
      $('calRead').textContent = 'Распознано: ' + slots.map(s => s.empty ? '·' : name(s.id)).join(', ');
    } else $('calRead').textContent = '';
  }
  // pointer position as fractions of the whole frame (the canvas shows its top VIEW part)
  const pos = e => { const b = cv.getBoundingClientRect(); return [(e.clientX - b.left) / b.width, (e.clientY - b.top) / b.height * VIEW] };
  cv.onpointerdown = e => { if (step === 'done') return; cv.setPointerCapture(e.pointerId); const p = pos(e); drag = {side: step, p, r: [p[0], p[1], 0, 0]} };
  cv.onpointermove = e => {
    if (!drag) return;
    const p = pos(e), a = drag.p;
    drag.r = [Math.min(a[0], p[0]), Math.min(a[1], p[1]), Math.abs(p[0] - a[0]), Math.abs(p[1] - a[1])];
    draw();
  };
  cv.onpointerup = () => {
    if (!drag) return;
    if (drag.r[2] > 0.02 && drag.r[3] > 0.005) { draft[drag.side] = drag.r; step = drag.side === 'rad' ? 'dire' : 'done' }
    drag = null; draw();
  };
  $('calRedo').onclick = () => { draft.rad = draft.dire = null; step = 'rad'; draw() };
  $('calCancel').onclick = () => { dlg.close(); if (cal) timer = setInterval(tick, 1000); else stop() };
  $('calSave').onclick = () => {
    cal = {rad: draft.rad, dire: draft.dire, side: $('calSide').value, me: +$('calMe').value};
    try { localStorage.setItem(KEY, JSON.stringify(cal)) } catch (e) {}
    dlg.close();
    timer = setInterval(tick, 1000); tick();
  };
  draw();
  dlg.showModal();
}

function init() {
  if (!$('cap') || !navigator.mediaDevices?.getDisplayMedia) return; // phones, sandboxed frames
  $('cap').hidden = false;
  $('capGo').onclick = start;
  $('capStop').onclick = stop;
  $('capCal').onclick = () => video && calibrate();
}

// exposed for the synthetic test page
window.dotaCapture = {loadTemplates, readSlots, toDraft};
window.picker ? init() : addEventListener('picker:ready', init, {once: true});
}
