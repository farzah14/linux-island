#!/usr/bin/env python3
"""Linux Island AI quota probe (single implementation for GNOME and Qt).

Default mode prints one JSON object with the raw quota sources:

    python3 ai_quota_probe.py

Explicit OAuth setup (may unlock the keyring, never runs during polling):

    python3 ai_quota_probe.py --configure-antigravity \
        --client-file /absolute/private/oauth-client.json

Credential rules:
  * The native Antigravity credential is re-read on every probe.
  * Renewed tokens live only in Linux Island's own Secret Service item
    (service=linux-island, username=antigravity).
  * Nothing secret is ever printed, passed as an argument, or written to the
    quota cache.
"""

import argparse
import datetime
import glob
import hashlib
import http.client
import json
import os
import socket
import sqlite3
import stat
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field

ISLAND_SERVICE = 'linux-island'
ISLAND_USERNAME = 'antigravity'
ISLAND_LABEL = 'Linux Island Antigravity quota sync'
NATIVE_SERVICE = 'gemini'
NATIVE_USERNAME = 'antigravity'
TOKEN_URI = 'https://oauth2.googleapis.com/token'
QUOTA_URL = 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary'
USER_AGENT = 'antigravity/hub/2.26.0 (aidev_client; os_type=linux; arch=amd64; cl=1005016104)'
REFRESH_MARGIN_MS = 60 * 1000
RECORD_VERSION = 1

# Terminal renewal failures: retrying the same exchange every 15 s only burns
# requests, so the fingerprint is remembered until the source or profile moves.
TERMINAL_RENEWAL = frozenset({'oauth_config_missing', 'oauth_client_invalid', 'reauth_required'})


class ProbeFailure(Exception):
    """A classified failure; `.code` is the error code the UI maps."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


class HttpStatusError(Exception):
    def __init__(self, status, payload=None):
        super().__init__(str(status))
        self.status = status
        self.payload = payload if isinstance(payload, dict) else None


class NetworkFailure(Exception):
    pass


# --------------------------------------------------------------------------
# Paths
# --------------------------------------------------------------------------

@dataclass
class ProbePaths:
    home: str = field(default_factory=lambda: os.path.expanduser('~'))
    cache_dir: str = ''
    config_file: str = ''
    omp_db: str = ''
    lock_path: str = ''
    state_path: str = ''

    def __post_init__(self):
        if not self.cache_dir:
            base = os.environ.get('XDG_CACHE_HOME') or os.path.join(self.home, '.cache')
            self.cache_dir = os.path.join(base, 'linux-island')
        if not self.config_file:
            base = os.environ.get('XDG_CONFIG_HOME') or os.path.join(self.home, '.config')
            self.config_file = os.path.join(base, 'linux-island', 'oauth.json')
        if not self.omp_db:
            self.omp_db = os.path.join(self.home, '.omp', 'agent', 'agent.db')
        if not self.lock_path:
            self.lock_path = os.path.join(self.cache_dir, 'ai-quota.lock')
        if not self.state_path:
            self.state_path = os.path.join(self.cache_dir, 'ai-quota-state.json')


def _ensure_private_dir(path):
    os.makedirs(path, mode=0o700, exist_ok=True)
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass


# --------------------------------------------------------------------------
# Secret Service
# --------------------------------------------------------------------------

class KeyringAdapter:
    """Thin libsecret wrapper.

    `unlock` is False for polling: an unlocked keyring must never be requested
    from a background probe. Only explicit setup passes True.
    """

    def __init__(self, unlock=False):
        self.unlock = unlock
        self._service = None
        self._Secret = None

    def _svc(self):
        if self._service is not None:
            return self._service
        try:
            import gi
            gi.require_version('Secret', '1')
            from gi.repository import Secret
            service = Secret.Service.get_sync(Secret.ServiceFlags.OPEN_SESSION, None)
        except Exception:
            raise ProbeFailure('keyring_unavailable')
        if service is None:
            raise ProbeFailure('keyring_unavailable')
        self._Secret = Secret
        self._service = service
        return service

    def _schema(self):
        Secret = self._Secret
        return Secret.Schema.new(
            'org.freedesktop.Secret.Generic',
            Secret.SchemaFlags.NONE,
            {
                'service': Secret.SchemaAttributeType.STRING,
                'username': Secret.SchemaAttributeType.STRING,
            },
        )

    def _items(self, service, attrs):
        # SearchFlags.NONE on purpose: LOAD_SECRETS may prompt on a locked
        # collection, and polling must never trigger an unlock prompt.
        return service.search_sync(self._schema(), attrs, self._Secret.SearchFlags.NONE, None) or []

    def lookup(self, service, username):
        """Return (payload, state) with state in ok / missing / locked."""
        try:
            svc = self._svc()
            attrs = {'service': service, 'username': username}
            items = self._items(svc, attrs)
        except ProbeFailure:
            raise
        except Exception:
            raise ProbeFailure('keyring_unavailable')
        if not items:
            return None, 'missing'
        if any(item.get_locked() for item in items):
            if not self.unlock:
                return None, 'locked'
            try:
                _, unlocked = svc.unlock_sync(items, None)
            except Exception:
                raise ProbeFailure('keyring_locked')
            if not unlocked:
                return None, 'locked'
        for item in items:
            if item.get_locked():
                continue
            try:
                if item.get_secret() is None:
                    item.load_secret_sync(None)
                secret = item.get_secret()
                if secret is None:
                    continue
                return secret.get_text(), 'ok'
            except Exception:
                continue
        return None, 'locked' if any(item.get_locked() for item in items) else 'missing'

    def store(self, service, username, label, payload):
        try:
            svc = self._svc()
            Secret = self._Secret
            attrs = {'service': service, 'username': username}
            if not self.unlock:
                collection = Secret.Collection.for_alias_sync(
                    svc, Secret.COLLECTION_DEFAULT, Secret.CollectionFlags.NONE, None)
                if collection is not None and collection.get_locked():
                    raise ProbeFailure('keyring_locked')
            text = json.dumps(payload, ensure_ascii=True, sort_keys=True)
            value = Secret.Value.new(text, len(text), 'text/plain')
            ok = svc.store_sync(self._schema(), attrs, Secret.COLLECTION_DEFAULT, label, value, None)
        except ProbeFailure:
            raise
        except Exception:
            raise ProbeFailure('keyring_unavailable')
        if not ok:
            raise ProbeFailure('keyring_unavailable')


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------

class HttpAdapter:
    """POST JSON/form bodies with one shared deadline for the whole probe."""

    def __init__(self, budget_s=12.0, clock=time.monotonic):
        self._clock = clock
        self.deadline = clock() + max(0.1, float(budget_s))

    def remaining(self):
        return max(0.0, self.deadline - self._clock())

    def post(self, url, headers, body, timeout=4.0):
        return self.request(url, headers, body=body, timeout=timeout, method='POST')

    def get(self, url, headers, timeout=4.0):
        return self.request(url, headers, body=None, timeout=timeout, method='GET')

    def request(self, url, headers, body=None, timeout=4.0, method='GET'):
        budget = self.remaining()
        if budget <= 0:
            raise NetworkFailure('deadline exceeded')
        attempt_timeout = max(0.5, min(float(timeout), budget))
        request = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=attempt_timeout) as response:
                return int(getattr(response, 'status', 200)), response.read()
        except urllib.error.HTTPError as error:
            payload = None
            try:
                payload = json.loads(error.read().decode('utf-8', 'replace'))
            except Exception:
                payload = None
            raise HttpStatusError(error.code, payload)
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError,
                http.client.HTTPException):
            raise NetworkFailure('transport')


def _prefer_ipv4():
    """Prefer A records: a broken IPv6 route stalls every Google connect ~11 s."""
    original = socket.getaddrinfo

    def prefer_ipv4(host, port, family=0, type=0, proto=0, flags=0):
        try:
            infos = original(host, port, socket.AF_INET, type, proto, flags)
            if infos:
                return infos
        except Exception:
            pass
        return original(host, port, family, type, proto, flags)

    socket.getaddrinfo = prefer_ipv4


# --------------------------------------------------------------------------
# Process lock / terminal-failure memo
# --------------------------------------------------------------------------

class ProcessLock:
    """One advisory lock shared by GNOME and Qt probes for renewal + saves."""

    def __init__(self, path):
        self.path = path
        self._handle = None

    def __enter__(self):
        _ensure_private_dir(os.path.dirname(self.path))
        self._handle = open(self.path, 'a+')
        try:
            import fcntl
            fcntl.flock(self._handle.fileno(), fcntl.LOCK_EX)
        except Exception:
            pass
        return self

    def __exit__(self, *exc_info):
        try:
            if self._handle is not None:
                try:
                    import fcntl
                    fcntl.flock(self._handle.fileno(), fcntl.LOCK_UN)
                except Exception:
                    pass
                self._handle.close()
        finally:
            self._handle = None
        return False


def _read_state(paths):
    try:
        with open(paths.state_path, 'r', encoding='utf-8') as handle:
            data = json.load(handle)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_state(paths, data):
    _ensure_private_dir(os.path.dirname(paths.state_path))
    try:
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(paths.state_path))
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            json.dump(data, handle, ensure_ascii=True)
        os.chmod(tmp, 0o600)
        os.replace(tmp, paths.state_path)
    except Exception:
        pass


def _digest(*parts):
    return hashlib.sha256(('\x1f'.join(str(p or '') for p in parts)).encode('utf-8')).hexdigest()[:32]


def _memo_key(native, client):
    client_fp = _digest(client.get('client_id'), client.get('client_secret')) if client else 'none'
    return _digest('v1', native.get('fingerprint'), native.get('refresh_digest'), client_fp)


def _memo_lookup(paths, key):
    block = _read_state(paths).get('renewal_block')
    if isinstance(block, dict) and block.get('key') == key:
        code = block.get('error')
        if code in TERMINAL_RENEWAL:
            return code
    return None


def _memo_store(paths, key, code):
    state = _read_state(paths)
    state['renewal_block'] = {'key': key, 'error': code, 'at': int(time.time() * 1000)}
    _write_state(paths, state)


def _memo_clear(paths):
    state = _read_state(paths)
    if 'renewal_block' in state:
        state.pop('renewal_block', None)
        _write_state(paths, state)


# --------------------------------------------------------------------------
# Credential sources
# --------------------------------------------------------------------------

def _iso_to_ms(value):
    if not value or not isinstance(value, str):
        return None
    try:
        return int(datetime.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp() * 1000)
    except Exception:
        return None


def _native_fingerprint(kind, email, refresh_digest):
    """Account/source identity.

    With an email the account is unambiguous. Without one, the refresh token is
    the only per-account signal, so it must be part of the identity — otherwise
    two different accounts would share a fingerprint and reuse each other's
    private token.
    """
    if email:
        return _digest('native', kind, email)
    return _digest('native', kind, 'refresh', refresh_digest)


def _refresh_digest(refresh):
    return _digest('refresh', refresh) if refresh else None


def _keyring_native(keyring):
    payload, state = keyring.lookup(NATIVE_SERVICE, NATIVE_USERNAME)
    if state == 'locked':
        raise ProbeFailure('keyring_locked')
    if not payload:
        return None
    try:
        data = json.loads(payload)
    except Exception:
        return None
    token = data.get('token') if isinstance(data, dict) else None
    if not isinstance(token, dict):
        return None
    access = token.get('access_token')
    if not isinstance(access, str) or not access:
        return None
    refresh = token.get('refresh_token') if isinstance(token.get('refresh_token'), str) else None
    email = data.get('id_token_email') if isinstance(data.get('id_token_email'), str) else None
    return {
        'kind': 'keyring',
        'access': access,
        'refresh': refresh,
        'email': email,
        'project_id': 'aicode-consumers',
        'fingerprint': _native_fingerprint('keyring', email, _refresh_digest(refresh)),
        'refresh_digest': _refresh_digest(refresh),
    }


def _omp_native(paths):
    if not os.path.exists(paths.omp_db):
        return None
    try:
        conn = sqlite3.connect('file:%s?mode=ro' % paths.omp_db, uri=True)
        try:
            cur = conn.cursor()
            cur.execute(
                "SELECT data FROM auth_credentials WHERE provider='google-antigravity' "
                "AND disabled_cause IS NULL ORDER BY updated_at DESC LIMIT 1")
            row = cur.fetchone()
        finally:
            conn.close()
    except Exception:
        return None
    if not row or not row[0]:
        return None
    try:
        data = json.loads(row[0])
    except Exception:
        return None
    access = data.get('access')
    if not isinstance(access, str) or not access:
        return None
    refresh = data.get('refresh') if isinstance(data.get('refresh'), str) else None
    email = data.get('email') if isinstance(data.get('email'), str) else None
    project = data.get('projectId') if isinstance(data.get('projectId'), str) and data.get('projectId') else 'aicode-consumers'
    return {
        'kind': 'omp',
        'access': access,
        'refresh': refresh,
        'email': email,
        'project_id': project,
        'fingerprint': _native_fingerprint('omp', email, _refresh_digest(refresh)),
        'refresh_digest': _refresh_digest(refresh),
    }


def _read_native(ctx):
    """Keyring wins when it holds a credential; OMP is the second source.

    A locked keyring item is reported, never silently bypassed for another
    account. An unavailable Secret Service falls through to OMP because there
    is no readable native item to switch away from.
    """
    keyring_failure = None
    try:
        native = _keyring_native(ctx.keyring)
    except ProbeFailure as failure:
        if failure.code == 'keyring_locked':
            raise
        native = None
        keyring_failure = failure
    if native:
        return native
    omp = _omp_native(ctx.paths)
    if omp:
        return omp
    if keyring_failure is not None:
        # No other source exists, so the credential service is the real problem.
        raise keyring_failure
    return None


def _compat_client(paths, env):
    """Environment or file client profile, each taken as a complete pair."""
    cid = env.get('GOOGLE_CLIENT_ID')
    secret = env.get('GOOGLE_CLIENT_SECRET')
    if isinstance(cid, str) and cid and isinstance(secret, str) and secret:
        return {'client_id': cid, 'client_secret': secret, 'token_uri': TOKEN_URI}
    try:
        with open(paths.config_file, 'r', encoding='utf-8') as handle:
            data = json.load(handle)
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    cid = data.get('google_client_id')
    secret = data.get('google_client_secret')
    if isinstance(cid, str) and cid and isinstance(secret, str) and secret:
        return {'client_id': cid, 'client_secret': secret, 'token_uri': TOKEN_URI}
    return None


# --------------------------------------------------------------------------
# OAuth exchange
# --------------------------------------------------------------------------

def _exchange(ctx, client, refresh_token):
    """One refresh_token exchange. Returns the parsed token response."""
    body = urllib.parse.urlencode({
        'client_id': client['client_id'],
        'client_secret': client['client_secret'],
        'refresh_token': refresh_token,
        'grant_type': 'refresh_token',
    }).encode('utf-8')
    try:
        status, data = ctx.http.post(
            TOKEN_URI,
            {'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT},
            body,
            timeout=4.0,
        )
    except NetworkFailure:
        raise ProbeFailure('network')
    except HttpStatusError as error:
        raise ProbeFailure(_token_error_code(error))
    if status != 200:
        raise ProbeFailure(_token_error_code(HttpStatusError(status, None)))
    try:
        parsed = json.loads(data.decode('utf-8'))
    except Exception:
        raise ProbeFailure('invalid_response')
    if not isinstance(parsed, dict):
        raise ProbeFailure('invalid_response')
    access = parsed.get('access_token')
    if not isinstance(access, str) or not access:
        raise ProbeFailure('invalid_response')
    new_refresh = parsed.get('refresh_token')
    if not isinstance(new_refresh, str) or not new_refresh:
        new_refresh = refresh_token  # Google omitted it: keep the existing one
    expires_in = parsed.get('expires_in')
    expires_at = None
    if isinstance(expires_in, (int, float)) and not isinstance(expires_in, bool) and expires_in > 0:
        expires_at = ctx.now_ms() + int(expires_in * 1000)
    return {
        'access_token': access,
        'refresh_token': new_refresh,
        'expires_at_ms': expires_at,
    }


def _token_error_code(error):
    payload = error.payload or {}
    code = payload.get('error') if isinstance(payload.get('error'), str) else None
    if code in ('invalid_grant', 'expired_token'):
        # Not proof of revocation: a mismatched client profile looks identical.
        return 'reauth_required'
    if code in ('invalid_client', 'unauthorized_client'):
        return 'oauth_client_invalid'
    if error.status == 401:
        return 'oauth_client_invalid'
    if 500 <= int(error.status or 0) < 600:
        return 'service_unavailable'
    if error.status == 429:
        return 'rate_limited'
    return 'oauth_client_invalid'


# --------------------------------------------------------------------------
# Quota request / parsing
# --------------------------------------------------------------------------

def _quota_http_code(status):
    if status == 401:
        return 'unauthorized'
    if status == 403:
        return 'forbidden'
    if status == 429:
        return 'rate_limited'
    if 500 <= int(status) < 600:
        return 'service_unavailable'
    return 'invalid_response'


def _parse_limits(qsum):
    limits = []
    for group in qsum.get('groups', []) or []:
        if not isinstance(group, dict):
            continue
        for bucket in group.get('buckets', []) or []:
            if not isinstance(bucket, dict) or bucket.get('disabled') is True:
                continue
            bucket_id = str(bucket.get('bucketId') or '')
            window_raw = str(bucket.get('window') or '').lower()
            display_name = str(bucket.get('displayName') or '')
            fraction = bucket.get('remainingFraction')
            if fraction is None:
                continue
            try:
                fraction = max(0.0, min(1.0, float(fraction)))
            except (TypeError, ValueError):
                continue
            duration_ms = 18000000 if ('5h' in window_raw or '5h' in bucket_id) else 604800000
            window_id = '5h' if duration_ms == 18000000 else 'weekly'
            window_label = '5 Hour' if duration_ms == 18000000 else 'Weekly'
            reset_ms = _iso_to_ms(bucket.get('resetTime'))
            if bucket_id.startswith('3p-') or 'claude' in display_name.lower() or 'gpt' in display_name.lower():
                providers = [('anthropic', 'Claude & GPT (shared)'), ('openai', 'Claude & GPT (shared)')]
            elif 'argon' in bucket_id.lower():
                providers = [('google', 'Gemini (Argon)')]
            else:
                providers = [('google', 'Gemini')]
            for provider, label in providers:
                limits.append({
                    'id': 'google-antigravity:%s:default:%s' % (provider, bucket_id),
                    'label': label,
                    'window': {
                        'id': window_id,
                        'label': window_label,
                        'durationMs': duration_ms,
                        'resetsAt': reset_ms,
                    },
                    'amount': {
                        'unit': 'percent',
                        'remainingFraction': fraction,
                        'usedFraction': 1.0 - fraction,
                        'remaining': fraction * 100.0,
                        'used': (1.0 - fraction) * 100.0,
                        'limit': 100,
                    },
                    'status': 'ok',
                })
    return limits


def _fetch_quota(ctx, token, project_id):
    body = json.dumps({'project': project_id}).encode('utf-8')
    try:
        status, data = ctx.http.post(
            QUOTA_URL,
            {
                'Authorization': 'Bearer %s' % token,
                'Content-Type': 'application/json',
                'User-Agent': USER_AGENT,
            },
            body,
            timeout=4.0,
        )
    except NetworkFailure:
        raise ProbeFailure('network')
    except HttpStatusError as error:
        raise ProbeFailure(_quota_http_code(error.status))
    if status != 200:
        raise ProbeFailure(_quota_http_code(status))
    try:
        parsed = json.loads(data.decode('utf-8'))
    except Exception:
        raise ProbeFailure('invalid_response')
    if not isinstance(parsed, dict):
        raise ProbeFailure('invalid_response')
    limits = _parse_limits(parsed)
    if not limits:
        raise ProbeFailure('invalid_response')
    return limits


# --------------------------------------------------------------------------
# Renewal
# --------------------------------------------------------------------------

def _island_record(ctx):
    """Return (record, state) with state ok / missing / locked."""
    try:
        payload, state = ctx.keyring.lookup(ISLAND_SERVICE, ISLAND_USERNAME)
    except ProbeFailure as failure:
        if failure.code == 'keyring_unavailable':
            return None, 'unavailable'
        raise
    if not payload:
        return None, state
    try:
        record = json.loads(payload)
    except Exception:
        return None, 'missing'
    if not isinstance(record, dict):
        return None, 'missing'
    return record, 'ok'


def _save_record(ctx, record):
    ctx.keyring.store(ISLAND_SERVICE, ISLAND_USERNAME, ISLAND_LABEL, record)


def _build_record(native, client, tokens, now_ms):
    return {
        'version': RECORD_VERSION,
        'client': {
            'client_id': client['client_id'],
            'client_secret': client['client_secret'],
            'token_uri': TOKEN_URI,
        },
        'access_token': tokens['access_token'],
        'refresh_token': tokens['refresh_token'],
        'expires_at_ms': tokens.get('expires_at_ms'),
        'source': {
            'kind': native['kind'],
            'account': native.get('email'),
            'fingerprint': native['fingerprint'],
            # Which native refresh token the record was last reconciled with.
            # A different one means the user signed in again natively.
            'native_refresh': native.get('refresh_digest'),
        },
        'saved_at_ms': now_ms,
    }


def _record_matches_source(record, native):
    """True when the record belongs to this exact native account/source.

    Both the account identity and the refresh-token association must match: an
    account with no email in its id_token is identified by its refresh token, and
    a re-sign-in or a different account must never inherit a saved token.
    """
    if not isinstance(record, dict):
        return False
    source = record.get('source')
    if not isinstance(source, dict):
        return False
    return (source.get('fingerprint') == native.get('fingerprint')
            and source.get('native_refresh') == native.get('refresh_digest'))


def _same_native(a, b):
    """True when two reads describe the same signed-in account/source."""
    if not a or not b:
        return False
    return (a.get('fingerprint') == b.get('fingerprint')
            and a.get('refresh_digest') == b.get('refresh_digest'))


def _renew_locked(ctx, native, rejected_token=None):
    """Renew under the process lock. Returns a usable access token.

    `rejected_token` is a token Google just answered 401 for: it must never be
    handed back, even when its recorded expiry still looks valid.
    """
    with ProcessLock(ctx.paths.lock_path):
        record, state = _island_record(ctx)
        if state == 'locked':
            raise ProbeFailure('keyring_locked')
        source = record.get('source', {}) if isinstance(record, dict) else {}
        matches = _record_matches_source(record, native)
        if matches:
            expires_at = record.get('expires_at_ms')
            access = record.get('access_token')
            if (isinstance(expires_at, (int, float)) and access
                    and access != rejected_token
                    and expires_at > ctx.now_ms() + REFRESH_MARGIN_MS):
                return access  # another probe already renewed it
            # A rotated token we saved is newer than the native copy; a native
            # token that moved since we last reconciled means a new sign-in.
            if source.get('native_refresh') == native.get('refresh_digest'):
                refresh = record.get('refresh_token') or native.get('refresh')
            else:
                refresh = native.get('refresh') or record.get('refresh_token')
        else:
            # Different account/source: only this source's own refresh token may
            # be exchanged.
            refresh = native.get('refresh')
        # The client profile is not account-bound, so it stays usable after an
        # account change; only the tokens are tied to the native source.
        client = record.get('client') if isinstance(record, dict) and isinstance(record.get('client'), dict) else None
        if not client:
            client = _compat_client(ctx.paths, ctx.env)
        key = _memo_key(native, client)
        if not refresh:
            _memo_store(ctx.paths, key, 'reauth_required')
            raise ProbeFailure('reauth_required')
        if not client:
            _memo_store(ctx.paths, key, 'oauth_config_missing')
            raise ProbeFailure('oauth_config_missing')
        memo = _memo_lookup(ctx.paths, key)
        if memo:
            raise ProbeFailure(memo)
        try:
            tokens = _exchange(ctx, client, refresh)
        except ProbeFailure as failure:
            if failure.code in TERMINAL_RENEWAL:
                _memo_store(ctx.paths, key, failure.code)
            raise
        # Never save a record for a source that moved while we exchanged.
        try:
            current = _read_native(ctx)
        except ProbeFailure:
            current = None
        if _same_native(current, native):
            _save_record(ctx, _build_record(native, client, tokens, ctx.now_ms()))
            _memo_clear(ctx.paths)
        return tokens['access_token']


def _collect_antigravity(ctx):
    """Return the live quota entry or raise ProbeFailure."""
    native = _read_native(ctx)
    if not native:
        return None
    record, state = _island_record(ctx)
    matches = _record_matches_source(record, native)
    token = None
    if matches:
        expires_at = record.get('expires_at_ms')
        access = record.get('access_token')
        if isinstance(expires_at, (int, float)) and expires_at <= ctx.now_ms() + REFRESH_MARGIN_MS:
            token = _renew_locked(ctx, native)
        else:
            token = access or native['access']
    else:
        token = native['access']

    try:
        limits = _fetch_quota(ctx, token, native['project_id'])
    except ProbeFailure as failure:
        if failure.code != 'unauthorized':
            raise
        # One refresh and one retry after 401; a second 401 stops here. The
        # rejected token is never reused even if its expiry still looks valid.
        token = _renew_locked(ctx, native, rejected_token=token)
        try:
            limits = _fetch_quota(ctx, token, native['project_id'])
        except ProbeFailure as retry_failure:
            if retry_failure.code == 'unauthorized':
                raise ProbeFailure('reauth_required')
            raise

    entry = {
        'value': {
            'provider': 'google-antigravity',
            'limits': limits,
            'metadata': {'email': native['email']} if native.get('email') else {},
        }
    }
    return entry


# --------------------------------------------------------------------------
# Codex / Claude (independent of Antigravity failures)
# --------------------------------------------------------------------------

def _collect_codex(ctx, raw):
    device = None
    auth_path = os.path.join(ctx.paths.home, '.codex', 'auth.json')
    if os.path.exists(auth_path):
        try:
            with open(auth_path, 'r', encoding='utf-8') as handle:
                auth_data = json.load(handle)
            tokens = auth_data.get('tokens', {}) if isinstance(auth_data, dict) else {}
            access_token = tokens.get('access_token')
            account_id = tokens.get('account_id')
            if isinstance(access_token, str) and access_token and ctx.http.remaining() > 0:
                try:
                    status, data = ctx.http.get(
                        'https://chatgpt.com/backend-api/wham/usage',
                        {
                            'Authorization': 'Bearer %s' % access_token,
                            'User-Agent': 'codex-cli/0.164.0',
                            'OpenAI-Account': account_id or '',
                        },
                        timeout=4.0,
                    )
                    if status == 200:
                        wham = json.loads(data.decode('utf-8'))
                        rate_limit = wham.get('rate_limit', {}) or {}
                        primary = rate_limit.get('primary_window')
                        secondary = rate_limit.get('secondary_window')
                        device = {
                            'source': 'device-online',
                            'email': wham.get('email'),
                            'plan': wham.get('plan_type'),
                            'primary': {
                                'used_percent': primary.get('used_percent', 0) if primary else 0,
                                'window_minutes': (primary.get('limit_window_seconds', 18000) // 60) if primary else 300,
                                'resets_at': primary.get('reset_at') if primary else None,
                            } if primary else None,
                            'secondary': {
                                'used_percent': secondary.get('used_percent', 0) if secondary else 0,
                                'window_minutes': (secondary.get('limit_window_seconds', 604800) // 60) if secondary else 10080,
                                'resets_at': secondary.get('reset_at') if secondary else None,
                            } if secondary else None,
                        }
                except Exception:
                    pass
        except Exception:
            pass

    if not device:
        codex_dir = os.path.join(ctx.paths.home, '.codex', 'sessions')
        if os.path.isdir(codex_dir):
            try:
                files = sorted(glob.glob(os.path.join(codex_dir, '*', '*', '*', '*.jsonl')),
                               key=os.path.getmtime, reverse=True)
                for filepath in files[:3]:
                    try:
                        with open(filepath, 'r', encoding='utf-8') as handle:
                            for line in reversed(handle.readlines()):
                                if '"type":"token_count"' in line and 'rate_limits' in line:
                                    obj = json.loads(line)
                                    rate_limits = obj.get('payload', {}).get('rate_limits')
                                    if rate_limits and (rate_limits.get('primary') or rate_limits.get('secondary')):
                                        device = rate_limits
                                        break
                        if device:
                            break
                    except Exception:
                        pass
            except Exception:
                pass

    raw['deviceCodex'] = device


def _collect_claude_local(ctx, raw):
    claude_json = os.path.join(ctx.paths.home, '.claude.json')
    claude_dir = os.path.join(ctx.paths.home, '.claude')
    if os.path.exists(claude_json) or os.path.isdir(claude_dir):
        raw['claudeLocal']['installed'] = True


def _omp_cache_entries(ctx):
    """Read OMP's cached reports read-only.

    Antigravity rows are always dropped: OMP records no fetch time for them, so
    including one would let stale numbers override verified quota or outlive the
    cache window.
    """
    entries = []
    if not os.path.exists(ctx.paths.omp_db):
        return entries
    try:
        conn = sqlite3.connect('file:%s?mode=ro' % ctx.paths.omp_db, uri=True)
        try:
            cur = conn.cursor()
            cur.execute("SELECT value FROM cache WHERE key LIKE 'usage_cache:report:%'")
            rows = cur.fetchall()
        finally:
            conn.close()
    except Exception:
        return entries
    for (value_str,) in rows:
        try:
            entry = json.loads(value_str)
        except Exception:
            continue
        if not isinstance(entry, dict):
            continue
        value = entry.get('value', entry)
        if not isinstance(value, dict):
            continue
        provider = value.get('provider')
        if provider in ('google-antigravity', 'antigravity'):
            # An OMP report carries no fetch time we can trust. Including it at
            # all would let stale numbers override a verified live reading or
            # outlive the cache window, so it is dropped before snapshotting.
            continue
        metadata = value.get('metadata')
        if isinstance(metadata, dict):
            value['metadata'] = {k: v for k, v in metadata.items() if k not in ('accountId', 'org')}
        entries.append(entry)
    return entries


# --------------------------------------------------------------------------
# Context / entry points
# --------------------------------------------------------------------------

class ProbeContext:
    def __init__(self, *, keyring=None, http=None, paths=None, now_ms=None, budget_s=None, env=None):
        self.paths = paths or ProbePaths()
        self.env = dict(os.environ) if env is None else dict(env)
        self._now_ms = now_ms
        self.budget_s = float(budget_s if budget_s is not None
                              else self.env.get('LINUX_ISLAND_QUOTA_BUDGET', '12'))
        self.keyring = keyring if keyring is not None else KeyringAdapter(unlock=False)
        self.http = http if http is not None else HttpAdapter(self.budget_s)

    def now_ms(self):
        return int(self._now_ms) if self._now_ms is not None else int(time.time() * 1000)

    def probe(self):
        raw = {'ompCache': [], 'deviceCodex': None,
               'claudeLocal': {'installed': False}, 'errors': {}}
        agy_entry = None
        agy_error = None
        try:
            agy_entry = _collect_antigravity(self)
        except ProbeFailure as failure:
            agy_error = failure.code
        except Exception:
            agy_error = 'invalid_response'

        if agy_entry:
            raw['ompCache'].append(agy_entry)
        elif agy_error:
            raw['errors']['antigravity'] = agy_error

        raw['ompCache'].extend(_omp_cache_entries(self))

        _collect_codex(self, raw)
        _collect_claude_local(self, raw)
        return raw

def run_probe(**kwargs):
    return ProbeContext(**kwargs).probe()


# --------------------------------------------------------------------------
# Explicit OAuth setup
# --------------------------------------------------------------------------

def load_client_profile(path):
    """Validate an installed-application OAuth client file."""
    if not isinstance(path, str) or not os.path.isabs(path):
        raise ProbeFailure('client_file_invalid')
    try:
        info = os.stat(path)
    except OSError:
        raise ProbeFailure('client_file_invalid')
    if not stat.S_ISREG(info.st_mode):
        raise ProbeFailure('client_file_invalid')
    if info.st_uid != os.geteuid():
        raise ProbeFailure('client_file_invalid')
    if info.st_mode & 0o077:
        raise ProbeFailure('client_file_invalid')
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            data = json.load(handle)
    except Exception:
        raise ProbeFailure('client_file_invalid')
    if not isinstance(data, dict):
        raise ProbeFailure('client_file_invalid')
    if isinstance(data.get('web'), dict):
        raise ProbeFailure('oauth_client_invalid')  # installed applications only
    client = data.get('installed') if isinstance(data.get('installed'), dict) else data
    client_id = client.get('client_id')
    client_secret = client.get('client_secret')
    token_uri = client.get('token_uri', TOKEN_URI)
    if not isinstance(client_id, str) or not client_id.strip():
        raise ProbeFailure('oauth_client_invalid')
    if not isinstance(client_secret, str) or not client_secret:
        raise ProbeFailure('oauth_client_invalid')
    if not isinstance(token_uri, str) or token_uri != TOKEN_URI:
        raise ProbeFailure('oauth_client_invalid')
    return {'client_id': client_id.strip(), 'client_secret': client_secret, 'token_uri': TOKEN_URI}


def configure_antigravity(client_file, **kwargs):
    """Validate the profile against the current refresh token, then save.

    Nothing is written until the exchange succeeds, so a rejected profile
    leaves any previous Island record untouched.
    """
    ctx = ProbeContext(**kwargs)
    if ctx.keyring.unlock is not True:
        ctx.keyring.unlock = True  # explicit setup may request unlocking
    client = load_client_profile(client_file)
    # Same lock as renewal: a probe must not exchange or save at the same time.
    with ProcessLock(ctx.paths.lock_path):
        native = _read_native(ctx)
        if not native:
            raise ProbeFailure('no_credential')
        if not native.get('refresh'):
            raise ProbeFailure('reauth_required')
        tokens = _exchange(ctx, client, native['refresh'])
        # The account may have changed while Google was answering; never save
        # credentials for the account that is no longer signed in.
        try:
            current = _read_native(ctx)
        except ProbeFailure:
            current = None
        if not _same_native(current, native):
            raise ProbeFailure('source_changed')
        record = _build_record(native, client, tokens, ctx.now_ms())
        _save_record(ctx, record)
        _memo_clear(ctx.paths)
    return {
        'saved': True,
        'source': native['kind'],
        'expires_at_ms': record.get('expires_at_ms'),
    }


SETUP_MESSAGES = {
    'client_file_invalid': 'client file must be a private (0600) regular file you own',
    'oauth_client_invalid': 'OAuth client profile rejected',
    'reauth_required': 'check OAuth setup or sign in again',
    'keyring_locked': 'unlock the keyring and retry',
    'keyring_unavailable': 'credential service unavailable',
    'network': 'network error · retrying',
    'service_unavailable': 'quota service unavailable',
    'invalid_response': 'unexpected response from Google',
    'no_credential': 'no Antigravity credential found',
    'source_changed': 'Antigravity account changed during setup · retry',
}


def main(argv=None):
    parser = argparse.ArgumentParser(description='Linux Island AI quota probe')
    parser.add_argument('--configure-antigravity', action='store_true',
                        help='validate and store an OAuth client profile')
    parser.add_argument('--client-file', default=None,
                        help='installed-application OAuth client JSON (0600, owned by you)')
    args = parser.parse_args(argv)

    _prefer_ipv4()

    if args.configure_antigravity:
        if not args.client_file:
            print('ERROR: client_file_invalid: --client-file is required', file=sys.stderr)
            return 2
        try:
            result = configure_antigravity(args.client_file)
        except ProbeFailure as failure:
            print('ERROR: %s: %s' % (failure.code, SETUP_MESSAGES.get(failure.code, failure.code)),
                  file=sys.stderr)
            return 1
        except Exception as error:
            print('ERROR: internal: %s' % type(error).__name__, file=sys.stderr)
            return 1
        print('OK: Antigravity OAuth profile saved (source: %s)' % result.get('source'))
        return 0

    try:
        raw = run_probe()
    except Exception as error:
        print('ERROR: internal: %s' % type(error).__name__, file=sys.stderr)
        return 1
    print(json.dumps(raw))
    return 0


if __name__ == '__main__':
    sys.exit(main())
