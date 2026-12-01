"use client";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { MY_DEFAULT, demoSubmissions } from "@/lib/demo";
import { buildConsensus, tripBudget } from "@/lib/consensus";
import { buildSchedule } from "@/lib/schedule";
import {
  DEFAULT_MEMBERS,
  makeCustomPlace,
  makeMembers,
  setCatalog,
  setCustomPlaces,
  setMembers,
  type CustomPlaceInput,
} from "@/lib/places";
import { DRAFT_KEY, SESSION_KEY, restore, save, submitBlocker } from "@/lib/persist";
import { ApiError, nightsBetween, roomApi, toDateRange, type ApiPool, type ApiResult, type RoomMember } from "@/lib/room-api";
import { dayStartField, editedState, lodgingField, joinedState, rejoinedState, restoredFromServer, vetoFields } from "@/lib/room-state";
import type { TripExtras } from "@/lib/extras";
import { EXTRAS_DEFAULT } from "@/lib/room-state";
import { REAL_DATASET, roomCatalog } from "@/lib/catalog";
import { toServerTradeoffs } from "@/lib/tradeoff";
import type { Member, Place, Strategy, Submission } from "@/lib/types";

/**
 * 서버에 만들어진 방과 '나'의 출입증.
 * 입력 내용이 아니라 **세션 식별자**라서 이것만 브라우저에 남긴다 — 새로고침·재접속용이다.
 */
export interface RoomSession {
  roomId: string;
  startDate: string;
  endDate: string;
  /** 내 참여자 id */
  memberId: string;
  /** 내 입력 토큰 */
  token: string;
  /** 방장일 때만 있다 */
  ownerToken: string | null;
  /** 방장이 초대 링크를 만들 때만 쓴다 */
  members: RoomMember[];
  /** 방 공용 초대 토큰. 방장만 가진다 (링크 하나 + 이름 고르기) */
  inviteToken?: string | null;
}

export type { Lodging, TripExtras } from "@/lib/extras";
export { EXTRAS_DEFAULT } from "@/lib/room-state";

export interface AppState {
  nights: number;
  /** 서버 방 정보. 없으면 아직 로컬 데모 모드 */
  room: RoomSession | null;
  /** 출발일 (YYYY-MM-DD) */
  startDate: string;
  /** 첫 화면에서 정한 참여자 — 첫 번째가 '나' */
  members: Member[];
  mine: Submission;
  submitted: boolean;
  strategy: Strategy;
  allowPartial: boolean;
  /** 사용자가 직접 추가한 장소 */
  customPlaces: Place[];
  /**
   * 방에 앉았는데 이 기기에 내 초안이 없고, 서버의 본인 입력도 아직 못 불러왔다(초안 없이 재접속).
   * submitted와 별개다 — 제출 뒤 고친 상태(submitted=false)여도 서버에는 이전 입력이 있을 수 있다.
   * 이 상태에서 제출하면 기본값이 서버 입력을 덮어쓸 수 있으므로 막는다. 서버 조회가 끝나거나 1차 선택부터 다시 고르면 풀린다.
   */
  inputMissing: boolean;
  extra: TripExtras;
}

const INITIAL: AppState = {
  nights: 3,
  room: null,
  startDate: "",
  members: DEFAULT_MEMBERS,
  mine: MY_DEFAULT,
  submitted: false,
  strategy: "fairness",
  allowPartial: true,
  customPlaces: [],
  inputMissing: false,
  extra: EXTRAS_DEFAULT,
};

/**
 * 이 방이 보는 장소 목록.
 * - demo: 서버 없는 데모이거나 36곳 방 (웹 안의 places.ts)
 * - loading: 방에 들어왔고 어느 목록인지 확인하는 중 — 이때 고른 장소는 방과 맞지 않을 수 있어 검색을 막는다
 * - real: 실제 장소 150곳 중 이 방 날짜에 일정에 넣을 수 있는 곳
 * - error: 목록을 못 불러왔다
 */
export type CatalogStatus = "demo" | "loading" | "real" | "error";

/** 새로 만드는 방의 장소 데이터. 시연은 150곳으로 한다 (issue #3). 36곳으로 돌리려면 prototype_demo_36 */
const NEW_ROOM_DATASET = process.env.NEXT_PUBLIC_DATASET || REAL_DATASET;

interface Ctx {
  state: AppState;
  catalog: CatalogStatus;
  set: (p: Partial<AppState>) => void;
  setMine: (p: Partial<Submission>) => void;
  setExtra: (p: Partial<TripExtras>) => void;
  /** 이름 목록으로 참여자를 다시 만든다 (첫 화면) */
  setMemberNames: (names: string[]) => void;
  /** 서버에 방을 만들고 세션을 저장한다. 방장이 된다 */
  createRoom: (startDate: string, nights: number, names: string[], ownerPin?: string) => Promise<RoomSession>;
  /**
   * 공용 링크에서 이름을 고른 직후, 받은 자리·토큰부터 저장한다.
   * 서버는 이미 그 자리를 점유하고 예전 토큰을 폐기했으므로, 이후 조회가 실패해도 이 토큰으로 다시 시도해야 한다.
   */
  seatRoom: (info: { roomId: string; startDate: string; endDate: string; members: { id: string; name: string }[] },
    memberId: string, token: string,
    /** PIN 재접속: 방장 권한·초대 토큰을 되찾고, 이어지는 조회에서 서버의 본인 입력을 불러온다 */
    rejoin?: { ownerToken?: string | null; inviteToken: string }) => void;
  /** 초대 링크로 들어온 사람이 자기 자리에 앉는다 */
  /** 서버에 저장된 본인 입력이 있으면 true */
  joinRoom: (roomId: string, memberId: string, token: string) => Promise<boolean>;
  /** 내 입력을 서버에 저장한다 */
  submitMine: () => Promise<void>;
  /** 참여 현황·결과를 조회한다 */
  fetchStatus: () => Promise<ApiResult | null>;
  /** P3 목록을 서버에 저장한다 (방이 없으면 아무것도 안 한다) */
  saveLonglist: () => Promise<void>;
  /** 모두가 찾아온 곳을 서버에서 다시 받는다. 방이 없으면 null */
  fetchPool: () => Promise<ApiPool | null>;
  /** 직접 추가한 장소를 등록하고 만들어진 장소를 돌려준다 */
  addPlace: (input: CustomPlaceInput) => Place;
  reset: () => void;
  ready: boolean;
  /** 나 + 동행자 전원의 입력 */
  submissions: Submission[];
  /** 2차 선택 화면에서 쓰는 그룹 후보 풀 (전원의 1차 선택 합집합) */
  pool: string[];
  consensus: ReturnType<typeof buildConsensus>;
  schedule: ReturnType<typeof buildSchedule>;
}

const C = createContext<Ctx | null>(null);

export function TripProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<AppState>(INITIAL);
  const [ready, setReady] = useState(false);
  // 비동기 콜백이 최신 상태를 보게 한다 (제출·조회 시점의 state가 낡으면 안 된다)
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    let restored = INITIAL;
    try {
      restored = restore(window.localStorage, window.sessionStorage, INITIAL);
      setState(restored);
    } catch { /* 무시 */ }
    setReady(true);
    // 이 기기에 내 초안이 없으면 서버의 본인 입력으로 채운다. 실패하면 제출 막기(inputMissing)를 유지한다
    const room = restored.room;
    if (room && restored.inputMissing) {
      roomApi.mySubmission(room.roomId, room.memberId, room.token)
        .then((own) => setState((s) =>
          s.room?.roomId === room.roomId && s.room.memberId === room.memberId
            ? restoredFromServer(s, own.submission) : s))
        .catch(() => { /* 막힌 상태로 둔다 */ });
    }
  }, []);

  useEffect(() => {
    if (!ready) return;
    try { save(state, window.localStorage, window.sessionStorage); } catch { /* 무시 */ }
  }, [state, ready]);

  const set = (p: Partial<AppState>) => setState((s) => ({ ...s, ...p }));
  const setMine = (p: Partial<Submission>) => setState((s) => editedState(s, p));
  const setExtra = (p: Partial<TripExtras>) => setState((s) => ({ ...s, extra: { ...s.extra, ...p } }));
  const setMemberNames = (names: string[]) => setState((s) => ({ ...s, members: makeMembers(names) }));

  const createRoom = async (startDate: string, nights: number, names: string[], ownerPin?: string) => {
    const range = toDateRange(startDate, nights);
    const room = await roomApi.create(range.startDate, range.endDate, names, ownerPin, NEW_ROOM_DATASET);
    // 서버가 만든 참여자 id를 화면 쪽 Member와 맞춰 둔다 (색은 순서대로)
    const members: Member[] = room.members.map((m, i) => ({
      id: m.id,
      name: m.name,
      color: makeMembers(names)[i]?.color ?? "#2f45e0",
    }));
    const me = room.members[0];
    const session: RoomSession = {
      roomId: room.roomId,
      startDate: range.startDate,
      endDate: range.endDate,
      memberId: me.id,
      token: me.submissionToken,
      ownerToken: room.ownerToken,
      members: room.members,
      inviteToken: room.inviteToken ?? null,
    };
    setState((s) => ({
      ...s,
      nights,
      startDate: range.startDate,
      members,
      room: session,
      mine: { ...s.mine, memberId: me.id },
      submitted: false,
      inputMissing: false,
      // 새 방이다. 이전 방의 꼭 가기·제외·일정 편집을 가져오지 않는다
      extra: EXTRAS_DEFAULT,
    }));
    return session;
  };

  const joinRoom = async (roomId: string, memberId: string, token: string) => {
    // 날짜·명단은 이 브라우저의 이전 값이 아니라 서버의 방 정보를 쓴다
    const info = await roomApi.info(roomId, token);
    if (!info.members.some((m) => m.id === memberId)) {
      throw new ApiError("이 방의 참여자 링크가 아니에요. 방을 만든 사람에게 링크를 다시 받아주세요.", 403);
    }
    // 다른 자리로 들어오거나 이 기기에 입력이 없을 때 채울 서버의 본인 입력
    const own = await roomApi.mySubmission(roomId, memberId, token);
    const colors = makeMembers(info.members.map((m) => m.name));
    const members = info.members.map((m, i) => ({ id: m.id, name: m.name, color: colors[i].color }));
    setState((s) => joinedState(
      s, { roomId, memberId, token }, info, members,
      nightsBetween(info.startDate, info.endDate), own.submission, MY_DEFAULT,
    ));
    return own.submission !== null;
  };

  const seatRoom: Ctx["seatRoom"] = (info, memberId, token, rejoin) => {
    const colors = makeMembers(info.members.map((m) => m.name));
    const members = info.members.map((m, i) => ({ id: m.id, name: m.name, color: colors[i].color }));
    setState((s) => {
      const seated = joinedState(
        s, { roomId: info.roomId, memberId, token }, info, members,
        nightsBetween(info.startDate, info.endDate), null, MY_DEFAULT,
      );
      return rejoin ? rejoinedState(seated, rejoin) : seated;
    });
  };

  const submitMine = async () => {
    const room = stateRef.current.room;
    if (!room) return; // 로컬 데모 모드 — 서버 없이도 화면이 돌아야 한다
    const blocker = submitBlocker(stateRef.current);
    if (blocker) throw new ApiError(blocker, 409);
    const mine = stateRef.current.mine;
    await roomApi.submit({ roomId: room.roomId }, { id: room.memberId, submissionToken: room.token }, {
      longlist: mine.longlist,
      picks: mine.picks,
      must: mine.must,
      ...vetoFields(mine.vetoes ?? (stateRef.current.extra.vetoList.length ? stateRef.current.extra.vetoList : (mine.veto ? [mine.veto] : []))),
      budgetPerDay: mine.budgetPerDay,
      stepLimit: mine.stepLimit,
      activeMin: mine.activeMin,
      // P6에서 고른 시작 시각. 엔진이 이 시각부터 일정을 짜고 끼니 시간대를 정한다
      ...dayStartField(stateRef.current.extra.dayStart, mine.activeMin),
      // P6에서 지도로 고른 숙소. 엔진이 걸음 수에 숙소 왕복을 넣는다 (주소 글자는 보내지 않는다)
      ...lodgingField(stateRef.current.extra.lodgings, stateRef.current.nights),
      tradeoffs: toServerTradeoffs(stateRef.current.extra.tradeoff),
    });
  };

  const fetchStatus = async () => {
    const room = stateRef.current.room;
    if (!room) return null;
    return roomApi.result({ roomId: room.roomId, ownerToken: room.ownerToken ?? room.token });
  };

  // 서버 방에서 받은 모두의 1차 목록. 받기 전이면 null — 그때는 내 목록만 보인다
  const [serverPool, setServerPool] = useState<string[] | null>(null);
  useEffect(() => setServerPool(null), [state.room?.roomId]);

  const saveLonglist = async () => {
    const room = stateRef.current.room;
    if (!room) return;
    // 직접 추가한 장소는 서버 장소 목록에 없어서 거절된다. 그런 곳은 내 화면에만 남긴다
    const ids = stateRef.current.mine.longlist.filter((id) => !id.startsWith("custom_"));
    await roomApi.saveLonglist(room.roomId, room.memberId, room.token, ids);
  };

  const fetchPool = async () => {
    const room = stateRef.current.room;
    if (!room) return null;
    const got = await roomApi.pool(room.roomId, room.ownerToken ?? room.token);
    if (stateRef.current.room?.roomId === got.roomId) setServerPool(got.placeIds);
    return got;
  };

  const addPlace = (input: CustomPlaceInput) => {
    const place = makeCustomPlace(input);
    setState((s) => ({ ...s, customPlaces: [...s.customPlaces, place] }));
    return place;
  };

  const reset = () => {
    setState(INITIAL);
    try {
      window.localStorage.removeItem(SESSION_KEY);
      window.sessionStorage.removeItem(SESSION_KEY);
      window.sessionStorage.removeItem(DRAFT_KEY);
    } catch { /* 무시 */ }
  };

  // 방에 들어오면 그 방의 장소 목록을 정한다. 36곳 방·데모는 웹 안의 목록, 150곳 방은 서버 목록이다
  const [catalog, setCatalogStatus] = useState<CatalogStatus>("demo");
  const roomId = state.room?.roomId ?? null;
  const roomToken = state.room ? state.room.ownerToken ?? state.room.token : null;
  useEffect(() => {
    if (!roomId || !roomToken) { setCatalog(null); setCatalogStatus("demo"); return; }
    let live = true;
    setCatalogStatus("loading");
    (async () => {
      try {
        // 공용 초대 링크 응답에는 dataset이 없어서 방 정보로 확인한다
        const info = await roomApi.info(roomId, roomToken);
        if (info.dataset !== REAL_DATASET) {
          if (live) { setCatalog(null); setCatalogStatus("demo"); }
          return;
        }
        // 전체를 검색하되 방문일 검사에서 탈락한 장소는 사유를 표시하고 선택을 막는다.
        const [{ places }, { placeIds, unavailableReasons }] = await Promise.all([
          roomApi.realPlaces(), roomApi.schedulable(roomId, roomToken),
        ]);
        const list = roomCatalog(places, placeIds, unavailableReasons);
        if (live) { setCatalog(list); setCatalogStatus("real"); }
      } catch {
        if (live) setCatalogStatus("error");
      }
    })();
    return () => { live = false; };
  }, [roomId, roomToken]);

  // 추가된 장소·참여자는 계산과 설명 생성이 id로 찾을 수 있어야 하므로 계산 전에 등록한다.
  setCustomPlaces(state.customPlaces);
  setMembers(state.members);

  // 서버 방에서는 내 id가 "me"가 아니라 서버가 준 id다
  const companionIds = useMemo(
    () => state.members.filter((m) => m.id !== state.mine.memberId).map((m) => m.id),
    [state.members, state.mine.memberId]
  );

  /**
   * 1차 — 전원이 검색으로 찾아온 곳을 합친 그룹 후보 풀.
   * 서버 방이면 서버가 모은 전원의 목록이고, 데모 동행자 입력은 섞지 않는다 (P7·P8은 서버가 전원의 실제 입력으로 계산한다).
   */
  const companions = useMemo(() => (state.room ? [] : companionIds), [state.room, companionIds]);
  const pool = useMemo(() => {
    // 서버 방: 각 사람이 P3에서 실제로 담은 곳 (여러 명이 올린 곳부터). 아직 안 낸 내 목록도 붙인다
    if (state.room) {
      const ids = [...(serverPool ?? [])];
      state.mine.longlist.forEach((id) => { if (!ids.includes(id)) ids.push(id); });
      return ids;
    }
    // 서버 없는 데모: 데모 동행자 목록을 섞고, 여러 명이 올린 곳을 위로
    const lists = [state.mine.longlist, ...demoSubmissions(companions, []).map((s) => s.longlist)];
    const votes: Record<string, number> = {};
    const ids: string[] = [];
    lists.forEach((l) => l.forEach((id) => {
      if (!(id in votes)) ids.push(id);
      votes[id] = (votes[id] ?? 0) + 1;
    }));
    return ids.sort((a, b) => votes[b] - votes[a]);
  }, [state.room, serverPool, state.mine.longlist, companions]);

  const submissions = useMemo(
    () => [state.mine, ...demoSubmissions(companions, pool)],
    [state.mine, companions, pool]
  );

  const consensus = useMemo(
    () => buildConsensus({
      submissions, nights: state.nights,
      strategy: state.strategy, allowPartial: state.allowPartial,
    }),
    [submissions, state.nights, state.strategy, state.allowPartial, state.customPlaces]
  );

  const schedule = useMemo(() => {
    const vetoed = new Set(submissions.flatMap((s) => s.vetoes ?? (s.veto ? [s.veto] : [])));
    return buildSchedule(consensus.selections, state.nights + 1, {
      considerBags: true, fillMeals: true, vetoed,
      // 자동 식사도 가장 낮은 1인 예산 안에서만 (consensus의 groupBudget과 같은 기준)
      budget: Math.min(...submissions.map((s) => tripBudget(s, state.nights + 1))),
    });
  }, [consensus, state.nights, submissions]);

  return (
    <C.Provider value={{
      state, catalog, set, setMine, setExtra, setMemberNames, createRoom, seatRoom, joinRoom, submitMine, fetchStatus,
      saveLonglist, fetchPool,
      addPlace, reset, ready, submissions, pool, consensus, schedule,
    }}>
      {children}
    </C.Provider>
  );
}

export function useTrip() {
  const ctx = useContext(C);
  if (!ctx) throw new Error("useTrip must be used inside TripProvider");
  return ctx;
}
