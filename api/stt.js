// Ensembly (AI 회의실) · Copyright (c) 2026 박재현. All rights reserved. 무단 복제·수정·배포 금지 (LICENSE 참고)
// 말로 참여하기: 브라우저가 Soniox 실시간 받아쓰기에 바로 연결할 수 있게, 잠깐만 쓰는 임시 키를 내줍니다.
// 운영자의 Soniox 키(SONIOX_API_KEY)는 서버 밖으로 나가지 않아요. 임시 키는 몇 분 뒤면 못 쓰게 돼요.
// 누가 쓸 수 있나: 인증키가 맞는 사람, 방에 자리를 잡은 폰 참여자, 그리고 그 밖의 방문자(하루 한도가 작아요).
import crypto from "node:crypto";
import { passcodeOk } from "./_lib/auth.js";
import { redis, useRedis, seatValid } from "./room.js";

export const sttOn = () => Boolean(process.env.SONIOX_API_KEY);
const num = (v, d) => { const n = parseInt(v ?? d, 10); return Number.isFinite(n) && n > 0 ? n : 0; };
const MODELS = () => [...new Set([process.env.SONIOX_MODEL || "stt-rt-v6", "stt-rt-preview"].filter(Boolean))];
const day = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const who = (req) => crypto.createHash("sha256").update(`${process.env.STATE_SECRET || "ensembly"}|${String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim()}|${String(req.headers["user-agent"] || "").slice(0, 200)}`).digest("hex").slice(0, 24);

// 마이크를 한 번 켤 때마다 한 번으로 세요. 사람별·전체 하루 한도를 넘으면 그날은 글로만 참여해요.
async function take(req, cap) {
  if (!useRedis()) return !process.env.VERCEL;   // 로컬에서는 세지 않아요. 배포 환경인데 저장소가 없으면 인증키가 있는 사람만 써요
  const total = num(process.env.STT_TOTAL_PER_DAY, "2000");
  const [mine, all] = await redis(["EVAL", "local a=redis.call('INCR',KEYS[1]); if a==1 then redis.call('EXPIRE',KEYS[1],90000) end; local b=redis.call('INCR',KEYS[2]); if b==1 then redis.call('EXPIRE',KEYS[2],90000) end; return {a,b}", "2", `ensembly:stt:${day()}:u:${who(req)}`, `ensembly:stt:${day()}:all`]);
  return mine <= cap && all <= total;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "POST만 받아요." });
  if (!sttOn()) return res.status(503).json({ error: "말로 입력하기는 운영자가 받아쓰기 키를 연결해야 쓸 수 있어요." });
  const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  try {
    const pass = Boolean(process.env.MEETING_PASSCODE) && passcodeOk(req);
    const seat = !pass && b.code && b.token ? await seatValid(b.code, b.token).catch(() => false) : false;
    const cap = pass ? num(process.env.STT_PER_DAY_AUTHED, "400") : seat ? num(process.env.STT_PER_DAY_SEAT, "120") : num(process.env.STT_PER_DAY_VISITOR, "30");
    const ok = pass && !useRedis() ? true : await take(req, cap).catch(() => pass);
    if (!ok) return res.status(429).json({ error: "오늘 말로 입력할 수 있는 횟수를 다 썼어요. 글로 적어 주세요." });

    const r = await fetch("https://api.soniox.com/v1/auth/temporary-api-key", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.SONIOX_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ usage_type: "transcribe_websocket", expires_in_seconds: 300, client_reference_id: "ensembly" }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.api_key) { console.error("soniox temp key", r.status, String(j.message || j.error_message || "").slice(0, 120)); return res.status(502).json({ error: "받아쓰기 서비스에 연결하지 못했어요. 잠시 뒤에 다시 해 보거나 글로 적어 주세요." }); }
    return res.status(200).json({ api_key: j.api_key, models: MODELS() });
  } catch (e) {
    console.error("stt", String(e?.message || e).slice(0, 120));
    return res.status(500).json({ error: "받아쓰기를 시작하지 못했어요. 글로 적어 주세요." });
  }
}
