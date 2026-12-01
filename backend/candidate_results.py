"""Revision-scoped shared candidates, atomic publication and owner selection."""
import json
import math
import re
import secrets
import time
from datetime import date, timedelta
from api_errors import ApiError, require
from engine import EngineError
from real_engine import REAL_DATASET

STRATEGIES = ('average', 'least_misery', 'fairness')


class CandidateStore:
    def init_candidates(self, c):
        c.executescript('''
        CREATE TABLE IF NOT EXISTS candidate_results(
          room_id TEXT PRIMARY KEY REFERENCES rooms(id), revision INTEGER NOT NULL,
          payload TEXT NOT NULL, selected_strategy TEXT, selection_version INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS candidate_jobs(
          room_id TEXT PRIMARY KEY REFERENCES rooms(id), revision INTEGER NOT NULL,
          job_token TEXT NOT NULL, expires REAL NOT NULL);
        ''')

    def candidate_view(self, c, room):
        row = c.execute('SELECT * FROM candidate_results WHERE room_id=? AND revision=?',
                        (room['id'], room['revision'])).fetchone()
        active = c.execute('SELECT 1 FROM candidate_jobs WHERE room_id=? AND revision=? AND expires>?',
                           (room['id'], room['revision'], time.time())).fetchone()
        candidates = json.loads(row['payload']) if row else []
        selected = row['selected_strategy'] if row else None
        return {'candidates': candidates, 'selectedStrategy': selected,
                'selectionVersion': row['selection_version'] if row else 0}, bool(active)

    def begin_candidates(self, rid, token, revision):
        require(type(revision) is int and revision >= 0, 'revision 정수가 필요합니다.')
        with self.connect() as c:
            c.execute('BEGIN IMMEDIATE')
            room = self.room(c, rid)
            self.authenticate(c, room, token, owner_only=True)
            require(room['dataset'] in ('prototype_demo_36', REAL_DATASET), '지원하지 않는 장소 데이터 모드입니다.')
            if room['revision'] != revision:
                raise ApiError(409, '입력이 변경되었습니다. 현황을 다시 조회하세요.')
            counts = c.execute('SELECT COUNT(*),COUNT(s.member_id) FROM members m LEFT JOIN submissions s ON m.id=s.member_id WHERE m.room_id=?', (rid,)).fetchone()
            if counts[0] != counts[1]:
                raise ApiError(409, '모든 참여자의 입력이 필요합니다.')
            view, active = self.candidate_view(c, room)
            if view['candidates']:
                return 'cached', None
            if active:
                return 'busy', None
            job = secrets.token_urlsafe(24)
            # Bound above the worker's 135s timeout; a crashed worker is retryable.
            c.execute('INSERT OR REPLACE INTO candidate_jobs VALUES(?,?,?,?)',
                      (rid, revision, job, time.time()+180))
            return 'started', job

    def finish_candidates(self, rid, token, revision, job, output):
        with self.connect() as c:
            c.execute('BEGIN IMMEDIATE')
            room = self.room(c, rid)
            self.authenticate(c, room, token, owner_only=True)
            current = c.execute('SELECT * FROM candidate_jobs WHERE room_id=?', (rid,)).fetchone()
            if (room['revision'] != revision or not current or current['revision'] != revision
                    or current['job_token'] != job):
                raise ApiError(409, '입력이 변경되었거나 계산이 교체되었습니다. 현황을 다시 조회하세요.')
            known_ids = self.real_ids if room['dataset'] == REAL_DATASET else self.catalog_ids
            validate_candidates(output, room, known_ids)
            c.execute('INSERT OR REPLACE INTO candidate_results(room_id,revision,payload) VALUES(?,?,?)',
                      (rid, revision, json.dumps(output['candidates'], ensure_ascii=False)))
            c.execute('DELETE FROM results WHERE room_id=?', (rid,))
            c.execute('DELETE FROM candidate_jobs WHERE room_id=? AND job_token=?', (rid, job))

    def abandon_candidates(self, rid, job):
        with self.connect() as c:
            c.execute('DELETE FROM candidate_jobs WHERE room_id=? AND job_token=?', (rid, job))

    def select_candidate(self, rid, token, body):
        require(isinstance(body, dict) and set(body) == {'revision', 'strategy', 'selectionVersion'}, 'revision·strategy·selectionVersion이 필요합니다.')
        require(type(body['revision']) is int and type(body['selectionVersion']) is int
                and body['revision'] >= 0 and body['selectionVersion'] >= 0, '버전은 0 이상 정수여야 합니다.')
        require(body['strategy'] in STRATEGIES, '추천 전략을 확인하세요.')
        with self.connect() as c:
            c.execute('BEGIN IMMEDIATE')
            room = self.room(c, rid)
            self.authenticate(c, room, token, owner_only=True)
            row = c.execute('SELECT * FROM candidate_results WHERE room_id=? AND revision=?',
                            (rid, body['revision'])).fetchone()
            if room['revision'] != body['revision'] or not row:
                raise ApiError(409, '현재 입력의 후보를 먼저 계산하세요.')
            if row['selected_strategy'] == body['strategy']:
                return  # Idempotent replay; no new result/version.
            if row['selection_version'] != body['selectionVersion']:
                raise ApiError(409, '다른 화면에서 선택이 바뀌었습니다. 현황을 다시 조회하세요.')
            c.execute('UPDATE candidate_results SET selected_strategy=?,selection_version=selection_version+1 WHERE room_id=?',
                      (body['strategy'], rid))


def validate_candidates(output, room, known_ids):
    """Only this public projection can cross the shared response boundary."""
    def check(ok):
        if not ok:
            raise EngineError('후보 결과 형식 검증에 실패했습니다.')
    def keys(value, expected):
        expected_keys = set(expected.split())
        # A shared planning flag was added after earlier saved results. It is
        # optional for those results and is the only additional public fact.
        if isinstance(value, dict) and 'must_satisfied' in expected_keys and 'has_must' in value:
            check(type(value['has_must']) is bool)
            expected_keys.add('has_must')
        check(isinstance(value, dict) and set(value) == expected_keys)
    def metrics(value, daily=False):
        names = ('walkSteps', 'costKrw', 'totalKm') if daily else ('walkStepsPerDay', 'costKrwPerDay', 'totalKmPerDay')
        keys(value, ' '.join(names))
        for name in names:
            v = value[name]
            check(type(v) in (int, float) and math.isfinite(v) and v >= 0)
        check(type(value[names[0]]) is int and type(value[names[1]]) is int)
    keys(output, 'candidates')
    cs = output['candidates']
    check(isinstance(cs, list) and len(cs) == 3)
    check([c.get('strategy') if isinstance(c, dict) else None for c in cs] == list(STRATEGIES))
    start, end = date.fromisoformat(room['start']), date.fromisoformat(room['end'])
    dates = [(start+timedelta(days=i)).isoformat() for i in range((end-start).days+1)]
    for candidate in cs:
        keys(candidate, 'strategy metrics days summary explanationSource' + (' planning' if room['dataset'] == REAL_DATASET else ''))
        metrics(candidate['metrics'])
        check(isinstance(candidate['summary'], str) and 0 < len(candidate['summary']) <= 10000)
        check(candidate['explanationSource'] in ('rules', 'ai'))
        days = candidate['days']
        check(isinstance(days, list) and len(days) == len(dates))
        seen_ids = set()
        for expected_date, day in zip(dates, days):
            keys(day, 'date placeIds items metrics')
            check(day['date'] == expected_date)
            metrics(day['metrics'], daily=True)
            ids, items = day['placeIds'], day['items']
            check(isinstance(ids, list) and len(ids) <= 30 and all(isinstance(x, str) for x in ids))
            check(len(set(ids)) == len(ids) and (known_ids is None or all(x in known_ids for x in ids)))
            check(not seen_ids.intersection(ids))
            seen_ids.update(ids)
            check(isinstance(items, list) and len(items) == len(ids))
            previous_end = 0
            for id_, item in zip(ids, items):
                # branch: 지점 자동 배치로 같은 교체 그룹의 다른 지점이 들어간 경우만 (docs/branch_auto_placement.md)
                keys(item, 'placeId aiAdded filled source reasonCode reason startMin endMin' + (' branch' if 'branch' in item else ''))
                if 'branch' in item:
                    b = item['branch']
                    keys(b, 'fromPlaceId reasonCode savedMin')
                    check(isinstance(b['fromPlaceId'], str) and b['fromPlaceId'] != item['placeId'])
                    check(known_ids is None or b['fromPlaceId'] in known_ids)
                    check(b['reasonCode'] in ('shorter_route', 'original_unavailable') and item['source'] == 'selected')
                    check(b['savedMin'] is None if b['reasonCode'] == 'original_unavailable'
                          else type(b['savedMin']) is int and 1 <= b['savedMin'] <= 1440)
                # Minutes from local midnight; bars may run until 24:00.
                check(type(item['startMin']) is int and type(item['endMin']) is int and 0 <= item['startMin'] <= item['endMin'] <= 1440)
                check(item['startMin'] >= previous_end)
                previous_end = item['endMin']
                check(item['placeId'] == id_ and type(item['aiAdded']) is bool and type(item['filled']) is bool)
                check(item['source'] in ('selected', 'rule_added', 'ai_added', 'meal_fill'))
                check(item['filled'] == (item['source'] == 'meal_fill'))
                check(item['aiAdded'] == (item['source'] in ('rule_added', 'ai_added')))
                check(item['reasonCode'] is None or isinstance(item['reasonCode'], str) and len(item['reasonCode']) <= 100)
                check(item['reason'] is None or isinstance(item['reason'], str) and len(item['reason']) <= 1000)

        if room['dataset'] == REAL_DATASET:
            check(bool(seen_ids))  # An empty real schedule is a retryable failure, not a candidate.
            p = candidate['planning']
            keys(p, 'status schedule_ready exchange_rate catalog_count scheduled_count unplaced_count must_satisfied must_veto_conflict_count empty_day_count reason_aggregation exclusion_reason_counts live_check ai_fill meal_fill' + (' ai_precheck' if 'ai_precheck' in p else ''))
            if 'ai_precheck' in p:
                audit = p['ai_precheck']
                keys(audit, 'version source status reason_code checked_at place_date_count allowed_place_date_count rejected_place_date_count evidence_digest')
                check(audit['version'] == 'somsom-place-precheck-v2')
                check((audit['source'], audit['status'], audit['reason_code']) in (
                    ('somsom','matched','matched'), ('mock','mock','mock'),
                    ('rule','fallback','unavailable'), ('rule','fallback','timeout'),
                    ('rule','fallback','input_limit'), ('rule','fallback','invalid_response'),
                    ('rule','fallback','disagreement')))
                check((audit['source'] == 'mock') == (p['live_check']['source'] == 'mock'))
                check(isinstance(audit['checked_at'], str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z', audit['checked_at']) is not None)
                check(isinstance(audit['evidence_digest'], str) and re.fullmatch(r'[a-f0-9]{64}', audit['evidence_digest']) is not None)
                for field in ('place_date_count', 'allowed_place_date_count', 'rejected_place_date_count'):
                    check(type(audit[field]) is int and 0 <= audit[field] <= 15000)
                check(audit['place_date_count'] == audit['allowed_place_date_count'] + audit['rejected_place_date_count'])
            keys(p['live_check'], 'source checked_on failed_place_count fetched_count reused_count')
            check(p['live_check']['source'] in ('google_places', 'mock'))
            check(all(type(p['live_check'][k]) is int and p['live_check'][k] >= 0 for k in ('failed_place_count', 'fetched_count', 'reused_count')))
            check(p['live_check']['checked_on'] is None or isinstance(p['live_check']['checked_on'], str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}', p['live_check']['checked_on']) is not None)
            keys(p['ai_fill'], 'source added_count')
            check(p['ai_fill']['source'] in ('ai_added', 'rule_added', 'off') and type(p['ai_fill']['added_count']) is int)
            check(p['ai_fill']['added_count'] == sum(i['aiAdded'] for d in days for i in d['items']))
            # 끼니 식당 자동 추가 (#88): 활동 시간에 걸친 끼니 창과, 그 창에 규칙으로 넣은 식당 수
            keys(p['meal_fill'], 'windows added_count')
            windows = p['meal_fill']['windows']
            check(isinstance(windows, list) and len(set(windows)) == len(windows))
            check(all(w in ('breakfast', 'lunch', 'dinner') for w in windows))
            check(type(p['meal_fill']['added_count']) is int)
            check(p['meal_fill']['added_count'] == sum(i['filled'] for d in days for i in d['items']))
            check(windows or not p['meal_fill']['added_count'])
            check(p['schedule_ready'] is False and type(p['must_satisfied']) is bool)
            for name in ('catalog_count', 'scheduled_count', 'unplaced_count', 'must_veto_conflict_count', 'empty_day_count'):
                check(type(p[name]) is int and 0 <= p[name] <= 100000)
            check(known_ids is None or p['catalog_count'] == len(known_ids))
            check(p['scheduled_count'] == len(seen_ids))
            check(p['scheduled_count'] + p['unplaced_count'] + p['must_veto_conflict_count'] <= p['catalog_count'])
            check(p['empty_day_count'] == sum(not d['placeIds'] for d in days))
            check(not p['must_veto_conflict_count'] or not p['must_satisfied'])
            needs_review = p['unplaced_count'] or not p['must_satisfied'] or p['empty_day_count']
            check(p['status'] == ('needs_review' if needs_review else 'model_checks_passed'))
            check(p['reason_aggregation'] == 'common_across_dates')
            reasons = p['exclusion_reason_counts']
            check(isinstance(reasons, dict) and len(reasons) <= 100)
            check(bool(reasons) == bool(p['unplaced_count']))
            for code, count in reasons.items():
                check(isinstance(code, str) and re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,99}', code) is not None)
                check(type(count) is int and 0 < count <= p['unplaced_count'])
            fx = p['exchange_rate']
            keys(fx, 'krw_per_jpy rounding as_of source provenance_status live_quote')
            check(isinstance(fx['krw_per_jpy'], str) and re.fullmatch(r'\d{1,6}(\.\d{1,6})?', fx['krw_per_jpy']) is not None)
            check(float(fx['krw_per_jpy']) > 0)
            check(fx['rounding'] == 'ROUND_HALF_UP to integer KRW' and fx['provenance_status'] == 'documented' and fx['live_quote'] is False)
            check(isinstance(fx['as_of'], str))
            try:
                check(date.fromisoformat(fx['as_of']).isoformat() == fx['as_of'])
            except ValueError:
                check(False)
            check(isinstance(fx['source'], str) and 0 < len(fx['source']) <= 10000)
    if room['dataset'] == REAL_DATASET:
        # The group fact is one shared snapshot; legacy snapshots omit it in all three.
        flags = [c['planning'].get('has_must') for c in cs]
        check(all(x is None for x in flags) or (all(type(x) is bool for x in flags) and len(set(flags)) == 1))
