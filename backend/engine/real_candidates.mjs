import {withTripConditions, withShelterPreference, hasShelterWeather} from './conditions.ts';
/** Real catalogue → the same shared-candidate contract as the demo, without inventing data. */
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {loadRuntimeInputs, availability, toEnginePlace, validateDay} from '../../scripts/validate_real_schedule.mjs';
import {buildConsensus} from './consensus.ts';
import {distanceWeightFor, groupTradeoffs, spendCapFor} from './inputs.ts';
import {withPlaceCatalog} from './places.ts';
import {MEAL_WINDOWS, isMeal} from './schedule.ts';
import {withRouting, conditionSummary, routingSummary, distKm} from './routing.ts';
import {defaultLiveCheck} from './live_check.mjs';
import {buildPool, choose, memberFits, REASON_TEXT} from './real_ai.mjs';

const STRATEGIES = ['average', 'least_misery', 'fairness'];
const LABELS = {average: '평균 만족', least_misery: '최소 불만', fairness: '공정성'};
const roundKm = n => Math.round(n * 100) / 100;

function datesFor(request) {
  const dates = [];
  for (let t = Date.parse(request.startDate + 'T00:00:00Z'); t <= Date.parse(request.endDate + 'T00:00:00Z'); t += 86400000) {
    dates.push(new Date(t).toISOString().slice(0, 10));
  }
  if (!dates.length || dates.length > 30 || !request.submissions?.length) throw Error('invalid saved trip');
  return dates;
}

const vetoesOf = request => new Set(request.submissions.flatMap(s => s.vetoes ?? (s.veto ? [s.veto] : [])));
const mustsOf = request => new Set(request.submissions.flatMap(s => s.musts ?? (s.must ? [s.must] : [])));
/**
 * 그룹이 함께 다닐 수 있는 시간. 구성원마다 시작 시각(dayStartMin, 없으면 09:00)과 활동 시간이 있으면
 * 가장 늦은 시작 ~ 가장 이른 끝이다. 겹치는 시간이 1시간도 안 되면 가장 늦은 시작부터 가장 짧은 활동 시간으로 본다.
 * 아무도 시작 시각을 보내지 않은 옛 입력은 예전처럼 09:00 시작 · 가장 짧은 활동 시간이고 day_start_min을 넣지 않는다.
 */
export function groupDay(submissions) {
  const shortest = Math.min(...submissions.map(s => s.activeMin));
  if (!submissions.some(s => Number.isInteger(s.dayStartMin))) return {start: DAY_START_MIN, active: shortest, explicit: false};
  const startOf = s => Number.isInteger(s.dayStartMin) ? s.dayStartMin : DAY_START_MIN;
  const start = Math.max(...submissions.map(startOf));
  const end = Math.min(...submissions.map(s => startOf(s) + s.activeMin));
  return {start, active: end - start >= 60 ? end - start : shortest, explicit: true};
}
/** 시작 시각을 보내지 않은 입력의 하루 시작 (validateDay와 같음) */
export const DAY_START_MIN = 9 * 60;
const limitsFor = request => {
  const day = groupDay(request.submissions);
  return {
    budget_krw: spendCapFor(Math.min(...request.submissions.map(s => s.budgetPerDay)), groupTradeoffs(request.submissions).spend),
    step_limit: Math.min(...request.submissions.map(s => s.stepLimit)),
    active_min: day.active,
    ...(day.explicit ? {day_start_min: day.start} : {}),
    krw_per_jpy: request.exchange_rate.krw_per_jpy,
  };
};
/**
 * 그날 밤 그룹의 숙소 좌표 (docs/lodging_walk.md). 구성원이 P6에서 지도 검색으로 고른 숙소(lodgings[night])만 쓴다.
 * 여러 명이 다른 곳을 골랐으면 그 좌표들의 가운데로 본다. 아무도 고르지 않았으면 null.
 */
// 구성원 숙소가 가운데에서 이 거리보다 멀리 떨어진 밤은 숙소 구간을 넣지 않는다.
// 오사카·교토처럼 따로 묵으면 가운데(이바라키 근처)는 아무도 묵지 않는 곳이라 걸음이 틀린다 (#92 혜인 리뷰)
export const LODGING_SPREAD_KM = 3;
export function groupLodging(submissions, night) {
  const points = submissions.map(s => s.lodgings?.[night])
    .filter(p => p && Number.isFinite(p.lat) && Number.isFinite(p.lng));
  if (!points.length) return null;
  const mean = key => points.reduce((sum, p) => sum + p[key], 0) / points.length;
  const center = {lat: mean('lat'), lng: mean('lng')};
  return points.every(p => distKm(p, center) <= LODGING_SPREAD_KM) ? center : null;
}
/** dates[d]의 숙소 구간: 아침에는 전날 밤 숙소에서 나서고, 저녁에는 그날 밤 숙소로 돌아간다.
 * 첫날 아침은 공항·역에서 오고 마지막 날 저녁은 체크아웃 뒤 공항·역으로 가는 경우가 많아 숙소 구간을 넣지 않는다
 * (첫날은 저녁 귀가만, 마지막 날은 아침 출발만. #92 혜인 리뷰) */
export function lodgingLegs(submissions, dayIndex) {
  const start = dayIndex > 0 ? groupLodging(submissions, dayIndex - 1) : null, end = groupLodging(submissions, dayIndex);
  return {...(start ? {stay_start: start} : {}), ...(end ? {stay_end: end} : {})};
}
const passed = (live, id, date) => live.verdicts.get(`${id}|${date}`)?.length === 0;

/** P3 목록에만 있는 그날 후보(listed)를 전략 순위로 줄 세운다.
 * 각자 P3에 담은 곳을 그 사람의 '고른 곳'으로 보고 같은 합의 점수(buildConsensus)를 쓴다.
 * 꼭 가기·1순위는 여기 없다(이미 앞에서 시도). 순위에서 빠진 곳은 원래 순서(여러 명이 담은 곳부터)로 뒤에 붙인다. */
export function rankListed(request, strategy, listed, eligible, picked) {
  const catalogue = eligible.filter(p => listed.includes(p.id));
  if (!catalogue.length) return [];
  const consensus = withPlaceCatalog(catalogue, () => buildConsensus({
    submissions: request.submissions.map(s => ({...s, picks: (s.longlist ?? []).filter(id => !picked.has(id)), must: null, musts: []})),
    nights: 0, strategy, allowPartial: false, slotsPerDay: catalogue.length,
  }));
  const ranked = [...consensus.core, ...consensus.excluded.filter(s => s.excluded === 'time' || s.excluded === 'budget')]
    .map(s => s.place.id).filter(id => listed.includes(id));
  const ids = new Set(catalogue.map(p => p.id));
  return [...new Set([...ranked, ...listed.filter(id => ids.has(id))])];
}

/**
 * 실제 장소 경로의 하루 자리 수 — 활동 시간 안에 들어갈 만큼 정한다.
 * 예전에는 속도만 보고 2~4곳(slotsPerDayFor)이라, 그룹에 '여유'가 한 명만 있어도 하루 2곳에서 끝나
 * 활동 시간을 10~19시로 넣어도 오후 1시쯤 일정이 끝났다(11/16 모의 실험).
 * 한 곳에 드는 시간(체류+이동)을 여유 120분 · 보통 75분 · 빡빡 60분(사이는 직선으로)으로 보고,
 * 그룹의 가장 짧은 활동 시간에 맞춰 하루 2~8곳(paceSlotsFor). 여기에 하루 최소 장소 수(minPlacesFor)를 하한으로 더한다. 3명·10~19시 시뮬레이션에서 여유는 오후 3~4시, 보통은 5시 전후에 끝난다.
 * 실제로 들어가는지는 그날 검사(validateDay: 활동 시간·예산·걷기·영업)가 다시 막는다.
 */
export function paceSlotsFor(pace, activeMin) {
  const t = Math.max(0, Math.min(1, pace));
  const minutesPerPlace = t <= 0.5 ? 120 + (75 - 120) * t * 2 : 75 + (60 - 75) * (t - 0.5) * 2;
  return Math.max(2, Math.min(8, Math.floor(activeMin / minutesPerPlace)));
}
/** 하루 자리 수 = 속도로 정한 수와 하루 최소 장소 수(minPlacesFor) 중 큰 쪽 */
export function realSlotsPerDay(pace, activeMin) {
  return Math.max(paceSlotsFor(pace, activeMin), minPlacesFor(activeMin));
}

/** 이만큼 이상 머무는 곳(USJ·수족관 등)은 '3시간에 2곳' 규칙에서 따로 센다 */
export const LONG_STAY_MIN = 180;
/** 끼니 창 하나당 후보 식당 수 상한. 실시간 확인이 후보 × 날짜라 묶어 둔다 */
export const MEAL_POOL_PER_WINDOW_MAX = 8;
/** 못 채운 끼니마다 구성원 장소를 넣을 때 남겨 두는 시간(분) */
const MEAL_RESERVE_MIN = 90;  // 식당 체류는 보통 60–90분
/** 하루 최소 장소 수의 상한. 실제로 들어가는지는 그날 검사(활동 시간·예산·걷기·영업)가 다시 막는다 */
const MIN_PLACES_CAP = 10;
/**
 * 하루 최소 장소 수 — 3시간마다 2곳 (11/25 실험 피드백: 하루 2곳뿐이라 일정이 너무 적었다).
 * 오래 머무는 곳(LONG_STAY_MIN 이상)은 한 곳으로 세고, 그 체류 시간을 뺀 나머지 활동 시간에 규칙을 적용한다.
 * @param longStays 그날 들어간 오래 머무는 곳들의 체류 시간(분)
 */
export function minPlacesFor(activeMin, longStays = []) {
  const rest = Math.max(0, activeMin - longStays.reduce((a, b) => a + b, 0));
  return Math.min(MIN_PLACES_CAP, longStays.length + Math.ceil(rest / 180 * 2));
}

/**
 * 활동 시간에 걸친 끼니 창. 하루는 dayStart(기본 09:00)에 시작한다(validateDay와 같음). 창과 1시간 이상 겹치면 그 끼니를 채운다.
 * 예: 09–18시 → 아침·점심·저녁, 09–15시 → 아침·점심, 10–19시 → 점심·저녁(아침 창과 0분).
 */
export function mealWindowsFor(activeMin, dayStart = DAY_START_MIN) {
  const end = dayStart + activeMin;
  return Object.entries(MEAL_WINDOWS)
    .filter(([, [from, to]]) => Math.min(end, to) - Math.max(dayStart, from) >= 60)
    .map(([name, window]) => ({name, window}));
}

/** 원래 고른 곳 하나당 시도할 교체 후보 지점 수. 실시간 확인(Google) 호출 수를 묶어 두기 위한 상한이다 */
export const BRANCH_CANDIDATE_LIMIT = 3;

/**
 * 지점 자동 배치 후보 (docs/branch_auto_placement.md 2장). 실시간 확인·경로 표와 일정 계산이 같은 목록을 쓴다.
 * 고른 곳마다: 같은 branch_group_id의 다른 지점 중 구성원이 직접 담지 않았고, 제외되지 않았고,
 * 누군가 제외한 브랜드가 아니며, 여행일 중 하루라도 운영 조건을 통과하는 지점을 최대 BRANCH_CANDIDATE_LIMIT곳.
 * 순서는 "구성원이 담은 다른 곳 중 가장 가까운 곳까지의 거리"가 짧은 순이다. 교체는 앞뒤 장소와의 이동을 줄이려는 것이라
 * 원래 지점이 아니라 같이 갈 장소들 근처의 지점을 남겨야 한다.
 * @returns {Map<string, string[]>} 고른 곳 → 후보 지점
 */
export function branchCandidates(dataset, profiles, dates, ids, vetoes) {
  const byId = new Map(dataset.places.map(r => [r.place.place_id, r]));
  const human = new Set(ids);
  const vetoedBrands = new Set([...vetoes].map(id => byId.get(id)?.place.brand_id).filter(Boolean));
  const members = new Map();
  for (const r of dataset.places) {
    const g = r.place.branch_group_id;
    if (g) members.set(g, [...(members.get(g) ?? []), r]);
  }
  const km = (a, b) => Math.hypot(a.latitude - b.latitude, (a.longitude - b.longitude) * Math.cos(a.latitude * Math.PI / 180));
  const out = new Map();
  for (const id of human) {
    const p = byId.get(id)?.place;
    if (!p?.branch_group_id || vetoes.has(id) || vetoedBrands.has(p.brand_id)) continue;
    // 같이 갈 다른 장소들(다른 교체 그룹). 없으면 원래 지점과의 거리로 줄 세운다
    // 다른 날 갈 장소도 섞여 있다(날짜 배정 전에 정하므로). 제외한 곳은 뺀다 (#74 재리뷰)
    const others = [...human].filter(x => !vetoes.has(x)).map(x => byId.get(x)?.place)
      .filter(o => o && o.branch_group_id !== p.branch_group_id);
    const score = r => others.length ? Math.min(...others.map(o => km(r.place, o))) : km(p, r.place);
    const list = members.get(p.branch_group_id)
      .filter(r => r.place.place_id !== id && !human.has(r.place.place_id) && !vetoes.has(r.place.place_id)
        && dates.some(date => availability(r, date, profiles, {allowShopping: true}).eligible_for_model))
      .sort((a, b) => score(a) - score(b) || a.place.place_id.localeCompare(b.place.place_id))
      .slice(0, BRANCH_CANDIDATE_LIMIT).map(r => r.place.place_id);
    if (list.length) out.set(id, list);
  }
  return out;
}

/** Call the existing strategy implementation separately for each date/strategy.
 * Only picked, date-eligible real places enter its registry, so neither consensus nor scheduling
 * can introduce a demo place or an unreviewed filler. Missing popularity is left missing.
 * listed: places someone put in their step-1 list (P3) without marking 꼭 가기. They are tried
 * after the picks to fill empty slots.
 * live: every place-date must pass the live check (live_check.mjs) before it can be placed.
 * ai: places nobody listed (real_ai.mjs), tried last and only for slots the members' places left empty.
 */
function calculatePrepared(request, dataset, profiles, dates, picked, listed = [], live, ai = null, mealPool = []) {
  // mealPool이 null이면 끼니 채우기를 끈다 (deps.mealFill === false)
  const byId = new Map(dataset.places.map(r => [r.place.place_id, r]));
  const vetoes = vetoesOf(request), musts = mustsOf(request);
  // 각 참여자의 1순위 꼭 가기(거부된 곳은 건너뛰고 다음 순위가 이어받음). inputs.ts의 mustRounds와 같은 규칙이다.
  // pace 자리 수가 이것을 잘라내지 않는다. 운영·예산·걷기·활동시간 검사는 그대로 적용한다.
  const firstMusts = new Set(request.submissions
    .map(s => (s.musts ?? (s.must ? [s.must] : [])).find(id => !vetoes.has(id)))
    .filter(Boolean));
  const tradeoffs = groupTradeoffs(request.submissions);
  const limits = limitsFor(request);
  // 활동 시간과 속도로 정한 하루 자리 수(realSlotsPerDay). 합의 단계가 아니라 검증을 통과한 장소 수에 적용한다.
  const slots = realSlotsPerDay(tradeoffs.pace, limits.active_min);
  const validationOptions = {allowShopping: true, candidateMetrics: true, distanceWeight: distanceWeightFor(tradeoffs.distance)};
  // All strategies and the early-substitution retry share the same day checks.
  // Keep order in the key: it can affect routing. This cache belongs to just this
  // calculation, so other requests, AI previews and shelter/plain passes cannot
  // reuse results under different limits, catalogues or routing conditions.
  const dayChecks = new Map();
  const stayLegs = new Map(dates.map((date, d) => [date, lodgingLegs(request.submissions, d)]));
  const stayOf = date => stayLegs.get(date) ?? {};
  // over: 끼니 몫을 남겨 두고 검사할 때 줄인 active_min·budget_krw. 키에 넣어 줄이지 않은 검사와 섞이지 않게 한다
  const checkDay = (date, ids, over = {}) => {
    const key = JSON.stringify([date, ids, over.active_min ?? null, over.budget_krw ?? null]);
    // 숙소 구간은 날짜로 정해지므로 키의 date에 함께 묶인다
    if (!dayChecks.has(key)) dayChecks.set(key, validateDay({...limits, ...over, ...stayOf(date), date, place_ids: ids}, dataset, profiles, validationOptions));
    return dayChecks.get(key);
  };
  const eligibleOn = (ids, date) => ids.filter(id => !vetoes.has(id)).flatMap(id => {
    const record = byId.get(id);
    const check = record && availability(record, date, profiles, {allowShopping: true});
    if (!check?.eligible_for_model || !passed(live, id, date)) return [];
    return [toEnginePlace(record, check, limits.krw_per_jpy)];
  });
  const eligibleByDate = dates.map(date => eligibleOn([...picked, ...listed], date));
  // 지점 자동 배치 (docs/branch_auto_placement.md). 같은 교체 그룹(branch_group_id)의 다른 지점만 후보다.
  // 누군가 제외한 브랜드로는 바꾸지 않는다. 구성원이 직접 담은 곳은 그 자체로 배치되므로 교체 후보로 쓰지 않는다.
  const human = new Set([...picked, ...listed]);
  const branches = branchCandidates(dataset, profiles, dates, [...picked, ...listed], vetoes);
  const siblingsOf = id => branches.get(id) ?? [];
  const siblingIds = [...new Set([...branches.values()].flat())];
  const siblingEligibleByDate = dates.map(date => new Set(eligibleOn(siblingIds, date).map(p => p.id)));
  const aiPicks = ai ? [...ai.picks, ...(ai.backup ?? [])] : [];
  const aiById = new Map(aiPicks.map((p, i) => [p.id, {...p, source: i < ai.picks.length ? ai.source : 'rule_added'}]));
  const aiEligibleByDate = dates.map(date => new Set(eligibleOn(aiPicks.map(p => p.id), date).map(p => p.id)));
  // 끼니 채우기 후보: 아무도 담지 않은 식당(실시간 확인을 통과한 곳만). 구성원이 담은 식당을 먼저 시도한다
  const mealEligibleByDate = dates.map(date => eligibleOn(mealPool ?? [], date).filter(isMeal));
  // 그 끼니 창 안에 들어가 식사할 수 있게 여는 곳 (창이 끝나기 30분 전까지 열고, 창이 시작하고 1시간 뒤까지 영업)
  const servesIn = (p, [from, to]) => (p.openingWindows ?? [[p.openFrom, p.openTo, p.lastEntry]])
    .some(([open, close, last]) => open <= to - 30 && close >= from + 60 && (last ?? close) >= from);
  const dayStart = limits.day_start_min ?? DAY_START_MIN;
  const meals = mealPool ? mealWindowsFor(limits.active_min, dayStart) : [];
  // 아침 끼니를 채우는 날은 고른 식당 중 아침에 열린 곳을 첫 일정으로 둔다
  if (meals.some(m => m.name === 'breakfast')) validationOptions.breakfast = true;
  // 활동이 일찍 끝나는 날은 점심·저녁 목표 시각을 끼니 창 안에서 당긴다 (예: 09–18시 → 저녁 17:00)
  if (meals.length) {
    const end = dayStart + limits.active_min;
    const at = (preferred, [from]) => Math.max(from, Math.min(preferred, end - 90));  // 식당 체류는 보통 90분
    validationOptions.mealAt = {lunch: at(12 * 60, MEAL_WINDOWS.lunch), dinner: at(18 * 60, MEAL_WINDOWS.dinner)};
  }
  const mealPlace = id => {
    const record = byId.get(id);
    return !!record && isMeal({category: record.place.category === '식사' ? 'food' : '', name: record.place.name_ko, mealRole: record.review.meal_role});
  };
  const mealMet = (t, window) => (t?.items ?? []).some(item => mealPlace(item.place_id)
    && item.start_min >= window[0] && item.start_min < window[1]);
  const longStays = t => (t?.items ?? []).filter(item => item.stay_min >= LONG_STAY_MIN).map(item => item.stay_min);
  // early: 원래 지점이 남은 날에 영업하더라도 휴무인 날 바로 다른 지점을 시도할 고른 곳들.
  // 먼저 early 없이(원래 지점을 기다림) 짜고, 그 결과 고른 곳이 빠지면 early로 한 번 더 짜서 더 많이 반영되는 쪽을 쓴다 (#74 재리뷰)
  const plan = (strategy, early) => {
    const scheduled = new Set();
    // 배치된 다른 지점 → {fromPlaceId: 원래 고른 곳, reasonCode, savedMin}
    const branchOf = new Map();
    // 빈 끼니 시간에 규칙으로 넣은 식당
    const mealFilled = new Set();
    // 공정성: 여행 전체에서 빈자리 채우기로 각 구성원이 받은 적합도 합. 찜 반영률이 같을 때 덜 받은 사람을 먼저 챙긴다
    const fillGain = request.submissions.map(() => 0);
    const fillReason = new Map();
    const placedNow = (id, accepted) => scheduled.has(id) || accepted.includes(id);
    // 같은 교체 그룹(branch_group_id)은 같은 곳으로 본다. 그룹의 어느 지점이든 이미 들어갔으면 반영된 것이고
    // 다시 넣지 않는다 — 두 사람이 같은 가게의 다른 지점을 골라도 한 번만 방문한다
    const groupOf = id => byId.get(id)?.place.branch_group_id ?? null;
    const scheduledGroups = new Set(), emptyAccepted = [];
    let indexedAccepted = null, acceptedIds, acceptedGroups;
    // accepted is an immutable snapshot: always replace it with a new array
    // after a successful day check. Do not push/splice it in place, because
    // this index is refreshed when the array identity changes.
    const covered = (id, accepted = emptyAccepted) => {
      if (indexedAccepted !== accepted) {
        indexedAccepted = accepted;
        acceptedIds = new Set(accepted);
        acceptedGroups = new Set(accepted.map(groupOf).filter(Boolean));
      }
      // Every substitution stays within its non-empty branch_group_id, so this
      // also covers branchOf.fromPlaceId without scanning the branch map.
      const group = groupOf(id);
      return scheduled.has(id) || acceptedIds.has(id)
        || (!!group && (scheduledGroups.has(group) || acceptedGroups.has(group)));
    };
    let estimatedCost = false;
    const days = dates.map((date, index) => {
      // 다른 지점으로 이미 반영된 곳(covered)은 다시 넣지 않는다 — 같은 가게를 두 번 방문하지 않게
      const catalogue = eligibleByDate[index].filter(p => !covered(p.id) && picked.has(p.id));
      // 남은 날짜에 고르게 나눈다. 첫날에 자리 수만큼 몰아 넣으면 장소가 적을 때 뒷날이 빈다.
      const remaining = new Set(eligibleByDate.slice(index).flat().map(p => p.id).filter(id => !covered(id)));
      const share = Math.min(slots, Math.max(1, Math.ceil(remaining.size / (dates.length - index))));
      // 전략에게 그날 후보 전체의 순서를 받는다. 자리 수(slotsPerDay)를 후보 수만큼 열어 두어
      // 앞 순위가 시간·예산 검사에서 떨어져도 다음 순위로 빈자리를 채울 수 있게 한다.
      const consensus = withPlaceCatalog(catalogue, () => buildConsensus({
        submissions: request.submissions, nights: 0, strategy, allowPartial: false,
        slotsPerDay: Math.max(1, catalogue.length),
      }));
      const ranked = [...consensus.core, ...consensus.excluded.filter(s => s.excluded === 'time' || s.excluded === 'budget')]
        .map(s => s.place.id);
      // 꼭 가기는 전략과 무관하게 먼저 시도한다. 검사(운영·예산·걷기·활동시간)는 우회하지 않는다.
      // P3 목록에만 있는 곳은 꼭 가기 뒤에, 같은 전략의 순위로 시도한다(누가 P3에 담았는지가 그 사람의 선호).
      // 꼭 가기가 모두 들어가는 작은 그룹에서도 세 후보가 달라질 여지가 여기서 생긴다 (이슈 #6 피드백 11/16).
      const fillers = rankListed(request, strategy, listed.filter(id => !covered(id)), eligibleByDate[index], picked);
      // 고른 곳이 오늘 운영 조건에 맞지 않고 남은 날에도 영업하지 않으면, 오늘 영업하는 같은 교체 그룹의 다른 지점을 대신 시도한다.
      // 남은 날에 영업하면 원래 지점을 기다린다. 기다렸는데 결국 못 넣으면 plan()을 early로 다시 돌려 휴무인 날 바로 대체한다.
      const eligibleToday = id => eligibleByDate[index].some(p => p.id === id);
      const eligibleLater = id => eligibleByDate.slice(index + 1).some(ps => ps.some(p => p.id === id));
      const substitute = new Map();  // 대신 넣을 지점 → 원래 고른 곳
      const substituteFor = ids => ids.flatMap(id => {
        if (vetoes.has(id) || covered(id) || eligibleToday(id) || (!early.has(id) && eligibleLater(id))) return [];
        const sib = siblingsOf(id).find(x => siblingEligibleByDate[index].has(x) && !scheduled.has(x) && !substitute.has(x));
        if (!sib) return [];
        substitute.set(sib, id);
        return [sib];
      });
      const mustSubs = substituteFor([...musts]);
      const pickSubs = substituteFor([...picked].filter(id => !musts.has(id)));
      const listedSubs = substituteFor(listed);
      const queue = [...ranked.filter(id => musts.has(id)), ...mustSubs, ...ranked.filter(id => !musts.has(id)), ...pickSubs, ...fillers, ...listedSubs];
      let accepted = [], trial = null;
      // reserve: 아직 못 채운 끼니마다 식사 시간(MEAL_RESERVE_MIN)을 활동 시간에서 남겨 두고 검사한다.
      // 구성원 장소가 하루를 다 채워 식당이 못 들어가는 것을 막는다. 1순위 꼭 가기는 남겨 두지 않는다
      const reserved = () => meals.filter(({window}) => !mealMet(trial, window)).length * MEAL_RESERVE_MIN;
      // 예산도 같다: 못 채운 끼니마다 그날 갈 수 있는 가장 싼 식당 값만큼 남겨 둔다 (11/25 화면 확인: 점심이 비싸 저녁이 예산 초과로 빠졌다)
      const mealOptions = [...eligibleByDate[index].filter(isMeal), ...mealEligibleByDate[index]];
      const cheapest = window => Math.min(Infinity, ...mealOptions.filter(p => servesIn(p, window)).map(p => p.cost));
      const budgetFor = later => later.reduce((sum, {window}) => sum + (Number.isFinite(cheapest(window)) ? cheapest(window) : 0), 0);
      const spent = () => trial?.totals.selected_admission_and_menu_krw ?? 0;
      // 이미 채운 끼니 시간대를 그대로 두는 결과인가
      const keepsMeals = next => meals.every(({window}) => !mealMet(trial, window) || mealMet(next, window));
      const tryAdd = (id, reserve = false) => {
        if (covered(substitute.get(id) ?? id, accepted) || covered(id, accepted)) return;
        const over = reserve ? {
          active_min: Math.max(0, limits.active_min - reserved()),
          budget_krw: Math.max(0, limits.budget_krw - budgetFor(meals.filter(({window}) => !mealMet(trial, window)))),
        } : {};
        const next = checkDay(date, [...accepted, id], over);
        // Must-places do not bypass date, cost, last-entry, walking or active-time checks.
        // 끼니로 채운 시간대를 밀어내는 곳은 받지 않는다
        if (next.passed_model_checks && keepsMeals(next)) {
          trial = next;
          accepted = next.items.map(item => item.place_id);
        }
      };
      // least_misery는 날짜마다 따로 계산하면 어제까지 누가 손해 봤는지 모른다.
      // 그래서 여행 전체(앞 날짜 + 오늘 통과분)에서 찜이 가장 덜 반영된 멤버의 찜을 먼저 시도한다.
      const keptRate = m => m.picks.filter(id => covered(id, accepted) || [...substitute].some(([sub, o]) => o === id && accepted.includes(sub))).length / Math.max(1, m.picks.length);
      // 1) 1순위 꼭 가기는 자리 수와 상관없이 먼저 시도한다 (기존 consensus의 '전원 1순위는 코어' 정책과 같음).
      const isFirst = id => firstMusts.has(id) || firstMusts.has(substitute.get(id));
      for (const id of queue.filter(isFirst)) tryAdd(id);
      queue.splice(0, queue.length, ...queue.filter(id => !isFirst(id)));
      // 2) 나머지는 pace 자리 수와 고르게 나눈 몫(share)까지만 채운다. 이미 채운 끼니를 밀어내는 곳은 받지 않는다.
      const placed = () => accepted.filter(id => !mealFilled.has(id)).length;
      while (queue.length && placed() < share) {
        let i = 0;
        if (strategy === 'least_misery' && !musts.has(substitute.get(queue[0]) ?? queue[0])) {
          const rates = request.submissions.map(keptRate);
          const low = Math.min(...rates);
          const worst = request.submissions.filter((_, k) => rates[k] === low);
          i = Math.max(0, queue.findIndex(id => worst.some(m => m.picks.includes(substitute.get(id) ?? id))));
        }
        tryAdd(queue.splice(i, 1)[0], true);
      }
      // 3) 끼니: 활동 시간에 걸친 아침(8–10시)·점심(11–14시)·저녁(17–20시)마다 식당 하나.
      //    아직 그 시간대에 식당이 없으면 구성원이 담은 식당 → 아무도 담지 않은 식당(가까운 순) 순서로 넣어 본다.
      //    넣은 뒤에도 그 시간대에 식당이 와야 받아들인다. 검사(운영·예산·걷기·활동시간)는 우회하지 않는다.
      const near = id => {
        const p = byId.get(id)?.place;
        const here = accepted.map(x => byId.get(x)?.place).filter(Boolean);
        if (!p || !here.length) return 0;
        return Math.min(...here.map(o => Math.hypot(o.latitude - p.latitude, o.longitude - p.longitude)));
      };
      //    뒤에 남은 끼니에 쓸 최소 금액(그 창의 가장 싼 식당 값)을 남기는 식당 중에서 가까운 곳을 먼저 고른다.
      //    그런 곳이 없으면 비싼 곳도 시도한다(뒤 끼니를 못 채울 수 있다)
      meals.forEach(({window}, w) => {
        if (mealMet(trial, window)) return;
        const later = meals.slice(w + 1).filter(m => !mealMet(trial, m.window));
        const room = limits.budget_krw - spent() - budgetFor(later);
        const costOf = new Map(mealOptions.map(p => [p.id, p.cost]));
        const member = eligibleByDate[index].filter(p => isMeal(p) && servesIn(p, window) && !covered(p.id, accepted)).map(p => p.id);
        const ruled = mealEligibleByDate[index].filter(p => servesIn(p, window)).map(p => p.id)
          .filter(id => !scheduled.has(id) && !accepted.includes(id) && !mealFilled.has(id) && !covered(id, accepted))
          .sort((a, b) => near(a) - near(b));
        const affordable = id => (costOf.get(id) ?? 0) <= room;
        const order = [...member.filter(affordable), ...ruled.filter(affordable), ...member.filter(id => !affordable(id)), ...ruled.filter(id => !affordable(id))];
        for (const id of order.slice(0, 8)) {
          const next = checkDay(date, [...accepted, id]);
          if (!next.passed_model_checks || !mealMet(next, window) || !keepsMeals(next)) continue;
          trial = next;
          accepted = next.items.map(item => item.place_id);
          if (!human.has(id)) mealFilled.add(id);
          break;
        }
      });
      // 4) 하루 최소 장소 수(3시간마다 2곳, 오래 머무는 곳 제외)와 pace 자리 수 중 큰 쪽까지,
      //    구성원 장소로 다 못 채운 날만 아무도 담지 않은 AI 후보로 남은 자리를 채운다.
      //    채우는 순서는 전략마다 다르다 (11/25 피드백: 구성원 장소가 다 들어가면 A·B·C가 같았다).
      //    평균 만족: AI(또는 규칙)가 그룹 취향으로 고른 순서 그대로. 최소 불만: 가장 덜 맞는 사람의 적합도가 높은 곳부터.
      //    공정성: 지금까지 찜이 가장 덜 반영된 사람의 적합도가 높은 곳부터(한 곳 넣을 때마다 다시 고른다).
      const target = () => Math.max(paceSlotsFor(tradeoffs.pace, limits.active_min), minPlacesFor(limits.active_min, longStays(trial)));
      const fillOrder = aiPicks.map(p => p.id)
        .filter((id, i, all) => all.indexOf(id) === i && !scheduled.has(id) && aiEligibleByDate[index].has(id));
      const fitOf = id => ai?.fits?.get(id) ?? request.submissions.map(() => 0);
      // 최소 불만은 누군가에게 맞지 않는 곳(적합도 0.2 미만)은 채우지 않는다
      const nextFill = () => {
        const open = fillOrder.filter(id => !accepted.includes(id) && !tried.has(id)
          && (strategy !== 'least_misery' || Math.min(...fitOf(id)) >= 0.2));
        if (!open.length || strategy === 'average') return open[0];
        const rank = new Map(open.map((id, i) => [id, i]));
        let score;
        if (strategy === 'least_misery') score = id => Math.min(...fitOf(id));
        else {
          // 덜 반영된 사람부터 차례로: 그 사람에게 맞는 곳(0.2 이상)이 남아 있으면 그중 가장 맞는 곳, 없으면 다음 사람
          const rates = request.submissions.map(keptRate);
          const order = rates.map((r, k) => k).sort((a, b) => rates[a] - rates[b] || fillGain[a] - fillGain[b] || a - b);
          const k = order.find(m => open.some(id => fitOf(id)[m] >= 0.2));
          fairFor = k ?? null;
          if (k === undefined) return open[0];
          score = id => fitOf(id)[k];
        }
        return [...open].sort((a, b) => score(b) - score(a) || rank.get(a) - rank.get(b))[0];
      };
      const tried = new Set();
      let fairFor = null;
      for (let id = nextFill(); id && accepted.length < target(); id = nextFill()) {
        tried.add(id);
        tryAdd(id);
        if (!accepted.includes(id)) continue;
        fitOf(id).forEach((f, k) => { fillGain[k] += f; });
        // 공정성이 한 사람의 취향으로 고른 곳은 그 근거를 쓴다 (누구인지는 밝히지 않는다)
        if (strategy === 'fairness' && fairFor !== null && fitOf(id)[fairFor] >= 0.2
          && aiById.get(id)?.reasonCode !== 'similar_to_must') fillReason.set(id, 'member_taste');
      }
      for (const [sub, origin] of substitute) {
        if (accepted.includes(sub)) branchOf.set(sub, {fromPlaceId: origin, reasonCode: 'original_unavailable', savedMin: null});
      }
      // 5) 지점 자동 배치: 배치된 구성원 장소마다 같은 교체 그룹의 다른 지점으로 바꿔 보고,
      //    그날 검사(운영·예산·걷기·활동시간)를 모두 통과하면서 이동 시간이 1분 이상 줄어드는 지점 중 가장 짧은 곳을 고른다.
      //    줄지 않거나 같으면 원래 지점을 유지한다. AI·규칙이 추가한 곳은 바꾸지 않는다.
      const moveMin = t => t.items.reduce((total, item) => total + item.move_min, 0);
      for (const id of [...accepted]) {
        if (!accepted.includes(id) || !(human.has(id) || branchOf.has(id))) continue;
        const origin = branchOf.get(id)?.fromPlaceId ?? id;
        const group = groupOf(origin);
        // 같은 그룹을 다른 구성원도 골랐으면 그 지점도 비교한다. 구성원이 고른 지점이 이동을 1분이라도 줄이면
        // 아무도 고르지 않은 지점보다 먼저 쓰고, branch 표시 없이 그 사람의 선택으로 둔다 (#74 재리뷰)
        const memberBranches = group ? [...human].filter(x => x !== id && x !== origin && groupOf(x) === group
          && !vetoes.has(x) && eligibleByDate[index].some(p => p.id === x)) : [];
        const tryBranch = (list, eligible) => {
          let best = null;
          for (const sib of list) {
            if (sib === id || !eligible(sib) || scheduled.has(sib) || accepted.includes(sib)) continue;
            const next = checkDay(date, accepted.map(x => x === id ? sib : x));
            if (!next.passed_model_checks || next.items.length !== accepted.length || !keepsMeals(next)) continue;
            if (!best || moveMin(next) < moveMin(best.trial)) best = {sib, trial: next};
          }
          return best && moveMin(best.trial) <= moveMin(trial) - 1 ? best : null;
        };
        const member = tryBranch(memberBranches, () => true);
        const best = member ?? tryBranch(siblingsOf(origin), sib => siblingEligibleByDate[index].has(sib));
        if (best) {
          const saved = moveMin(trial) - moveMin(best.trial);
          const before = branchOf.get(id);
          branchOf.delete(id);
          if (!member) branchOf.set(best.sib, before?.reasonCode === 'original_unavailable' ? before
            : {fromPlaceId: origin, reasonCode: 'shorter_route', savedMin: Math.round(saved)});
          trial = best.trial;
          accepted = trial.items.map(item => item.place_id);
        }
      }
      // 지점 교체 뒤에는 끼니로 넣은 식당이 빠졌을 수 있다
      for (const id of [...mealFilled]) if (!accepted.includes(id) && !scheduled.has(id)) mealFilled.delete(id);
      accepted.forEach(id => {
        scheduled.add(id);
        const group = groupOf(id);
        if (group) scheduledGroups.add(group);
      });
      estimatedCost ||= (trial?.items ?? []).some(item => item.cost_status === "estimate");
      return {date, placeIds: accepted, items: (trial?.items ?? []).map(item => {
        const costNote = (item.cost_status === 'not_applicable_shopping' ? ' 쇼핑 구매액은 비용 합계에서 제외됩니다.' : '')
          + (item.cost_status === 'estimate' ? ' 비용은 공식 자료의 기준 금액을 이용한 추정입니다.' : '');
        const branch = branchOf.get(item.place_id);
        if (branch) return {
          placeId: item.place_id, aiAdded: false, filled: false, source: 'selected',
          reasonCode: picked.has(branch.fromPlaceId) ? 'reviewed_date_and_limits' : 'listed_reviewed_date_and_limits',
          reason: (picked.has(branch.fromPlaceId) ? '선택 장소' : '모두가 찾아온 곳')
            + '와 같은 브랜드의 다른 지점으로, 방문일 운영 조건, 실시간 영업 확인과 일일 한도 검사 통과.' + costNote,
          startMin: item.start_min, endMin: item.end_min, branch,
        };
        if (mealFilled.has(item.place_id)) return {
          placeId: item.place_id, aiAdded: false, filled: true, source: 'meal_fill', reasonCode: 'meal_slot',
          reason: '일정의 빈 끼니 시간(아침 8–10시·점심 11–14시·저녁 17–20시)에 규칙으로 추가한 식당입니다.'
            + ' 방문일 운영 조건, 실시간 영업 확인과 일일 한도 검사 통과.' + costNote,
          startMin: item.start_min, endMin: item.end_min,
        };
        const added = aiById.get(item.place_id);
        if (added && !picked.has(item.place_id) && !listed.includes(item.place_id)) return {
          placeId: item.place_id, aiAdded: true, filled: false, source: added.source, reasonCode: fillReason.get(item.place_id) ?? added.reasonCode,
          reason: REASON_TEXT[fillReason.get(item.place_id) ?? added.reasonCode] + ' 방문일 운영 조건, 실시간 영업 확인과 일일 한도 검사 통과.' + costNote,
          startMin: item.start_min, endMin: item.end_min,
        };
        return {
          placeId: item.place_id, aiAdded: false, filled: false, source: 'selected',
          reasonCode: picked.has(item.place_id) ? 'reviewed_date_and_limits' : 'listed_reviewed_date_and_limits',
          reason: (picked.has(item.place_id) ? '선택 장소' : '모두가 찾아온 곳')
            + ' 중 방문일 운영 조건, 실시간 영업 확인과 일일 한도 검사 통과.' + costNote,
          startMin: item.start_min, endMin: item.end_min,
        };
      }), metrics: {
        walkSteps: trial?.totals.estimated_steps ?? 0,
        costKrw: trial?.totals.selected_admission_and_menu_krw ?? 0,
        totalKm: roundKm(trial?.totals.estimated_total_km ?? 0),
      }};
    });
    // 끼니로 넣은 식당만 있는 일정은 만들지 않는다 — 구성원·AI 장소가 하나도 못 들어가면 실패다
    if (![...scheduled].some(id => !mealFilled.has(id))) throw Error('NO_SCHEDULABLE_REAL_CANDIDATE');
    const aiAdded = [...scheduled].filter(id => !picked.has(id) && !listed.includes(id) && !branchOf.has(id) && !mealFilled.has(id)).length;
    // 같은 교체 그룹의 다른 지점이 들어갔으면 고른 곳이 반영된 것으로 본다
    const unplaced = [...picked].filter(id => !vetoes.has(id) && !covered(id));
    const omitted = unplaced.length;
    const conflicts = [...musts].filter(id => vetoes.has(id)).length;
    const missingMust = [...musts].some(id => !vetoes.has(id) && !covered(id));
    const emptyDays = days.filter(day => !day.placeIds.length).length;
    // 숙소 구간을 실제로 넣은 날: 장소가 배치되고 그날 숙소 구간이 있는 날만 센다. 빈 날은 숙소 이동도 없다 (#92 재리뷰)
    const lodgingDays = days.filter(day => day.placeIds.length && Object.keys(stayOf(day.date)).length).length;
    // Explain whether each omitted choice could extend the final schedule on any date.
    // Keep only reasons shared across all dates, never private IDs or member conditions.
    const exclusionReasons = {};
    for (const id of unplaced) {
      const attempts = days.map(day => {
        const record = byId.get(id);
        if (!record) return ['unknown_place'];
        const check = availability(record, day.date, profiles, {allowShopping: true});
        if (!check.eligible_for_model) return check.reasons;
        if (!passed(live, id, day.date)) return live.verdicts.get(`${id}|${day.date}`) ?? ['live_lookup_failed'];
        const trial = checkDay(day.date, [...day.placeIds, id]);
        return trial.passed_model_checks ? ['strategy_selection_or_capacity'] : [...new Set(trial.violations.map(v => v.code))];
      });
      const common = attempts[0].filter(code => attempts.every(reasons => reasons.includes(code)));
      for (const code of common.length ? common : ['date_conditions_vary']) exclusionReasons[code] = (exclusionReasons[code] ?? 0) + 1;
    }
    const planning = {
      status: omitted || missingMust || conflicts || emptyDays ? 'needs_review' : 'model_checks_passed',
      schedule_ready: false, exchange_rate: request.exchange_rate, catalog_count: dataset.places.length,
      scheduled_count: scheduled.size, unplaced_count: omitted, must_satisfied: !missingMust && !conflicts,
      has_must: musts.size > 0,
      must_veto_conflict_count: conflicts, empty_day_count: emptyDays,
      reason_aggregation: 'common_across_dates', exclusion_reason_counts: exclusionReasons,
      live_check: {source: live.source, checked_on: live.checked_on, failed_place_count: live.failedPlaces,
        fetched_count: live.fetched, reused_count: live.reused},
      ai_fill: {source: ai ? ai.source : 'off', added_count: aiAdded},
      // 숙소 구간을 걸음 수·총 이동에 넣은 날 수 (docs/lodging_walk.md). 화면 안내가 실제 적용 여부를 따른다
      lodging_days: lodgingDays,
      meal_fill: {windows: meals.map(m => m.name), added_count: days.reduce((n, day) => n + day.items.filter(item => item.filled).length, 0)},
    };
    const mean = key => days.reduce((total, day) => total + day.metrics[key], 0) / days.length;
    // 요약의 구간 수(OSRM/추정)와 날씨 안내에 숙소 구간도 넣는다. 걸음 수에 넣은 구간과 같은 범위다 (#92 혜인 리뷰)
    const lodgingStop = (point, label) => point ? [{id: 'lodging:' + label, name: '숙소', lat: point.lat, lng: point.lng, bagLoad: 0}] : [];
    const routes = days.map(day => {
      const places = day.placeIds.map(id => {
        const r = byId.get(id), p = r.place;
        return {id, lat: p.latitude, lng: p.longitude, bagLoad: p.bag_load/2, buildingId: r.review.building_id ?? r.review.within?.building_id};
      });
      if (!places.length) return places;
      const {stay_start, stay_end} = stayOf(day.date);
      return [...lodgingStop(stay_start, 'stay_start'), ...places, ...lodgingStop(stay_end, 'stay_end')];
    });
    return {strategy, days, planning, metrics: {
      walkStepsPerDay: Math.round(mean('walkSteps')), costKrwPerDay: Math.round(mean('costKrw')), totalKmPerDay: roundKm(mean('totalKm')),
    }, explanationSource: 'rules', summary: `${LABELS[strategy]} 전략으로 실제 장소 ${scheduled.size}곳을 배치한 초안입니다.`
      + (aiAdded ? ` 그중 ${aiAdded}곳은 아무도 담지 않았지만 그룹의 취향·예산·체력에 맞춰 ${ai.source === 'ai_added' ? 'AI가' : '규칙이'} 추가했습니다.` : '')
      + (omitted ? ` 운영·일일 한도·전략 선택 조건으로 ${omitted}곳은 미배치했습니다.` : '')
      + (conflicts ? ` 꼭 가기와 거부 조건이 충돌한 장소가 ${conflicts}곳 있어 거부 조건을 우선 적용했습니다.` : '')
      + (missingMust ? ' 꼭 가는 장소 조건이 충족되지 않았습니다.' : '')
      + (emptyDays ? ` 일정이 비어 있는 날짜가 ${emptyDays}일입니다.` : '')
      + (estimatedCost ? ' 비용에는 공식 자료 기준 추정이 포함됩니다. 쇼핑·교통·숙박은 제외합니다.'
        : ' 비용은 확인된 입장권·대표 메뉴만 포함하며 쇼핑·교통·숙박은 제외합니다.')
      + (lodgingDays
        ? ` 걸음 수는 장소 사이 이동과 숙소를 오가는 길(지도에서 고른 숙소, ${lodgingDays}일. 첫날은 숙소로 돌아가는 길만, 마지막 날은 숙소에서 나서는 길만)을 계산한 추정이며 장소 안 이동은 포함하지 않습니다.`
        : ' 걸음 수는 장소 사이 이동만 계산한 추정이며 숙소를 오가는 길과 장소 안 이동은 포함하지 않습니다.')
      + ` 환율: 1엔=${request.exchange_rate.krw_per_jpy}원 (${request.exchange_rate.as_of ?? '기준일 미지정'}).`
      + ` 모든 장소는 ${live.source === 'google_places' ? `Google 지도 영업 정보(${live.checked_on} 조회)` : '실시간 영업 확인'}로 폐업·휴무·영업시간 변경이 없는지 확인한 뒤 넣었습니다.`
      + (live.failedPlaces ? ` 실시간 확인을 통과하지 못한 ${live.failedPlaces}곳은 넣지 않았습니다.` : '')
      + (mealFilled.size ? ` 빈 끼니 시간(아침 8–10시·점심 11–14시·저녁 17–20시)에 식당 ${mealFilled.size}곳을 규칙으로 추가했습니다.` : '')
      + ' AI 설명 문장은 사용하지 않았습니다.' + routingSummary(routes) + conditionSummary(days.map((d,i)=>({date:d.date,points:routes[i]})))};
  };
  const branchable = new Set([...picked].filter(id => siblingsOf(id).length));
  const candidates = STRATEGIES.map(strategy => {
    const attempt = early => {
      try { return plan(strategy, early); } catch (error) {
        if (error.message !== 'NO_SCHEDULABLE_REAL_CANDIDATE' || !branchable.size) throw error;
        return null;
      }
    };
    const waited = attempt(new Set());
    if (waited && (!branchable.size || (waited.planning.must_satisfied && !waited.planning.unplaced_count))) return waited;
    // 다시 짤 때는 기다린 결과에서 실제로 빠진 곳만 휴무일에 대체한다. 기다려서 원래 지점으로 들어간 다른 곳까지
    // 형제 지점으로 바뀌지 않게 (#74 재리뷰 2차)
    const placedIn = c => {
      const items = c.days.flatMap(d => d.items);
      const groups = new Set(items.map(i => byId.get(i.placeId)?.place.branch_group_id).filter(Boolean));
      return id => items.some(i => i.placeId === id || i.branch?.fromPlaceId === id)
        || groups.has(byId.get(id)?.place.branch_group_id);
    };
    const inWaited = waited ? placedIn(waited) : () => false;
    // 여행 내내 운영 조건을 통과하는 곳은 어느 날에도 형제 지점으로 대체되지 않으므로(substituteFor의 eligibleToday) 넘기지 않는다.
    // 예산·시간으로만 빠진 곳 때문에 같은 결과를 한 번 더 계획하지 않게 (#74 재리뷰 3차)
    const closedSomeDay = id => eligibleByDate.some(ps => !ps.some(p => p.id === id));
    const missed = new Set([...branchable].filter(id => !inWaited(id) && closedSomeDay(id)));
    if (waited && !missed.size) return waited;
    const early = attempt(missed);
    if (!early) return waited ?? plan(strategy, new Set());  // 둘 다 못 짜면 원래 오류를 그대로 낸다
    if (!waited) return early;
    const better = (!waited.planning.must_satisfied && early.planning.must_satisfied)
      || (early.planning.must_satisfied === waited.planning.must_satisfied && early.planning.unplaced_count < waited.planning.unplaced_count);
    return better ? early : waited;
  });
  return {candidates};
}

/** Live-check request for every reviewed-eligible place-date of the given IDs. */
function liveRequests(ids, dates, byId, profiles) {
  return ids.flatMap(id => dates.flatMap(date => {
    const record = byId.get(id);
    const check = record && availability(record, date, profiles, {allowShopping: true});
    // 점심·저녁처럼 나뉜 영업은 구간을 그대로 넘긴다. 전체 범위(window)로 대조하면 정상 휴게시간을 변경으로 본다
    return check?.eligible_for_model ? [{record, date, windows: check.windows ?? [check.window]}] : [];
  }));
}

/** deps.liveCheck: (requests) → {verdicts, source, checked_on}; default Google (live_check.mjs).
 * deps.choose: AI chooser (real_ai.mjs); null turns the AI fill off.
 * deps.mealFill: false turns the meal-window fill off (tests of unrelated placement rules).
 */
export async function calculateRealCandidates(request, dataset, profiles, routingOptions = {}, deps = {}) {
  const liveCheck = deps.liveCheck ?? defaultLiveCheck();
  const chooser = deps.choose === undefined ? choose : deps.choose;
  const dates = datesFor(request);
  const picked = new Set(request.submissions.flatMap(s => s.picks));
  // 각자 1차 목록에 담은 곳. 여러 명이 담은 곳부터 (같으면 처음 담긴 순서)
  const votes = new Map();
  request.submissions.forEach(s => (s.longlist ?? []).forEach(id => { if (!picked.has(id)) votes.set(id, (votes.get(id) ?? 0) + 1); }));
  const listed = [...votes.keys()].sort((a, b) => votes.get(b) - votes.get(a));
  const byId = new Map(dataset.places.map(r => [r.place.place_id, r]));
  const vetoes = vetoesOf(request);
  const human = [...picked, ...listed].filter(id => !vetoes.has(id));
  // 지점 자동 배치 후보: 구성원 장소와 같은 교체 그룹의 다른 지점. 실시간 확인과 경로 표에 함께 넣는다
  // calculatePrepared와 같은 함수로 계산한다. 제외 브랜드는 빼고, 고른 곳마다 가까운 후보 최대 BRANCH_CANDIDATE_LIMIT곳만
  const siblings = [...new Set([...branchCandidates(dataset, profiles, dates, [...picked, ...listed], vetoes).values()].flat())];
  // 1) 구성원의 장소부터 실시간 확인한다. 확인 결과로 '꼭 가기인데 못 넣는 곳'을 알아야 비슷한 곳을 찾는다
  const live = await liveCheck(liveRequests([...human, ...siblings], dates, byId, profiles));
  let pool = [];
  // 빈자리 후보의 구성원별 적합도. 전략마다 채우는 순서를 정하는 데만 쓰고 모델에는 보내지 않는다
  const fitsById = new Map();
  if (chooser) {
    const limits = limitsFor(request);
    const usable = id => dates.some(date => passed(live, id, date) && availability(byId.get(id), date, profiles, {allowShopping: true}).eligible_for_model);
    const missedMusts = [...mustsOf(request)].filter(id => !vetoes.has(id) && byId.has(id) && !usable(id)).map(id => byId.get(id));
    // 구성원 장소와 같은 교체 그룹의 지점은 상한(3곳)과 상관없이 모두 AI 후보에서 뺀다. 상한 밖 지점을 AI가 넣으면
    // 그룹 단위 반영 때문에 꼭 가기가 branch 표시 없이 '반영'으로 세어진다 (#74 재리뷰)
    const humanGroups = new Set(human.map(id => byId.get(id)?.place.branch_group_id).filter(Boolean));
    const sameGroup = dataset.places.filter(r => humanGroups.has(r.place.branch_group_id)).map(r => r.place.place_id);
    const taken = new Set([...human, ...vetoes, ...siblings, ...sameGroup]);
    // 끼니 채우기가 켜져 있으면 식당(식사 역할)은 끼니 규칙이 맡는다. AI 빈자리 후보에 넣으면 끼니 후보에서 빠져
    // (같은 체인 지점까지) 저녁 식당이 모자랐다(11/25). 간식·포장은 그대로 후보로 둔다
    const mealOwned = r => deps.mealFill !== false && mealWindowsFor(limits.active_min, limits.day_start_min).length > 0
      && isMeal({category: r.place.category === '식사' ? 'food' : '', name: r.place.name_ko, mealRole: r.review.meal_role});
    const candidates = dataset.places.filter(r => !taken.has(r.place.place_id) && !mealOwned(r)).flatMap(record => {
      const date = dates.find(d => availability(record, d, profiles, {allowShopping: true}).eligible_for_model);
      if (!date) return [];
      return [{record, costKrw: toEnginePlace(record, availability(record, date, profiles, {allowShopping: true}), limits.krw_per_jpy).cost}];
    });
    // 빈자리 후보 수: 여행 전체 자리(날짜 × 하루 자리 수)만큼, 10~20곳. 실시간 확인은 후보 × 날짜라 상한을 20으로 둔다
    // (3일·보통 기준 그룹당 실시간 확인 69 → 90건. 30곳이면 92건인데 종료 시각은 같았다). 예전에는 여행 길이와 상관없이 10곳이라
    // 3일 여행에서 날짜·검사로 걸러지면 빈자리를 다 채우지 못해 오후 4~5시에 일정이 끝났다(11/16 모의 실험)
    const size = Math.min(20, Math.max(10, dates.length * realSlotsPerDay(groupTradeoffs(request.submissions).pace, limits.active_min)));
    const draft = buildPool({candidates, submissions: request.submissions, byId, missedMusts, budgetKrw: limits.budget_krw, size});
    // 2) AI 후보도 실시간 확인을 통과한 곳만 모델에 보여 준다
    const poolLive = await liveCheck(liveRequests(draft.map(c => c.id), dates, byId, profiles));
    poolLive.verdicts.forEach((v, k) => live.verdicts.set(k, v));
    live.fetched += poolLive.fetched; live.reused += poolLive.reused;
    pool = draft.filter(c => dates.some(date => passed(live, c.id, date)));
    const costOf = new Map(candidates.map(c => [c.record.place.place_id, c]));
    for (const c of pool) {
      const {record, costKrw} = costOf.get(c.id);
      fitsById.set(c.id, memberFits(record, costKrw, request.submissions, byId, missedMusts));
    }
  }
  // 끼니 채우기 후보: 아무도 담지 않은 식당 중 여행일에 운영하는 곳을 구성원 장소에 가까운 순으로, 끼니 창마다 따로 고른다.
  // 구성원 장소·제외·교체 후보·AI 후보와 같은 교체 그룹은 뺀다. AI가 꺼져 있어도 규칙으로 채운다.
  let mealPool = deps.mealFill === false ? null : [];
  if (mealPool && mealWindowsFor(limitsFor(request).active_min, limitsFor(request).day_start_min).length) {
    const vetoedBrands = new Set([...vetoes].map(id => byId.get(id)?.place.brand_id).filter(Boolean));
    const taken = new Set([...human, ...vetoes, ...siblings, ...pool.map(c => c.id)]);
    const takenGroups = new Set([...taken].map(id => byId.get(id)?.place.branch_group_id).filter(Boolean));
    const anchors = human.map(id => byId.get(id)?.place).filter(Boolean);
    const near = p => anchors.length ? Math.min(...anchors.map(o => Math.hypot(o.latitude - p.latitude, o.longitude - p.longitude))) : 0;
    let draft = dataset.places.filter(r => {
      const p = r.place;
      return !taken.has(p.place_id) && !takenGroups.has(p.branch_group_id) && !vetoedBrands.has(p.brand_id)
        && isMeal({category: p.category === '식사' ? 'food' : '', name: p.name_ko, mealRole: r.review.meal_role})
        && dates.some(date => availability(r, date, profiles, {allowShopping: true}).eligible_for_model);
    }).sort((a, b) => near(a.place) - near(b.place) || a.place.place_id.localeCompare(b.place.place_id))
      ;
    // 끼니 창마다 따로, 그 창에 식사할 수 있게 여는 가까운 식당을 (여행 일수 + 2)곳씩 담는다.
    // 예전에는 가까운 10곳을 한 번에 뽑아 점심만 하는 곳이 섞이면 저녁 후보가 1~3곳뿐이었고, 날마다 다른 식당을 쓰니 금방 바닥났다.
    // 아침(8–10시)에 여는 곳은 카탈로그 전체에 몇 곳뿐이라 가까운 순만으로는 안 들어온다
    const serves = (r, [from, to]) => dates.some(date => {
      const check = availability(r, date, profiles, {allowShopping: true});
      return check.eligible_for_model && check.windows.some(([open, close, last]) => open <= to - 30 && close >= from + 60 && last >= from);
    });
    const perWindow = Math.min(MEAL_POOL_PER_WINDOW_MAX, dates.length + 2);
    // 점심·저녁을 다 하는 식당이 두 끼니 몫으로 겹치지 않게, 끼니마다 아직 고르지 않은 식당으로 채운다
    const chosen = new Set();
    for (const {window} of mealWindowsFor(limitsFor(request).active_min, limitsFor(request).day_start_min)) {
      draft.filter(r => !chosen.has(r.place.place_id) && serves(r, window)).slice(0, perWindow).forEach(r => chosen.add(r.place.place_id));
    }
    draft = [...chosen];
    const mealLive = await liveCheck(liveRequests(draft, dates, byId, profiles));
    mealLive.verdicts.forEach((v, k) => live.verdicts.set(k, v));
    live.fetched += mealLive.fetched ?? 0; live.reused += mealLive.reused ?? 0;
    mealPool = draft.filter(id => dates.some(date => passed(live, id, date)));
  }
  const mealSet = new Set(mealPool ?? []);
  // 실패 수는 일정에 넣으려던 곳만 센다. 교체 후보 지점은 실패해도 원래 지점을 유지하므로 빼고 센다
  const siblingSet = new Set(siblings);
  // 끼니 후보 식당도 실패하면 다른 식당을 쓰므로 세지 않는다
  const failed = new Set([...live.verdicts].filter(([k, v]) => v.length && !siblingSet.has(k.split('|')[0]) && !mealSet.has(k.split('|')[0])).map(([k]) => k.split('|')[0]));
  live.failedPlaces = [...failed].filter(id => ![...live.verdicts].some(([k, v]) => k.startsWith(id + '|') && !v.length)).length;
  // AI 후보 전체를 경로 표에 넣는다. 모델이 어느 곳을 고를지 경로 조회 전에는 모른다
  const routed = new Set([...picked, ...listed, ...siblings, ...pool.map(c => c.id), ...(mealPool ?? [])]);
  // 숙소 좌표도 경로 표에 넣어 숙소 구간도 OSRM 경로를 쓴다 (OSRM이 없으면 장소 사이와 같은 추정)
  const lodgingPoints = dates.map((_, night) => groupLodging(request.submissions, night)).filter(Boolean);
  const points = [...dataset.places.filter(r => routed.has(r.place.place_id))
    .map(r => ({lat: r.place.latitude, lng: r.place.longitude})), ...lodgingPoints];
  // One routing snapshot is reused by every strategy so OSRM work is bounded, not tripled.
  return withTripConditions(request.weather, request.startDate, () =>
    withRouting(points, async () => {
      // 3) 빈자리는 후보 수가 아니라 구성원 장소를 실제로 배치해 본 결과로 센다.
      //    예산·걸음·활동시간 때문에 같이 못 넣는 곳은 자리를 채운 것이 아니다
      let ai = null;
      if (pool.length) {
        const slots = realSlotsPerDay(groupTradeoffs(request.submissions).pace, limitsFor(request).active_min);
        let empty = dates.length * slots;
        try {
          const {candidates} = calculatePrepared(request, dataset, profiles, dates, picked, listed, live, null, mealPool);
          empty = Math.max(...candidates.map(c => c.days.reduce((n, d) => n + Math.max(0, slots - d.placeIds.length), 0)));
        } catch (error) { if (error.message !== 'NO_SCHEDULABLE_REAL_CANDIDATE') throw error; }
        if (empty) ai = await chooser(pool, Math.min(empty, pool.length));
        if (ai) ai = {...ai, fits: fitsById};
      }
      const run=()=>calculatePrepared(request,dataset,profiles,dates,picked,listed,live,ai,mealPool);
      let wet;
      try { wet=run(); } catch(error) {
        if(!hasShelterWeather() || error.message!=='NO_SCHEDULABLE_REAL_CANDIDATE') throw error;
        return withShelterPreference(false,run);
      }
      if(!hasShelterWeather()) return wet;
      // A roof detour is a soft preference. Do not lose a must-place or otherwise
      // feasible visits merely because extra walking/time exceeds a hard limit.
      let plain;
      try { plain=withShelterPreference(false,run); } catch { return wet; }
      return {candidates:wet.candidates.map((candidate,i)=>{
        const a=candidate.planning,b=plain.candidates[i].planning;
        return (!a.must_satisfied && b.must_satisfied)
          || (a.must_satisfied===b.must_satisfied && b.scheduled_count>a.scheduled_count)
          ? plain.candidates[i] : candidate;
      })};
    }, routingOptions));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const request = JSON.parse(fs.readFileSync(0, 'utf8'));
    const {dataset, profiles} = loadRuntimeInputs();
    process.stdout.write(JSON.stringify(await calculateRealCandidates(request, dataset, profiles)) + '\n');
  } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
