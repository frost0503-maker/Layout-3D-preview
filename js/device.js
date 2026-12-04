export const EMBEDDED_DEFAULT_SETTINGS = {
  version: 1,
  backgroundColor: '#ffffff',
  camera: {
    fov: 45,
    near: 0.05,
    far: 5000,
    initialAzimuthDeg: 38,
    initialElevationDeg: 26,
    fitPadding: 1.35,
  },
  lighting: {
    hemisphereSky: '#f8fafc',
    hemisphereGround: '#cbd5e1',
    hemisphereIntensity: 0.85,
    keyColor: '#fffaf0',
    keyIntensity: 1.35,
    keyPosition: [18, 28, 16],
    fillColor: '#e2e8f0',
    fillIntensity: 0.65,
    fillPosition: [-18, 14, -12],
    rimColor: '#ffffff',
    rimIntensity: 0.45,
    rimPosition: [0, 16, -24],
    envIntensity: 0.65,
    exposure: 1.05,
  },
  deviceTiers: {
    softwareGlTier: 'low',
    mobileDefaultTier: 'low',
    tabletDefaultTier: 'mid',
    low: {
      maxRamGb: 3,
      maxCores: 4,
      maxTextureSize: 4096,
    },
    mid: {
      maxRamGb: 8,
      maxCores: 8,
      maxTextureSize: 8192,
    },
  },
  qualityPresets: {
    low: {
      label: 'Low',
      maxPixelRatio: 1,
      antialias: false,
      shadows: false,
      shadowMapSize: 512,
      maxTextureSize: 1024,
      maxTriangles: 150000,
      simplifyRatio: 0.45,
      enableInstancing: true,
      enableMerge: true,
      minInstancesForInstancing: 4,
      damping: true,
    },
    mid: {
      label: 'Medium',
      maxPixelRatio: 1.5,
      antialias: true,
      shadows: false,
      shadowMapSize: 1024,
      maxTextureSize: 2048,
      maxTriangles: 600000,
      simplifyRatio: 0.75,
      enableInstancing: true,
      enableMerge: true,
      minInstancesForInstancing: 4,
      damping: true,
    },
    high: {
      label: 'High',
      maxPixelRatio: 2,
      antialias: true,
      shadows: false,
      shadowMapSize: 2048,
      maxTextureSize: 4096,
      maxTriangles: 3000000,
      simplifyRatio: 1.0,
      enableInstancing: true,
      enableMerge: false,
      minInstancesForInstancing: 8,
      damping: true,
    },
  },
  lodSuffixes: {
    low: ['_low', '-low'],
    mid: ['_med', '_mid', '_medium', '-med', '-mid', '-medium'],
    high: ['_high', '-high'],
  },
  limits: {
    maxFileSizeBytes: 1073741824,
    largeFileThresholdBytes: 209715200,
  },
};

function deepMerge(base, override) {
  if (!override || typeof override !== 'object') return structuredClone(base);
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, val] of Object.entries(override)) {
    if (val && typeof val === 'object' && !Array.isArray(val) && base[key] && typeof base[key] === 'object') {
      out[key] = deepMerge(base[key], val);
    } else if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

export async function loadSettings() {
  try {
    const res = await fetch('./config/settings.json');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return deepMerge(EMBEDDED_DEFAULT_SETTINGS, data);
  } catch {
    return structuredClone(EMBEDDED_DEFAULT_SETTINGS);
  }
}

function probeWebGL() {
  let gpu = 'Unknown GPU';
  let maxTextureSize = 4096;
  let webglSupported = false;
  let isSoftwareGl = false;

  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) {
      return { webglSupported: false, gpu: 'Unavailable', maxTextureSize: 2048, isSoftwareGl: true };
    }
    webglSupported = true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    gpu = String(gl.getParameter(param) || 'WebGL GPU');
    maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096;
    isSoftwareGl = /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    return { webglSupported: false, gpu: 'Unavailable', maxTextureSize: 2048, isSoftwareGl: true };
  }

  return { webglSupported, gpu, maxTextureSize, isSoftwareGl };
}

function classifyDeviceType() {
  const ua = navigator.userAgent || '';
  const isMobileUa = navigator.userAgentData?.mobile ?? /Android|iPhone|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
  const isIpad = /iPad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroidTablet = /Android/i.test(ua) && !/Mobile/i.test(ua);
  const minDim = Math.min(window.screen?.width || window.innerWidth, window.screen?.height || window.innerHeight);

  if (isIpad || isAndroidTablet) return 'tablet';
  if (isMobileUa || (navigator.maxTouchPoints > 1 && minDim < 600)) return 'mobile';
  return 'desktop';
}

export function detectDevice(settings) {
  const tierRules = settings?.deviceTiers || EMBEDDED_DEFAULT_SETTINGS.deviceTiers;
  const deviceType = classifyDeviceType();
  const glInfo = probeWebGL();
  const ramGb = typeof navigator.deviceMemory === 'number' ? navigator.deviceMemory : null;
  const cores = typeof navigator.hardwareConcurrency === 'number' ? navigator.hardwareConcurrency : 4;
  const devicePixelRatio = window.devicePixelRatio || 1;

  const isLowMobileGpu = /Adreno\s*\(TM\)\s*[345]|Mali-4|Mali-T|PowerVR|Apple\s*A[0-9]|Vivante/i.test(glInfo.gpu);
  const isIntegratedGpu = /Intel.*(HD|UHD|Iris)|Mali|Adreno|Apple GPU/i.test(glInfo.gpu);

  let detectedTier = 'high';
  let reason = 'Desktop GPU';

  if (!glInfo.webglSupported || glInfo.isSoftwareGl) {
    detectedTier = tierRules.softwareGlTier || 'low';
    reason = 'Software WebGL';
  } else if (deviceType === 'mobile') {
    if (
      (ramGb !== null && ramGb <= tierRules.low.maxRamGb) ||
      cores <= tierRules.low.maxCores ||
      glInfo.maxTextureSize <= tierRules.low.maxTextureSize ||
      isLowMobileGpu
    ) {
      detectedTier = 'low';
    } else if (ramGb !== null && ramGb >= 6 && cores >= 6 && glInfo.maxTextureSize >= 8192) {
      detectedTier = 'mid';
    } else {
      detectedTier = tierRules.mobileDefaultTier || 'low';
    }
    reason = 'Mobile device';
  } else if (deviceType === 'tablet') {
    if (
      (ramGb !== null && ramGb <= tierRules.low.maxRamGb) ||
      cores <= tierRules.low.maxCores ||
      glInfo.maxTextureSize <= tierRules.low.maxTextureSize
    ) {
      detectedTier = 'low';
    } else {
      detectedTier = tierRules.tabletDefaultTier || 'mid';
    }
    reason = 'Tablet device';
  } else {
    if (
      (ramGb !== null && ramGb <= tierRules.low.maxRamGb) ||
      cores <= tierRules.low.maxCores ||
      glInfo.maxTextureSize <= tierRules.low.maxTextureSize
    ) {
      detectedTier = 'low';
      reason = 'Limited desktop hardware';
    } else if (
      (ramGb !== null && ramGb <= tierRules.mid.maxRamGb) ||
      cores <= tierRules.mid.maxCores ||
      isIntegratedGpu
    ) {
      detectedTier = 'mid';
      reason = 'Standard desktop / integrated GPU';
    } else {
      detectedTier = 'high';
      reason = 'Dedicated / high-spec desktop';
    }
  }

  return {
    deviceType,
    ramGb,
    cores,
    gpu: glInfo.gpu,
    webglSupported: glInfo.webglSupported,
    isSoftwareGl: glInfo.isSoftwareGl,
    maxTextureSize: glInfo.maxTextureSize,
    devicePixelRatio,
    detectedTier,
    reason,
  };
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / 1024 ** exp;
  return `${val >= 100 || exp === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[exp]}`;
}
