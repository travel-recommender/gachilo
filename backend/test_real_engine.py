import json, os, sqlite3, unittest
from contextlib import closing
from unittest.mock import patch
import test_server
from server import Store, ApiError

FX={'JPY_TO_KRW':'9.5','JPY_TO_KRW_AS_OF':'2026-09-30',
    'JPY_TO_KRW_SOURCE':'하나은행 고시환율 형식 테스트용 가상값 (실제 고시 아님)'}

class RealRoomTests(unittest.TestCase):
    setUp=test_server.ApiTests.setUp
    tearDown=test_server.ApiTests.tearDown
    req=test_server.ApiTests.req

    def room(self, dataset='osaka_review_150', start='2026-10-01', end='2026-10-02', count=2):
        code, room, _=self.req('POST','/rooms',{'dataset':dataset,'startDate':start,'endDate':end,'memberNames':['개인'+str(i) for i in range(count)]})
        self.assertEqual(code,201)
        return room

    def save(self, room, member, picks, **extra):
        body={'longlist':picks,'picks':picks,'must':None,'veto':None,'budgetPerDay':100000,'stepLimit':20000,'activeMin':720,**extra}
        return self.req('PUT',f"/rooms/{room['roomId']}/submissions/{member['id']}",body,member['submissionToken'])

    def legacy_save(self, room, member, picks, **extra):
        # Seed rows saved before date validation; this deliberately bypasses the HTTP submit guard.
        body={'longlist':picks,'picks':picks,'must':None,'veto':None,'budgetPerDay':100000,'stepLimit':20000,'activeMin':720,**extra}
        Store(self.db).submit(room['roomId'],member['id'],member['submissionToken'],body)
        saved=self.req('GET',f"/rooms/{room['roomId']}/submissions/{member['id']}",token=member['submissionToken'])
        self.assertEqual(saved[0],200)
        self.assertEqual(saved[1]['submission']['picks'],picks)

    def calculate(self,room,**kwargs):
        with patch.dict(os.environ,FX):
            return self.req('POST',f"/rooms/{room['roomId']}/calculate",{'strategy':'average',**kwargs},room['ownerToken'])

    def test_day_start_is_optional_validated_and_returned_to_its_owner(self):
        # 11/25: P6 시작 시각(분). 없으면 엔진이 09:00으로 본다
        room=self.room();m=room['members'][0];picked=['osaka_009']
        for bad in (-1,'08:00',1.5,1000):
            code,data,_=self.save(room,m,picked,dayStartMin=bad)  # 1000분 + 활동 720분은 자정을 넘는다
            self.assertEqual(code,400,bad);self.assertIn('dayStartMin',data['error'])
        self.assertEqual(self.save(room,m,picked,dayStartMin=480)[0],200)
        own=self.req('GET',f"/rooms/{room['roomId']}/submissions/{m['id']}",token=m['submissionToken'])[1]['submission']
        self.assertEqual(own['dayStartMin'],480)
        self.assertEqual(self.save(room,m,picked)[0],200)
        own=self.req('GET',f"/rooms/{room['roomId']}/submissions/{m['id']}",token=m['submissionToken'])[1]['submission']
        self.assertNotIn('dayStartMin',own)

    def test_lodgings_are_optional_validated_rounded_and_reach_the_engine(self):
        # 11/30: 숙소 좌표(박마다)를 받아 걸음 수에 숙소 왕복을 넣는다. 주소 글자는 받지 않는다
        room=self.room();m=room['members'][0];picked=['osaka_009']
        for bad in ([{'lat':1.3,'lng':103.8}],[{'lat':34.7,'lng':135.5,'address':'x'}],[{'lat':'34.7','lng':135.5}],
                    [{'lat':float('nan'),'lng':135.5}],[{'lat':True,'lng':135.5}],{'lat':34.7,'lng':135.5},[None]*61):
            code,data,_=self.save(room,m,picked,lodgings=bad)
            self.assertEqual(code,400,bad);self.assertIn('lodgings',data['error'])
        self.assertEqual(self.save(room,m,picked,lodgings=[{'lat':34.7334812,'lng':135.5002449},None])[0],200)
        own=self.req('GET',f"/rooms/{room['roomId']}/submissions/{m['id']}",token=m['submissionToken'])[1]['submission']
        self.assertEqual(own['lodgings'],[{'lat':34.7335,'lng':135.5002},None])
        # 좌표가 하나도 없으면 저장하지 않는다
        self.assertEqual(self.save(room,m,picked,lodgings=[None])[0],200)
        own=self.req('GET',f"/rooms/{room['roomId']}/submissions/{m['id']}",token=m['submissionToken'])[1]['submission']
        self.assertNotIn('lodgings',own)
        # 계산 결과 요약에 숙소 왕복이 들어간다
        self.assertEqual(self.save(room,m,picked,lodgings=[{'lat':34.73348,'lng':135.50024}])[0],200)
        for other in room['members'][1:]:self.assertEqual(self.save(room,other,picked)[0],200)
        code,data,_=self.calculate(room)
        self.assertEqual(code,200,data)
        result=self.req('GET',f"/rooms/{room['roomId']}/results",token=room['ownerToken'])[1]
        self.assertTrue(all('숙소를 오가는 길(지도에서 고른 숙소' in c['summary'] for c in result['candidates']),result)
        self.assertTrue(all(c['planning']['lodging_days']==len(c['days']) for c in result['candidates']),result)
        self.assertNotIn('lodgings',json.dumps(result))

    def test_legacy_nonexcluded_inputs_remain_readable_but_dated_blockers_are_not_scheduled(self):
        room=self.room(count=6)
        places=self.req('GET','/api/places?limit=150')[1]['places']
        self.assertEqual(len(places),150)
        for i,m in enumerate(room['members']):
            self.legacy_save(room,m,[p['place_id'] for p in places[i*25:(i+1)*25] if not p.get('selection_disabled_reason')])
        code,data,_=self.calculate(room)
        self.assertEqual(code,200);self.assertEqual(data['status'],'draft')
        self.assertEqual(data['planning']['catalog_count'],self.req('GET','/api/places?limit=1')[1]['total'])
        self.assertEqual(data['planning']['status'],'needs_review')
        ids={id for d in data['result']['days'] for id in d['placeIds']}
        self.assertTrue(ids);self.assertTrue(ids <= {p['place_id'] for p in places})
        blocked={p['place_id'] for p in places if 'google_maps_permanently_closed' in p['planning']['review_required']}
        self.assertFalse(ids & blocked)
        self.assertGreater(data['planning']['unplaced_count'],100)

    def test_saved_selection_only_and_private_inputs_never_leave_result(self):
        room=self.room();picked=['osaka_009','osaka_015']
        for m in room['members']:self.save(room,m,picked,must='osaka_009')
        code,data,_=self.calculate(room);self.assertEqual(code,200)
        self.assertEqual({id for d in data['result']['days'] for id in d['placeIds']},set(picked))
        self.assertTrue(data['planning']['must_satisfied'])
        text=json.dumps(data,ensure_ascii=False)
        for private in ('submissions','memberId','budgetPerDay','submissionToken',*[m['name'] for m in room['members']]):self.assertNotIn(private,text)
        for m in room['members']:self.assertNotIn(m['id'],text);self.assertNotIn(m['submissionToken'],text)
        persisted=Store(self.db).result(room['roomId'],room['ownerToken'])
        self.assertEqual(persisted,data)

    def test_legacy_reason_counts_stay_untagged_until_recalculation(self):
        room=self.room()
        for member in room['members']:self.save(room,member,['osaka_015'])
        code,data,_=self.calculate(room)
        self.assertEqual(code,200)
        self.assertEqual(data['planning']['reason_aggregation'],'common_across_dates')
        legacy=dict(data['planning'])
        legacy.pop('reason_aggregation')
        legacy['exclusion_reason_counts']={'outside_reviewed_date_range':106}
        with closing(sqlite3.connect(self.db)) as c, c:
            c.execute('UPDATE results SET planning=? WHERE room_id=?',(json.dumps(legacy),room['roomId']))
        path=f"/rooms/{room['roomId']}/results"
        code,saved,_=self.req('GET',path,token=room['ownerToken'])
        self.assertEqual(code,200)
        self.assertEqual(saved['planning'],legacy)
        code,recalculated,_=self.calculate(room)
        self.assertEqual(code,200)
        self.assertEqual(recalculated['planning']['reason_aggregation'],'common_across_dates')
        self.assertEqual(recalculated['planning']['exclusion_reason_counts'],{})
        self.assertEqual(self.req('GET',path,token=room['ownerToken'])[1],recalculated)

    def test_free_exhibition_date_survives_http_calculation_and_saved_result(self):
        room=self.room(start='2026-10-03',end='2026-10-03')
        place_id='osaka_draft_ce3b8d452a0e'
        for member in room['members']:
            self.assertEqual(self.save(room,member,[place_id],budgetPerDay=0)[0],200)
        code,data,_=self.calculate(room)
        self.assertEqual(code,200)
        self.assertEqual(data['planning']['scheduled_count'],1)
        item=data['planning']['days'][0]['items'][0]
        self.assertEqual((item['place_id'],item['cost_jpy'],item['cost_krw']),(place_id,0,0))
        code,saved,_=self.req('GET',f"/rooms/{room['roomId']}/results",token=room['ownerToken'])
        self.assertEqual(code,200)
        self.assertEqual(saved,data)

    def test_catalogs_do_not_mix_in_either_direction(self):
        real=self.room();demo=self.room('prototype_demo_36')
        self.assertEqual(self.save(real,real['members'][0],['glico'])[0],400)
        self.assertEqual(self.save(demo,demo['members'][0],['osaka_009'])[0],400)

    def test_missing_or_wrong_fx_provenance_is_actionable_and_not_saved(self):
        room=self.room()
        for m in room['members']:self.save(room,m,['osaka_009'])
        path=f"/rooms/{room['roomId']}"
        for settings in ({},{'JPY_TO_KRW':'9.5'}, {**FX,'JPY_TO_KRW_SOURCE':'unidentified'}):
            with patch.dict(os.environ,settings,clear=True):
                code,data,_=self.req('POST',path+'/calculate',{'strategy':'average'},room['ownerToken'])
            self.assertEqual(code,503);self.assertIn('하나은행',data['error'])
        self.assertIsNone(self.req('GET',path+'/results',token=room['ownerToken'])[1]['result'])

    def test_veto_wins_must_is_flagged_and_daily_budget_is_never_exceeded(self):
        room=self.room(start='2026-10-01',end='2026-10-01');a,b=room['members']
        self.save(room,a,['osaka_009','osaka_015'],must='osaka_009',budgetPerDay=0)
        self.save(room,b,['osaka_015'],veto='osaka_009',budgetPerDay=0)
        code,data,_=self.calculate(room);self.assertEqual(code,200)
        self.assertEqual(data['result']['days'][0]['placeIds'],['osaka_015'])
        self.assertFalse(data['planning']['must_satisfied'])
        self.assertEqual(data['planning']['status'],'needs_review')
        self.assertEqual(data['planning']['days'][0]['totals']['selected_admission_and_menu_krw'],0)

    def test_multiple_vetoes_use_real_catalog_ids_without_demo_lookup(self):
        room=self.room(start='2026-10-01',end='2026-10-01');a,b=room['members']
        self.assertEqual(self.save(room,a,['osaka_009','osaka_015'],must='osaka_015')[0],200)
        self.assertEqual(self.save(room,b,[],veto='osaka_009',vetoes=['osaka_009','osaka_015'])[0],200)
        code,data,_=self.calculate(room)
        self.assertEqual(code,200)
        self.assertFalse({id for day in data['result']['days'] for id in day['placeIds']} & {'osaka_009','osaka_015'})

    def test_input_change_invalidates_planning_and_rejects_stale_calculation(self):
        room=self.room()
        for m in room['members']:self.save(room,m,['osaka_009'])
        _,data,_=self.calculate(room);store=Store(self.db)
        self.save(room,room['members'][0],['osaka_015'])
        current=store.result(room['roomId'],room['ownerToken'])
        self.assertIsNone(current['result']);self.assertIsNone(current['planning'])
        with self.assertRaises(ApiError) as failure:
            store.save_result(room['roomId'],room['ownerToken'],{'revision':data['revision'],'result':data['result']},planning=data['planning'])
        self.assertEqual(failure.exception.status,409)

    def test_manual_results_and_member_calculation_are_rejected(self):
        room=self.room()
        for m in room['members']:self.save(room,m,['osaka_009'])
        path=f"/rooms/{room['roomId']}"
        body={'revision':2,'result':{'strategy':'average','days':[],'summary':'fake ready'}}
        self.assertEqual(self.req('POST',path+'/results',body,room['ownerToken'])[0],400)
        self.assertEqual(self.req('POST',path+'/calculate',{'strategy':'average'},room['members'][0]['submissionToken'])[0],403)
        self.assertEqual(self.calculate(room,strategy='fairness')[0],400)

    def test_shopping_is_explicitly_excluded_from_cost_not_free(self):
        room=self.room()
        for m in room['members']:self.save(room,m,['osaka_022'],budgetPerDay=0)
        code,data,_=self.calculate(room);self.assertEqual(code,200)
        item=next(item for d in data['planning']['days'] for item in d['items'])
        self.assertEqual(item['cost_status'],'not_applicable_shopping')
        self.assertIsNone(item['cost_jpy']);self.assertIsNone(item['cost_krw'])

    def test_empty_or_legacy_outside_calendar_is_review_required(self):
        for picks,start,end in [([], '2026-10-01','2026-10-01'),(['osaka_009'],'2026-12-01','2026-12-01')]:
            room=self.room(start=start,end=end)
            for m in room['members']:
                if picks:self.legacy_save(room,m,picks)
                else:self.assertEqual(self.save(room,m,picks)[0],200)
            code,data,_=self.calculate(room);self.assertEqual(code,200)
            self.assertEqual(data['planning']['scheduled_count'],0)
            self.assertEqual(data['planning']['status'],'needs_review')

    def test_legacy_database_migration_keeps_existing_results(self):
        path=self.db.parent/'legacy.sqlite3'
        with closing(sqlite3.connect(path)) as c, c:
            c.executescript("CREATE TABLE rooms(id TEXT PRIMARY KEY,start TEXT,end TEXT,owner_hash TEXT,revision INTEGER NOT NULL DEFAULT 0); CREATE TABLE results(room_id TEXT PRIMARY KEY,revision INTEGER,payload TEXT,updated TEXT);")
            c.execute("INSERT INTO rooms VALUES('legacy','2026-10-01','2026-10-01','hash',2)")
            c.execute("INSERT INTO results VALUES('legacy',2,'{}','now')")
        Store(path);Store(path)
        with closing(sqlite3.connect(path)) as c, c:
            self.assertEqual(c.execute('SELECT dataset FROM rooms').fetchone()[0],'prototype_demo_36')
            self.assertEqual(c.execute('SELECT payload,planning FROM results').fetchone(),('{}',None))

if __name__=='__main__':unittest.main()
