import QtQuick
import QtQuick.Controls
import QtQuick.Layouts

Item {
    id: root

    implicitWidth: parent ? parent.width : 320
    implicitHeight: contentHeight
    readonly property real contentHeight: 84

    property string selectedProvider: "antigravity"
    property string selectedWindow: "5h"

    readonly property var selectedQuotaData: {
        if (selectedProvider === "codex") return aiQuota.codex;
        if (selectedProvider === "claude") return aiQuota.claude;
        return aiQuota.antigravity;
    }

    readonly property string selectedProviderTitle: {
        if (selectedProvider === "codex") return "Codex";
        if (selectedProvider === "claude")
            return (aiQuota.claude && aiQuota.claude.source === "antigravity-shared") ? "Claude (AGY)" : "Claude";
        return "Antigravity";
    }

    readonly property bool selectedConnected: Boolean(selectedQuotaData && selectedQuotaData.connected)
    readonly property bool selectedHasWindow: Boolean(selectedQuotaData && (selectedWindow === "5h" ? selectedQuotaData.has5h : selectedQuotaData.has7d))
    readonly property int selectedPercent: selectedConnected && selectedHasWindow
        ? Math.round(Math.max(0, Math.min(100, Number(selectedWindow === "5h" ? selectedQuotaData.percent5h : selectedQuotaData.percent7d) || 0)))
        : 0
    readonly property string selectedDetailText: {
        const windowName = selectedWindow === "weekly"
            ? ((selectedQuotaData && selectedQuotaData.weeklyWindow === "30d") ? "30d" : "7d")
            : "5h";
        if (!selectedQuotaData || !selectedQuotaData.connected) {
            return `${selectedProviderTitle} · ${(selectedQuotaData && selectedQuotaData.detailText) ? selectedQuotaData.detailText : "Offline"}`;
        }
        const raw = selectedWindow === "5h"
            ? (selectedQuotaData.detailText || selectedQuotaData.altDetailText || "")
            : (selectedQuotaData.altDetailText || selectedQuotaData.detailText || "");
        return raw ? `${selectedProviderTitle} (${windowName}) · ${raw}` : `${selectedProviderTitle} · ${windowName}`;
    }

    Timer {
        interval: 15000
        running: root.visible && root.SwipeView.isCurrentItem && islandClient.uiState === "EXPANDED"
        repeat: true
        triggeredOnStart: true
        onTriggered: aiQuota.refresh()
    }

    component ProviderColumn: ColumnLayout {
        id: colRoot
        property string providerId: ""
        property string providerName: ""
        property string iconSource: ""
        property var quotaData: null

        readonly property bool selected: root.selectedProvider === providerId
        readonly property bool connected: Boolean(quotaData && quotaData.connected)
        readonly property bool has5h: Boolean(quotaData && quotaData.has5h)
        readonly property bool has7d: Boolean(quotaData && quotaData.has7d)
        readonly property string weeklyLabel: (quotaData && quotaData.weeklyWindow === "30d") ? "30d" : "7d"

        // Both windows stay readable before any interaction; unavailable ones
        // read "--%" instead of a stale or invented number.
        readonly property string line5h: "5h · " + (connected && has5h
            ? Math.round(Math.max(0, Math.min(100, Number(quotaData.percent5h) || 0))) + "% left"
            : "--%")
        readonly property string lineWeekly: weeklyLabel + " · " + (connected && has7d
            ? Math.round(Math.max(0, Math.min(100, Number(quotaData.percent7d) || 0))) + "% left"
            : "--%")

        Layout.fillWidth: true
        spacing: 2

        // Icon + name
        Item {
            Layout.alignment: Qt.AlignLeft
            implicitWidth: nameRow.implicitWidth
            implicitHeight: nameRow.implicitHeight

            Row {
                id: nameRow
                spacing: 4

                Image {
                    width: 12
                    height: 12
                    anchors.verticalCenter: parent.verticalCenter
                    source: colRoot.iconSource
                    fillMode: Image.PreserveAspectFit
                }

                Text {
                    text: colRoot.providerName
                    font.pixelSize: 10
                    font.weight: colRoot.selected ? Font.Bold : Font.Medium
                    color: colRoot.selected ? IslandTheme.textPrimary : IslandTheme.textSecondary
                }
            }

            MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: root.selectedProvider = colRoot.providerId
            }
        }

        // Always-visible 5h / 7d quota lines (no bars, no period pills).
        Text {
            id: line5hText
            Layout.fillWidth: true
            text: colRoot.line5h
            font.pixelSize: 11
            font.weight: colRoot.selected && root.selectedWindow === "5h" ? Font.Bold : Font.Normal
            color: colRoot.selected && root.selectedWindow === "5h"
                ? IslandTheme.accentPrimary
                : (line5hMouse.containsMouse ? IslandTheme.textPrimary : IslandTheme.textSecondary)
            elide: Text.ElideRight
            activeFocusOnTab: true

            Rectangle {
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.bottom: parent.bottom
                height: 1
                color: IslandTheme.borderFocus
                visible: line5hText.activeFocus
            }

            MouseArea {
                id: line5hMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: {
                    root.selectedProvider = colRoot.providerId;
                    root.selectedWindow = "5h";
                }
            }
        }

        Text {
            id: lineWeeklyText
            Layout.fillWidth: true
            text: colRoot.lineWeekly
            font.pixelSize: 11
            font.weight: colRoot.selected && root.selectedWindow === "weekly" ? Font.Bold : Font.Normal
            color: colRoot.selected && root.selectedWindow === "weekly"
                ? IslandTheme.accentPrimary
                : (lineWeeklyMouse.containsMouse ? IslandTheme.textPrimary : IslandTheme.textSecondary)
            elide: Text.ElideRight
            activeFocusOnTab: true

            Rectangle {
                anchors.left: parent.left
                anchors.right: parent.right
                anchors.bottom: parent.bottom
                height: 1
                color: IslandTheme.borderFocus
                visible: lineWeeklyText.activeFocus
            }

            MouseArea {
                id: lineWeeklyMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: {
                    root.selectedProvider = colRoot.providerId;
                    root.selectedWindow = "weekly";
                }
            }
        }
    }

    ColumnLayout {
        anchors.fill: parent
        spacing: 4

        // Top Bar
        RowLayout {
            Layout.fillWidth: true
            Layout.preferredHeight: 14

            Text {
                text: aiQuota.checking ? "AI Quota · checking…" : "AI Quota"
                font.pixelSize: 11
                font.weight: Font.Bold
                color: IslandTheme.textSecondary
            }

            Item { Layout.fillWidth: true }

            Text {
                text: aiQuota.refreshing ? " …" : " ↻"
                font.pixelSize: 11
                font.weight: Font.Bold
                color: syncMouse.containsMouse ? IslandTheme.accentHover : IslandTheme.textSecondary

                MouseArea {
                    id: syncMouse
                    anchors.fill: parent
                    hoverEnabled: true
                    cursorShape: Qt.PointingHandCursor
                    onClicked: aiQuota.refresh()
                }
            }
        }

        // Borderless provider columns
        RowLayout {
            Layout.fillWidth: true
            Layout.preferredHeight: 50
            spacing: 6

            ProviderColumn {
                providerId: "antigravity"
                providerName: "Antigravity"
                iconSource: "qrc:/linuxisland/ui/icons/antigravity.png"
                quotaData: aiQuota.antigravity
            }

            ProviderColumn {
                providerId: "codex"
                providerName: "Codex"
                iconSource: "qrc:/linuxisland/ui/icons/codex.png"
                quotaData: aiQuota.codex
            }

            ProviderColumn {
                providerId: "claude"
                providerName: (aiQuota.claude && aiQuota.claude.source === "antigravity-shared") ? "Claude (AGY)" : "Claude"
                iconSource: "qrc:/linuxisland/ui/icons/claude.png"
                quotaData: aiQuota.claude
            }
        }

        // Borderless reset detail for the selected window
        ColumnLayout {
            Layout.fillWidth: true
            Layout.preferredHeight: 12
            spacing: 3

            RowLayout {
                Layout.fillWidth: true
                spacing: 6

                Text {
                    text: root.selectedDetailText
                    font.pixelSize: 9
                    color: IslandTheme.textSecondary
                    Layout.fillWidth: true
                    elide: Text.ElideRight
                }


            }
        }
    }
}
