/**
 * 방 입장·입력 수정 때 상태를 어떻게 바꿀지. React와 떼어 두어 그대로 검사한다(web/_test/room-state.test.ts).
 */
import type { AppState } from "../components/store";
import type { ApiRoomInfo, ApiSubmission } from "./room-api";
import type { Member, Submission } from "./types";
import type { Lodging, TripExtras } from "./extras";

/** 서버에 저장된 본인 입력을 화면 입력으로 */
export function fromServer(saved: ApiSubmission, memberId: string): Submission {
  return {
    memberId,
    longlist: saved.longlist,
    picks: saved.picks,
    must: saved.must,
    veto: saved.veto,
    vetoes: saved.vetoes ?? (saved.veto ? [saved.veto] : []),
    budgetPerDay: saved.budgetPerDay,
    stepLimit: saved.stepLimit,
    activeMin: saved.activeMin,
  };
}

/**
 * 초대 링크로 자리에 앉는다.
 * - 같은 방·같은 자리 재접속이고 이 기기에 입력이 있으면 그대로 둔다 (아직 안 낸 수정도 지키기 위해).
 * - 다른 자리이거나 이 기기에 입력이 없으면 서버에 저장된 본인 입력으로 채운다. 없으면 기본값이다.
 */
export function joinedState(
  s: AppState,
  join: { roomId: string; memberId: string; token: string },
  info: ApiRoomInfo,
  members: Member[],
  nights: number,
  saved: ApiSubmission | null,
  defaults: Submission,
): AppState {
  const same = s.room?.roomId === join.roomId && s.room?.memberId === join.memberId;
  const base: AppState = {
    ...s,
    nights,
    startDate: info.startDate,
    members,
    room: {
      roomId: join.roomId,
      startDate: info.startDate,
      endDate: info.endDate,
      memberId: join.memberId,
      token: join.token,
      // 방장이 자기 초대 링크를 같은 탭에서 열어도 방장 권한은 남긴다
      ownerToken: same ? s.room!.ownerToken : null,
      // 방장의 공용 초대 링크도 같은 자리면 남긴다 (PIN으로 방장 자리를 되찾은 직후 포함)
      inviteToken: same ? s.room!.inviteToken ?? null : null,
      members: same ? s.room!.members : [],
    },
  };
  if (same && !s.inputMissing) return base;
  return {
    ...base,
    // 다른 사람 자리로 들어왔다면 이전 사람의 선택은 지운다.
    // (같은 브라우저에서 링크를 바꿔 들어가는 시연에서 실제로 섞였다)
    mine: saved ? fromServer(saved, join.memberId) : { ...defaults, memberId: join.memberId },
    // 꼭 가기·제외·일정 편집도 자리마다 따로다. 이전 자리 값은 버리고 이 자리의 서버 입력에서 다시 만든다
    extra: extrasFrom(saved),
    customPlaces: [],
    submitted: saved !== null,
    inputMissing: false,
  };
}

/**
 * 입력을 고친다. 제출한 뒤에 고치면 **새 입력 단계**다.
 * 서버에는 이전 입력이 남아 있지만, 고친 입력은 조건까지 다시 제출해야 반영되므로
 * 대기 화면이 최종 제출 현황이 아니라 다음 단계로 안내하도록 submitted를 푼다.
 */
export function editedState(s: AppState, p: Partial<Submission>): AppState {
  return {
    ...s,
    mine: { ...s.mine, ...p },
    submitted: false,
    // 1차 선택을 다시 고르기 시작하면 새 입력이다
    inputMissing: p.longlist !== undefined ? false : s.inputMissing,
  };
}

/**
 * PIN으로 다른 기기에서 자리를 되찾은 직후. 방장이면 방장·초대 토큰도 되찾는다.
 * 서버에는 다른 기기에서 낸 입력이 있으므로 이 기기 기본값으로 덮어쓰지 않게 막고(inputMissing),
 * 이어지는 joinedState가 서버 입력으로 채우게 한다.
 */
export function rejoinedState(seated: AppState, rejoin: { ownerToken?: string | null; inviteToken: string }): AppState {
  if (!seated.room) return seated;
  return {
    ...seated,
    room: { ...seated.room, ownerToken: rejoin.ownerToken ?? null, inviteToken: rejoin.ownerToken ? rejoin.inviteToken : null },
    inputMissing: true,
  };
}

/**
 * 공용 링크 이름 목록의 한 줄.
 * - mine: 이 기기가 앉아 있는 자리 (같은 토큰으로 이어간다)
 * - rejoin: 이미 누가 고른 자리지만 PIN으로 다시 들어올 수 있다
 * - taken: 다른 사람 자리이고 PIN이 없다
 * - open: 아직 아무도 안 고른 자리
 * revoked: 이 기기의 토큰이 폐기됐다(다른 기기가 PIN으로 되찾았다). 그러면 내 자리도 PIN으로만 되찾는다.
 */
export function seatRow(
  m: { id: string; claimed: boolean; hasPin?: boolean },
  seatedMemberId: string | null,
  revoked: boolean,
): "mine" | "rejoin" | "taken" | "open" {
  if (seatedMemberId === m.id && !revoked) return "mine";
  if (!m.claimed && seatedMemberId !== m.id) return "open";
  return m.hasPin ? "rejoin" : "taken";
}

/** 새로고침 뒤 이 기기에 초안이 없을 때, 서버의 본인 입력으로 채운다 */
export function restoredFromServer(s: AppState, saved: ApiSubmission | null): AppState {
  if (!s.room || !s.inputMissing) return s;
  if (!saved) return { ...s, submitted: false, inputMissing: false };
  return { ...s, mine: fromServer(saved, s.room.memberId), extra: extrasFrom(saved), customPlaces: [], submitted: true, inputMissing: false };
}

export const EXTRAS_DEFAULT: TripExtras = {
  mustList: [],
  vetoList: [],
  arrivalAirport: "KIX",
  departureAirport: "KIX",
  arrivalTime: "",
  departureTime: "",
  lodgings: [],
  dayStart: "09:00",
  dayEnd: "17:00",
  tradeoff: { pace: 0.5, distance: 0.5, spend: 0.5 },
  planEdits: {},
  confirmed: false,
};

/** 서버에 저장된 입력으로 새 자리의 extra를 만든다. 제외 목록이 없는 옛 입력은 veto에서 되살린다 */
export function extrasFrom(saved: Pick<ApiSubmission, "picks" | "veto" | "vetoes" | "tradeoffs"> & Partial<Pick<ApiSubmission, "activeMin" | "dayStartMin" | "lodgings">> | null): TripExtras {
  if (!saved) return EXTRAS_DEFAULT;
  // 저장된 시작 시각이 있으면 시작·종료를 되살린다 (없으면 기본 09:00, 종료는 P6 화면이 activeMin에 맞춘다)
  const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
  const day = typeof saved.dayStartMin === "number" && typeof saved.activeMin === "number"
    ? { dayStart: hhmm(saved.dayStartMin), dayEnd: hhmm(saved.dayStartMin + saved.activeMin) } : {};
  return {
    ...EXTRAS_DEFAULT, ...day,
    // 서버에는 좌표만 있다. 다른 기기에서 다시 들어오면 위치만 되살리고 이름은 '저장된 숙소 위치'로 보인다
    ...(saved.lodgings ? { lodgings: saved.lodgings.map((p) => (p ? { address: "저장된 숙소 위치", lat: p.lat, lng: p.lng } : { address: "" })) } : {}),
    mustList: [...saved.picks], vetoList: [...(saved.vetoes ?? (saved.veto ? [saved.veto] : []))],
    // 서버는 엔진 방향이라 pace만 뒤집는다 (tradeoff.ts의 toServerTradeoffs의 역. 값 import 없이 node 검사가 돌게 여기 둔다)
    tradeoff: saved.tradeoffs
      ? { pace: Math.round((1 - saved.tradeoffs.pace) * 100) / 100, distance: saved.tradeoffs.distance, spend: saved.tradeoffs.spend }
      : EXTRAS_DEFAULT.tradeoff,
  };
}

/** P4와 최종 제출이 공유하는 계약. 빈 목록도 명시해 이전 제외를 해제한다. */
export function vetoFields(vetoes: string[]): Pick<Submission, "veto" | "vetoes"> {
  return { veto: vetoes[0] ?? null, vetoes: [...vetoes] };
}

/**
 * 제출에 넣을 숙소 좌표 (박마다). 지도 검색으로 골라 좌표가 있는 숙소만 보내고, 하나도 없으면 아예 보내지 않는다.
 * 좌표는 소수 다섯째 자리(약 1m)까지만 보낸다.
 */
export function lodgingField(lodgings: (Lodging | undefined)[], nights: number): Pick<ApiSubmission, "lodgings"> {
  // 숙소는 개인 위치라 도보 추정에 필요한 만큼만(소수 넷째 자리, 약 11m) 보낸다 (#92 혜인 리뷰)
  const round = (v: number) => Math.round(v * 1e4) / 1e4;
  const out = Array.from({ length: nights }, (_, i) => {
    const l = lodgings[i];
    return l && Number.isFinite(l.lat) && Number.isFinite(l.lng) ? { lat: round(l.lat as number), lng: round(l.lng as number) } : null;
  });
  return out.some((p) => p) ? { lodgings: out } : {};
}

/** 제출에 넣을 시작 시각. "HH:MM"이 아니거나 시작 + 활동 시간이 자정을 넘으면 보내지 않는다(서버가 09:00으로 본다) */
export function dayStartField(dayStart: string, activeMin: number): { dayStartMin?: number } {
  const m = /^(\d{2}):(\d{2})$/.exec(dayStart);
  if (!m) return {};
  const min = Number(m[1]) * 60 + Number(m[2]);
  return min < 1440 && min + activeMin <= 1440 ? { dayStartMin: min } : {};
}
