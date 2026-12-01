#include <QtTest>
#include "../../island-ui/ai_quota_provider.h"

class TestAiQuota : public QObject {
    Q_OBJECT

private slots:
    void testFormatResetCountdown();
    void testBuildSnapshotFromRawJson();
    void testAntigravitySeparatesGeminiAndShared3pLimits();
    void testSingleWindowProviderDoesNotFabricateOtherWindow();
    void testWeeklyWindowLabelForMonthlyPeriod();
    void testAntigravityErrorStates();
    void testAntigravityErrorCodesMatchJs();
    void testTerminalErrorBeatsStaleAntigravityRow();
    void testProbeHelperResourceIsEmbedded();
    void testProbeHelperRunsFromResource();
    void testOmpAntigravityReportIsNotLive();
    void testUndatedOmpRowCannotOverrideVerifiedQuota();
};

void TestAiQuota::testFormatResetCountdown() {
    qint64 now = 10000000;
    QCOMPARE(AiQuotaProvider::formatResetCountdown(now - 1000, now), QStringLiteral("now"));
    QCOMPARE(AiQuotaProvider::formatResetCountdown(now, now), QStringLiteral("now"));
    // 30 minutes in future: 1800000 ms
    QCOMPARE(AiQuotaProvider::formatResetCountdown(now + 1800000, now), QStringLiteral("30m"));
    // 2 hours 15 minutes: 2 * 3600000 + 15 * 60000 = 8100000 ms
    QCOMPARE(AiQuotaProvider::formatResetCountdown(now + 8100000, now), QStringLiteral("2h 15m"));
    // 3 days 4 hours: 3 * 86400000 + 4 * 3600000 = 273600000 ms
    QCOMPARE(AiQuotaProvider::formatResetCountdown(now + 273600000, now), QStringLiteral("3d 4h"));
}

void TestAiQuota::testBuildSnapshotFromRawJson() {
    QByteArray rawJson = R"({
        "ompCache": [
            {
                "provider": "google-antigravity",
                "limits": [
                    {
                        "id": "gemini-flash-5h",
                        "window": { "durationMs": 18000000, "resetsAt": 1001800000 },
                        "amount": { "remainingFraction": 0.85 }
                    },
                    {
                        "id": "argon-weekly",
                        "window": { "durationMs": 604800000, "resetsAt": 1006048000 },
                        "amount": { "remainingFraction": 0.92 }
                    }
                ]
            }
        ],
        "deviceCodex": {
            "source": "device-online",
            "primary": { "used_percent": 12.0 },
            "secondary": { "used_percent": 25.0 }
        },
        "claudeLocal": { "installed": true }
    })";

    qint64 now = 1000000000;
    QVariantMap snapshot = AiQuotaProvider::buildSnapshotFromRawJson(rawJson, now);
    QVERIFY(snapshot.contains(QStringLiteral("antigravity")));
    QVERIFY(snapshot.contains(QStringLiteral("codex")));
    QVERIFY(snapshot.contains(QStringLiteral("claude")));

    QVariantMap agy = snapshot.value(QStringLiteral("antigravity")).toMap();
    QCOMPARE(agy.value(QStringLiteral("connected")).toBool(), true);
    QCOMPARE(agy.value(QStringLiteral("percent5h")).toInt(), 85);
    QCOMPARE(agy.value(QStringLiteral("percent7d")).toInt(), 92);
    QCOMPARE(agy.value(QStringLiteral("remainingPercent")).toInt(), 85);

    QVariantMap codex = snapshot.value(QStringLiteral("codex")).toMap();
    QCOMPARE(codex.value(QStringLiteral("connected")).toBool(), true);
    QCOMPARE(codex.value(QStringLiteral("percent5h")).toInt(), 88);
    QCOMPARE(codex.value(QStringLiteral("percent7d")).toInt(), 75);

    QVariantMap claude = snapshot.value(QStringLiteral("claude")).toMap();
    QCOMPARE(claude.value(QStringLiteral("connected")).toBool(), true);
    QCOMPARE(claude.value(QStringLiteral("primaryText")).toString(), QStringLiteral("Ready"));
}

void TestAiQuota::testAntigravitySeparatesGeminiAndShared3pLimits() {
    QByteArray rawJson = R"JSON({
        "ompCache": [
            {
                "value": {
                    "provider": "google-antigravity",
                    "limits": [
                        {
                            "id": "google-antigravity:google:default:gemini-5h",
                            "label": "Gemini",
                            "window": { "durationMs": 18000000, "resetsAt": 1001800000 },
                            "amount": { "remainingFraction": 0.50 }
                        },
                        {
                            "id": "google-antigravity:google:default:gemini-weekly",
                            "label": "Gemini",
                            "window": { "durationMs": 604800000, "resetsAt": 1006048000 },
                            "amount": { "remainingFraction": 0.63 }
                        },
                        {
                            "id": "google-antigravity:google:default:gemini-argon-wtu-weekly",
                            "label": "Gemini (Argon)",
                            "window": { "durationMs": 604800000, "resetsAt": 1006048000 },
                            "amount": { "remainingFraction": 0.55 }
                        },
                        {
                            "id": "google-antigravity:anthropic:default:3p-weekly",
                            "label": "Claude & GPT (shared)",
                            "window": { "durationMs": 604800000, "resetsAt": 1006048000 },
                            "amount": { "remainingFraction": 1.0 }
                        },
                        {
                            "id": "google-antigravity:openai:default:3p-5h",
                            "label": "Claude & GPT (shared)",
                            "window": { "durationMs": 18000000, "resetsAt": 1001800000 },
                            "amount": { "remainingFraction": 1.0 }
                        }
                    ]
                }
            }
        ],
        "claudeLocal": { "installed": true }
    })JSON";

    qint64 now = 1000000000;
    QVariantMap snapshot = AiQuotaProvider::buildSnapshotFromRawJson(rawJson, now);
    QVariantMap agy = snapshot.value(QStringLiteral("antigravity")).toMap();
    QCOMPARE(agy.value(QStringLiteral("connected")).toBool(), true);
    QCOMPARE(agy.value(QStringLiteral("percent5h")).toInt(), 50);
    QCOMPARE(agy.value(QStringLiteral("percent7d")).toInt(), 63);
    QCOMPARE(agy.value(QStringLiteral("remainingPercent")).toInt(), 50);
    QVERIFY(agy.value(QStringLiteral("altDetailText")).toString().contains(QStringLiteral("Argon: 55%")));

    QVariantMap claude = snapshot.value(QStringLiteral("claude")).toMap();
    QCOMPARE(claude.value(QStringLiteral("connected")).toBool(), true);
    QCOMPARE(claude.value(QStringLiteral("source")).toString(), QStringLiteral("antigravity-shared"));
    QCOMPARE(claude.value(QStringLiteral("percent5h")).toInt(), 100);
    QCOMPARE(claude.value(QStringLiteral("percent7d")).toInt(), 100);
}

void TestAiQuota::testSingleWindowProviderDoesNotFabricateOtherWindow() {
    // Real Antigravity payload for a weekly-only shared Claude bucket. The 5h
    // pill must read "--%" rather than borrowing the weekly percentage.
    QByteArray rawJson = R"JSON({
        "ompCache": [
            {
                "value": {
                    "provider": "google-antigravity",
                    "limits": [
                        {
                            "id": "google-antigravity:anthropic:default:3p-weekly",
                            "label": "Claude & GPT (shared)",
                            "window": { "durationMs": 604800000, "resetsAt": 1006048000 },
                            "amount": { "remainingFraction": 0.0 }
                        }
                    ]
                }
            }
        ]
    })JSON";

    qint64 now = 1000000000;
    QVariantMap snapshot = AiQuotaProvider::buildSnapshotFromRawJson(rawJson, now);

    QVariantMap claude = snapshot.value(QStringLiteral("claude")).toMap();
    QCOMPARE(claude.value(QStringLiteral("connected")).toBool(), true);
    QCOMPARE(claude.value(QStringLiteral("source")).toString(), QStringLiteral("antigravity-shared"));
    QCOMPARE(claude.value(QStringLiteral("has5h")).toBool(), false);
    QCOMPARE(claude.value(QStringLiteral("has7d")).toBool(), true);
    QVERIFY(claude.value(QStringLiteral("detailText")).toString().startsWith(QStringLiteral("7d ")));
    QVERIFY(!claude.value(QStringLiteral("detailText")).toString().startsWith(QStringLiteral("100% left")));

    // Fully offline payload keeps the honest offline text and no window flags.
    QVariantMap offline = AiQuotaProvider::buildSnapshotFromRawJson(QByteArrayLiteral("{}"), now);
    for (const QString &key : {QStringLiteral("antigravity"), QStringLiteral("codex"), QStringLiteral("claude")}) {
        QVariantMap provider = offline.value(key).toMap();
        QCOMPARE(provider.value(QStringLiteral("connected")).toBool(), false);
        QCOMPARE(provider.value(QStringLiteral("has5h")).toBool(), false);
        QCOMPARE(provider.value(QStringLiteral("has7d")).toBool(), false);
        QCOMPARE(provider.value(QStringLiteral("detailText")).toString(), QStringLiteral("No active session"));
    }
}

void TestAiQuota::testWeeklyWindowLabelForMonthlyPeriod() {
    // A monthly Codex window must be labelled 30d; a weekly one 7d. The QML
    // column reads weeklyWindow instead of guessing from the percentage.
    QByteArray monthly = R"JSON({
        "deviceCodex": {
            "primary": { "used_percent": 10, "window_minutes": 300, "resets_at": 1001800000 },
            "secondary": { "used_percent": 30, "window_minutes": 43200, "resets_at": 1006048000 }
        }
    })JSON";
    QVariantMap monthlySnapshot = AiQuotaProvider::buildSnapshotFromRawJson(monthly, 1000000);
    QVariantMap codex = monthlySnapshot.value(QStringLiteral("codex")).toMap();
    QCOMPARE(codex.value(QStringLiteral("weeklyWindow")).toString(), QStringLiteral("30d"));

    QByteArray weekly = R"JSON({
        "ompCache": [
            {
                "value": {
                    "provider": "google-antigravity",
                    "limits": [
                        {
                            "id": "gemini-5h",
                            "window": { "durationMs": 18000000, "resetsAt": 1001800000 },
                            "amount": { "remainingFraction": 1.0 }
                        },
                        {
                            "id": "gemini-weekly",
                            "window": { "durationMs": 604800000, "resetsAt": 1006048000 },
                            "amount": { "remainingFraction": 0.62 }
                        }
                    ]
                }
            }
        ]
    })JSON";
    QVariantMap weeklySnapshot = AiQuotaProvider::buildSnapshotFromRawJson(weekly, 1000000);
    QVariantMap agy = weeklySnapshot.value(QStringLiteral("antigravity")).toMap();
    QCOMPARE(agy.value(QStringLiteral("weeklyWindow")).toString(), QStringLiteral("7d"));
}

void TestAiQuota::testAntigravityErrorStates() {
    qint64 now = 1000000000;
    // Legacy cache entries still classify as a reauthentication failure.
    QVariantMap expired = AiQuotaProvider::buildSnapshotFromRawJson(
        QByteArrayLiteral(R"({"errors":{"antigravity":"token_expired"}})"), now);
    QVariantMap agyExpired = expired.value(QStringLiteral("antigravity")).toMap();
    QCOMPARE(agyExpired.value(QStringLiteral("connected")).toBool(), false);
    QCOMPARE(agyExpired.value(QStringLiteral("primaryText")).toString(), QStringLiteral("Sign in again"));
    QCOMPARE(agyExpired.value(QStringLiteral("detailText")).toString(),
             QStringLiteral("Check OAuth setup or sign in again"));

    QVariantMap net = AiQuotaProvider::buildSnapshotFromRawJson(
        QByteArrayLiteral(R"({"errors":{"antigravity":"network"}})"), now);
    QVariantMap agyNet = net.value(QStringLiteral("antigravity")).toMap();
    QCOMPARE(agyNet.value(QStringLiteral("connected")).toBool(), false);
    QCOMPARE(agyNet.value(QStringLiteral("primaryText")).toString(), QStringLiteral("Unreachable"));
    QCOMPARE(agyNet.value(QStringLiteral("detailText")).toString(),
             QStringLiteral("Network error · retrying"));
}

void TestAiQuota::testAntigravityErrorCodesMatchJs() {
    // Same table as ANTIGRAVITY_ERROR_TEXT in extension/lib/aiQuota.js.
    const QList<QPair<QString, QPair<QString, QString>>> cases = {
        {QStringLiteral("oauth_config_missing"), {QStringLiteral("Setup needed"), QStringLiteral("Set up Antigravity quota sync")}},
        {QStringLiteral("oauth_client_invalid"), {QStringLiteral("Setup invalid"), QStringLiteral("Check Antigravity OAuth setup")}},
        {QStringLiteral("reauth_required"), {QStringLiteral("Sign in again"), QStringLiteral("Check OAuth setup or sign in again")}},
        {QStringLiteral("keyring_locked"), {QStringLiteral("Keyring locked"), QStringLiteral("Unlock keyring to sync")}},
        {QStringLiteral("keyring_unavailable"), {QStringLiteral("Unavailable"), QStringLiteral("Credential service unavailable")}},
        {QStringLiteral("forbidden"), {QStringLiteral("Access denied"), QStringLiteral("Quota access denied")}},
        {QStringLiteral("rate_limited"), {QStringLiteral("Rate limited"), QStringLiteral("Too many requests · retry later")}},
        {QStringLiteral("service_unavailable"), {QStringLiteral("Unavailable"), QStringLiteral("Quota service unavailable")}},
        {QStringLiteral("invalid_response"), {QStringLiteral("Unavailable"), QStringLiteral("Quota response unavailable")}},
    };
    for (const auto &entry : cases) {
        const QByteArray json = QByteArrayLiteral("{\"errors\":{\"antigravity\":\"")
            + entry.first.toUtf8() + QByteArrayLiteral("\"}}");
        QVariantMap snap = AiQuotaProvider::buildSnapshotFromRawJson(json, 1000000000);
        QVariantMap agy = snap.value(QStringLiteral("antigravity")).toMap();
        QCOMPARE(agy.value(QStringLiteral("connected")).toBool(), false);
        QCOMPARE(agy.value(QStringLiteral("primaryText")).toString(), entry.second.first);
        QCOMPARE(agy.value(QStringLiteral("detailText")).toString(), entry.second.second);
        QCOMPARE(agy.value(QStringLiteral("error")).toString(), entry.first);
    }
}

void TestAiQuota::testTerminalErrorBeatsStaleAntigravityRow() {
    // A terminal auth failure must not be hidden behind an old OMP quota row.
    QByteArray rawJson = R"JSON({
        "ompCache": [
            {
                "value": {
                    "provider": "google-antigravity",
                    "limits": [
                        { "id": "gemini-5h", "window": { "durationMs": 18000000 },
                          "amount": { "remainingFraction": 0.9 } }
                    ]
                }
            }
        ],
        "errors": { "antigravity": "reauth_required" }
    })JSON";
    QVariantMap snap = AiQuotaProvider::buildSnapshotFromRawJson(rawJson, 1000000000);
    QVariantMap agy = snap.value(QStringLiteral("antigravity")).toMap();
    QCOMPARE(agy.value(QStringLiteral("connected")).toBool(), false);
    QCOMPARE(agy.value(QStringLiteral("detailText")).toString(),
             QStringLiteral("Check OAuth setup or sign in again"));

    // A transient failure leaves an old row alone: it may still be shown.
    QByteArray transient = R"JSON({
        "ompCache": [
            {
                "value": {
                    "provider": "google-antigravity",
                    "limits": [
                        { "id": "gemini-5h", "window": { "durationMs": 18000000 },
                          "amount": { "remainingFraction": 0.9 } }
                    ]
                }
            }
        ],
        "errors": { "antigravity": "service_unavailable" }
    })JSON";
    QVariantMap transientSnap = AiQuotaProvider::buildSnapshotFromRawJson(transient, 1000000000);
    QVariantMap transientAgy = transientSnap.value(QStringLiteral("antigravity")).toMap();
    QCOMPARE(transientAgy.value(QStringLiteral("connected")).toBool(), true);
    QCOMPARE(transientAgy.value(QStringLiteral("remainingPercent")).toInt(), 90);
}

void TestAiQuota::testProbeHelperResourceIsEmbedded() {
    // The installed UI runs this exact file; a missing resource means no probe.
    const QByteArray helper = AiQuotaProvider::probeHelperSource();
    QVERIFY(!helper.isEmpty());
    QVERIFY(helper.contains("--configure-antigravity"));
    QVERIFY(helper.contains("service=linux-island") || helper.contains("ISLAND_SERVICE"));
}

void TestAiQuota::testOmpAntigravityReportIsNotLive() {
    // Undated OMP reports are excluded before snapshot construction: they would
    // otherwise override verified quota or outlive the cache window.
    QByteArray rawJson = R"JSON({
        "ompCache": [
            {
                "value": {
                    "provider": "google-antigravity",
                    "cacheOnly": true,
                    "limits": [
                        { "id": "gemini-5h", "window": { "durationMs": 18000000 },
                          "amount": { "remainingFraction": 0.33 } }
                    ]
                }
            }
        ]
    })JSON";
    QVariantMap snap = AiQuotaProvider::buildSnapshotFromRawJson(rawJson, 1000000000);
    QVariantMap agy = snap.value(QStringLiteral("antigravity")).toMap();
    QCOMPARE(agy.value(QStringLiteral("connected")).toBool(), false);
    QCOMPARE(agy.value(QStringLiteral("detailText")).toString(), QStringLiteral("No active session"));

    // Same payload without the flag is a real reading.
    QByteArray liveJson = QByteArray(rawJson).replace("\"cacheOnly\": true,", "");
    QVariantMap liveSnap = AiQuotaProvider::buildSnapshotFromRawJson(liveJson, 1000000000);
    QCOMPARE(liveSnap.value(QStringLiteral("antigravity")).toMap()
                 .value(QStringLiteral("connected")).toBool(), true);
}

void TestAiQuota::testUndatedOmpRowCannotOverrideVerifiedQuota() {
    // Reproduced: verified 42% plus an undated 5% OMP report displayed 5%.
    QByteArray rawJson = R"JSON({
        "ompCache": [
            {
                "value": {
                    "provider": "google-antigravity",
                    "limits": [
                        { "id": "gemini-5h", "window": { "durationMs": 18000000 },
                          "amount": { "remainingFraction": 0.42 } }
                    ]
                }
            },
            {
                "value": {
                    "provider": "google-antigravity",
                    "cacheOnly": true,
                    "limits": [
                        { "id": "gemini-5h", "window": { "durationMs": 18000000 },
                          "amount": { "remainingFraction": 0.05 } }
                    ]
                }
            }
        ]
    })JSON";
    QVariantMap snap = AiQuotaProvider::buildSnapshotFromRawJson(rawJson, 1000000000);
    QVariantMap agy = snap.value(QStringLiteral("antigravity")).toMap();
    QCOMPARE(agy.value(QStringLiteral("remainingPercent")).toInt(), 42);

    // Undated row alone, with a transient error, is still not quota.
    QByteArray failed = R"JSON({
        "ompCache": [
            {
                "value": {
                    "provider": "google-antigravity",
                    "cacheOnly": true,
                    "limits": [
                        { "id": "gemini-5h", "window": { "durationMs": 18000000 },
                          "amount": { "remainingFraction": 0.05 } }
                    ]
                }
            }
        ],
        "errors": { "antigravity": "network" }
    })JSON";
    QVariantMap failedSnap = AiQuotaProvider::buildSnapshotFromRawJson(failed, 1000000000);
    QVariantMap failedAgy = failedSnap.value(QStringLiteral("antigravity")).toMap();
    QCOMPARE(failedAgy.value(QStringLiteral("connected")).toBool(), false);
    QCOMPARE(failedAgy.value(QStringLiteral("primaryText")).toString(), QStringLiteral("Unreachable"));
}

void TestAiQuota::testProbeHelperRunsFromResource() {
    // Same launch shape as refresh(): python3 -c <resource source>. --help exits
    // before any credential or network access.
    const QByteArray helper = AiQuotaProvider::probeHelperSource();
    QVERIFY(!helper.isEmpty());

    QProcess process;
    process.start(QStringLiteral("python3"),
                  {QStringLiteral("-c"), QString::fromUtf8(helper), QStringLiteral("--help")});
    QVERIFY(process.waitForStarted(5000));
    QVERIFY(process.waitForFinished(20000));
    QCOMPARE(process.exitStatus(), QProcess::NormalExit);
    QCOMPARE(process.exitCode(), 0);
    const QString output = QString::fromUtf8(process.readAllStandardOutput());
    QVERIFY(output.contains(QStringLiteral("--configure-antigravity")));
}

QTEST_MAIN(TestAiQuota)
#include "tst_ai_quota.moc"
