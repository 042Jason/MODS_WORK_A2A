// Ensembly (AI 회의실) · Copyright (c) 2026 박재현. All rights reserved. 무단 복제·수정·배포 금지 (LICENSE 참고)
// 체험 모드: 인증키도 내 키도 없는 방문자가 하루에 정해진 만큼만 공용 키로 실제 AI를 써 볼 수 있어요.
// 방문자별·전체 하루 호출 수를 저장소(Upstash Redis)에 세어서 비용을 막아요. 저장소가 없으면 체험 모드는 꺼져요.
import crypto from "node:crypto";
import { redis, useRedis } from "../room.js";

const num = (v, d) => { const n = parseInt(v ?? d, 10); return Number.isFinite(n) && n > 0 ? n : 0; };
export const TRIAL_CALLS = () => num(process.env.TRIAL_CALLS_PER_DAY, "80");            // 방문자 한 명이 하루에 부를 수 있는 AI 호출 수 (8턴 회의 서너 번). 0이면 끔
export const TRIAL_TOTAL = () => num(process.env.TRIAL_CALLS_TOTAL_PER_DAY, "1200");     // 모든 방문자를 합친 하루 상한
export const TRIAL_MAX_TURNS = Math.max(4, num(process.env.TRIAL_MAX_TURNS, "8") || 8); // 체험 회의의 최대 턴 수
// 인증키가 걸려 있고(=공용 키가 잠겨 있고) 저장소가 있을 때만 체험 모드가 의미가 있어요
export const trialOn = () => Boolean(process.env.OPENROUTER_API_KEY) && process.env.MOCK_LLM !== "1" && Boolean(process.env.MEETING_PASSCODE) && TRIAL_CALLS() > 0 && useRedis();

const day = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);   // 한국 날짜 기준으로 하루
// 방문자 구분은 IP를 그대로 저장하지 않고, 비밀값을 섞은 해시로만 해요
const who = (req) => crypto.createHash("sha256").update(`${process.env.STATE_SECRET || "ensembly"}|${String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim()}|${String(req.headers["user-agent"] || "").slice(0, 200)}`).digest("hex").slice(0, 24);   // 같은 와이파이를 쓰는 교실에서도 기기별로 세도록 브라우저 정보도 섞어요
const keys = (req) => [`ensembly:trial:${day()}:u:${who(req)}`, `ensembly:trial:${day()}:all`];

// 호출 한 번을 쓰고, 남았는지 알려 줘요. 한도를 넘으면 ok=false
export async function trialTake(req) {
  const [mine, all] = await redis(["EVAL", "local a=redis.call('INCR',KEYS[1]); if a==1 then redis.call('EXPIRE',KEYS[1],90000) end; local b=redis.call('INCR',KEYS[2]); if b==1 then redis.call('EXPIRE',KEYS[2],90000) end; return {a,b}", "2", ...keys(req)]);
  return { ok: mine <= TRIAL_CALLS() && all <= TRIAL_TOTAL(), left: Math.max(0, Math.min(TRIAL_CALLS() - mine, TRIAL_TOTAL() - all)) };
}
export async function trialLeft(req) {
  try { const [mine, all] = await redis(["MGET", ...keys(req)]); return Math.max(0, Math.min(TRIAL_CALLS() - (parseInt(mine, 10) || 0), TRIAL_TOTAL() - (parseInt(all, 10) || 0))); }
  catch { return 0; }
}
