#!/usr/bin/env python3
"""Linux Island AI quota probe tests.

Standard library only, with fake HTTP and fake Secret Service adapters: no real
credentials, no keyring, no network.
"""
import importlib.util
import json
import os
import stat
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PROBE_PATH = ROOT / 'extension/lib/ai_quota_probe.py'

spec = importlib.util.spec_from_file_location('ai_quota_probe', PROBE_PATH)
probe = importlib.util.module_from_spec(spec)
sys.modules['ai_quota_probe'] = probe
spec.loader.exec_module(probe)

NOW_MS = 1_700_000_000_000
CLIENT = {'client_id': 'cid.apps.googleusercontent.com', 'client_secret': 'shh',
          'token_uri': probe.TOKEN_URI}


class FakeKeyring:
    """Stands in for libsecret. Values are stored per (service, username)."""

    def __init__(self, unlock=False):
        self.unlock = unlock
        self.items = {}
        self.locked = set()
        self.available = True
        self.writes = 0
        self.fail_writes = False

    def lookup(self, service, username):
        if not self.available:
            raise probe.ProbeFailure('keyring_unavailable')
        key = (service, username)
        if key not in self.items:
            return None, 'missing'
        if key in self.locked:
            if not self.unlock:
                return None, 'locked'
            raise probe.ProbeFailure('keyring_locked')
        return self.items[key], 'ok'

    def store(self, service, username, label, payload):
        if not self.available:
            raise probe.ProbeFailure('keyring_unavailable')
        if self.fail_writes:
            raise probe.ProbeFailure('keyring_unavailable')
        key = (service, username)
        if key in self.locked:
            raise probe.ProbeFailure('keyring_locked')
        self.items[key] = json.dumps(payload)
        self.writes += 1


class FakeHttp:
    """Scripted HTTP adapter: each call pops the next response."""

    def __init__(self, responses, budget_s=12.0):
        self.responses = list(responses)
        self.calls = []
        self.deadline = 10 ** 9
        self.budget_s = budget_s

    def remaining(self):
        return 10 ** 6

    def post(self, url, headers, body, timeout=4.0):
        return self._respond(url, headers, body, 'POST')

    def get(self, url, headers, timeout=4.0):
        return self._respond(url, headers, None, 'GET')

    def _respond(self, url, headers, body, method):
        self.calls.append({'url': url, 'headers': dict(headers), 'body': body, 'method': method})
        if not self.responses:
            raise AssertionError('unexpected HTTP call to %s' % url)
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        if isinstance(item, probe.ProbeFailure):
            raise item
        return item


def quota_ok(fraction=0.8):
    payload = {
        'groups': [{
            'buckets': [{
                'bucketId': 'gemini-5h',
                'window': '5h',
                'displayName': 'Gemini',
                'remainingFraction': fraction,
                'resetTime': '2026-11-22T12:00:00Z',
            }],
        }],
    }
    return 200, json.dumps(payload).encode()


def token_ok(access='new-access', refresh=None, expires_in=3600):
    payload = {'access_token': access, 'expires_in': expires_in}
    if refresh is not None:
        payload['refresh_token'] = refresh
    return 200, json.dumps(payload).encode()


def native_item(access='old-access', refresh='native-refresh', email='a@example.com'):
    return json.dumps({
        'token': {'access_token': access, 'refresh_token': refresh},
        'id_token_email': email,
    })


class ProbeCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name)
        self.paths = probe.ProbePaths(
            home=str(self.home),
            cache_dir=str(self.home / 'cache'),
            config_file=str(self.home / 'config' / 'oauth.json'),
            omp_db=str(self.home / 'agent.db'),
            lock_path=str(self.home / 'cache' / 'ai-quota.lock'),
            state_path=str(self.home / 'cache' / 'ai-quota-state.json'),
        )
        self.keyring = FakeKeyring()
        self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item()

    def tearDown(self):
        self._tmp.cleanup()

    def ctx(self, responses, unlock=False, now_ms=NOW_MS):
        self.keyring.unlock = unlock
        http = FakeHttp(responses)
        return probe.ProbeContext(keyring=self.keyring, http=http, paths=self.paths,
                                  now_ms=now_ms, env={}), http

    def island(self):
        raw = self.keyring.items.get((probe.ISLAND_SERVICE, probe.ISLAND_USERNAME))
        return json.loads(raw) if raw else None


class ValidTokenTests(ProbeCase):
    def test_valid_token_makes_no_renewal_request(self):
        ctx, http = self.ctx([quota_ok()])
        entry = probe._collect_antigravity(ctx)
        self.assertEqual(len(http.calls), 1)
        self.assertTrue(http.calls[0]['url'].startswith(probe.QUOTA_URL))
        self.assertEqual(entry['value']['provider'], 'google-antigravity')
        self.assertEqual(len(entry['value']['limits']), 1)
        self.assertEqual(self.keyring.writes, 0)

    def test_unexpired_island_token_is_reused_without_exchange(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        record = probe._build_record(native, CLIENT, {
            'access_token': 'cached-access', 'refresh_token': 'native-refresh',
            'expires_at_ms': NOW_MS + 600_000,
        }, NOW_MS)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(record)
        ctx, http = self.ctx([quota_ok()])
        probe._collect_antigravity(ctx)
        self.assertEqual(len(http.calls), 1)
        self.assertEqual(http.calls[0]['headers']['Authorization'], 'Bearer cached-access')

    def test_island_token_for_another_account_is_ignored(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        record = probe._build_record(native, CLIENT, {
            'access_token': 'stale-other-account', 'refresh_token': 'r',
            'expires_at_ms': NOW_MS + 600_000,
        }, NOW_MS)
        record['source']['fingerprint'] = 'other'
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(record)
        ctx, http = self.ctx([quota_ok()])
        probe._collect_antigravity(ctx)
        self.assertEqual(http.calls[0]['headers']['Authorization'], 'Bearer old-access')


class RenewalTests(ProbeCase):
    def _record_near_expiry(self, expires_in_ms=30_000, refresh='native-refresh'):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        record = probe._build_record(native, CLIENT, {
            'access_token': 'expiring-access', 'refresh_token': refresh,
            'expires_at_ms': NOW_MS + expires_in_ms,
        }, NOW_MS)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(record)

    def test_expired_token_renews_then_fetches_quota(self):
        self._record_near_expiry()
        ctx, http = self.ctx([token_ok('fresh-access', refresh='rotated'), quota_ok(0.5)])
        probe._collect_antigravity(ctx)
        self.assertEqual(http.calls[0]['url'], probe.TOKEN_URI)
        self.assertIn(b'refresh_token=native-refresh', http.calls[0]['body'])
        self.assertEqual(http.calls[1]['headers']['Authorization'], 'Bearer fresh-access')
        record = self.island()
        self.assertEqual(record['access_token'], 'fresh-access')
        self.assertEqual(record['refresh_token'], 'rotated')
        self.assertEqual(record['expires_at_ms'], NOW_MS + 3_600_000)
        self.assertEqual(record['source']['kind'], 'keyring')

    def test_second_probe_reuses_saved_token(self):
        self._record_near_expiry()
        ctx, _ = self.ctx([token_ok('fresh-access'), quota_ok()])
        probe._collect_antigravity(ctx)
        # A later probe at the same instant sees a token with > 60 s left.
        ctx2, http2 = self.ctx([quota_ok()], now_ms=NOW_MS + 5_000)
        probe._collect_antigravity(ctx2)
        self.assertEqual(len(http2.calls), 1)
        self.assertEqual(http2.calls[0]['headers']['Authorization'], 'Bearer fresh-access')

    def test_missing_configuration_reports_and_never_exchanges(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native, CLIENT, {
                'access_token': 'expiring', 'refresh_token': 'native-refresh',
                'expires_at_ms': NOW_MS - 1,
            }, NOW_MS))
        # Drop the profile from the record: no other configuration exists.
        record = self.island()
        record.pop('client')
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(record)
        ctx, http = self.ctx([])
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe._collect_antigravity(ctx)
        self.assertEqual(caught.exception.code, 'oauth_config_missing')
        self.assertEqual([c['url'] for c in http.calls], [])

    def test_unknown_expiry_one_401_one_renewal_one_retry(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        record = probe._build_record(native, CLIENT, {
            'access_token': 'unknown-expiry', 'refresh_token': 'native-refresh',
            'expires_at_ms': None,
        }, NOW_MS)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(record)
        ctx, http = self.ctx([
            probe.HttpStatusError(401),
            token_ok('fresh-access'),
            quota_ok(),
        ])
        entry = probe._collect_antigravity(ctx)
        self.assertTrue(entry['value']['limits'])
        self.assertEqual(len(http.calls), 3)

    def test_second_401_stops_without_looping(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        record = probe._build_record(native, CLIENT, {
            'access_token': 'unknown-expiry', 'refresh_token': 'native-refresh',
            'expires_at_ms': None,
        }, NOW_MS)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(record)
        ctx, http = self.ctx([
            probe.HttpStatusError(401),
            token_ok('fresh-access'),
            probe.HttpStatusError(401),
        ])
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe._collect_antigravity(ctx)
        self.assertEqual(caught.exception.code, 'reauth_required')
        self.assertEqual(len(http.calls), 3)

    def test_missing_refresh_token_reports_reauth(self):
        self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item(refresh=None)
        ctx, http = self.ctx([probe.HttpStatusError(401)])
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe._collect_antigravity(ctx)
        self.assertEqual(caught.exception.code, 'reauth_required')
        self.assertEqual([c['url'] for c in http.calls], [probe.QUOTA_URL])

    def test_empty_refresh_in_response_keeps_existing(self):
        self._record_near_expiry()
        ctx, http = self.ctx([token_ok('fresh-access', refresh=''), quota_ok()])
        probe._collect_antigravity(ctx)
        self.assertEqual(self.island()['refresh_token'], 'native-refresh')

    def test_omitted_refresh_in_response_keeps_existing(self):
        self._record_near_expiry()
        ctx, http = self.ctx([token_ok('fresh-access'), quota_ok()])
        probe._collect_antigravity(ctx)
        self.assertEqual(self.island()['refresh_token'], 'native-refresh')

    def test_rotated_refresh_token_is_accepted(self):
        self._record_near_expiry()
        ctx, http = self.ctx([token_ok('fresh-access', refresh='rotated-2'), quota_ok()])
        probe._collect_antigravity(ctx)
        self.assertEqual(self.island()['refresh_token'], 'rotated-2')

    def test_invalid_grant_maps_to_reauth_not_revocation(self):
        self._record_near_expiry()
        body = json.dumps({'error': 'invalid_grant'}).encode()
        ctx, http = self.ctx([probe.HttpStatusError(400, json.loads(body))])
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe._collect_antigravity(ctx)
        self.assertEqual(caught.exception.code, 'reauth_required')
        self.assertEqual(self.island()['access_token'], 'expiring-access')

    def test_rejected_client_maps_to_oauth_client_invalid(self):
        self._record_near_expiry()
        ctx, http = self.ctx([probe.HttpStatusError(401, {'error': 'invalid_client'})])
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe._collect_antigravity(ctx)
        self.assertEqual(caught.exception.code, 'oauth_client_invalid')

    def test_terminal_failure_is_not_retried_until_source_changes(self):
        self._record_near_expiry()
        ctx, http = self.ctx([probe.HttpStatusError(400, {'error': 'invalid_grant'})])
        with self.assertRaises(probe.ProbeFailure):
            probe._collect_antigravity(ctx)
        # Next probe: memoized, so neither the exchange nor a doomed quota call
        # is repeated every 15 s.
        ctx2, http2 = self.ctx([])
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe._collect_antigravity(ctx2)
        self.assertEqual(caught.exception.code, 'reauth_required')
        self.assertEqual(http2.calls, [])

    def test_source_change_clears_the_memo(self):
        self._record_near_expiry()
        ctx, http = self.ctx([probe.HttpStatusError(400, {'error': 'invalid_grant'})])
        with self.assertRaises(probe.ProbeFailure):
            probe._collect_antigravity(ctx)
        # New sign-in: same account, new refresh token → new fingerprint.
        self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item(
            access='old-access', refresh='brand-new-refresh')
        # New sign-in = new source identity, so the record no longer matches:
        # the native access token is tried first, then renewed with the new
        # native refresh token.
        ctx2, http2 = self.ctx([probe.HttpStatusError(401), token_ok('fresh'), quota_ok()])
        probe._collect_antigravity(ctx2)
        self.assertEqual(http2.calls[1]['url'], probe.TOKEN_URI)
        self.assertIn(b'refresh_token=brand-new-refresh', http2.calls[1]['body'])


class CompatibilityInputTests(ProbeCase):
    """Existing environment/file client configuration still works, as one pair."""

    def test_env_pair_renews_without_an_island_record(self):
        # No Island record yet: the native token is tried, and a 401 renews
        # with the environment pair.
        ctx, http = self.ctx([probe.HttpStatusError(401), token_ok('fresh'), quota_ok()])
        ctx.env = {'GOOGLE_CLIENT_ID': 'env-id', 'GOOGLE_CLIENT_SECRET': 'env-secret'}
        probe._collect_antigravity(ctx)
        self.assertEqual(http.calls[1]['url'], probe.TOKEN_URI)
        self.assertIn(b'client_id=env-id', http.calls[1]['body'])

    def test_half_an_env_pair_is_not_a_configuration(self):
        # Unknown expiry: the quota call happens first, then the 401 finds no
        # complete pair, so no exchange is attempted.
        ctx, http = self.ctx([probe.HttpStatusError(401)])
        ctx.env = {'GOOGLE_CLIENT_ID': 'env-id'}
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe._collect_antigravity(ctx)
        self.assertEqual(caught.exception.code, 'oauth_config_missing')
        self.assertEqual([c['url'] for c in http.calls], [probe.QUOTA_URL])

    def test_config_file_pair_is_used_when_env_is_absent(self):
        os.makedirs(os.path.dirname(self.paths.config_file), exist_ok=True)
        with open(self.paths.config_file, 'w', encoding='utf-8') as handle:
            json.dump({'google_client_id': 'file-id', 'google_client_secret': 'file-secret'}, handle)
        ctx, http = self.ctx([probe.HttpStatusError(401), token_ok('fresh'), quota_ok()])
        probe._collect_antigravity(ctx)
        self.assertIn(b'client_id=file-id', http.calls[1]['body'])

    def test_partial_config_file_is_ignored(self):
        os.makedirs(os.path.dirname(self.paths.config_file), exist_ok=True)
        with open(self.paths.config_file, 'w', encoding='utf-8') as handle:
            json.dump({'google_client_id': 'file-id'}, handle)
        ctx, http = self.ctx([probe.HttpStatusError(401)])
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe._collect_antigravity(ctx)
        self.assertEqual(caught.exception.code, 'oauth_config_missing')
        self.assertEqual([c['url'] for c in http.calls], [probe.QUOTA_URL])

    def test_unknown_expiry_with_compat_config_renews_after_401(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        record = probe._build_record(native, CLIENT, {
            'access_token': 'unknown', 'refresh_token': 'native-refresh', 'expires_at_ms': None,
        }, NOW_MS)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(record)
        ctx, http = self.ctx([probe.HttpStatusError(401), token_ok('fresh'), quota_ok()])
        probe._collect_antigravity(ctx)
        self.assertEqual(len(http.calls), 3)
        self.assertEqual(self.island()['access_token'], 'fresh')


class AccountChangeTests(ProbeCase):
    def test_account_change_uses_the_new_native_refresh_token(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native, CLIENT, {
                'access_token': 'account-a-access', 'refresh_token': 'account-a-refresh',
                'expires_at_ms': NOW_MS + 600_000,
            }, NOW_MS))
        # Sign in as a different account: new native item, new refresh token.
        self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item(
            access='account-b-access', refresh='account-b-refresh', email='b@example.com')
        ctx, http = self.ctx([probe.HttpStatusError(401), token_ok('b-fresh'), quota_ok()])
        entry = probe._collect_antigravity(ctx)
        # The old account's access token is never sent.
        self.assertEqual(http.calls[0]['headers']['Authorization'], 'Bearer account-b-access')
        self.assertIn(b'refresh_token=account-b-refresh', http.calls[1]['body'])
        record = self.island()
        self.assertEqual(record['source']['account'], 'b@example.com')
        self.assertEqual(entry['value']['metadata']['email'], 'b@example.com')

    def test_signed_out_source_does_not_borrow_the_previous_token(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native, CLIENT, {
                'access_token': 'gone-access', 'refresh_token': 'gone-refresh',
                'expires_at_ms': NOW_MS + 600_000,
            }, NOW_MS))
        # The native credential disappears after the record was saved.
        self.keyring.items.pop((probe.NATIVE_SERVICE, probe.NATIVE_USERNAME))
        ctx, http = self.ctx([])
        self.assertIsNone(probe._collect_antigravity(ctx))
        self.assertEqual(http.calls, [])


class RejectedTokenTests(ProbeCase):
    """A 401 means the token is dead, whatever its recorded expiry says."""

    def test_401_renews_even_when_recorded_expiry_looks_valid(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        # Expiry far in the future, but Google rejects it.
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native, CLIENT, {
                'access_token': 'looks-valid-but-dead', 'refresh_token': 'native-refresh',
                'expires_at_ms': NOW_MS + 3_600_000,
            }, NOW_MS))
        ctx, http = self.ctx([
            probe.HttpStatusError(401),
            token_ok('fresh-access'),
            quota_ok(0.7),
        ])
        entry = probe._collect_antigravity(ctx)
        self.assertTrue(entry['value']['limits'])
        self.assertEqual([c['url'] for c in http.calls],
                         [probe.QUOTA_URL, probe.TOKEN_URI, probe.QUOTA_URL])
        self.assertEqual(http.calls[2]['headers']['Authorization'], 'Bearer fresh-access')
        self.assertEqual(self.island()['access_token'], 'fresh-access')

    def test_rejected_token_is_never_handed_back_from_the_lock(self):
        # Another probe saved a token with a valid expiry; ours was rejected.
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native, CLIENT, {
                'access_token': 'rejected-access', 'refresh_token': 'native-refresh',
                'expires_at_ms': NOW_MS + 3_600_000,
            }, NOW_MS))
        ctx, http = self.ctx([token_ok('fresh-access')])
        token = probe._renew_locked(ctx, native, rejected_token='rejected-access')
        self.assertEqual(token, 'fresh-access')
        self.assertEqual(len(http.calls), 1)
        self.assertEqual(http.calls[0]['url'], probe.TOKEN_URI)

    def test_unrejected_cached_token_is_still_reused(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native, CLIENT, {
                'access_token': 'cached-access', 'refresh_token': 'native-refresh',
                'expires_at_ms': NOW_MS + 3_600_000,
            }, NOW_MS))
        ctx, http = self.ctx([])
        self.assertEqual(probe._renew_locked(ctx, native, rejected_token=None), 'cached-access')
        self.assertEqual(http.calls, [])


class MissingEmailIdentityTests(ProbeCase):
    """No email means the refresh token is the only account identity."""

    def _record_for(self, native, access):
        return probe._build_record(native, CLIENT, {
            'access_token': access, 'refresh_token': native['refresh'],
            'expires_at_ms': NOW_MS + 3_600_000,
        }, NOW_MS)

    def test_two_accounts_without_email_have_different_fingerprints(self):
        ctx, _ = self.ctx([])
        self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item(
            refresh='refresh-a', email=None)
        first = probe._read_native(ctx)
        self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item(
            refresh='refresh-b', email=None)
        second = probe._read_native(ctx)
        self.assertNotEqual(first['fingerprint'], second['fingerprint'])
        self.assertFalse(probe._record_matches_source(
            {'source': {'fingerprint': first['fingerprint'],
                        'native_refresh': first['refresh_digest']}}, second))

    def test_account_switch_without_email_does_not_reuse_private_token(self):
        self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item(
            access='account-a-access', refresh='refresh-a', email=None)
        ctx, _ = self.ctx([])
        native_a = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            self._record_for(native_a, 'account-a-private'))

        # Same source kind, no email, different account.
        self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item(
            access='account-b-access', refresh='refresh-b', email=None)
        ctx, http = self.ctx([probe.HttpStatusError(401), token_ok('b-fresh'), quota_ok()])
        probe._collect_antigravity(ctx)
        self.assertEqual(http.calls[0]['headers']['Authorization'], 'Bearer account-b-access')
        self.assertIn(b'refresh_token=refresh-b', http.calls[1]['body'])
        self.assertEqual(self.island()['access_token'], 'b-fresh')

    def test_rotated_refresh_token_keeps_the_same_account_identity(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        record = self._record_for(native, 'cached-access')
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(record)
        # Google rotated the stored refresh token; the record is still ours.
        self.assertTrue(probe._record_matches_source(record, native))
        ctx, http = self.ctx([quota_ok()])
        probe._collect_antigravity(ctx)
        self.assertEqual(http.calls[0]['headers']['Authorization'], 'Bearer cached-access')


class CachedReportTests(ProbeCase):
    """OMP reports have no fetch time, so they can never count as live."""

    def _write_omp_cache(self, limits=None):
        import sqlite3
        conn = sqlite3.connect(self.paths.omp_db)
        conn.execute('CREATE TABLE cache (key TEXT, value TEXT)')
        entry = {
            'value': {
                'provider': 'google-antigravity',
                'limits': limits or [{
                    'id': 'google-antigravity:google:default:gemini-5h',
                    'window': {'durationMs': 18000000},
                    'amount': {'remainingFraction': 0.33},
                }],
            },
        }
        conn.execute('INSERT INTO cache VALUES (?,?)',
                     ('usage_cache:report:agy', json.dumps(entry)))
        conn.commit()
        conn.close()

    def test_undated_omp_antigravity_report_is_excluded(self):
        # The helper must drop the row outright: including it would let stale
        # numbers override verified quota and outlive the cache window.
        self.keyring.items.pop((probe.NATIVE_SERVICE, probe.NATIVE_USERNAME))
        self._write_omp_cache()
        ctx, http = self.ctx([])
        raw = ctx.probe()
        agy = [e for e in raw['ompCache']
               if (e.get('value') or e).get('provider') == 'google-antigravity']
        self.assertEqual(agy, [], 'undated OMP Antigravity rows never reach a snapshot')
        self.assertEqual(http.calls, [])

    def test_transient_error_with_omp_report_does_not_surface_it(self):
        self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item()
        self._write_omp_cache()
        ctx, http = self.ctx([probe.NetworkFailure('transport')])
        raw = ctx.probe()
        self.assertEqual(raw['errors']['antigravity'], 'network')
        agy = [e for e in raw['ompCache']
               if (e.get('value') or e).get('provider') == 'google-antigravity']
        self.assertEqual(agy, [], 'a transient failure surfaces the error, not old quota')

    def test_verified_quota_is_not_replaced_by_an_omp_report(self):
        # Reproduced: verified live 42%, then a network failure plus an undated
        # OMP report of 5% turned the card into 5%.
        self._write_omp_cache(limits=[{
            'id': 'google-antigravity:google:default:gemini-5h',
            'window': {'durationMs': 18000000},
            'amount': {'remainingFraction': 0.05},
        }])
        ctx, http = self.ctx([quota_ok(0.42)])
        live = ctx.probe()
        live_limits = live['ompCache'][0]['value']['limits']
        self.assertEqual(live_limits[0]['amount']['remainingFraction'], 0.42)

        ctx, http = self.ctx([probe.NetworkFailure('transport')])
        failed = ctx.probe()
        self.assertEqual(failed['errors']['antigravity'], 'network')
        agy = [e for e in failed['ompCache']
               if (e.get('value') or e).get('provider') == 'google-antigravity']
        self.assertEqual(agy, [], 'no 5% row may outrank the verified 42%')

    def test_live_fetch_is_not_marked_cache_only(self):
        self._write_omp_cache()
        ctx, http = self.ctx([quota_ok(0.55)])
        raw = ctx.probe()
        live = [e for e in raw['ompCache']
                if (e.get('value') or e).get('provider') == 'google-antigravity'
                and not (e.get('value') or e).get('cacheOnly')]
        self.assertEqual(len(live), 1, 'the fresh reading must be distinguishable')
        self.assertEqual(live[0]['value']['limits'][0]['amount']['remainingFraction'], 0.55)


class CacheExpiryTests(ProbeCase):
    """Only the last verified reading may be preserved, and only within its TTL."""

    def _live_then_transient(self):
        # The collector's TTL lives in JS/Qt; here we assert the helper never
        # hands a collector a stale row to preserve in the first place.
        ctx, _ = self.ctx([quota_ok(0.42)])
        live = ctx.probe()
        self.assertEqual(live['ompCache'][0]['value']['limits'][0]['amount']['remainingFraction'], 0.42)
        ctx, _ = self.ctx([probe.NetworkFailure('transport')])
        failed = ctx.probe()
        self.assertEqual(failed['errors']['antigravity'], 'network')
        self.assertEqual(
            [e for e in failed['ompCache']
             if (e.get('value') or e).get('provider') == 'google-antigravity'],
            [])
        return live, failed

    def test_failed_probe_carries_no_quota_to_preserve(self):
        self._live_then_transient()

    def test_omp_rows_are_dropped_even_without_a_native_credential(self):
        # No credential, no error: the OMP row still must not appear as quota.
        self.keyring.items.pop((probe.NATIVE_SERVICE, probe.NATIVE_USERNAME))
        import sqlite3
        conn = sqlite3.connect(self.paths.omp_db)
        conn.execute('CREATE TABLE cache (key TEXT, value TEXT)')
        conn.execute('INSERT INTO cache VALUES (?,?)', ('usage_cache:report:agy', json.dumps({
            'value': {
                'provider': 'google-antigravity',
                'limits': [{'id': 'gemini-5h', 'window': {'durationMs': 18000000},
                            'amount': {'remainingFraction': 0.05}}],
            },
        })))
        conn.commit()
        conn.close()
        ctx, http = self.ctx([])
        raw = ctx.probe()
        self.assertEqual(raw['ompCache'], [])
        self.assertNotIn('antigravity', raw['errors'])


class SetupConcurrencyTests(ProbeCase):
    def _client_file(self):
        path = self.home / 'oauth-client.json'
        path.write_text(json.dumps({'installed': CLIENT}))
        os.chmod(path, 0o600)
        return str(path)

    def test_account_change_during_setup_saves_nothing(self):
        path = self._client_file()
        ctx, http = self.ctx([token_ok('setup-access')], unlock=True)
        original_exchange = probe._exchange

        def exchange_then_switch(context, client, refresh):
            tokens = original_exchange(context, client, refresh)
            # The user signs in to another account while Google is answering.
            self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item(
                access='b-access', refresh='b-refresh', email='b@example.com')
            return tokens

        probe._exchange = exchange_then_switch
        try:
            with self.assertRaises(probe.ProbeFailure) as caught:
                probe.configure_antigravity(path, keyring=ctx.keyring, http=ctx.http,
                                            paths=self.paths, now_ms=NOW_MS, env={})
        finally:
            probe._exchange = original_exchange
        self.assertEqual(caught.exception.code, 'source_changed')
        self.assertIsNone(self.island(), 'setup must not save for the previous account')
        self.assertEqual(self.keyring.writes, 0)

    def test_setup_holds_the_renewal_lock(self):
        path = self._client_file()
        ctx, http = self.ctx([token_ok('setup-access')], unlock=True)
        observed = {}
        original = probe.ProcessLock

        class ProbeLock:
            def __init__(inner, lock_path):
                inner.inner = original(lock_path)

            def __enter__(inner):
                observed['locked'] = True
                return inner.inner.__enter__()

            def __exit__(inner, *exc):
                return inner.inner.__exit__(*exc)

        probe.ProcessLock = ProbeLock
        try:
            probe.configure_antigravity(path, keyring=ctx.keyring, http=ctx.http,
                                        paths=self.paths, now_ms=NOW_MS, env={})
        finally:
            probe.ProcessLock = original
        self.assertTrue(observed.get('locked'), 'setup must take the renewal lock')


class ReviewReproductionTests(ProbeCase):
    """Exact reproductions from the review, kept as regressions."""

    def test_two_quota_requests_zero_refreshes_then_reauth_is_fixed(self):
        # Reproduced: cached token with a valid expiry, rejected twice, and no
        # refresh ever attempted. One 401 must now produce exactly one refresh.
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native, CLIENT, {
                'access_token': 'dead-but-unexpired', 'refresh_token': 'native-refresh',
                'expires_at_ms': NOW_MS + 7 * 24 * 3600 * 1000,
            }, NOW_MS))
        ctx, http = self.ctx([probe.HttpStatusError(401), token_ok('fresh'), quota_ok()])
        probe._collect_antigravity(ctx)
        token_calls = [c for c in http.calls if c['url'] == probe.TOKEN_URI]
        quota_calls = [c for c in http.calls if c['url'] == probe.QUOTA_URL]
        self.assertEqual(len(token_calls), 1, 'exactly one refresh')
        self.assertEqual(len(quota_calls), 2, 'original + one retry, never more')

    def test_account_switch_without_email_does_not_reuse_private_token(self):
        # Reproduced: no email in either id_token, so identity collapsed.
        self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item(
            access='a-access', refresh='a-refresh', email=None)
        ctx, _ = self.ctx([])
        native_a = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native_a, CLIENT, {
                'access_token': 'a-private', 'refresh_token': 'a-refresh',
                'expires_at_ms': NOW_MS + 3_600_000,
            }, NOW_MS))
        self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item(
            access='b-access', refresh='b-refresh', email=None)
        ctx, http = self.ctx([quota_ok()])
        probe._collect_antigravity(ctx)
        self.assertEqual(http.calls[0]['headers']['Authorization'], 'Bearer b-access',
                         "account B must not use account A's private token")

    def test_omp_row_during_transient_error_never_reaches_a_snapshot(self):
        # Reproduced in both collectors: connected=true, cached=false, timestamp
        # reset to now. The helper must drop the row, not merely flag it.
        self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item()
        import sqlite3
        conn = sqlite3.connect(self.paths.omp_db)
        conn.execute('CREATE TABLE cache (key TEXT, value TEXT)')
        conn.execute('INSERT INTO cache VALUES (?,?)', ('usage_cache:report:x', json.dumps({
            'value': {
                'provider': 'google-antigravity',
                'limits': [{'id': 'gemini-5h', 'window': {'durationMs': 18000000},
                            'amount': {'remainingFraction': 0.4}}],
            },
        })))
        conn.commit()
        conn.close()
        ctx, http = self.ctx([probe.NetworkFailure('transport')])
        raw = ctx.probe()
        rows = [e for e in raw['ompCache']
                if (e.get('value') or e).get('provider') == 'google-antigravity']
        self.assertEqual(rows, [], 'an undated OMP row must not reach a snapshot')

    def test_setup_under_account_change_reports_source_changed(self):
        path = self.home / 'oauth-client.json'
        path.write_text(json.dumps({'installed': CLIENT}))
        os.chmod(path, 0o600)
        ctx, http = self.ctx([token_ok('setup-access')], unlock=True)
        original_exchange = probe._exchange

        def exchange_then_switch(context, client, refresh):
            tokens = original_exchange(context, client, refresh)
            self.keyring.items[(probe.NATIVE_SERVICE, probe.NATIVE_USERNAME)] = native_item(
                refresh='other-refresh', email='other@example.com')
            return tokens

        probe._exchange = exchange_then_switch
        try:
            with self.assertRaises(probe.ProbeFailure) as caught:
                probe.configure_antigravity(str(path), keyring=ctx.keyring, http=ctx.http,
                                            paths=self.paths, now_ms=NOW_MS, env={})
        finally:
            probe._exchange = original_exchange
        self.assertEqual(caught.exception.code, 'source_changed')
        self.assertIsNone(self.island())


class QuotaFailureTests(ProbeCase):
    def _assert_code(self, response, code):
        ctx, _ = self.ctx([response])
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe._collect_antigravity(ctx)
        self.assertEqual(caught.exception.code, code)

    def test_forbidden_is_separate(self):
        self._assert_code(probe.HttpStatusError(403), 'forbidden')

    def test_rate_limited(self):
        self._assert_code(probe.HttpStatusError(429), 'rate_limited')

    def test_server_error(self):
        self._assert_code(probe.HttpStatusError(503), 'service_unavailable')

    def test_transport_failure(self):
        self._assert_code(probe.NetworkFailure('transport'), 'network')

    def test_malformed_json(self):
        self._assert_code((200, b'not json'), 'invalid_response')

    def test_empty_buckets(self):
        self._assert_code((200, json.dumps({'groups': []}).encode()), 'invalid_response')


class KeyringTests(ProbeCase):
    def test_locked_keyring_is_reported_and_never_unlocked_by_polling(self):
        self.keyring.locked.add((probe.NATIVE_SERVICE, probe.NATIVE_USERNAME))
        ctx, http = self.ctx([])
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe._collect_antigravity(ctx)
        self.assertEqual(caught.exception.code, 'keyring_locked')
        self.assertEqual(http.calls, [])

    def test_unavailable_keyring_is_reported(self):
        self.keyring.available = False
        ctx, _ = self.ctx([])
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe._collect_antigravity(ctx)
        self.assertEqual(caught.exception.code, 'keyring_unavailable')

    def test_failed_private_write_reports_keyring_unavailable(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native, CLIENT, {
                'access_token': 'expiring', 'refresh_token': 'native-refresh',
                'expires_at_ms': NOW_MS - 1,
            }, NOW_MS))
        self.keyring.fail_writes = True
        ctx, http = self.ctx([token_ok('fresh'), quota_ok()])
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe._collect_antigravity(ctx)
        self.assertEqual(caught.exception.code, 'keyring_unavailable')


class SourceSelectionTests(ProbeCase):
    def test_disabled_omp_credential_is_excluded(self):
        self.keyring.items.pop((probe.NATIVE_SERVICE, probe.NATIVE_USERNAME))
        import sqlite3
        conn = sqlite3.connect(self.paths.omp_db)
        conn.execute('CREATE TABLE auth_credentials (provider TEXT, data TEXT, '
                     'disabled_cause TEXT, updated_at INTEGER)')
        conn.execute('INSERT INTO auth_credentials VALUES (?,?,?,?)',
                     ('google-antigravity', json.dumps({'access': 'omp-access', 'refresh': 'r'}), 'expired', 1))
        conn.commit()
        conn.close()
        ctx, http = self.ctx([])
        self.assertIsNone(probe._read_native(ctx))
        raw = ctx.probe()
        self.assertNotIn('antigravity', raw['errors'])

    def test_omp_credential_is_used_when_keyring_has_none(self):
        self.keyring.items.pop((probe.NATIVE_SERVICE, probe.NATIVE_USERNAME))
        import sqlite3
        conn = sqlite3.connect(self.paths.omp_db)
        conn.execute('CREATE TABLE auth_credentials (provider TEXT, data TEXT, '
                     'disabled_cause TEXT, updated_at INTEGER)')
        conn.execute('INSERT INTO auth_credentials VALUES (?,?,?,?)',
                     ('google-antigravity',
                      json.dumps({'access': 'omp-access', 'refresh': 'omp-refresh', 'email': 'o@example.com'}),
                      None, 1))
        conn.commit()
        conn.close()
        ctx, http = self.ctx([quota_ok()])
        entry = probe._collect_antigravity(ctx)
        self.assertEqual(http.calls[0]['headers']['Authorization'], 'Bearer omp-access')
        self.assertEqual(entry['value']['metadata']['email'], 'o@example.com')

    def test_sign_out_drops_the_cached_island_token(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native, CLIENT, {
                'access_token': 'cached', 'refresh_token': 'r', 'expires_at_ms': NOW_MS + 600_000,
            }, NOW_MS))
        self.keyring.items.pop((probe.NATIVE_SERVICE, probe.NATIVE_USERNAME))
        ctx, http = self.ctx([])
        raw = ctx.probe()
        self.assertNotIn('antigravity', raw['errors'])
        self.assertEqual([c['url'] for c in http.calls], [])


class SetupTests(ProbeCase):
    def _client_file(self, payload=None, mode=0o600):
        path = self.home / 'oauth-client.json'
        path.write_text(json.dumps(payload if payload is not None else {'installed': CLIENT}))
        os.chmod(path, mode)
        return str(path)

    def test_successful_setup_persists_privately(self):
        path = self._client_file()
        ctx, http = self.ctx([token_ok('setup-access', refresh='rotated')], unlock=True)
        result = probe.configure_antigravity(path, keyring=ctx.keyring, http=ctx.http,
                                             paths=self.paths, now_ms=NOW_MS, env={})
        self.assertTrue(result['saved'])
        record = self.island()
        self.assertEqual(record['access_token'], 'setup-access')
        self.assertEqual(record['refresh_token'], 'rotated')
        self.assertEqual(record['client']['client_id'], CLIENT['client_id'])
        self.assertEqual(record['source']['kind'], 'keyring')
        self.assertEqual(len(http.calls), 1)

    def test_failed_setup_preserves_previous_record(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        previous = probe._build_record(native, CLIENT, {
            'access_token': 'working', 'refresh_token': 'native-refresh', 'expires_at_ms': NOW_MS + 900_000,
        }, NOW_MS)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(previous)
        path = self._client_file()
        ctx, http = self.ctx([probe.HttpStatusError(400, {'error': 'invalid_grant'})], unlock=True)
        with self.assertRaises(probe.ProbeFailure):
            probe.configure_antigravity(path, keyring=ctx.keyring, http=ctx.http,
                                        paths=self.paths, now_ms=NOW_MS, env={})
        self.assertEqual(self.island()['access_token'], 'working')
        self.assertEqual(self.keyring.writes, 0)

    def test_setup_rejects_group_readable_client_file(self):
        path = self._client_file(mode=0o644)
        ctx, _ = self.ctx([])
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe.configure_antigravity(path, keyring=ctx.keyring, http=ctx.http,
                                        paths=self.paths, now_ms=NOW_MS, env={})
        self.assertEqual(caught.exception.code, 'client_file_invalid')

    def test_setup_rejects_relative_path(self):
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe.load_client_profile('oauth-client.json')
        self.assertEqual(caught.exception.code, 'client_file_invalid')

    def test_setup_rejects_web_client(self):
        path = self._client_file({'web': CLIENT})
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe.load_client_profile(path)
        self.assertEqual(caught.exception.code, 'oauth_client_invalid')

    def test_setup_rejects_foreign_token_endpoint(self):
        client = dict(CLIENT, token_uri='https://evil.example/token')
        path = self._client_file({'installed': client})
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe.load_client_profile(path)
        self.assertEqual(caught.exception.code, 'oauth_client_invalid')

    def test_setup_requires_a_native_credential(self):
        self.keyring.items.pop((probe.NATIVE_SERVICE, probe.NATIVE_USERNAME))
        path = self._client_file()
        ctx, _ = self.ctx([], unlock=True)
        with self.assertRaises(probe.ProbeFailure) as caught:
            probe.configure_antigravity(path, keyring=ctx.keyring, http=ctx.http,
                                        paths=self.paths, now_ms=NOW_MS, env={})
        self.assertEqual(caught.exception.code, 'no_credential')


class ConcurrencyTests(ProbeCase):
    def test_two_probes_exchange_only_once(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native, CLIENT, {
                'access_token': 'expiring', 'refresh_token': 'native-refresh',
                'expires_at_ms': NOW_MS - 1,
            }, NOW_MS))
        calls = []
        lock = threading.Lock()

        class SlowHttp(FakeHttp):
            def post(inner, url, headers, body, timeout=4.0):
                with lock:
                    calls.append(url)
                if url == probe.TOKEN_URI:
                    threading.Event().wait(0.05)
                    return token_ok('fresh-access')
                return quota_ok()

        results = []

        def run():
            http = SlowHttp([])
            ctx = probe.ProbeContext(keyring=self.keyring, http=http, paths=self.paths,
                                     now_ms=NOW_MS, env={})
            try:
                results.append(probe._collect_antigravity(ctx))
            except Exception as error:  # pragma: no cover - assertion below
                results.append(error)

        threads = [threading.Thread(target=run) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(calls.count(probe.TOKEN_URI), 1, calls)
        self.assertEqual(len(results), 2)
        self.assertTrue(all(isinstance(r, dict) for r in results), results)


class LifecycleTests(ProbeCase):
    """The card's completion gate: renew, fetch, then reuse the saved token."""

    def test_expired_fixture_renews_and_next_probe_reuses_the_token(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native, CLIENT, {
                'access_token': 'expired', 'refresh_token': 'native-refresh',
                'expires_at_ms': NOW_MS - 1,
            }, NOW_MS))

        first, http_first = self.ctx([token_ok('fresh-access'), quota_ok(0.42)])
        raw = first.probe()
        self.assertEqual(raw['ompCache'][0]['value']['limits'][0]['amount']['remainingFraction'], 0.42)
        self.assertEqual([c['url'] for c in http_first.calls], [probe.TOKEN_URI, probe.QUOTA_URL])

        # A second collector start (new context, same keyring/cache) reuses it.
        second, http_second = self.ctx([quota_ok(0.42)], now_ms=NOW_MS + 1_000)
        raw_again = second.probe()
        self.assertEqual([c['url'] for c in http_second.calls], [probe.QUOTA_URL])
        self.assertEqual(raw_again['ompCache'][0]['value']['limits'][0]['amount']['remainingFraction'], 0.42)
        self.assertEqual(self.island()['access_token'], 'fresh-access')


class TransportTests(ProbeCase):
    """Request shapes must match what each upstream endpoint expects."""

    def test_codex_usage_is_a_get(self):
        # No Antigravity source, so the scripted response belongs to Codex.
        self.keyring.items.pop((probe.NATIVE_SERVICE, probe.NATIVE_USERNAME))
        codex_dir = self.home / '.codex'
        codex_dir.mkdir()
        (codex_dir / 'auth.json').write_text(json.dumps({
            'tokens': {'access_token': 'codex-access', 'account_id': 'acct-1'},
        }))
        ctx, http = self.ctx([(200, json.dumps({
            'rate_limit': {
                'primary_window': {'used_percent': 10, 'limit_window_seconds': 18000,
                                   'reset_at': 1_700_000_100},
                'secondary_window': {'used_percent': 20, 'limit_window_seconds': 604800,
                                     'reset_at': 1_700_000_200},
            },
            'email': 'c@example.com',
        }).encode())])
        raw = ctx.probe()
        self.assertEqual(http.calls[0]['url'], 'https://chatgpt.com/backend-api/wham/usage')
        self.assertEqual(http.calls[0]['method'], 'GET')
        self.assertEqual(http.calls[0]['headers']['OpenAI-Account'], 'acct-1')
        self.assertEqual(raw['deviceCodex']['primary']['used_percent'], 10)

    def test_quota_and_token_calls_are_posts(self):
        ctx, http = self.ctx([probe.HttpStatusError(401), token_ok('fresh'), quota_ok()])
        ctx.env = {'GOOGLE_CLIENT_ID': 'id', 'GOOGLE_CLIENT_SECRET': 'secret'}
        probe._collect_antigravity(ctx)
        self.assertEqual([c['method'] for c in http.calls], ['POST', 'POST', 'POST'])


class OutputTests(ProbeCase):
    def test_probe_output_carries_no_secrets(self):
        ctx, _ = self.ctx([token_ok('fresh-secret-access', refresh='rotated-secret'), quota_ok()])
        native = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native, CLIENT, {
                'access_token': 'expiring', 'refresh_token': 'native-refresh',
                'expires_at_ms': NOW_MS - 1,
            }, NOW_MS))
        ctx, http = self.ctx([token_ok('fresh-secret-access', refresh='rotated-secret'), quota_ok()])
        raw = ctx.probe()
        text = json.dumps(raw)
        for secret in ('fresh-secret-access', 'rotated-secret', 'native-refresh',
                       CLIENT['client_secret'], 'old-access'):
            self.assertNotIn(secret, text)

    def test_codex_and_claude_survive_antigravity_failure(self):
        ctx, http = self.ctx([probe.HttpStatusError(403)])
        raw = ctx.probe()
        self.assertEqual(raw['errors']['antigravity'], 'forbidden')
        self.assertIn('deviceCodex', raw)
        self.assertIn('claudeLocal', raw)

    def test_no_native_credential_is_reported_as_offline_not_an_error(self):
        # Signing out is not a failure to explain; it is simply no session.
        self.keyring.items.pop((probe.NATIVE_SERVICE, probe.NATIVE_USERNAME))
        ctx, http = self.ctx([])
        raw = ctx.probe()
        self.assertNotIn('antigravity', raw['errors'])
        self.assertEqual(http.calls, [])

    def test_probe_never_prints_credentials(self):
        ctx, _ = self.ctx([])
        native = probe._read_native(ctx)
        self.keyring.items[(probe.ISLAND_SERVICE, probe.ISLAND_USERNAME)] = json.dumps(
            probe._build_record(native, CLIENT, {
                'access_token': 'expiring', 'refresh_token': 'native-refresh',
                'expires_at_ms': NOW_MS - 1,
            }, NOW_MS))
        ctx, http = self.ctx([token_ok('fresh-secret', refresh='rotated-secret'), quota_ok()])
        raw = ctx.probe()
        self.assertNotIn('fresh-secret', json.dumps(raw))


class CommandLineTests(ProbeCase):
    """The setup command must be usable from a shell without leaking values."""

    def _client_file(self):
        path = self.home / 'oauth-client.json'
        path.write_text(json.dumps({'installed': CLIENT}))
        os.chmod(path, 0o600)
        return str(path)

    def test_setup_without_client_file_fails(self):
        code = probe.main(['--configure-antigravity'])
        self.assertEqual(code, 2)

    def test_setup_reports_failure_without_credentials(self):
        code = probe.main(['--configure-antigravity', '--client-file', str(self.home / 'missing.json')])
        self.assertEqual(code, 1)

    def test_probe_mode_prints_one_json_object(self):
        import contextlib
        import io
        buffer = io.StringIO()
        original = probe.ProbeContext
        test_home = str(self.home)

        class StubContext(original):
            def __init__(inner, **kwargs):
                kwargs.setdefault('keyring', FakeKeyring())
                kwargs.setdefault('http', FakeHttp([]))
                kwargs.setdefault('paths', probe.ProbePaths(home=test_home))
                kwargs.setdefault('env', {})
                super().__init__(**kwargs)

        probe.ProbeContext = StubContext
        try:
            with contextlib.redirect_stdout(buffer):
                code = probe.main([])
        finally:
            probe.ProbeContext = original
        self.assertEqual(code, 0)
        payload = json.loads(buffer.getvalue())
        self.assertIn('ompCache', payload)
        self.assertIn('errors', payload)


if __name__ == '__main__':
    unittest.main(verbosity=2)
