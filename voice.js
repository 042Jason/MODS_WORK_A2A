// Ensembly (AI 회의실) · Copyright (c) 2026 박재현. All rights reserved. 무단 복제·수정·배포 금지 (LICENSE 참고)
// 말로 참여하기: 마이크 소리를 Soniox 실시간 받아쓰기로 보내고, 받아 적은 글을 입력 칸에 채워요.
// 보내기 전에 글을 고칠 수 있게 자동으로 보내지는 않아요. 운영자 키는 서버에만 있고, 브라우저는 잠깐 쓰는 임시 키만 받아요.
(() => {
  const WS_URL = "wss://stt-rt.soniox.com/transcribe-websocket";
  const RATE = 16000, MAX_MS = 60000, QUIET_MS = 12000;
  let cur = null;   // 지금 받아쓰는 세션 (한 번에 하나만)
  let closing = null;   // 멈추는 중인 세션 (남은 글을 마저 받는 1~2초 동안)

  const MIC = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
  const STOP = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>';
  const css = document.createElement("style");
  css.textContent = `.mic{flex:none;width:42px;height:42px;border-radius:999px;border:1px solid var(--hair,#d9d9d9);background:#fff;color:inherit;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0}
.mic:focus-visible{outline:2px solid var(--select,#0D99FF);outline-offset:2px}
.mic.wait{opacity:.55}
.mic.rec{background:#B42318;border-color:#B42318;color:#fff;animation:micpulse 1.4s ease-in-out infinite}
.mic[hidden]{display:none}
html:not(.stt-on) .mic.auto{display:none}
.voice{display:flex;gap:8px;align-items:flex-end}.voice>textarea,.voice>input{flex:1;min-width:0}
@keyframes micpulse{0%,100%{box-shadow:0 0 0 0 rgba(180,35,24,.35)}50%{box-shadow:0 0 0 7px rgba(180,35,24,0)}}
@media (prefers-reduced-motion:reduce){.mic.rec{animation:none}}`;
  document.head.appendChild(css);

  // 마이크 소리(브라우저마다 다른 표본율)를 16kHz 16비트로 바꿔요
  function toPcm16(f32, from) {
    const step = from / RATE, n = Math.floor(f32.length / step), out = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.floor(i * step), b = Math.min(f32.length, Math.floor((i + 1) * step));
      let s = 0; for (let j = a; j < b; j++) s += f32[j];
      const v = Math.max(-1, Math.min(1, b > a ? s / (b - a) : f32[a] || 0));
      out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    return out.buffer;
  }

  function setBtn(s, state) {
    const b = s.btn; if (!b) return;
    b.classList.toggle("rec", state === "rec"); b.classList.toggle("wait", state === "wait");
    b.innerHTML = state === "rec" ? STOP : MIC;
    b.setAttribute("aria-pressed", state === "rec" ? "true" : "false");
    b.setAttribute("aria-label", state === "rec" ? "받아쓰기 멈추기" : "말로 입력하기");
    b.title = state === "rec" ? "누르면 받아쓰기를 멈춰요" : "말로 입력하기";
  }
  function show(s) {
    if (s.dead) return;   // 이미 보낸 뒤에는 입력 칸을 다시 건드리지 않아요
    const max = s.field.maxLength > 0 ? s.field.maxLength : 4000;
    const text = (s.base + s.final + s.interim).replace(/\s+/g, " ").trimStart().slice(0, max);
    if (s.field.value !== text) { s.field.value = text; s.field.dispatchEvent(new Event("input", { bubbles: true })); }
  }

  async function stop(reason) {
    const s = cur; if (!s || s.stopping) return;
    s.stopping = true; cur = null; closing = s;
    setBtn(s, "wait");
    clearTimeout(s.maxT); clearInterval(s.quietT);
    try { s.proc && (s.proc.onaudioprocess = null); s.proc?.disconnect(); s.src?.disconnect(); } catch {}
    try { s.stream?.getTracks().forEach((t) => t.stop()); } catch {}
    try { s.ctx?.close(); } catch {}
    const ws = s.ws;
    if (ws && ws.readyState === 1) {   // 빈 메시지를 보내면 남은 글을 마저 보내 주고 끝나요
      try { ws.send(""); } catch {}
      await new Promise((r) => { s.done = r; setTimeout(r, 1500); });
    }
    try { ws?.close(); } catch {}
    s.interim = ""; show(s); setBtn(s, "idle");
    if (closing === s) closing = null;
    if (s.dead) return;
    if (reason && s.say) s.say(reason);
    if (!s.field.value.trim() && !reason && s.say) s.say("들린 말이 없어요. 마이크 가까이에서 다시 말해 주세요.");
    else if (s.field.value.trim()) s.field.focus();
  }

  function connect(s, idx) {
    const model = s.models[idx];
    const ws = new WebSocket(WS_URL); ws.binaryType = "arraybuffer"; s.ws = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ api_key: s.key, model, audio_format: "pcm_s16le", sample_rate: RATE, num_channels: 1, language_hints: ["ko", "en"], enable_endpoint_detection: true }));
      for (const b of s.queue.splice(0)) ws.send(b);
      setBtn(s, "rec");
    };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.error_code || m.error_message) {
        if (cur !== s) return;
        // 모델 이름이 바뀌었을 수 있으니, 처음에 바로 실패하면 다음 모델로 한 번 더 해 봐요
        if (!s.heard && idx + 1 < s.models.length) { try { ws.onclose = null; ws.close(); } catch {} return connect(s, idx + 1); }
        return stop("받아쓰기를 시작하지 못했어요. 잠시 뒤에 다시 해 보거나 글로 적어 주세요.");
      }
      let ended = false, interim = "";
      for (const t of m.tokens || []) {
        if (t.text === "<end>" || t.text === "<fin>") { ended = true; continue; }
        if (t.is_final) s.final += t.text; else interim += t.text;
      }
      if ((m.tokens || []).length) { s.heard = true; s.lastAt = Date.now(); }
      if (cur === s || s.stopping) { s.interim = s.stopping ? "" : interim; show(s); }
      if (m.finished) { s.done?.(); return; }
      if (ended && cur === s && s.final.trim()) stop();   // 말이 끝나면 알아서 멈춰요
    };
    ws.onerror = () => { if (cur === s) stop("받아쓰기 연결이 끊겼어요. 다시 눌러 주세요."); };
    ws.onclose = () => { s.done?.(); if (cur === s) stop(s.heard ? "" : "받아쓰기 연결이 끊겼어요. 다시 눌러 주세요."); };
  }

  async function start(o) {
    if (cur) await stop();
    const field = o.field, base = field.value.trim() ? field.value.trim() + " " : "";
    const s = { field, btn: o.button, say: o.say, base, final: "", interim: "", queue: [], heard: false, lastAt: Date.now(), models: [] };
    cur = s; setBtn(s, "wait");
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error("이 브라우저에서는 마이크를 쓸 수 없어요."), { shown: true });
      // 마이크 허용은 버튼을 누른 바로 그 순간에 물어야 해서 가장 먼저 해요
      s.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      if (cur !== s) { s.stream.getTracks().forEach((t) => t.stop()); return; }
      const AC = window.AudioContext || window.webkitAudioContext;
      s.ctx = new AC(); if (s.ctx.state === "suspended") await s.ctx.resume().catch(() => {});
      s.src = s.ctx.createMediaStreamSource(s.stream);
      s.proc = s.ctx.createScriptProcessor(4096, 1, 1);
      const mute = s.ctx.createGain(); mute.gain.value = 0;
      s.proc.onaudioprocess = (e) => {
        const buf = toPcm16(e.inputBuffer.getChannelData(0), s.ctx.sampleRate);
        if (s.ws && s.ws.readyState === 1) s.ws.send(buf); else if (s.queue.length < 60) s.queue.push(buf);   // 연결되기 전 몇 초는 모아 뒀다가 보내요
      };
      s.src.connect(s.proc); s.proc.connect(mute); mute.connect(s.ctx.destination);

      const a = (o.auth && o.auth()) || {};
      const r = await fetch("/api/stt", { method: "POST", headers: { "Content-Type": "application/json", ...(a.headers || {}) }, body: JSON.stringify(a.body || {}) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.api_key) throw Object.assign(new Error(j.error || "받아쓰기를 시작하지 못했어요."), { shown: true });
      if (cur !== s) return;
      s.key = j.api_key; s.models = Array.isArray(j.models) && j.models.length ? j.models : ["stt-rt-v6"];
      connect(s, 0);
      s.maxT = setTimeout(() => cur === s && stop(s.final.trim() ? "" : "한 번에 1분까지 받아 적어요."), MAX_MS);
      s.quietT = setInterval(() => { if (cur === s && Date.now() - s.lastAt > QUIET_MS) stop(); }, 1000);
    } catch (e) {
      const denied = e && (e.name === "NotAllowedError" || e.name === "SecurityError"), none = e && (e.name === "NotFoundError" || e.name === "OverconstrainedError");
      const msg = denied ? "마이크를 쓸 수 있게 허용해 주세요. (주소창의 자물쇠 → 마이크)" : none ? "마이크를 찾지 못했어요." : e?.shown ? e.message : "마이크를 켜지 못했어요. 글로 적어 주세요.";
      if (cur === s) { cur = null; s.stopping = true; try { s.stream?.getTracks().forEach((t) => t.stop()); s.ctx?.close(); } catch {} setBtn(s, "idle"); o.say && o.say(msg); }
    }
  }

  // 버튼 하나와 입력 칸 하나를 이어요. 누르면 시작, 다시 누르면 멈춤
  function bind(button, field, opt = {}) {
    if (!button || !field) return;
    setBtn({ btn: button }, "idle"); button.type = "button";
    field.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { if (closing && closing.field === field) closing.dead = true; if (cur && cur.field === field) { cur.dead = true; stop(); } } }, true);   // 엔터로 보낼 때도 조용히 끝내요
    button.onclick = () => {
      if (cur && cur.btn === button) return stop();
      if (!bind.told && opt.say) { bind.told = true; opt.say("말하면 글로 받아 적어요. 목소리는 받아쓰기(Soniox)에만 쓰여요."); }
      start({ field, button, auth: opt.auth, say: opt.say });
    };
  }
  // 보내기 버튼을 누르면: 지금 보이는 글 그대로 보내고 받아쓰기는 조용히 끝내요
  const cancel = () => { if (closing) closing.dead = true; if (cur) { cur.dead = true; stop(); } };   // 멈추는 중이던 것도 입력 칸을 다시 채우지 못하게 해요
  document.addEventListener("click", (e) => { if ((cur || closing) && e.target.closest && e.target.closest("button.pill.dark")) cancel(); }, true);   // 남기기·시작하기 같은 주 버튼도 마찬가지
  // 입력 칸 옆에 마이크 버튼을 만들어 붙여요 (주제 입력, 돌아보기처럼 버튼 자리가 따로 없는 칸)
  function attach(field, opt = {}) {
    if (!field || field.dataset.mic) return;
    field.dataset.mic = "1";
    const wrap = document.createElement("div"); wrap.className = "voice";
    field.parentNode.insertBefore(wrap, field); wrap.appendChild(field);
    const b = document.createElement("button"); b.className = "mic auto"; wrap.appendChild(b);
    bind(b, field, opt);
  }
  const enable = (on) => document.documentElement.classList.toggle("stt-on", Boolean(on));
  window.EnsemblyVoice = { bind, attach, enable, stop: () => stop(), cancel, active: () => Boolean(cur) };
})();
