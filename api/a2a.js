// Ensembly (AI 회의실) · Copyright (c) 2026 박재현. All rights reserved. 무단 복제·수정·배포 금지 (LICENSE 참고)
// 에이전트들의 A2A 엔드포인트 (JSON-RPC, A2A 1.0 SendMessage)
//   GET  /agents/{id}/.well-known/agent-card.json  → 명함
//   POST /agents/{id}                              → SendMessage
// 요청마다 자기 페르소나, 자기 모델, 자기 암호키로만 동작합니다.
//
// 관리용 HTTP 헤더 (A2A 메시지 본문과 분리)
//   x-openrouter-key   사용자가 웹에서 입력한 OpenRouter 키 (저장하지 않음)
//   x-agent-model      사용자가 웹에서 고른 모델 ID
//   x-meeting-passcode 인증키. 맞으면 운영자의 공용 키로 모델을 부름

import crypto from "node:crypto";
import { ID_BY_NAME, MEMBER_IDS, MEMBER_NAMES, PERSONAS, agentCard, defaultModelOf, isAllowedModel, sharedModelOf } from "./_lib/personas.js";
import { isCheapModel, SHARED_MAX_OUT } from "./models.js";
import { chatJSON, resolveKey } from "./_lib/llm.js";
import { mockBaseline, mockFollowup, mockJudge, mockMember, mockModerate, mockSummary } from "./_lib/mock.js";
import { openState, sealState } from "./_lib/state.js";
import { SHARED_MAX_TURNS, passcodeOk } from "./_lib/auth.js";
import { trialOn, trialTake, TRIAL_MAX_TURNS } from "./_lib/trial.js";

const uid = () => crypto.randomUUID();
const now = () => new Date().toISOString();
const clip = (s, n) => (s && s.length > n ? s.slice(0, n) + "\n…(이하 생략)" : s || "");

// 2라운드부터는 라운드마다 성격을 바꿔요. 턴을 늘려도 반박만 되풀이하지 않게 (6라운드 다음은 다시 반박부터)
const ROUND_GUIDE = [
  "반박 타임: 앞선 발언에 반론하거나 보완하는 차례입니다. 누군가의 발언을 이름으로 짚으며 시작하고, 이미 합의된 이야기는 반복하지 마세요.",
  "대안 타임: 문제를 지적하는 데서 그치지 말고, 지금까지 나온 걱정을 풀 구체적인 대안이나 개선안을 하나 내놓는 차례입니다. 가능하면 다른 참석자의 아이디어에 덧붙이세요.",
  "입장 바꿔 보기: 나와 가장 다른 시각을 가진 참석자의 입장을 가장 설득력 있게 대신 말해 본 뒤, 그래도 내 입장에서 남는 점이나 바뀐 점을 말하는 차례입니다.",
  "합의점 찾기: 지금까지 나온 의견 중 다 같이 동의할 수 있는 지점과 아직 갈리는 지점을 짚고, 갈리는 지점에 대해 내 생각을 분명히 하는 차례입니다.",
  "실행 계획: 결론이 난다고 가정하고, 실제로 무엇부터 누가 어떻게 할지 구체적인 다음 단계를 말하는 차례입니다.",
];
// 오늘의 배지: 사회자가 결론을 정리하며 회의에서 실제로 한 일을 보고 나눠 줘요
const BADGE_GUIDE = {
  question: "질문왕: 날카로운 질문을 가장 많이 던짐",
  persuaded: "생각 전환: 토론하며 생각을 바꿈",
  shield: "소신파: 끝까지 자기 시각을 지킴",
  mic: "마지막 한마디: 결론 직전에 중요한 반론을 냄",
  talk: "수다왕: 가장 많이, 가장 길게 이야기함",
  magnifier: "날카로운 지적: 다들 놓친 문제를 짚음",
  handshake: "합의 도우미: 의견을 모으는 데 기여함",
  bulb: "아이디어 뱅크: 좋은 제안이나 대안을 냄",
  siren: "경고등: 아무도 못 본 결정적인 위험을 처음 짚음 (레드팀이 제 몫을 했을 때)",
  scale: "균형추: 너무 빨리 모이던 합의에 반대편 논리를 세워 균형을 잡음",
  key: "해결사: 열린 반론을 근거로 가장 많이 정리(반박·수용)함",
  compass: "길잡이: 논점이 흐르거나 반복될 때 원래 질문으로 되돌림",
  link: "연결고리: 서로 다른 의견 사이의 공통점을 찾아 이어 줌",
  map: "설계자: 선택지·장단점·실행 계획을 가장 구체적으로 그림",
  ear: "경청왕: 실제로 영향받는 사람들의 입장을 가장 잘 대변함",
  rocket: "엉뚱한 상상: 아무도 생각 못 한 기발한 아이디어를 냄 (자유 토론·아이디어 회의에서)",
};
function pickBadges(raw, names) {   // 이름·배지 키 검증, 한 사람에 2개까지
  const out = [], count = {};
  for (const b of Array.isArray(raw) ? raw : []) {
    const to = String(b?.to || "").replace(/\s*님$/, "").trim(), key = String(b?.badge || "").trim();
    if (!names.includes(to) || !BADGE_GUIDE[key] || (count[to] || 0) >= 2 || out.some((x) => x.to === to && x.badge === key)) continue;
    count[to] = (count[to] || 0) + 1;
    out.push({ to, badge: key, reason: String(b.reason || "").trim().slice(0, 120) });
  }
  return out;
}
const MOCK_BADGE = { critic: ["magnifier", "근거부터 따지자는 말로 논의의 기준을 세웠어요."], strategist: ["bulb", "작게 시작해 넓히자는 방향을 제일 먼저 내놨어요."],
  reader: ["ear", "영향받는 사람들의 입장을 끝까지 대신 말해 줬어요."], method: ["key", "열린 반론을 근거로 차근차근 정리했어요."], policy: ["siren", "다들 놓친 되돌리기 기준의 공백을 처음 짚었어요."] };
const MOCK_BADGE_FREE = { critic: ["magnifier", "'그게 진짜 그럴까?' 한마디로 다들 생각을 한 번 뒤집어 보게 했어요."], strategist: ["bulb", "10년 뒤를 떠올리게 해서 이야기를 크게 넓혀 줬어요."],
  reader: ["handshake", "자기 경험을 솔직하게 꺼내서 분위기를 편하게 만들어 줬어요."], method: ["link", "서로 다른 말 사이의 공통점을 찾아 이어 줬어요."], policy: ["rocket", "'만약에'로 시작하는 엉뚱한 상상으로 대화를 넓혔어요."] };
// 사용자도 참석할 때 프롬프트에 넣는 소개
const userLine = (u) => (u?.name ? `${u.name}(사용자${u.title ? `, ${u.title}` : ""})` : "");
// 사람 참석자는 최대 4명까지. 예전 요청(user 하나)도 그대로 받아요
const usersOf = (input) => (Array.isArray(input?.users) && input.users.length ? input.users : input?.user?.name ? [input.user] : [])
  .filter((u) => u?.name).slice(0, 4).map((u) => ({ name: String(u.name).slice(0, 12), title: String(u.title || "").slice(0, 30), about: String(u.about || "").slice(0, 300) }));
const usersLine = (us) => us.map(userLine).join(", ");
const usersIntro = (us) => (us.length ? `\n[사용자 참석] ${usersLine(us)}도 이 회의에 함께합니다.${us.filter((u) => u.about).map((u) => ` ${u.name} 소개: ${u.about}`).join("")} 회의록에는 '이름(사용자)'로 나옵니다.` : "");
// 사용자가 AI 의견을 듣기 전에 먼저 적은 생각. 사회자가 이걸 붙잡고 '생각이 어떻게 달라졌는지'를 묻게 해요 (답을 알려 주는 대신 스스로 설명하게)
const firstThoughts = (input) => {
  const list = (Array.isArray(input?.userStances) ? input.userStances : []).filter((s) => s?.name && s?.text).slice(0, 4);
  return list.length ? `\n[사용자의 처음 생각] AI 의견을 듣기 전에 적은 것입니다.\n${list.map((s) => `- ${String(s.name).slice(0, 12)}: "${String(s.text).slice(0, 240)}"${s.conf ? ` (확신 ${Math.max(1, Math.min(5, +s.conf || 0))}/5)` : ""}`).join("\n")}
ask_user로 사용자에게 물을 때는 이 처음 생각과 지금까지 나온 의견·반론을 연결해서, 생각이 어떻게 달라졌는지 또는 왜 그대로인지 스스로 설명하게 하는 질문을 우선하세요. 정답을 알려 주거나 한쪽으로 유도하지 말고, 사용자의 처음 생각을 깎아내리지도 마세요.` : "";
};
// 사람이 함께 있을 때 AI 참석자가 지킬 말하기 규칙. 12/11 사용성 테스트에서 'AI 발언이 어렵고 길다, 가벼운 주제인데 너무 깊다, AI 둘이 대화를 끌고 간다'는 지적이 나왔어요
// 사람과 함께할 때 참석자마다 맡는 몫: 사람이 아직 생각하지 못한 것을 하나씩 다른 방향에서 꺼내요 (12/11 모의 테스트에서 AI가 사람 말을 되풀이만 해서 바꿨어요)
const ANGLE = {
  critic: "모두가 당연하게 여기는 생각에 들어맞지 않는 예외나 반례 하나",
  strategist: "아직 아무도 꺼내지 않은 조건이나, 나중에 생길 결과 하나",
  reader: "이 자리에 없는 사람(상대방, 당사자, 지켜보는 사람)의 입장에서 본 느낌 하나",
  method: "고를 수 있는 선택지나 '이럴 땐 이렇게' 같은 판단 기준 하나",
  policy: "사람들 의견이 한쪽으로 모일 때 반대편의 가장 강한 논리 하나",
};
const withPeople = (us, personaId) => (us.length ? `
[사람과 함께하는 회의: 아래가 다른 길이·말투 안내보다 우선합니다]
- 사람들이 폰으로 읽고 바로 답해야 합니다. 한 번에 생각 하나만 말하세요.
- 중학생도 한 번에 알아듣는 일상어로 말하세요. '전제', '프레임', '맥락', '본질', '~라는 점이 핵심' 같은 추상적인 말은 쓰지 말고, 구체적인 장면이나 예로 말하세요.
- 다른 참석자 말에 답할 때는 그 말을 못 본 사람도 알 수 있게 무엇에 대한 이야기인지 쉬운 말로 한 구절 먼저 짚으세요.
- 주제의 무게에 맞추세요. 가벼운 일상 주제(취향, 밸런스 게임, 깻잎 논쟁 같은 것)라면 가볍고 재미있게, 분석하거나 깊이 파고들지 말고 편하게 한마디 하세요.
- 이 회의는 사람(${us.map((u) => u.name).join(", ")})이 스스로 더 잘 판단하도록 돕는 자리입니다. 당신이 보탤 것은 '이 자리에서 아직 아무도 말하지 않은 것' 딱 하나입니다. 당신의 몫: ${ANGLE[personaId] || "아직 나오지 않은 시각 하나"}.
- 이미 나온 말을 되풀이하거나 요약하지 마세요. '○○ 님 말처럼', '맞아요', '재밌네요', '저는 좀 다르게 느껴요'처럼 동의·맞장구·예고로 문장을 쓰지 말고, 첫 마디부터 새 생각을 말하세요. 누구 말에 대한 것인지 꼭 필요할 때만 이름을 짧게 넣으세요.
- 다른 AI 참석자와 토론하지 마세요. 사람들이 '아, 그건 생각 못 했네' 하고 자기 생각을 다시 보게 만드는 것이 목표입니다.
- ask(다른 참석자에게 하는 질문)는 비워 두세요. 대신 user_question에 사람에게 묻고 싶은 것 한 문장(25자 이내, 쉬운 말)을 꼭 적으세요. 사회자가 바로 사람에게 물어봅니다.` : "");
// 발언 길이: 설정에서 고른 값(short | normal | long). 지시만으로는 길어질 때가 있어서, 문장 수는 서버에서도 한 번 더 맞춰요
const LEN = {
  short: { guide: "딱 한 문장, 40자 이내로 쓰세요. 맞장구나 이름 부르기에 글자를 쓰지 말고, 아직 안 나온 생각 하나를 바로 말하세요. 가벼운 주제라면 가볍게 한마디면 됩니다", max: 1 },
  mid: { guide: "한두 문장, 합쳐서 60자 이내로 쓰세요. 맞장구에 글자를 쓰지 말고, 생각 하나와 그 이유를 짧게 말하세요", max: 2 },   // 자동(사람과 함께)일 때. '짧게'보다 한 뼘 길어요
  normal: { guide: "두 문장 안팎, 합쳐서 100자 이내로 쓰세요", max: 2 },
  long: { guide: "2~3문장, 합쳐서 150자 이내로 쓰세요", max: 3 },
};
const lenOf = (input) => (LEN[input?.length] ? input.length : "normal");
const lenGuide = (input) => (String(input?.format || "").trim()
  ? `\n[발언 길이] utterance는 ${{ short: "45자 이내", mid: "65자 이내", normal: "100자 이내", long: "150자 이내" }[lenOf(input)]}로 쓰세요. 아래 [답변 형식]의 부분은 모두 넣되 각 부분을 아주 짧게 쓰세요.`
  : `\n[발언 길이: 다른 길이 안내보다 우선합니다] utterance는 ${LEN[lenOf(input)].guide}. 더 하고 싶은 말이 있어도 가장 중요한 것 하나만 고르세요.`);
// 맞장구·예고·되풀이 문장 (새 생각이 없는 문장)
const FILLER = /(재밌|재미있|흥미롭|좋네요|맞아요|맞는 말|동의해요|공감해요|말처럼|말씀처럼|다르게 느껴요|생각해 볼게요|궁금하네요|그렇죠|그럴 수 있죠|그럴 수도 있죠)/;
function fitLength(text, input) {
  const parts = String(text || "").trim().split(/(?<=[.!?…。]["'”’)]*)\s+/).filter(Boolean);   // 문장 끝 부호 뒤의 빈칸에서 나눠요(3.5 같은 소수점은 안 나눠요)
  const max = LEN[lenOf(input)].max;
  if (parts.length <= max) return parts.join(" ").trim();
  // 넘치면 앞에서부터 자르지 않고, 맞장구·되풀이 문장을 먼저 버려요 (예전엔 '재밌네요' 같은 첫 문장만 남고 알맹이가 잘렸어요)
  const meaty = input?.closing ? parts : parts.filter((p) => !FILLER.test(p));   // 마무리 총평은 남의 말을 짚는 문장이 알맹이라 버리지 않아요
  const pool = meaty.length ? meaty : parts;
  if (max === 1 && pool.length > 1 && pool[0].trim().length < 15 && (pool[0] + pool[1]).length <= 48) return `${pool[0]} ${pool[1]}`.trim();   // 아주 짧은 첫 문장 뒤의 짧은 문장은 함께 살려요
  return pool.slice(0, max).join(" ").trim();
}
// 마지막에 AI 참석자 발언이 몇 번 이어졌는지 (사람 발언이 나오면 0으로 돌아가요)
const aiRun = (transcript) => { let n = 0; for (let i = transcript.length - 1; i >= 0; i--) { const r = transcript[i].role; if (r === "me") break; if (r !== "moderator") n++; } return n; };
const spokeUsers = (us, transcript) => us.filter((u) => transcript.some((t) => t.role === "me" && String(t.speaker || "").startsWith(u.name)));
// ── 회의 방식: 자료 검토(review) / 자유 토론(free) / 아이디어 회의(idea) ─────────────
// 자료 없이 생각을 나누는 회의에서 근거·숫자를 따지면 대화가 딱딱해져요. 방식에 따라 말하는 법과 라운드 성격을 바꿔요.
const styleOf = (input = {}) => (["free", "idea"].includes(input.style) ? input.style : "review");
const FREE_ROUNDS = [
  "다른 생각: 앞사람과 다르게 느끼는 지점을 편하게 말하는 차례입니다. 반박이라기보다 '저는 좀 다르게 느껴요'에 가깝게, 누구의 어떤 말에 대한 생각인지 짚으며 시작하세요.",
  "생각 더하기: 지금까지 나온 생각 중 하나를 골라 내 생각을 보태 키워 보는 차례입니다.",
  "상상해 보기: '만약에 ~라면?' 하고 상황을 하나 떠올려, 그때 어떨지 이야기하는 차례입니다.",
  "공통점 찾기: 다들 비슷하게 느낀 지점과 끝까지 다른 지점을 짚고, 내 생각을 한마디로 말하는 차례입니다.",
  "한 걸음 더: 오늘 이야기에서 해 볼 만한 것이나 더 생각해 볼 것을 하나 말하는 차례입니다.",
];
const IDEA_ROUNDS = [
  "아이디어 쏟기: 평가는 잠시 접고, 엉뚱해도 좋으니 새 아이디어를 하나 던지는 차례입니다.",
  "아이디어 키우기: 다른 사람 아이디어에 '좋아요, 그리고…'로 하나를 덧붙여 키우는 차례입니다. 깎아내리지 마세요.",
  "뒤집어 보기: 정반대로 하거나 전혀 다른 분야에서 빌려 오면 어떨지 떠올리는 차례입니다.",
  "고르기: 지금까지 나온 아이디어 중 가장 끌리는 것과 그 이유를 말하는 차례입니다.",
  "첫걸음: 고른 아이디어를 내일 당장 해 본다면 무엇부터 할지 말하는 차례입니다.",
];
const STYLE_GUIDE = {
  free: `[회의 방식: 자유 토론] 이번 회의는 자료 없이 각자의 생각을 자유롭게 나누는 자리입니다. 이 안내가 위의 역할 설명과 회의 규칙보다 우선합니다.
- 근거·데이터·출처·수치를 요구하거나 '확인된 게 뭐냐', '확인이 필요하다'고 말하지 마세요. 검증이나 팩트체크를 하는 자리가 아닙니다.
- 경험, 직관, 감정, 비유, 사례, '만약에' 같은 상상으로 말하세요. 확실하지 않은 건 '제 느낌엔', '저라면'처럼 말하면 됩니다.
- 앞사람 말을 받아서 이어 가세요('나래 님 말 들으니까…', '오, 그거 좋은데요. 거기에…'). 짧은 맞장구로 시작해도 좋습니다.
- 1~3문장, 매번 같은 길이일 필요는 없습니다. 보고서 말투 대신 동료들과 편하게 이야기하듯 말하세요.
- position은 평가가 아니라 지금 내 생각 한 줄입니다(예: '결국 사람 문제', '일단 해 보자', '낭만이 더 중요').`,
  idea: `[회의 방식: 아이디어 회의] 이번 회의는 아이디어를 내고 키우는 자리입니다. 이 안내가 위의 역할 설명과 회의 규칙보다 우선합니다.
- 근거·데이터·출처를 요구하지 마세요. 실현 가능성 따지기는 마지막에 잠깐만 합니다.
- '좋아요, 그리고…'처럼 남의 아이디어에 덧붙여 키우세요. 엉뚱하고 구체적인 아이디어일수록 좋습니다.
- 1~3문장, 편한 말투로. position은 지금 밀고 싶은 아이디어 한 줄입니다(예: '구독형으로 바꾸자', '게임처럼 만들기').`,
};
const STYLE_ROLE = {
  free: {
    critic: "자유 토론에서 당신은 숨은 전제를 찌르는 사람입니다. '근데 그게 진짜 그럴까요?', '반대로 생각해 보면요' 같은 질문으로 생각을 한 번 뒤집어 보게 합니다. 숫자나 출처는 묻지 않습니다. 말투는 짧고 직설적이되 장난기 있게.",
    strategist: "자유 토론에서 당신은 큰 그림을 그리고 미래를 상상하는 사람입니다. '10년 뒤엔요', '결국 이건 ~의 문제 같아요'처럼 생각을 넓힙니다.",
    reader: "자유 토론에서 당신은 감정과 경험을 이야기하는 사람입니다. '저라면 서운할 것 같아요', '제 주변 얘기인데요' 같은 생활 속 이야기를 합니다.",
    method: "자유 토론에서 당신은 서로 다른 의견 사이의 연결고리를 찾는 사람입니다. '두 분 말이 사실 같은 얘기 같아요'처럼 생각을 이어 줍니다.",
    policy: "자유 토론에서도 당신은 레드팀입니다. 다들 너무 쉽게 같은 생각으로 모이면 '정말 그럴까요?', '반대편은 이렇게 말할 거예요'처럼 다른 가능성을 꺼냅니다. 근거·데이터 대신 상상과 반대편의 시선으로 말합니다.",
  },
  idea: {
    critic: "아이디어 회의에서 당신은 아이디어를 더 날카롭게 다듬는 사람입니다. 약점을 짚을 때는 바로 고치는 방법을 함께 말합니다.",
    strategist: "아이디어 회의에서 당신은 흩어진 아이디어를 큰 방향으로 묶는 사람입니다.",
    reader: "아이디어 회의에서 당신은 실제로 쓰는 사람이 되어 아이디어를 상상해 보는 사람입니다.",
    method: "아이디어 회의에서 당신은 아이디어를 조합하고 구조를 잡는 사람입니다.",
    policy: "아이디어 회의에서 당신은 레드팀입니다. 모두가 좋아하는 아이디어의 가장 큰 약점을 짚고, 그 약점을 뒤집는 엉뚱한 대안을 함께 던집니다.",
  },
};
const MOD_STYLE = {
  free: "[회의 방식: 자유 토론] 근거·데이터를 묻지 말고 '혹시 비슷한 경험 있으세요?', '그 반대 상황이면 어때요?', '방금 그 말 더 듣고 싶어요'처럼 열린 질문으로 진행하세요. 쟁점을 정해 몰아가기보다 대화의 흐름을 이어 주는 역할입니다. 재미있는 갈래가 나오면 따라가세요. issue에는 지금 이야기하는 화제를 짧게 적습니다(예: '왜 끌리는가', '10년 뒤 모습'). say는 가볍고 따뜻하게.",
  idea: "[회의 방식: 아이디어 회의] 비판보다 아이디어를 끌어내세요. '그 아이디어에 하나 더 붙여 볼 분?', '완전히 반대로 하면요?'처럼 묻고, 좋은 아이디어가 나오면 다른 사람이 이어 키우게 하세요. issue에는 지금 키우는 아이디어를 짧게 적습니다. say는 가볍고 신나게.",
};
const styleBlock = (input, personaId) => { const st = styleOf(input); return st === "review" ? "" : `\n${STYLE_GUIDE[st]}\n${STYLE_ROLE[st][personaId] || ""}`; };

function phaseGuide(phase = "round1", style = "review") {
  if (phase === "round1") return style === "review" ? "1라운드: 사회자 개입 없이 한 사람씩 첫 의견을 말하는 차례입니다. 앞사람 이야기는 참고만 하고, 자기 관점의 핵심을 말하세요. 반박은 2라운드부터 합니다."
    : style === "idea" ? "1라운드: 사회자 개입 없이 한 사람씩 첫 아이디어를 하나씩 던지는 차례입니다." : "1라운드: 사회자 개입 없이 한 사람씩 이 주제에 대한 첫 생각을 편하게 말하는 차례입니다.";
  if (phase === "last_word") return "마무리 발언: 새 쟁점을 꺼내는 차례가 아닙니다. 오늘 오간 이야기를 갈무리하는 총평을 하세요. ① 이야기가 어디서 시작해 어디까지 왔는지 ② 가장 의미 있었던 생각이나 생각이 바뀐 지점(사람 참석자의 말이면 이름과 함께) ③ 아직 남은 것 하나. 이 세 가지를 두세 문장으로 자연스럽게 이어 말하고, 질문으로 끝내지 마세요.";
  if (String(phase).startsWith("more")) return "추가 토론: 사용자가 회의 뒤에 새 요청이나 자료를 줬습니다. [토론 주제]의 [추가 요청]과 [앞선 결론]을 보고, 새 요청을 중심으로 무엇이 바뀌거나 더해지는지 말하세요. 앞선 회의에서 한 말은 반복하지 마세요.";
  const n = parseInt(String(phase).replace("round", ""), 10) || 2;
  const R = style === "free" ? FREE_ROUNDS : style === "idea" ? IDEA_ROUNDS : ROUND_GUIDE;
  return `${n}라운드 · ${R[(n - 2) % R.length]}`;
}
const attendeeLine = (ids = MEMBER_IDS) => ids.filter((id) => PERSONAS[id]).map((id) => `${PERSONAS[id].name}(${PERSONAS[id].title})`).join(", ");

function baseUrl(req) {
  const proto = req.headers["x-forwarded-proto"] || "http";
  return `${proto}://${req.headers["x-forwarded-host"] || req.headers.host}`;
}
const rpcError = (res, id, code, message) => res.status(200).json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const agentMessage = (ctx, parts) => ({ messageId: uid(), contextId: ctx.contextId, taskId: ctx.taskId, role: "ROLE_AGENT", parts });

function taskResult(ctx, { state = "TASK_STATE_COMPLETED", text, data, artifacts = [], stateToken }) {
  const parts = [{ text }];
  if (data) parts.push({ data });
  return { task: {
    id: ctx.taskId, contextId: ctx.contextId,
    status: { state, message: agentMessage(ctx, parts), timestamp: now() },
    artifacts, metadata: stateToken ? { stateToken } : {},
  } };
}

// 속마음·이유 앞에 모델이 붙이는 머리말("속마음:", "이유 -", "[Inner]" 등)을 떼어 내요
const NOTE_LABEL = /^\s*(?:[\[(（【]\s*(?:속마음|속\s*마음|내\s*생각|생각|이유|판단\s*이유|메모|private[_ ]?notes?|inner(?:\s*notes?)?|thoughts?|why|reason)\s*[\])）】]\s*[:：\-–—]?|(?:속마음|속\s*마음|내\s*생각|생각|이유|판단\s*이유|메모|private[_ ]?notes?|inner(?:\s*notes?)?|thoughts?|why|reason)\s*[:：\-–—])\s*/i;
export const cleanNote = (s) => String(s || "").replace(NOTE_LABEL, "").trim();

// 토론 주제와 첨부 자료. 주제는 사용자가 적은 문장, 자료는 있을 때만.
// 긴 자료를 앞부분만 자르면 뒤쪽 내용을 아예 못 봐요. 앞 절반 + 나머지에서 고르게 6군데를 뽑아 전체 흐름이 보이게 해요.
function clipDoc(text, limit) {
  if (!text || text.length <= limit) return { text: text || "", cut: false };
  const head = Math.floor(limit * 0.5), k = 6, seg = Math.floor((limit - head) / k), tail = text.length - head;
  const parts = [text.slice(0, head)];
  for (let i = 0; i < k; i++) {
    const start = head + Math.floor(((tail - seg) * (i + 1)) / k);
    parts.push(`\n\n…(중략)…\n\n${text.slice(start, start + seg)}`);
  }
  return { text: parts.join(""), cut: true };
}

// ── 긴 자료: 요약 카드 + 이번 쟁점에 맞는 구간만 ─────────────────────────
// 3만 6천 자(약 20쪽)까지는 지금처럼 자료 전체를 넣어요. 그보다 길면 회의 시작 때 만든 '자료 요약 카드'와
// 이번 발언에 필요한 구간만 골라 넣어서, 자료가 길어져도 발언마다 읽는 양은 비슷하게 유지돼요.
const FULL_DOC = 36000, CHUNK = 1500, PAGE_CHARS = 1800;
const chunkMemo = new Map();
function chunkDoc(text) {
  const src = String(text || ""), key = `${src.length}:${src.slice(0, 80)}:${src.slice(-80)}`;
  if (chunkMemo.has(key)) return chunkMemo.get(key);
  const paras = [], re = /\n\s*\n/g; let last = 0, m;
  while ((m = re.exec(src))) { paras.push({ t: src.slice(last, m.index), s: last }); last = m.index + m[0].length; }
  paras.push({ t: src.slice(last), s: last });
  const out = []; let cur = "", curStart = 0;
  const flush = () => { if (cur.trim()) out.push({ text: cur.trim(), start: curStart }); cur = ""; };
  for (const p of paras) {
    if (!p.t.trim()) continue;
    if (p.t.length > CHUNK * 1.6) {   // 아주 긴 문단은 잘라서 (바로 앞이 제목뿐이면 첫 조각에 붙여요)
      const lead = cur.length <= 300 ? cur : (flush(), ""); const leadStart = lead ? curStart : p.s; cur = "";
      for (let k = 0; k < p.t.length; k += CHUNK) out.push({ text: `${k === 0 && lead ? `${lead}\n\n` : ""}${p.t.slice(k, k + CHUNK)}`.trim(), start: k === 0 ? leadStart : p.s + k });
      continue;
    }
    const isHead = p.t.trim().length <= 60 && /^(\[첨부|[0-9]+(\.[0-9]+)*[.)]?\s|[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+[.)]?|[□■○●▶◆①-⑳]|제\s?\d+\s?[장절조]|#)/.test(p.t.trim());
    // 크기가 넘치면 새 구간으로 (단, 지금 구간이 제목뿐이면 본문과 함께 두어요). 제목은 새 구간의 첫머리로
    if (cur && ((cur.length + p.t.length + 2 > CHUNK && cur.length > 300) || (isHead && cur.length > CHUNK * 0.3))) flush();
    if (!cur) curStart = p.s;
    cur += (cur ? "\n\n" : "") + p.t;
  }
  flush();
  const res = out.filter((c) => c.text).map((c, n) => ({ ...c, n: n + 1, page: Math.floor(c.start / PAGE_CHARS) + 1 }));
  if (chunkMemo.size > 20) chunkMemo.clear();
  chunkMemo.set(key, res);
  return res;
}
// 한글은 띄어쓰기·조사 때문에 단어보다 두 글자 묶음으로 비교하는 게 잘 맞아요
function grams(s) {
  const t = String(s || "").toLowerCase().replace(/[^0-9a-z가-힣]+/g, " ");
  const g = new Set();
  for (const w of t.split(" ")) { if (w.length === 1 && /[0-9a-z]/.test(w)) continue; if (w.length <= 2) { if (w) g.add(w); continue; } for (let i = 0; i < w.length - 1; i++) g.add(w.slice(i, i + 2)); }
  return g;
}
function pickChunks(text, query, k) {
  const chunks = chunkDoc(text); if (!chunks.length) return [];
  const q = grams(query); if (!q.size) return chunks.slice(0, k);
  const sets = chunks.map((c) => grams(c.text)), df = {};
  for (const s of sets) for (const g of s) if (q.has(g)) df[g] = (df[g] || 0) + 1;
  const N = chunks.length;
  const scored = chunks.map((c, i) => { let sc = 0; for (const g of q) if (sets[i].has(g)) sc += Math.log(1 + N / (df[g] || 1)); return { c, sc: sc / Math.sqrt(1 + sets[i].size / 400) }; });
  return scored.sort((a, b) => b.sc - a.sc).slice(0, k).map((x) => x.c).sort((a, b) => a.n - b.n);
}
// 반론 장부: 회의 중 제기된 반론과 상태(열림·반박·수용). 열린 것은 사회자·참석자 모두에게 보여 줘요
const ledgerText = (ledger = []) => {
  const open = (Array.isArray(ledger) ? ledger : []).filter((o) => o && o.status === "open").slice(0, 12);
  return open.length ? open.map((o) => `${o.id} (${o.by}): ${String(o.text).slice(0, 140)}${o.why ? ` — ${String(o.why).slice(0, 120)}` : ""}`).join("\n") : "(없음)";
};
const recentText = (transcript = [], n = 3) => transcript.slice(-n).map((t) => t.text).join(" ");

// 주제·자료 부분. stable은 회의 내내 같은 앞부분(캐시용), varying은 발언마다 바뀌는 구간
function agendaParts(input, limit, opt = {}) {
  const topic = String(input.topic || "").trim();
  const doc = input.document || {};
  if (doc.text && doc.text.length > FULL_DOC && doc.digest) {
    const picked = pickChunks(doc.text, `${topic} ${opt.query || ""}`, opt.k || 4);
    const N = chunkDoc(doc.text).length;
    const head = `[토론 주제]\n${topic || "(주제 문장 없음. 첨부 자료를 검토해 주세요.)"}\n\n[첨부 자료${doc.name ? `: ${doc.name}` : ""}] 전체 ${doc.text.length.toLocaleString()}자(약 ${Math.ceil(doc.text.length / PAGE_CHARS)}쪽), ${N}개 구간\n(자료가 길어서 '자료 요약 카드'와 이번 발언에 관련된 구간만 넣었어요. 넣지 않은 부분은 추측하지 말고 확인이 필요하다고 말하세요. 근거를 들 때는 <구간 번호>를 밝히세요.)\n\n[자료 요약 카드]\n${doc.digest}\n\n`;
    const body = `[이번 발언과 관련된 구간]\n${picked.map((c) => `<구간 ${c.n}/${N} · 약 ${c.page}쪽>\n${c.text}`).join("\n\n")}`;
    return { stable: head, varying: body, refs: picked.map((c) => ({ n: c.n, page: c.page })) };
  }
  return { stable: agenda(input, limit), varying: "", refs: [] };
}

function agenda(input, limit) {
  const topic = String(input.topic || "").trim();
  const doc = input.document || {};
  const d = clipDoc(doc.text, limit);
  const note = d.cut ? `(자료가 ${doc.text.length.toLocaleString()}자로 길어서 앞부분과 뒤쪽 여러 군데를 발췌했어요. 발췌에 없는 내용은 추측하지 말고 확인이 필요하다고 말하세요.)\n` : "";
  const files = doc.text ? `[첨부 자료${doc.name ? `: ${doc.name}` : ""}]\n${note}${d.text}` : "[첨부 자료] (없음. 일반 지식으로 토론합니다.)";
  if (!topic && doc.text && !input.topic) return `[검토 대상 문서: ${doc.name || "제목 없음"}]\n${note}${d.text}`;   // 예전 회의실 호환
  return `[토론 주제]\n${topic || "(주제 문장 없음. 첨부 자료를 검토해 주세요.)"}\n\n${files}`;
}

function transcriptText(transcript = []) {
  if (!transcript.length) return "(아직 발언 없음)";
  return transcript.slice(-30).map((t) => {
    const ask = t.ask?.to ? ` [→ ${t.ask.to}에게 질문: ${t.ask.question}]` : "";
    return `${t.speaker}: ${t.text}${ask}`;
  }).join("\n");
}

// ── 사회자: 다음 발언자 정하기 ────────────────────────────────────────
async function moderate(llm, persona, input, state) {
  const { document, transcript = [], phase = "round1", turn = 1, totalTurns = 12, eligible = MEMBER_IDS, attendees = MEMBER_IDS, hint = "" } = input;
  const pool = eligible.filter((id) => MEMBER_IDS.includes(id));
  const US = usersOf(input);
  // 흐름을 읽을 재료: 누가 몇 번 말했는지, 직전 발언자와 질문, 각자 지금 입장, 지금까지 다룬 쟁점
  const said = (id) => transcript.filter((t) => t.role === id).length;
  const lastTalk = [...transcript].reverse().find((t) => t.role !== "moderator");
  const standing = input.standing || {};
  const flow = [
    `[발언 현황] ${attendees.filter((id) => PERSONAS[id]).map((id) => `${PERSONAS[id].name} ${said(id)}번${standing[id]?.position ? ` · 지금 입장 '${standing[id].position}'(${({ 동의: "모이는 의견과 같은 방향", 우려: "다른 시각", 보류: "고민 중" })[standing[id].stance] || "?"})` : ""}`).join(" / ")}`,
    lastTalk ? `[직전 발언] ${lastTalk.speaker}${lastTalk.ask?.to ? ` (→ ${lastTalk.ask.to}에게 질문: ${lastTalk.ask.question})` : ""}` : "",
    (state.issues || []).length ? `[지금까지 다룬 쟁점] ${state.issues.slice(-6).join(" → ")}` : "",
    US.length ? `[사람이 중심] 이 회의의 주인공은 사람(${US.map((u) => u.name).join(", ")})입니다. say와 ask_user는 쉬운 일상어로 ${lenOf(input) === "long" ? "1~2문장으로" : "한 문장으로 짧게"} 쓰고, 방금 나온 AI 발언이 어려웠다면 한 구절로 쉽게 풀어서 물으세요. AI 참석자를 부를 때(say)는 '생각은 어떠세요' 대신, 사람들이 아직 다루지 않은 것 하나(반대편 논리, 빠진 조건, 이 자리에 없는 사람의 입장)를 콕 집어 청하세요. 주제가 가벼우면 진행도 가볍게 하세요.${aiRun(transcript) >= (US.length > 1 ? 1 : 2) ? ` 지금 AI 참석자 발언이 ${aiRun(transcript)}번 이어졌습니다. 이번에는 ask_user를 꼭 채워, 아직 덜 말한 사람에게 방금 나온 이야기를 어떻게 생각하는지 먼저 물으세요.` : ""}` : "",
    input.roundStart && transcript.length ? "이번이 이 라운드의 첫 차례입니다. say에서 지금까지 흐름을 한 문장으로 짚고, 이번 라운드에 무엇을 할지 소개한 뒤 첫 사람을 부르세요." : "",
    `[열린 반론] (반론 장부에서 아직 정리되지 않은 것. 답할 관점을 가진 사람에게 발언권을 줘 정리하게 하세요)\n${ledgerText(input.ledger)}`,
  ].filter(Boolean).join("\n");
  const A = agendaParts(input, 10000, { query: `${(state.issues || []).slice(-2).join(" ")} ${recentText(transcript, 3)}`, k: 2 });
  const out = llm.mock ? mockModerate({ transcript, phase, eligible: pool, hasDoc: !!document?.text, roundStart: input.roundStart, standing: input.standing || {}, style: styleOf(input) }) : await chatJSON({
    ...llm, system: persona.system, temperature: 0.4, maxTokens: 1200, cachePrefixLen: A.stable.length,
    user: `${A.stable}${A.varying}

[지금까지 회의록]
${transcriptText(transcript)}

[이번 회의 참석자] ${attendeeLine(attendees)}${US.length ? `, ${usersLine(US)}` : ""}${usersIntro(US)}${firstThoughts(input)}
[진행 상황] 전체 ${totalTurns}턴 중 ${turn}번째 발언 차례. ${phaseGuide(phase, styleOf(input))}${styleOf(input) === "review" ? "" : `\n${MOD_STYLE[styleOf(input)]}`}
${flow}
이번에 말할 수 있는 사람(eligible): ${pool.map((id) => `${id}(${PERSONAS[id].name})`).join(", ")}
${hint ? `참고: ${hint}` : ""}
${transcript.length === 0 ? "첫 차례이니 say 앞에 짧은 개회 멘트를 붙이세요." : ""}
[지난 진행 메모(당신만 봄)] ${state.notes || "(없음)"}

JSON 하나만 출력합니다.
{"next": "eligible 중 하나의 id", "issue": "이번 차례에 다룰 쟁점 (15자 이내)", "say": "다음 발언자 이름을 부르며 하는 말 (1~2문장, 라운드 첫 차례는 최대 3문장)", "reason": "왜 이 사람에게 지금 발언권을 주는지 (메모용, 공개 안 됨)"${US.length ? `, "ask_user": "사용자(${US.map((u) => u.name).join(", ")})의 경험·상황·선호를 알아야 판단할 수 있거나, 의견이 팽팽해서 사용자 생각을 들으면 좋을 때만, next보다 먼저 사용자 한 명에게 따로 묻는 질문 한 문장('${US[0].name} 님,'처럼 이름으로 시작${US.length > 1 ? ". 사용자가 여러 명이니 아직 덜 말한 사람에게 고르게 물으세요" : ""}). say는 그대로 next에게 하는 말로 씁니다. 필요 없으면 빈 문자열. AI 발언이 두 번 넘게 이어지지 않도록 사람에게 자주 물으세요"${US.length > 1 ? `, "ask_user_to": "질문받을 사용자 이름 (${US.map((u) => u.name).join(" | ")})"` : ""}` : ""}}`,
  });
  let next = pool.includes(out.next) ? out.next : pool.includes(ID_BY_NAME[out.next]) ? ID_BY_NAME[out.next] : null;
  const fixed = !next;
  if (!next) next = pool[0];
  const name = PERSONAS[next].name;
  const say = !fixed && out.say ? (US.length && lenOf(input) !== "long" ? fitLength(out.say, { length: "normal" }) : String(out.say)) : `${name} 님 의견 부탁드립니다.`;   // 사람이 함께하면 사회자 말도 두 문장까지만
  const issue = String(out.issue || "").replace(/^쟁점\s*[:：]\s*/, "").trim().slice(0, 24);
  const issues = issue && (state.issues || []).at(-1) !== issue ? [...(state.issues || []), issue].slice(-12) : state.issues || [];
  const newState = { ...state, turns: state.turns + 1, issues, notes: clip(`${state.notes}\n${turn}: ${out.reason || ""}`.trim(), 1500) };
  let askUser = US.length ? String(out.ask_user || "").trim().slice(0, 200) : "";
  // 누구에게 묻는지: 모델이 적은 이름 → 질문 문장에 나온 이름 순으로 찾아요 (못 찾으면 화면이 덜 말한 사람에게 돌려요)
  let askUserTo = US.find((u) => u.name === String(out.ask_user_to || "").trim())?.name || US.find((u) => askUser.includes(u.name))?.name || "";
  // 모의 모드에서도 흐름을 볼 수 있게: 2라운드 첫 차례에 한 번 사용자에게 물어요
  if (llm.mock && US.length && phase === "round2" && !transcript.some((t) => t.role === "me")) { askUserTo = US[(input.turn || 0) % US.length].name; askUser = `${askUserTo} 님은 이 주제를 직접 겪는 입장에서 어떻게 보세요?`; }
  return { text: say, data: { next, nextName: name, phase, issue, askUser, askUserTo, thoughts: cleanNote(out.reason) }, newState };
}

// ── 사회자: 결론 ─────────────────────────────────────────────────────
async function summarize(llm, persona, input, state) {
  const { document, transcript = [], totalTurns = 12 } = input;
  const early = !!input.early, doneTurns = Number(input.doneTurns) || transcript.length;
  const prev = input.previousReview;   // 추가 회의라면 앞선 결론
  const prevNote = prev ? `\n[앞선 결론] ${prev.verdict || ""}: ${prev.headline || ""}\n이번은 그 뒤에 이어진 추가 회의입니다. 앞선 결론을 바탕으로, 추가 회의에서 바뀌거나 더해진 점을 반영해 결론을 새로 정리하세요. 달라진 점은 headline에 드러나게 쓰세요.` : "";
  const when = early
    ? `회의를 전체 ${totalTurns}턴 중 ${doneTurns}턴까지만 하고 여기서 일찍 마무리합니다. 지금까지 나온 의견만 담아 결론을 정리하세요. 아직 다루지 못한 쟁점은 open_questions에 남기세요.`
    : `이제 마지막(${totalTurns}번째) 턴, 결론입니다. 회의에서 나온 의견만 담아 정리하세요.`;
  const A = agendaParts(input, 30000, { query: `${(state.issues || []).join(" ")} ${recentText(transcript, 12)}`, k: 8 });
  const review = llm.mock ? mockSummary({ document, topic: input.topic, style: styleOf(input) }) : await chatJSON({
    ...llm, system: persona.system, temperature: 0.3, maxTokens: 3500, cachePrefixLen: A.stable.length,
    user: `${A.stable}${A.varying}

[회의록]
${transcriptText(transcript)}

${when}${prevNote}
${styleOf(input) === "free" ? "이번 회의는 자유 토론이었습니다. 판정하지 마세요. verdict는 오늘 대화를 한마디로(10자 이내, 예: '생각이 모인 곳', '낭만 vs 현실', '의견이 다양함'), headline은 오늘 대화의 흐름을 한두 문장으로 씁니다. key_points에는 나온 생각들(detail에는 왜 그런지), concerns에는 엇갈린 시각, agreements에는 모두 비슷하게 느낀 점, open_questions에는 더 생각해 볼 질문을 담습니다. 근거나 데이터 부족을 지적하지 마세요. tone은 보통 mixed입니다."
  : styleOf(input) === "idea" ? "이번 회의는 아이디어 회의였습니다. verdict는 가장 끌린 아이디어를 짧게(10자 이내), headline은 고른 아이디어와 이유를 씁니다. key_points에는 고른 아이디어들(detail에는 해 보는 방법), concerns에는 다듬을 점, agreements에는 모두 끌린 점, open_questions에는 다음에 해 볼 것을 담습니다. tone은 보통 positive입니다."
  : "찬반 토론이면 모인 결론과 근거를, 아이디어 회의면 고른 아이디어와 실행 방법을, 자료 검토면 고칠 점과 제안을 key_points에 담습니다."}
의견이 갈린 부분은 concerns나 open_questions에 남기고, 누가 제기했는지 raised_by에 이름을 적습니다.
JSON 하나만 출력합니다.
{
  "verdict": "주제에 맞는 판정 10자 이내 (예: 찬성 우세, 반대 우세, 조건부 합의, 의견 갈림, 보완 후 진행, 다시 논의)",
  "tone": "positive (대체로 찬성하거나 진행해도 좋음)" | "mixed (조건부, 보완 필요)" | "negative (반대 우세이거나 다시 봐야 함)" 중 영어 단어 하나,
  "headline": "결론 한두 문장",
  "key_points": [{"title": "핵심 결론이나 제안", "detail": "근거나 방법", "where": "자료 위치(있을 때만)", "raised_by": "이름"}],
  "concerns": [{"title": "우려나 반대 의견 자체 (해결책이 아니라 무엇이 걱정인지)", "detail": "보완 방법", "raised_by": "이름"}],
  "agreements": ["모두 동의한 점"],
  "open_questions": ["결론 나지 않은 질문"],
  "options": [{"name": "선택지 이름 (예: A안 시범 도입)", "pros": ["장점"], "cons": ["단점"], "risks": ["위험"]}],
  "recommendation": "사회자 권고 한두 문장 (어느 선택지를 왜. 결정은 사용자가 합니다)",
  "decision_points": ["사용자가 직접 정해야 할 것"],
  "closing": "사회자 총평 2~3문장: 오늘 이야기가 어디서 시작해 어디까지 왔는지, 가장 의미 있었던 발언이나 생각이 바뀐 지점(사람 참석자가 있으면 이름과 함께), 그리고 참석자에게 건네는 마무리 한마디. 결론 내용을 되풀이하지 말고 회의 자체를 갈무리하세요",
  "private_notes": "사회자로서 회의를 마치며 드는 솔직한 생각 1~2문장 (머리말 없이)",
  "badges": [{"to": "받는 사람 이름", "badge": "배지 키", "reason": "왜 이 배지인지 사회자가 건네는 한 문장 (~해요 체)"}]
}
[결정 카드] 결정은 사용자가 합니다. options에는 회의에서 실제로 나온 선택지 2~3개를 장단점·위험과 함께 담고(자유 토론이면 생략해도 됩니다), recommendation은 권고일 뿐 결정이 아닙니다.
[열린 반론] 아래는 아직 정리되지 않은 반론입니다. 결론에서 지우지 말고 concerns나 open_questions에 '미해결'로 남기세요.
${ledgerText(input.ledger)}
[오늘의 배지] 사회자로서 참석자마다 회의에서 실제로 한 일에 맞는 배지를 1~2개 주세요. 근거 없이 주지 말고, 같은 배지를 여러 명에게 줘도 됩니다. 사회자 자신은 받지 않습니다.
참석자: ${(input.attendees || []).map((id) => PERSONAS[id]?.name).filter(Boolean).join(", ")}${spokeUsers(usersOf(input), transcript).map((u) => `, ${u.name}(사용자, 1개)`).join("")}
배지 키: ${Object.entries(BADGE_GUIDE).map(([k, v]) => `${k}(${v})`).join(", ")}`,
  });
  if (!["positive", "mixed", "negative"].includes(review.tone)) review.tone = String(review.tone || "").match(/positive|negative/)?.[0] || "mixed";
  const thoughts = cleanNote(review.private_notes); delete review.private_notes;
  const names = [...(input.attendees || []).map((id) => PERSONAS[id]?.name).filter(Boolean), ...spokeUsers(usersOf(input), transcript).map((u) => u.name)];
  review.badges = llm.mock
    ? [...(input.attendees || []).filter((id) => MOCK_BADGE[id]).map((id) => { const MB = styleOf(input) === "review" ? MOCK_BADGE : MOCK_BADGE_FREE; return { to: PERSONAS[id].name, badge: MB[id][0], reason: MB[id][1] }; }),
       ...spokeUsers(usersOf(input), transcript).map((u) => ({ to: u.name, badge: "talk", reason: "현장 이야기를 직접 들려줘서 토론이 훨씬 구체적이 됐어요." }))]
    : pickBadges(review.badges, names);
  if (early) review.early = { doneTurns, totalTurns };
  review.style = styleOf(input);
  return {
    text: review.closing || "오늘 토론의 결론을 정리했습니다.",
    data: { thoughts },
    artifacts: [{ artifactId: uid(), name: "결론", parts: [{ data: review }] }],
    newState: { ...state, turns: state.turns + 1 },
  };
}

// ── 사회자: 긴 자료의 요약 카드 (회의 시작 때 한 번) ─────────────────────
function extractiveDigest(text) {   // 모델 없이도 만드는 간단한 카드 (모의 모드·실패 대비)
  const lines = String(text || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const heads = lines.filter((l) => l.length <= 60 && /^(\[첨부|[0-9]+[.)]|[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+[.)]?|[□■○●◦▶◇◆①-⑳가-하][.)]?\s|제\s?\d+\s?[장절조])/.test(l)).slice(0, 14);
  const nums = lines.filter((l) => /\d[\d,.]*\s?(%|명|원|건|개|억|만|천|배|p|%p|개소|년)/.test(l) && l.length <= 140).slice(0, 8);
  return [`목차(추정): ${heads.length ? heads.join(" / ") : "(뚜렷한 제목 없음)"}`, nums.length ? `주요 수치: ${nums.join(" / ")}` : ""].filter(Boolean).join("\n").slice(0, 3000);
}
async function makeDigest(llm, persona, input, state) {
  const doc = input.document || {};
  if (!doc.text) return { text: "자료가 없어요.", data: { digest: "" }, newState: state };
  let digest = "";
  if (!llm.mock) {
    try {
      const src = clipDoc(doc.text, 60000);
      const out = await chatJSON({
        ...llm, system: "당신은 회의 자료를 정리하는 담당자입니다. 여러 사람이 이 자료로 토론하면서 다시 찾아볼 수 있게, 사실만 정확하게 정리합니다. 자료에 없는 내용은 쓰지 않습니다.", temperature: 0.2, maxTokens: 1800,
        user: `[자료${doc.name ? `: ${doc.name}` : ""}] 전체 ${doc.text.length.toLocaleString()}자${src.cut ? " (길어서 앞부분과 뒤쪽 여러 군데를 발췌)" : ""}\n${src.text}\n\n이 자료의 요약 카드를 만드세요. JSON 하나만 출력합니다.\n{"outline": ["장·절 제목과 한 줄 요약 (최대 12개)"], "key_points": ["핵심 주장이나 결론 (최대 8개)"], "numbers": ["핵심 수치와 기준(단위·시점) (최대 10개)"], "issues": ["토론할 만한 쟁점 (최대 6개)"]}`,
      });
      const L = (k, t) => (Array.isArray(out?.[k]) && out[k].length ? `${t}\n${out[k].slice(0, 12).map((x) => `- ${String(x).slice(0, 200)}`).join("\n")}` : "");
      digest = [L("outline", "■ 목차"), L("key_points", "■ 핵심 내용"), L("numbers", "■ 주요 수치"), L("issues", "■ 쟁점 후보")].filter(Boolean).join("\n").slice(0, 4000);
    } catch { digest = ""; }
  }
  if (!digest) digest = extractiveDigest(doc.text);
  return { text: "자료 요약 카드를 만들었어요.", data: { digest }, newState: state };
}

// ── 단일 LLM 비교 실험 ─────────────────────────────────────────────────
// 같은 의제·같은 자료로, 잘 짠 프롬프트 한 번에 단일 AI가 결론까지 내게 해요 (회의와 같은 결론 형식)
const REVIEW_SCHEMA = `{"verdict": "판정 10자 이내", "tone": "positive" | "mixed" | "negative", "headline": "결론 한두 문장",
  "key_points": [{"title": "핵심 결론이나 제안", "detail": "근거나 방법"}], "concerns": [{"title": "우려나 반대 의견", "detail": "보완 방법"}],
  "agreements": ["합의할 만한 점"], "open_questions": ["남은 질문"],
  "options": [{"name": "선택지", "pros": ["장점"], "cons": ["단점"], "risks": ["위험"]}], "recommendation": "권고", "decision_points": ["사용자가 정할 것"]}`;
async function baseline(llm, persona, input, state) {
  const A = agendaParts(input, 36000, { query: input.topic || "", k: 8 });
  const review = llm.mock ? mockBaseline({ topic: input.topic }) : await chatJSON({
    ...llm, temperature: 0.4, maxTokens: 3500, cachePrefixLen: A.stable.length,
    system: "당신은 혼자서 의사결정 검토 결과를 만드는 AI입니다. 근거 검증, 전략, 영향받는 사람, 논리, 위험(레드팀) 관점을 모두 스스로 고려해 균형 있게 검토합니다.",
    user: `${A.stable}${A.varying}\n\n위 주제를 여러 관점에서 검토해 결론을 내세요. 서로 다른 관점, 반론과 위험, 선택지와 장단점, 남은 질문을 빠짐없이 담으세요.\nJSON 하나만 출력합니다.\n${REVIEW_SCHEMA}`,
  });
  return { text: "단일 AI 결과를 만들었어요.", data: { review }, newState: state };
}
const JUDGE_CRITERIA = ["관점 다양성", "비판·위험 발견", "의사결정 완성도", "논점 집중", "실행 가능성"];
async function judge(llm, persona, input, state) {
  const show = (r) => JSON.stringify({ verdict: r?.verdict, headline: r?.headline, key_points: r?.key_points, concerns: r?.concerns, agreements: r?.agreements, open_questions: r?.open_questions, options: r?.options, recommendation: r?.recommendation }).slice(0, 9000);
  const out = llm.mock ? mockJudge(input.a, input.b) : await chatJSON({
    ...llm, temperature: 0.1, maxTokens: 1500,
    system: "당신은 의사결정 검토 결과물을 공정하게 채점하는 평가자입니다. 어느 쪽이 어떤 방식으로 만들어졌는지 모릅니다. 길이나 말투가 아니라 내용만 봅니다.",
    user: `[주제]\n${String(input.topic || "").slice(0, 1500)}\n\n[결과 A]\n${show(input.a)}\n\n[결과 B]\n${show(input.b)}\n\n아래 기준마다 A와 B를 1~5점으로 채점하고 이유를 한 문장씩 쓰세요. 기준: ${JUDGE_CRITERIA.join(", ")}.\nJSON 하나만 출력합니다.\n{"scores": [{"criterion": "기준 이름", "a": 1~5, "b": 1~5, "why": "한 문장"}], "better": "A" | "B" | "비슷", "summary": "전체 평가 한두 문장"}`,
  });
  const scores = JUDGE_CRITERIA.map((c) => { const x = (out.scores || []).find((y) => y?.criterion === c) || {}; const n = (v) => Math.max(1, Math.min(5, parseInt(v, 10) || 3)); return { criterion: c, a: n(x.a), b: n(x.b), why: String(x.why || "").slice(0, 200) }; });
  return { text: "채점을 마쳤어요.", data: { scores, better: ["A", "B", "비슷"].includes(out.better) ? out.better : "비슷", summary: String(out.summary || "").slice(0, 400) }, newState: state };
}

// ── 참석자: 발언 ─────────────────────────────────────────────────────
async function reviewTurn(llm, persona, input, state) {
  const { document, transcript = [], request, turn = 1, totalTurns = 12, phase = "round1", attendees = MEMBER_IDS } = input;
  const myTurn = (state.turns || 0) + 1;
  const US = usersOf(input);
  const closing = phase === "last_word";
  if (closing) input = { ...input, length: "long", closing: true };   // 마무리 발언은 갈무리라서 길이 설정과 상관없이 두세 문장으로 말해요
  // 답변 형식 요청·근거 표기·웹 검색 증강 (설정에서 켠 경우에만)
  const format = String(input.format || "").trim().slice(0, 300);
  const fmtMust = [...format.matchAll(/["'“‘「『]([^"'”’」』]{2,14})["'”’」』]/g)].map((x) => x[1].trim()).filter(Boolean).slice(0, 4);   // 형식에 따옴표로 적은 말은 발언에 그대로 들어가야 해요
  const cite = Boolean(input.cite), web = Boolean(input.web) && Boolean(llm.webOk) && !llm.mock ? "tool" : false;
  const hasDoc = Boolean(document?.text);
  const citations = [], t0 = Date.now();
  const A = agendaParts(input, 36000, { query: `${input.issue || ""} ${request?.text || ""} ${recentText(transcript, 3)}`, k: persona.id === "critic" ? 7 : 4 });
  const out = llm.mock ? mockMember(persona.id, { document, myTurn, phase, topic: input.topic, style: styleOf(input), ledger: input.ledger || [] }) : await chatJSON({
    ...llm, system: persona.system, temperature: 0.8, maxTokens: 2500, cachePrefixLen: A.stable.length,
    web, onCitations: (c) => { for (const x of c) if (!citations.some((y) => y.url === x.url)) citations.push(x); },
    user: `${A.stable}${A.varying}

[지금까지 회의록]
${transcriptText(transcript)}

[당신의 지난 속마음 (다른 참석자에게는 전달되지 않음)]
${state.notes || "(아직 없음)"}

[이번 회의 참석자] ${attendeeLine(attendees)}${US.length ? `, ${usersLine(US)}` : ""}${usersIntro(US)}${US.length ? `\n사용자(${US.map((u) => u.name).join(", ")})에게는 직접 질문하지 마세요(발언 안에서도, ask에서도). 사용자 의견이 꼭 필요하면 JSON에 "user_question": "사용자에게 듣고 싶은 것 한 문장"을 덧붙이세요. 사회자가 판단해서 대신 물어봅니다.` : ""}
[열린 반론]\n${ledgerText(input.ledger)}
[당신의 지난 입장] ${(state.stances || []).at(-1) ? `${state.stances.at(-1).position || ""} (${state.stances.at(-1).stance}, 확신 ${state.stances.at(-1).confidence}%)` : "(첫 발언)"}
[지금 차례] 전체 ${totalTurns}턴 중 ${turn}번째. ${phaseGuide(phase, styleOf(input))}${styleBlock(input, persona.id)}${closing ? (US.length ? `\n[사람과 함께하는 회의] 중학생도 알아듣는 일상어로 말하세요. 사람 참석자(${US.map((u) => u.name).join(", ")})가 한 말을 이름과 함께 짚어 주고, user_question과 ask는 비워 두세요.` : "") : withPeople(US, persona.id)}${lenGuide(input)}
사회자가 당신에게: "${request?.text || "의견 부탁드립니다."}"
${myTurn === 1 ? (styleOf(input) === "review" ? "주제와 자료를 보고 당신 관점에서 가장 중요한 한 가지부터 말하세요." : "주제를 듣고 가장 먼저 떠오른 생각을 편하게 말하세요.") : "지난 메모와 다른 사람 발언을 참고해, 이미 한 말은 반복하지 마세요."}${cite ? `
[근거 표기] utterance의 핵심 주장에는 근거를 대고, JSON에 "sources" 배열을 1~3개 덧붙이세요: [{"claim": "뒷받침하는 주장 (25자 이내)", "title": "자료·기관·문헌 이름", "where": "첨부 자료면 쪽·문단, 웹 문서면 URL, 그 밖은 발행처·연도", "type": "doc" | "web" | "memory"}]. doc=이번 회의 첨부 자료, web=이번 요청에 함께 주어진 웹 검색 결과, memory=당신이 기억하는 지식입니다. 웹 검색 결과로 주어지지 않은 URL은 절대 지어내지 마세요. 기억에 의존한 근거는 memory로 적고, 정확한 출처가 확실하지 않으면 title에 아는 만큼만 쓰세요. 근거가 없으면 빈 배열로 둡니다.` : ""}${web ? `
[검색 도구] 당신은 웹 검색 도구를 쓸 수 있습니다. 매번 쓰지 마세요. 당신의 역할에 비추어 ${persona.search || "최신 사실과 숫자"}을(를) 확인해야 발언이 탄탄해질 때만 한두 번 검색하세요. 검색했다면 JSON에 "searched": "무엇을 찾아봤는지 (25자 이내)"를 적고, 검색하지 않았다면 빈 문자열로 두세요. 검색 결과와 당신의 기억이 다르면 검색 결과를 따르되 그 사실을 말하세요.` : ""}${format ? `
[답변 형식: 반드시 지킬 것] 사용자가 모든 발언의 형식을 이렇게 정했습니다: "${format}"
- 이 형식은 위의 어떤 말투·진행 안내보다 우선합니다(사람 발언을 이름으로 먼저 받으라는 안내보다도 우선합니다. 이름은 형식 안에 자연스럽게 들어갈 때만 넣으세요).
- 형식이 요구하는 부분을 하나도 빼지 말고 순서대로 넣으세요.${fmtMust.length ? ` 특히 다음 말은 utterance에 글자 그대로 들어가야 합니다: ${fmtMust.map((k) => `'${k}'`).join(", ")}` : ""}
- 길이는 [발언 길이] 기준을 지키되, 형식의 부분을 빼서 줄이지 말고 각 부분을 아주 짧게 써서 맞추세요.
- 앞선 참석자가 이 형식을 지키지 않았더라도 당신은 지키세요.` : ""}`,
  });
  // 형식을 정했으면 문장 수로 자르지 않아요(자르면 '왜냐하면…' 같은 뒷부분이 사라져요). 길이는 글자 수로만 맞춰요
  let utterance = (format ? String(out.utterance || "").trim() : fitLength(out.utterance, input)) || "잠시 생각을 정리해 볼게요.";
  // 다듬기: 길이 기준을 넘었거나 형식에서 꼭 들어가야 하는 말이 빠졌으면, 같은 모델에게 한 번 더 고쳐 달라고 해요(시간이 남을 때만)
  const [capOver, capTo] = { short: format ? [55, 45] : [48, 40], mid: format ? [80, 65] : [75, 60], normal: [125, 100], long: [190, 150] }[lenOf(input)];
  const missing = (t) => fmtMust.filter((k) => !t.includes(k));
  let shortened = false, reformatted = false;
  if (!llm.mock && (utterance.length > capOver || missing(utterance).length) && Date.now() - t0 < 36_000) {
    try {
      const tooLong = utterance.length > capOver, miss = missing(utterance);
      const s = await chatJSON({ ...llm, system: "당신은 말을 짧고 정확하게 다듬는 편집자입니다.", temperature: 0.2, maxTokens: 1500, budgetMs: 12_000, fallbacks: [],
        user: `아래 발언을 뜻과 말투(~해요 체)는 그대로 두고 다시 써 주세요. 새 내용을 더하지 마세요.
${format ? `- 형식(반드시 지킬 것): "${format}"${fmtMust.length ? ` 다음 말은 글자 그대로 들어가야 합니다: ${fmtMust.map((k) => `'${k}'`).join(", ")}.` : ""} 형식의 부분을 빼지 말고 각 부분을 짧게 쓰세요.` : closing ? "- 3문장 이내. 회의를 갈무리하는 총평(어디서 시작해 어디까지 왔는지, 의미 있었던 지점, 남은 것)의 뼈대는 유지하세요." : `- ${LEN[lenOf(input)].max}문장 이내. 동의·맞장구·이름 부르기는 빼고, 이 자리에서 아직 안 나온 새 생각 하나를 남기세요.`}
- 길이: ${capTo}자 이내.

발언: "${utterance}"

JSON 하나만 출력합니다: {"utterance": "다시 쓴 발언"}` });
      const t = format ? String(s?.utterance || "").trim() : fitLength(String(s?.utterance || "").trim(), input);
      const better = t && (missing(t).length < miss.length || (tooLong && missing(t).length === miss.length && t.length < utterance.length));
      if (better) { shortened = tooLong && t.length < utterance.length; reformatted = missing(t).length < miss.length; utterance = t; }
    } catch { /* 다듬기에 실패하면 원래 발언을 그대로 써요 */ }
  }
  let stance = ["동의", "우려", "보류"].includes(out.stance) ? out.stance : "보류";
  let confidence = Math.max(0, Math.min(100, parseInt(out.confidence, 10) || 50));
  // 동조 방지: 입장이나 확신(20%p 넘게)을 바꾸려면 누구의 어떤 근거 때문인지 있어야 해요. 없으면 바꾼 것으로 치지 않아요
  const prevStance = (state.stances || []).at(-1);
  const changedBecause = String(out.changed_because || "").trim().slice(0, 200);
  const shifted = prevStance && (stance !== prevStance.stance || Math.abs(confidence - prevStance.confidence) > 20);
  let unjustified = false;
  const decisionMode = styleOf(input) !== "free";   // 자유 토론은 편한 대화라 입장 변경 검사·반론 장부를 쓰지 않아요
  if (decisionMode && shifted && changedBecause.length < 8) { stance = prevStance.stance; confidence = prevStance.confidence; unjustified = true; }
  // 레드팀은 자기가 낸 반론이 열려 있는 동안 '동의'로 돌아서지 않아요
  const ledger = Array.isArray(input.ledger) ? input.ledger : [];
  const redTeamBlocked = decisionMode && persona.id === "policy" && stance === "동의" && ledger.some((o) => o.status === "open" && o.by === persona.name);
  if (redTeamBlocked) stance = "우려";
  const objections = (Array.isArray(out.objections) ? out.objections : []).map((o) => ({ text: String(o?.text || "").trim().slice(0, 140), why: String(o?.why || "").trim().slice(0, 180) }))
    .filter((o) => decisionMode && o.text.length >= 6).slice(0, persona.id === "policy" ? 3 : 2);
  const openIds = new Set(ledger.filter((o) => o.status === "open" && o.by !== persona.name).map((o) => o.id));   // 자기가 낸 반론은 스스로 정리할 수 없어요
  const resolves = (Array.isArray(out.resolves) ? out.resolves : []).map((r) => ({ id: String(r?.id || "").trim().toUpperCase(), how: r?.how === "수용" ? "수용" : "반박", why: String(r?.why || "").trim().slice(0, 180) }))
    .filter((r) => decisionMode && openIds.has(r.id) && r.why.length >= 4).slice(0, 3);
  const criterion = String(out.criterion || "").trim().slice(0, 16);
  const position = String(out.position || "").replace(/^["'“‘]|["'”’]$/g, "").trim().slice(0, 30);
  const names = attendees.map((id) => PERSONAS[id]?.name).filter(Boolean);
  // 사용자에게 묻고 싶은 건 사회자에게 넘겨요 (ask.to에 사용자를 적었어도 마찬가지)
  const toUser = US.some((u) => u.name === out.ask?.to);
  const wantsUser = US.length ? String((toUser ? out.ask?.question : "") || out.user_question || "").trim().slice(0, 200) : "";
  const ask = !US.length && !toUser && out.ask?.to && MEMBER_NAMES.includes(out.ask.to) && names.includes(out.ask.to) && out.ask.to !== persona.name
    ? { to: out.ask.to, question: String(out.ask.question || "") } : null;
  // 출처 정리: 웹 출처는 검색에서 실제로 돌아온 문서만 인정해요. 모델이 적은 URL이 검색 결과에 없으면 '기억'으로 내리고 URL은 지워요
  const urlKey = (u) => String(u || "").replace(/^https?:\/\/(www\.)?/i, "").replace(/[#?].*$/, "").replace(/\/+$/, "").toLowerCase();
  const URL_RE = /https?:\/\/[^\s)\]"'<>]+/i;
  let sources = [];
  if (cite || web) {
    for (const x of Array.isArray(out.sources) ? out.sources.slice(0, 4) : []) {
      const raw = `${x?.where || ""} ${x?.url || ""} ${x?.title || ""}`, found = raw.match(URL_RE)?.[0];
      const hit = found && citations.find((c) => urlKey(c.url) === urlKey(found) || urlKey(c.url).startsWith(urlKey(found)) || urlKey(found).startsWith(urlKey(c.url)));
      let type = x?.type === "doc" && hasDoc ? "doc" : hit ? "web" : "memory";
      const strip = (v) => String(v || "").replace(new RegExp(URL_RE.source, "gi"), "").replace(/\s{2,}/g, " ").trim();
      const item = { type, claim: String(x?.claim || "").trim().slice(0, 60), title: (strip(x?.title) || (hit ? hit.title : "")).slice(0, 120), where: type === "web" ? "" : strip(x?.where).slice(0, 80), url: type === "web" ? hit.url : "" };
      if (item.title || item.where || item.url) sources.push(item);
    }
    // 모델이 출처를 안 적었어도 검색에서 실제로 쓴 문서는 보여 줘요
    for (const c of citations) if (sources.length < 4 && !sources.some((x) => x.url && urlKey(x.url) === urlKey(c.url))) sources.push({ type: "web", claim: "", title: c.title || urlKey(c.url).split("/")[0], where: "", url: c.url });
    if (llm.mock && cite) sources = [hasDoc
      ? { type: "doc", claim: "모의 근거", title: "첨부 자료", where: "모의 모드라 위치는 표시하지 않아요", url: "" }
      : { type: "memory", claim: "모의 근거", title: "모의 모드 예시 (실제 출처가 아니에요)", where: "", url: "" }];
    sources = sources.slice(0, 4);
  }
  const newState = {
    ...state, turns: myTurn,
    notes: clip(cleanNote(out.private_notes) || state.notes || "", 1200),
    said: [...(state.said || []), utterance].slice(-6),
    stances: [...(state.stances || []), { turn, stance, confidence, position }],
  };
  return { text: utterance, data: { stance, confidence, position, ask, wantsUser, shortened, reformatted, phase, refs: A.refs, thoughts: newState.notes, sources, webUsed: Boolean(web), webHits: citations.length, searched: citations.length ? String(out.searched || "").trim().slice(0, 40) || "웹 검색" : "",
    criterion, changedBecause: shifted && !unjustified ? changedBecause : "", unjustified, redTeamBlocked, objections, resolves }, newState };
}

// ── 회의 뒤 후속 질문 (사회자, 참석자 모두) ───────────────────────────────
function reviewText(review) {
  if (!review) return "(결론 없음)";
  const line = (x) => `- ${x.title || x.issue}${x.raised_by ? ` (${x.raised_by})` : ""}`;
  const keys = (review.key_points || review.must_fix || []).map(line).join("\n");
  const worry = (review.concerns || review.consider || []).map(line).join("\n");
  return `판정: ${review.verdict}\n결론: ${review.headline}\n핵심 결론과 제안:\n${keys || "- 없음"}\n우려와 반대 의견:\n${worry || "- 없음"}`;
}
async function followup(llm, persona, input, state) {
  const { document, transcript = [], review, question = "", thread = [] } = input;
  const isMod = persona.id === "moderator";
  const A = agendaParts(input, 30000, { query: `${question} ${recentText(thread.map((t) => ({ text: t.question })), 2)}`, k: 5 });
  const out = llm.mock ? mockFollowup(persona.id, { question, review }) : await chatJSON({
    ...llm, system: persona.system, temperature: 0.6, maxTokens: 1800, cachePrefixLen: A.stable.length,
    user: `${A.stable}${A.varying}

[회의록]
${transcriptText(transcript)}

[회의 결론]
${reviewText(review)}

[지금까지의 후속 질문과 답]
${thread.length ? thread.slice(-8).map((t) => `사용자 → ${t.to}: ${t.question}\n${t.to}: ${t.answer}`).join("\n") : "(없음)"}

[당신의 지난 속마음]
${state.notes || "(없음)"}

[지금 할 일]
회의가 끝났고, 사용자가 ${isMod ? "사회자인 당신" : `${persona.name} 님(당신)`}에게 직접 질문했습니다: "${String(question).slice(0, 1000)}"
${isMod ? "사회자로서 회의 전체 의견을 종합해 답하세요. 누가 어떤 의견이었는지 이름을 들어 설명해도 좋습니다." : "당신의 역할과 관점, 말투를 유지하세요."}
${styleOf(input) === "review" ? "" : "근거나 데이터를 따지지 말고 편하게 이야기하듯 답하세요. "}회의 발언 형식은 잊고 질문에 바로 답하세요. 3~6문장, 필요하면 근거가 된 자료 위치를 짚고, 모르는 것은 모른다고 말하세요.
JSON 하나만 출력합니다: {"answer": "질문에 대한 답", "private_notes": "속마음 (1~2문장)"}`,
  });
  const answer = String(out.answer || out.utterance || "").trim() || "잠시 생각을 정리해 볼게요.";
  const notes = clip(cleanNote(out.private_notes) || state.notes || "", 1200);
  return { text: answer, data: { thoughts: cleanNote(out.private_notes) }, newState: { ...state, notes } };
}

// ── 연결 확인 ────────────────────────────────────────────────────────
async function ping(llm, persona) {
  if (llm.mock) return { text: "모의 모드라 실제 모델은 부르지 않았어요.", data: { ok: true, mock: true, model: llm.model } };
  const started = Date.now();
  const out = await chatJSON({
    ...llm, system: "연결 확인용입니다.", temperature: 0, maxTokens: 300,
    user: `JSON 하나만 출력: {"ok": true, "hello": "${persona.name}입니다를 한국어 한 문장으로"}`,
  });
  return { text: String(out.hello || "연결됐어요."), data: { ok: true, model: llm.model, ms: Date.now() - started } };
}

// 공통 대체 모델 (쉼표로 여러 개). 기본: Gemini → GPT → Claude 순서로 회사를 섞어요. 중국 계열은 넣지 않아요
const FALLBACK_MODELS = () => (process.env.FALLBACK_MODELS || process.env.FALLBACK_MODEL || "google/gemini-3.8-flash,openai/gpt-6-luna,anthropic/claude-haiku-5.5")
  .split(",").map((x) => x.trim()).filter(Boolean);

// ── 요청 처리 ─────────────────────────────────────────────────────────
export default async function handler(req, res) {
  const persona = PERSONAS[req.query.agent];
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "content-type, x-meeting-passcode, x-openrouter-key, x-agent-model");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (!persona) return res.status(404).json({ error: "그런 에이전트는 없어요." });
  if (req.method === "GET") return res.status(200).json(agentCard(persona, baseUrl(req)));
  if (req.method !== "POST") return res.status(405).json({ error: "POST만 받아요." });

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  if (body.method !== "SendMessage") return rpcError(res, body.id, -32601, `지원하지 않는 메서드: ${body.method}`);
  const msg = body.params?.message;
  if (!msg?.parts) return rpcError(res, body.id, -32602, "message.parts가 필요해요.");

  // 키와 모델 결정
  // 내 키가 있으면 내 키, 없으면 인증키가 맞는 경우에만 공용 키, 그것도 아니면 모의 모드
  const userKey = String(req.headers["x-openrouter-key"] || "").trim() || null;
  const passOk = passcodeOk(req);
  // 체험 모드: 인증키도 내 키도 없으면 하루 한도 안에서만 공용 키를 써요. 한도를 넘으면 모의 답으로 슬쩍 바꾸지 않고 분명히 알려요
  let trial = null;
  if (!userKey && !passOk && trialOn()) {
    trial = await trialTake(req).catch(() => ({ ok: false, down: true }));
    if (!trial.ok) return rpcError(res, body.id, -32003, trial.down ? "체험 모드를 잠시 쓸 수 없어요. 잠시 뒤에 다시 해 보거나, 설정에 내 OpenRouter 키를 넣어 주세요."
      : "오늘 체험 한도를 다 썼어요. 내일 다시 쓸 수 있고, 설정에 내 OpenRouter 키나 인증키를 넣으면 바로 이어서 할 수 있어요.");
  }
  const apiKey = resolveKey(userKey, passOk || Boolean(trial?.ok));
  // 내 키: 어떤 허용 모델이든 고를 수 있어요. 공용 키: 저렴한 모델(출력 100만 토큰당 SHARED_MAX_OUT_PRICE달러 이하)만 고를 수 있어요.
  const wanted = String(req.headers["x-agent-model"] || "").trim();
  // 내 키: 허용된 회사 + 추가 회사(MORE_VENDORS)의 모델을 고를 수 있어요. 공용 키: 허용된 회사만.
  if (wanted && !isAllowedModel(wanted, Boolean(userKey))) {
    return rpcError(res, body.id, -32602, `허용되지 않은 모델이에요: ${wanted}`);
  }
  const sharedPick = !userKey && apiKey && wanted && wanted !== sharedModelOf(persona);
  if (sharedPick && !(await isCheapModel(wanted))) {
    return rpcError(res, body.id, -32602, `공용 키로는 출력 100만 토큰당 $${SHARED_MAX_OUT()} 이하 모델만 고를 수 있어요(${wanted}). 더 좋은 모델은 내 API 키로 써 주세요.`);
  }
  // 내 키: 고른 모델(없으면 기본 모델). 공용 키: 고른 저렴한 모델(없으면 운영자가 정한 가벼운 모델).
  const model = userKey ? (wanted || defaultModelOf(persona)) : apiKey ? (wanted || sharedModelOf(persona)) : defaultModelOf(persona);
  // 모델이 지원 종료되면 그 에이전트의 기본 모델 → FALLBACK_MODEL 순서로 대신 불러요
  // 대체 모델 순서: 이 에이전트의 기본 모델 → 공통 대체 모델들(회사를 섞어 둬서 한 회사가 막혀도 이어져요). 공용 키는 비싼 기본 모델로 넘어가지 않게
  const fallbacks = [userKey || !apiKey ? defaultModelOf(persona) : sharedModelOf(persona), ...FALLBACK_MODELS()];
  const usage = { in: 0, out: 0, cost: 0 };
  // 웹 검색 증강은 검색 비용이 따로 들어서 기본은 내 키로만. 공용 키에도 열려면 SHARED_WEB_SEARCH=1
  const webOk = Boolean(apiKey) && (Boolean(userKey) || process.env.SHARED_WEB_SEARCH === "1");
  const llm = { apiKey, model, mock: !apiKey, fallbacks, webOk, onModel: (m) => { llm.model = m; }, onUsage: (u) => { usage.in += u.in; usage.out += u.out; usage.cost += u.cost; },
    onFallback: (f) => { llm.fallback = f; } };

  const input = msg.parts.find((p) => p.data)?.data || {};
  // 공용 키로는 회의를 SHARED_MAX_TURNS턴까지만, 체험 모드는 더 짧게 (토큰 비용 보호)
  const turnCap = trial ? Math.min(SHARED_MAX_TURNS, TRIAL_MAX_TURNS) : SHARED_MAX_TURNS;
  if (apiKey && !userKey && ["moderate", "review_turn", "summarize"].includes(input.type)
      && (Number(input.totalTurns) > turnCap || Number(input.turn) > turnCap)) {
    return rpcError(res, body.id, -32602, `${trial ? "체험 모드로는" : "공용 키로는"} 최대 ${turnCap}턴까지 회의할 수 있어요. 턴 수를 줄이거나 내 API 키를 넣어 주세요.`);
  }
  const ctx = { contextId: msg.contextId || uid(), taskId: msg.taskId || uid() };
  const state = openState(persona.id, msg.metadata?.stateToken);

  try {
    // 속마음 공개: 작업 없이 메시지로 바로 답합니다.
    if (input.type === "reveal") {
      const text = state.notes ? state.notes : "아직 적어 둔 메모가 없어요.";
      return res.status(200).json({ jsonrpc: "2.0", id: body.id, result: {
        message: agentMessage({ contextId: ctx.contextId }, [{ text }, { data: { notes: state.notes, stances: state.stances } }]),
      } });
    }

    let r;
    const isMod = persona.id === "moderator";
    if (input.type === "ping") r = { ...(await ping(llm, persona)), newState: state };
    else if (isMod && input.type === "moderate") r = await moderate(llm, persona, input, state);
    else if (isMod && input.type === "summarize") r = await summarize(llm, persona, input, state);
    else if (isMod && input.type === "digest") r = await makeDigest(llm, persona, input, state);
    else if (isMod && input.type === "baseline") r = await baseline(llm, persona, input, state);
    else if (isMod && input.type === "judge") r = await judge(llm, persona, input, state);
    else if (!isMod && input.type === "review_turn") r = await reviewTurn(llm, persona, input, state);
    else if (input.type === "followup") r = await followup(llm, persona, input, state);
    else return rpcError(res, body.id, -32602, `${persona.name}은(는) '${input.type}' 요청을 처리하지 않아요.`);

    const result = taskResult(ctx, {
      text: r.text, data: { ...r.data, model: llm.mock ? "mock" : llm.model, usage, ...(llm.fallback ? { fallbackFrom: llm.fallback.from, fallbackWhy: llm.fallback.reason } : {}) },
      artifacts: r.artifacts, stateToken: sealState(persona.id, r.newState),
    });
    return res.status(200).json({ jsonrpc: "2.0", id: body.id, result });
  } catch (e) {
    const result = taskResult(ctx, {
      state: "TASK_STATE_FAILED",
      text: `답을 만들지 못했어요. ${String(e.message || e).slice(0, 240)}`,
      data: { model: llm.model },
      stateToken: msg.metadata?.stateToken,
    });
    return res.status(200).json({ jsonrpc: "2.0", id: body.id, result });
  }
}
