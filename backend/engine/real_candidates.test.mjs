import test from 'node:test';
import assert from 'node:assert/strict';
import {calculateRealCandidates} from './real_candidates.mjs';
import {mockLiveCheck} from './live_check.mjs';
// 기존 검사는 구성원 장소만 쓰는 경로를 본다. 실시간 확인은 모두 통과, AI 채우기는 끈다
// 끼니 채우기는 meal_windows.test.mjs에서 따로 본다. 여기서는 끄고 배치 규칙만 본다
const offline = {liveCheck: mockLiveCheck('pass'), choose: null, mealFill: false};
import {allPlaces, findPlace, withPlaceCatalog} from './places.ts';
import {loadInputs, availability, validateDay} from '../../scripts/validate_real_schedule.mjs';
const {dataset, profiles} = loadInputs();
const request = (ids, extra = {}) => ({startDate:'2026-10-01',endDate:'2026-10-01',
  exchange_rate:{krw_per_jpy:'9.5',as_of:'2026-09-30'},
  submissions:['private-a','private-b','private-c'].map(memberId => ({memberId,longlist:ids,picks:ids,
    must:null,veto:null,budgetPerDay:100000,stepLimit:20000,activeMin:720,
    tradeoffs:{pace:1,distance:0.5,spend:1},...extra}))});
const run = r => calculateRealCandidates(r,dataset,profiles,{baseUrl:''},offline);

test('actual IDs, times, dates, metrics and private projection are independently verifiable',async()=>{
  const r=request(['osaka_009','osaka_015','osaka_017']);
  const {candidates}=await run(r);
  assert.deepEqual(candidates.map(c=>c.strategy),['average','least_misery','fairness']);
  for (const c of candidates) {
    const d=c.days[0]; assert.ok(d.placeIds.length>1);
    assert.ok(d.placeIds.every(id=>r.submissions[0].picks.includes(id)));
    const v=validateDay({date:d.date,place_ids:d.placeIds,budget_krw:100000,step_limit:20000,active_min:720,krw_per_jpy:'9.5'},dataset,profiles,{allowShopping:true,candidateMetrics:true,distanceWeight:1.2});
    assert.equal(v.passed_model_checks,true);
    assert.deepEqual(d.items.map(i=>[i.placeId,i.startMin,i.endMin]),v.items.map(i=>[i.place_id,i.start_min,i.end_min]));
    assert.equal(d.metrics.walkSteps,v.totals.estimated_steps);
    assert.equal(d.metrics.costKrw,v.totals.selected_admission_and_menu_krw);
    assert.equal(d.metrics.totalKm,Math.round(v.totals.estimated_total_km*100)/100);
    assert.ok(d.items.every(i=>!i.aiAdded&&!i.filled&&i.source==='selected'));
    for(const key of ['private-a','private-b','private-c','budgetPerDay','participants','mustOf']) assert.ok(!JSON.stringify(c).includes(key));
  }
});

test('date closures and unreviewed records cannot bypass the real day validator',async()=>{
  const r=request(['osaka_012','osaka_001','osaka_002','osaka_015']);
  r.startDate='2026-10-06';r.endDate='2026-10-07';
  for(const c of (await run(r)).candidates){
    assert.ok(!c.days[0].placeIds.includes('osaka_012'));
    assert.ok(c.days[1].placeIds.includes('osaka_012'));
    const ids=c.days.flatMap(d=>d.placeIds);
    assert.equal(ids.length,new Set(ids).size);
    assert.ok(!ids.includes('osaka_001')&&!ids.includes('osaka_002'));
    for(const d of c.days) for(const id of d.placeIds){
      assert.ok(availability(dataset.places.find(r=>r.place.place_id===id),d.date,profiles,{allowShopping:true}).eligible_for_model);
    }
    assert.match(c.summary,/미배치/);
  }
});

test('veto, zero budget and the weakest time/step limit remain hard constraints',async()=>{
  const r=request(['osaka_009','osaka_015'],{budgetPerDay:0,must:'osaka_009'});
  r.submissions[1]={...r.submissions[1],picks:['osaka_015'],must:null,veto:'osaka_009'};
  for(const c of (await run(r)).candidates){
    assert.deepEqual(c.days[0].placeIds,['osaka_015']);assert.equal(c.metrics.costKrwPerDay,0);
    assert.match(c.summary,/꼭 가기.*거부.*충돌/);
    assert.doesNotMatch(c.summary,/꼭 가는 장소 조건이 충족되지/);
    assert.equal(c.planning.must_veto_conflict_count,1);
    assert.equal(c.planning.must_satisfied,false);
    assert.equal(c.planning.status,'needs_review');
    assert.ok(!JSON.stringify(c).includes('osaka_009'));
  }
  r.submissions[1].activeMin=1;
  await assert.rejects(run(r),/NO_SCHEDULABLE_REAL_CANDIDATE/);
});

test('empty selections and wholly unreviewed dates fail instead of saving empty candidates',async()=>{
  await assert.rejects(run(request([])),/NO_SCHEDULABLE_REAL_CANDIDATE/);
  const r=request(['osaka_015']);r.startDate=r.endDate='2026-12-01';
  await assert.rejects(run(r),/NO_SCHEDULABLE_REAL_CANDIDATE/);
});

test('dated free admission and shopping exclusion keep their cost meaning',async()=>{
  const r=request(['osaka_draft_ce3b8d452a0e'],{budgetPerDay:0});r.startDate=r.endDate='2026-10-03';
  for(const c of (await run(r)).candidates) assert.equal(c.metrics.costKrwPerDay,0);
  for(const c of (await run(request(['osaka_022'],{budgetPerDay:0}))).candidates){
    assert.equal(c.metrics.costKrwPerDay,0);assert.match(c.days[0].items[0].reason,/쇼핑 구매액.*제외/);
    assert.ok(!c.days[0].items[0].reason.includes('무료'));
  }
});

test('catalogue scopes isolate overlapping calculations and restore demo lookups on failure',async()=>{
  const demo=allPlaces();assert.ok(findPlace('glico'));
  await Promise.all(['a','b'].map(id=>withPlaceCatalog([{id}],async()=>{
    await Promise.resolve();assert.equal(findPlace('glico'),undefined);assert.deepEqual(allPlaces(),[{id}]);
  })));
  assert.throws(()=>withPlaceCatalog([],()=>{assert.deepEqual(allPlaces(),[]);throw Error('failed');}));
  assert.strictEqual(allPlaces(),demo);assert.ok(findPlace('glico'));
});

test('selected-only catalogue never adds demo fillers, even with a 30-day trip',async()=>{
  const r=request(['osaka_015']);r.endDate='2026-10-30';
  for(const c of (await run(r)).candidates){
    assert.deepEqual(c.days.flatMap(d=>d.placeIds),['osaka_015']);assert.equal(c.days.length,30);
    assert.equal(c.metrics.costKrwPerDay,0);assert.match(c.summary,/비어 있는 날짜가 29일/);
  }
});

test('real strategy selection is not three renamed average results; pace also changes capacity',async()=>{
  // Synthetic records are in-memory test fixtures, never promoted to the real catalogue.
  const records=['문화','문화','문화','자연','자연','명소','명소'].map((category,i)=>{
    const r=structuredClone(dataset.places.find(r=>r.place.place_id==='osaka_015'));
    Object.assign(r.place,{place_id:String(i),name_ko:'fixture-'+i,category,cost:[2000,3000,5000,7000,0,3000,7000][i],
      latitude:34.6,longitude:135.5,stay_min:30});
    r.review.stay_policy.representative=30;return r;
  });
  const fixtureProfiles={...profiles,places:Object.fromEntries(records.map(r=>[r.place.place_id,{window:[540,1260,1230]}]))};
  const r=request([]);r.exchange_rate.krw_per_jpy='1';
  const picks=[['1','3','4'],['2','5','6'],['0','1','4','5']];
  // 하루 자리 수는 활동 시간과 속도로 정한다(realSlotsPerDay). 활동 3시간·여유면 2곳(3시간에 2곳 하한과 같음), 빡빡이면 3곳이다.
  // 4시간이면 하한(3곳)이 여유·빡빡 차이를 지워 자리가 세 전략의 찜을 다 담는다 — 전략 차이를 보려고 자리가 모자란 3시간으로 둔다
  r.submissions.forEach((s,i)=>Object.assign(s,{picks:picks[i],budgetPerDay:[11000,10000,17000][i],activeMin:180,tradeoffs:{pace:0,distance:0.5,spend:1}}));
  const runFixture=()=>calculateRealCandidates(r,{places:records},fixtureProfiles,{baseUrl:''},offline);
  const low=await runFixture();
  // least_misery는 찜이 하나도 안 들어간 멤버(picks 2·5·6)의 찜 5를 넣는다. 예전 ['1','0']은 그 멤버가 0/3이었다.
  assert.deepEqual(low.candidates.map(c=>c.days[0].placeIds),[['1','4'],['1','5'],['1','4']]);
  r.submissions.forEach(s=>s.tradeoffs.pace=1);
  const high=await runFixture();
  assert.ok(high.candidates[0].days[0].placeIds.length>low.candidates[0].days[0].placeIds.length);
});

// 10-c: 합성 장소 픽스처. 실제 카탈로그로 승격하지 않는다.
const fixture=(cats,opts={})=>{
  const records=cats.map((category,i)=>{
    const r=structuredClone(dataset.places.find(r=>r.place.place_id==='osaka_015'));
    const stay=opts.stay?.[i]??30;
    Object.assign(r.place,{place_id:String(i),name_ko:'fixture-'+i,category,cost:0,latitude:34.6,longitude:135.5,stay_min:stay});
    r.review.stay_policy.representative=stay;return r;
  });
  const fixtureProfiles={...profiles,places:Object.fromEntries(records.map(r=>[r.place.place_id,{window:[540,1260,1230]}]))};
  return {records,fixtureProfiles};
};

test('a higher-ranked place that fails the day checks leaves its slot to the next-ranked pick',async()=>{
  // 0번은 모두가 골라 순위가 높지만 체류가 활동시간보다 길다. 그 자리를 비워 두지 않고 다음 순위(2번)로 채운다.
  const {records,fixtureProfiles}=fixture(['문화','문화','문화'],{stay:{0:400}});
  const r=request([]);r.exchange_rate.krw_per_jpy='1';
  const picks=[['0','1'],['0','1'],['0','1','2']];
  r.submissions.forEach((s,i)=>Object.assign(s,{picks:picks[i],activeMin:300,tradeoffs:{pace:0,distance:0.5,spend:1}}));
  const {candidates}=await calculateRealCandidates(r,{places:records},fixtureProfiles,{baseUrl:''},offline);
  for(const c of candidates){
    assert.ok(!c.days[0].placeIds.includes('0'));
    assert.deepEqual([...c.days[0].placeIds].sort(),['1','2']);
  }
});

test('least_misery remembers earlier days: the member left out on day 1 is served first on day 2',async()=>{
  // 탐색으로 찾은 최소 예시. 첫날은 두 방식 모두 [5,3]이고, 둘째 날 예전 방식은 [1,2]로 멤버 m1(4·3·0)을 1/3에 둔다.
  const {records,fixtureProfiles}=fixture(['명소','카페','문화','명소','문화','명소']);
  const r=request([]);r.exchange_rate.krw_per_jpy='1';r.endDate='2026-10-02';
  const picks=[['2','5','1'],['4','3','0'],['1','5']];
  r.submissions.forEach((s,i)=>Object.assign(s,{picks:picks[i],tradeoffs:{pace:0,distance:0.5,spend:1}}));
  const {candidates}=await calculateRealCandidates(r,{places:records},fixtureProfiles,{baseUrl:''},offline);
  const lm=candidates.find(c=>c.strategy==='least_misery');
  const kept=new Set(lm.days.flatMap(d=>d.placeIds));
  const minRate=Math.min(...picks.map(p=>p.filter(id=>kept.has(id)).length/p.length));
  assert.ok(minRate>=2/3,`least_misery 최저 반영률 ${minRate}`);
  const avg=candidates.find(c=>c.strategy==='average');
  const keptAvg=new Set(avg.days.flatMap(d=>d.placeIds));
  assert.ok(minRate>=Math.min(...picks.map(p=>p.filter(id=>keptAvg.has(id)).length/p.length)));
});

test('each member\'s first must is tried even when it exceeds the pace slot count (checks still apply)',async()=>{
  // #53 리뷰(조은) 사례: 1일·3명·pace=0(2자리), 각자 picks=[A]/[B]/[C], must=A/B/C.
  // validateDay([A,B,C])가 통과하면 세 곳 모두 남아야 한다. 자리 수가 1순위 꼭 가기를 잘라내지 않는다.
  const {records,fixtureProfiles}=fixture(['문화','문화','문화']);
  const r=request([]);r.exchange_rate.krw_per_jpy='1';
  r.submissions.forEach((s,i)=>Object.assign(s,{picks:[String(i)],must:String(i),activeMin:300,tradeoffs:{pace:0,distance:0.5,spend:1}}));
  const {candidates}=await calculateRealCandidates(r,{places:records},fixtureProfiles,{baseUrl:''},offline);
  for(const c of candidates){
    assert.deepEqual([...c.days[0].placeIds].sort(),['0','1','2'],c.strategy);
    assert.doesNotMatch(c.summary,/꼭 가는 장소 조건이 충족되지/);
  }
  // 검사는 우회하지 않는다: 활동시간이 모자라면 1순위라도 빠진다.
  r.submissions.forEach(s=>s.activeMin=60);
  for(const c of (await calculateRealCandidates(r,{places:records},fixtureProfiles,{baseUrl:''},offline)).candidates){
    assert.ok(c.days[0].placeIds.length<3,c.strategy);
    assert.match(c.summary,/꼭 가는 장소 조건이 충족되지/);
  }
});

test('places only in someone\'s My list fill empty slots after the picks, never other catalogue places',async()=>{
  // 꼭 가기는 한 곳뿐이고 나머지는 1차 목록에만 있다. 예전에는 꼭 가기 1곳만 넣고 남은 날짜를 비웠다.
  const r=request([]);r.endDate='2026-10-03';
  const lists=[['osaka_009','osaka_010','osaka_011'],['osaka_014','osaka_015'],['osaka_017','osaka_018']];
  r.submissions.forEach((s,i)=>Object.assign(s,{longlist:lists[i],picks:i?[]:['osaka_009'],must:i?null:'osaka_009'}));
  r.submissions[2].veto='osaka_018';
  for(const c of (await run(r)).candidates){
    const ids=c.days.flatMap(d=>d.placeIds);
    assert.ok(ids.includes('osaka_009'),c.strategy);
    assert.ok(ids.every(id=>lists.flat().includes(id)),c.strategy);
    assert.ok(!ids.includes('osaka_018'),c.strategy);
    assert.equal(c.planning.empty_day_count,0,c.strategy);
    const filled=c.days.flatMap(d=>d.items).filter(i=>i.placeId!=='osaka_009');
    assert.ok(filled.length&&filled.every(i=>i.source==='selected'&&!i.aiAdded&&!i.filled&&i.reasonCode==='listed_reviewed_date_and_limits'));
  }
});

test('a few places are spread over the trip instead of all landing on day 1',async()=>{
  const r=request(['osaka_009','osaka_010','osaka_011']);r.endDate='2026-10-03';
  for(const c of (await run(r)).candidates){
    assert.deepEqual(c.days.map(d=>d.placeIds.length),[1,1,1],c.strategy);
  }
});

// #77 후속: P3 목록에만 있는 곳(rankListed)도 전략마다 순서가 달라진다
test('rankListed: 같은 P3 목록이라도 평균·최소 불만·공정성 순서가 다르다', async () => {
  const {rankListed} = await import('./real_candidates.mjs');
  const {loadRuntimeInputs, toEnginePlace} = await import('../../scripts/validate_real_schedule.mjs');
  const runtime = loadRuntimeInputs();
  const date = '2026-11-17', listed = ['osaka_003', 'osaka_023', 'osaka_026', 'osaka_025'];
  const eligible = listed.map(id => {
    const record = runtime.dataset.places.find(r => r.place.place_id === id);
    const check = availability(record, date, runtime.profiles, {allowShopping: true});
    assert.equal(check.eligible_for_model, true, id);
    return toEnginePlace(record, check, '9.5');
  });
  const member = (memberId, longlist) => ({memberId, longlist, picks: [], must: null, veto: null,
    budgetPerDay: 200000, stepLimit: 30000, activeMin: 720, tradeoffs: {pace: 0.5, distance: 0.5, spend: 0.5}});
  // a·b가 함께 담은 026, c 혼자 담은 023·025
  const r = {submissions: [member('a', ['osaka_003', 'osaka_026']), member('b', ['osaka_026']),
    member('c', ['osaka_003', 'osaka_023', 'osaka_025'])]};
  const order = s => rankListed(r, s, listed, eligible, new Set());
  // 평균: 두 명이 담은 026부터
  assert.deepEqual(order('average'), ['osaka_026', 'osaka_003', 'osaka_025', 'osaka_023']);
  // 최소 불만: 찜이 가장 덜 반영된 c의 장소(025)부터
  assert.deepEqual(order('least_misery'), ['osaka_025', 'osaka_026', 'osaka_003', 'osaka_023']);
  // 공정성: 026은 같지만 둘째부터 평균과 다르다(025가 003보다 앞)
  assert.deepEqual(order('fairness'), ['osaka_026', 'osaka_025', 'osaka_003', 'osaka_023']);
  // 순서만 바뀌고 빠지거나 더해지는 곳은 없다
  for (const s of ['average', 'least_misery', 'fairness']) assert.deepEqual([...order(s)].sort(), [...listed].sort());
});

test('public has_must is a shared boolean for all strategies, including no selection or a veto conflict',async()=>{
  const none=request(['osaka_009','osaka_015']);
  const zero=await run(none);
  assert.ok(zero.candidates.every(c=>c.planning.has_must===false&&c.planning.must_satisfied===true));
  const mixed=request(['osaka_009','osaka_015']);mixed.submissions[0].must='osaka_009';
  const one=await run(mixed);
  assert.ok(one.candidates.every(c=>c.planning.has_must===true&&c.planning.must_satisfied===true));
  const conflict=request(['osaka_009','osaka_015']);
  conflict.submissions[0].must='osaka_009';conflict.submissions[1].veto='osaka_009';
  const veto=await run(conflict);
  assert.ok(veto.candidates.every(c=>c.planning.has_must===true&&c.planning.must_satisfied===false));
  for(const c of one.candidates) for(const name of ['private-a','private-b','private-c']) assert.ok(!JSON.stringify(c.planning).includes(name));
});
