// Run with: gjs -m tests/extension/ai-quota.gjs.js
// Regression test: the collector must find and run ai_quota_probe.py next to
// itself. Uses a copied collector plus a synthetic Python helper and fixture
// quota data only — no real credentials, keyring, or network.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

const SOURCE = Gio.File.new_for_uri(import.meta.url).get_parent()
    .get_parent().get_parent()
    .get_child('extension').get_child('lib').get_child('aiQuota.js').get_path();
const TIMEOUT_MS = 8000;
const NOW = 1793169738000;

// Synthetic helper: proves it ran by writing a marker, then emits fixtures for
// a healthy Codex provider and an Antigravity authentication failure.
const HELPER = `import json, os, sys

here = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(here, 'helper-ran.txt'), 'w', encoding='utf-8') as handle:
    handle.write('ran\\n')

print(json.dumps({
    'ompCache': [{
        'value': {
            'provider': 'openai-codex',
            'limits': [{
                'id': 'primary',
                'window': {'durationMs': 18000000, 'resetsAt': ${NOW + 18000000}},
                'amount': {'remainingFraction': 0.7},
            }],
        },
    }],
    'deviceCodex': None,
    'claudeLocal': {'installed': False},
    'errors': {'antigravity': 'token_expired'},
}))
`;

function fail(message) {
    throw new Error(message);
}

function expect(condition, message) {
    if (!condition) fail(message);
}

function removeTree(path) {
    const file = Gio.File.new_for_path(path);
    try {
        const info = file.query_info('standard::type',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        if (info.get_file_type() !== Gio.FileType.DIRECTORY) {
            file.delete(null);
            return;
        }
        const children = file.enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let child;
        while ((child = children.next_file(null)) !== null) {
            removeTree(GLib.build_filenamev([path, child.get_name()]));
        }
        children.close(null);
        file.delete(null);
    } catch (_) {}
}

function readText(path) {
    const [ok, bytes] = GLib.file_get_contents(path);
    if (!ok || !bytes) fail(`cannot read ${path}`);
    return new TextDecoder().decode(bytes);
}

// Drive the async work under a running GLib.MainLoop; the collector's
// subprocess and timeout sources only progress while the loop iterates.
function runUnderLoop(work, label) {
    const loop = new GLib.MainLoop(null, false);
    let result = null;
    let failure = null;
    let timedOut = false;
    let timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TIMEOUT_MS, () => {
        timerId = null;
        timedOut = true;
        loop.quit();
        return GLib.SOURCE_REMOVE;
    });
    work().then(value => { result = value; }, error => { failure = error; }).then(() => {
        if (timerId !== null) {
            try { GLib.source_remove(timerId); } catch (_) {}
            timerId = null;
        }
        loop.quit();
    });
    loop.run();
    if (timedOut) fail(`${label}: timed out after ${TIMEOUT_MS} ms`);
    if (failure) fail(`${label}: ${failure.message}`);
    return result;
}

async function exercise(baseDir, collectorSource, helperSource) {
    GLib.mkdir_with_parents(baseDir, 0o700);
    const modulePath = GLib.build_filenamev([baseDir, 'aiQuota.js']);
    const helperPath = GLib.build_filenamev([baseDir, 'ai_quota_probe.py']);
    const markerPath = GLib.build_filenamev([baseDir, 'helper-ran.txt']);
    const cachePath = GLib.build_filenamev([baseDir, 'cache.json']);
    GLib.file_set_contents(modulePath, collectorSource);
    GLib.file_set_contents(helperPath, helperSource);

    const moduleUri = Gio.File.new_for_path(modulePath).get_uri();
    const mod = await import(moduleUri);
    expect(typeof mod.AiQuotaCollector === 'function', `${baseDir}: collector export missing`);

    const collector = new mod.AiQuotaCollector({
        cachePath,
        timeoutMs: 5000,
        now: () => NOW,
    });

    let callbackSnapshot = null;
    const refreshed = collector.refreshAsync(snapshot => { callbackSnapshot = snapshot; });
    const awaited = await refreshed;

    expect(GLib.file_test(markerPath, GLib.FileTest.EXISTS),
        `${baseDir}: helper never executed (no marker file)`);
    expect(readText(markerPath).includes('ran'), `${baseDir}: helper marker unreadable`);
    expect(collector.isRefreshing === false, `${baseDir}: refreshing did not finish`);
    expect(callbackSnapshot !== null, `${baseDir}: refresh callback never delivered`);
    expect(awaited && typeof awaited === 'object', `${baseDir}: refresh resolved without a snapshot`);

    const codex = callbackSnapshot.codex;
    expect(codex && codex.connected === true, `${baseDir}: Codex quota missing from helper output`);
    expect(codex.remainingPercent === 70,
        `${baseDir}: Codex remaining ${codex.remainingPercent}, expected 70`);

    const antigravity = callbackSnapshot.antigravity;
    expect(antigravity && antigravity.connected === false,
        `${baseDir}: Antigravity auth failure was not surfaced`);
    expect(antigravity.error === 'token_expired',
        `${baseDir}: Antigravity error ${antigravity.error}, expected token_expired`);
    expect(antigravity.primaryText === 'Sign in again',
        `${baseDir}: Antigravity text ${antigravity.primaryText}, expected "Sign in again"`);
}

const root = GLib.dir_make_tmp('ai-quota-gjs-XXXXXX');
let exitCode = 0;
try {
    const collectorSource = readText(SOURCE);
    for (const name of ['plain', 'with space']) {
        const baseDir = GLib.build_filenamev([root, name]);
        runUnderLoop(() => exercise(baseDir, collectorSource, HELPER), name);
    }
    print('PASS: AI quota collector discovers and runs ai_quota_probe.py; '
        + 'Codex quota delivered and Antigravity auth error stays independent');
} catch (error) {
    printerr(`FAIL: ${error.message}`);
    exitCode = 1;
} finally {
    removeTree(root);
}
System.exit(exitCode);
