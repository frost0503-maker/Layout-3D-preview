import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { Unzip, UnzipInflate, UnzipPassThrough, Gunzip } from 'three/addons/libs/fflate.module.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { ColladaLoader } from 'three/addons/loaders/ColladaLoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

const MODEL_EXTENSIONS = new Set(['glb', 'gltf', 'obj', 'fbx', 'stl', 'ply', 'dae', '3mf']);
const DRACO_DECODER_URL = 'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/draco/gltf/';
const BASIS_TRANSCODER_URL = 'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/basis/';
const MESHOPT_SIMPLIFIER_URL = 'https://cdn.jsdelivr.net/npm/meshoptimizer@0.21.0/meshopt_simplifier.module.js';

let cachedMeshoptSimplifier = null;
let meshoptAttempted = false;

function yieldToMain() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function getExtension(name) {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function stripExtension(name) {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(0, idx) : name;
}

function normalizePath(path) {
  return String(path || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function getFileKey(file) {
  return normalizePath(file.webkitRelativePath || file._relativePath || file.name);
}

function isIgnoredArchiveEntry(entryName) {
  const clean = normalizePath(entryName);
  if (!clean || clean.endsWith('/')) return true;
  const lower = clean.toLowerCase();
  const base = lower.split('/').pop() || '';
  return (
    lower.startsWith('__macosx/') ||
    lower.includes('/__macosx/') ||
    base === '.ds_store' ||
    base === 'thumbs.db' ||
    base.startsWith('._')
  );
}

/**
 * Membaca daftar nama entry dari Central Directory ZIP (< 5 ms)
 * agar bisa memilih file _low/_med/_high sebelum dekompresi dimulai.
 */
async function listZipEntriesFast(zipFile) {
  try {
    const tailLen = Math.min(zipFile.size, 65557);
    const tailStart = zipFile.size - tailLen;
    const tailBuf = await zipFile.slice(tailStart, zipFile.size).arrayBuffer();
    const dv = new DataView(tailBuf);

    let eocdPos = -1;
    for (let i = tailBuf.byteLength - 22; i >= 0; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos < 0) return null;

    const cdSize = dv.getUint32(eocdPos + 12, true);
    const cdOffset = dv.getUint32(eocdPos + 16, true);
    if (cdSize === 0xffffffff || cdOffset === 0xffffffff || cdOffset + cdSize > zipFile.size) {
      return null;
    }

    const cdBuf = await zipFile.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
    const cdView = new DataView(cdBuf);
    const cdBytes = new Uint8Array(cdBuf);
    const decoder = new TextDecoder();
    const entries = [];

    let ptr = 0;
    while (ptr + 46 <= cdBuf.byteLength) {
      if (cdView.getUint32(ptr, true) !== 0x02014b50) break;
      const uncompSize = cdView.getUint32(ptr + 24, true);
      const nameLen = cdView.getUint16(ptr + 28, true);
      const extraLen = cdView.getUint16(ptr + 30, true);
      const commentLen = cdView.getUint16(ptr + 32, true);
      const nameBytes = cdBytes.subarray(ptr + 46, ptr + 46 + nameLen);
      const name = normalizePath(decoder.decode(nameBytes));

      if (!isIgnoredArchiveEntry(name)) {
        entries.push({
          name: name.split('/').pop() || name,
          _relativePath: name,
          size: uncompSize,
        });
      }
      ptr += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  } catch {
    return null;
  }
}

async function extractZipFile(zipFile, targetTier, settings, onProgress) {
  let targetLodRelativePath = null;
  const cdEntries = await listZipEntriesFast(zipFile);

  if (cdEntries && cdEntries.length > 0) {
    const modelEntries = cdEntries.filter((e) => MODEL_EXTENSIONS.has(getExtension(e.name)));
    if (modelEntries.length > 1) {
      try {
        const picked = selectModelFromFiles(cdEntries, targetTier, settings);
        if (picked.hasLodVariants && picked.primaryFile) {
          targetLodRelativePath = normalizePath(picked.primaryFile._relativePath || picked.primaryFile.name).toLowerCase();
        }
      } catch {
        // Abaikan jika tidak ada model di CD
      }
    }
  }

  const extractedFiles = [];
  const pendingWrites = [];

  const unzipper = new Unzip((entry) => {
    const cleanPath = normalizePath(entry.name);
    if (isIgnoredArchiveEntry(cleanPath)) return;

    const baseName = cleanPath.split('/').pop() || cleanPath;
    const ext = getExtension(baseName);

    if (targetLodRelativePath && MODEL_EXTENSIONS.has(ext) && cleanPath.toLowerCase() !== targetLodRelativePath) {
      return;
    }

    const chunks = [];
    const donePromise = new Promise((resolve, reject) => {
      entry.ondata = (err, chunk, final) => {
        if (err) {
          reject(err);
          return;
        }
        if (chunk && chunk.byteLength > 0) {
          chunks.push(chunk);
        }
        if (final) {
          try {
            const file = new File(chunks, baseName, { type: 'application/octet-stream' });
            file._relativePath = cleanPath;
            extractedFiles.push(file);
            chunks.length = 0;
            resolve();
          } catch (allocErr) {
            reject(allocErr);
          }
        }
      };
    });

    pendingWrites.push(donePromise);
    entry.start();
  });

  unzipper.register(UnzipPassThrough);
  unzipper.register(UnzipInflate);

  const CHUNK_SIZE = 2 * 1024 * 1024;
  let offset = 0;
  while (offset < zipFile.size) {
    const end = Math.min(zipFile.size, offset + CHUNK_SIZE);
    const buf = await zipFile.slice(offset, end).arrayBuffer();
    const isLast = end >= zipFile.size;
    unzipper.push(new Uint8Array(buf), isLast);
    offset = end;

    const pct = Math.round((offset / Math.max(1, zipFile.size)) * 100);
    onProgress?.(pct);
    await yieldToMain();
  }

  await Promise.all(pendingWrites);
  return extractedFiles;
}

async function decompressGzipFile(gzFile, onProgress) {
  const relPath = getFileKey(gzFile);
  const strippedRel = relPath.replace(/\.gz$/i, '');
  const strippedName = gzFile.name.replace(/\.gz$/i, '') || 'model.glb';

  if (typeof DecompressionStream === 'function' && typeof gzFile.stream === 'function') {
    let loaded = 0;
    const total = Math.max(1, gzFile.size);
    const progressTracker = new TransformStream({
      transform(chunk, controller) {
        loaded += chunk.byteLength;
        onProgress?.(Math.min(100, Math.round((loaded / total) * 100)));
        controller.enqueue(chunk);
      },
    });

    const decompressedStream = gzFile
      .stream()
      .pipeThrough(progressTracker)
      .pipeThrough(new DecompressionStream('gzip'));

    const blob = await new Response(decompressedStream).blob();
    const file = new File([blob], strippedName, { type: 'application/octet-stream' });
    file._relativePath = strippedRel;
    return file;
  }

  const chunks = [];
  const gunzip = new Gunzip((chunk) => {
    if (chunk && chunk.byteLength > 0) chunks.push(chunk);
  });

  const CHUNK_SIZE = 2 * 1024 * 1024;
  let offset = 0;
  while (offset < gzFile.size) {
    const end = Math.min(gzFile.size, offset + CHUNK_SIZE);
    const buf = await gzFile.slice(offset, end).arrayBuffer();
    gunzip.push(new Uint8Array(buf), end >= gzFile.size);
    offset = end;
    onProgress?.(Math.round((offset / Math.max(1, gzFile.size)) * 100));
    await yieldToMain();
  }

  const file = new File(chunks, strippedName, { type: 'application/octet-stream' });
  file._relativePath = strippedRel;
  return file;
}

async function unpackCompressedFiles(rawFiles, targetTier, settings, onProgress) {
  const inputList = Array.from(rawFiles || []);
  const hasCompressed = inputList.some((f) => {
    const ext = getExtension(f.name);
    return ext === 'zip' || ext === 'gz';
  });

  if (!hasCompressed) return inputList;

  const gzModelStubs = [];
  const otherFiles = [];
  for (const f of inputList) {
    if (getExtension(f.name) === 'gz') {
      const innerName = f.name.replace(/\.gz$/i, '');
      if (MODEL_EXTENSIONS.has(getExtension(innerName))) {
        gzModelStubs.push({
          name: innerName,
          _relativePath: getFileKey(f).replace(/\.gz$/i, ''),
          size: f.size,
          _sourceGz: f,
        });
        continue;
      }
    }
    otherFiles.push(f);
  }

  let selectedGzFiles = gzModelStubs.map((s) => s._sourceGz);
  if (gzModelStubs.length > 1) {
    try {
      const picked = selectModelFromFiles(gzModelStubs, targetTier, settings);
      if (picked.hasLodVariants && picked.primaryFile?._sourceGz) {
        selectedGzFiles = [picked.primaryFile._sourceGz];
      }
    } catch {
      // tetap ekstrak semua jika gagal deteksi LOD
    }
  }

  const queue = [...otherFiles, ...selectedGzFiles];
  const outputFiles = [];

  for (let i = 0; i < queue.length; i++) {
    const file = queue[i];
    const ext = getExtension(file.name);

    if (ext === 'zip') {
      onProgress?.(3, 'Mengekstrak arsip ZIP...', file.name);
      const extracted = await extractZipFile(file, targetTier, settings, (pct) => {
        onProgress?.(3 + Math.round(pct * 0.2), 'Mengekstrak arsip ZIP...', `${file.name} (${pct}%)`);
      });
      for (const item of extracted) {
        if (getExtension(item.name) === 'gz') {
          const unpacked = await decompressGzipFile(item);
          outputFiles.push(unpacked);
        } else {
          outputFiles.push(item);
        }
      }
    } else if (ext === 'gz') {
      onProgress?.(4, 'Mendekompresi file GZIP...', file.name);
      const unpacked = await decompressGzipFile(file, (pct) => {
        onProgress?.(4 + Math.round(pct * 0.19), 'Mendekompresi file GZIP...', `${file.name} (${pct}%)`);
      });
      outputFiles.push(unpacked);
    } else {
      outputFiles.push(file);
    }
  }

  return outputFiles;
}

/**
 * Parser OBJ streaming di Web Worker berbasis potongan biner (4 MB/chunk).
 * Menghindari batas panjang String V8 (512 MB) sehingga file OBJ hingga 1 GB+ tetap berhasil dimuat.
 */
async function parseObjStreamingInWorker(objFile, includeUvs, includeNormals, onProgress) {
  const workerCode = `
    const SLAB_SHIFT = 18; // 262,144 elemen per slab
    const SLAB_MASK = (1 << SLAB_SHIFT) - 1;
    const SLAB_CAP = 1 << SLAB_SHIFT;
    const CHUNK_TRIS = 131072; // 128k tris per mesh chunk (~4.7 MB Float32Array)

    function createPool(stride) {
      return { stride, slabs: [], count: 0 };
    }
    function pushVec2(pool, x, y) {
      const idx = pool.count++;
      const s = idx >>> SLAB_SHIFT;
      const o = (idx & SLAB_MASK) * 2;
      let slab = pool.slabs[s];
      if (!slab) {
        slab = new Float32Array(SLAB_CAP * 2);
        pool.slabs[s] = slab;
      }
      slab[o] = Number.isFinite(x) ? x : 0;
      slab[o + 1] = Number.isFinite(y) ? y : 0;
    }
    function pushVec3(pool, x, y, z) {
      const idx = pool.count++;
      const s = idx >>> SLAB_SHIFT;
      const o = (idx & SLAB_MASK) * 3;
      let slab = pool.slabs[s];
      if (!slab) {
        slab = new Float32Array(SLAB_CAP * 3);
        pool.slabs[s] = slab;
      }
      slab[o] = Number.isFinite(x) ? x : 0;
      slab[o + 1] = Number.isFinite(y) ? y : 0;
      slab[o + 2] = Number.isFinite(z) ? z : 0;
    }

    function readFloat(bytes, state) {
      const len = state.end;
      let i = state.pos;
      while (i < len && bytes[i] <= 32) i++;
      if (i >= len) { state.pos = i; return NaN; }

      let sign = 1;
      if (bytes[i] === 45) { sign = -1; i++; }
      else if (bytes[i] === 43) { i++; }

      let val = 0;
      let hasDigit = false;
      while (i < len) {
        const c = bytes[i];
        if (c >= 48 && c <= 57) {
          val = val * 10 + (c - 48);
          hasDigit = true;
          i++;
        } else break;
      }
      if (i < len && bytes[i] === 46) {
        i++;
        let div = 1;
        while (i < len) {
          const c = bytes[i];
          if (c >= 48 && c <= 57) {
            div *= 10;
            val += (c - 48) / div;
            hasDigit = true;
            i++;
          } else break;
        }
      }
      if (!hasDigit) {
        while (i < len && bytes[i] > 32) i++;
        state.pos = i;
        return NaN;
      }
      if (i < len && (bytes[i] === 101 || bytes[i] === 69)) {
        i++;
        let expSign = 1;
        if (i < len && bytes[i] === 45) { expSign = -1; i++; }
        else if (i < len && bytes[i] === 43) { i++; }
        let exp = 0;
        while (i < len) {
          const c = bytes[i];
          if (c >= 48 && c <= 57) {
            exp = exp * 10 + (c - 48);
            i++;
          } else break;
        }
        if (exp !== 0) val *= Math.pow(10, expSign * exp);
      }
      state.pos = i;
      return sign * val;
    }

    function readFaceVertex(bytes, state, vCount, vtCount, vnCount, outArr, outIdx) {
      const len = state.end;
      let i = state.pos;
      while (i < len && bytes[i] <= 32) i++;
      if (i >= len) { state.pos = i; return false; }

      const readInt = () => {
        let sign = 1;
        if (i < len && bytes[i] === 45) { sign = -1; i++; }
        else if (i < len && bytes[i] === 43) { i++; }
        let num = 0;
        let ok = false;
        while (i < len) {
          const c = bytes[i];
          if (c >= 48 && c <= 57) {
            num = num * 10 + (c - 48);
            ok = true;
            i++;
          } else break;
        }
        return ok ? sign * num : 0;
      };

      const rawV = readInt();
      let rawVt = 0;
      let rawVn = 0;
      if (i < len && bytes[i] === 47) {
        i++;
        if (i < len && bytes[i] !== 47 && bytes[i] > 32) {
          rawVt = readInt();
        }
        if (i < len && bytes[i] === 47) {
          i++;
          if (i < len && bytes[i] > 32) {
            rawVn = readInt();
          }
        }
      }
      while (i < len && bytes[i] > 32) i++;
      state.pos = i;

      if (rawV === 0) return false;
      const vi = rawV > 0 ? rawV - 1 : vCount + rawV;
      if (vi < 0 || vi >= vCount) return false;

      let vti = -1;
      if (rawVt !== 0) {
        vti = rawVt > 0 ? rawVt - 1 : vtCount + rawVt;
        if (vti < 0 || vti >= vtCount) vti = -1;
      }

      let vni = -1;
      if (rawVn !== 0) {
        vni = rawVn > 0 ? rawVn - 1 : vnCount + rawVn;
        if (vni < 0 || vni >= vnCount) vni = -1;
      }

      outArr[outIdx] = vi;
      outArr[outIdx + 1] = vti;
      outArr[outIdx + 2] = vni;
      return true;
    }

    self.onmessage = async (e) => {
      const { file, includeUvs, includeNormals } = e.data;
      try {
        const vPool = createPool(3);
        const vtPool = createPool(2);
        const vnPool = createPool(3);

        const buckets = new Map();
        const getBucket = (matName) => {
          let b = buckets.get(matName);
          if (!b) {
            b = {
              materialName: matName,
              chunks: [],
              cur: null,
            };
            buckets.set(matName, b);
          }
          return b;
        };

        const ensureChunk = (bucket, needNorm, needUv) => {
          let c = bucket.cur;
          if (!c || c.triCount >= CHUNK_TRIS || c.hasNorm !== needNorm || c.hasUv !== needUv) {
            c = {
              pos: new Float32Array(CHUNK_TRIS * 9),
              norm: needNorm ? new Float32Array(CHUNK_TRIS * 9) : null,
              uv: needUv ? new Float32Array(CHUNK_TRIS * 6) : null,
              triCount: 0,
              hasNorm: needNorm,
              hasUv: needUv,
            };
            bucket.chunks.push(c);
            bucket.cur = c;
          }
          return c;
        };

        let activeBucket = getBucket('');
        const textDecoder = new TextDecoder('utf-8');
        const state = { pos: 0, end: 0 };
        const faceVerts = new Int32Array(192); // maks 64 vertex per poligon
        let totalTriangles = 0;

        const READ_SIZE = 4 * 1024 * 1024;
        let offset = 0;
        let leftover = null;
        let lastReportTime = 0;

        const emitTri = (v0, vt0, vn0, v1, vt1, vn1, v2, vt2, vn2) => {
          const hasN = includeNormals && vn0 >= 0 && vn1 >= 0 && vn2 >= 0;
          const hasU = includeUvs && vt0 >= 0 && vt1 >= 0 && vt2 >= 0;
          const c = ensureChunk(activeBucket, hasN, hasU);
          const pOff = c.triCount * 9;

          const s0 = vPool.slabs[v0 >>> SLAB_SHIFT];
          const o0 = (v0 & SLAB_MASK) * 3;
          const s1 = vPool.slabs[v1 >>> SLAB_SHIFT];
          const o1 = (v1 & SLAB_MASK) * 3;
          const s2 = vPool.slabs[v2 >>> SLAB_SHIFT];
          const o2 = (v2 & SLAB_MASK) * 3;

          c.pos[pOff] = s0[o0]; c.pos[pOff + 1] = s0[o0 + 1]; c.pos[pOff + 2] = s0[o0 + 2];
          c.pos[pOff + 3] = s1[o1]; c.pos[pOff + 4] = s1[o1 + 1]; c.pos[pOff + 5] = s1[o1 + 2];
          c.pos[pOff + 6] = s2[o2]; c.pos[pOff + 7] = s2[o2 + 1]; c.pos[pOff + 8] = s2[o2 + 2];

          if (hasN && c.norm) {
            const ns0 = vnPool.slabs[vn0 >>> SLAB_SHIFT];
            const no0 = (vn0 & SLAB_MASK) * 3;
            const ns1 = vnPool.slabs[vn1 >>> SLAB_SHIFT];
            const no1 = (vn1 & SLAB_MASK) * 3;
            const ns2 = vnPool.slabs[vn2 >>> SLAB_SHIFT];
            const no2 = (vn2 & SLAB_MASK) * 3;

            c.norm[pOff] = ns0[no0]; c.norm[pOff + 1] = ns0[no0 + 1]; c.norm[pOff + 2] = ns0[no0 + 2];
            c.norm[pOff + 3] = ns1[no1]; c.norm[pOff + 4] = ns1[no1 + 1]; c.norm[pOff + 5] = ns1[no1 + 2];
            c.norm[pOff + 6] = ns2[no2]; c.norm[pOff + 7] = ns2[no2 + 1]; c.norm[pOff + 8] = ns2[no2 + 2];
          }

          if (hasU && c.uv) {
            const uOff = c.triCount * 6;
            const us0 = vtPool.slabs[vt0 >>> SLAB_SHIFT];
            const uo0 = (vt0 & SLAB_MASK) * 2;
            const us1 = vtPool.slabs[vt1 >>> SLAB_SHIFT];
            const uo1 = (vt1 & SLAB_MASK) * 2;
            const us2 = vtPool.slabs[vt2 >>> SLAB_SHIFT];
            const uo2 = (vt2 & SLAB_MASK) * 2;

            c.uv[uOff] = us0[uo0]; c.uv[uOff + 1] = us0[uo0 + 1];
            c.uv[uOff + 2] = us1[uo1]; c.uv[uOff + 3] = us1[uo1 + 1];
            c.uv[uOff + 4] = us2[uo2]; c.uv[uOff + 5] = us2[uo2 + 1];
          }

          c.triCount++;
          totalTriangles++;
        };

        const processLine = (bytes, start, end) => {
          while (start < end && bytes[start] <= 32) start++;
          while (end > start && bytes[end - 1] <= 32) end--;
          if (start >= end || bytes[start] === 35) return; // kosong atau '#'

          const b0 = bytes[start];
          const b1 = start + 1 < end ? bytes[start + 1] : 0;

          if (b0 === 118) { // 'v'
            if (b1 <= 32) {
              state.pos = start + 2;
              state.end = end;
              const x = readFloat(bytes, state);
              const y = readFloat(bytes, state);
              const z = readFloat(bytes, state);
              pushVec3(vPool, x, y, z);
              return;
            }
            if (b1 === 116 && start + 2 < end && bytes[start + 2] <= 32) { // 'vt '
              state.pos = start + 3;
              state.end = end;
              const u = readFloat(bytes, state);
              const v = readFloat(bytes, state);
              pushVec2(vtPool, u, v);
              return;
            }
            if (b1 === 110 && start + 2 < end && bytes[start + 2] <= 32) { // 'vn '
              state.pos = start + 3;
              state.end = end;
              const nx = readFloat(bytes, state);
              const ny = readFloat(bytes, state);
              const nz = readFloat(bytes, state);
              pushVec3(vnPool, nx, ny, nz);
              return;
            }
          } else if (b0 === 102 && b1 <= 32) { // 'f '
            state.pos = start + 2;
            state.end = end;
            let vertCount = 0;
            while (state.pos < end && vertCount < 64) {
              if (readFaceVertex(bytes, state, vPool.count, vtPool.count, vnPool.count, faceVerts, vertCount * 3)) {
                vertCount++;
              } else {
                break;
              }
            }
            if (vertCount >= 3) {
              const v0 = faceVerts[0], vt0 = faceVerts[1], vn0 = faceVerts[2];
              for (let k = 1; k < vertCount - 1; k++) {
                const i1 = k * 3;
                const i2 = (k + 1) * 3;
                emitTri(v0, vt0, vn0, faceVerts[i1], faceVerts[i1 + 1], faceVerts[i1 + 2], faceVerts[i2], faceVerts[i2 + 1], faceVerts[i2 + 2]);
              }
            }
            return;
          } else if (
            b0 === 117 && end - start > 7 &&
            bytes[start + 1] === 115 && bytes[start + 2] === 101 &&
            bytes[start + 3] === 109 && bytes[start + 4] === 116 &&
            bytes[start + 5] === 108 && bytes[start + 6] <= 32
          ) { // 'usemtl '
            const matName = textDecoder.decode(bytes.subarray(start + 7, end)).trim();
            activeBucket = getBucket(matName);
          }
        };

        while (offset < file.size) {
          const end = Math.min(file.size, offset + READ_SIZE);
          const buf = await file.slice(offset, end).arrayBuffer();
          const raw = new Uint8Array(buf);
          let bytes = raw;

          if (leftover && leftover.byteLength > 0) {
            bytes = new Uint8Array(leftover.byteLength + raw.byteLength);
            bytes.set(leftover, 0);
            bytes.set(raw, leftover.byteLength);
            leftover = null;
          }

          let lineStart = 0;
          const totalLen = bytes.byteLength;
          for (let i = 0; i < totalLen; i++) {
            if (bytes[i] === 10) { // '\\n'
              processLine(bytes, lineStart, i);
              lineStart = i + 1;
            }
          }

          if (lineStart < totalLen) {
            if (end >= file.size) {
              processLine(bytes, lineStart, totalLen);
            } else {
              leftover = bytes.slice(lineStart);
            }
          }

          offset = end;
          const now = Date.now();
          if (now - lastReportTime > 120 || offset >= file.size) {
            lastReportTime = now;
            self.postMessage({
              type: 'progress',
              loaded: offset,
              total: file.size,
              triangles: totalTriangles,
            });
          }
        }

        // Bebaskan pool input sebelum menyusun hasil transfer
        vPool.slabs.length = 0;
        vtPool.slabs.length = 0;
        vnPool.slabs.length = 0;

        const transferables = [];
        const resultBuckets = [];
        for (const bucket of buckets.values()) {
          const outChunks = [];
          for (const c of bucket.chunks) {
            if (c.triCount === 0) continue;
            const pos = c.triCount === CHUNK_TRIS ? c.pos : c.pos.slice(0, c.triCount * 9);
            transferables.push(pos.buffer);
            let norm = null;
            if (c.hasNorm && c.norm) {
              norm = c.triCount === CHUNK_TRIS ? c.norm : c.norm.slice(0, c.triCount * 9);
              transferables.push(norm.buffer);
            }
            let uv = null;
            if (c.hasUv && c.uv) {
              uv = c.triCount === CHUNK_TRIS ? c.uv : c.uv.slice(0, c.triCount * 6);
              transferables.push(uv.buffer);
            }
            outChunks.push({ pos, norm, uv, triCount: c.triCount });
          }
          if (outChunks.length > 0) {
            resultBuckets.push({ materialName: bucket.materialName, chunks: outChunks });
          }
        }

        self.postMessage({ type: 'done', buckets: resultBuckets, totalTriangles }, transferables);
      } catch (err) {
        self.postMessage({ type: 'error', message: err?.message || String(err) });
      }
    };
  `;

  const workerBlob = new Blob([workerCode], { type: 'application/javascript' });
  const workerUrl = URL.createObjectURL(workerBlob);
  const worker = new Worker(workerUrl);

  try {
    return await new Promise((resolve, reject) => {
      worker.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === 'progress') {
          const pct = Math.min(66, 28 + Math.round((msg.loaded / Math.max(1, msg.total)) * 38));
          const mbLoaded = (msg.loaded / (1024 * 1024)).toFixed(0);
          const mbTotal = (msg.total / (1024 * 1024)).toFixed(0);
          onProgress?.(pct, 'Membaca geometri OBJ...', `${mbLoaded} / ${mbTotal} MB`);
        } else if (msg.type === 'done') {
          resolve(msg);
        } else if (msg.type === 'error') {
          reject(new Error(msg.message || 'Gagal memparse file OBJ.'));
        }
      };
      worker.onerror = (err) => {
        reject(new Error(err?.message || 'Worker OBJ gagal dijalankan.'));
      };
      worker.postMessage({ file: objFile, includeUvs, includeNormals });
    });
  } finally {
    worker.terminate();
    URL.revokeObjectURL(workerUrl);
  }
}

/**
 * Web Worker ringan untuk membaca header GLB / STL biner tanpa memuat ratusan MB ke heap utama.
 */
async function inspectFileInWorker(file) {
  const ext = getExtension(file.name);
  if (ext !== 'glb' && ext !== 'stl') {
    return { ext, size: file.size };
  }

  const workerCode = `
    self.onmessage = async (e) => {
      const { file, ext } = e.data;
      try {
        if (ext === 'glb' && file.size >= 20) {
          const headerBuf = await file.slice(0, 20).arrayBuffer();
          const dv = new DataView(headerBuf);
          const magic = dv.getUint32(0, true);
          const version = dv.getUint32(4, true);
          const chunkLen = dv.getUint32(12, true);
          const chunkType = dv.getUint32(16, true);
          if (magic !== 0x46546C67 || chunkType !== 0x4E4F534A) {
            self.postMessage({ ext, valid: false });
            return;
          }
          const safeLen = Math.min(chunkLen, 8 * 1024 * 1024);
          const jsonBuf = await file.slice(20, 20 + safeLen).arrayBuffer();
          const jsonText = new TextDecoder().decode(jsonBuf);
          const gltfJson = JSON.parse(jsonText);
          self.postMessage({
            ext,
            valid: true,
            version,
            meshes: gltfJson.meshes?.length || 0,
            materials: gltfJson.materials?.length || 0,
            images: gltfJson.images?.length || 0,
            animations: gltfJson.animations?.length || 0,
            extensionsUsed: gltfJson.extensionsUsed || [],
          });
          return;
        }
        if (ext === 'stl' && file.size >= 84) {
          const buf = await file.slice(80, 84).arrayBuffer();
          const triCount = new DataView(buf).getUint32(0, true);
          const expectedBinarySize = 84 + triCount * 50;
          self.postMessage({
            ext,
            valid: true,
            isBinary: Math.abs(expectedBinarySize - file.size) <= 4,
            triangles: Math.abs(expectedBinarySize - file.size) <= 4 ? triCount : null,
          });
          return;
        }
        self.postMessage({ ext, valid: true });
      } catch (err) {
        self.postMessage({ ext, valid: true, warning: err?.message });
      }
    };
  `;

  const workerBlob = new Blob([workerCode], { type: 'application/javascript' });
  const workerUrl = URL.createObjectURL(workerBlob);
  const worker = new Worker(workerUrl);

  try {
    return await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ext, size: file.size }), 2500);
      worker.onmessage = (ev) => {
        clearTimeout(timer);
        resolve(ev.data || { ext, size: file.size });
      };
      worker.onerror = () => {
        clearTimeout(timer);
        resolve({ ext, size: file.size });
      };
      worker.postMessage({ file, ext });
    });
  } finally {
    worker.terminate();
    URL.revokeObjectURL(workerUrl);
  }
}

export function selectModelFromFiles(files, targetTier, settings) {
  const fileList = Array.from(files || []);
  const modelFiles = fileList.filter((f) => MODEL_EXTENSIONS.has(getExtension(f.name)));
  if (modelFiles.length === 0) {
    throw new Error('Tidak ditemukan file model 3D yang didukung (.glb, .gltf, .obj, .fbx, .stl, .ply, .dae, .3mf, .zip, .gz).');
  }

  const suffixes = settings.lodSuffixes || {
    low: ['_low', '-low'],
    mid: ['_med', '_mid', '_medium', '-med', '-mid', '-medium'],
    high: ['_high', '-high'],
  };

  const lodEntries = new Map();
  for (const f of modelFiles) {
    const stem = stripExtension(f.name).toLowerCase();
    for (const tier of ['low', 'mid', 'high']) {
      if (suffixes[tier]?.some((s) => stem.endsWith(s))) {
        if (!lodEntries.has(tier)) lodEntries.set(tier, f);
      }
    }
  }

  let primaryFile = null;
  let matchedLodTier = null;
  const hasLodVariants = lodEntries.size >= 2 || (lodEntries.size === 1 && modelFiles.length > 1);

  if (lodEntries.size > 0) {
    const priorityMap = {
      low: ['low', 'mid', 'high'],
      mid: ['mid', 'low', 'high'],
      high: ['high', 'mid', 'low'],
    };
    const order = priorityMap[targetTier] || ['mid', 'low', 'high'];
    for (const tier of order) {
      if (lodEntries.has(tier)) {
        primaryFile = lodEntries.get(tier);
        matchedLodTier = tier;
        break;
      }
    }
  }

  if (!primaryFile) {
    const priorityExt = ['glb', 'gltf', 'fbx', 'obj', 'dae', '3mf', 'ply', 'stl'];
    modelFiles.sort((a, b) => {
      const ia = priorityExt.indexOf(getExtension(a.name));
      const ib = priorityExt.indexOf(getExtension(b.name));
      if (ia !== ib) return ia - ib;
      return b.size - a.size;
    });
    primaryFile = modelFiles[0];
  }

  return {
    primaryFile,
    allFiles: fileList,
    hasLodVariants,
    matchedLodTier,
    availableLods: Array.from(lodEntries.keys()),
  };
}

function createBlobRegistry(files) {
  const pathToUrl = new Map();
  const nameToUrl = new Map();
  const createdUrls = [];

  for (const file of files) {
    const url = URL.createObjectURL(file);
    createdUrls.push(url);
    const rel = getFileKey(file);
    pathToUrl.set(rel.toLowerCase(), url);
    nameToUrl.set(file.name.toLowerCase(), url);
  }

  const resolveUrl = (requestedUrl) => {
    if (!requestedUrl || requestedUrl.startsWith('data:')) return requestedUrl;
    if (requestedUrl.startsWith('blob:')) {
      const lastSlash = requestedUrl.lastIndexOf('/');
      const tail = lastSlash >= 0 ? requestedUrl.slice(lastSlash + 1) : '';
      let decodedTail = tail;
      try {
        decodedTail = decodeURIComponent(tail);
      } catch {
        // ignore
      }
      if (nameToUrl.has(decodedTail.toLowerCase())) {
        return nameToUrl.get(decodedTail.toLowerCase());
      }
      return requestedUrl;
    }

    let clean = requestedUrl.split('?')[0].split('#')[0];
    try {
      clean = decodeURIComponent(clean);
    } catch {
      // ignore
    }
    const normalized = normalizePath(clean).toLowerCase();
    if (pathToUrl.has(normalized)) return pathToUrl.get(normalized);

    for (const [key, blobUrl] of pathToUrl.entries()) {
      if (key.endsWith(`/${normalized}`) || normalized.endsWith(`/${key}`)) {
        return blobUrl;
      }
    }

    const base = normalized.split('/').pop();
    if (base && nameToUrl.has(base)) {
      return nameToUrl.get(base);
    }

    return requestedUrl;
  };

  const revokeAll = () => {
    for (const url of createdUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    createdUrls.length = 0;
  };

  return { resolveUrl, pathToUrl, nameToUrl, revokeAll };
}

async function loadMeshoptSimplifier() {
  if (meshoptAttempted) return cachedMeshoptSimplifier;
  meshoptAttempted = true;
  try {
    const mod = await import(MESHOPT_SIMPLIFIER_URL);
    if (mod?.MeshoptSimplifier) {
      await mod.MeshoptSimplifier.ready;
      cachedMeshoptSimplifier = mod.MeshoptSimplifier;
    }
  } catch {
    cachedMeshoptSimplifier = null;
  }
  return cachedMeshoptSimplifier;
}

export function countTriangles(object) {
  let triangles = 0;
  object.traverse((child) => {
    if (child.isInstancedMesh && child.geometry) {
      const geo = child.geometry;
      const perInstance = geo.index ? geo.index.count / 3 : (geo.attributes.position?.count || 0) / 3;
      triangles += Math.round(perInstance * child.count);
    } else if (child.isMesh && child.geometry) {
      const geo = child.geometry;
      const count = geo.index ? geo.index.count / 3 : (geo.attributes.position?.count || 0) / 3;
      triangles += Math.round(count);
    }
  });
  return triangles;
}

export function disposeObject3D(root) {
  if (!root) return;
  const geometries = new Set();
  const materials = new Set();
  const textures = new Set();

  root.traverse((obj) => {
    if (obj.geometry) geometries.add(obj.geometry);
    if (obj.material) {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat) continue;
        materials.add(mat);
        for (const val of Object.values(mat)) {
          if (val && val.isTexture) textures.add(val);
        }
      }
    }
  });

  geometries.forEach((g) => g.dispose());
  textures.forEach((t) => t.dispose());
  materials.forEach((m) => m.dispose());
}

async function downscaleTextures(root, maxTextureSize, renderer, onProgress) {
  if (!maxTextureSize || maxTextureSize >= 4096) return;

  const textureSet = new Set();
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!mat) continue;
      for (const key of Object.keys(mat)) {
        const val = mat[key];
        if (val && val.isTexture && !val.isCompressedTexture && !val.isDataTexture && val.image) {
          textureSet.add(val);
        }
      }
    }
  });

  const textures = Array.from(textureSet);
  if (textures.length === 0) return;

  const replacementMap = new Map();
  const maxAniso = Math.min(4, renderer?.capabilities?.getMaxAnisotropy?.() || 1);

  for (let i = 0; i < textures.length; i++) {
    const tex = textures[i];
    const img = tex.image;
    const w = img?.naturalWidth || img?.videoWidth || img?.width || 0;
    const h = img?.naturalHeight || img?.videoHeight || img?.height || 0;

    if (w > maxTextureSize || h > maxTextureSize) {
      const scale = Math.min(maxTextureSize / w, maxTextureSize / h);
      const nw = Math.max(1, Math.round(w * scale));
      const nh = Math.max(1, Math.round(h * scale));

      try {
        const canvas = document.createElement('canvas');
        canvas.width = nw;
        canvas.height = nh;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, nw, nh);
          const nextTex = new THREE.CanvasTexture(canvas);
          nextTex.colorSpace = tex.colorSpace;
          nextTex.wrapS = tex.wrapS;
          nextTex.wrapT = tex.wrapT;
          nextTex.repeat.copy(tex.repeat);
          nextTex.offset.copy(tex.offset);
          nextTex.center.copy(tex.center);
          nextTex.rotation = tex.rotation;
          nextTex.flipY = tex.flipY;
          nextTex.anisotropy = maxAniso;
          nextTex.needsUpdate = true;
          replacementMap.set(tex, nextTex);
        }
      } catch {
        // Ignore unreadable image bitmaps
      }
    }

    if (i % 4 === 3) {
      onProgress?.(Math.round(((i + 1) / textures.length) * 100));
      await yieldToMain();
    }
  }

  if (replacementMap.size > 0) {
    root.traverse((obj) => {
      if (!obj.isMesh || !obj.material) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat) continue;
        for (const key of Object.keys(mat)) {
          const val = mat[key];
          if (val && replacementMap.has(val)) {
            mat[key] = replacementMap.get(val);
            mat.needsUpdate = true;
          }
        }
      }
    });
    for (const oldTex of replacementMap.keys()) {
      oldTex.dispose();
    }
  }
}

async function simplifyHeavyMeshes(root, preset, onProgress) {
  const currentTris = countTriangles(root);
  if (preset.simplifyRatio >= 0.99 && currentTris <= preset.maxTriangles) return;

  const targetRatio =
    currentTris > preset.maxTriangles
      ? Math.min(preset.simplifyRatio, preset.maxTriangles / Math.max(1, currentTris))
      : preset.simplifyRatio;

  if (targetRatio >= 0.96) return;

  const simplifier = await loadMeshoptSimplifier();
  if (!simplifier) return;

  const candidates = [];
  root.traverse((obj) => {
    if (!obj.isMesh || obj.isInstancedMesh || obj.isSkinnedMesh || !obj.geometry) return;
    if (obj.geometry.morphAttributes?.position?.length) return;
    const pos = obj.geometry.attributes.position;
    if (!pos) return;
    const triCount = obj.geometry.index ? obj.geometry.index.count / 3 : pos.count / 3;
    if (triCount > 1500) {
      candidates.push(obj);
    }
  });

  if (candidates.length === 0) return;

  for (let i = 0; i < candidates.length; i++) {
    const mesh = candidates[i];
    let geo = mesh.geometry;

    try {
      // Batasi mergeVertices hanya untuk mesh <= 450k vertex agar tidak kehabisan RAM
      if (!geo.index && geo.attributes.position.count <= 450000) {
        const welded = mergeVertices(geo, 1e-4);
        if (welded?.index) {
          geo.dispose();
          geo = welded;
          mesh.geometry = geo;
        }
      }

      if (geo.index) {
        const idxArray = geo.index.array instanceof Uint32Array ? geo.index.array : new Uint32Array(geo.index.array);
        const posAttr = geo.attributes.position;
        const posArray =
          posAttr.array instanceof Float32Array ? posAttr.array : new Float32Array(posAttr.array);

        const rawTarget = Math.floor((idxArray.length / 3) * targetRatio) * 3;
        const targetIndexCount = Math.max(36, Math.min(idxArray.length, rawTarget));

        if (targetIndexCount < idxArray.length) {
          const [simplifiedIndices] = simplifier.simplify(
            idxArray,
            posArray,
            posAttr.itemSize,
            targetIndexCount,
            0.03
          );
          if (simplifiedIndices && simplifiedIndices.length >= 12) {
            geo.setIndex(new THREE.BufferAttribute(simplifiedIndices, 1));
            geo.computeBoundingBox();
            geo.computeBoundingSphere();
          }
        }
      }
    } catch {
      // Keep original geometry if simplification fails
    }

    if (i % 4 === 3 || i === candidates.length - 1) {
      onProgress?.(Math.round(((i + 1) / candidates.length) * 100));
      await yieldToMain();
    }
  }
}

function getGeometrySignature(geo) {
  if (!geo.boundingBox) geo.computeBoundingBox();
  const bb = geo.boundingBox;
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  bb.getSize(size);
  bb.getCenter(center);

  const pos = geo.attributes.position;
  const vCount = pos ? pos.count : 0;
  const iCount = geo.index ? geo.index.count : 0;
  const p0 = pos && vCount > 0 ? `${pos.getX(0).toFixed(2)},${pos.getY(0).toFixed(2)},${pos.getZ(0).toFixed(2)}` : '0';

  return `${vCount}_${iCount}_${size.x.toFixed(2)}x${size.y.toFixed(2)}x${size.z.toFixed(2)}_${center.x.toFixed(2)}_${p0}`;
}

async function applyInstancingAndMerge(root, preset, hasAnimations) {
  if (hasAnimations) return;

  let hasSkinned = false;
  root.traverse((obj) => {
    if (obj.isSkinnedMesh) hasSkinned = true;
  });
  if (hasSkinned) return;

  root.updateMatrixWorld(true);
  const rootInverse = root.matrixWorld.clone().invert();

  if (preset.enableInstancing) {
    const groups = new Map();
    const allMeshes = [];
    root.traverse((obj) => {
      if (obj.isMesh && !obj.isInstancedMesh && obj.geometry && !Array.isArray(obj.material) && obj.material) {
        allMeshes.push(obj);
      }
    });

    for (const mesh of allMeshes) {
      const sig = `${mesh.material.uuid}::${getGeometrySignature(mesh.geometry)}`;
      if (!groups.has(sig)) groups.set(sig, []);
      groups.get(sig).push(mesh);
    }

    const minInstances = preset.minInstancesForInstancing || 4;
    const instanceContainer = new THREE.Group();
    instanceContainer.name = 'OptimizedInstances';

    for (const meshes of groups.values()) {
      if (meshes.length < minInstances) continue;

      const canonicalGeo = meshes[0].geometry;
      const material = meshes[0].material;
      const instanced = new THREE.InstancedMesh(canonicalGeo, material, meshes.length);
      instanced.castShadow = false;
      instanced.receiveShadow = false;

      const localMat = new THREE.Matrix4();
      for (let i = 0; i < meshes.length; i++) {
        localMat.multiplyMatrices(rootInverse, meshes[i].matrixWorld);
        instanced.setMatrixAt(i, localMat);
      }
      instanced.instanceMatrix.needsUpdate = true;
      instanced.computeBoundingSphere();
      instanceContainer.add(instanced);

      for (let i = 0; i < meshes.length; i++) {
        const m = meshes[i];
        m.parent?.remove(m);
        if (i > 0 && m.geometry !== canonicalGeo) {
          m.geometry.dispose();
        }
      }
    }

    if (instanceContainer.children.length > 0) {
      root.add(instanceContainer);
    }
    await yieldToMain();
  }

  if (preset.enableMerge) {
    root.updateMatrixWorld(true);
    const mergeBuckets = new Map();

    root.traverse((obj) => {
      if (!obj.isMesh || obj.isInstancedMesh || !obj.geometry || Array.isArray(obj.material) || !obj.material) return;
      const attrKeys = Object.keys(obj.geometry.attributes).sort().join(',');
      const hasIdx = obj.geometry.index ? 'I' : 'N';
      const bucketKey = `${obj.material.uuid}::${attrKeys}::${hasIdx}`;
      if (!mergeBuckets.has(bucketKey)) mergeBuckets.set(bucketKey, []);
      mergeBuckets.get(bucketKey).push(obj);
    });

    const mergeContainer = new THREE.Group();
    mergeContainer.name = 'OptimizedMerged';
    const MAX_VERTS_PER_CHUNK = 120000;

    for (const meshes of mergeBuckets.values()) {
      if (meshes.length < 2) continue;

      const material = meshes[0].material;
      let chunkGeos = [];
      let chunkVerts = 0;
      const mergedSources = [];

      const flushChunk = () => {
        if (chunkGeos.length < 2) {
          chunkGeos.forEach((g) => g.dispose());
          chunkGeos = [];
          chunkVerts = 0;
          return;
        }
        const merged = mergeGeometries(chunkGeos, false);
        chunkGeos.forEach((g) => g.dispose());
        chunkGeos = [];
        chunkVerts = 0;
        if (merged) {
          const mergedMesh = new THREE.Mesh(merged, material);
          mergedMesh.castShadow = false;
          mergedMesh.receiveShadow = false;
          mergeContainer.add(mergedMesh);
        }
      };

      for (const m of meshes) {
        const vCount = m.geometry.attributes.position?.count || 0;
        if (vCount > MAX_VERTS_PER_CHUNK) continue;

        const cloned = m.geometry.clone();
        const relMat = new THREE.Matrix4().multiplyMatrices(rootInverse, m.matrixWorld);
        cloned.applyMatrix4(relMat);

        if (chunkVerts + vCount > MAX_VERTS_PER_CHUNK && chunkGeos.length >= 2) {
          flushChunk();
        }
        chunkGeos.push(cloned);
        chunkVerts += vCount;
        mergedSources.push(m);
      }

      if (chunkGeos.length >= 2) {
        flushChunk();
        for (const m of mergedSources) {
          m.parent?.remove(m);
          m.geometry.dispose();
        }
      } else {
        chunkGeos.forEach((g) => g.dispose());
      }
    }

    if (mergeContainer.children.length > 0) {
      root.add(mergeContainer);
    }
  }
}

export async function loadAndOptimizeModel({
  files,
  targetTier,
  settings,
  deviceInfo,
  renderer,
  onProgress,
}) {
  THREE.Cache.enabled = false;
  const maxBytes = settings.limits?.maxFileSizeBytes || 1073741824;

  const rawFiles = Array.from(files || []);
  for (const f of rawFiles) {
    if (f.size > maxBytes) {
      throw new Error(`Ukuran file ${f.name} melebihi batas 1 GB.`);
    }
  }

  const unpackedFiles = await unpackCompressedFiles(rawFiles, targetTier, settings, onProgress);

  const selection = selectModelFromFiles(unpackedFiles, targetTier, settings);
  const { primaryFile, allFiles, hasLodVariants, matchedLodTier } = selection;

  if (primaryFile.size > maxBytes) {
    throw new Error('Ukuran file hasil dekompresi melebihi batas 1 GB.');
  }

  onProgress?.(25, 'Memeriksa file model...', primaryFile.name);
  const inspection = await inspectFileInWorker(primaryFile);

  const registry = createBlobRegistry(allFiles);
  const manager = new THREE.LoadingManager();
  manager.setURLModifier(registry.resolveUrl);

  const ext = getExtension(primaryFile.name);
  const primaryUrl = registry.resolveUrl(getFileKey(primaryFile)) || URL.createObjectURL(primaryFile);

  let loadedRoot = null;
  let animations = [];
  let dracoLoader = null;
  let ktx2Loader = null;

  try {
    const updateLoadProgress = (xhr) => {
      if (xhr && xhr.lengthComputable && xhr.total > 0) {
        const pct = Math.min(66, 28 + Math.round((xhr.loaded / xhr.total) * 38));
        onProgress?.(pct, 'Membaca file 3D...', primaryFile.name);
      }
    };

    if (ext === 'glb' || ext === 'gltf') {
      const gltfLoader = new GLTFLoader(manager);
      dracoLoader = new DRACOLoader();
      dracoLoader.setDecoderPath(DRACO_DECODER_URL);
      gltfLoader.setDRACOLoader(dracoLoader);

      if (renderer) {
        ktx2Loader = new KTX2Loader();
        ktx2Loader.setTranscoderPath(BASIS_TRANSCODER_URL);
        ktx2Loader.detectSupport(renderer);
        gltfLoader.setKTX2Loader(ktx2Loader);
      }

      gltfLoader.setMeshoptDecoder(MeshoptDecoder);

      onProgress?.(28, 'Memuat model GLTF/GLB...', primaryFile.name);
      const gltf = await new Promise((resolve, reject) => {
        gltfLoader.load(primaryUrl, resolve, updateLoadProgress, reject);
      });
      loadedRoot = gltf.scene || new THREE.Group();
      animations = gltf.animations || [];
    } else if (ext === 'obj') {
      let materialMap = {};
      const mtlFile = allFiles.find((f) => getExtension(f.name) === 'mtl');
      if (mtlFile) {
        onProgress?.(26, 'Memuat material MTL...', mtlFile.name);
        const mtlLoader = new MTLLoader(manager);
        const mtlUrl = registry.resolveUrl(getFileKey(mtlFile));
        const creator = await new Promise((resolve, reject) => {
          mtlLoader.load(mtlUrl, resolve, undefined, reject);
        });
        creator.preload();
        materialMap = creator.materials || {};
      }

      const includeUvs =
        Object.values(materialMap).some((m) => m && (m.map || m.normalMap || m.roughnessMap || m.specularMap)) ||
        allFiles.some((f) => /\.(png|jpe?g|webp|bmp|tga)$/i.test(f.name));

      const includeNormals = targetTier !== 'low';
      onProgress?.(28, 'Membaca geometri OBJ...', primaryFile.name);
      const parsed = await parseObjStreamingInWorker(primaryFile, includeUvs, includeNormals, onProgress);

      const defaultMat = new THREE.MeshStandardMaterial({
        color: 0xd1d5db,
        roughness: 0.62,
        metalness: 0.12,
        side: THREE.DoubleSide,
      });

      const group = new THREE.Group();
      for (const bucket of parsed.buckets) {
        let mat = bucket.materialName ? materialMap[bucket.materialName] : null;
        if (!mat) {
          mat = defaultMat;
        } else {
          mat.side = THREE.DoubleSide;
          if (mat.transparent && mat.opacity <= 0.001) {
            mat.transparent = false;
            mat.opacity = 1;
          }
        }

        for (const chunk of bucket.chunks) {
          const geo = new THREE.BufferGeometry();
          geo.setAttribute('position', new THREE.BufferAttribute(chunk.pos, 3));
          if (chunk.norm) {
            geo.setAttribute('normal', new THREE.BufferAttribute(chunk.norm, 3));
          } else if (chunk.triCount <= 300000) {
            geo.computeVertexNormals();
          }
          if (chunk.uv) {
            geo.setAttribute('uv', new THREE.BufferAttribute(chunk.uv, 2));
          }
          geo.computeBoundingBox();
          geo.computeBoundingSphere();
          group.add(new THREE.Mesh(geo, mat));
        }
      }
      loadedRoot = group;
    } else if (ext === 'fbx') {
      onProgress?.(30, 'Memuat model FBX...', primaryFile.name);
      const fbxLoader = new FBXLoader(manager);
      loadedRoot = await new Promise((resolve, reject) => {
        fbxLoader.load(primaryUrl, resolve, updateLoadProgress, reject);
      });
      animations = loadedRoot.animations || [];
    } else if (ext === 'stl') {
      onProgress?.(30, 'Memuat geometri STL...', primaryFile.name);
      const stlLoader = new STLLoader(manager);
      const geometry = await new Promise((resolve, reject) => {
        stlLoader.load(primaryUrl, resolve, updateLoadProgress, reject);
      });
      if (!geometry.attributes.normal) geometry.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({
        color: 0xd1d5db,
        roughness: 0.55,
        metalness: 0.15,
      });
      loadedRoot = new THREE.Group();
      loadedRoot.add(new THREE.Mesh(geometry, mat));
    } else if (ext === 'ply') {
      onProgress?.(30, 'Memuat geometri PLY...', primaryFile.name);
      const plyLoader = new PLYLoader(manager);
      const geometry = await new Promise((resolve, reject) => {
        plyLoader.load(primaryUrl, resolve, updateLoadProgress, reject);
      });
      if (!geometry.attributes.normal) geometry.computeVertexNormals();
      const hasColor = !!geometry.attributes.color;
      const mat = new THREE.MeshStandardMaterial({
        color: hasColor ? 0xffffff : 0xd1d5db,
        vertexColors: hasColor,
        roughness: 0.6,
        metalness: 0.1,
      });
      loadedRoot = new THREE.Group();
      loadedRoot.add(new THREE.Mesh(geometry, mat));
    } else if (ext === 'dae') {
      onProgress?.(30, 'Memuat model Collada...', primaryFile.name);
      const colladaLoader = new ColladaLoader(manager);
      const collada = await new Promise((resolve, reject) => {
        colladaLoader.load(primaryUrl, resolve, updateLoadProgress, reject);
      });
      loadedRoot = collada.scene || new THREE.Group();
    } else if (ext === '3mf') {
      onProgress?.(30, 'Memuat model 3MF...', primaryFile.name);
      const { ThreeMFLoader } = await import('three/addons/loaders/3MFLoader.js');
      const loader3mf = new ThreeMFLoader(manager);
      loadedRoot = await new Promise((resolve, reject) => {
        loader3mf.load(primaryUrl, resolve, updateLoadProgress, reject);
      });
    } else {
      throw new Error(`Format .${ext} tidak didukung.`);
    }
  } finally {
    registry.revokeAll();
    dracoLoader?.dispose();
    ktx2Loader?.dispose();
  }

  if (!loadedRoot || countTriangles(loadedRoot) === 0) {
    if (loadedRoot) disposeObject3D(loadedRoot);
    throw new Error('Model tidak memiliki geometri/triangle yang dapat ditampilkan (0 tris). Pastikan file valid dan tidak rusak.');
  }

  const preset = settings.qualityPresets[targetTier] || settings.qualityPresets.mid;
  const maxTexLimit = Math.min(preset.maxTextureSize || 2048, deviceInfo.maxTextureSize || 4096);
  const isAlreadyMobileOptimized = /_mobile\.(glb|gltf)$/i.test(primaryFile.name);
  const shouldSimplify = (!matchedLodTier || matchedLodTier !== targetTier) && !isAlreadyMobileOptimized;

  onProgress?.(70, 'Mengoptimalkan tekstur...', `Maks ${maxTexLimit} px`);
  await yieldToMain();
  await downscaleTextures(loadedRoot, maxTexLimit, renderer, (pct) => {
    onProgress?.(70 + Math.round(pct * 0.1), 'Mengoptimalkan tekstur...', `Maks ${maxTexLimit} px`);
  });

  if (shouldSimplify) {
    onProgress?.(82, 'Menyederhanakan mesh berat...', preset.label);
    await yieldToMain();
    await simplifyHeavyMeshes(loadedRoot, preset, (pct) => {
      onProgress?.(82 + Math.round(pct * 0.09), 'Menyederhanakan mesh berat...', preset.label);
    });
  }

  onProgress?.(92, 'Menggabungkan objek berulang...', 'Instancing & Merge');
  await yieldToMain();
  await applyInstancingAndMerge(loadedRoot, preset, animations.length > 0);

  const envIntensity = settings.lighting?.envIntensity ?? 0.65;
  loadedRoot.traverse((obj) => {
    if (obj.isMesh) {
      obj.castShadow = false;
      obj.receiveShadow = false;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (m && 'envMapIntensity' in m) {
          m.envMapIntensity = envIntensity;
        }
      }
    }
  });

  onProgress?.(98, 'Menyiapkan tampilan...', primaryFile.name);
  await yieldToMain();

  return {
    scene: loadedRoot,
    fileName: primaryFile.name,
    fileSize: primaryFile.size,
    triangles: countTriangles(loadedRoot),
    hasLodVariants,
    matchedLodTier,
    appliedTier: targetTier,
    inspection,
  };
}

export async function exportOptimizedGLB(root) {
  const exporter = new GLTFExporter();
  const buffer = await exporter.parseAsync(root, { binary: true, onlyVisible: true });
  return new Blob([buffer], { type: 'model/gltf-binary' });
}

export async function exportMobileOptimizedGLB(root, options = {}) {
  const maxTriangles = options.maxTriangles || 120000;
  const maxTextureSize = options.maxTextureSize || 1024;
  const onProgress = options.onProgress;

  const totalTris = countTriangles(root);
  const ratio = totalTris > maxTriangles ? Math.max(0.015, maxTriangles / totalTris) : 1.0;

  let simplifier = null;
  if (ratio < 0.96) {
    simplifier = await loadMeshoptSimplifier();
  }

  root.updateMatrixWorld(true);
  const rootInverse = root.matrixWorld.clone().invert();

  const exportGroup = new THREE.Group();
  const geoCache = new Map();
  const texCache = new Map();
  const matCache = new Map();
  const tempGeos = [];
  const tempTexs = [];
  const tempMats = [];

  const getDownscaledTex = (tex) => {
    if (!tex || !tex.isTexture || tex.isCompressedTexture || tex.isDataTexture || !tex.image) {
      return tex;
    }
    if (texCache.has(tex)) return texCache.get(tex);

    const img = tex.image;
    const w = img?.naturalWidth || img?.videoWidth || img?.width || 0;
    const h = img?.naturalHeight || img?.videoHeight || img?.height || 0;
    if (w <= maxTextureSize && h <= maxTextureSize) {
      texCache.set(tex, tex);
      return tex;
    }

    try {
      const scale = Math.min(maxTextureSize / w, maxTextureSize / h);
      const nw = Math.max(1, Math.round(w * scale));
      const nh = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement('canvas');
      canvas.width = nw;
      canvas.height = nh;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(img, 0, 0, nw, nh);
        const nextTex = new THREE.CanvasTexture(canvas);
        nextTex.colorSpace = tex.colorSpace;
        nextTex.wrapS = tex.wrapS;
        nextTex.wrapT = tex.wrapT;
        nextTex.repeat.copy(tex.repeat);
        nextTex.offset.copy(tex.offset);
        nextTex.center.copy(tex.center);
        nextTex.rotation = tex.rotation;
        nextTex.flipY = tex.flipY;
        nextTex.needsUpdate = true;
        texCache.set(tex, nextTex);
        tempTexs.push(nextTex);
        return nextTex;
      }
    } catch {
      // keep original texture on canvas error
    }
    texCache.set(tex, tex);
    return tex;
  };

  const getMobileMat = (mat) => {
    if (!mat) return mat;
    if (matCache.has(mat)) return matCache.get(mat);

    const cloned = mat.clone();
    let changed = false;
    for (const key of Object.keys(cloned)) {
      const val = cloned[key];
      if (val && val.isTexture) {
        const downscaled = getDownscaledTex(val);
        if (downscaled !== val) {
          cloned[key] = downscaled;
          changed = true;
        }
      }
    }
    if (changed) {
      cloned.needsUpdate = true;
      matCache.set(mat, cloned);
      tempMats.push(cloned);
      return cloned;
    }
    cloned.dispose();
    matCache.set(mat, mat);
    return mat;
  };

  const compactIndexedGeometry = (geo) => {
    const index = geo.index;
    const pos = geo.attributes.position;
    if (!index || !pos) return geo;
    const oldIdx = index.array;
    const vCount = pos.count;
    const remap = new Int32Array(vCount);
    remap.fill(-1);
    const newIdx = new Uint32Array(oldIdx.length);
    let nextVert = 0;

    for (let i = 0; i < oldIdx.length; i++) {
      const ov = oldIdx[i];
      let nv = remap[ov];
      if (nv < 0) {
        nv = nextVert++;
        remap[ov] = nv;
      }
      newIdx[i] = nv;
    }

    if (nextVert === 0 || nextVert >= vCount * 0.85) return geo;

    const out = new THREE.BufferGeometry();
    for (const [attrName, attr] of Object.entries(geo.attributes)) {
      if (!attr || !attr.array) continue;
      const itemSize = attr.itemSize;
      const Typed = attr.array.constructor;
      const src = attr.array;
      const dst = new Typed(nextVert * itemSize);
      for (let ov = 0; ov < vCount; ov++) {
        const nv = remap[ov];
        if (nv < 0) continue;
        const sOff = ov * itemSize;
        const dOff = nv * itemSize;
        for (let k = 0; k < itemSize; k++) {
          dst[dOff + k] = src[sOff + k];
        }
      }
      out.setAttribute(attrName, new THREE.BufferAttribute(dst, itemSize, attr.normalized));
    }
    const finalIdx = nextVert <= 65535 ? new Uint16Array(newIdx) : newIdx;
    out.setIndex(new THREE.BufferAttribute(finalIdx, 1));
    out.computeBoundingBox();
    out.computeBoundingSphere();
    return out;
  };

  const getSimplifiedGeo = (geo) => {
    if (!geo) return geo;
    if (geoCache.has(geo)) return geoCache.get(geo);
    if (!simplifier || ratio >= 0.96 || geo.morphAttributes?.position?.length) {
      geoCache.set(geo, geo);
      return geo;
    }

    const posAttr = geo.attributes.position;
    if (!posAttr) {
      geoCache.set(geo, geo);
      return geo;
    }
    const triCount = geo.index ? geo.index.count / 3 : posAttr.count / 3;
    if (triCount <= 350) {
      geoCache.set(geo, geo);
      return geo;
    }

    try {
      let workGeo = geo.clone();
      if (!workGeo.index && workGeo.attributes.position.count <= 900000) {
        const welded = mergeVertices(workGeo, 1e-4);
        if (welded?.index) {
          workGeo.dispose();
          workGeo = welded;
        }
      }

      if (workGeo?.index) {
        const idxArray =
          workGeo.index.array instanceof Uint32Array
            ? workGeo.index.array
            : new Uint32Array(workGeo.index.array);
        const pos = workGeo.attributes.position;
        const posArray = pos.array instanceof Float32Array ? pos.array : new Float32Array(pos.array);
        const rawTarget = Math.floor((idxArray.length / 3) * ratio) * 3;
        const targetIndexCount = Math.max(36, Math.min(idxArray.length, rawTarget));

        if (targetIndexCount < idxArray.length) {
          const [simplifiedIndices] = simplifier.simplify(
            idxArray,
            posArray,
            pos.itemSize,
            targetIndexCount,
            0.04
          );
          if (simplifiedIndices && simplifiedIndices.length >= 12) {
            workGeo.setIndex(new THREE.BufferAttribute(simplifiedIndices, 1));
            const compacted = compactIndexedGeometry(workGeo);
            if (compacted !== workGeo) {
              workGeo.dispose();
              workGeo = compacted;
            } else {
              workGeo.computeBoundingBox();
              workGeo.computeBoundingSphere();
            }
          }
        }
      }

      if (workGeo) {
        geoCache.set(geo, workGeo);
        tempGeos.push(workGeo);
        return workGeo;
      }
    } catch {
      // fallback to original geometry
    }

    geoCache.set(geo, geo);
    return geo;
  };

  const meshNodes = [];
  root.traverse((obj) => {
    if (obj.isMesh && obj.geometry && obj.visible) {
      meshNodes.push(obj);
    }
  });

  try {
    for (let i = 0; i < meshNodes.length; i++) {
      const obj = meshNodes[i];
      const mobileGeo = getSimplifiedGeo(obj.geometry);
      const mobileMat = Array.isArray(obj.material)
        ? obj.material.map(getMobileMat)
        : getMobileMat(obj.material);

      let outNode;
      if (obj.isInstancedMesh) {
        outNode = new THREE.InstancedMesh(mobileGeo, mobileMat, obj.count);
        outNode.instanceMatrix.copy(obj.instanceMatrix);
        if (obj.instanceColor) outNode.instanceColor = obj.instanceColor;
      } else {
        outNode = new THREE.Mesh(mobileGeo, mobileMat);
      }

      const relMat = new THREE.Matrix4().multiplyMatrices(rootInverse, obj.matrixWorld);
      outNode.matrixAutoUpdate = false;
      outNode.matrix.copy(relMat);
      exportGroup.add(outNode);

      if (i % 5 === 4 || i === meshNodes.length - 1) {
        onProgress?.(Math.round(((i + 1) / Math.max(1, meshNodes.length)) * 100));
        await yieldToMain();
      }
    }

    const exporter = new GLTFExporter();
    const buffer = await exporter.parseAsync(exportGroup, { binary: true, onlyVisible: true });
    return new Blob([buffer], { type: 'model/gltf-binary' });
  } finally {
    tempGeos.forEach((g) => g.dispose());
    tempTexs.forEach((t) => t.dispose());
    tempMats.forEach((m) => m.dispose());
  }
}
