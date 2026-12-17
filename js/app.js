import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { loadSettings, detectDevice, formatBytes } from './device.js';
import { loadAndOptimizeModel, disposeObject3D, exportOptimizedGLB, exportMobileOptimizedGLB } from './loader.js';

const dom = {
  canvasMount: document.getElementById('canvas-mount'),
  dropzone: document.getElementById('dropzone'),
  dragOverlay: document.getElementById('drag-overlay'),
  progressPanel: document.getElementById('progress-panel'),
  progressStage: document.getElementById('progress-stage'),
  progressPct: document.getElementById('progress-pct'),
  progressBar: document.getElementById('progress-bar'),
  progressDetail: document.getElementById('progress-detail'),
  errorPanel: document.getElementById('error-panel'),
  errorTitle: document.getElementById('error-title'),
  errorMessage: document.getElementById('error-message'),
  btnRetryLow: document.getElementById('btn-retry-low'),
  btnErrorPick: document.getElementById('btn-error-pick'),
  btnErrorClose: document.getElementById('btn-error-close'),
  modelInfo: document.getElementById('model-info'),
  infoName: document.getElementById('info-name'),
  infoSize: document.getElementById('info-size'),
  infoTris: document.getElementById('info-tris'),
  infoTier: document.getElementById('info-tier'),
  controlDock: document.getElementById('control-dock'),
  qualityButtons: Array.from(document.querySelectorAll('.quality-btn')),
  btnResetView: document.getElementById('btn-reset-view'),
  btnExportGlb: document.getElementById('btn-export-glb'),
  btnChangeModel: document.getElementById('btn-change-model'),
  btnPickFile: document.getElementById('btn-pick-file'),
  btnPickFolder: document.getElementById('btn-pick-folder'),
  btnOpenReceive: document.getElementById('btn-open-receive'),
  btnSyncDevice: document.getElementById('btn-sync-device'),
  syncPanel: document.getElementById('sync-panel'),
  btnSyncClose: document.getElementById('btn-sync-close'),
  syncCodeText: document.getElementById('sync-code-text'),
  btnCopyCode: document.getElementById('btn-copy-code'),
  syncLinkInput: document.getElementById('sync-link-input'),
  btnCopyLink: document.getElementById('btn-copy-link'),
  chkSyncOptimized: document.getElementById('chk-sync-optimized'),
  syncStatus: document.getElementById('sync-status'),
  receivePanel: document.getElementById('receive-panel'),
  btnReceiveClose: document.getElementById('btn-receive-close'),
  receiveCodeInput: document.getElementById('receive-code-input'),
  btnReceiveConnect: document.getElementById('btn-receive-connect'),
  receiveUrlInput: document.getElementById('receive-url-input'),
  btnReceiveUrl: document.getElementById('btn-receive-url'),
  receiveStatus: document.getElementById('receive-status'),
  fileInput: document.getElementById('file-input'),
  folderInput: document.getElementById('folder-input'),
};

const PEERJS_CDN = 'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/+esm';
const PEER_ICE_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

const state = {
  settings: null,
  deviceInfo: null,
  qualityMode: 'auto', // 'auto' | 'low' | 'mid' | 'high'
  activeTier: 'mid',
  lastFiles: null,
  currentModel: null,
  currentFileName: '',
  isLoading: false,
  renderer: null,
  scene: null,
  camera: null,
  controls: null,
  keyLight: null,
  defaultView: null,
  resetTransition: null,
  syncPeer: null,
  syncCode: '',
  syncBroadcast: null,
};

// Coalesced render-on-demand loop (zero idle GPU burn)
let renderFrameId = 0;
let renderBusy = false;
let renderDirty = false;
let lastFrameTime = 0;

function afterDraw(cb) {
  const gl = state.renderer?.getContext?.();
  if (!gl || typeof gl.fenceSync !== 'function') {
    renderFrameId = window.setTimeout(cb, 80);
    return;
  }
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  const poll = () => {
    const status = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
    if (status === gl.UNSIGNALED) {
      renderFrameId = window.setTimeout(poll, 5);
    } else {
      if (sync) gl.deleteSync(sync);
      renderFrameId = window.setTimeout(cb, 80);
    }
  };
  renderFrameId = window.setTimeout(poll, 5);
}

function requestRender() {
  if (!state.renderer || !state.scene || !state.camera) return;
  if (renderBusy) {
    renderDirty = true;
    return;
  }
  renderBusy = true;
  renderFrameId = requestAnimationFrame((now) => {
    renderDirty = false;
    const dt = lastFrameTime ? Math.min((now - lastFrameTime) / 1000, 0.1) : 0.016;
    lastFrameTime = now;

    let keepRendering = false;

    if (state.resetTransition && state.defaultView) {
      const alpha = 1 - Math.exp(-8 * dt);
      state.camera.position.lerp(state.defaultView.position, alpha);
      state.controls.target.lerp(state.defaultView.target, alpha);
      const posDist = state.camera.position.distanceTo(state.defaultView.position);
      const tgtDist = state.controls.target.distanceTo(state.defaultView.target);
      if (posDist < 0.002 && tgtDist < 0.002) {
        state.camera.position.copy(state.defaultView.position);
        state.controls.target.copy(state.defaultView.target);
        state.resetTransition = null;
      } else {
        keepRendering = true;
      }
    }

    const controlsMoving = state.controls ? state.controls.update() : false;
    if (controlsMoving) keepRendering = true;

    state.renderer.render(state.scene, state.camera);

    const done = () => {
      renderBusy = false;
      if (renderDirty || keepRendering) {
        requestRender();
      } else {
        lastFrameTime = 0;
      }
    };

    if (state.deviceInfo?.isSoftwareGl) {
      afterDraw(done);
    } else {
      done();
    }
  });
}

function getEffectiveTier(mode = state.qualityMode) {
  if (mode === 'low' || mode === 'mid' || mode === 'high') return mode;
  return state.deviceInfo?.detectedTier || 'mid';
}

function initThreeScene(settings, deviceInfo) {
  const tier = getEffectiveTier();
  const preset = settings.qualityPresets[tier] || settings.qualityPresets.mid;

  const renderer = new THREE.WebGLRenderer({
    antialias: !!preset.antialias && !deviceInfo.isSoftwareGl && tier !== 'low',
    powerPreference: 'high-performance',
    alpha: false,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = settings.lighting?.exposure ?? 1.05;
  renderer.setPixelRatio(
    deviceInfo.isSoftwareGl ? 1 : Math.min(deviceInfo.devicePixelRatio, preset.maxPixelRatio || 1.5)
  );
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = false;

  dom.canvasMount.innerHTML = '';
  dom.canvasMount.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const bgColor = settings.backgroundColor || '#ffffff';
  scene.background = new THREE.Color(bgColor);

  // Studio environment reflection (tanpa HDR eksternal)
  const pmremGenerator = new THREE.PMREMGenerator(renderer);
  scene.environment = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
  pmremGenerator.dispose();

  const camCfg = settings.camera;
  const camera = new THREE.PerspectiveCamera(
    camCfg.fov || 45,
    window.innerWidth / Math.max(1, window.innerHeight),
    camCfg.near || 0.05,
    camCfg.far || 5000
  );
  camera.position.set(8, 6, 10);

  // Pencahayaan netral dan merata (hemisphere + directional lembut)
  const lightCfg = settings.lighting;
  const hemi = new THREE.HemisphereLight(
    lightCfg.hemisphereSky || '#f8fafc',
    lightCfg.hemisphereGround || '#cbd5e1',
    lightCfg.hemisphereIntensity ?? 0.85
  );
  hemi.position.set(0, 50, 0);
  scene.add(hemi);

  const keyLight = new THREE.DirectionalLight(lightCfg.keyColor || '#fffaf0', lightCfg.keyIntensity ?? 1.35);
  const kp = lightCfg.keyPosition || [18, 28, 16];
  keyLight.position.set(kp[0], kp[1], kp[2]);
  keyLight.castShadow = false;
  scene.add(keyLight);
  scene.add(keyLight.target);

  const fillLight = new THREE.DirectionalLight(lightCfg.fillColor || '#e2e8f0', lightCfg.fillIntensity ?? 0.65);
  const fp = lightCfg.fillPosition || [-18, 14, -12];
  fillLight.position.set(fp[0], fp[1], fp[2]);
  scene.add(fillLight);

  const rimLight = new THREE.DirectionalLight(lightCfg.rimColor || '#ffffff', lightCfg.rimIntensity ?? 0.45);
  const rp = lightCfg.rimPosition || [0, 16, -24];
  rimLight.position.set(rp[0], rp[1], rp[2]);
  scene.add(rimLight);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = !!preset.damping && !deviceInfo.isSoftwareGl;
  controls.dampingFactor = 0.08;
  controls.screenSpacePanning = true;
  controls.enableRotate = true;
  controls.enableZoom = true;
  controls.enablePan = true;
  controls.touches = {
    ONE: THREE.TOUCH.ROTATE,
    TWO: THREE.TOUCH.DOLLY_PAN,
  };

  controls.addEventListener('start', () => {
    state.resetTransition = null;
  });
  controls.addEventListener('change', requestRender);

  renderer.domElement.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    cancelAnimationFrame(renderFrameId);
    clearTimeout(renderFrameId);
    renderBusy = false;
    showError(
      'Memori grafis (WebGL) penuh',
      'Model terlalu berat untuk memori perangkat ini. Coba muat ulang dengan kualitas Low agar tekstur dan geometri disederhanakan.',
      state.activeTier !== 'low'
    );
  });

  renderer.domElement.addEventListener('webglcontextrestored', () => {
    requestRender();
  });

  window.addEventListener('resize', () => {
    if (!state.renderer || !state.camera) return;
    const w = window.innerWidth;
    const h = Math.max(1, window.innerHeight);
    state.camera.aspect = w / h;
    state.camera.updateProjectionMatrix();
    state.renderer.setSize(w, h);
    requestRender();
  });

  state.renderer = renderer;
  state.scene = scene;
  state.camera = camera;
  state.controls = controls;
  state.keyLight = keyLight;
}

function applyRendererTier(tier) {
  if (!state.renderer || !state.settings || !state.deviceInfo) return;
  const preset = state.settings.qualityPresets[tier] || state.settings.qualityPresets.mid;
  const isSw = state.deviceInfo.isSoftwareGl;

  state.renderer.setPixelRatio(
    isSw ? 1 : Math.min(state.deviceInfo.devicePixelRatio, preset.maxPixelRatio || 1.5)
  );
  state.renderer.shadowMap.enabled = false;
  if (state.keyLight) {
    state.keyLight.castShadow = false;
  }
  if (state.controls) {
    state.controls.enableDamping = !!preset.damping && !isSw;
  }
  requestRender();
}

function frameModel(modelRoot) {
  modelRoot.updateMatrixWorld(true);
  const rawBox = new THREE.Box3().setFromObject(modelRoot);
  const rawCenter = rawBox.getCenter(new THREE.Vector3());

  if (
    rawBox.isEmpty() ||
    !Number.isFinite(rawCenter.x) ||
    !Number.isFinite(rawCenter.y) ||
    !Number.isFinite(rawCenter.z)
  ) {
    state.defaultView = {
      position: new THREE.Vector3(6, 4, 8),
      target: new THREE.Vector3(0, 0, 0),
    };
    state.camera.position.copy(state.defaultView.position);
    state.controls.target.copy(state.defaultView.target);
    state.controls.update();
    return;
  }

  // Pusatkan model di X/Z dan dudukkan di Y = 0
  modelRoot.position.x -= rawCenter.x;
  modelRoot.position.z -= rawCenter.z;
  modelRoot.position.y -= rawBox.min.y;
  modelRoot.updateMatrixWorld(true);

  const box = new THREE.Box3().setFromObject(modelRoot);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const radius = Math.max(sphere.radius, 0.1);

  const camCfg = state.settings.camera;
  const vFovRad = THREE.MathUtils.degToRad(state.camera.fov);
  const aspect = Math.max(0.4, state.camera.aspect);
  const hFovRad = 2 * Math.atan(Math.tan(vFovRad / 2) * aspect);
  const minFov = Math.min(vFovRad, hFovRad);
  const pad = camCfg.fitPadding || 1.35;
  const dist = (radius / Math.sin(minFov / 2)) * (pad * 0.72);

  const az = THREE.MathUtils.degToRad(camCfg.initialAzimuthDeg ?? 38);
  const el = THREE.MathUtils.degToRad(camCfg.initialElevationDeg ?? 26);

  const offset = new THREE.Vector3(
    Math.cos(el) * Math.sin(az) * dist,
    Math.sin(el) * dist,
    Math.cos(el) * Math.cos(az) * dist
  );

  const camPos = center.clone().add(offset);

  state.camera.near = Math.max(0.01, radius / 1000);
  state.camera.far = Math.max(camCfg.far || 5000, dist + radius * 12);
  state.camera.updateProjectionMatrix();

  state.controls.minDistance = Math.max(0.05, radius * 0.08);
  state.controls.maxDistance = Math.max(50, radius * 12);
  state.camera.position.copy(camPos);
  state.controls.target.copy(center);
  state.controls.update();

  if (state.keyLight) {
    const d = Math.max(size.x, size.y, size.z, 5) * 0.75;
    state.keyLight.position.set(center.x + d * 1.1, center.y + d * 1.6, center.z + d);
    state.keyLight.target.position.copy(center);
  }

  state.defaultView = {
    position: camPos.clone(),
    target: center.clone(),
  };
}

function setProgress(pct, stage, detail = '') {
  dom.progressPanel.classList.remove('hidden');
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  dom.progressBar.style.width = `${clamped}%`;
  dom.progressPct.textContent = `${clamped}%`;
  if (stage) dom.progressStage.textContent = stage;
  dom.progressDetail.textContent = detail;
}

function hideProgress() {
  dom.progressPanel.classList.add('hidden');
}

function showError(title, message, offerLowRetry = false) {
  dom.errorTitle.textContent = title;
  dom.errorMessage.textContent = message;
  dom.btnRetryLow.classList.toggle('hidden', !offerLowRetry || !state.lastFiles);
  dom.errorPanel.classList.remove('hidden');
}

function hideError() {
  dom.errorPanel.classList.add('hidden');
}

function updateQualityButtonsUI() {
  for (const btn of dom.qualityButtons) {
    btn.classList.toggle('active', btn.dataset.quality === state.qualityMode);
  }
}

function updateModelInfoUI(result) {
  const tierLabelMap = { low: 'Low', mid: 'Medium', high: 'High' };
  const tierLabel = tierLabelMap[result.appliedTier] || result.appliedTier;
  const detectedLabel = tierLabelMap[state.deviceInfo.detectedTier] || state.deviceInfo.detectedTier;
  const modeNote =
    state.qualityMode === 'auto' ? `Auto (${detectedLabel})` : `${tierLabel} (Terdeteksi: ${detectedLabel})`;

  dom.infoName.textContent = result.fileName;
  dom.infoSize.textContent = formatBytes(result.fileSize);
  dom.infoTris.textContent = `${result.triangles.toLocaleString('id-ID')} tris`;
  dom.infoTier.textContent = `Kualitas: ${modeNote}`;
  dom.modelInfo.classList.remove('hidden');
}

async function loadFiles(files, forcedMode = null) {
  if (!files || files.length === 0 || state.isLoading) return;

  if (forcedMode) {
    state.qualityMode = forcedMode;
    updateQualityButtonsUI();
  }

  state.lastFiles = Array.from(files);
  const targetTier = getEffectiveTier(state.qualityMode);
  state.activeTier = targetTier;
  state.isLoading = true;

  hideError();
  setProgress(2, 'Menyiapkan file...', `${state.lastFiles.length} file`);

  // Bebaskan model lama sebelum memuat model baru agar RAM 1 GB tidak menumpuk
  if (state.currentModel) {
    state.scene.remove(state.currentModel);
    disposeObject3D(state.currentModel);
    state.currentModel = null;
    requestRender();
  }

  applyRendererTier(targetTier);

  try {
    const result = await loadAndOptimizeModel({
      files: state.lastFiles,
      targetTier,
      settings: state.settings,
      deviceInfo: state.deviceInfo,
      renderer: state.renderer,
      onProgress: (pct, stage, detail) => setProgress(pct, stage, detail),
    });

    state.currentModel = result.scene;
    state.currentFileName = result.fileName;
    state.scene.add(result.scene);
    frameModel(result.scene);
    requestRender();

    dom.dropzone.classList.add('hidden');
    dom.controlDock.classList.remove('hidden');
    updateModelInfoUI(result);
    hideProgress();
  } catch (err) {
    hideProgress();
    const msg = err?.message || String(err || 'Terjadi kesalahan saat memproses file.');
    const isMemoryError =
      /memory|alloc|rangeerror|arraybuffer|webgl|context|out of/i.test(msg) ||
      err?.name === 'RangeError';

    if (isMemoryError) {
      showError(
        'Memori browser tidak mencukupi',
        'File terlalu besar untuk dimuat pada kualitas ini di perangkat Anda. Coba muat dengan kualitas Low atau gunakan file versi _low.',
        targetTier !== 'low'
      );
    } else {
      showError('Gagal memuat model 3D', msg, targetTier !== 'low');
    }
  } finally {
    state.isLoading = false;
  }
}

async function readAllEntriesFromDrop(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []);
  const entries = items
    .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter(Boolean);

  if (entries.length === 0) {
    return Array.from(dataTransfer?.files || []);
  }

  const collected = [];

  async function walkEntry(entry, prefix = '') {
    if (entry.isFile) {
      const file = await new Promise((resolve) => entry.file(resolve, () => resolve(null)));
      if (file) {
        file._relativePath = prefix ? `${prefix}/${file.name}` : file.name;
        collected.push(file);
      }
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      while (true) {
        const batch = await new Promise((resolve) => reader.readEntries(resolve, () => resolve([])));
        if (!batch || batch.length === 0) break;
        for (const child of batch) {
          await walkEntry(child, nextPrefix);
        }
      }
    }
  }

  for (const entry of entries) {
    await walkEntry(entry, '');
  }

  return collected.length > 0 ? collected : Array.from(dataTransfer?.files || []);
}

function bindEvents() {
  // Drag & drop global (bekerja baik saat dropzone awal maupun saat mengganti model)
  let dragDepth = 0;

  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    if (!state.isLoading) {
      dom.dragOverlay.classList.remove('hidden');
    }
  });

  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });

  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      dom.dragOverlay.classList.add('hidden');
    }
  });

  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    dom.dragOverlay.classList.add('hidden');
    const files = await readAllEntriesFromDrop(e.dataTransfer);
    if (files.length > 0) {
      await loadFiles(files);
    }
  });

  // Tombol pilih file & folder
  dom.btnPickFile.addEventListener('click', () => dom.fileInput.click());
  dom.btnPickFolder.addEventListener('click', () => dom.folderInput.click());
  dom.btnChangeModel.addEventListener('click', () => dom.fileInput.click());
  dom.btnErrorPick.addEventListener('click', () => {
    hideError();
    dom.fileInput.click();
  });

  dom.fileInput.addEventListener('change', async () => {
    if (dom.fileInput.files?.length) {
      const files = Array.from(dom.fileInput.files);
      dom.fileInput.value = '';
      await loadFiles(files);
    }
  });

  dom.folderInput.addEventListener('change', async () => {
    if (dom.folderInput.files?.length) {
      const files = Array.from(dom.folderInput.files);
      dom.folderInput.value = '';
      await loadFiles(files);
    }
  });

  // Kualitas manual (Auto / Low / Medium / High)
  for (const btn of dom.qualityButtons) {
    btn.addEventListener('click', async () => {
      const nextMode = btn.dataset.quality;
      if (!nextMode || nextMode === state.qualityMode || state.isLoading) return;
      state.qualityMode = nextMode;
      updateQualityButtonsUI();
      if (state.lastFiles) {
        await loadFiles(state.lastFiles);
      }
    });
  }

  // Reset view dengan transisi halus
  dom.btnResetView.addEventListener('click', () => {
    if (!state.defaultView) return;
    if (state.deviceInfo?.isSoftwareGl) {
      state.camera.position.copy(state.defaultView.position);
      state.controls.target.copy(state.defaultView.target);
      state.controls.update();
    } else {
      state.resetTransition = true;
    }
    requestRender();
  });

  // Ekspor GLB hasil optimasi
  dom.btnExportGlb.addEventListener('click', async () => {
    if (!state.currentModel || state.isLoading) return;
    const originalText = dom.btnExportGlb.textContent;
    dom.btnExportGlb.disabled = true;
    dom.btnExportGlb.textContent = 'Mengekspor...';

    try {
      const blob = await exportOptimizedGLB(state.currentModel);
      const base = (state.currentFileName || 'layout').replace(/\.[^.]+$/, '').replace(/(_high|_med|_mid|_low)$/i, '');
      const suffix = state.activeTier === 'mid' ? '_med' : `_${state.activeTier}`;
      const downloadName = `${base}${suffix}.glb`;

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = downloadName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (err) {
      showError('Gagal mengekspor GLB', err?.message || 'Terjadi kesalahan saat membuat file GLB.');
    } finally {
      dom.btnExportGlb.disabled = false;
      dom.btnExportGlb.textContent = originalText;
    }
  });

  // Error dialog buttons
  dom.btnRetryLow.addEventListener('click', async () => {
    if (!state.lastFiles) return;
    await loadFiles(state.lastFiles, 'low');
  });

  dom.btnErrorClose.addEventListener('click', () => {
    hideError();
  });

  // Sync ke perangkat lain (Pengirim)
  dom.btnSyncDevice.addEventListener('click', () => openSenderSyncModal());
  dom.btnSyncClose.addEventListener('click', () => dom.syncPanel.classList.add('hidden'));
  dom.btnCopyCode.addEventListener('click', () => copyToClipboard(state.syncCode, dom.btnCopyCode));
  dom.btnCopyLink.addEventListener('click', () => copyToClipboard(dom.syncLinkInput.value, dom.btnCopyLink));

  // Terima dari perangkat lain / URL (Penerima)
  dom.btnOpenReceive.addEventListener('click', () => {
    dom.receiveStatus.textContent = '';
    dom.receivePanel.classList.remove('hidden');
    dom.receiveCodeInput.focus();
  });
  dom.btnReceiveClose.addEventListener('click', () => dom.receivePanel.classList.add('hidden'));
  dom.btnReceiveConnect.addEventListener('click', () => {
    const code = dom.receiveCodeInput.value.trim();
    if (code) connectAndReceive(code);
  });
  dom.receiveCodeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const code = dom.receiveCodeInput.value.trim();
      if (code) connectAndReceive(code);
    }
  });
  dom.btnReceiveUrl.addEventListener('click', () => {
    const url = dom.receiveUrlInput.value.trim();
    if (url) loadFromUrl(url);
  });
}

function generateSyncCode() {
  const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function buildSyncLink(code) {
  const url = new URL(window.location.href);
  url.searchParams.delete('model');
  url.searchParams.set('sync', code);
  return url.toString();
}

async function copyToClipboard(text, btn) {
  if (!text) return;
  const orig = btn.textContent;
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Tersalin';
  } catch {
    btn.textContent = 'Gagal salin';
  }
  setTimeout(() => {
    btn.textContent = orig;
  }, 1500);
}

async function prepareSyncFiles(receiverDeviceType = 'mobile') {
  const useOptimized = (dom.chkSyncOptimized?.checked || receiverDeviceType === 'mobile') && state.currentModel;
  if (useOptimized) {
    try {
      dom.syncStatus.textContent = 'Menyiapkan versi ringan untuk HP...';
      let blob = await exportMobileOptimizedGLB(state.currentModel, {
        maxTriangles: 100000,
        maxTextureSize: 1024,
        onProgress: (pct) => {
          dom.syncStatus.textContent = `Mengoptimalkan untuk HP... ${pct}%`;
        },
      });

      if (blob.size > 55 * 1024 * 1024) {
        dom.syncStatus.textContent = 'Memperkecil ukuran lebih lanjut untuk HP...';
        blob = await exportMobileOptimizedGLB(state.currentModel, {
          maxTriangles: 45000,
          maxTextureSize: 512,
          onProgress: (pct) => {
            dom.syncStatus.textContent = `Memperkecil untuk HP... ${pct}%`;
          },
        });
      }

      const base = (state.currentFileName || 'layout')
        .replace(/\.[^.]+$/, '')
        .replace(/(_high|_med|_mid|_low)$/i, '');
      let name = `${base}_mobile.glb`;
      if (typeof CompressionStream === 'function') {
        dom.syncStatus.textContent = 'Mengompres data transfer...';
        const gzStream = blob.stream().pipeThrough(new CompressionStream('gzip'));
        blob = await new Response(gzStream).blob();
        name = `${name}.gz`;
      }
      const file = new File([blob], name, { type: 'application/octet-stream' });
      file._relativePath = name;
      return [file];
    } catch (err) {
      if (receiverDeviceType === 'mobile') {
        const rawTotal = (state.lastFiles || []).reduce((acc, f) => acc + f.size, 0);
        if (rawTotal > 120 * 1024 * 1024) {
          throw new Error('Model terlalu besar untuk memori HP. Ubah kualitas ke Low dulu lalu coba Sync ulang.');
        }
      }
    }
  }
  return state.lastFiles || [];
}

async function openSenderSyncModal() {
  if (!state.lastFiles || state.lastFiles.length === 0) return;
  dom.syncPanel.classList.remove('hidden');

  if (state.syncPeer && !state.syncPeer.destroyed && state.syncCode) {
    dom.syncCodeText.textContent = state.syncCode;
    dom.syncLinkInput.value = buildSyncLink(state.syncCode);
    return;
  }

  state.syncCode = generateSyncCode();
  dom.syncCodeText.textContent = state.syncCode;
  dom.syncLinkInput.value = buildSyncLink(state.syncCode);
  dom.syncStatus.textContent = 'Menghubungkan layanan sync...';

  try {
    const { Peer } = await import(PEERJS_CDN);
    const peer = new Peer(`l3d-sync-${state.syncCode}`, { config: PEER_ICE_CONFIG });
    state.syncPeer = peer;

    peer.on('open', () => {
      dom.syncStatus.textContent = 'Siap. Menunggu perangkat lain membuka link atau kode...';
    });

    peer.on('error', (err) => {
      dom.syncStatus.textContent = `Koneksi sync bermasalah: ${err?.type || err?.message || 'error'}`;
    });

    peer.on('connection', (conn) => {
      dom.syncStatus.textContent = 'Perangkat terhubung, menyiapkan versi ringan...';

      let filesToSend = [];
      let sendingStarted = false;
      let manifestSent = false;
      let fallbackTimer = 0;

      const sendManifestForDevice = async (deviceType) => {
        if (manifestSent) return;
        manifestSent = true;
        clearTimeout(fallbackTimer);

        try {
          filesToSend = await prepareSyncFiles(deviceType);
          conn.send({
            type: 'manifest',
            files: filesToSend.map((f) => ({
              name: f.name,
              relativePath: f._relativePath || f.name,
              size: f.size,
            })),
          });
        } catch (err) {
          const msg = err?.message || 'Gagal menyiapkan file sync.';
          dom.syncStatus.textContent = msg;
          conn.send({ type: 'sync-error', message: msg });
        }
      };

      const startTransfer = async () => {
        if (sendingStarted) return;
        sendingStarted = true;

        const totalBytes = filesToSend.reduce((acc, f) => acc + f.size, 0);
        let sentBytes = 0;
        const CHUNK_SIZE = 65536;

        for (let idx = 0; idx < filesToSend.length; idx++) {
          const file = filesToSend[idx];
          let offset = 0;

          while (offset < file.size) {
            const dc = conn.dataChannel;
            while (dc && dc.bufferedAmount > 512 * 1024) {
              await new Promise((r) => setTimeout(r, 20));
            }
            const end = Math.min(file.size, offset + CHUNK_SIZE);
            const buf = await file.slice(offset, end).arrayBuffer();
            conn.send(buf);
            sentBytes += end - offset;
            offset = end;

            const pct = Math.min(100, Math.round((sentBytes / Math.max(1, totalBytes)) * 100));
            dom.syncStatus.textContent = `Mengirim ke perangkat lain: ${pct}% (${formatBytes(sentBytes)} / ${formatBytes(totalBytes)})`;
          }
          conn.send({ type: 'file-end', index: idx });
        }

        conn.send({ type: 'done' });
        dom.syncStatus.textContent = 'Terkirim! Perangkat lain sedang memuat model 3D.';
      };

      conn.on('data', (msg) => {
        if (msg?.type === 'hello') {
          sendManifestForDevice(msg.deviceType || 'mobile');
        } else if (msg?.type === 'ready') {
          startTransfer().catch((err) => {
            dom.syncStatus.textContent = `Gagal mengirim: ${err?.message || 'error'}`;
          });
        } else if (msg?.type === 'sync-abort') {
          dom.syncStatus.textContent = 'Transfer dibatalkan: file melebihi kapasitas memori perangkat penerima.';
        }
      });

      conn.on('open', () => {
        fallbackTimer = window.setTimeout(() => {
          sendManifestForDevice('mobile');
        }, 400);
      });

      conn.on('error', (err) => {
        clearTimeout(fallbackTimer);
        dom.syncStatus.textContent = `Transfer terputus: ${err?.message || 'error'}`;
      });
    });
  } catch (err) {
    dom.syncStatus.textContent = `Gagal memuat modul sync: ${err?.message || 'periksa koneksi internet'}`;
  }
}

async function connectAndReceive(rawCode) {
  const code = String(rawCode || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');

  if (!code) return;

  dom.receivePanel.classList.add('hidden');
  setProgress(3, 'Menghubungkan ke perangkat pengirim...', `Kode: ${code}`);

  let peer = null;
  let timeoutId = 0;

  try {
    const { Peer } = await import(PEERJS_CDN);
    peer = new Peer(undefined, { config: PEER_ICE_CONFIG });

    const receivedFiles = await new Promise((resolve, reject) => {
      timeoutId = window.setTimeout(() => {
        reject(new Error('Waktu koneksi habis. Pastikan perangkat pengirim masih membuka halaman dan kode benar.'));
      }, 25000);

      peer.on('error', (err) => {
        clearTimeout(timeoutId);
        reject(new Error(`Tidak dapat terhubung ke kode ${code} (${err?.type || err?.message || 'offline'}).`));
      });

      peer.on('open', () => {
        const conn = peer.connect(`l3d-sync-${code}`, { reliable: true });
        let manifest = [];
        let totalBytes = 1;
        let receivedBytes = 0;
        let currentChunks = [];
        const filesOut = [];

        conn.on('open', () => {
          clearTimeout(timeoutId);
          conn.send({ type: 'hello', deviceType: state.deviceInfo?.deviceType || 'mobile' });
          setProgress(8, 'Terhubung! Menyiapkan versi HP...', `Kode: ${code}`);
        });

        conn.on('data', (data) => {
          if (data && typeof data === 'object' && !(data instanceof ArrayBuffer) && !(data instanceof Uint8Array) && !(data instanceof Blob)) {
            if (data.type === 'sync-error') {
              reject(new Error(data.message || 'Pengirim gagal menyiapkan model untuk HP.'));
              return;
            }
            if (data.type === 'manifest') {
              manifest = data.files || [];
              totalBytes = Math.max(1, manifest.reduce((a, f) => a + (f.size || 0), 0));
              if (state.deviceInfo?.deviceType === 'mobile' && totalBytes > 120 * 1024 * 1024) {
                conn.send({ type: 'sync-abort' });
                reject(new Error(`Ukuran file (${formatBytes(totalBytes)}) terlalu besar untuk browser HP. Centang "Kirim versi ringan teroptimasi" di PC.`));
                return;
              }
              currentChunks = [];
              conn.send({ type: 'ready' });
              setProgress(10, 'Menerima file dari perangkat lain...', formatBytes(totalBytes));
            } else if (data.type === 'file-end') {
              const meta = manifest[data.index] || { name: `model_${data.index}.glb`, relativePath: `model_${data.index}.glb` };
              const file = new File(currentChunks, meta.name, { type: 'application/octet-stream' });
              file._relativePath = meta.relativePath || meta.name;
              filesOut.push(file);
              currentChunks.length = 0;
              currentChunks = [];
            } else if (data.type === 'done') {
              try {
                conn.close();
              } catch {
                // ignore
              }
              resolve(filesOut);
            }
            return;
          }

          let chunkLen = 0;
          if (data instanceof ArrayBuffer) {
            chunkLen = data.byteLength;
            currentChunks.push(data);
          } else if (ArrayBuffer.isView(data)) {
            chunkLen = data.byteLength;
            currentChunks.push(data);
          } else if (data instanceof Blob) {
            chunkLen = data.size;
            currentChunks.push(data);
          }

          receivedBytes += chunkLen;
          const pct = Math.min(96, 10 + Math.round((receivedBytes / totalBytes) * 86));
          setProgress(
            pct,
            'Menerima file dari perangkat lain...',
            `${formatBytes(receivedBytes)} / ${formatBytes(totalBytes)}`
          );
        });

        conn.on('error', (err) => {
          clearTimeout(timeoutId);
          reject(new Error(`Koneksi terputus: ${err?.message || 'error'}`));
        });
      });
    });

    peer?.destroy();
    peer = null;
    await new Promise((r) => setTimeout(r, 50));

    if (receivedFiles && receivedFiles.length > 0) {
      await loadFiles(receivedFiles);
    } else {
      throw new Error('Tidak ada file yang diterima.');
    }
  } catch (err) {
    clearTimeout(timeoutId);
    peer?.destroy();
    hideProgress();
    showError('Sync gagal', err?.message || 'Gagal menerima file dari perangkat lain.');
  }
}

async function loadFromUrl(rawUrl) {
  dom.receivePanel.classList.add('hidden');
  setProgress(5, 'Mengunduh model dari URL...', rawUrl);

  try {
    const res = await fetch(rawUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const total = Number(res.headers.get('content-length')) || 0;
    const chunks = [];
    let loaded = 0;

    if (res.body?.getReader) {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          loaded += value.byteLength;
          if (total > 0) {
            const pct = Math.min(95, 5 + Math.round((loaded / total) * 90));
            setProgress(pct, 'Mengunduh model...', `${formatBytes(loaded)} / ${formatBytes(total)}`);
          } else {
            setProgress(45, 'Mengunduh model...', formatBytes(loaded));
          }
        }
      }
    } else {
      chunks.push(await res.blob());
    }

    let fileName = 'layout.glb';
    try {
      const parsed = new URL(rawUrl, window.location.href);
      const seg = parsed.pathname.split('/').pop();
      if (seg) fileName = decodeURIComponent(seg);
    } catch {
      // ignore
    }

    const file = new File(chunks, fileName, { type: 'application/octet-stream' });
    file._relativePath = fileName;
    await loadFiles([file]);
  } catch (err) {
    hideProgress();
    showError(
      'Gagal mengunduh URL model',
      `Tidak dapat memuat file dari URL tersebut (${err?.message || 'CORS atau jaringan diblokir'}). Gunakan Sync Kode Perangkat sebagai alternatif.`
    );
  }
}

// Memuat layout yang tersimpan di folder models/ pada repo.
async function loadFromRepo(wanted) {
  let layout;
  try {
    const res = await fetch('./models/models.json', { cache: 'no-cache' });
    if (!res.ok) return;
    const { layouts = [] } = await res.json();
    layout = wanted ? layouts.find((l) => l.name === wanted) : layouts[0];
  } catch {
    return;
  }
  if (!layout) {
    if (wanted) showError('Layout tidak ditemukan', `"${wanted}" tidak ada di folder models/.`);
    return;
  }

  // Unduh hanya varian _low/_med/_high yang cocok dengan perangkat (jika tersedia).
  const suffixes = state.settings.lodSuffixes;
  const tierOf = (path) => {
    const stem = path.toLowerCase().replace(/\.gz$/, '').replace(/\.[^./]+$/, '');
    return Object.keys(suffixes).find((t) => suffixes[t].some((s) => stem.endsWith(s))) || null;
  };
  const tier = getEffectiveTier();
  const hasTier = layout.files.some((p) => tierOf(p) === tier);
  const paths = hasTier ? layout.files.filter((p) => [tier, null].includes(tierOf(p))) : layout.files;

  try {
    const files = [];
    for (const [i, path] of paths.entries()) {
      setProgress(5 + Math.round((i / paths.length) * 90), 'Mengunduh layout...', path);
      const res = await fetch(`./models/${path.split('/').map(encodeURIComponent).join('/')}`);
      if (!res.ok) throw new Error(`HTTP ${res.status} untuk ${path}`);
      const file = new File([await res.blob()], path.split('/').pop());
      file._relativePath = path;
      files.push(file);
    }
    await loadFiles(files);
  } catch (err) {
    hideProgress();
    showError('Gagal memuat layout dari repo', err?.message || 'Periksa koneksi internet.');
  }
}

async function bootstrap() {
  state.settings = await loadSettings();
  state.deviceInfo = detectDevice(state.settings);
  document.body.style.backgroundColor = state.settings.backgroundColor || '#ffffff';

  if (!state.deviceInfo.webglSupported) {
    showError(
      'WebGL tidak tersedia',
      'Browser atau perangkat ini belum mengaktifkan akselerasi WebGL yang diperlukan untuk menampilkan layout 3D.'
    );
    return;
  }

  initThreeScene(state.settings, state.deviceInfo);
  bindEvents();
  requestRender();

  const params = new URLSearchParams(window.location.search);
  const syncCode = params.get('sync');
  const modelUrl = params.get('model');
  if (syncCode) {
    await connectAndReceive(syncCode);
  } else if (modelUrl) {
    await loadFromUrl(modelUrl);
  } else {
    await loadFromRepo(params.get('layout'));
  }
}

bootstrap();
