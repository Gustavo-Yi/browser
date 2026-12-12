'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
    MIN_WIDTH,
    MIN_HEIGHT,
    windowStatePath,
    loadWindowState,
    applyWindowState,
    attachWindowState
} = require('../lib/window-state');

function fixtureDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'yt-window-state-'));
}

function makeScreen(displays) {
    return {
        getPrimaryDisplay: () => displays[0],
        getAllDisplays: () => displays
    };
}

function makeFakeWindow(initialBounds) {
    const win = new EventEmitter();
    win._bounds = { ...initialBounds };
    win._normalBounds = { ...initialBounds };
    win._maximized = false;
    win._minimized = false;
    win._fullScreen = false;
    win._destroyed = false;
    win.isDestroyed = () => win._destroyed;
    win.isMaximized = () => win._maximized;
    win.isMinimized = () => win._minimized;
    win.isFullScreen = () => win._fullScreen;
    win.getBounds = () => ({ ...win._bounds });
    win.getNormalBounds = () => ({ ...win._normalBounds });
    return win;
}

const primary1080 = { workArea: { x: 0, y: 0, width: 1920, height: 1040 }, workAreaSize: { width: 1920, height: 1040 } };
const secondary1080 = { workArea: { x: 1920, y: 0, width: 1920, height: 1040 }, workAreaSize: { width: 1920, height: 1040 } };
const laptop768 = { workArea: { x: 0, y: 0, width: 1366, height: 728 }, workAreaSize: { width: 1366, height: 728 } };

test('missing or corrupt window-state.json falls back safely to default centered bounds', () => {
    const screen = makeScreen([primary1080]);
    const dir = fixtureDir();
    const file = windowStatePath(dir);

    const missing = loadWindowState({ file, screen });
    assert.deepEqual(missing.options, { width: 1440, height: 960, minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT, center: true });
    assert.equal(missing.isMaximized, false);

    for (const bad of ['{broken', '[]', '{}', '{"width":0,"height":800}', '{"width":"bad","height":800}']) {
        fs.writeFileSync(file, bad, 'utf8');
        let warned = 0;
        const loaded = loadWindowState({ file, screen, log: { warn: () => { warned++; } } });
        assert.deepEqual(loaded.options, { width: 1440, height: 960, minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT, center: true });
        assert.equal(loaded.isMaximized, false);
        if (bad === '{broken') assert.equal(warned, 1);
    }
});

test('valid saved size, position and maximized flag are restored pixel-for-pixel', () => {
    const screen = makeScreen([primary1080]);
    const file = windowStatePath(fixtureDir());
    fs.writeFileSync(file, JSON.stringify({ x: 180, y: 90, width: 1120, height: 740, isMaximized: true }));

    const loaded = loadWindowState({ file, screen });
    assert.deepEqual(loaded.options, { x: 180, y: 90, width: 1120, height: 740, minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT });
    assert.equal(loaded.isMaximized, true);
    assert.equal('center' in loaded.options, false);
});

test('Windows DWM snapped edge position (e.g. x=-7) is preserved without shifting', () => {
    const screen = makeScreen([primary1080]);
    const file = windowStatePath(fixtureDir());
    fs.writeFileSync(file, JSON.stringify({ x: -7, y: 0, width: 974, height: 1040, isMaximized: false }));

    const loaded = loadWindowState({ file, screen });
    assert.deepEqual(loaded.options, { x: -7, y: 0, width: 974, height: 1040, minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT });
});

test('multi-monitor placement stays on secondary monitor while connected and centers when unplugged', () => {
    const file = windowStatePath(fixtureDir());
    fs.writeFileSync(file, JSON.stringify({ x: 2100, y: 120, width: 1180, height: 780, isMaximized: false }));

    const dual = loadWindowState({ file, screen: makeScreen([primary1080, secondary1080]) });
    assert.deepEqual(dual.options, { x: 2100, y: 120, width: 1180, height: 780, minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT });

    const single = loadWindowState({ file, screen: makeScreen([primary1080]) });
    assert.deepEqual(single.options, { width: 1180, height: 780, minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT, center: true });
});

test('saved dimensions clamp to minWidth/minHeight and current smaller display workArea', () => {
    const file = windowStatePath(fixtureDir());

    fs.writeFileSync(file, JSON.stringify({ x: 50, y: 50, width: 400, height: 300, isMaximized: false }));
    const tooSmall = loadWindowState({ file, screen: makeScreen([primary1080]) });
    assert.equal(tooSmall.options.width, MIN_WIDTH);
    assert.equal(tooSmall.options.height, MIN_HEIGHT);

    fs.writeFileSync(file, JSON.stringify({ x: 1100, y: 200, width: 1600, height: 1000, isMaximized: false }));
    const smallerScreen = loadWindowState({ file, screen: makeScreen([laptop768]) });
    assert.equal(smallerScreen.options.width, 1366);
    assert.equal(smallerScreen.options.height, 728);
    assert.equal(smallerScreen.options.x, 0);
    assert.equal(smallerScreen.options.y, 0);
});

test('resize, move, maximize, minimize, tray-hide and restart round-trip correctly', async () => {
    const screen = makeScreen([primary1080]);
    const file = windowStatePath(fixtureDir());
    const initial = loadWindowState({ file, screen });
    const win = makeFakeWindow({ x: 240, y: 40, width: initial.options.width, height: initial.options.height });
    let hidden = false;

    const controller = attachWindowState(win, {
        file,
        initialState: initial.initialState,
        rawSerialized: initial.rawSerialized,
        debounceMs: 25,
        shouldIgnore: () => hidden
    });

    // User resizes and moves the window
    win._bounds = { x: 310, y: 115, width: 1050, height: 720 };
    win._normalBounds = { ...win._bounds };
    win.emit('resize');
    win.emit('move');

    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
        x: 310, y: 115, width: 1050, height: 720, isMaximized: false
    });

    // User maximizes: normal bounds must remain 1050x720 at (310, 115)
    win._maximized = true;
    win._bounds = { x: 0, y: 0, width: 1920, height: 1040 };
    win.emit('maximize');
    controller.flush();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
        x: 310, y: 115, width: 1050, height: 720, isMaximized: true
    });

    // User minimizes / hides to tray: bogus minimized coordinates must NOT overwrite saved state
    win._minimized = true;
    win._maximized = false;
    win._bounds = { x: -32000, y: -32000, width: 160, height: 28 };
    win._normalBounds = { x: -32000, y: -32000, width: 160, height: 28 };
    win.emit('resize');
    hidden = true;
    controller.flush();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
        x: 310, y: 115, width: 1050, height: 720, isMaximized: true
    });

    // Simulate app restart
    const restarted = loadWindowState({ file, screen });
    assert.deepEqual(restarted.options, { x: 310, y: 115, width: 1050, height: 720, minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT });
    assert.equal(restarted.isMaximized, true);

    controller.dispose();
});

test('close event immediately flushes pending bounds without waiting for debounce', () => {
    const screen = makeScreen([primary1080]);
    const file = windowStatePath(fixtureDir());
    const initial = loadWindowState({ file, screen });
    const win = makeFakeWindow({ x: 100, y: 100, width: 1024, height: 700 });

    attachWindowState(win, {
        file,
        initialState: initial.initialState,
        debounceMs: 5000
    });

    win._bounds = { x: 420, y: 160, width: 1210, height: 810 };
    win._normalBounds = { ...win._bounds };
    win.emit('resize');
    assert.equal(fs.existsSync(file), false);

    win.emit('close');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
        x: 420, y: 160, width: 1210, height: 810, isMaximized: false
    });
    win.emit('closed');
});

test('disk write failures are logged and never crash the window', () => {
    const screen = makeScreen([primary1080]);
    const file = windowStatePath(fixtureDir());
    const initial = loadWindowState({ file, screen });
    const win = makeFakeWindow({ x: 120, y: 80, width: 1000, height: 700 });
    const brokenIo = Object.create(fs);
    brokenIo.openSync = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
    let warnings = 0;

    const controller = attachWindowState(win, {
        file,
        initialState: initial.initialState,
        io: brokenIo,
        log: { warn: () => { warnings++; } }
    });

    win._bounds = { x: 140, y: 90, width: 1080, height: 740 };
    win._normalBounds = { ...win._bounds };
    win.emit('resize');
    assert.doesNotThrow(() => controller.flush());
    assert.equal(warnings, 1);
    controller.dispose();
});

test('reopening without user resize preserves exact saved bounds without DPI drift', () => {
    const screen = makeScreen([primary1080]);
    const file = windowStatePath(fixtureDir());
    const saved = { x: 60, y: 45, width: 1060, height: 710, isMaximized: false };
    fs.writeFileSync(file, JSON.stringify(saved, null, 2));

    const loaded = loadWindowState({ file, screen });
    const win = makeFakeWindow({ x: 60, y: 45, width: 1064, height: 716 });
    let appliedBounds = null;
    win.setBounds = bounds => {
        appliedBounds = bounds;
        // Simulate Windows 125% DPI +2px height rounding on setBounds
        win._bounds = { ...bounds, height: bounds.height + 2 };
        win._normalBounds = { ...win._bounds };
    };

    applyWindowState(win, loaded);
    assert.deepEqual(appliedBounds, { x: 60, y: 45, width: 1060, height: 710 });

    const controller = attachWindowState(win, {
        file,
        initialState: loaded.initialState,
        rawSerialized: loaded.rawSerialized,
        debounceMs: 20
    });

    // Spurious startup resize matching baseline + close without user changes must not rewrite saved file
    win.emit('resize');
    controller.flush();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved);

    // Maximizing without dragging borders preserves exact saved normal width/height (710, not 712)
    win._maximized = true;
    win.emit('maximize');
    controller.flush();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ...saved, isMaximized: true });
    controller.dispose();
});
