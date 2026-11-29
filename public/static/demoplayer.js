// "2D demo player" (roadmap 27b4a440, user's ask 2026-11-28): any CS2 demo replayed round by round on the radar, the
// round's events (kills, grenades, bomb) with filters, a player filter (highlight, only his events, follow camera) and
// an MP4/WebM export of a round (canvas + MediaRecorder) in 9:16, 1:1 or 16:9. The demo is parsed in this browser by
// compare-worker.js (demoparser2 in WebAssembly): nothing is uploaded. Built on review.js (the 2D review of the compare page).
(() => {
  const root = document.getElementById("dp"); if (!root) return;
  const S = JSON.parse(root.dataset.i18n);
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue("--" + n).trim();
  const C = { smoke: css("smoke") || "#cfd6e0", flash: css("flash") || "#ffe066", molotov: css("molotov") || "#ff8a3d", he: css("he") || "#ff5a5a",
              T: css("t") || "#e6a23c", CT: css("ct") || "#5aa9e6" };
  const THROWN = { smokegrenade: "smoke", flashbang: "flash", hegrenade: "he", molotov: "molotov", incgrenade: "molotov" };
  const DET = { smokegrenade_detonate: "smoke", flashbang_detonate: "flash", hegrenade_detonate: "he", inferno_startburn: "molotov" };
  const EFF = { smoke: [144, 18], molotov: [120, 7], flash: [60, .35], he: [100, .35] };   // radius (units), seconds
  const STEP = 8;          // ticks between position samples (8 per second), interpolated
  const TICK = 64;
  const status = (msg, err) => { const el = $("#dpStatus"); el.textContent = msg || ""; el.classList.toggle("err", !!err); el.hidden = !msg; };

  let W = null, EV = [], M = null, RADARS = null, ROUNDS = [], cur = null, t = 0, playing = false, speed = 1, last = 0;
  let SEL = "", FOLLOW = false, ONLY = false, FILT = { kill: true, nade: true, bomb: true };
  let SIDES = {};   // round n -> {2: team name, 3: team name}
  let cam = { x: 512, y: 512, z: 1 };
  let EXP = null;   // running export
  const cache = new Map(), pending = new Map(); let rid = 0;
  const cv = document.createElement("canvas"); cv.width = cv.height = 1024;
  const ctx = cv.getContext("2d");
  const radar = new Image();

  const px = (x, y) => [(x - M.pos_x) / M.scale * (1024 / (M.size || 1024)), (M.pos_y - y) / M.scale * (1024 / (M.size || 1024))];
  const units = (u) => u / M.scale * (1024 / (M.size || 1024));
  const clock = (tk, r) => { const s = Math.max(0, Math.floor((tk - r.start) / TICK)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  const sideOf = (n) => (n === 2 || n === "T" || n === "2" ? "T" : n === 3 || n === "CT" || n === "3" ? "CT" : "");

  // ---------------------------------------------------------------- reading the demo
  function ask(msg) {   // one request to the worker, answered by id
    return new Promise((ok, bad) => { const id = ++rid; pending.set(id, { ok, bad }); W.postMessage({ ...msg, rid: id }); });
  }
  function onWorker(e) {
    const d = e.data; if (!d || !d.rid || !pending.has(d.rid)) return;
    const { ok, bad } = pending.get(d.rid); pending.delete(d.rid);
    if (d.replay === null) bad(d.error || "?"); else ok(d);
  }
  async function readFile(buf, size) {
    status(S.reading.replace("{mb}", Math.round(size / 1e6)));
    if (W) W.terminate();
    W = new Worker(root.dataset.worker);
    const done = new Promise((ok, bad) => {
      W.onmessage = (e) => {
        const d = e.data;
        if (d.rid) return onWorker(e);
        if (d.stage) status(S["stage_" + d.stage] || S.stage_header);
        else if (d.error) bad(d.error);
        else if (d.done) ok(d);
      };
    });
    W.postMessage({ buf }, [buf]);
    let d;
    try { d = await done; } catch (err) {
      status(String(err).includes("bz2") ? S.err_bz2 : S.err_parse.replace("{e}", String(err).slice(0, 80)), true); return;
    }
    if (!RADARS) RADARS = await (await fetch(root.dataset.radars)).json();
    const map = d.header && (d.header.map_name || d.header.mapname);
    M = RADARS[map];
    if (!M) { status(S.err_map.replace("{m}", map || "?"), true); return; }
    EV = d.events || [];
    ROUNDS = rounds();
    if (!ROUNDS.length) { status(S.err_rounds, true); return; }
    await loadSides();
    status("");
    setup(map);
  }
  function rounds() {
    const starts = EV.filter((e) => e.event_name === "round_announce_match_start").map((e) => e.tick);
    const live = Math.max(0, ...(starts.length ? starts : EV.filter((e) => e.event_name === "begin_new_match").map((e) => e.tick)));
    const fe = EV.filter((e) => e.event_name === "round_freeze_end" && e.tick >= live).map((e) => e.tick).sort((a, b) => a - b);
    const ends = EV.filter((e) => e.event_name === "round_end").sort((a, b) => a.tick - b.tick);
    const out = [];
    fe.forEach((start, i) => {
      const next = fe[i + 1] ?? Infinity;
      const end = ends.find((e) => e.tick > start && e.tick <= next);
      if (!end) return;
      out.push({ n: out.length + 1, start, end: Math.min(end.tick + 4 * TICK, next), endTick: end.tick, winner: sideOf(end.winner),
                 reason: end.reason });
    });
    return out;
  }
  async function loadSides() {
    // team names (clan tags) per side at each round start; MM demos have none: the team is named after a player
    SIDES = {};
    let rows = [];
    try { const d = await ask({ teams: ROUNDS.map((r) => r.start + 32) }); rows = d.teams || {}; } catch (e) { rows = {}; }
    ROUNDS.forEach((r) => { SIDES[r.n] = rows[r.start + 32] || {}; });
    // fallback names from the roster of round 1
    const f0 = await framesOf(ROUNDS[0]).catch(() => []);
    const first = f0.length ? f0[0][1] : [];
    const capt = { 2: (first.find((p) => p[4] === 2) || [])[0], 3: (first.find((p) => p[4] === 3) || [])[0] };
    const anchor = capt[3];
    for (const r of ROUNDS) {
      const s = SIDES[r.n];
      if (s[2] && s[3]) continue;
      // which side the anchor player is on in this round decides the names
      const fr = cache.get(r.n);
      let aSide = 3;
      if (fr && fr.length) { const me = fr[0][1].find((p) => p[0] === anchor); if (me) aSide = me[4]; }
      else if (r.n > 12) aSide = r.n <= 24 ? 2 : (Math.floor((r.n - 25) / 3) % 2 ? 3 : 2);
      const A = `Time ${capt[3] || "A"}`, B = `Time ${capt[2] || "B"}`;
      SIDES[r.n] = aSide === 3 ? { 3: A, 2: B } : { 2: A, 3: B };
    }
    // the score after each round
    const sc = {};
    for (const r of ROUNDS) {
      const wname = SIDES[r.n][r.winner === "T" ? 2 : 3];
      if (wname) sc[wname] = (sc[wname] || 0) + 1;
      r.score = { ...sc };
    }
  }
  function framesOf(r) {
    if (cache.has(r.n)) return Promise.resolve(cache.get(r.n));
    const ticks = []; for (let tk = r.start; tk <= r.end; tk += STEP) ticks.push(tk);
    return ask({ replay: ticks, extra: ["health"] }).then((d) => {
      const by = new Map();
      for (const row of d.replay) {
        if (row.X == null) continue;
        if (!by.has(row.tick)) by.set(row.tick, []);
        by.get(row.tick).push([row.name, row.X, row.Y, row.yaw || 0, row.team_num, row.is_alive, row.health]);
      }
      const frames = [...by.entries()].sort((a, b) => a[0] - b[0]);
      cache.set(r.n, frames);
      return frames;
    });
  }
  function frameAt(frames, tt) {
    if (!frames || !frames.length) return [];
    let lo = 0, hi = frames.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (frames[mid][0] <= tt) lo = mid; else hi = mid - 1; }
    const a = frames[lo], b = frames[Math.min(frames.length - 1, lo + 1)];
    const w = b[0] === a[0] ? 0 : Math.min(1, Math.max(0, (tt - a[0]) / (b[0] - a[0])));
    const bm = new Map(b[1].map((p) => [p[0], p]));
    return a[1].map((p) => { const q = bm.get(p[0]) || p;
      let dy = q[3] - p[3]; if (dy > 180) dy -= 360; if (dy < -180) dy += 360;
      return [p[0], p[1] + (q[1] - p[1]) * w, p[2] + (q[2] - p[2]) * w, p[3] + dy * w, p[4], p[5], p[6]]; });
  }
  function roundEvents(r) {
    const inR = (e) => e.tick >= r.start - TICK && e.tick <= r.end;
    const kills = EV.filter((e) => e.event_name === "player_death" && inR(e)).sort((a, b) => a.tick - b.tick);
    const bomb = EV.filter((e) => /^bomb_(planted|defused|exploded)$/.test(e.event_name) && inR(e));
    const dets = EV.filter((e) => DET[e.event_name] && inR(e)).sort((a, b) => a.tick - b.tick);
    const used = new Set(), nades = [];
    for (const g of EV.filter((e) => e.event_name === "grenade_thrown" && THROWN[e.weapon] && inR(e)).sort((a, b) => a.tick - b.tick)) {
      const type = THROWN[g.weapon];
      const i = dets.findIndex((d, k) => !used.has(k) && DET[d.event_name] === type && String(d.user_steamid) === String(g.user_steamid) && d.tick > g.tick);
      if (i < 0 || g.user_X == null) continue;
      used.add(i);
      nades.push({ type, t: g.tick, d: dets[i].tick, from: [g.user_X, g.user_Y], to: [dets[i].x, dets[i].y], who: g.user_name, side: sideOf(g.user_team_num) });
    }
    return { kills, bomb, nades };
  }

  // ---------------------------------------------------------------- drawing (always on the 1024x1024 radar canvas)
  function camera(players) {
    let tx = 512, ty = 512, tz = 1;
    if (FOLLOW && SEL) {
      const p = players.find((q) => q[0] === SEL && q[5]);
      if (p) { [tx, ty] = px(p[1], p[2]); tz = 2.2; }
    }
    const k = playing || EXP ? 0.12 : 1;   // smooth while playing, jump when seeking
    cam.x += (tx - cam.x) * k; cam.y += (ty - cam.y) * k; cam.z += (tz - cam.z) * k;
    const half = 512 / cam.z;
    cam.x = Math.min(1024 - half, Math.max(half, cam.x)); cam.y = Math.min(1024 - half, Math.max(half, cam.y));
  }
  const dim = (name) => SEL && name !== SEL;
  function draw() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#0b0d11"; ctx.fillRect(0, 0, 1024, 1024);
    if (!M) return;
    const players = cur && cur.frames ? frameAt(cur.frames, t) : [];
    camera(players);
    ctx.setTransform(cam.z, 0, 0, cam.z, 512 - cam.x * cam.z, 512 - cam.y * cam.z);
    if (radar.complete && radar.naturalWidth) ctx.drawImage(radar, 0, 0, 1024, 1024);
    if (!cur) return;
    const { ev } = cur, iz = 1 / cam.z;
    for (const n of ev.nades) {
      if (t < n.t) continue;
      const [ax, ay] = px(...n.from), [bx, by] = px(...n.to), [rad, dur] = EFF[n.type] || [40, 1], end = n.d + dur * TICK;
      ctx.globalAlpha = dim(n.who) ? .35 : 1;
      if (t < n.d) {
        const w = (t - n.t) / Math.max(1, n.d - n.t), hx = ax + (bx - ax) * w, hy = ay + (by - ay) * w;
        ctx.strokeStyle = C[n.type]; ctx.lineWidth = 2 * iz; ctx.setLineDash([6 * iz, 5 * iz]);
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(hx, hy); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = C[n.type]; ctx.beginPath(); ctx.arc(hx, hy, 5 * iz, 0, 7); ctx.fill();
      } else if (t <= end) {
        const life = (t - n.d) / (dur * TICK), rr = units(rad);
        ctx.globalAlpha *= n.type === "smoke" ? .6 : n.type === "molotov" ? .5 : 1 - life;
        ctx.fillStyle = C[n.type]; ctx.beginPath(); ctx.arc(bx, by, rr * (n.type === "flash" || n.type === "he" ? .5 + life * .5 : 1), 0, 7); ctx.fill();
        if (n.type === "smoke" && end - t < 3 * TICK) {   // smoke about to fade: a ring that shrinks
          ctx.globalAlpha = .9; ctx.strokeStyle = "#fff"; ctx.lineWidth = 2 * iz;
          ctx.beginPath(); ctx.arc(bx, by, rr, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (end - t) / (3 * TICK)); ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
    }
    for (const k of ev.kills) {
      if (t < k.tick || k.user_X == null) continue;
      const [x, y] = px(k.user_X, k.user_Y), age = (t - k.tick) / TICK;
      ctx.globalAlpha = dim(k.user_name) && dim(k.attacker_name) ? .4 : 1;
      if (age < 1.6 && k.attacker_X != null) {   // the shot: attacker -> victim, for a moment
        const [ax, ay] = px(k.attacker_X, k.attacker_Y);
        ctx.strokeStyle = sideOf(k.attacker_team_num) === "T" ? C.T : C.CT; ctx.lineWidth = 2.5 * iz; ctx.globalAlpha *= 1 - age / 1.6;
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(x, y); ctx.stroke(); ctx.globalAlpha = dim(k.user_name) && dim(k.attacker_name) ? .4 : 1;
      }
      ctx.strokeStyle = sideOf(k.user_team_num) === "T" ? C.T : C.CT; ctx.lineWidth = 3 * iz; const s = 7 * iz;
      ctx.beginPath(); ctx.moveTo(x - s, y - s); ctx.lineTo(x + s, y + s); ctx.moveTo(x + s, y - s); ctx.lineTo(x - s, y + s); ctx.stroke();
      ctx.globalAlpha = 1;
    }
    for (const b of ev.bomb) {
      if (t < b.tick || b.user_X == null) continue;
      const [x, y] = px(b.user_X, b.user_Y);
      ctx.fillStyle = b.event_name === "bomb_defused" ? C.CT : "#ff4d4d";
      ctx.beginPath(); ctx.arc(x, y, (9 + 3 * Math.sin(t / 10)) * iz, 0, 7); ctx.fill();
      ctx.fillStyle = "#fff"; ctx.font = `bold ${12 * iz}px system-ui`; ctx.textAlign = "center"; ctx.fillText("C4", x, y + 4 * iz);
    }
    ctx.font = `600 ${15 * iz}px system-ui`; ctx.textAlign = "center";
    for (const p of players) {
      if (!p[5]) continue;
      const [x, y] = px(p[1], p[2]), side = p[4] === 2 ? "T" : "CT", me = p[0] === SEL;
      const a = -p[3] * Math.PI / 180, rr = (me ? 12 : 10) * iz;
      ctx.globalAlpha = dim(p[0]) ? .45 : 1;
      ctx.fillStyle = C[side]; ctx.beginPath(); ctx.moveTo(x + Math.cos(a) * rr * 1.8, y + Math.sin(a) * rr * 1.8);
      ctx.arc(x, y, rr, a + .6, a - .6 + Math.PI * 2); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = me ? "#fff" : "#000"; ctx.lineWidth = (me ? 3 : 2) * iz; ctx.stroke();
      if (p[6] != null && p[6] < 100) {   // health bar
        const bw = 24 * iz, bh = 4 * iz;
        ctx.fillStyle = "rgba(0,0,0,.7)"; ctx.fillRect(x - bw / 2, y + rr + 4 * iz, bw, bh);
        ctx.fillStyle = p[6] > 50 ? "#5fd38d" : p[6] > 20 ? "#f1c40f" : "#ff5a5a"; ctx.fillRect(x - bw / 2, y + rr + 4 * iz, bw * p[6] / 100, bh);
      }
      ctx.lineWidth = 3.5 * iz; ctx.strokeStyle = "rgba(11,13,17,.9)"; ctx.strokeText(p[0], x, y - rr - 8 * iz);
      ctx.fillStyle = me ? "#fff" : "rgba(233,236,241,.92)"; ctx.fillText(p[0], x, y - rr - 8 * iz);
      ctx.globalAlpha = 1;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    $("#dpTime").textContent = clock(t, cur.r);
    $("#dpRange").value = t;
    document.querySelectorAll("#dpFeed [data-seek]").forEach((li) => li.classList.toggle("past", +li.dataset.seek <= t));
  }
  function loop(ts) {
    const dt = last ? Math.min(0.1, (ts - last) / 1000) : 0; last = ts;
    if (cur && cur.frames && (playing || EXP)) {
      t += dt * TICK * (EXP ? EXP.speed : speed);
      const stop = EXP ? EXP.end : cur.r.end;
      if (t >= stop) { t = stop; if (EXP) finishExport(); else { playing = false; $("#dpPlay").textContent = "↺"; } }
    }
    if (cur) draw();
    if (EXP) composeExport();
    requestAnimationFrame(loop);
  }

  // ---------------------------------------------------------------- round, feed, filters
  const mine = (e) => !ONLY || !SEL || [e.attacker_name, e.user_name, e.who].includes(SEL);
  function feedItems(ev) {
    const items = [];
    if (FILT.kill) for (const k of ev.kills) if (mine(k)) items.push([k.tick, "kill",
      `<b class="${sideOf(k.attacker_team_num) === "T" ? "t" : "ct"}">${esc(k.attacker_name || "?")}</b> <span class="muted">${esc((k.weapon || "").replace("weapon_", ""))}${k.headshot ? " ⊕" : ""}</span> <b class="${sideOf(k.user_team_num) === "T" ? "t" : "ct"}">${esc(k.user_name)}</b>`]);
    if (FILT.bomb) for (const b of ev.bomb) if (mine(b)) items.push([b.tick, "bomb", `💣 ${esc(S.bomb[b.event_name] || b.event_name)}${b.user_name ? ` · ${esc(b.user_name)}` : ""}`]);
    if (FILT.nade) for (const n of ev.nades) if (mine(n)) items.push([n.t, "nade", `<span class="badge type-${n.type}">${esc(S.types[n.type] || n.type)}</span> ${esc(n.who || "")}`]);
    return items.sort((a, b) => a[0] - b[0]);
  }
  function renderFeed() {
    if (!cur) return;
    const items = feedItems(cur.ev), r = cur.r;
    $("#dpFeed").innerHTML = items.map(([tk, k, html]) => `<li data-seek="${tk}" class="dp-${k}"><span class="muted">${clock(tk, r)}</span> ${html}</li>`).join("");
    const span = Math.max(1, r.end - r.start);
    $("#dpMarks").innerHTML = items.filter(([, k]) => k !== "nade").map(([tk, k]) =>
      `<i class="dp-mark dp-m-${k}" style="left:${((tk - r.start) / span * 100).toFixed(2)}%"></i>`).join("");
  }
  function scoreHtml(r) {
    const s = SIDES[r.n] || {}, sc = r.score || {}, prev = ROUNDS[r.n - 2];
    const before = prev ? prev.score : {};
    const team = (side) => { const nm = s[side] || (side === 2 ? "TR" : "CT"); return `<span class="${side === 2 ? "t" : "ct"}"><b>${esc(nm)}</b> ${before[nm] || 0}</span>`; };
    return `${team(3)} <span class="muted">×</span> ${team(2)} <span class="muted small">· ${esc(S.round)} ${r.n} · ${esc(S.win[r.winner === "T" ? "t" : "ct"])}</span>`;
  }
  async function pick(n) {
    const r = ROUNDS.find((x) => x.n === n); if (!r || EXP) return;
    document.querySelectorAll("#dpRounds [data-round]").forEach((b) => b.classList.toggle("on", +b.dataset.round === n));
    playing = false; $("#dpPlay").textContent = "▶";
    cur = { r, ev: roundEvents(r), frames: cache.get(r.n) || null };
    t = r.start;
    const range = $("#dpRange"); range.min = r.start; range.max = r.end; range.value = t;
    $("#dpScore").innerHTML = scoreHtml(r);
    renderFeed();
    if (!cur.frames) {
      $("#dpMsg").textContent = S.loading;
      try { const frames = await framesOf(r); if (cur.r !== r) return; cur.frames = frames; $("#dpMsg").textContent = ""; }
      catch (e) { $("#dpMsg").textContent = S.error; return; }
    }
    playing = true; $("#dpPlay").textContent = "❚❚";
  }
  function setup(map) {
    radar.src = `/static/radars/${M.slug}.webp`;
    radar.onload = draw;
    $("#dpStage").innerHTML = ""; $("#dpStage").appendChild(cv);
    $("#dpRounds").innerHTML = ROUNDS.map((r) => {
      const s = r.score || {}, names = Object.keys(s);
      const tip = names.map((k) => `${k} ${s[k]}`).join(" × ");
      return `<button type="button" class="rv-r ${r.winner === "T" ? "t" : "ct"}" data-round="${r.n}" title="${esc(tip)}">${r.n}</button>`;
    }).join("");
    // the players, by team (names of round 1)
    const f0 = cache.get(1) || [];
    const roster = f0.length ? f0[0][1] : [];
    const s1 = SIDES[1] || {};
    const opt = (side) => `<optgroup label="${esc(s1[side] || (side === 2 ? "TR" : "CT"))}">${roster.filter((p) => p[4] === side).map((p) => p[0]).sort()
      .map((nm) => `<option value="${esc(nm)}">${esc(nm)}</option>`).join("")}</optgroup>`;
    $("#dpPlayer").innerHTML = `<option value="">${esc(S.all)}</option>${opt(3)}${opt(2)}`;
    $("#dpApp").hidden = false;
    $("#dpDrop").hidden = false;
    pick(1);
  }

  // ---------------------------------------------------------------- export (canvas -> MediaRecorder)
  const MIMES = ["video/mp4;codecs=avc1.42E01E", "video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
  const FMT = { v: [1080, 1920], sq: [1080, 1080], h: [1920, 1080] };
  function startExport() {
    if (!cur || !cur.frames || EXP) return;
    const mime = window.MediaRecorder && MIMES.find((m) => MediaRecorder.isTypeSupported(m));
    if (!mime) { $("#dpExpMsg").textContent = S.exp_unsup; return; }
    const fmt = $("#dpFmt").value, [w, h] = FMT[fmt];
    const out = document.createElement("canvas"); out.width = w; out.height = h;
    const range = $("#dpExpRange").value;
    const from = range === "view" ? t : cur.r.start;
    const stream = out.captureStream(30);
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8e6 });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    EXP = { out, octx: out.getContext("2d"), fmt, rec, chunks, mime, from, end: cur.r.end, speed: +$("#dpExpSpeed").value, cancelled: false };
    rec.onstop = () => {
      const done = EXP; EXP = null; setExportUi(false);
      if (!done || done.cancelled) { $("#dpExpMsg").textContent = S.exp_note; return; }
      const ext = done.mime.startsWith("video/mp4") ? "mp4" : "webm";
      const name = `pronades_${M.slug}_round${cur.r.n}${SEL ? "_" + SEL.replace(/[^\w-]+/g, "") : ""}.${ext}`;
      const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(done.chunks, { type: done.mime.split(";")[0] })); a.download = name;
      document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
      $("#dpExpMsg").textContent = S.exp_done.replace("{f}", name);
    };
    t = from; playing = false; $("#dpPlay").textContent = "▶";
    setExportUi(true);
    rec.start(500);
  }
  function finishExport() { if (EXP && EXP.rec.state !== "inactive") EXP.rec.stop(); }
  function cancelExport() { if (EXP) { EXP.cancelled = true; finishExport(); } }
  function setExportUi(on) {
    $("#dpExpGo").hidden = on; $("#dpExpCancel").hidden = !on;
    document.querySelector(".dp-exp-bar").hidden = !on;
    ["#dpFmt", "#dpExpSpeed", "#dpExpRange", "#dpPlayer"].forEach((s) => { $(s).disabled = on; });
  }
  function composeExport() {
    const { out, octx: o, fmt } = EXP, [w, h] = [out.width, out.height], r = cur.r;
    const p = Math.min(1, (t - EXP.from) / Math.max(1, EXP.end - EXP.from));
    $("#dpExpFill").style.width = `${(p * 100).toFixed(1)}%`;
    $("#dpExpMsg").textContent = S.exp_rec.replace("{p}", Math.round(p * 100));
    o.fillStyle = "#0b0d11"; o.fillRect(0, 0, w, h);
    // radar square: top area in 9:16, all of it in 1:1, left in 16:9
    const sq = fmt === "h" ? h : w, rx = 0, ry = fmt === "v" ? 300 : 0;
    o.drawImage(cv, rx, ry, sq, sq);
    // header: teams + score + round + clock
    const s = SIDES[r.n] || {}, prev = ROUNDS[r.n - 2], before = prev ? prev.score : {};
    const hx = fmt === "h" ? sq + (w - sq) / 2 : w / 2, hy = fmt === "v" ? 120 : fmt === "h" ? 120 : 70;
    if (fmt === "sq") { o.fillStyle = "rgba(11,13,17,.78)"; o.fillRect(0, 0, w, 140); }
    o.textAlign = "center"; o.textBaseline = "middle";
    const nm3 = s[3] || "CT", nm2 = s[2] || "TR";
    const avail = (fmt === "h" ? w - sq : w) - 80;   // long names ("Lynn Vision Gaming") shrink to fit the header
    let fs = 54;
    for (; fs > 26; fs -= 2) {
      o.font = `800 ${fs}px system-ui`;
      const half = Math.max(o.measureText(`${nm3}  ${before[nm3] || 0}`).width, o.measureText(`${before[nm2] || 0}  ${nm2}`).width);
      if (2 * half + 60 <= avail) break;
    }
    o.font = `800 ${fs}px system-ui`; o.fillStyle = C.CT; o.textAlign = "right"; o.fillText(`${nm3}  ${before[nm3] || 0}`, hx - 30, hy);
    o.fillStyle = "#fff"; o.textAlign = "center"; o.fillText("×", hx, hy);
    o.fillStyle = C.T; o.textAlign = "left"; o.fillText(`${before[nm2] || 0}  ${nm2}`, hx + 30, hy);
    o.textAlign = "center"; o.font = "600 34px system-ui"; o.fillStyle = "#cfd6e0";
    o.fillText(`${M.name || M.slug} · ${S.round} ${r.n} · ${clock(t, r)}${SEL ? " · " + SEL : ""}`, hx, hy + 62);
    // kill feed: the last kills (6 s)
    const kills = cur.ev.kills.filter((k) => k.tick <= t && t - k.tick < 6 * TICK).slice(-5);
    const fx = fmt === "h" ? sq + 40 : 40, fy = fmt === "v" ? ry + sq + 60 : fmt === "h" ? 260 : h - 60 - kills.length * 64;
    o.font = "700 38px system-ui"; o.textAlign = "left";
    kills.forEach((k, i) => {
      const y = fy + i * 64;
      if (fmt === "sq") { o.fillStyle = "rgba(11,13,17,.72)"; o.fillRect(fx - 16, y - 28, w - 2 * fx + 32, 56); }
      let x = fx;
      const part = (txt, col) => { o.fillStyle = col; o.fillText(txt, x, y); x += o.measureText(txt).width + 16; };
      part(k.attacker_name || "?", sideOf(k.attacker_team_num) === "T" ? C.T : C.CT);
      part(`${(k.weapon || "").replace("weapon_", "")}${k.headshot ? " ⊕" : ""}`, "#9aa3ad");
      part(k.user_name || "?", sideOf(k.user_team_num) === "T" ? C.T : C.CT);
    });
    o.font = "700 30px system-ui"; o.textAlign = "right"; o.fillStyle = "rgba(245,184,61,.95)";
    o.fillText("pronades.com.br", w - 30, h - 34);
  }

  // ---------------------------------------------------------------- UI
  $("#dpFile").onchange = async (e) => { const f = e.target.files[0]; if (f) readFile(await f.arrayBuffer(), f.size); };
  const drop = $("#dpDrop");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", async (e) => { e.preventDefault(); drop.classList.remove("over"); const f = e.dataTransfer.files[0]; if (f) readFile(await f.arrayBuffer(), f.size); });
  $("#dpPlay").onclick = () => {
    if (!cur || !cur.frames || EXP) return;
    if (t >= cur.r.end) t = cur.r.start;
    playing = !playing; $("#dpPlay").textContent = playing ? "❚❚" : "▶";
  };
  $("#dpRange").oninput = (e) => { if (!EXP) { t = +e.target.value; } };
  $("#dpSpeed").onchange = (e) => { speed = +e.target.value; };
  $("#dpRounds").onclick = (e) => { const b = e.target.closest("[data-round]"); if (b) pick(+b.dataset.round); };
  $("#dpFeed").onclick = (e) => { const li = e.target.closest("[data-seek]"); if (!li || !cur || EXP) return; t = Math.max(cur.r.start, +li.dataset.seek - 3 * TICK); };
  $("#dpPlayer").onchange = (e) => { SEL = e.target.value; renderFeed(); };
  $("#dpFollow").onchange = (e) => { FOLLOW = e.target.checked; };
  $("#dpOnly").onchange = (e) => { ONLY = e.target.checked; renderFeed(); };
  document.querySelectorAll("#dp [data-f]").forEach((c) => { c.onchange = () => { FILT[c.dataset.f] = c.checked; renderFeed(); }; });
  $("#dpExpOpen").onclick = () => { $("#dpExport").hidden = !$("#dpExport").hidden; };
  $("#dpExpGo").onclick = startExport;
  $("#dpExpCancel").onclick = cancelExport;
  document.addEventListener("keydown", (e) => {
    if (!cur || EXP || /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement && document.activeElement.tagName) && document.activeElement.type !== "range") return;
    if (e.key === " ") { e.preventDefault(); $("#dpPlay").click(); }
    else if (e.key === "ArrowRight") { e.preventDefault(); t = Math.min(cur.r.end, t + 5 * TICK); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); t = Math.max(cur.r.start, t - 5 * TICK); }
    else if (e.key === "ArrowDown") { e.preventDefault(); pick(Math.min(ROUNDS.length, cur.r.n + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); pick(Math.max(1, cur.r.n - 1)); }
  });
  // ?demo=/path/file.dem (same site only): opens a demo by link, e.g. a pro match hosted on the site later
  const q = new URLSearchParams(location.search).get("demo");
  if (q && q.startsWith("/") && !q.startsWith("//")) {
    status(S.reading.replace("{mb}", "…"));
    fetch(q).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(r.status))).then((b) => readFile(b, b.byteLength))
      .catch((e) => status(S.err_parse.replace("{e}", String(e)), true));
  }
  requestAnimationFrame(loop);
})();
