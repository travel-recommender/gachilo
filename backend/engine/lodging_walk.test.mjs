// 11/30 실험 피드백: 걸음 수에 숙소 왕복이 빠져 실제보다 훨씬 적게 나왔다 (docs/lodging_walk.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import {calculateRealCandidates, groupLodging, lodgingLegs} from './real_candidates.mjs';
import {loadRuntimeInputs, availability, validateDay} from '../../scripts/validate_real_schedule.mjs';
import {mockLiveCheck} from './live_check.mjs';
import {travel} from './routing.ts';
import {kmToSteps} from './consensus.ts';
import {buildSchedule} from './schedule.ts';

const {dataset, profiles} = loadRuntimeInputs();
const DATE = '2026-11-17';
const byId = new Map(dataset.places.map(r => [r.place.place_id, r.place]));
const sights = dataset.places.filter(r => r.place.category !== '식사'
  && availability(r, DATE, profiles, {allowShopping: true}).eligible_for_model).map(r => r.place.place_id);
// 신오사카역 근처와 난바역 근처 (둘 다 일본 안, 서로 약 7.5km)
const SHIN_OSAKA = {lat: 34.73348, lng: 135.50024};
const NAMBA = {lat: 34.66627, lng: 135.50070};
const offline = {liveCheck: mockLiveCheck('pass'), choose: null};

test('그날 밤 그룹 숙소: 좌표를 고른 구성원만 쓰고, 가까우면 가운데, 3km 넘게 흩어지면 넣지 않는다', () => {
  assert.equal(groupLodging([{}, {lodgings: [null]}], 0), null);
  assert.deepEqual(groupLodging([{lodgings: [NAMBA]}, {}], 0), NAMBA);
  // 난바·신사이바시(약 1km): 가운데
  const SHINSAIBASHI = {lat: 34.67499, lng: 135.50106};
  const mid = groupLodging([{lodgings: [NAMBA]}, {lodgings: [SHINSAIBASHI]}], 0);
  assert.ok(Math.abs(mid.lat - (NAMBA.lat + SHINSAIBASHI.lat) / 2) < 1e-9);
  // 난바·신오사카(약 7.5km): 가운데는 아무도 묵지 않는 곳이라 그 밤은 숙소 구간을 넣지 않는다 (#92 혜인 리뷰)
  assert.equal(groupLodging([{lodgings: [NAMBA]}, {lodgings: [SHIN_OSAKA]}], 0), null);
  const KYOTO = {lat: 34.98583, lng: 135.75877};
  assert.equal(groupLodging([{lodgings: [NAMBA]}, {lodgings: [KYOTO]}], 0), null);
});

test('하루의 숙소 구간: 아침은 전날 밤 숙소, 저녁은 그날 밤 숙소. 첫날 아침·마지막 날 저녁은 넣지 않는다', () => {
  // 2박 3일: 1박 난바, 2박 신오사카. 첫날은 공항·역에서 오고 마지막 날은 체크아웃 뒤 떠난다 (#92 혜인 리뷰)
  const subs = [{lodgings: [NAMBA, SHIN_OSAKA]}];
  assert.deepEqual(lodgingLegs(subs, 0), {stay_end: NAMBA});
  assert.deepEqual(lodgingLegs(subs, 1), {stay_start: NAMBA, stay_end: SHIN_OSAKA});
  assert.deepEqual(lodgingLegs(subs, 2), {stay_start: SHIN_OSAKA});
  assert.deepEqual(lodgingLegs([{}], 0), {});
});

test('buildSchedule: 저녁 숙소가 다르면 마지막 귀가와 순서 비교를 저녁 숙소 기준으로 센다', () => {
  const at = (id, lat, lng) => ({id, name: id, area: 'x', category: 'sight', lat, lng, cost: 0, stayMin: 60, openFrom: 0, openTo: 1440, bagLoad: 0});
  const start = at('stay_start', NAMBA.lat, NAMBA.lng), end = at('stay_end', SHIN_OSAKA.lat, SHIN_OSAKA.lng);
  const sels = [at('a', 34.668, 135.501), at('b', 34.672, 135.500)].map(place => ({place, votes: 1, mustOf: null, tier: 'core', participants: []}));
  const opts = {fillMeals: false, considerBags: true, staysByDay: [start]};
  const back = buildSchedule(sels, 1, opts).plans[0];
  const moved = buildSchedule(sels, 1, {...opts, endStaysByDay: [end]}).plans[0];
  const last = moved.items.at(-1).place;
  assert.equal(moved.stayBackKm, Math.round(travel(last, end).km * 10) / 10);
  assert.ok(moved.stayBackKm > back.stayBackKm);
  // 저녁 숙소만 있는 첫날: 숙소에서 나서는 구간 없이 귀가만 센다
  const firstDay = buildSchedule(sels, 1, {fillMeals: false, endStaysByDay: [end]}).plans[0];
  assert.equal(firstDay.stayOutKm, undefined);
  assert.equal(firstDay.stayBackKm, Math.round(travel(firstDay.items.at(-1).place, end).km * 10) / 10);
  // endStaysByDay가 없으면 예전처럼 아침 숙소로 돌아간다
  assert.equal(back.stayBackKm, Math.round(travel(back.items.at(-1).place, start).km * 10) / 10);
});

test('validateDay: 숙소가 있으면 숙소→첫 장소, 마지막 장소→숙소 걷는 거리를 더한다', () => {
  const ids = sights.slice(0, 2);
  const base = {date: DATE, place_ids: ids, budget_krw: 300000, step_limit: 100000, active_min: 720, krw_per_jpy: '9.5'};
  const plain = validateDay(base, dataset, profiles, {allowShopping: true});
  const withStay = validateDay({...base, stay_start: NAMBA, stay_end: SHIN_OSAKA}, dataset, profiles, {allowShopping: true});
  assert.equal(plain.totals.lodging_walking_km, undefined);
  const first = byId.get(withStay.items[0].place_id), last = byId.get(withStay.items.at(-1).place_id);
  const out = travel({id: 'a', lat: NAMBA.lat, lng: NAMBA.lng}, {id: first.place_id, lat: first.latitude, lng: first.longitude}).walkKm;
  const back = travel({id: last.place_id, lat: last.latitude, lng: last.longitude}, {id: 'b', lat: SHIN_OSAKA.lat, lng: SHIN_OSAKA.lng}).walkKm;
  assert.ok(Math.abs(withStay.totals.lodging_walking_km - (out + back)) < 1e-6);
  assert.ok(withStay.totals.lodging_walking_km > 0);
  assert.equal(withStay.totals.estimated_steps, kmToSteps(withStay.totals.estimated_walking_km));
  assert.ok(withStay.totals.estimated_steps > plain.totals.estimated_steps);
  // 첫 장소는 숙소에서 이동한 뒤 시작한다
  assert.ok(withStay.items[0].move_min > 0);
  assert.throws(() => validateDay({...base, stay_start: {lat: 'x', lng: 135}}, dataset, profiles), /stay_start/);
});

test('하루 총 이동(km)은 실제 구간 합: 아침·저녁 숙소가 다르거나 한쪽만 있어도 맞게 센다 (#92 리뷰)', () => {
  const ids = sights.slice(0, 2);
  const base = {date: DATE, place_ids: ids, budget_krw: 300000, step_limit: 100000, active_min: 720, krw_per_jpy: '9.5'};
  const point = id => { const p = byId.get(id); return {id, lat: p.latitude, lng: p.longitude}; };
  const km = (a, b) => travel(a, b).km;
  const check = stays => {
    const day = validateDay({...base, ...stays}, dataset, profiles, {allowShopping: true, candidateMetrics: true});
    const legs = [...(stays.stay_start ? [stays.stay_start] : []), ...day.items.map(i => point(i.place_id)), ...(stays.stay_end ? [stays.stay_end] : [])];
    const expected = Math.round(legs.slice(1).reduce((sum, p, i) => sum + km(legs[i], p), 0) * 10) / 10;
    assert.equal(day.totals.estimated_total_km, expected, JSON.stringify(Object.keys(stays)));
    return day.totals.estimated_total_km;
  };
  // 난바에서 나와 신오사카로 돌아가는 날. 예전에는 마지막 장소→난바로 돌아간 거리를 셌다
  const moved = check({stay_start: NAMBA, stay_end: SHIN_OSAKA});
  const same = check({stay_start: NAMBA, stay_end: NAMBA});
  assert.notEqual(moved, same);
  check({stay_end: SHIN_OSAKA});
  check({stay_start: NAMBA});
  // 숙소가 없으면 예전 값 그대로
  const plain = validateDay(base, dataset, profiles, {allowShopping: true, candidateMetrics: true});
  const legs = plain.items.map(i => point(i.place_id));
  assert.equal(plain.totals.estimated_total_km, Math.round(legs.slice(1).reduce((s, p, i) => s + km(legs[i], p), 0) * 10) / 10);
});

test('숙소를 고른 그룹은 하루 걸음 수가 늘고 요약에 숙소 구간이 들어간다. 고르지 않으면 예전과 같다', async () => {
  const trip = lodgings => ({startDate: DATE, endDate: DATE, exchange_rate: {krw_per_jpy: '9.5', as_of: '2026-11-15'},
    submissions: [0, 1, 2].map(k => {
      const picks = sights.filter((_, i) => i % 5 === k).slice(0, 3);
      return {memberId: 'm' + k, picks, longlist: picks, musts: [], vetoes: [], budgetPerDay: 150000, stepLimit: 40000,
        activeMin: 540, tradeoffs: {pace: 0.5, distance: 0.5, spend: 0.5}, ...(lodgings ? {lodgings} : {})};
    })});
  const before = await calculateRealCandidates(trip(null), dataset, profiles, {baseUrl: ''}, offline);
  const after = await calculateRealCandidates(trip([SHIN_OSAKA]), dataset, profiles, {baseUrl: ''}, offline);
  for (const [i, c] of after.candidates.entries()) {
    assert.ok(c.metrics.walkStepsPerDay > before.candidates[i].metrics.walkStepsPerDay, c.strategy);
    assert.match(c.summary, /숙소를 오가는 길\(지도에서 고른 숙소, 1일/);
    assert.equal(c.planning.lodging_days, 1);
    assert.equal(before.candidates[i].planning.lodging_days, 0);
    assert.match(before.candidates[i].summary, /숙소를 오가는 길과 장소 안 이동은 포함하지 않습니다/);
  }
});

test('lodging_days는 장소가 배치되고 숙소 구간이 있는 날만 센다: 빈 날·숙소 없는 첫날 제외 (#92 재리뷰)', async () => {
  // 3일 여행, 둘째 밤 숙소만 입력. 첫날만 실시간 확인을 통과해 장소가 들어가고 둘째·셋째 날은 빈다
  const firstDayOnly = async requests => ({source: 'mock', checked_on: null, fetched: 0, reused: 0,
    verdicts: new Map(requests.map(r => [`${r.record.place.place_id}|${r.date}`, r.date === DATE ? [] : ['live_lookup_failed']]))});
  const trip = {startDate: DATE, endDate: '2026-11-19', exchange_rate: {krw_per_jpy: '9.5', as_of: '2026-11-15'},
    submissions: [0, 1, 2].map(k => {
      const picks = sights.filter((_, i) => i % 5 === k).slice(0, 3);
      return {memberId: 'm' + k, picks, longlist: picks, musts: [], vetoes: [], budgetPerDay: 150000, stepLimit: 40000,
        activeMin: 540, tradeoffs: {pace: 0.5, distance: 0.5, spend: 0.5}, lodgings: [null, SHIN_OSAKA]};
    })};
  // 첫날은 숙소가 없고(전날 밤도 없음), 둘째·셋째 날은 숙소가 있지만 일정이 비었다
  assert.deepEqual(lodgingLegs(trip.submissions, 0), {});
  const result = await calculateRealCandidates(trip, dataset, profiles, {baseUrl: ''}, {liveCheck: firstDayOnly, choose: null});
  for (const c of result.candidates) {
    assert.ok(c.days[0].placeIds.length > 0 && c.days.slice(1).every(d => !d.placeIds.length), c.strategy);
    assert.equal(c.planning.lodging_days, 0, c.strategy);
    assert.match(c.summary, /숙소를 오가는 길과 장소 안 이동은 포함하지 않습니다/);
  }
  // 둘째 날에도 장소가 들어가면 그날만 센다
  const twoDays = async requests => ({source: 'mock', checked_on: null, fetched: 0, reused: 0,
    verdicts: new Map(requests.map(r => [`${r.record.place.place_id}|${r.date}`, r.date === '2026-11-19' ? ['live_lookup_failed'] : []]))});
  const partial = await calculateRealCandidates(trip, dataset, profiles, {baseUrl: ''}, {liveCheck: twoDays, choose: null});
  for (const c of partial.candidates) {
    assert.ok(c.days[1].placeIds.length > 0 && !c.days[2].placeIds.length, c.strategy);
    assert.equal(c.planning.lodging_days, 1, c.strategy);
  }
});
