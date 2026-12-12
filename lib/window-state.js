'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./storage');

const MIN_WIDTH = 900;
const MIN_HEIGHT = 680;
const WINDOW_STATE_FILE = 'window-state.json';
const SAVE_DEBOUNCE_MS = 300;
const DWM_BORDER_TOLERANCE = 16;
const MIN_VISIBLE_X = 120;
const MIN_VISIBLE_Y = 80;
const MIN_TITLEBAR_VISIBLE_Y = 40;

function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

function defaultBounds(workArea) {
    const areaWidth = isFiniteNumber(workArea?.width) ? workArea.width : 1440;
    const areaHeight = isFiniteNumber(workArea?.height) ? workArea.height : 960;
    return {
        width: Math.min(1440, Math.max(920, areaWidth - 100)),
        height: Math.min(960, Math.max(680, areaHeight - 80))
    };
}

function clampDimension(value, min, max) {
    const rounded = Math.round(value);
    if (isFiniteNumber(max) && max >= min) return Math.min(max, Math.max(min, rounded));
    return Math.max(min, rounded);
}

function getDisplayWorkArea(display) {
    const area = display?.workArea;
    if (area && isFiniteNumber(area.x) && isFiniteNumber(area.y) &&
        isFiniteNumber(area.width) && isFiniteNumber(area.height)) {
        return area;
    }
    const size = display?.workAreaSize;
    return {
        x: 0,
        y: 0,
        width: isFiniteNumber(size?.width) ? size.width : 1440,
        height: isFiniteNumber(size?.height) ? size.height : 960
    };
}

function findVisibleDisplayArea(rect, displays) {
    let bestArea = null;
    let bestScore = 0;
    for (const display of displays) {
        const area = getDisplayWorkArea(display);
        const overlapX = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x);
        const overlapY = Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y);
        const titleBarVisible = rect.y >= area.y - DWM_BORDER_TOLERANCE &&
            rect.y <= area.y + area.height - MIN_TITLEBAR_VISIBLE_Y;
        if (overlapX >= Math.min(MIN_VISIBLE_X, rect.width) &&
            overlapY >= Math.min(MIN_VISIBLE_Y, rect.height) &&
            titleBarVisible) {
            const score = overlapX * overlapY;
            if (score > bestScore) {
                bestScore = score;
                bestArea = area;
            }
        }
    }
    return bestArea;
}

function clampAxis(value, size, areaStart, areaSize) {
    const rounded = Math.round(value);
    const minPos = areaStart - DWM_BORDER_TOLERANCE;
    const maxPos = areaStart + areaSize - size + DWM_BORDER_TOLERANCE;
    if (rounded < minPos) return areaStart;
    if (rounded > maxPos) return Math.max(areaStart, areaStart + areaSize - size);
    return rounded;
}

function normalizeState(raw, screen) {
    const primary = screen.getPrimaryDisplay();
    const primaryArea = getDisplayWorkArea(primary);
    const fallback = defaultBounds(primaryArea);
    const displays = typeof screen.getAllDisplays === 'function' ? screen.getAllDisplays() : [primary];

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {
            hasSavedBounds: false,
            options: { width: fallback.width, height: fallback.height, minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT, center: true },
            isMaximized: false,
            initialState: { width: fallback.width, height: fallback.height, isMaximized: false }
        };
    }

    const hasSize = isFiniteNumber(raw.width) && raw.width > 0 && isFiniteNumber(raw.height) && raw.height > 0;
    if (!hasSize) {
        return {
            hasSavedBounds: false,
            options: { width: fallback.width, height: fallback.height, minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT, center: true },
            isMaximized: false,
            initialState: { width: fallback.width, height: fallback.height, isMaximized: false }
        };
    }

    const isMaximized = raw.isMaximized === true;
    const hasPosition = isFiniteNumber(raw.x) && isFiniteNumber(raw.y);
    const candidateRect = hasPosition
        ? { x: Math.round(raw.x), y: Math.round(raw.y), width: Math.round(raw.width), height: Math.round(raw.height) }
        : null;
    const matchedArea = candidateRect ? findVisibleDisplayArea(candidateRect, displays) : null;
    const targetArea = matchedArea || primaryArea;
    const width = clampDimension(raw.width, MIN_WIDTH, targetArea.width);
    const height = clampDimension(raw.height, MIN_HEIGHT, targetArea.height);

    if (matchedArea) {
        const x = clampAxis(candidateRect.x, width, matchedArea.x, matchedArea.width);
        const y = clampAxis(candidateRect.y, height, matchedArea.y, matchedArea.height);
        return {
            hasSavedBounds: true,
            options: { x, y, width, height, minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT },
            isMaximized,
            initialState: { x, y, width, height, isMaximized }
        };
    }

    return {
        hasSavedBounds: true,
        options: { width, height, minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT, center: true },
        isMaximized,
        initialState: { width, height, isMaximized }
    };
}

function loadWindowState({ file, screen, io = fs, log } = {}) {
    let parsed = null;
    let rawSerialized = null;
    try {
        const raw = io.readFileSync(file, 'utf8');
        parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
        rawSerialized = raw;
    } catch (error) {
        if (error && error.code !== 'ENOENT') {
            log?.warn?.('Invalid window state file, using default window bounds', error);
        }
    }
    const normalized = normalizeState(parsed, screen);
    return { ...normalized, rawSerialized };
}

function applyWindowState(win, savedState) {
    if (!win || !savedState) return;
    if (savedState.hasSavedBounds) {
        const { x, y, width, height } = savedState.options;
        // On Windows with DPI scaling > 100%, new BrowserWindow() can inflate initial
        // dimensions by several pixels. Reapplying bounds after creation prevents drift.
        if (isFiniteNumber(x) && isFiniteNumber(y) && typeof win.setBounds === 'function') {
            win.setBounds({ x, y, width, height });
        } else if (typeof win.setSize === 'function') {
            win.setSize(width, height);
            if (typeof win.center === 'function') win.center();
        }
    }
    if (savedState.isMaximized && typeof win.maximize === 'function') {
        win.maximize();
    }
}

function sameNormalBounds(a, b) {
    return Boolean(a && b &&
        a.x === b.x && a.y === b.y &&
        a.width === b.width && a.height === b.height);
}

function attachWindowState(win, { file, initialState, rawSerialized = null, io = fs, log, debounceMs = SAVE_DEBOUNCE_MS, shouldIgnore } = {}) {
    let lastState = initialState ? { ...initialState } : null;
    let lastSavedJson = rawSerialized;
    let dirty = false;
    let timer = null;
    let disposed = false;

    function readSnapshot() {
        if (disposed || !win || win.isDestroyed()) return null;
        if (typeof shouldIgnore === 'function' && shouldIgnore()) return null;
        if (typeof win.isMinimized === 'function' && win.isMinimized()) return null;
        if (typeof win.isFullScreen === 'function' && win.isFullScreen()) return null;

        const isMaximized = typeof win.isMaximized === 'function' && Boolean(win.isMaximized());
        const normalBounds = typeof win.getNormalBounds === 'function'
            ? win.getNormalBounds()
            : win.getBounds();
        const validBounds = normalBounds &&
            isFiniteNumber(normalBounds.width) && normalBounds.width >= MIN_WIDTH &&
            isFiniteNumber(normalBounds.height) && normalBounds.height >= MIN_HEIGHT &&
            isFiniteNumber(normalBounds.x) && isFiniteNumber(normalBounds.y);

        if (validBounds) {
            return {
                x: Math.round(normalBounds.x),
                y: Math.round(normalBounds.y),
                width: Math.round(normalBounds.width),
                height: Math.round(normalBounds.height),
                isMaximized
            };
        }

        if (isMaximized && lastState && isFiniteNumber(lastState.width) && isFiniteNumber(lastState.height)) {
            return { ...lastState, isMaximized: true };
        }
        return null;
    }

    // Record the initial post-creation snapshot so startup DPI rounding events do not
    // look like a user resize and cause cumulative pixel drift across restarts.
    const baseline = readSnapshot();

    function capture() {
        const snapshot = readSnapshot();
        if (!snapshot) return false;
        const matchesBaselineBounds = baseline && sameNormalBounds(snapshot, baseline);
        if (!dirty && matchesBaselineBounds && snapshot.isMaximized === baseline.isMaximized) {
            return false;
        }
        if (matchesBaselineBounds && lastState &&
            isFiniteNumber(lastState.width) && isFiniteNumber(lastState.height)) {
            lastState = { ...lastState, isMaximized: snapshot.isMaximized };
            return true;
        }
        lastState = snapshot;
        return true;
    }

    function writeNow() {
        if (!lastState || !isFiniteNumber(lastState.width) || !isFiniteNumber(lastState.height)) return false;
        const serialized = JSON.stringify(lastState, null, 2);
        if (serialized === lastSavedJson) {
            dirty = false;
            return false;
        }
        try {
            atomicWrite(file, serialized, io);
            lastSavedJson = serialized;
            dirty = false;
            return true;
        } catch (error) {
            log?.warn?.('Failed to save window state', error);
            return false;
        }
    }

    function scheduleSave() {
        if (disposed) return;
        if (!capture()) return;
        dirty = true;
        clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            if (dirty) writeNow();
        }, debounceMs);
        timer.unref?.();
    }

    function flush() {
        clearTimeout(timer);
        timer = null;
        if (dirty) {
            capture();
            writeNow();
        }
    }

    function dispose() {
        disposed = true;
        clearTimeout(timer);
        timer = null;
    }

    const onBoundsChange = () => scheduleSave();
    const onClose = () => flush();
    const onClosed = () => dispose();

    win.on('resize', onBoundsChange);
    win.on('move', onBoundsChange);
    win.on('maximize', onBoundsChange);
    win.on('unmaximize', onBoundsChange);
    win.on('close', onClose);
    win.on('closed', onClosed);

    return { flush, dispose, getState: () => (lastState ? { ...lastState } : null) };
}

function windowStatePath(userData) {
    return path.join(userData, WINDOW_STATE_FILE);
}

module.exports = {
    MIN_WIDTH,
    MIN_HEIGHT,
    WINDOW_STATE_FILE,
    SAVE_DEBOUNCE_MS,
    windowStatePath,
    defaultBounds,
    normalizeState,
    loadWindowState,
    applyWindowState,
    attachWindowState
};
