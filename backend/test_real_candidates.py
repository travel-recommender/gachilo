"""Real-catalogue three-candidate API. Local HTTP/SQLite and Node; no paid services."""
import copy
import json
import os
import subprocess
import unittest
from unittest.mock import patch
import test_server
import test_real_engine
from candidate_engine import CandidateEngine
from candidate_results import validate_candidates
from engine import Engine, EngineError
from server import Store, ApiError

STRATEGIES=['average','least_misery','fairness']

class RealCandidatesTests(unittest.TestCase):
    req=test_server.ApiTests.req
    room=test_real_engine.RealRoomTests.room
    save=test_real_engine.RealRoomTests.save
    legacy_save=test_real_engine.RealRoomTests.legacy_save

    def setUp(self):
        self.env=patch.dict(os.environ,{**test_real_engine.FX,'OSRM_FOOT_URL':'','SOMSOM_API_KEY':'','AI_MOCK':'','LIVE_CHECK_MOCK':'pass'})
        self.env.start();self.addCleanup(self.env.stop)
        test_server.ApiTests.setUp(self)

    tearDown=test_server.ApiTests.tearDown

    def ready_room(self,**kwargs):
        room=self.room(count=3,**kwargs)
        for member in room['members']:
            self.assertEqual(self.save(room,member,['osaka_009','osaka_015'],must='osaka_009')[0],200)
        return room

    def calculate(self,room,revision=3,token=None):
        return self.req('POST',f"/rooms/{room['roomId']}/calculate",{'strategies':STRATEGIES,'revision':revision},room['ownerToken'] if token is None else token)

    def test_shared_pool_multiple_vetoes_selection_reload_and_clear(self):
        room=self.room(count=2);a,b=room['members'];path=f"/rooms/{room['roomId']}"
        ids=['osaka_009','osaka_015','osaka_017'];vetoes=ids[:2]
        for member in (a,b):
            self.assertEqual(self.req('PUT',path+'/longlists/'+member['id'],{'longlist':ids},member['submissionToken'])[0],200)
            self.assertEqual(self.save(room,member,ids,must='osaka_015')[0],200)
        code,before,_=self.calculate(room,revision=2)
        self.assertEqual(code,200)
        # Both veto targets were genuinely schedulable before being excluded.
        # 남은 자리는 AI 채우기 장소(aiAdded)와 끼니 식당(filled)이고 구성원 장소는 모두 들어간다
        for candidate in before['candidates']:
            mine={i['placeId'] for day in candidate['days'] for i in day['items'] if i['source']=='selected'}
            self.assertEqual(mine,set(ids))
            filled=[i for day in candidate['days'] for i in day['items'] if i['filled']]
            self.assertEqual(candidate['planning']['meal_fill']['added_count'],len(filled))
            self.assertTrue(all(i['source']=='meal_fill' and i['reasonCode']=='meal_slot' for i in filled))

        self.assertEqual(self.save(room,b,['osaka_017'],longlist=ids,veto=vetoes[0],vetoes=vetoes)[0],200)
        pool=self.req('GET',path+'/pool',token=a['submissionToken'])[1]
        self.assertEqual(set(pool['placeIds']),set(ids))
        self.assertEqual(pool['listedCount'],2)
        own=self.req('GET',path+'/submissions/'+b['id'],token=b['submissionToken'])[1]['submission']
        self.assertEqual(own['vetoes'],vetoes)
        with Store(self.db).connect() as connection:
            saved=json.loads(connection.execute('SELECT payload FROM submissions WHERE member_id=?',(b['id'],)).fetchone()[0])
        self.assertEqual(saved['vetoes'],vetoes)
        self.assertEqual(self.req('GET',path+'/results',token=room['ownerToken'])[1]['candidates'],[])
        code,result,_=self.calculate(room,revision=3)
        self.assertEqual(code,200)
        self.assertEqual([candidate['strategy'] for candidate in result['candidates']],STRATEGIES)
        for candidate in result['candidates']:
            placed={pid for day in candidate['days'] for pid in day['placeIds']}
            self.assertEqual({i['placeId'] for day in candidate['days'] for i in day['items'] if i['source']=='selected'},{'osaka_017'})
            self.assertFalse(placed & set(vetoes))
            self.assertEqual(candidate['planning']['must_veto_conflict_count'],1)
            choice={'strategy':candidate['strategy'],'revision':3,'selectionVersion':result['selectionVersion']}
            code,result,_=self.req('PUT',path+'/selection',choice,room['ownerToken'])
            self.assertEqual(code,200)
            self.assertEqual({pid for day in result['result']['days'] for pid in day['placeIds']},placed)
            for member in (a,b):
                self.assertEqual(self.req('GET',path+'/results',token=member['submissionToken'])[1],result)
                self.assertEqual(Store(self.db).result(room['roomId'],member['submissionToken']),result)

        # Clearing the list overrides a stale legacy veto and invalidates the selected result.
        self.assertEqual(self.save(room,b,['osaka_017'],longlist=ids,veto=vetoes[0],vetoes=[])[0],200)
        self.assertIsNone(self.req('GET',path+'/results',token=a['submissionToken'])[1]['result'])
        code,cleared,_=self.calculate(room,revision=4)
        self.assertEqual(code,200)
        for candidate in cleared['candidates']:
            self.assertEqual({i['placeId'] for day in candidate['days'] for i in day['items'] if i['source']=='selected'},set(ids))

    def test_precheck_metadata_is_shared_and_validated(self):
        import copy
        room=self.ready_room();path=f"/rooms/{room['roomId']}"
        code,result,_=self.calculate(room)
        self.assertEqual(code,200)
        audit=result['candidates'][0]['planning']['ai_precheck']
        self.assertEqual((audit['source'],audit['status'],audit['reason_code']),('mock','mock','mock'))
        self.assertEqual(audit['version'],'somsom-place-precheck-v2')
        for candidate in result['candidates']:
            self.assertEqual(candidate['planning']['ai_precheck'],audit)
        for member in room['members']:
            self.assertEqual(self.req('GET',path+'/results',token=member['submissionToken'])[1],result)
        store=Store(self.db)
        with store.connect() as connection:
            saved_room=store.room(connection,room['roomId'])
            for change in [lambda a:a.update(source='somsom'), lambda a:a.update(status='passed'),
                           lambda a:a.update(evidence_digest='bad'), lambda a:a.update(extra='private'),
                           lambda a:a.update(allowed_place_date_count=-1), lambda a:a.update(place_date_count=0)]:
                damaged=copy.deepcopy({'candidates':result['candidates']})
                change(damaged['candidates'][0]['planning']['ai_precheck'])
                with self.assertRaises(EngineError): validate_candidates(damaged,saved_room,store.real_ids)

    def test_three_clients_select_persist_and_cache_same_real_candidates(self):
        room=self.ready_room();path=f"/rooms/{room['roomId']}"
        self.assertEqual(self.calculate(room,token=room['members'][1]['submissionToken'])[0],403)
        code,result,_=self.calculate(room)
        self.assertEqual(code,200);self.assertEqual(result['dataset'],'osaka_review_150')
        self.assertEqual(result['status'],'awaiting_selection')
        self.assertIsNone(result['planning'])
        for c in result['candidates']:
            self.assertEqual(c['planning']['scheduled_count'],sum(len(d['placeIds']) for d in c['days']))
            self.assertIs(c['planning']['has_must'],True)
            self.assertEqual(c['planning']['exchange_rate']['source'],test_real_engine.FX['JPY_TO_KRW_SOURCE'])
        self.assertEqual([c['strategy'] for c in result['candidates']],STRATEGIES)
        self.assertEqual(self.calculate(room)[1],result)
        selected={'strategy':'fairness','revision':3,'selectionVersion':0}
        self.assertEqual(self.req('PUT',path+'/selection',selected,room['members'][1]['submissionToken'])[0],403)
        code,result,_=self.req('PUT',path+'/selection',selected,room['ownerToken'])
        self.assertEqual(code,200);self.assertEqual(result['status'],'ready')
        self.assertEqual(result['planning'],result['candidates'][2]['planning'])
        self.assertIn(result['planning']['status'],('model_checks_passed','needs_review'))
        self.assertEqual(result['result']['days'],[{'date':d['date'],'placeIds':d['placeIds']} for d in result['candidates'][2]['days']])
        for member in room['members']:
            self.assertEqual(self.req('GET',path+'/results',token=member['submissionToken'])[1],result)
            self.assertEqual(Store(self.db).result(room['roomId'],member['submissionToken']),result)
        encoded=json.dumps(result)
        for private in ['submissions','participants','mustOf','budgetPerDay',room['ownerToken']]+[m['id'] for m in room['members']]:
            self.assertNotIn(private,encoded)
        self.assertEqual(self.req('PUT',path+'/selection',{**selected,'strategy':'average'},room['ownerToken'])[0],409)
        self.save(room,room['members'][0],['osaka_015'])
        self.assertEqual(self.req('GET',path+'/results',token=room['ownerToken'])[1]['candidates'],[])
        self.assertEqual(self.calculate(room)[0],409)
        self.assertEqual(self.calculate(room,revision=4)[0],200)

    def test_forecast_summary_is_shared_saved_and_not_refetched_for_cached_revision(self):
        room=self.ready_room();path=f"/rooms/{room['roomId']}"
        forecast=dict(source='Open-Meteo',status='forecast',fetched_at='2026-10-01T09:00:00+09:00',
                      days=[dict(date='2026-10-01',status='forecast',probability=0.8,max_temperature_c=36),
                            dict(date='2026-10-02',status='forecast',probability=0,max_temperature_c=25)])
        with patch('weather.client.snapshot',return_value=forecast) as fetch:
            code,result,_=self.calculate(room);self.assertEqual(code,200)
            for c in result['candidates']:
                self.assertIn('2026-10-01 80%',c['summary']);self.assertIn('2026-10-02 0%',c['summary'])
                self.assertIn('지붕 미확인',c['summary']);self.assertIn('2026-10-01 36°C',c['summary'])
            self.assertEqual(self.calculate(room)[1],result);self.assertEqual(fetch.call_count,1)
        selected=self.req('PUT',path+'/selection',{'strategy':'average','revision':3,'selectionVersion':0},room['ownerToken'])[1]
        for m in room['members']:
            self.assertEqual(self.req('GET',path+'/results',token=m['submissionToken'])[1],selected)
            self.assertEqual(Store(self.db).result(room['roomId'],m['submissionToken']),selected)

    def test_legacy_150_catalog_inputs_produce_three_validated_candidates(self):
        room=self.room(count=6,start='2026-10-01',end='2026-10-07')
        places=self.req('GET','/api/places?limit=150')[1]['places'];self.assertEqual(len(places),150)
        ids={p['place_id'] for p in places}
        for i,m in enumerate(room['members']):
            self.legacy_save(room,m,[p['place_id'] for p in places[i*25:(i+1)*25] if not p.get('selection_disabled_reason')])
        code,result,_=self.calculate(room,revision=6)
        self.assertEqual(code,200)
        for c in result['candidates']:
            selected=[id for d in c['days'] for id in d['placeIds']]
            self.assertTrue(selected);self.assertLess(len(selected),150)
            self.assertEqual(len(selected),len(set(selected)));self.assertTrue(set(selected)<=ids)
            self.assertIn('초안',c['summary'])

    def test_foreign_ids_bad_times_and_partial_bundles_are_not_published(self):
        room=self.ready_room();store=Store(self.db,Engine().catalog)
        good=CandidateEngine(Engine().node).calculate(store.snapshot(room['roomId'],room['ownerToken']))
        bad=copy.deepcopy(good);day=next(d for d in bad['candidates'][0]['days'] if d['placeIds'])
        day['placeIds'][0]=day['items'][0]['placeId']='glico'
        bad_time=copy.deepcopy(good);bad_time['candidates'][0]['days'][0]['items'][0]['endMin']=1441
        private=copy.deepcopy(good);private['candidates'][0]['planning']['submissions']=['private']
        wrong_count=copy.deepcopy(good);wrong_count['candidates'][0]['planning']['scheduled_count']=999
        for output in [bad,bad_time,private,wrong_count,{'candidates':good['candidates'][:2]}]:
            with patch.object(CandidateEngine,'calculate',return_value=output):
                self.assertEqual(self.calculate(room)[0],503)
            self.assertEqual(store.result(room['roomId'],room['ownerToken'])['candidates'],[])
        self.assertEqual(self.calculate(room)[0],200)

    def test_group_must_flag_is_shared_private_and_legacy_compatible(self):
        room=self.room(count=3); members=room['members']
        for index,member in enumerate(members):
            self.assertEqual(self.save(room,member,['osaka_009','osaka_015'],must='osaka_009' if index == 0 else None)[0],200)
        code,result,_=self.calculate(room)
        self.assertEqual(code,200)
        self.assertTrue(all(c['planning']['has_must'] is True for c in result['candidates']))
        for member in members:
            self.assertEqual(self.req('GET',f"/rooms/{room['roomId']}/results",token=member['submissionToken'])[1],result)
        store=Store(self.db,Engine().catalog)
        good=CandidateEngine(Engine().node).calculate(store.snapshot(room['roomId'],room['ownerToken']))
        metadata={'dataset':'osaka_review_150','start':'2026-10-01','end':'2026-10-02'}
        legacy=copy.deepcopy(good)
        for c in legacy['candidates']:c['planning'].pop('has_must')
        validate_candidates(legacy,metadata,store.real_ids)
        for val in ('yes',1,None):
            bad=copy.deepcopy(good);bad['candidates'][0]['planning']['has_must']=val
            with self.assertRaises(EngineError):validate_candidates(bad,metadata,store.real_ids)
        bad=copy.deepcopy(good);bad['candidates'][0]['planning']['has_must']=False
        with self.assertRaises(EngineError):validate_candidates(bad,metadata,store.real_ids)

    def test_data_reason_codes_accept_ascii_letters_digits_but_not_free_text(self):
        room=self.ready_room();store=Store(self.db,Engine().catalog)
        good=CandidateEngine(Engine().node).calculate(store.snapshot(room['roomId'],room['ownerToken']))
        metadata={'dataset':'osaka_review_150','start':'2026-10-01','end':'2026-10-02'}
        ids=store.real_ids # Validation needs the full catalog, not just its first page.
        for code in ('price_2027_unconfirmed','OAP_reopening_unconfirmed','regular_closure','A'*100,
                     '', 'price unconfirmed', 'member@example.com', 'price-2027', 'A'*101, 'a\n'):
            with self.subTest(code=code):
                output=copy.deepcopy(good)
                for candidate in output['candidates']:
                    candidate['planning'].update(status='needs_review',unplaced_count=1,
                                                  exclusion_reason_counts={code:1})
                if code in ('price_2027_unconfirmed','OAP_reopening_unconfirmed','regular_closure','A'*100):
                    validate_candidates(output,metadata,ids)
                else:
                    with self.assertRaises(EngineError):validate_candidates(output,metadata,ids)

    def test_branch_field_is_optional_but_strictly_shaped(self):
        # 지점 자동 배치(docs/branch_auto_placement.md): branch는 바꾼 항목에만, 모양이 다르면 저장하지 않는다
        room=self.ready_room();store=Store(self.db,Engine().catalog)
        good=CandidateEngine(Engine().node).calculate(store.snapshot(room['roomId'],room['ownerToken']))
        metadata={'dataset':'osaka_review_150','start':'2026-10-01','end':'2026-10-02'}
        ids=store.real_ids
        item=next(i for d in good['candidates'][0]['days'] for i in d['items'] if i['source']=='selected')
        other=next(x for x in sorted(ids) if x!=item['placeId'])
        ok=[{'fromPlaceId':other,'reasonCode':'shorter_route','savedMin':7},
            {'fromPlaceId':other,'reasonCode':'original_unavailable','savedMin':None}]
        bad=[{'fromPlaceId':item['placeId'],'reasonCode':'shorter_route','savedMin':7},
             {'fromPlaceId':'not_a_place','reasonCode':'shorter_route','savedMin':7},
             {'fromPlaceId':other,'reasonCode':'ai_said_so','savedMin':7},
             {'fromPlaceId':other,'reasonCode':'shorter_route','savedMin':0},
             {'fromPlaceId':other,'reasonCode':'shorter_route','savedMin':None},
             {'fromPlaceId':other,'reasonCode':'original_unavailable','savedMin':3},
             {'fromPlaceId':other,'reasonCode':'shorter_route','savedMin':7,'note':'free text'}]
        for branch in ok+bad:
            with self.subTest(branch=branch):
                output=copy.deepcopy(good)
                target=next(i for d in output['candidates'][0]['days'] for i in d['items'] if i['placeId']==item['placeId'])
                target['branch']=branch
                if branch in ok:validate_candidates(output,metadata,ids)
                else:
                    with self.assertRaises(EngineError):validate_candidates(output,metadata,ids)
        validate_candidates(good,metadata,ids)

    def test_meal_fill_is_saved_and_strictly_shaped(self):
        # 끼니 식당(#88): /calculate가 planning.meal_fill이 든 결과를 저장까지 하고, 모양이 다르면 저장하지 않는다
        room=self.ready_room()
        code,result,_=self.calculate(room)
        self.assertEqual(code,200)
        saved=Store(self.db).result(room['roomId'],room['ownerToken'])
        self.assertEqual(len(saved['candidates']),len(STRATEGIES))
        for candidate in saved['candidates']:
            meal=candidate['planning']['meal_fill']
            filled=[i for d in candidate['days'] for i in d['items'] if i['filled']]
            self.assertTrue(meal['windows'])
            self.assertEqual(meal['added_count'],len(filled))
            self.assertGreater(meal['added_count'],0)
        store=Store(self.db,Engine().catalog)
        good=CandidateEngine(Engine().node).calculate(store.snapshot(room['roomId'],room['ownerToken']))
        metadata={'dataset':'osaka_review_150','start':'2026-10-01','end':'2026-10-02'}
        ids=store.real_ids
        count=good['candidates'][0]['planning']['meal_fill']['added_count']
        bad=[{'windows':['breakfast','lunch','dinner'],'added_count':count+1},
             {'windows':['breakfast','lunch','dinner'],'added_count':str(count)},
             {'windows':['lunch','lunch'],'added_count':count},
             {'windows':['brunch'],'added_count':count},
             {'windows':[],'added_count':count},
             {'windows':['lunch'],'added_count':count,'note':'free text'},
             {'windows':['lunch']}]
        for meal in bad:
            with self.subTest(meal=meal):
                output=copy.deepcopy(good)
                output['candidates'][0]['planning']['meal_fill']=meal
                with self.assertRaises(EngineError):validate_candidates(output,metadata,ids)
        missing=copy.deepcopy(good)
        del missing['candidates'][0]['planning']['meal_fill']
        with self.assertRaises(EngineError):validate_candidates(missing,metadata,ids)
        validate_candidates(good,metadata,ids)

    def test_missing_fx_and_empty_candidates_fail_cleanly_then_retry(self):
        room=self.ready_room()
        with patch.dict(os.environ,{'JPY_TO_KRW_SOURCE':''}):
            code,result,_=self.calculate(room)
        self.assertEqual(code,503);self.assertIn('하나은행',result['error'])
        for m in room['members']:self.assertEqual(self.save(room,m,[])[0],200)
        # 빈자리는 AI 채우기가 메우므로, 실시간 확인이 모두 실패할 때 빈 후보가 저장되지 않는지 본다
        with patch.dict(os.environ,{'LIVE_CHECK_MOCK':'fail'}):
            code,result,_=self.calculate(room,revision=6)
        self.assertEqual(code,503);self.assertIn('방문 날짜',result['error'])
        current=Store(self.db).result(room['roomId'],room['ownerToken'])
        self.assertEqual(current['status'],'awaiting_result');self.assertEqual(current['candidates'],[])
        for m in room['members']:self.save(room,m,['osaka_015'])
        self.assertEqual(self.calculate(room,revision=9)[0],200)

    def test_late_real_worker_cannot_publish_after_resubmission(self):
        room=self.ready_room();store=Store(self.db,Engine().catalog);rid=room['roomId'];token=room['ownerToken']
        state,job=store.begin_candidates(rid,token,3)
        output=CandidateEngine(Engine().node).calculate(store.snapshot(rid,token))
        self.save(room,room['members'][0],['osaka_015'])
        with self.assertRaises(ApiError) as failure:store.finish_candidates(rid,token,3,job,output)
        self.assertEqual(failure.exception.status,409)
        self.assertEqual(store.result(rid,token)['candidates'],[])


class CandidateFailureTests(unittest.TestCase):
    def test_marker_survives_node_warnings_without_matching_substrings_or_demo(self):
        with patch.dict(os.environ,test_real_engine.FX):
            for dataset,stderr,actionable in [
                ('osaka_review_150','(node:1) Warning: example\nNO_SCHEDULABLE_REAL_CANDIDATE\n',True),
                ('osaka_review_150','NO_SCHEDULABLE_REAL_CANDIDATE\nWarning: example\n',True),
                ('osaka_review_150','prefix_NO_SCHEDULABLE_REAL_CANDIDATE_suffix',False),
                ('prototype_demo_36','NO_SCHEDULABLE_REAL_CANDIDATE',False),
            ]:
                with self.subTest(dataset=dataset,stderr=stderr), patch('candidate_engine.subprocess.run',side_effect=subprocess.CalledProcessError(1,['node'],stderr=stderr)):
                    with self.assertRaises(EngineError) as failure:CandidateEngine('node').calculate({'dataset':dataset})
                    self.assertEqual('방문 날짜' in str(failure.exception),actionable)
