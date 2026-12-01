// GNOME Shell Floating Dynamic Island UI actor
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import * as GrabHelper from 'resource:///org/gnome/shell/ui/grabHelper.js';
import {MediaView, CAPSULE_SIZES, getLocalUiGIcon} from './mediaView.js';
import {BeatBars} from './beatBars.js';
import {loadLocalArtwork} from '../lib/localArtwork.js';
import {formatTimerCompact, isTimerActive} from '../lib/timeFormat.js';
import {capsuleOrigin, clampToMonitor, isFloating, extensionModeFor} from '../lib/displayMode.js';

export class Capsule {
    constructor({
        onControlAction,
        onInteractionEvent,
        onMediaOpen,
        onUpdateSettings,
        onSetActivePlayer,
        onWhatsAppActivate,
        onStartTimer,
        onControlTimer,
        onTimerStats,
        scheduler,
        artworkLoader,
        idleTimeoutMs = 10000,
    } = {}) {
        this._onControlAction = onControlAction ?? (() => {});
        this._onInteractionEvent = onInteractionEvent ?? (() => {});
        this._onMediaOpen = onMediaOpen ?? (() => {});
        this._onUpdateSettings = onUpdateSettings ?? (() => {});
        this._onSetActivePlayer = onSetActivePlayer ?? (() => {});
        this._onWhatsAppActivate = onWhatsAppActivate ?? (() => {});
        this._onStartTimer = onStartTimer ?? (() => {});
        this._onControlTimer = onControlTimer ?? (() => {});
        this._onTimerStats = onTimerStats ?? (() => {});
        this._whatsappEnabled = false;
        this._whatsappActivity = false;
        this._scheduler = scheduler ?? {
            setTimeout: (fn, ms) => setTimeout(fn, ms),
            clearTimeout: id => clearTimeout(id),
        };
        this._loadArtwork = artworkLoader ?? (typeof loadLocalArtwork !== 'undefined' ? loadLocalArtwork : async () => null);
        this._idleTimeoutMs = idleTimeoutMs;
        this._idleTimer = null;
        this._mediaOpenIdleId = null;
        this._isIdleCircle = false;
        this._isPillExpanded = false;
        this._circleResizing = false;
        this._circleArtKey = null;
        this._circleArtCancellable = null;
        this._circleArtGeneration = 0;
        this._currentState = 'COMPACT';
        this._animationEnabled = true;
        // One geometry transition at a time. Every new transition or cancel
        // bumps the generation so a stale onComplete cannot overwrite the
        // newest state (rapid hover/pointer changes).
        this._transitionGeneration = 0;
        this._connected = true;
        this._hoverPreviewEnabled = true;
        this._lastMedia = null;
        this._displayMode = 'dynamic';
        this._timer = null;
        this._lastTimerState = 'idle';
        this._verticalOffset = 8;
        this._horizontalOffset = 0;

        // Root floating island widget
        this._widget = new St.BoxLayout({
            name: 'linux-island-pill',
            clip_to_allocation: true,
            style_class: 'linux-island__capsule',
            vertical: true,
            reactive: true,
            track_hover: true,
            can_focus: true,
        });
        this._widget.set_pivot_point(0.5, 0);
        this._themePreference = 'system';
        this._systemSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._themeSettingsId = this._systemSettings.connect('changed::color-scheme', () => this._applyTheme());
        // GNOME's own reduced-motion switch can flip while a tween is running;
        // finish immediately instead of leaving a half-morphed capsule.
        this._stSettings = St.Settings.get();
        this._stAnimationsId = this._stSettings?.connect?.('notify::enable-animations', () => {
            if (!this._stSettings?.enable_animations)
                this._settleMotion();
        }) ?? null;
        this._applyTheme();
        // A modal grab defaults to Shell.ActionMode.NONE, which filters out every
        // global keybinding while the island is open: Print would not open the
        // screenshot UI and Super would not open the overview. GNOME's own
        // popups pass POPUP mode for exactly this reason, so screenshot,
        // screencast, overview and other shell shortcuts keep working.
        this._grabHelper = new GrabHelper.GrabHelper(this._widget, {
            actionMode: Shell.ActionMode.POPUP,
        });

        // Compact pill row (visible in COMPACT/PREVIEW/PEEK)
        this._compactRow = new St.BoxLayout({
            style: 'spacing: 8px;',
            y_align: Clutter.ActorAlign.CENTER,
            x_align: Clutter.ActorAlign.CENTER,
            y_expand: true,
            x_expand: true,
            reactive: true,
        });

        this._iconKind = 'island';
        this._icon = new St.Icon({
            icon_name: 'start-here-symbolic',
            fallback_icon_name: 'applications-other-symbolic',
            icon_size: 14,
            style_class: 'linux-island__compact-icon',
            y_align: Clutter.ActorAlign.CENTER,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._setCompactIcon('island');

        this._circleArtBox = new St.BoxLayout({
            style: 'width: 32px; height: 32px; border-radius: 999px;',
            style_class: 'linux-island__artwork linux-island__circle-thumbnail',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: false,
        });
        this._circleArtIcon = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            fallback_icon_name: 'audio-x-generic-symbolic',
            icon_size: 20,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._circleArtBox.add_child(this._circleArtIcon);
        this._circleArtBox.visible = false;

        this._label = new St.Label({
            text: '',
            style_class: 'linux-island__label',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        this._compactRow.add_child(this._icon);
        this._compactRow.add_child(this._circleArtBox);
        this._compactRow.add_child(this._label);
        this._beatBars = new BeatBars();
        this._compactRow.add_child(this._beatBars.actor);
        this._waDot = new St.Widget({
            style: 'width: 6px; height: 6px; border-radius: 3px;',
            style_class: 'linux-island__wa-dot',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._compactRow.add_child(this._waDot);
        this._widget.add_child(this._compactRow);

        // Expanded media card (shown when EXPANDED)
        this._mediaView = new MediaView({
            onControlAction: this._onControlAction,
            onDismiss: () => this._onInteractionEvent('DISMISS'),
            onThemeToggle: () => this.cycleTheme(),
            onSetActivePlayer: this._onSetActivePlayer,
            onUpdateSettings: this._onUpdateSettings,
            onStartTimer: request => this._onStartTimer(request),
            onControlTimer: action => this._onControlTimer(action),
            onTimerStats: () => this._onTimerStats(),
        });
        if (this._mediaView.actor) {
            this._mediaView.actor.visible = false;
            this._widget.add_child(this._mediaView.actor);
        }
        this._waActionRow = new St.BoxLayout({
            style_class: 'linux-island__wa-row',
            style: 'spacing: 8px; padding: 4px 10px; border-radius: 12px; margin-bottom: 4px;',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        const waDot = new St.Widget({
            style: 'width: 6px; height: 6px; border-radius: 3px;',
            style_class: 'linux-island__wa-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const waLabel = new St.Label({
            text: 'New WhatsApp activity',
            style: 'font-size: 11px; font-weight: 600;',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._waBtn = new St.Button({
            style_class: 'linux-island__player-badge',
            style: 'padding: 2px 8px; font-size: 10px;',
            can_focus: true,
            reactive: true,
            accessible_name: 'Open WhatsApp',
        });
        this._waBtn.set_child(new St.Label({text: 'Open WhatsApp'}));
        this._waBtn.connect('clicked', () => {
            this._onWhatsAppActivate();
            this.setWhatsAppActivity(false);
        });
        this._waActionRow.add_child(waDot);
        this._waActionRow.add_child(waLabel);
        this._waActionRow.add_child(this._waBtn);
        this._widget.add_child(this._waActionRow);
        this.setCapsuleSize('medium');

        // Hover handling
        this._widget.connect('notify::hover', () => {
            const isHovered = this._widget.hover;
            if (isHovered) {
                this._clearIdleTimer();
                const wasCircle = this._isIdleCircle || (this._capsuleSize === 'circle' && !this._isPillExpanded);
                if (this._hoverPreviewEnabled && this._currentState !== 'EXPANDED')
                    this._onInteractionEvent('HOVER_ENTER');
                // applyState owns controller-driven PREVIEW transitions too.
                // Only wake here when hover preview is disabled (no state change).
                if (wasCircle && this._isCircleMode())
                    this._animateCircleToPill();
            } else {
                if (this._hoverPreviewEnabled && this._currentState !== 'EXPANDED')
                    this._onInteractionEvent('HOVER_LEAVE');
                if (this._capsuleSize === 'circle') {
                    this._animatePillToCircle();
                } else {
                    if (this._currentState === 'COMPACT')
                        this._scheduleIdleTimer();
                }
            }
        });

        // Click on compact/circle expands it. Expanded presses may begin a swipe.
        const handleClick = () => {
            this._clearIdleTimer();
            if (this._currentState === 'EXPANDED') {
                this._onInteractionEvent('DISMISS');
            } else {
                this._onInteractionEvent('CLICK');
            }
            return Clutter.EVENT_STOP;
        };
        this._compactRow.connect('button-press-event', handleClick);
        this._widget.connect('button-press-event', () => {
            if (this._currentState === 'COMPACT' || this._currentState === 'PREVIEW') {
                return handleClick();
            }
            // Do not dismiss on press: it may be the start of a carousel drag.
            // Outside clicks are observed on the stage; Escape also closes.
            return Clutter.EVENT_PROPAGATE;
        });

        // Keyboard Escape key dismiss
        this._widget.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this._onInteractionEvent('DISMISS');
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Capture outside presses at stage level, including events targeting other windows.
        this._outsideEventId = global.stage.connect('captured-event', (_actor, event) => {
            if (this._currentState !== 'EXPANDED')
                return Clutter.EVENT_PROPAGATE;

            const type = event.type();
            if (type === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
                this._onInteractionEvent('DISMISS');
                return Clutter.EVENT_PROPAGATE;
            }
            if (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN) {
                if (typeof event.get_coords === 'function') {
                    const [stageX, stageY] = event.get_coords();
                    const [wX, wY] = this._widget.get_transformed_position ? this._widget.get_transformed_position() : (this._widget.position ?? [0, 0]);
                    const [wW, wH] = this._widget.get_transformed_size ? this._widget.get_transformed_size() : [this._widget.width ?? 0, this._widget.height ?? 0];
                    const inside = stageX >= wX && stageX <= (wX + wW) &&
                                   stageY >= wY && stageY <= (wY + wH);
                    if (!inside) {
                        this._onInteractionEvent('DISMISS');
                        return Clutter.EVENT_PROPAGATE;
                    }
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._widget.connect('notify::allocation', () => this._relayout(true));

        this._scheduleIdleTimer();
    }

    _motionEnabled() {
        return Boolean(this._animationEnabled) &&
            this._stSettings?.enable_animations !== false;
    }

    _motionDuration(kind) {
        // design-system/tokens/tokens.json metrics.motionMs
        // A slower settling motion makes collapse and idle morphing less abrupt.
        if (kind === 'settle') return 450;
        return kind === 'emphasis' ? 300 : 220;
    }

    /**
     * Size the capsule is actually showing right now. Clutter leaves an
     * explicit width of -1 after natural layout, so measuring is required to
     * start a tween from the visible box instead of snapping to the target.
     */
    _displayedSize() {
        let width = this._widget?.width ?? -1;
        let height = this._widget?.height ?? -1;
        if (width <= 0) {
            const [, natW] = this._widget?.get_preferred_width(-1) ?? [0, 0];
            width = natW > 0 ? natW : 124;
        }
        if (height <= 0) {
            const [, natH] = this._widget?.get_preferred_height(width) ?? [0, 0];
            height = natH > 0 ? natH : 32;
        }
        return {width, height};
    }

    /** Cancel geometry tweens and orphan their callbacks. */
    _cancelGeometryTransition() {
        this._transitionGeneration++;
        this._widget?.remove_all_transitions();
    }

    _isCircleMode() {
        return (this._isIdleCircle || (this._capsuleSize === 'circle' && !this._isPillExpanded)) &&
            this._currentState === 'COMPACT';
    }

    _scheduleIdleTimer() {
        this._clearIdleTimer();
        // An active timer keeps the pill in place so the countdown stays visible.
        if (isTimerActive(this._timer))
            return;
        if (this._capsuleSize === 'circle' || this._currentState !== 'COMPACT' ||
            this._idleTimeoutMs <= 0 || this._widget?.hover)
            return;
        this._idleTimer = this._scheduler.setTimeout(() => {
            this._idleTimer = null;
            this._enterIdleCircle();
        }, this._idleTimeoutMs);
    }

    _clearIdleTimer() {
        if (this._idleTimer !== null) {
            this._scheduler.clearTimeout(this._idleTimer);
            this._idleTimer = null;
        }
    }

    _animateCircleToPill() {
        if (!this._widget) return;
        const from = this._displayedSize();
        const generation = ++this._transitionGeneration;
        this._widget.remove_all_transitions();
        this._cancelCircleFades();
        this._widget.remove_style_class_name('linux-island__capsule--circle');
        this._isIdleCircle = false;
        this._isPillExpanded = true;
        this._circleResizing = true;

        const isPlaying = Boolean(this._lastMedia?.playbackStatus === 'Playing' && this._connected);
        // Remove the thumbnail from layout before measuring the pill. Keeping
        // both artwork and the music icon visible inflated the tween target.
        this._circleArtBox.visible = false;
        this._applySize();
        this._renderCompactContent();
        this._syncLabelVisibility();
        this._setCompactIcon(isPlaying ? 'media' : 'island');
        if (this._beatBars?.actor) {
            this._beatBars.actor.visible = Boolean(isPlaying && this._connected &&
                !isTimerActive(this._timer));
        }
        const [, width] = this._widget.get_preferred_width(-1);
        const [, height] = this._widget.get_preferred_height(width);

        const finish = () => {
            if (generation !== this._transitionGeneration) return;
            this._circleResizing = false;
            this._applySize();
            this._relayout();
        };

        if (!this._motionEnabled()) {
            this._label.opacity = 255;
            if (this._beatBars?.actor) this._beatBars.actor.opacity = 255;
            finish();
            return;
        }

        this._widget.width = from.width;
        this._widget.height = from.height;
        this._relayout();
        // Fade the revealed content from whatever opacity is on screen, so a
        // reversal mid-fade continues instead of restarting at full opacity.
        for (const actor of [this._label, this._beatBars?.actor]) {
            if (!actor?.visible) continue;
            actor.ease({
                opacity: 255,
                duration: this._motionDuration('standard'),
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
        this._widget.ease({
            width,
            height,
            duration: this._motionDuration('emphasis'),
            mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
            onComplete: finish,
        });
    }

    _cancelCircleFades() {
        for (const actor of [this._label, this._beatBars?.actor, this._circleArtBox])
            actor?.remove_all_transitions();
    }

    _animatePillToCircle() {
        if (!this._widget) return;
        if (this._currentState !== 'COMPACT' && this._currentState !== 'PREVIEW')
            return;
        if (this._isIdleCircle && !this._isPillExpanded) return;
        const from = this._displayedSize();
        const generation = ++this._transitionGeneration;
        this._widget.remove_all_transitions();
        this._cancelCircleFades();
        this._circleResizing = true;
        this._isIdleCircle = true;
        this._isPillExpanded = false;

        const targetWidth = 36;
        const targetHeight = 36;

        const hideCompactContent = () => {
            if (generation !== this._transitionGeneration) return;
            if (!this._isCircleMode()) return;
            if (this._label) this._label.visible = false;
            if (this._beatBars?.actor) this._beatBars.actor.visible = false;
        };
        const finish = () => {
            if (generation !== this._transitionGeneration) return;
            this._circleResizing = false;
            this._widget.add_style_class_name('linux-island__capsule--circle');
            this._applySize();
            this._relayout();
        };

        if (!this._motionEnabled()) {
            hideCompactContent();
            this._syncCircleContent(false);
            if (this._label) {
                this._label.visible = false;
                this._label.opacity = 0;
            }
            if (this._beatBars?.actor) {
                this._beatBars.actor.visible = false;
                this._beatBars.actor.opacity = 0;
            }
            finish();
            return;
        }

        this._widget.style = 'padding: 0;';
        this._widget.width = from.width;
        this._widget.height = from.height;
        this._relayout();

        if (this._label?.visible) {
            this._label.ease({
                opacity: 0,
                duration: this._motionDuration('standard'),
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onComplete: hideCompactContent,
            });
        }
        if (this._beatBars?.actor?.visible) {
            this._beatBars.actor.ease({
                opacity: 0,
                duration: this._motionDuration('standard'),
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onComplete: hideCompactContent,
            });
        }
        this._syncCircleContent(true);

        this._widget.ease({
            width: targetWidth,
            height: targetHeight,
            duration: this._motionDuration('settle'),
            mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
            onComplete: finish,
        });
    }

    _syncCircleContent(animate = false) {
        if (!this._isCircleMode()) return;
        const isPlaying = Boolean(this._lastMedia?.playbackStatus === 'Playing' && this._connected);
        if (isPlaying) {
            if (this._icon) this._icon.visible = false;
            if (this._circleArtBox) {
                const wasHidden = !this._circleArtBox.visible;
                this._circleArtBox.visible = true;
                if (animate && this._motionEnabled()) {
                    if (wasHidden) this._circleArtBox.opacity = 0;
                    this._circleArtBox.ease({
                        opacity: 255,
                        duration: this._motionDuration('standard'),
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                } else {
                    this._circleArtBox.opacity = 255;
                }
            }
            this._updateCircleArtwork(this._lastMedia);
        } else {
            if (this._circleArtBox) this._circleArtBox.visible = false;
            if (this._icon) {
                this._icon.visible = true;
                this._icon.opacity = 255;
                this._setCompactIcon('island');
            }
        }
        this._syncWhatsAppVisibility();
    }

    _enterIdleCircle() {
        if (this._currentState !== 'COMPACT' || this._isCircleMode() || this._widget?.hover)
            return;
        this._animatePillToCircle();
    }

    _exitIdleCircle() {
        if (!this._isIdleCircle && this._capsuleSize !== 'circle' && (this._label?.visible ?? true) && !this._circleResizing)
            return;
        this._isIdleCircle = false;
        this._isPillExpanded = false;
        this._circleResizing = false;
        this._cancelCircleFades();
        this._widget?.remove_style_class_name('linux-island__capsule--circle');
        if (this._circleArtBox) this._circleArtBox.visible = false;
        if (this._label) this._label.opacity = 255;
        if (this._icon) {
            this._icon.visible = true;
            this._icon.opacity = 255;
            const isPlaying = Boolean(this._lastMedia?.playbackStatus === 'Playing' && this._connected);
            this._setCompactIcon(isPlaying ? 'media' : 'island');
        }
        if (this._beatBars?.actor) {
            this._beatBars.actor.visible = Boolean(this._lastMedia?.playbackStatus === 'Playing' &&
                this._connected && !isTimerActive(this._timer));
            this._beatBars.actor.opacity = 255;
        }
        this._renderCompactContent();

        this._applySize();
        this._relayout();
    }

    _updateCircleArtwork(media) {
        const uri = media?.albumArtUri ?? '';
        const key = JSON.stringify([media?.playerId, media?.title, uri]);
        if (key === this._circleArtKey || !this._circleArtIcon) return;
        this._circleArtKey = key;
        const generation = ++this._circleArtGeneration;
        this._circleArtCancellable?.cancel();
        this._circleArtCancellable = null;
        const fallbackGIcon = typeof getLocalUiGIcon === 'function' ? getLocalUiGIcon('media-symbolic.svg') : null;
        if (fallbackGIcon && typeof this._circleArtIcon.set_gicon === 'function') {
            this._circleArtIcon.set_gicon(fallbackGIcon);
        } else {
            this._circleArtIcon.gicon = fallbackGIcon;
        }
        this._circleArtIcon.icon_name = 'audio-x-generic-symbolic';
        this._circleArtIcon.visible = true;
        if (this._circleArtBox) {
            this._circleArtBox.style = 'width: 32px; height: 32px; border-radius: 999px;';
        }
        if (!uri || !Gio) return;
        this._circleArtCancellable = new Gio.Cancellable();
        this._loadArtwork(uri, this._circleArtCancellable).then(icon => {
            if (generation === this._circleArtGeneration && this._circleArtIcon && icon) {
                // Paint vetted local art on the rounded St background: a rounded
                // parent does not clip the pixels of a child St.Icon.
                const localUri = icon.get_file?.()?.get_uri();
                if (localUri && this._circleArtBox) {
                    this._circleArtBox.style = `width: 32px; height: 32px; border-radius: 999px; background-size: cover; background-position: center; background-image: url(${JSON.stringify(localUri)});`;
                    this._circleArtIcon.visible = false;
                }
            }
        }).catch(() => {});
    }

    _relayout(fromAllocation = false) {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || !this._widget)
            return;

        let width = this._widget.width;
        if (width <= 0) {
            const [, natW] = this._widget.get_preferred_width(-1);
            width = this._isCircleMode() ? 36 : (natW > 0 ? natW : 160);
        }

        const floating = isFloating(this._displayMode);
        const origin = capsuleOrigin({
            monitor,
            width,
            verticalOffset: this._verticalOffset,
            horizontalOffset: this._horizontalOffset,
            floating,
            panelHeight: this._panelHeight(),
            workAreaY: this._workAreaY(monitor),
        });
        const height = this._widget.height > 0 ? this._widget.height : 36;
        const {x, y} = clampToMonitor({...origin, width, height, monitor});
        const [curX, curY] = this._widget.get_position ? this._widget.get_position() : (this._widget.position ?? []);
        // Moving the layout position during allocation invalidates it again.
        // Keep resize frames centred with a transform; explicit relayouts
        // absorb that offset back into the layout position.
        if (fromAllocation) {
            this._widget.translation_x = x - curX;
            this._widget.translation_y = y - curY;
            return;
        }
        this._widget.translation_x = 0;
        this._widget.translation_y = 0;
        if (curX !== x || curY !== y) {
            this._widget.set_position(x, y);
        }
    }

    /** Panel strut height, or 0 when the Shell does not expose one. */
    _panelHeight() {
        const panel = Main.layoutManager.panelBox;
        return panel && Number.isFinite(panel.height) ? panel.height : 0;
    }

    /**
     * Top of the monitor's work area. Only consulted in floating mode; when the
     * Shell has no work-area API we fall back to the panel height.
     */
    _workAreaY(monitor) {
        try {
            const index = Main.layoutManager.primaryIndex;
            if (typeof Main.layoutManager.getWorkAreaForMonitor === 'function' && index >= 0) {
                const area = Main.layoutManager.getWorkAreaForMonitor(index);
                if (area && Number.isFinite(area.y)) return area.y;
            }
        } catch (_) {}
        return monitor.y + this._panelHeight();
    }

    /**
     * Switch between the top-bar strip and a free-floating overlay. Unknown
     * values keep dynamic placement so a bad settings write cannot strand the
     * capsule off-screen.
     */
    setDisplayMode(mode) {
        const next = extensionModeFor(mode);
        this._displayMode = mode;
        if (this._widget) {
            if (next === 'floating') {
                this._widget.add_style_class_name('linux-island__capsule--floating');
            } else {
                this._widget.remove_style_class_name('linux-island__capsule--floating');
            }
        }
        this._relayout();
    }

    get displayMode() {
        return this._displayMode;
    }

    mount() {
        Main.layoutManager.addTopChrome(this._widget, {
            affectsStruts: false,
            trackFullscreen: false,
        });
        Main.layoutManager.connectObject('monitors-changed', () => this._relayout(), this);
        // The Shell emits this before taking its own modal grab (screenshot UI,
        // screencast UI, modal dialogs). GNOME's popup menus close here for the
        // same reason: leaving our grab in place would block the incoming one.
        Main.layoutManager.connectObject('system-modal-opened', () => {
            if (this._currentState === 'EXPANDED')
                this._onInteractionEvent('DISMISS');
        }, this);
        this._relayout();
    }

    setVisible(visible) {
        if (this._widget) {
            this._widget.visible = Boolean(visible);
            if (visible) this._relayout();
        }
    }

    applyState(state) {
        const previousState = this._currentState;
        const wasCircle = this._isCircleMode();
        this._currentState = state;
        if (!this._widget || state === previousState)
            return;
        const hoverOnly = [previousState, state].every(value =>
            value === 'COMPACT' || value === 'PREVIEW');

        if (state !== 'EXPANDED') {
            if (this._mediaView?.actor)
                this._mediaView.actor.visible = false;
            this._grabHelper.ungrab();
            if (this._mediaOpenIdleId && typeof GLib !== 'undefined' && GLib?.source_remove) {
                GLib.source_remove(this._mediaOpenIdleId);
                this._mediaOpenIdleId = null;
            }
        }

        // Interrupt the in-flight geometry tween without snapping: the new
        // transition starts from the allocation that is on screen. Content
        // fades are cancelled separately and re-targeted below.
        const from = this._displayedSize();
        this._widget.remove_all_transitions();
        this._transitionGeneration++;
        this._cancelCircleFades();
        for (const actor of [this._compactRow, this._mediaView?.actor]) {
            actor?.remove_all_transitions();
        }
        this._widget.opacity = 255;
        this._widget.scale_x = 1;
        this._widget.scale_y = 1;


        if (state === 'COMPACT') {
            if (previousState !== 'COMPACT' && this._capsuleSize !== 'circle') {
                if (!hoverOnly || !this._circleResizing) {
                    this._exitIdleCircle();
                }
                this._scheduleIdleTimer();
            }
        } else if (!hoverOnly) {
            this._circleResizing = false;
            this._cancelCircleFades();
            this._clearIdleTimer();
            if (state !== 'EXPANDED') {
                this._exitIdleCircle();
            } else {
                this._isIdleCircle = false;
                this._isPillExpanded = false;
                this._circleResizing = false;
                if (this._label) this._label.opacity = 255;
                this._widget?.remove_style_class_name('linux-island__capsule--circle');
                if (this._circleArtBox) this._circleArtBox.visible = false;
            }
        }

        if (state === 'HIDDEN') {
            this.setVisible(false);
            return;
        }

        this.setVisible(true);

        if (state === 'EXPANDED') {
            if (this._compactRow) {
                this._compactRow.visible = false;
            }
            this._widget.remove_style_class_name('linux-island__capsule');
            this._widget.add_style_class_name('linux-island__preview');
        } else if (state === 'PEEK') {
            if (this._compactRow) {
                this._compactRow.visible = true;
            }
            if (this._mediaView?.actor) {
                this._mediaView.actor.visible = false;
            }
            this._widget.remove_style_class_name('linux-island__capsule');
            this._widget.add_style_class_name('linux-island__preview');
        } else {
            // COMPACT/PREVIEW keep the same hitbox. Shrinking the padding on
            // hover can move the pointer outside and repeatedly toggle states.
            if (this._compactRow) {
                this._compactRow.visible = true;
            }
            if (this._mediaView?.actor) {
                this._mediaView.actor.visible = false;
            }
            this._widget.remove_style_class_name('linux-island__preview');
            this._widget.add_style_class_name('linux-island__capsule');
        }

        const animateResize = state !== previousState && !hoverOnly &&
            !(state === 'COMPACT' && this._capsuleSize === 'circle') &&
            this._motionEnabled();
        if (state === 'COMPACT' && this._capsuleSize === 'circle' && previousState !== 'COMPACT') {
            this._animatePillToCircle();
        } else if ((state === 'PREVIEW' && wasCircle) || (hoverOnly && this._circleResizing)) {
            this._widget.width = from.width;
            this._widget.height = from.height;
            this._animateCircleToPill();
        } else if (!this._circleResizing) {
            this._applySize();
        }
        this._syncWhatsAppVisibility();
        if (state === 'EXPANDED' && !this._grabHelper.grab({
            actor: this._widget,
            focus: this._widget,
            onUngrab: isUser => {
                if (isUser && this._currentState === 'EXPANDED')
                    this._onInteractionEvent('DISMISS');
            },
        })) {
            this._onInteractionEvent('DISMISS');
            return;
        }
        // Reveal expanded content after class, inline style, and focus-grab
        // updates so St avoids walking the entire MediaView subtree per change.
        if (state === 'EXPANDED' && this._mediaView?.actor) {
            this._mediaView.actor.visible = true;
        }
        if (!animateResize) {
            this._relayout();
        }
        // The Shell also scales animation time according to accessibility settings.
        if (state === 'EXPANDED' && previousState !== 'EXPANDED') {
            if (typeof GLib !== 'undefined' && GLib?.idle_add) {
                if (!this._mediaOpenIdleId) {
                    this._mediaOpenIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                        this._mediaOpenIdleId = null;
                        this._onMediaOpen();
                        return GLib.SOURCE_REMOVE;
                    });
                }
            } else {
                this._onMediaOpen();
            }
        }
        // Replace transitions rather than queueing them during rapid pointer input.
        if (animateResize) {
            // Measure the destination after swapping content, then animate from
            // the currently displayed allocation, including interrupted tweens.
            const [, width] = this._widget.get_preferred_width(-1);
            const [, height] = this._widget.get_preferred_height(width);
            const generation = ++this._transitionGeneration;
            this._widget.width = from.width;
            this._widget.height = from.height;
            this._relayout();
            const isExpanding = state === 'EXPANDED';
            const content = isExpanding ? this._mediaView?.actor : this._compactRow;
            if (content) {
                // A mid-flight reversal keeps whatever opacity is visible.
                content.ease({
                    opacity: 255,
                    duration: this._motionDuration('standard'),
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            }
            this._widget.ease({
                width,
                height,
                duration: this._motionDuration(isExpanding ? 'emphasis' : 'settle'),
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onComplete: () => {
                    if (generation !== this._transitionGeneration) return;
                    this._applySize();
                    this._relayout();
                },
            });
        }
    }



    setHoverPreviewEnabled(enabled) {
        const next = enabled !== false;
        if (next === this._hoverPreviewEnabled || !this._widget) return;
        this._hoverPreviewEnabled = next;
        if (!next && this._currentState === 'PREVIEW')
            this._onInteractionEvent('HOVER_LEAVE');
        else if (next && this._widget.hover
            && this._currentState === 'COMPACT')
            this._onInteractionEvent('HOVER_ENTER');
    }

    setCapsuleSize(size) {
        if (!Object.hasOwn(CAPSULE_SIZES, size) || size === this._capsuleSize || !this._widget) return;
        const previousSize = this._capsuleSize;
        this._capsuleSize = size;
        this._sizePreset = CAPSULE_SIZES[size];
        this._mediaView.setCapsuleSize(size);

        if (size === 'circle') {
            this._clearIdleTimer();
            if (this._currentState === 'COMPACT' && !this._widget.hover) {
                this._animatePillToCircle();
            }
        } else if (previousSize === 'circle') {
            this._exitIdleCircle();
            if (this._currentState === 'COMPACT' && !this._widget.hover) {
                this._scheduleIdleTimer();
            }
            this.setMedia(this._lastMedia, true);
        } else {
            this._applySize();
            this.setMedia(this._lastMedia, true);
        }
    }

    _applySize() {
        if (!this._widget) return;
        if (this._isCircleMode()) {
            this._widget.width = -1;
            this._widget.height = -1;
            this._widget.style = 'width: 36px; height: 36px; min-width: 36px; min-height: 36px; max-width: 36px; max-height: 36px; padding: 0;';
            if (this._compactRow) {
                this._compactRow.style = 'spacing: 0; width: 36px; height: 36px;';
            }
            if (this._icon) {
                this._icon.x_expand = true;
                this._icon.icon_size = this._sizePreset.compactFont + 1;
                this._icon.style = 'width: 32px; margin: 0; padding: 0;';
            }
            return;
        }
        // Width tweens leave an explicit Clutter size request behind. Release
        // it before natural layout, especially when the wider media card opens.
        this._widget.width = -1;
        this._widget.height = -1;
        const compact = this._currentState === 'COMPACT' || this._currentState === 'PREVIEW';
        this._widget.style = compact ? `padding: ${this._sizePreset.padding}; min-width: 96px;` : '';
        if (this._compactRow) {
            this._compactRow.style = 'spacing: 8px;';
        }
        if (this._label) this._label.style = `font-size: ${this._sizePreset.compactFont}px;`;
        if (this._icon) {
            this._icon.x_expand = false;
            this._icon.icon_size = this._sizePreset.compactFont + 1;
            this._icon.style = '';
        }
    }

    setTheme(theme) {
        if (!['light', 'dark', 'system'].includes(theme)) return;
        this._themePreference = theme;
        this._applyTheme();
        this._mediaView?.setTheme(theme);
    }


    setVerticalOffset(offset) {
        let val = Number(offset);
        if (Number.isNaN(val))
            val = 8;
        this._verticalOffset = Math.min(Math.max(Math.round(val), 0), 120);
        this._relayout();
    }

    setHorizontalOffset(offset) {
        let val = Number(offset);
        if (Number.isNaN(val))
            val = 0;
        this._horizontalOffset = Math.min(Math.max(Math.round(val), -500), 500);
        this._relayout();
    }
    setAvailablePlayers(players) {
        this._mediaView?.setAvailablePlayers(players);
    }

    setWhatsAppEnabled(enabled) {
        this._whatsappEnabled = Boolean(enabled);
        if (!this._whatsappEnabled) {
            this.setWhatsAppActivity(false);
        }
    }

    setWhatsAppActivity(hasActivity) {
        this._whatsappActivity = Boolean(hasActivity && this._whatsappEnabled);
        this._syncWhatsAppVisibility();
        this._relayout();
    }

    _syncWhatsAppVisibility() {
        if (!this._widget) return;
        const isExpanded = this._currentState === 'EXPANDED';
        const isCircle = this._isCircleMode();

        if (this._waDot) {
            this._waDot.visible = Boolean(this._whatsappActivity && !isExpanded && !isCircle);
        }
        if (this._waActionRow) {
            this._waActionRow.visible = Boolean(this._whatsappActivity && isExpanded);
        }
    }

    cycleTheme() {
        const cycle = {
            'dark': 'light',
            'light': 'system',
            'system': 'dark',
        };
        const next = cycle[this._themePreference] ?? 'dark';
        this.setTheme(next);
        this._onUpdateSettings({theme: next});
    }

    _applyTheme() {
        const selected = this._themePreference === 'system'
            ? (this._systemSettings.get_string('color-scheme') === 'prefer-dark' ? 'dark' : 'light')
            : this._themePreference;
        if (selected === this._currentTheme) return;
        this._widget.remove_style_class_name(`linux-island--${this._currentTheme}`);
        this._widget.add_style_class_name(`linux-island--${selected}`);
        this._currentTheme = selected;
    }

    setAnimationEnabled(enabled) {
        this._animationEnabled = enabled !== false;
        this._beatBars.setAnimationEnabled(enabled);
        this._mediaView?.setAnimationEnabled(enabled);
        if (!this._animationEnabled && this._widget) {
            this._widget.opacity = 255;
            this._widget.scale_x = 1;
            this._widget.scale_y = 1;
            for (const actor of [this._compactRow, this._mediaView?.actor]) {
                actor?.remove_all_transitions();
                if (actor) actor.opacity = 255;
            }
            this._settleMotion();
        }
    }

    _setCompactIcon(kind) {
        this._iconKind = kind;
        if (!this._icon) return;
        const spec = {
            media: {svg: 'media-symbolic.svg', icon: 'audio-x-generic-symbolic'},
            timer: {svg: 'timer-symbolic.svg', icon: 'alarm-symbolic'},
            island: {svg: 'island-symbolic.svg', icon: 'start-here-symbolic'},
        }[kind] ?? {svg: 'island-symbolic.svg', icon: 'start-here-symbolic'};
        this._icon.icon_name = spec.icon;
        this._icon.fallback_icon_name = spec.icon;
        const gicon = typeof getLocalUiGIcon === 'function' ? getLocalUiGIcon(spec.svg) : null;
        if (gicon && typeof this._icon.set_gicon === 'function') {
            this._icon.set_gicon(gicon);
        } else {
            this._icon.gicon = gicon;
        }
    }

    _renderCompactContent() {
        if (!this._label || !this._icon || this._isCircleMode()) return;
        const limit = this._sizePreset.limit;
        const truncate = text => {
            const characters = Array.from(text);
            return characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : text;
        };

        let text = '';
        if (!this._connected) {
            text = 'Core offline';
            this._setCompactIcon('island');
        } else if (isTimerActive(this._timer)) {
            text = truncate(formatTimerCompact(this._timer));
            this._setCompactIcon('timer');
        } else {
            const media = this._lastMedia;
            if (media && media.title && media.title.trim().length > 0) {
                const title = media.title.trim();
                const artist = (media.artist && media.artist.trim().length > 0) ? ` • ${media.artist.trim()}` : '';
                text = truncate(title + artist);
                this._setCompactIcon(media.playbackStatus === 'Playing' ? 'media' : 'island');
            } else {
                // Idle shows only the emblem: no fallback word, no text gap.
                this._setCompactIcon('island');
            }
        }

        this._label.text = text;
        if (!this._circleResizing) {
            this._label.opacity = 255;
            this._syncLabelVisibility();
        }
    }

    _syncLabelVisibility() {
        if (!this._label) return;
        const hasText = Boolean(this._label.text && this._label.text.length > 0);
        this._label.visible = hasText && !this._isCircleMode();
    }

    /**
     * Jump to the settled visual state without animating. Used when motion is
     * switched off mid-transition (user preference or GNOME reduced motion).
     */
    _settleMotion() {
        if (!this._widget) return;
        this._cancelGeometryTransition();
        this._circleResizing = false;
        this._cancelCircleFades();
        if (this._label) this._label.opacity = 255;
        if (this._beatBars?.actor) this._beatBars.actor.opacity = 255;
        if (this._isCircleMode()) {
            this._widget.add_style_class_name('linux-island__capsule--circle');
            if (this._label) this._label.visible = false;
            if (this._beatBars?.actor) this._beatBars.actor.visible = false;
            this._syncCircleContent(false);
        } else {
            this._widget.remove_style_class_name('linux-island__capsule--circle');
            this._renderCompactContent();
            this._syncLabelVisibility();
        }
        this._applySize();
        this._relayout();
    }

    setTimer(timer) {
        this._timer = timer ?? null;
        const state = timer?.state ?? 'idle';
        if (state !== this._lastTimerState) {
            this._lastTimerState = state;
            if (isTimerActive(timer)) {
                this._clearIdleTimer();
                this._exitIdleCircle();
            } else if (state === 'idle' && this._currentState === 'COMPACT') {
                this._scheduleIdleTimer();
            }
        }

        if (this._beatBars?.actor) {
            const isPlaying = this._lastMedia?.playbackStatus === 'Playing';
            this._beatBars.actor.visible = Boolean(isPlaying && !this._isCircleMode() &&
                this._connected && !isTimerActive(this._timer));
        }

        this._mediaView?.setTimer(this._timer);
        this._renderCompactContent();
        this._relayout();
    }

    setTimerStats(stats) {
        this._mediaView?.setTimerStats(stats);
    }

    setCarouselConfig(carouselPages, defaultPage) {
        this._mediaView?.setCarouselConfig(carouselPages, defaultPage);
    }

    openDefaultPage() {
        this._mediaView?.openDefaultPage();
    }

    setConnected(connected) {
        this._connected = Boolean(connected);
        this._mediaView?.setConnected(connected);
        this._renderCompactContent();
        if (!connected) {
            // Keep `_timer` so a reconnect restores the timer branch.
            this._beatBars.setPlayback(false, false);
        }
        if (this._isCircleMode()) {
            this._syncCircleContent(false);
        }
    }

    setMedia(media, force = false) {
        if (!this._connected)
            media = null;
        const trackChanged = force || (media?.playerId !== this._lastMedia?.playerId ||
            media?.title !== this._lastMedia?.title ||
            media?.artist !== this._lastMedia?.artist ||
            media?.albumArtUri !== this._lastMedia?.albumArtUri ||
            media?.playbackStatus !== this._lastMedia?.playbackStatus);
        const isPlaying = media?.playbackStatus === 'Playing';
        this._lastMedia = media;
        this._beatBars.setPlayback(isPlaying, Boolean(media?.playerId), media?.audioLevels);
        if (this._beatBars?.actor) {
            this._beatBars.actor.visible = Boolean(isPlaying && !this._isCircleMode() &&
                this._connected && !isTimerActive(this._timer));
            if (isPlaying && !this._isCircleMode() && this._connected) {
                this._beatBars.actor.opacity = 255;
            }
        }
        if (trackChanged || this._currentState !== 'EXPANDED')
            this._renderCompactContent();

        if (this._isCircleMode()) {
            this._syncCircleContent(false);
        } else if (this._currentState === 'COMPACT' && trackChanged) {
            this._scheduleIdleTimer();
        }

        this._mediaView?.setMedia(media);
        if (trackChanged) {
            this._relayout();
        }
    }

    destroy() {
        this._clearIdleTimer();
        if (this._mediaOpenIdleId && typeof GLib !== 'undefined' && GLib?.source_remove) {
            GLib.source_remove(this._mediaOpenIdleId);
            this._mediaOpenIdleId = null;
        }
        this._cancelGeometryTransition();
        this._cancelCircleFades();
        this._circleArtCancellable?.cancel();
        this._circleArtCancellable = null;
        this._circleArtIcon = null;
        this._circleArtBox = null;
        if (this._stAnimationsId !== null && this._stSettings?.disconnect) {
            try { this._stSettings.disconnect(this._stAnimationsId); } catch (_) {}
            this._stAnimationsId = null;
        }
        this._stSettings = null;
        this._systemSettings.disconnect(this._themeSettingsId);
        global.stage.disconnect(this._outsideEventId);
        this._grabHelper.ungrab();
        this._beatBars.destroy();
        Main.layoutManager.disconnectObject(this);
        try {
            this._mediaView?.destroy();
        } catch (_) {}
        this._mediaView = null;

        if (this._widget) {
            this._widget._delegate = null;
            try {
                this._widget.remove_all_transitions();
                Main.layoutManager.removeChrome(this._widget);
                this._widget.destroy();
            } catch (_) {}
            this._widget = null;
        }
        this._compactRow = null;
        this._icon = null;
        this._label = null;
        this._waDot = null;
        this._waBtn = null;
        this._waActionRow = null;
    }
}
