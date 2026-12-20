'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'js', 'site-checkin-default.js'), 'utf8');
const INSTRUMENTED = SOURCE.replace(
	/\}\)\(document\);\s*$/,
	'\tglobalThis.__qrscan = { EventQrscanHelper, onScanSuccess, cycleCamera, hasLock: function () { return isProcessing; } };\n})(document);'
);
assert.notStrictEqual(INSTRUMENTED, SOURCE, 'test instrumentation of the IIFE failed');

const NOT_STARTED = 1;
const SCANNING = 2;
const PAUSED = 3;

function createEnv(overrides = {}) {
	const cfg = Object.assign({
		bootstrap: true,
		surfaces: true,
		checkInInterval: 2000,
		cameras: [{ id: 'cam0', label: 'Front camera' }, { id: 'cam1', label: 'Back camera' }],
		savedCameraId: 'cam0',
		messages: {}
	}, overrides);

	const listeners = {};
	const requests = [];
	const scanners = [];
	const storage = new Map();
	let nowMs = 1000;
	if (cfg.savedCameraId) storage.set('qrscan_camera_id', cfg.savedCameraId);

	const inline = { hidden: true, className: '', textContent: '' };
	const inlineMessage = { textContent: '' };
	const modalBody = { textContent: '', className: '' };
	const dialog = { style: {} };
	const modal = {
		querySelector: (sel) => sel === '.modal-body' ? modalBody : (sel === '.modal-dialog' ? dialog : null),
		addEventListener: (_, fn) => { listeners.modalHidden = fn; }
	};
	const byId = {
		'reader': { getBoundingClientRect: () => ({ top: 0 }) },
		'start-stop-btn': { addEventListener: (_, fn) => { listeners.start = fn; }, textContent: '' },
		'switch-camera-btn': { addEventListener: (_, fn) => { listeners.cycle = fn; } }
	};
	if (cfg.surfaces) {
		byId['qrscanModal'] = modal;
		byId['qrscan-inline-result'] = inline;
		byId['qrscan-inline-message'] = inlineMessage;
		byId['qrscan-inline-close'] = { addEventListener: (_, fn) => { listeners.inlineClose = fn; } };
	}

	const document = {
		hidden: false,
		getElementById: (id) => byId[id] || null,
		addEventListener: (ev, fn) => { listeners[ev === 'DOMContentLoaded' ? 'domReady' : ev] = fn; }
	};

	class Scanner {
		constructor() {
			this.state = NOT_STARTED;
			this.calls = { start: 0, stop: 0, pause: 0, resume: 0 };
			scanners.push(this);
		}
		start(config, efficiency, onSuccess) {
			this.calls.start++;
			this.lastConfig = config;
			this.onSuccess = onSuccess;
			this.state = SCANNING;
			return Promise.resolve();
		}
		stop() { this.calls.stop++; this.state = NOT_STARTED; return Promise.resolve(); }
		getState() { return this.state; }
		pause() { this.calls.pause++; this.state = PAUSED; }
		resume() { this.calls.resume++; this.state = SCANNING; }
	}
	Scanner.getCameras = () => Promise.resolve(cfg.cameras);

	const optionValues = Object.assign({
		checkinUrl: 'index.php?checkin=1',
		checkInInterval: cfg.checkInInterval,
		MOD_EVENT_QRSCAN_ERROR_NO_CAMERA: 'No camera available.',
		MOD_EVENT_QRSCAN_ERROR_CAMERA_BUSY: 'Camera is in use by another application.',
		MOD_EVENT_QRSCAN_ERROR_OFFLINE: 'No network, check-in service unavailable',
		MOD_EVENT_QRSCAN_ERROR_INVALID_QR: 'This seems not to be a ticket QR code',
		MOD_EVENT_QRSCAN_ERROR_EB_ABSENT: 'Error while communicating with check-in service, error code is %s',
		MOD_EVENT_QRSCAN_ERROR_UNKNOWN: 'An error occurred'
	}, cfg.messages);
	const Joomla = {
		getOptions: (key, fallback) => Object.prototype.hasOwnProperty.call(optionValues, key) ? optionValues[key] : fallback,
		request: (opts) => { requests.push(opts); }
	};
	const window = {
		Joomla,
		bootstrap: cfg.bootstrap ? { Modal: class { show() {} hide() {} } } : undefined,
		sessionStorage: { getItem: (k) => storage.has(k) ? storage.get(k) : null, setItem: (k, v) => storage.set(k, v) },
		localStorage: { getItem: (k) => storage.has(k) ? storage.get(k) : null, setItem: (k, v) => storage.set(k, v) }
	};
	const DateStub = class extends Date { static now() { return nowMs; } };
	const sandbox = {
		window, document, Joomla, console, Date: DateStub,
		localStorage: window.localStorage, sessionStorage: window.sessionStorage,
		Html5Qrcode: Scanner,
		Html5QrcodeScannerState: { SCANNING, PAUSED, NOT_STARTED },
		Audio: class { play() { return Promise.resolve(); } }
	};
	vm.createContext(sandbox);
	vm.runInContext(INSTRUMENTED, sandbox);

	return {
		api: sandbox.__qrscan,
		listeners, requests, scanners, storage, inline, modalBody,
		get scanner() { return scanners[0]; },
		get lock() { return sandbox.__qrscan.hasLock(); },
		setNow(ms) { nowMs = ms; },
		domReady() { listeners.domReady(); },
		start() { listeners.start(); },
		dismissModal() { listeners.modalHidden(); },
		closeInline() { listeners.inlineClose(); },
		cycle() { listeners.cycle(); },
		async flush() { await new Promise((resolve) => setImmediate(resolve)); }
	};
}

test('validateTicketCode: length only, max 30, no contents check', () => {
	const v = createEnv().api.EventQrscanHelper.validateTicketCode;
	assert.equal(v('ABC123'), true);
	assert.equal(v('EB-2026_0042/x:y'), true);
	assert.equal(v('a'.repeat(30)), true);
	assert.equal(v('a'.repeat(31)), false);
	assert.equal(v(''), false);
	assert.equal(v(null), false);
});

test('getErrorMessage: language options and %s substitution', () => {
	const m = createEnv({ messages: { MOD_EVENT_QRSCAN_ERROR_OFFLINE: 'Geen netwerk' } }).api.EventQrscanHelper.getErrorMessage;
	assert.equal(m('no_camera'), 'No camera available.');
	assert.equal(m('offline'), 'Geen netwerk');
	assert.equal(m('eb_absent', 503), 'Error while communicating with check-in service, error code is 503');
	assert.equal(m('unknown_case'), 'An error occurred');
});

test('lock: no second request while processing, modal dismiss resumes', () => {
	const env = createEnv();
	env.domReady();
	env.start();
	env.api.onScanSuccess('T1');
	assert.equal(env.lock, true);
	assert.equal(env.scanner.calls.pause, 1);
	assert.equal(env.requests.length, 1);
	env.api.onScanSuccess('T2');
	assert.equal(env.requests.length, 1, 'second scan must be ignored while locked');
	env.dismissModal();
	assert.equal(env.lock, false);
	assert.equal(env.scanner.calls.resume, 1);
});

test('fallback: inline Close releases lock, missing surfaces release immediately', () => {
	const inlineEnv = createEnv({ bootstrap: false });
	inlineEnv.domReady();
	inlineEnv.start();
	inlineEnv.api.onScanSuccess('');
	assert.equal(inlineEnv.inline.hidden, false);
	assert.equal(inlineEnv.lock, true);
	inlineEnv.closeInline();
	assert.equal(inlineEnv.inline.hidden, true);
	assert.equal(inlineEnv.lock, false);
	assert.equal(inlineEnv.scanner.calls.resume, 1);

	const bare = createEnv({ bootstrap: false, surfaces: false });
	bare.domReady();
	bare.start();
	bare.api.onScanSuccess('');
	assert.equal(bare.lock, false);
	assert.equal(bare.scanner.calls.resume, 1);
});

test('camera selection: persisted device used, cycle switches after stop resolves', async () => {
	const env = createEnv();
	env.domReady();
	await env.flush();
	env.start();
	assert.equal(env.scanner.lastConfig.deviceId.exact, 'cam0');
	env.cycle();
	await env.flush();
	assert.equal(env.scanner.calls.stop, 1);
	assert.equal(env.scanner.lastConfig.deviceId.exact, 'cam1');
	assert.equal(env.storage.get('qrscan_camera_id'), 'cam1');
});

test('dedup: same code suppressed inside window, sent after it; different code immediate', () => {
	const env = createEnv();
	env.domReady();
	env.start();
	env.setNow(1000);
	env.api.onScanSuccess('DUP');
	assert.equal(env.requests.length, 1);
	env.dismissModal();
	env.setNow(2500);
	env.api.onScanSuccess('DUP');
	assert.equal(env.requests.length, 1, 'same code inside window must be suppressed');
	env.setNow(3500);
	env.api.onScanSuccess('DUP');
	assert.equal(env.requests.length, 2, 'same code after window must be sent');
	env.dismissModal();
	env.setNow(3600);
	env.api.onScanSuccess('OTHER');
	assert.equal(env.requests.length, 3, 'different code must be sent immediately');
});
