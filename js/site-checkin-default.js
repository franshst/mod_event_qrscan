'use strict';

(function (document) {
	const Joomla = window.Joomla;
	if (!Joomla || typeof Joomla.getOptions !== 'function') return;
	const checkinUrl = Joomla.getOptions('checkinUrl');
	const checkInInterval = Joomla.getOptions('checkInInterval', 2000);
	const successAudioUrl = Joomla.getOptions('successAudioUrl');
	const failAudioUrl = Joomla.getOptions('failAudioUrl');
	const scanFps = (function () {
		var fps = parseInt(Joomla.getOptions('scanFps', 2), 10);
		if (isNaN(fps) || fps < 1 || fps > 10) return 2;
		return fps;
	})();
	const storage = window.sessionStorage;

	let scanner = null;
	let isProcessing = false;
	let userStopped = false;
	let labelsRefreshed = false;
	let currentCameraIndex = 0;
	let cameras = [];
	let lastCameraQueryError = null;
	let modalInstance = null;

	const startLabel = Joomla.getOptions('MOD_EVENT_QRSCAN_START', 'Start');
	const stopLabel = Joomla.getOptions('MOD_EVENT_QRSCAN_STOP', 'Stop');

	function setStartButtonLabel(label) {
		var btn = document.getElementById('start-stop-btn');
		if (btn) {
			btn.textContent = label;
		}
	}

	function showModal(message, type) {
		var styleClass = type === 'success' ? 'text-success' : 'text-danger';
		var modalElement = document.getElementById('qrscanModal');
		var modalBody = modalElement ? modalElement.querySelector('.modal-body') : null;
		var inline = document.getElementById('qrscan-inline-result');
		var inlineMessage = document.getElementById('qrscan-inline-message');

		if (modalElement && modalBody && window.bootstrap && typeof window.bootstrap.Modal === 'function') {
			try {
				if (!modalInstance) {
					modalInstance = new window.bootstrap.Modal(modalElement);
				}
				modalBody.textContent = message;
				modalBody.className = 'modal-body ' + styleClass;
				if (inline) inline.hidden = true;
				try {
					var reader = document.getElementById('reader');
					var dialog = modalElement.querySelector('.modal-dialog');
					if (reader && dialog) {
						var top = reader.getBoundingClientRect().top;
						dialog.style.marginTop = Math.max(0, Math.round(top)) + 'px';
					}
				} catch (e) {
					/* ignore — modal shows at default position */
				}
				modalInstance.show();
				return;
			} catch (e) {
				/* fall through to inline text */
			}
		}

		if (inline && inlineMessage) {
			if (modalBody) modalBody.textContent = '';
			inlineMessage.textContent = message;
			inline.className = styleClass;
			inline.hidden = false;
			return;
		}

		/* No result surface: release the lock so scanning can continue. */
		isProcessing = false;
		unlockScanner();
	}

	function playSound(success) {
		const audioUrl = success ? successAudioUrl : failAudioUrl;
		if (!audioUrl) return;
		try {
			const audio = new Audio(audioUrl);
			audio.play().catch(function () {});
		} catch (e) {
			/* silent fallback */
		}
	}

	var EventQrscanHelper = {
		validateTicketCode: function (text) {
			return !!text && text.length <= 30;
		},
		getErrorMessage: function (caseName, param) {
			var messages = {
				no_camera: Joomla.getOptions('MOD_EVENT_QRSCAN_ERROR_NO_CAMERA', 'No camera available.'),
				camera_busy: Joomla.getOptions('MOD_EVENT_QRSCAN_ERROR_CAMERA_BUSY', 'Camera is in use by another application.'),
				offline: Joomla.getOptions('MOD_EVENT_QRSCAN_ERROR_OFFLINE', 'No network, check-in service unavailable'),
				invalid_qr: Joomla.getOptions('MOD_EVENT_QRSCAN_ERROR_INVALID_QR', 'This seems not to be a ticket QR code'),
				eb_absent: Joomla.getOptions('MOD_EVENT_QRSCAN_ERROR_EB_ABSENT', 'Error while communicating with check-in service, error code is %s'),
				unknown: Joomla.getOptions('MOD_EVENT_QRSCAN_ERROR_UNKNOWN', 'An error occurred')
			};
			return (messages[caseName] || messages.unknown).replace('%s', param !== undefined ? String(param) : '%s');
		}
	};

	function getCameraDeviceId(camera) {
		var id = camera.id || camera.deviceId;
		return id;
	}

	function isBackCamera(camera) {
		if (camera && camera.facing === 'environment') {
			return true;
		}
		var label = (camera && camera.label) || '';
		return /back|rear|environment/i.test(label);
	}

	function parseEmbeddedErrorName(error) {
		var match = /error\s*=\s*(\w+Error)/i.exec(String((error && error.message) || error || ''));
		return match ? match[1] : '';
	}

	function domErrorName(error) {
		if (error && error.name) return error.name;
		return parseEmbeddedErrorName(error);
	}

	function isPermissionError(error) {
		var text = domErrorName(error) + ' ' + String((error && error.message) || error || '');
		return /notallowederror|securityerror|denied|permission|secure/i.test(text);
	}

	function isCameraBusyError(error) {
		var text = domErrorName(error) + ' ' + String((error && error.message) || error || '');
		return /notreadableerror|aborterror|trackstarterror|in use|could not start video source/i.test(text);
	}

	function startScanner(deviceId) {
		if (!scanner) return;
		lastCameraQueryError = null;
		userStopped = false;
		setStartButtonLabel(stopLabel);
		var efficiencyConfig = { fps: scanFps, qrbox: { width: 250, height: 250 }, disableFlip: true };
		var fallbackConfig = { facingMode: { exact: 'environment' } };
		var preferredId = deviceId || getCurrentDeviceId();
		var primaryConfig = preferredId ? { deviceId: { exact: preferredId } } : fallbackConfig;
		var triedFallback = !preferredId;
		function showNoCamera(error) {
			var busy = isCameraBusyError(error) || isCameraBusyError(lastCameraQueryError);
			setStartButtonLabel(startLabel);
			if (busy) {
				showModal(EventQrscanHelper.getErrorMessage('camera_busy'), 'warning');
			} else {
				showModal(EventQrscanHelper.getErrorMessage('no_camera'), 'warning');
			}
			playSound(false);
		}
		function onStarted(config) {
			refreshCameraLabels();
		}
		function tryStart(config, isFallback) {
			scanner.start(config, efficiencyConfig, onScanSuccess, onScanFailure).then(function () {
				onStarted(config);
			}).catch(function (error) {
				if (isPermissionError(error) || isFallback) {
					showNoCamera(error);
					return;
				}
				tryStart(fallbackConfig, true);
			});
		}
		tryStart(primaryConfig, triedFallback);
	}

	function stopScanner() {
		userStopped = true;
		setStartButtonLabel(startLabel);
		if (!scanner) return null;
		try {
			return scanner.stop().catch(function () {});
		} catch (e) {
			/* ignore */
			return null;
		}
	}

	function getCurrentDeviceId() {
		if (cameras.length > 0 && currentCameraIndex < cameras.length) {
			return getCameraDeviceId(cameras[currentCameraIndex]);
		}
		return null;
	}

	function lockScanner() {
		if (!scanner) return;
		try {
			if (typeof scanner.getState === 'function'
				&& scanner.getState() === Html5QrcodeScannerState.SCANNING) {
				scanner.pause(true);
			}
		} catch (e) {
			/* ignore — isProcessing flag remains the request guard */
		}
	}

	function restartScanner() {
		var deviceId = getCurrentDeviceId();
		var stopped = stopScanner();
		function startNext() {
			userStopped = false;
			try {
				startScanner(deviceId);
			} catch (e) {
				/* ignore */
			}
		}
		if (stopped && typeof stopped.then === 'function') {
			stopped.then(startNext, startNext);
		} else {
			startNext();
		}
	}

	function unlockScanner() {
		if (!scanner || document.hidden) return;
		if (userStopped) return;
		var state = null;
		try {
			if (typeof scanner.getState === 'function') {
				state = scanner.getState();
			}
		} catch (e) {
			/* ignore */
		}
		if (state === Html5QrcodeScannerState.PAUSED) {
			try {
				scanner.resume();
			} catch (e) {
				restartScanner();
			}
		} else if (state !== Html5QrcodeScannerState.SCANNING) {
			restartScanner();
		}
		/* state SCANNING (pause never engaged — flag-only mode): nothing to do */
	}

	function cycleCamera() {
		if (cameras.length === 0) {
			showModal(EventQrscanHelper.getErrorMessage('no_camera'), 'warning');
			playSound(false);
			return;
		}
		currentCameraIndex = (currentCameraIndex + 1) % cameras.length;
		var camera = cameras[currentCameraIndex];
		var deviceId = getCameraDeviceId(camera);
		persistCameraId(deviceId);
		var stopped = stopScanner();
		function startNext() {
			startScanner(deviceId);
		}
		if (stopped && typeof stopped.then === 'function') {
			stopped.then(startNext, startNext);
		} else {
			startNext();
		}
	}

	function persistCameraId(deviceId) {
		try {
			localStorage.setItem('qrscan_camera_id', deviceId);
		} catch (e) {
			/* ignore */
		}
	}

	function loadCameraPreferences() {
		var savedDeviceId = null;
		try {
			savedDeviceId = localStorage.getItem('qrscan_camera_id');
		} catch (e) {
			/* ignore */
		}
		return Html5Qrcode.getCameras().then(function (foundCameras) {
			cameras = foundCameras;
			lastCameraQueryError = null;
			if (savedDeviceId) {
				var matched = cameras.find(function (c) { return getCameraDeviceId(c) === savedDeviceId; });
				if (matched) {
					currentCameraIndex = cameras.indexOf(matched);
					return getCameraDeviceId(cameras[currentCameraIndex]);
				}
			} else {
				var backMatch = cameras.find(function (c) { return isBackCamera(c); });
				if (backMatch) {
					currentCameraIndex = cameras.indexOf(backMatch);
					persistCameraId(getCameraDeviceId(cameras[currentCameraIndex]));
					return getCameraDeviceId(cameras[currentCameraIndex]);
				}
		}
		if (cameras.length > 0) {
			/* Blind fallback (labels typically empty pre-permission): do NOT
			   persist — a blind guess must not pin the default for next session. */
			currentCameraIndex = 0;
			return getCameraDeviceId(cameras[0]);
		}
		return null;
		}).catch(function (err) {
			lastCameraQueryError = err;
			cameras = [];
			return null;
		});
	}

	function refreshCameraLabels() {
		if (labelsRefreshed) return;
		labelsRefreshed = true;
		var savedDeviceId = null;
		try {
			savedDeviceId = localStorage.getItem('qrscan_camera_id');
		} catch (e) {
			/* ignore */
		}
		Html5Qrcode.getCameras().then(function (foundCameras) {
			if (!foundCameras || foundCameras.length === 0) return;
			var currentId = getCurrentDeviceId();
			cameras = foundCameras;
			if (currentId) {
				var kept = cameras.find(function (c) { return getCameraDeviceId(c) === currentId; });
				if (kept) {
					currentCameraIndex = cameras.indexOf(kept);
				}
			}
			if (!savedDeviceId) {
				var current = cameras[currentCameraIndex];
				var backIdx = -1;
				for (var i = 0; i < cameras.length; i++) {
					if (isBackCamera(cameras[i])) {
						backIdx = i;
						break;
					}
				}
				if (backIdx >= 0 && backIdx !== currentCameraIndex && !(current && isBackCamera(current))) {
					currentCameraIndex = backIdx;
					persistCameraId(getCameraDeviceId(cameras[backIdx]));
					if (!isProcessing && !document.hidden && scanner) {
						try {
							if (scanner.getState() === Html5QrcodeScannerState.SCANNING) {
								restartScanner();
							}
						} catch (e) {
							/* ignore */
						}
					}
				}
			}
		}).catch(function () {
			/* ignore — keep the pre-permission list */
		});
	}

	function onScanSuccess(decodedText, decodedResult) {
		if (isProcessing) return;
		if (!EventQrscanHelper.validateTicketCode(decodedText)) {
			isProcessing = true;
			lockScanner();
			showModal(EventQrscanHelper.getErrorMessage('invalid_qr'), 'warning');
			playSound(false);
			return;
		}

		var now = Date.now();
		var stored = storage.getItem(decodedText);
		if (stored !== null && now - parseInt(stored) < checkInInterval) {
			return;
		}
		storage.setItem(decodedText, now);

		isProcessing = true;
		lockScanner();

		var url = checkinUrl + '&value=' + encodeURIComponent(decodedText) + '&t=' + Date.now();
		Joomla.request({
			url: url,
			method: 'GET',
			onSuccess: function (response) {
				try {
					var data = JSON.parse(response);
					if (data.success) {
						showModal(data.message, 'success');
						playSound(true);
					} else {
						showModal(data.message, 'warning');
						playSound(false);
					}
				} catch (e) {
					showModal(EventQrscanHelper.getErrorMessage('unknown'), 'warning');
					playSound(false);
				}
			},
			onError: function (xhr) {
				var reason = null;
				try {
					var data = JSON.parse(xhr && xhr.responseText);
					if (data && data.message) reason = data.message;
				} catch (e) {
					/* no JSON reason — fall back to the status-code message */
				}
				if (reason) {
					showModal(reason, 'warning');
				} else if (xhr && xhr.status) {
					showModal(EventQrscanHelper.getErrorMessage('eb_absent', xhr.status), 'warning');
				} else {
					showModal(EventQrscanHelper.getErrorMessage('offline'), 'warning');
				}
				playSound(false);
			}
		});
	}

	function onScanFailure(errorMessage, error) {
		/* silent no-op */
	}

	function handleVisibilityChange() {
		if (document.hidden) {
			try {
				if (scanner && typeof scanner.getState === 'function' && scanner.getState() === Html5QrcodeScannerState.SCANNING) {
					scanner.pause(true);
				}
			} catch (e) {
				/* ignore */
			}
		} else {
			if (isProcessing) return;
			try {
				if (scanner && typeof scanner.getState === 'function' && scanner.getState() === Html5QrcodeScannerState.PAUSED) {
					scanner.resume();
				}
			} catch (e) {
				/* ignore */
			}
		}
	}

	document.addEventListener('DOMContentLoaded', function () {
		if (typeof configureZxingWasm !== 'undefined' && typeof ZxingWasmLoadMode !== 'undefined') {
			configureZxingWasm({ loadMode: ZxingWasmLoadMode.SAME_DIRECTORY });
		}
		var ctorConfig = {};
		if (typeof Html5QrcodeSupportedFormats !== 'undefined' && Html5QrcodeSupportedFormats.QR_CODE !== undefined) {
			ctorConfig.formatsToSupport = [Html5QrcodeSupportedFormats.QR_CODE];
		}
		scanner = new Html5Qrcode('reader', ctorConfig);

		document.getElementById('start-stop-btn').addEventListener('click', function () {
			if (!scanner) return;
			try {
				if (typeof scanner.getState === 'function') {
					var state = scanner.getState();
					if (state === Html5QrcodeScannerState.SCANNING) {
						stopScanner();
					} else {
						var deviceId = null;
						if (cameras.length > 0 && currentCameraIndex < cameras.length) {
							deviceId = getCameraDeviceId(cameras[currentCameraIndex]);
						}
						startScanner(deviceId);
					}
				}
			} catch (e) {
				/* ignore */
			}
		});

		document.getElementById('switch-camera-btn').addEventListener('click', cycleCamera);

		document.addEventListener('visibilitychange', handleVisibilityChange);

		var modalElement = document.getElementById('qrscanModal');
		if (modalElement) {
			modalElement.addEventListener('hidden.bs.modal', function () {
				if (!isProcessing) return;
				isProcessing = false;
				unlockScanner();
			});
		}

		var inlineClose = document.getElementById('qrscan-inline-close');
		if (inlineClose) {
			inlineClose.addEventListener('click', function () {
				var inline = document.getElementById('qrscan-inline-result');
				if (inline) inline.hidden = true;
				if (!isProcessing) return;
				isProcessing = false;
				unlockScanner();
			});
		}

		if (!checkinUrl) {
			showModal(EventQrscanHelper.getErrorMessage('eb_absent', 'unknown'), 'warning');
			return;
		}

		loadCameraPreferences().catch(function () {
			// Camera preferences loaded, scanner waits for Start button
		});
		setStartButtonLabel(startLabel);
	});
})(document);
