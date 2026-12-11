// Ensembly (AI 회의실) · Copyright (c) 2026 박재현. All rights reserved. 무단 복제·수정·배포 금지 (LICENSE 참고)
// 회의실의 주소록: 어떤 에이전트에게 연락할 수 있는지, 지금 어떤 키로 돌아가는지 알려 줍니다.
import { SHARED_MAX_TURNS, passcodeOk } from "./_lib/auth.js";
import { roomsReady } from "./room.js";
import { trialOn, trialLeft, TRIAL_CALLS, TRIAL_MAX_TURNS } from "./_lib/trial.js";

export default async function handler(req, res) {
  const ok = passcodeOk(req);
  // 체험 모드: 인증키가 없는 방문자도 하루 정해진 만큼 실제 AI를 써 볼 수 있어요 (남은 호출 수를 함께 알려 줘요)
  const trial = !ok && trialOn() ? { perDay: TRIAL_CALLS(), maxTurns: TRIAL_MAX_TURNS, left: await trialLeft(req) } : null;
  const proto = req.headers["x-forwarded-proto"] || "http";
  const base = `${proto}://${req.headers["x-forwarded-host"] || req.headers.host}`;
  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({
    agents: ["moderator", "critic", "strategist", "reader", "method", "policy"].map((id) => `${base}/agents/${id}`),
    serverKey: Boolean(process.env.OPENROUTER_API_KEY) && process.env.MOCK_LLM !== "1",
    requiresPasscode: Boolean(process.env.MEETING_PASSCODE),
    passcodeOk: ok,
    trial,
    sharedMaxTurns: SHARED_MAX_TURNS,
    rooms: roomsReady(),   // 폰으로 함께 참여(방 코드)를 쓸 수 있는지: 저장소가 연결돼 있어야 해요
    stt: Boolean(process.env.SONIOX_API_KEY),   // 말로 입력하기(받아쓰기)를 쓸 수 있는지
    sharedWeb: process.env.SHARED_WEB_SEARCH === "1",   // 공용 키로도 웹 검색 증강을 쓸 수 있는지 (기본은 내 키만)
  });
}
