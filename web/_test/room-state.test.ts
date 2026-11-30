// 방 입장·입력 수정 회귀검사 — PR #32 리뷰에서 재현된 세 경로.
// 실행: cd web && node --test _test/room-state.test.ts  (Node 24 이상)
import { test } from "node:test";
import assert from "node:assert/strict";
import { vetoFields, EXTRAS_DEFAULT, editedState, joinedState, rejoinedState, restoredFromServer, seatRow } from "../src/lib/room-state.ts";
import { restore, save, submitBlocker, type KV } from "../src/lib/persist.ts";
import type { AppState } from "../src/components/store";

const DEFAULTS = { memberId: "me", longlist: [], picks: [], must: null, veto: null, budgetPerDay: 70000, stepLimit: 9000, activeMin: 480 };
const INITIAL = {
  nights: 3, room: null, startDate: "", members: [], mine: DEFAULTS, submitted: false,
  strategy: "fairness", allowPartial: true, customPlaces: [], inputMissing: false, extra: EXTRAS_DEFAULT,
} as unknown as AppState;
const INFO = { roomId: "r1", startDate: "2026-10-10", endDate: "2026-10-12", members: [{ id: "a", name: "가" }, { id: "b", name: "나" }] };
const MEMBERS = [{ id: "a", name: "가", color: "#111" }, { id: "b", name: "나", color: "#222" }];
const FIVE = ["glico", "kuromon", "umeda_sky", "nakazaki", "ichiran"];
const SAVED = { longlist: FIVE, picks: FIVE, must: "glico", veto: null, budgetPerDay: 40000, stepLimit: 8000, activeMin: 420 };

function seated(memberId: string, patch: Partial<AppState> = {}): AppState {
  return {
    ...INITIAL,
    room: { roomId: "r1", memberId, token: `tok-${memberId}`, startDate: "2026-10-10", endDate: "2026-10-12", ownerToken: null, members: [] },
    mine: { ...DEFAULTS, memberId, longlist: FIVE, budgetPerDay: 40000 },
    ...patch,
  };
}
const join = (s: AppState, memberId: string, saved: typeof SAVED | null) =>
  joinedState(s, { roomId: "r1", memberId, token: `tok-${memberId}` }, INFO, MEMBERS, 2, saved, DEFAULTS);

test("같은 자리 링크로 다시 들어오면 이 기기의 입력(아직 안 낸 수정 포함)을 그대로 둔다", () => {
  const before = seated("a", { submitted: true });
  const after = join(before, "a", { ...SAVED, budgetPerDay: 99999 });
  assert.deepEqual(after.mine.longlist, FIVE);
  assert.equal(after.mine.budgetPerDay, 40000);
  assert.equal(after.submitted, true);
  assert.equal(submitBlocker(after), null);
});

test("같은 자리라도 이 기기에 입력이 없으면 서버의 본인 입력으로 채운다", () => {
  const after = join(seated("a", { mine: { ...DEFAULTS, memberId: "a" }, submitted: true, inputMissing: true }), "a", SAVED);
  assert.deepEqual(after.mine.picks, FIVE);
  assert.equal(after.mine.budgetPerDay, 40000);
  assert.equal(after.submitted, true);
  assert.equal(after.inputMissing, false);
});

test("다른 자리로 들어오면 이전 사람 입력을 버리고 그 자리의 서버 입력(없으면 기본값)을 쓴다", () => {
  const restored = join(seated("a"), "b", SAVED);
  assert.equal(restored.mine.memberId, "b");
  assert.equal(restored.mine.budgetPerDay, 40000);
  assert.equal(restored.submitted, true);
  const fresh = join(seated("a", { submitted: true }), "b", null);
  assert.deepEqual(fresh.mine, { ...DEFAULTS, memberId: "b" });
  assert.equal(fresh.submitted, false);
  assert.equal(fresh.room?.ownerToken, null);
});

test("방장이 자기 초대 링크를 같은 탭에서 열어도 방장 토큰은 남는다", () => {
  const owner = seated("a", { room: { ...seated("a").room!, ownerToken: "owner-tok" } });
  assert.equal(join(owner, "a", null).room?.ownerToken, "owner-tok");
});

test("새로고침 후 초안이 없으면 서버 입력으로 채우고, 서버에도 없으면 제출 막기를 푼다", () => {
  const missing = seated("a", { mine: { ...DEFAULTS, memberId: "a" }, submitted: true, inputMissing: true });
  const filled = restoredFromServer(missing, SAVED);
  assert.equal(filled.mine.budgetPerDay, 40000);
  assert.equal(submitBlocker(filled), null);
  const none = restoredFromServer(missing, null);
  assert.equal(none.inputMissing, false);
  assert.equal(none.submitted, false);
  // 조회에 실패하면 이 함수가 호출되지 않으므로 막힌 상태가 남는다
  assert.notEqual(submitBlocker(missing), null);
});

test("온라인 방에서는 직접 추가한 장소가 든 입력을 제출하지 않는다", () => {
  const custom = seated("a", { mine: { ...DEFAULTS, memberId: "a", longlist: [...FIVE.slice(0, 4), "custom_x_1"], picks: ["custom_x_1"] } });
  assert.match(submitBlocker(custom) ?? "", /직접 추가한 장소/);
  // 로컬 데모 모드에서는 그대로 쓴다
  assert.equal(submitBlocker({ ...custom, room: null }), null);
});

test("제출 뒤 1차 선택을 고치면 최종 대기가 아니라 다시 입력 단계가 된다", () => {
  const submitted = seated("a", { submitted: true });
  const edited = editedState(submitted, { longlist: [...FIVE.slice(0, 4), "dotonbori"] });
  assert.equal(edited.submitted, false); // waiting 화면의 online 판정이 false → /shortlist로 이어진다
  assert.equal(editedState(submitted, { budgetPerDay: 50000 }).submitted, false);
});

class Memory implements KV {
  map = new Map<string, string>();
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, v); }
  removeItem(k: string) { this.map.delete(k); }
}

test("서버 제출 → 화면을 닫고 새로 엶 → 링크 + 이름 + PIN — 서버 입력을 되찾고 기본값을 내지 않는다", () => {
  const local = new Memory(), oldTab = new Memory();
  const submitted = seated("a", { mine: { ...DEFAULTS, memberId: "a", longlist: FIVE, picks: FIVE, budgetPerDay: 35000 }, submitted: true });
  save(editedState(submitted, { budgetPerDay: 50000 }), local, oldTab);

  // 화면을 닫고 새로 열면 이전 자리는 없다 (10/12 결정)
  const fresh = restore(local, new Memory(), INITIAL);
  assert.equal(fresh.room, null);

  // 링크로 들어와 이름 + PIN → 받은 토큰으로 먼저 앉는다. 조회 전에는 기본값 제출을 막는다
  const sat = rejoinedState(join(fresh, "a", null), { inviteToken: "inv" });
  assert.equal(sat.room?.memberId, "a");
  assert.equal(sat.inputMissing, true);
  assert.notEqual(submitBlocker(sat), null, "서버 입력을 불러오기 전에는 막는다");

  // 이어지는 조회가 서버 입력으로 채운다
  const after = join(sat, "a", { ...SAVED, picks: FIVE, budgetPerDay: 35000 });
  assert.deepEqual(after.mine.picks, FIVE);
  assert.equal(after.mine.budgetPerDay, 35000);
  assert.equal(after.submitted, true);
  assert.equal(submitBlocker(after), null);
});

test("방장이 PIN으로 다시 들어오면 방장·초대 토큰을 되찾고, 참여자는 받지 않는다", () => {
  const fresh = restore(new Memory(), new Memory(), INITIAL);
  const owner = rejoinedState(join(fresh, "a", null), { ownerToken: "new-owner", inviteToken: "inv" });
  assert.equal(owner.room?.ownerToken, "new-owner");
  assert.equal(owner.room?.inviteToken, "inv");
  // 같은 자리 조회(joinRoom)가 이어져도 방장 토큰은 남는다
  assert.equal(join(owner, "a", null).room?.ownerToken, "new-owner");
  assert.equal(join(owner, "a", null).room?.inviteToken, "inv", "P1에서 링크를 다시 보여줄 수 있어야 한다");
  const member = rejoinedState(join(fresh, "b", null), { inviteToken: "inv" });
  assert.equal(member.room?.ownerToken, null);
  assert.equal(member.room?.inviteToken, null);
});

test("PIN 재접속 자리인데 서버에도 입력이 없으면 기본값으로 새로 시작한다", () => {
  const sat = rejoinedState(join(restore(new Memory(), new Memory(), INITIAL), "a", null), { inviteToken: "inv" });
  const after = join(sat, "a", null);
  assert.equal(after.inputMissing, false);
  assert.equal(after.submitted, false);
  assert.equal(submitBlocker(after), null);
  assert.equal(restoredFromServer(sat, null).inputMissing, false);
});

// PR #36 리뷰 [P2] — 꼭 가기·제외·일정 편집(extra)도 방·참여자마다 따로여야 한다
const A_EXTRA = { ...EXTRAS_DEFAULT, mustList: ["glico"], vetoList: ["usj"], planEdits: { 1: ["glico"] }, confirmed: true };

test("다른 자리로 들어오면 이전 자리의 꼭 가기·제외·일정 편집을 버리고 그 자리의 서버 입력에서 다시 만든다", () => {
  const after = join(seated("a", { extra: A_EXTRA }), "b", { ...SAVED, picks: ["osaka_castle"], must: "osaka_castle", veto: "kaiyukan" });
  assert.deepEqual(after.extra.mustList, ["osaka_castle"]);
  assert.deepEqual(after.extra.vetoList, ["kaiyukan"]);
  assert.deepEqual(after.extra.planEdits, {});
  assert.equal(after.extra.confirmed, false);
  // 서버 입력이 없는 새 자리는 빈 값이다
  assert.deepEqual(join(seated("a", { extra: A_EXTRA }), "b", null).extra, EXTRAS_DEFAULT);
});

test("같은 자리로 다시 들어오면 이 기기의 꼭 가기·제외·일정 편집을 그대로 둔다", () => {
  assert.deepEqual(join(seated("a", { extra: A_EXTRA }), "a", SAVED).extra, A_EXTRA);
});

test("다른 방의 같은 memberId도 다른 자리로 본다", () => {
  const otherRoom = joinedState(seated("a", { extra: A_EXTRA }), { roomId: "r2", memberId: "a", token: "t" },
    { ...INFO, roomId: "r2" }, MEMBERS, 2, null, DEFAULTS);
  assert.deepEqual(otherRoom.extra, EXTRAS_DEFAULT);
});

test("초안 없이 재접속해 서버 입력을 채울 때 extra도 그 입력에서 만든다", () => {
  const after = restoredFromServer(seated("a", { extra: A_EXTRA, inputMissing: true, submitted: true }), SAVED);
  assert.deepEqual(after.extra.mustList, FIVE);
  assert.deepEqual(after.extra.planEdits, {});
});

// PR #42 리뷰: A에서 앉은 자리를 B가 PIN으로 되찾은 뒤 A로 돌아오면, A의 토큰은 폐기됐다.
// 로컬 memberId만 보고 '내 자리'로 두면 PIN 창 없이 같은 토큰으로 403만 반복했다.
test("A→B→A: 토큰이 폐기된 이전 기기도 내 자리를 PIN으로 되찾을 수 있다", () => {
  const b = { id: "b", claimed: true, hasPin: true };
  assert.equal(seatRow(b, "b", false), "mine"); // A에서 처음 앉음
  assert.equal(seatRow(b, null, false), "rejoin"); // B(새 기기)에서는 PIN 재접속
  assert.equal(seatRow(b, "b", true), "rejoin"); // A로 돌아와 403을 받은 뒤 — 다시 PIN 재접속
  assert.equal(seatRow({ id: "c", claimed: true }, "b", true), "taken");
  assert.equal(seatRow({ id: "b", claimed: true }, "b", true), "taken"); // PIN 없는 자리는 되찾을 수 없다
  assert.equal(seatRow({ id: "d", claimed: false }, "b", true), "open");
});

test("복수 제외는 서버 복원 후에도 전부 남고, 빈 목록은 옛 veto보다 우선한다", () => {
  for (const vetoes of [["osaka_castle", "harukas"], []]) {
    const saved = { ...SAVED, veto: "osaka_castle", vetoes };
    const after = restoredFromServer(seated("a", {inputMissing:true}), saved);
    assert.deepEqual(after.mine.vetoes, vetoes);
    assert.deepEqual(after.extra.vetoList, vetoes);
  }
  const legacy = restoredFromServer(seated("a", {inputMissing:true}), {...SAVED, veto:"harukas"});
  assert.deepEqual(legacy.mine.vetoes, ["harukas"]);
  assert.deepEqual(legacy.extra.vetoList, ["harukas"]);
});

test("P4 전체 제외의 제출 계약은 JSON 왕복과 마지막 제외 해제를 보존한다", () => {
  for (const vetoes of [["osaka_castle", "harukas"], ["harukas"], []]) {
    const fields = vetoFields(vetoes);
    assert.deepEqual(fields, {veto:vetoes[0] ?? null, vetoes});
    const saved = JSON.parse(JSON.stringify({...SAVED, ...fields}));
    const restored = restoredFromServer(seated("a", {inputMissing:true}), saved);
    assert.deepEqual(restored.extra.vetoList, vetoes);
    assert.deepEqual(vetoFields(restored.mine.vetoes!), fields);
  }
});

// 11/25: 하루 시작 시각을 서버로 보내고, 다시 들어오면 되살린다
test("제출에는 P6 시작 시각을 분으로 넣고, 잘못된 값이나 자정을 넘는 값은 넣지 않는다", async () => {
  const { dayStartField } = await import("../src/lib/room-state.ts");
  assert.deepEqual(dayStartField("08:00", 780), { dayStartMin: 480 });
  assert.deepEqual(dayStartField("09:30", 60), { dayStartMin: 570 });
  assert.deepEqual(dayStartField("8:00", 600), {});
  assert.deepEqual(dayStartField("20:00", 300), {});
});

// 11/30: 걸음 수에 숙소 왕복을 넣기 위해 지도로 고른 숙소 좌표만 보낸다 (docs/lodging_walk.md)
test("제출에는 지도로 고른 숙소 좌표만 박마다 넣고, 하나도 없으면 보내지 않는다", async () => {
  const { lodgingField } = await import("../src/lib/room-state.ts");
  assert.deepEqual(lodgingField([], 2), {});
  assert.deepEqual(lodgingField([{ address: "직접 쓴 주소" }], 2), {});
  assert.deepEqual(lodgingField([{ address: "호텔", lat: 34.7334812, lng: 135.5002449 }, { address: "" }], 2),
    { lodgings: [{ lat: 34.73348, lng: 135.50024 }, null] });
  // 박 수보다 많은 옛 값은 자른다
  assert.deepEqual(lodgingField([undefined, { address: "b", lat: 34.6, lng: 135.5 }, { address: "c", lat: 34.7, lng: 135.5 }], 2),
    { lodgings: [null, { lat: 34.6, lng: 135.5 }] });
});

test("서버에 저장된 숙소 좌표는 다른 기기에서도 위치로 되살아난다", async () => {
  const { extrasFrom } = await import("../src/lib/room-state.ts");
  const restored = extrasFrom({ ...SAVED, lodgings: [{ lat: 34.6, lng: 135.5 }, null] });
  assert.deepEqual(restored.lodgings, [{ address: "저장된 숙소 위치", lat: 34.6, lng: 135.5 }, { address: "" }]);
  assert.deepEqual(extrasFrom(SAVED).lodgings, EXTRAS_DEFAULT.lodgings);
});

test("저장된 시작 시각이 있으면 시작·종료를 되살리고, 없으면 기본 09:00을 쓴다", async () => {
  const { extrasFrom } = await import("../src/lib/room-state.ts");
  const withStart = extrasFrom({ ...SAVED, dayStartMin: 480, activeMin: 780 });
  assert.equal(withStart.dayStart, "08:00");
  assert.equal(withStart.dayEnd, "21:00");
  const old = extrasFrom(SAVED);
  assert.equal(old.dayStart, EXTRAS_DEFAULT.dayStart);
});
