#include "ai_quota_provider.h"
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonArray>
#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QStandardPaths>
#include <QHash>
#include <QSet>
#include <cmath>
#include <algorithm>

// The helper is embedded as a resource so the installed UI never depends on a
// repository path; it is the same file the GNOME extension runs.
static const char *PROBE_RESOURCE = ":/linux-island/ai_quota_probe.py";

QByteArray AiQuotaProvider::probeHelperSource() {
    QFile file(QString::fromLatin1(PROBE_RESOURCE));
    if (!file.open(QIODevice::ReadOnly)) {
        return {};
    }
    return file.readAll();
}

AiQuotaProvider::AiQuotaProvider(QObject *parent)
    : QObject(parent) {
    // Initial default offline maps. m_checking stays true until the first probe
    // finishes so the UI says "Checking…" instead of claiming "No active session".
    m_antigravity = {
        {QStringLiteral("connected"), false},
        {QStringLiteral("remainingPercent"), 0},
        {QStringLiteral("usedPercent"), 0},
        {QStringLiteral("primaryText"), QStringLiteral("Checking…")},
        {QStringLiteral("detailText"), QStringLiteral("Checking…")},
        {QStringLiteral("altDetailText"), QStringLiteral("Checking…")},
        {QStringLiteral("percent5h"), 0},
        {QStringLiteral("percent7d"), 0},
        {QStringLiteral("has5h"), false},
        {QStringLiteral("has7d"), false},
        {QStringLiteral("detail5h"), QStringLiteral("5h: --%")},
        {QStringLiteral("detail7d"), QStringLiteral("7d: --%")}
    };
    m_codex = m_antigravity;
    m_claude = m_antigravity;

    loadCachedSnapshot();
    refresh();
}

AiQuotaProvider::~AiQuotaProvider() {
    if (m_timeout) {
        m_timeout->stop();
    }
    if (m_process && m_process->state() != QProcess::NotRunning) {
        m_process->kill();
        m_process->waitForFinished(500);
    }
}

namespace {

bool isAntigravityEntry(const QJsonValue &value) {
    QJsonObject entry = value.toObject();
    QJsonObject val = entry.contains(QStringLiteral("value")) && entry.value(QStringLiteral("value")).isObject()
                          ? entry.value(QStringLiteral("value")).toObject()
                          : entry;
    const QString provider = val.value(QStringLiteral("provider")).toString();
    return provider == QLatin1String("google-antigravity") || provider == QLatin1String("antigravity");
}

// An OMP report is undated cache data: `cacheOnly` rows are excluded before any
// snapshot, so they cannot override verified quota or outlive the cache window.
bool isLiveAntigravityEntry(const QJsonValue &value) {
    QJsonObject entry = value.toObject();
    QJsonObject val = entry.contains(QStringLiteral("value")) && entry.value(QStringLiteral("value")).isObject()
                          ? entry.value(QStringLiteral("value")).toObject()
                          : entry;
    const QString provider = val.value(QStringLiteral("provider")).toString();
    const bool agy = provider == QLatin1String("google-antigravity")
                     || provider == QLatin1String("antigravity");
    return agy && !val.value(QStringLiteral("cacheOnly")).toBool();
}

QJsonObject withoutAntigravityRows(const QJsonObject &raw) {
    QJsonObject copy = raw;
    QJsonArray kept;
    for (const QJsonValue &value : raw.value(QStringLiteral("ompCache")).toArray()) {
        if (!isAntigravityEntry(value)) kept.append(value);
    }
    copy[QStringLiteral("ompCache")] = kept;
    return copy;
}

}  // namespace

QString AiQuotaProvider::cacheFilePath() const {
    const QString dir = QStandardPaths::writableLocation(QStandardPaths::GenericCacheLocation)
                        + QStringLiteral("/linux-island");
    return dir + QStringLiteral("/ai-quota-probe.json");
}

void AiQuotaProvider::loadCachedSnapshot() {
    QFile file(cacheFilePath());
    if (!file.open(QIODevice::ReadOnly)) return;
    const QByteArray contents = file.readAll();
    file.close();

    QJsonDocument doc = QJsonDocument::fromJson(contents);
    QJsonObject root = doc.object();
    const qint64 savedAt = qint64(root.value(QStringLiteral("savedAt")).toDouble());
    QJsonObject raw = root.value(QStringLiteral("raw")).toObject();
    if (raw.isEmpty() || savedAt <= 0) return;

    // A stale quota reading is worse than an honest "checking" state.
    constexpr qint64 kCacheTtlMs = 30LL * 60 * 1000;
    const qint64 nowMs = QDateTime::currentMSecsSinceEpoch();
    if (nowMs - savedAt > kCacheTtlMs) return;

    // Antigravity ages from its last successful fetch, not from the file write.
    // A cache without that timestamp cannot prove freshness, so drop its rows.
    const qint64 agyFetchedAt = qint64(root.value(QStringLiteral("agyFetchedAt")).toDouble());
    const bool agyFresh = agyFetchedAt > 0 && nowMs - agyFetchedAt <= kCacheTtlMs;
    if (!agyFresh) {
        raw = withoutAntigravityRows(raw);
    }
    m_lastAgyFetchedAt = agyFresh ? agyFetchedAt : 0;

    const QByteArray rawJson = QJsonDocument(raw).toJson(QJsonDocument::Compact);
    QVariantMap snapshot = buildSnapshotFromRawJson(rawJson, QDateTime::currentMSecsSinceEpoch());
    if (!snapshot.contains(QStringLiteral("antigravity"))) return;

    m_lastRawJson = rawJson;
    m_lastAgySavedAt = agyFetchedAt;
    m_antigravity = snapshot.value(QStringLiteral("antigravity")).toMap();
    m_codex = snapshot.value(QStringLiteral("codex")).toMap();
    m_claude = snapshot.value(QStringLiteral("claude")).toMap();
    m_antigravity[QStringLiteral("cached")] = true;
    m_codex[QStringLiteral("cached")] = true;
    m_claude[QStringLiteral("cached")] = true;
    // Cached numbers are shown immediately, so the page is no longer "checking"
    // even though a background refresh is still in flight.
    m_checking = false;
}

void AiQuotaProvider::saveCachedSnapshot(const QByteArray &rawJson) {
    const QJsonDocument rawDoc = QJsonDocument::fromJson(rawJson);
    if (!rawDoc.isObject()) return;

    QJsonObject root;
    root[QStringLiteral("savedAt")] = double(QDateTime::currentMSecsSinceEpoch());
    root[QStringLiteral("agyFetchedAt")] = double(m_lastAgyFetchedAt);
    root[QStringLiteral("raw")] = rawDoc.object();

    const QString path = cacheFilePath();
    QDir().mkpath(QFileInfo(path).absolutePath());
    QFile file(path);
    if (!file.open(QIODevice::WriteOnly | QIODevice::Truncate)) return;
    file.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner);
    file.write(QJsonDocument(root).toJson(QJsonDocument::Compact));
    file.close();
}

QString AiQuotaProvider::formatResetCountdown(qint64 resetsAtMs, qint64 nowMs) {
    if (resetsAtMs <= 0) return QString();
    qint64 diffMs = resetsAtMs - nowMs;
    if (diffMs <= 0) return QStringLiteral("now");
    if (diffMs < 3600000) {
        qint64 m = std::max<qint64>(1, diffMs / 60000);
        return QString::number(m) + QStringLiteral("m");
    }
    if (diffMs < 86400000) {
        qint64 h = diffMs / 3600000;
        qint64 m = (diffMs % 3600000) / 60000;
        return QString::number(h) + QStringLiteral("h ") + QString::number(m) + QStringLiteral("m");
    }
    qint64 d = diffMs / 86400000;
    qint64 h = (diffMs % 86400000) / 3600000;
    return QString::number(d) + QStringLiteral("d ") + QString::number(h) + QStringLiteral("h");
}

static int parseLimitPercent(const QJsonObject &limitObj) {
    QJsonObject amt = limitObj.value(QStringLiteral("amount")).toObject();
    if (amt.contains(QStringLiteral("remainingFraction"))) {
        double rf = amt.value(QStringLiteral("remainingFraction")).toDouble();
        return std::clamp<int>(std::round(rf * 100.0), 0, 100);
    }
    if (amt.contains(QStringLiteral("usedFraction"))) {
        double uf = amt.value(QStringLiteral("usedFraction")).toDouble();
        return std::clamp<int>(std::round((1.0 - uf) * 100.0), 0, 100);
    }
    if (amt.contains(QStringLiteral("remaining")) && amt.contains(QStringLiteral("limit"))) {
        double rem = amt.value(QStringLiteral("remaining")).toDouble();
        double lim = amt.value(QStringLiteral("limit")).toDouble();
        if (lim > 0) {
            return std::clamp<int>(std::round((rem / lim) * 100.0), 0, 100);
        }
    }
    return 100;
}

namespace {

struct AntigravityErrorText {
    const char *primary;
    const char *detail;
};

AntigravityErrorText antigravityErrorText(const QString &code) {
    // Kept in step with ANTIGRAVITY_ERROR_TEXT in extension/lib/aiQuota.js.
    static const QHash<QString, AntigravityErrorText> table = {
        {QStringLiteral("oauth_config_missing"), {"Setup needed", "Set up Antigravity quota sync"}},
        {QStringLiteral("oauth_client_invalid"), {"Setup invalid", "Check Antigravity OAuth setup"}},
        {QStringLiteral("reauth_required"), {"Sign in again", "Check OAuth setup or sign in again"}},
        {QStringLiteral("token_expired"), {"Sign in again", "Check OAuth setup or sign in again"}},
        {QStringLiteral("keyring_locked"), {"Keyring locked", "Unlock keyring to sync"}},
        {QStringLiteral("keyring_unavailable"), {"Unavailable", "Credential service unavailable"}},
        {QStringLiteral("forbidden"), {"Access denied", "Quota access denied"}},
        {QStringLiteral("rate_limited"), {"Rate limited", "Too many requests · retry later"}},
        {QStringLiteral("network"), {"Unreachable", "Network error · retrying"}},
        {QStringLiteral("service_unavailable"), {"Unavailable", "Quota service unavailable"}},
        {QStringLiteral("invalid_response"), {"Unavailable", "Quota response unavailable"}},
    };
    return table.value(code, {"Offline", "No active session"});
}

bool isTerminalAntigravityError(const QString &code) {
    static const QSet<QString> terminal = {
        QStringLiteral("oauth_config_missing"), QStringLiteral("oauth_client_invalid"),
        QStringLiteral("reauth_required"), QStringLiteral("token_expired"),
        QStringLiteral("keyring_locked"), QStringLiteral("keyring_unavailable"),
        QStringLiteral("forbidden"), QStringLiteral("invalid_response"),
    };
    return terminal.contains(code);
}

bool isTransientAntigravityError(const QString &code) {
    static const QSet<QString> transient = {
        QStringLiteral("network"), QStringLiteral("rate_limited"),
        QStringLiteral("service_unavailable"),
    };
    return transient.contains(code);
}

}  // namespace

QVariantMap AiQuotaProvider::buildSnapshotFromRawJson(const QByteArray &rawJson, qint64 nowMs) {
    QJsonDocument doc = QJsonDocument::fromJson(rawJson);
    QJsonObject root = doc.object();

    QVariantMap result;

    // 1. Antigravity
    QVariantMap agy;
    agy[QStringLiteral("connected")] = false;
    agy[QStringLiteral("remainingPercent")] = 0;
    agy[QStringLiteral("usedPercent")] = 0;
    agy[QStringLiteral("primaryText")] = QStringLiteral("Offline");
    agy[QStringLiteral("detailText")] = QStringLiteral("No active session");
    agy[QStringLiteral("altDetailText")] = QStringLiteral("No active session");
    agy[QStringLiteral("percent5h")] = 0;
    agy[QStringLiteral("percent7d")] = 0;
    agy[QStringLiteral("has5h")] = false;
    agy[QStringLiteral("has7d")] = false;
    agy[QStringLiteral("weeklyWindow")] = QVariant();
    agy[QStringLiteral("checking")] = false;
    agy[QStringLiteral("cached")] = false;
    agy[QStringLiteral("detail5h")] = QStringLiteral("5h: --%");
    agy[QStringLiteral("detail7d")] = QStringLiteral("7d: --%");

    // 2. Codex
    QVariantMap codex = agy;

    // 3. Claude
    QVariantMap claude = agy;

    int agyShared5 = -1;
    int agyShared7 = -1;
    QString agySharedReset5;
    QString agySharedReset7;

    const QString agyErrorCode = root.value(QStringLiteral("errors")).toObject()
                                     .value(QStringLiteral("antigravity")).toString();
    const bool agyTerminal = isTerminalAntigravityError(agyErrorCode);

    QJsonArray ompCache = root.value(QStringLiteral("ompCache")).toArray();
    for (const QJsonValue &v : ompCache) {
        QJsonObject entry = v.toObject();
        QJsonObject val = entry.contains(QStringLiteral("value")) && entry.value(QStringLiteral("value")).isObject()
                              ? entry.value(QStringLiteral("value")).toObject()
                              : entry;

        QString provider = val.value(QStringLiteral("provider")).toString();
        QJsonArray limits = val.value(QStringLiteral("limits")).toArray();

        if (provider == QLatin1String("google-antigravity") || provider == QLatin1String("antigravity")) {
            // An undated OMP report would override verified quota or outlive the
            // cache window, and a stale row must not hide a terminal failure.
            if (agyTerminal || !isLiveAntigravityEntry(v)) continue;
            int p5 = -1;
            int p7 = -1;
            int pArgon = -1;
            QString reset5;
            QString reset7;
            QString resetArgon;

            for (const QJsonValue &lv : limits) {
                QJsonObject l = lv.toObject();
                QString lid = l.value(QStringLiteral("id")).toString().toLower();
                QString llabel = l.value(QStringLiteral("label")).toString().toLower();
                QJsonObject win = l.value(QStringLiteral("window")).toObject();
                qint64 dur = qint64(win.value(QStringLiteral("durationMs")).toDouble());
                qint64 resetAt = qint64(win.value(QStringLiteral("resetsAt")).toDouble());
                QString resetStr = (resetAt > 0) ? formatResetCountdown(resetAt, nowMs) : QString();

                int pct = parseLimitPercent(l);
                bool is3p = lid.contains(QLatin1String("anthropic")) || lid.contains(QLatin1String("openai")) ||
                            lid.contains(QLatin1String("3p")) || llabel.contains(QLatin1String("claude"));

                if (is3p) {
                    if (dur == 18000000 || lid.contains(QLatin1String("5h"))) {
                        agyShared5 = pct;
                        if (!resetStr.isEmpty()) agySharedReset5 = resetStr;
                    } else if (dur == 604800000 || lid.contains(QLatin1String("7d")) || lid.contains(QLatin1String("weekly"))) {
                        agyShared7 = pct;
                        if (!resetStr.isEmpty()) agySharedReset7 = resetStr;
                    }
                    continue;
                }

                if (lid.contains(QLatin1String("argon"))) {
                    pArgon = pct;
                    if (!resetStr.isEmpty()) resetArgon = resetStr;
                } else if (dur == 18000000 || lid.contains(QLatin1String("5h")) || lid.contains(QLatin1String("flash"))) {
                    p5 = pct;
                    if (!resetStr.isEmpty()) reset5 = resetStr;
                } else if (dur == 604800000 || lid.contains(QLatin1String("7d")) || lid.contains(QLatin1String("weekly"))) {
                    p7 = pct;
                    if (!resetStr.isEmpty()) reset7 = resetStr;
                }
            }

            if (p5 >= 0 || p7 >= 0 || pArgon >= 0) {
                agy[QStringLiteral("connected")] = true;
                int act5 = (p5 >= 0) ? p5 : 100;
                int act7 = (p7 >= 0) ? p7 : ((pArgon >= 0) ? pArgon : 100);
                int minRem = std::min(act5, act7);
                if (pArgon >= 0) minRem = std::min(minRem, pArgon);

                agy[QStringLiteral("remainingPercent")] = minRem;
                agy[QStringLiteral("usedPercent")] = 100 - minRem;
                agy[QStringLiteral("primaryText")] = QString::number(minRem) + QStringLiteral("% left");
                agy[QStringLiteral("percent5h")] = act5;
                agy[QStringLiteral("percent7d")] = act7;
                agy[QStringLiteral("has5h")] = p5 >= 0;
                agy[QStringLiteral("has7d")] = p7 >= 0 || pArgon >= 0;
                agy[QStringLiteral("weeklyWindow")] = (p7 >= 0 || pArgon >= 0) ? QStringLiteral("7d") : QVariant();
                agy[QStringLiteral("detail5h")] = QStringLiteral("5h: ") + QString::number(act5) + QStringLiteral("%");
                agy[QStringLiteral("detail7d")] = QStringLiteral("7d: ") + QString::number(act7) + QStringLiteral("%");

                QString detail = (p5 >= 0)
                    ? QString::number(act5) + QStringLiteral("% left (") + QString::number(100 - act5) + QStringLiteral("% used)")
                    : QString::number(act7) + QStringLiteral("% left (") + QString::number(100 - act7) + QStringLiteral("% used)");
                if (p5 >= 0 && !reset5.isEmpty() && reset5 != QLatin1String("now")) {
                    detail += QStringLiteral(" · ↻ resets in ") + reset5;
                } else if (p5 < 0) {
                    QString eff = !reset7.isEmpty() ? reset7 : resetArgon;
                    if (!eff.isEmpty() && eff != QLatin1String("now")) detail += QStringLiteral(" · ↻ resets in ") + eff;
                }
                QString altDetail = QString::number(act7) + QStringLiteral("% left (") + QString::number(100 - act7) + QStringLiteral("% used)");
                if (pArgon >= 0 && p7 >= 0) {
                    altDetail += QStringLiteral(" · Argon: ") + QString::number(pArgon) + QStringLiteral("%");
                }
                QString effReset7 = !reset7.isEmpty() ? reset7 : resetArgon;
                if (!effReset7.isEmpty() && effReset7 != QLatin1String("now")) {
                    altDetail += QStringLiteral(" · ↻ resets in ") + effReset7;
                }
                agy[QStringLiteral("detailText")] = detail;
                agy[QStringLiteral("altDetailText")] = altDetail;
                agy[QStringLiteral("checking")] = false;
                agy[QStringLiteral("cached")] = false;
            }
        } else if (provider == QLatin1String("claude") || provider == QLatin1String("claude-code") || provider == QLatin1String("anthropic")) {
            int p5 = -1;
            int p7 = -1;
            QString reset5;
            QString reset7;
            for (const QJsonValue &lv : limits) {
                QJsonObject l = lv.toObject();
                QString lid = l.value(QStringLiteral("id")).toString().toLower();
                QJsonObject win = l.value(QStringLiteral("window")).toObject();
                qint64 dur = qint64(win.value(QStringLiteral("durationMs")).toDouble());
                qint64 resetAt = qint64(win.value(QStringLiteral("resetsAt")).toDouble());
                QString resetStr = (resetAt > 0) ? formatResetCountdown(resetAt, nowMs) : QString();
                int pct = parseLimitPercent(l);
                if (dur == 18000000 || lid.contains(QLatin1String("5h"))) {
                    p5 = pct;
                    if (!resetStr.isEmpty()) reset5 = resetStr;
                } else if (dur == 604800000 || lid.contains(QLatin1String("7d")) || lid.contains(QLatin1String("weekly"))) {
                    p7 = pct;
                    if (!resetStr.isEmpty()) reset7 = resetStr;
                }
            }
            if (p5 >= 0 || p7 >= 0) {
                claude[QStringLiteral("connected")] = true;
                claude[QStringLiteral("source")] = QStringLiteral("standalone");
                int act5 = (p5 >= 0) ? p5 : 100;
                int act7 = (p7 >= 0) ? p7 : 100;
                int minRem = std::min(act5, act7);
                claude[QStringLiteral("remainingPercent")] = minRem;
                claude[QStringLiteral("usedPercent")] = 100 - minRem;
                claude[QStringLiteral("primaryText")] = QString::number(minRem) + QStringLiteral("% left");
                claude[QStringLiteral("percent5h")] = act5;
                claude[QStringLiteral("percent7d")] = act7;
                claude[QStringLiteral("has5h")] = p5 >= 0;
                claude[QStringLiteral("has7d")] = p7 >= 0;
                claude[QStringLiteral("weeklyWindow")] = (p7 >= 0) ? QStringLiteral("7d") : QVariant();
                claude[QStringLiteral("checking")] = false;
                claude[QStringLiteral("cached")] = false;
                claude[QStringLiteral("detail5h")] = QStringLiteral("5h: ") + QString::number(act5) + QStringLiteral("%");
                claude[QStringLiteral("detail7d")] = QStringLiteral("7d: ") + QString::number(act7) + QStringLiteral("%");
                QString d5 = QString::number(act5) + QStringLiteral("% left (") + QString::number(100 - act5) + QStringLiteral("% used)");
                if (!reset5.isEmpty() && reset5 != QLatin1String("now")) d5 += QStringLiteral(" · ↻ resets in ") + reset5;
                QString d7 = QString::number(act7) + QStringLiteral("% left (") + QString::number(100 - act7) + QStringLiteral("% used)");
                if (!reset7.isEmpty() && reset7 != QLatin1String("now")) d7 += QStringLiteral(" · ↻ resets in ") + reset7;
                claude[QStringLiteral("detailText")] = d5;
                claude[QStringLiteral("altDetailText")] = d7;
            }
        }
    }

    // Codex Device
    if (root.contains(QStringLiteral("deviceCodex")) && root.value(QStringLiteral("deviceCodex")).isObject()) {
        QJsonObject dc = root.value(QStringLiteral("deviceCodex")).toObject();
        QJsonObject pw = dc.value(QStringLiteral("primary")).toObject();
        QJsonObject sw = dc.value(QStringLiteral("secondary")).toObject();

        double u5 = pw.value(QStringLiteral("used_percent")).toDouble();
        double u7 = sw.value(QStringLiteral("used_percent")).toDouble();
        int rem5 = std::clamp<int>(100 - std::round(u5), 0, 100);
        int rem7 = std::clamp<int>(100 - std::round(u7), 0, 100);

        qint64 r5Raw = qint64(pw.value(QStringLiteral("resets_at")).toDouble());
        qint64 r7Raw = qint64(sw.value(QStringLiteral("resets_at")).toDouble());
        qint64 r5Ms = (r5Raw > 0) ? (r5Raw > 100000000000LL ? r5Raw : r5Raw * 1000LL) : 0;
        qint64 r7Ms = (r7Raw > 0) ? (r7Raw > 100000000000LL ? r7Raw : r7Raw * 1000LL) : 0;
        if (r5Ms > 0 && nowMs >= r5Ms) rem5 = 100;
        if (r7Ms > 0 && nowMs >= r7Ms) rem7 = 100;
        QString reset5 = (r5Ms > nowMs) ? formatResetCountdown(r5Ms, nowMs) : QString();
        QString reset7 = (r7Ms > nowMs) ? formatResetCountdown(r7Ms, nowMs) : QString();

        codex[QStringLiteral("connected")] = true;
        int minRem = std::min(rem5, rem7);
        codex[QStringLiteral("remainingPercent")] = minRem;
        codex[QStringLiteral("usedPercent")] = 100 - minRem;
        codex[QStringLiteral("primaryText")] = QString::number(minRem) + QStringLiteral("% left");
        codex[QStringLiteral("percent5h")] = rem5;
        codex[QStringLiteral("percent7d")] = rem7;
        codex[QStringLiteral("has5h")] = !pw.isEmpty();
        codex[QStringLiteral("has7d")] = !sw.isEmpty();
        if (!sw.isEmpty()) {
            const qint64 secondaryMinutes = qint64(sw.value(QStringLiteral("window_minutes")).toDouble());
            codex[QStringLiteral("weeklyWindow")] = (secondaryMinutes >= 28LL * 24 * 60)
                ? QStringLiteral("30d") : QStringLiteral("7d");
        }
        codex[QStringLiteral("checking")] = false;
        codex[QStringLiteral("cached")] = false;
        codex[QStringLiteral("detail5h")] = QStringLiteral("5h: ") + QString::number(rem5) + QStringLiteral("%");
        codex[QStringLiteral("detail7d")] = QStringLiteral("7d: ") + QString::number(rem7) + QStringLiteral("%");

        QString d5 = QString::number(rem5) + QStringLiteral("% left (") + QString::number(100 - rem5) + QStringLiteral("% used)");
        if (!reset5.isEmpty() && reset5 != QLatin1String("now")) d5 += QStringLiteral(" · ↻ resets in ") + reset5;
        QString d7 = QString::number(rem7) + QStringLiteral("% left (") + QString::number(100 - rem7) + QStringLiteral("% used)");
        if (!reset7.isEmpty() && reset7 != QLatin1String("now")) d7 += QStringLiteral(" · ↻ resets in ") + reset7;
        codex[QStringLiteral("detailText")] = d5;
        codex[QStringLiteral("altDetailText")] = d7;
    }

    // Claude fallback 1: Antigravity shared Claude & GPT quota
    if (!claude.value(QStringLiteral("connected")).toBool() && (agyShared5 >= 0 || agyShared7 >= 0)) {
        int act5 = (agyShared5 >= 0) ? agyShared5 : 100;
        int act7 = (agyShared7 >= 0) ? agyShared7 : 100;
        int minRem = std::min(act5, act7);
        claude[QStringLiteral("connected")] = true;
        claude[QStringLiteral("source")] = QStringLiteral("antigravity-shared");
        claude[QStringLiteral("remainingPercent")] = minRem;
        claude[QStringLiteral("usedPercent")] = 100 - minRem;
        claude[QStringLiteral("primaryText")] = QString::number(minRem) + QStringLiteral("% left");
        claude[QStringLiteral("percent5h")] = act5;
        claude[QStringLiteral("percent7d")] = act7;
        claude[QStringLiteral("has5h")] = agyShared5 >= 0;
        claude[QStringLiteral("has7d")] = agyShared7 >= 0;
        claude[QStringLiteral("weeklyWindow")] = (agyShared7 >= 0) ? QStringLiteral("7d") : QVariant();
        claude[QStringLiteral("checking")] = false;
        claude[QStringLiteral("cached")] = false;
        claude[QStringLiteral("detail5h")] = QStringLiteral("5h: ") + QString::number(act5) + QStringLiteral("%");
        claude[QStringLiteral("detail7d")] = QStringLiteral("7d: ") + QString::number(act7) + QStringLiteral("%");
        QString d5 = QString::number(act5) + QStringLiteral("% left (") + QString::number(100 - act5) + QStringLiteral("% used)");
        if (!agySharedReset5.isEmpty() && agySharedReset5 != QLatin1String("now")) d5 += QStringLiteral(" · ↻ resets in ") + agySharedReset5;
        QString d7 = QString::number(act7) + QStringLiteral("% left (") + QString::number(100 - act7) + QStringLiteral("% used)");
        if (!agySharedReset7.isEmpty() && agySharedReset7 != QLatin1String("now")) d7 += QStringLiteral(" · ↻ resets in ") + agySharedReset7;
        if (agyShared5 < 0 && agyShared7 >= 0) d5 = QStringLiteral("7d ") + d7 + QStringLiteral(" (AGY)");
        else if (agyShared7 < 0 && agyShared5 >= 0) d7 = QStringLiteral("5h ") + d5 + QStringLiteral(" (AGY)");
        claude[QStringLiteral("detailText")] = d5;
        claude[QStringLiteral("altDetailText")] = d7;
    }

    // Claude fallback 2: local CLI installed
    if (!claude.value(QStringLiteral("connected")).toBool()) {
        QJsonObject cl = root.value(QStringLiteral("claudeLocal")).toObject();
        if (cl.value(QStringLiteral("installed")).toBool()) {
            claude[QStringLiteral("connected")] = true;
            claude[QStringLiteral("source")] = QStringLiteral("local-installed");
            claude[QStringLiteral("remainingPercent")] = 100;
            claude[QStringLiteral("usedPercent")] = 0;
            claude[QStringLiteral("primaryText")] = QStringLiteral("Ready");
            claude[QStringLiteral("detailText")] = QStringLiteral("Claude Code CLI installed");
            claude[QStringLiteral("altDetailText")] = QStringLiteral("Claude Code CLI installed");
            claude[QStringLiteral("has5h")] = false;
            claude[QStringLiteral("has7d")] = false;
            claude[QStringLiteral("weeklyWindow")] = QVariant();
            claude[QStringLiteral("checking")] = false;
            claude[QStringLiteral("cached")] = false;
            claude[QStringLiteral("detail5h")] = QStringLiteral("5h: --%");
            claude[QStringLiteral("detail7d")] = QStringLiteral("7d: --%");
        }
    }
    result[QStringLiteral("antigravity")] = agy;
    if (!agy.value(QStringLiteral("connected")).toBool() && !agyErrorCode.isEmpty()) {
        const AntigravityErrorText text = antigravityErrorText(agyErrorCode);
        agy[QStringLiteral("primaryText")] = QString::fromUtf8(text.primary);
        agy[QStringLiteral("detailText")] = QString::fromUtf8(text.detail);
        agy[QStringLiteral("altDetailText")] = QString::fromUtf8(text.detail);
        agy[QStringLiteral("error")] = agyErrorCode;
        result[QStringLiteral("antigravity")] = agy;
    }
    result[QStringLiteral("codex")] = codex;
    result[QStringLiteral("claude")] = claude;
    return result;
}

void AiQuotaProvider::refresh() {
    if (m_refreshing) return;
    m_refreshing = true;
    emit refreshingChanged();

    if (!m_process) {
        m_process = new QProcess(this);
        connect(m_process, QOverload<int, QProcess::ExitStatus>::of(&QProcess::finished),
                this, &AiQuotaProvider::onProcessFinished);
        // If python3 is missing or fails to start, finished() is never emitted
        // and m_refreshing would stay true forever, permanently wedging refresh().
        connect(m_process, &QProcess::errorOccurred, this, [this](QProcess::ProcessError) {
            finishRefresh();
        });
    }

    if (!m_timeout) {
        m_timeout = new QTimer(this);
        m_timeout->setSingleShot(true);
        connect(m_timeout, &QTimer::timeout, this, [this]() {
            // A hung probe must not leave the page stuck on "Checking…" forever.
            if (m_process && m_process->state() != QProcess::NotRunning) {
                m_process->kill();
            }
            finishRefresh();
        });
    }
    m_timeout->start(15000);

    const QByteArray helper = probeHelperSource();
    if (helper.isEmpty()) {
        // Missing resource means no probe can run: settle instead of wedging.
        m_process->kill();
        finishRefresh();
        return;
    }
    m_process->start(QStringLiteral("python3"), {QStringLiteral("-c"), QString::fromUtf8(helper)});
}

void AiQuotaProvider::finishRefresh() {
    if (m_timeout) m_timeout->stop();
    if (!m_refreshing && !m_checking) return;
    m_refreshing = false;
    m_checking = false;
    emit refreshingChanged();
    emit quotaChanged();
}

void AiQuotaProvider::onProcessFinished(int exitCode, QProcess::ExitStatus exitStatus) {
    if (exitStatus == QProcess::NormalExit && exitCode == 0 && m_process) {
        QByteArray stdoutData = m_process->readAllStandardOutput();
        qint64 nowMs = QDateTime::currentMSecsSinceEpoch();

        auto isAgyEntry = [](const QJsonValue &val) { return isLiveAntigravityEntry(val); };

        bool preserved = false;
        bool hasLiveAgy = false;
        QJsonArray omp;
        QJsonDocument rawDoc = QJsonDocument::fromJson(stdoutData);
        if (rawDoc.isObject()) {
            QJsonObject rawObj = rawDoc.object();
            omp = rawObj.value(QStringLiteral("ompCache")).toArray();
            // Undated OMP Antigravity rows never reach a snapshot or the cache.
            QJsonArray dated;
            for (const QJsonValue &value : omp) {
                if (!isAntigravityEntry(value) || isLiveAntigravityEntry(value)) dated.append(value);
            }
            if (dated.size() != omp.size()) {
                omp = dated;
                rawObj[QStringLiteral("ompCache")] = omp;
                stdoutData = QJsonDocument(rawObj).toJson(QJsonDocument::Compact);
            }
            hasLiveAgy = std::any_of(omp.begin(), omp.end(), isAgyEntry);
            const QString agyError = rawObj.value(QStringLiteral("errors")).toObject()
                                         .value(QStringLiteral("antigravity")).toString();
            if (hasLiveAgy) {
                m_lastAgyFetchedAt = nowMs;
            } else if (isTransientAntigravityError(agyError)
                       && !m_lastRawJson.isEmpty()
                       && m_lastAgyFetchedAt > 0
                       && nowMs - m_lastAgyFetchedAt <= 30LL * 60 * 1000) {
                // Only transient failures fall back; the reading keeps its age.
                QJsonObject prevObj = QJsonDocument::fromJson(m_lastRawJson).object();
                QJsonArray prevOmp = prevObj.value(QStringLiteral("ompCache")).toArray();
                bool added = false;
                for (const QJsonValue &pv : prevOmp) {
                    if (isAgyEntry(pv)) {
                        omp.append(pv);
                        added = true;
                    }
                }
                if (added) {
                    rawObj[QStringLiteral("ompCache")] = omp;
                    QJsonObject errs = rawObj.value(QStringLiteral("errors")).toObject();
                    errs.remove(QStringLiteral("antigravity"));
                    rawObj[QStringLiteral("errors")] = errs;
                    stdoutData = QJsonDocument(rawObj).toJson(QJsonDocument::Compact);
                    preserved = true;
                }
            }
            m_lastRawJson = stdoutData;
        }

        QVariantMap snapshot = buildSnapshotFromRawJson(stdoutData, nowMs);
        if (snapshot.contains(QStringLiteral("antigravity"))) {
            m_antigravity = snapshot.value(QStringLiteral("antigravity")).toMap();
            m_codex = snapshot.value(QStringLiteral("codex")).toMap();
            m_claude = snapshot.value(QStringLiteral("claude")).toMap();
            if (preserved && m_antigravity.value(QStringLiteral("connected")).toBool()) {
                // A preserved reading keeps its real age and is marked cached;
                // past the TTL the error is shown instead.
                m_antigravity[QStringLiteral("cached")] = true;
            }
            saveCachedSnapshot(stdoutData);
        }
    }
    finishRefresh();
}
