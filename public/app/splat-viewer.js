/**
 * 自托管轻量 WebGL2 3D Gaussian Splatting (.splat) 查看器
 *
 * 支持标准 antimatter15 32-byte/splat 二进制格式（pos float32×3 + scale float32×3 + rgba uint8×4 + rot uint8×4）。
 * 严格遵循 CSP `'self'` + `worker-src 'self' blob:`，零外链依赖，无需 SharedArrayBuffer/COOP/COEP。
 * 支持鼠标/触屏 360° 全向立体轨道旋转（上下左右任意俯仰与环视）、滚轮/双指缩放、平移、自动旋转与上下倒正翻转。
 */

const floatView = new Float32Array(1);
const int32View = new Int32Array(floatView.buffer);

function floatToHalf(val) {
  floatView[0] = val;
  const x = int32View[0];
  let bits = (x >> 16) & 0x8000;
  let m = (x >> 12) & 0x07ff;
  const e = (x >> 23) & 0xff;
  if (e < 103) return bits;
  if (e > 142) {
    bits |= 0x7c00;
    bits |= (e === 255 ? 0 : 1) && x & 0x007fffff;
    return bits;
  }
  if (e < 113) {
    m |= 0x0800;
    bits |= (m >> (114 - e)) + ((m >> (113 - e)) & 1);
    return bits;
  }
  bits |= ((e - 112) << 10) | (m >> 1);
  bits += m & 1;
  return bits;
}

function packHalf2(a, b) {
  return (floatToHalf(a) & 0xffff) | ((floatToHalf(b) & 0xffff) << 16);
}

function makePerspective(fovYRad, aspect, near, far) {
  const f = 1.0 / Math.tan(fovYRad * 0.5);
  const nf = 1.0 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

function makeLookAt(eye, target, up) {
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  let len = Math.hypot(zx, zy, zz) || 1;
  zx /= len; zy /= len; zz /= len;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  len = Math.hypot(xx, xy, xz) || 1;
  xx /= len; xy /= len; xz /= len;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  return new Float32Array([
    xx, yx, zx, 0,
    xy, yy, zy, 0,
    xz, yz, zz, 0,
    -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
    -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
    -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
    1,
  ]);
}

function computeSplatBounds(u8, splatCount) {
  const f32 = new Float32Array(u8.buffer, u8.byteOffset, Math.floor(u8.byteLength / 4));
  const xs = [];
  const ys = [];
  const zs = [];
  const step = Math.max(1, Math.floor(splatCount / 4096));
  for (let i = 0; i < splatCount; i += step) {
    const a = u8[i * 32 + 27];
    if (a < 24 && splatCount > 256) continue;
    const x = f32[i * 8];
    const y = f32[i * 8 + 1];
    const z = f32[i * 8 + 2];
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      xs.push(x); ys.push(y); zs.push(z);
    }
  }
  if (!xs.length) {
    return { center: [0, 0, 0], radius: 1.5 };
  }
  xs.sort((a, b) => a - b);
  ys.sort((a, b) => a - b);
  zs.sort((a, b) => a - b);
  const q = (arr, p) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor(arr.length * p)))];
  const minX = q(xs, 0.12), maxX = q(xs, 0.88);
  const minY = q(ys, 0.12), maxY = q(ys, 0.88);
  const minZ = q(zs, 0.12), maxZ = q(zs, 0.88);
  const center = [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];
  const span = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 0.25);
  return { center, radius: span * 0.5 };
}

function packSplatTextureData(u8, splatCount) {
  const f32 = new Float32Array(u8.buffer, u8.byteOffset, Math.floor(u8.byteLength / 4));
  const texWidth = 1024 * 2;
  const texHeight = Math.ceil((2 * splatCount) / texWidth);
  const texData = new Uint32Array(texWidth * texHeight * 4);
  const positions = new Float32Array(splatCount * 3);

  for (let i = 0; i < splatCount; i++) {
    const b = i * 8;
    const x = f32[b];
    const y = f32[b + 1];
    const z = f32[b + 2];
    positions[i * 3] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;

    const sx = f32[b + 3];
    const sy = f32[b + 4];
    const sz = f32[b + 5];

    const uOff = i * 32;
    const rgbaWord =
      u8[uOff + 24]
      | (u8[uOff + 25] << 8)
      | (u8[uOff + 26] << 16)
      | (u8[uOff + 27] << 24);

    let r = (u8[uOff + 28] - 128) / 128;
    let qx = (u8[uOff + 29] - 128) / 128;
    let qy = (u8[uOff + 30] - 128) / 128;
    let qz = (u8[uOff + 31] - 128) / 128;
    const qLen = Math.hypot(r, qx, qy, qz) || 1;
    r /= qLen; qx /= qLen; qy /= qLen; qz /= qLen;

    const m00 = (1 - 2 * (qy * qy + qz * qz)) * sx;
    const m01 = 2 * (qx * qy - r * qz) * sy;
    const m02 = 2 * (qx * qz + r * qy) * sz;
    const m10 = 2 * (qx * qy + r * qz) * sx;
    const m11 = (1 - 2 * (qx * qx + qz * qz)) * sy;
    const m12 = 2 * (qy * qz - r * qx) * sz;
    const m20 = 2 * (qx * qz - r * qy) * sx;
    const m21 = 2 * (qy * qz + r * qx) * sy;
    const m22 = (1 - 2 * (qx * qx + qy * qy)) * sz;

    const s00 = m00 * m00 + m01 * m01 + m02 * m02;
    const s01 = m00 * m10 + m01 * m11 + m02 * m12;
    const s02 = m00 * m20 + m01 * m21 + m02 * m22;
    const s11 = m10 * m10 + m11 * m11 + m12 * m12;
    const s12 = m10 * m20 + m11 * m21 + m12 * m22;
    const s22 = m20 * m20 + m21 * m21 + m22 * m22;

    const t0 = i * 8;
    texData[t0] = f32[b] === 0 ? 0 : new Uint32Array(new Float32Array([x]).buffer)[0];
    texData[t0 + 1] = new Uint32Array(new Float32Array([y]).buffer)[0];
    texData[t0 + 2] = new Uint32Array(new Float32Array([z]).buffer)[0];
    texData[t0 + 3] = rgbaWord;

    texData[t0 + 4] = packHalf2(s00, s01);
    texData[t0 + 5] = packHalf2(s02, s11);
    texData[t0 + 6] = packHalf2(s12, s22);
    texData[t0 + 7] = 0;
  }

  return { texWidth, texHeight, texData, positions };
}

function createSortWorker() {
  const src = `
    let positions = null;
    let count = 0;
    let depthBuf = new Float32Array(0);
    let counts = new Uint32Array(65536);
    let starts = new Uint32Array(65536);

    function runSort(view) {
      if (!positions || !count) return;
      if (depthBuf.length < count) depthBuf = new Float32Array(count);
      const m2 = view[2], m6 = view[6], m10 = view[10], m14 = view[14];
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < count; i++) {
        const j = i * 3;
        const vz = m2 * positions[j] + m6 * positions[j + 1] + m10 * positions[j + 2] + m14;
        depthBuf[i] = vz;
        if (vz < minZ) minZ = vz;
        if (vz > maxZ) maxZ = vz;
      }
      const order = new Uint32Array(count);
      const span = maxZ - minZ;
      if (!(span > 1e-6)) {
        for (let i = 0; i < count; i++) order[i] = i;
        self.postMessage({ order }, [order.buffer]);
        return;
      }
      counts.fill(0);
      const scale = 65535 / span;
      for (let i = 0; i < count; i++) {
        let bucket = ((depthBuf[i] - minZ) * scale) | 0;
        if (bucket < 0) bucket = 0;
        else if (bucket > 65535) bucket = 65535;
        counts[bucket]++;
      }
      let accum = 0;
      for (let b = 0; b < 65536; b++) {
        starts[b] = accum;
        accum += counts[b];
      }
      // 桶 0 为最远端（负 Z 最大幅），桶 65535 为最近端，配合 ONE / ONE_MINUS_SRC_ALPHA 从后往前混合
      for (let i = 0; i < count; i++) {
        let bucket = ((depthBuf[i] - minZ) * scale) | 0;
        if (bucket < 0) bucket = 0;
        else if (bucket > 65535) bucket = 65535;
        order[starts[bucket]++] = i;
      }
      self.postMessage({ order }, [order.buffer]);
    }

    self.onmessage = function(ev) {
      const msg = ev.data;
      if (msg.positions) {
        positions = msg.positions;
        count = msg.count;
      }
      if (msg.view) {
        runSort(msg.view);
      }
    };
  `;
  const blobUrl = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
  const worker = new Worker(blobUrl);
  return { worker, blobUrl };
}

const VERT_SRC = `#version 300 es
precision highp float;
precision highp int;

uniform highp usampler2D u_texture;
uniform mat4 u_projection;
uniform mat4 u_view;
uniform vec2 u_focal;
uniform vec2 u_viewport;

in vec2 a_quad;
in uint a_index;

out vec4 vColor;
out vec2 vPosition;

void main() {
  uint texIdx = a_index * 2u;
  int width = textureSize(u_texture, 0).x;
  uvec4 p0 = texelFetch(u_texture, ivec2(int(texIdx) % width, int(texIdx) / width), 0);
  uvec4 p1 = texelFetch(u_texture, ivec2(int(texIdx + 1u) % width, int(texIdx + 1u) / width), 0);

  vec3 worldPos = uintBitsToFloat(p0.xyz);
  vec4 cam = u_view * vec4(worldPos, 1.0);
  vec4 posClip = u_projection * cam;
  float depth = -cam.z;
  if (depth <= 0.08 || posClip.w <= 0.0 || posClip.z < -posClip.w || posClip.z > posClip.w) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    return;
  }

  vec2 c0 = unpackHalf2x16(p1.x);
  vec2 c1 = unpackHalf2x16(p1.y);
  vec2 c2 = unpackHalf2x16(p1.z);
  mat3 Vrk = mat3(
    c0.x, c0.y, c1.x,
    c0.y, c1.y, c2.x,
    c1.x, c2.x, c2.y
  );

  float limX = 1.3 * (u_viewport.x * 0.5 / max(u_focal.x, 1.0));
  float limY = 1.3 * (u_viewport.y * 0.5 / max(u_focal.y, 1.0));
  float cx = clamp(cam.x / depth, -limX, limX) * depth;
  float cy = clamp(cam.y / depth, -limY, limY) * depth;

  mat3 J = mat3(
    u_focal.x / depth, 0.0, u_focal.x * cx / (depth * depth),
    0.0, u_focal.y / depth, u_focal.y * cy / (depth * depth),
    0.0, 0.0, 0.0
  );
  mat3 T = transpose(mat3(u_view)) * J;
  mat3 cov2d = transpose(T) * Vrk * T;
  cov2d[0][0] += 0.3;
  cov2d[1][1] += 0.3;

  float a = cov2d[0][0];
  float b = cov2d[0][1];
  float c = cov2d[1][1];
  float mid = 0.5 * (a + c);
  float det = a * c - b * b;
  float disc = max(0.08, mid * mid - det);
  float sqrtDisc = sqrt(disc);
  float lambda1 = max(0.1, mid + sqrtDisc);
  float lambda2 = max(0.05, mid - sqrtDisc);

  vec2 eigVec = (abs(b) > 1e-6 || abs(lambda1 - a) > 1e-6)
    ? normalize(vec2(b, lambda1 - a))
    : vec2(1.0, 0.0);
  vec2 majorAxis = min(sqrt(2.0 * lambda1), 1024.0) * eigVec;
  vec2 minorAxis = min(sqrt(2.0 * lambda2), 1024.0) * vec2(eigVec.y, -eigVec.x);

  uint rgba = p0.w;
  float alpha = float((rgba >> 24u) & 255u) / 255.0;
  if (alpha < 0.01) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    return;
  }
  vColor = vec4(
    float(rgba & 255u) / 255.0,
    float((rgba >> 8u) & 255u) / 255.0,
    float((rgba >> 16u) & 255u) / 255.0,
    alpha
  );
  vPosition = a_quad;

  vec2 ndcCenter = posClip.xy / posClip.w;
  vec2 ndcOffset = (a_quad.x * majorAxis + a_quad.y * minorAxis) * (2.0 / u_viewport);
  gl_Position = vec4(ndcCenter + ndcOffset, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;

in vec4 vColor;
in vec2 vPosition;
out vec4 fragColor;

void main() {
  float A = -dot(vPosition, vPosition);
  if (A < -4.0) discard;
  float B = exp(A) * vColor.a;
  if (B < 0.004) discard;
  fragColor = vec4(vColor.rgb * B, B);
}
`;

function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh) || 'shader compile error';
    gl.deleteShader(sh);
    throw new Error(info);
  }
  return sh;
}

export function mountSplatViewer(containerEl, arrayBuffer, { autoRotate = true, flipY = false } = {}) {
  if (!containerEl) throw new Error('缺少 3D 挂载容器');
  const u8 = new Uint8Array(arrayBuffer);
  if (u8.byteLength < 320 || u8.byteLength % 32 !== 0) {
    throw new Error('无效的 3DGS (.splat) 文件格式');
  }
  const splatCount = u8.byteLength / 32;

  containerEl.innerHTML = '';
  const canvas = document.createElement('canvas');
  canvas.className = 'wardrobe-splat-canvas';
  containerEl.appendChild(canvas);

  const gl = canvas.getContext('webgl2', {
    antialias: false,
    alpha: true,
    premultipliedAlpha: true,
    powerPreference: 'high-performance',
  });
  if (!gl) {
    throw new Error('当前浏览器不支持 WebGL2，无法渲染 3DGS 点云');
  }

  const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) || 'WebGL2 着色器链接失败');
  }
  gl.useProgram(program);

  const bounds = computeSplatBounds(u8, splatCount);
  const packed = packSplatTextureData(u8, splatCount);

  const tex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA32UI,
    packed.texWidth / 2,
    packed.texHeight,
    0,
    gl.RGBA_INTEGER,
    gl.UNSIGNED_INT,
    packed.texData,
  );
  gl.uniform1i(gl.getUniformLocation(program, 'u_texture'), 0);

  const quadBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-2, -2, 2, -2, -2, 2, 2, 2]), gl.STATIC_DRAW);
  const aQuad = gl.getAttribLocation(program, 'a_quad');
  gl.enableVertexAttribArray(aQuad);
  gl.vertexAttribPointer(aQuad, 2, gl.FLOAT, false, 0, 0);

  const initialOrder = new Uint32Array(splatCount);
  for (let i = 0; i < splatCount; i++) initialOrder[i] = i;
  const indexBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, indexBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, initialOrder, gl.DYNAMIC_DRAW);
  const aIndex = gl.getAttribLocation(program, 'a_index');
  gl.enableVertexAttribArray(aIndex);
  gl.vertexAttribIPointer(aIndex, 1, gl.UNSIGNED_INT, 0, 0);
  gl.vertexAttribDivisor(aIndex, 1);

  const uProj = gl.getUniformLocation(program, 'u_projection');
  const uView = gl.getUniformLocation(program, 'u_view');
  const uFocal = gl.getUniformLocation(program, 'u_focal');
  const uViewport = gl.getUniformLocation(program, 'u_viewport');

  gl.disable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  const { worker, blobUrl } = createSortWorker();
  let sortBusy = false;
  let sortPendingView = null;
  worker.postMessage({ positions: packed.positions, count: splatCount }, [packed.positions.buffer]);
  worker.onmessage = (ev) => {
    sortBusy = false;
    if (destroyed) return;
    if (ev.data?.order) {
      gl.bindBuffer(gl.ARRAY_BUFFER, indexBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, ev.data.order);
      needsRedraw = true;
    }
    if (sortPendingView) {
      const nextV = sortPendingView;
      sortPendingView = null;
      requestSort(nextV);
    }
  };

  function requestSort(viewMat) {
    if (destroyed) return;
    if (sortBusy) {
      sortPendingView = new Float32Array(viewMat);
      return;
    }
    sortBusy = true;
    worker.postMessage({ view: viewMat });
  }

  let destroyed = false;
  let spinEnabled = Boolean(autoRotate);
  let userFlipY = Boolean(flipY);
  let needsRedraw = true;

  const baseTarget = [...bounds.center];
  const baseRadius = Math.max(0.6, bounds.radius * 2.55);
  let target = [...baseTarget];
  let theta = 0;
  let phi = 0.08;
  let radius = baseRadius;
  let lastSortedView = null;

  const FOV_Y = (48 * Math.PI) / 180;
  let viewWidth = 1;
  let viewHeight = 1;

  function resize() {
    if (destroyed) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = containerEl.getBoundingClientRect();
    viewWidth = Math.max(1, Math.round(rect.width));
    viewHeight = Math.max(1, Math.round(rect.height));
    const pw = Math.max(1, Math.round(viewWidth * dpr));
    const ph = Math.max(1, Math.round(viewHeight * dpr));
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
      needsRedraw = true;
    }
  }

  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
  ro?.observe(containerEl);
  resize();

  function computeViewMatrix() {
    const cosPhi = Math.cos(phi);
    const ex = target[0] + radius * cosPhi * Math.sin(theta);
    const ey = target[1] + radius * Math.sin(phi);
    const ez = target[2] + radius * cosPhi * Math.cos(theta);
    const v = makeLookAt([ex, ey, ez], target, [0, userFlipY ? -1 : 1, 0]);
    return v;
  }

  function viewChangedSignificantly(a, b) {
    if (!a || !b) return true;
    let diff = 0;
    for (let i = 0; i < 16; i++) diff += Math.abs(a[i] - b[i]);
    return diff > 0.015;
  }

  let dragMode = '';
  let lastX = 0;
  let lastY = 0;
  const activePointers = new Map();
  let prevPinchDist = 0;

  const onPointerDown = (ev) => {
    activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    try { canvas.setPointerCapture?.(ev.pointerId); } catch {}
    if (activePointers.size === 2) {
      const pts = Array.from(activePointers.values());
      prevPinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      dragMode = 'pinch';
      return;
    }
    dragMode = (ev.button === 2 || ev.shiftKey) ? 'pan' : 'orbit';
    lastX = ev.clientX;
    lastY = ev.clientY;
  };

  const onPointerMove = (ev) => {
    if (!activePointers.has(ev.pointerId)) return;
    activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (activePointers.size === 2 && dragMode === 'pinch') {
      const pts = Array.from(activePointers.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (prevPinchDist > 4 && dist > 4) {
        radius = Math.min(baseRadius * 4.5, Math.max(baseRadius * 0.25, radius * (prevPinchDist / dist)));
        needsRedraw = true;
      }
      prevPinchDist = dist;
      return;
    }
    if (!dragMode) return;
    const dx = ev.clientX - lastX;
    const dy = ev.clientY - lastY;
    lastX = ev.clientX;
    lastY = ev.clientY;

    if (dragMode === 'orbit') {
      const dir = userFlipY ? -1 : 1;
      theta -= (dx / Math.max(220, viewWidth)) * Math.PI * 2 * dir;
      phi = Math.max(-1.42, Math.min(1.42, phi + (dy / Math.max(220, viewHeight)) * Math.PI * 1.4 * dir));
    } else if (dragMode === 'pan') {
      const view = computeViewMatrix();
      const panScale = radius * 0.0022;
      const rightX = view[0], rightY = view[4], rightZ = view[8];
      const upX = view[1], upY = view[5], upZ = view[9];
      target[0] -= (dx * rightX - dy * upX) * panScale;
      target[1] -= (dx * rightY - dy * upY) * panScale;
      target[2] -= (dx * rightZ - dy * upZ) * panScale;
    }
    needsRedraw = true;
  };

  const onPointerUp = (ev) => {
    activePointers.delete(ev.pointerId);
    try {
      if (canvas.hasPointerCapture?.(ev.pointerId)) canvas.releasePointerCapture(ev.pointerId);
    } catch {}
    if (activePointers.size < 2) dragMode = activePointers.size === 1 ? 'orbit' : '';
  };

  const onWheel = (ev) => {
    ev.preventDefault();
    const factor = ev.deltaY > 0 ? 1.09 : 0.91;
    radius = Math.min(baseRadius * 4.5, Math.max(baseRadius * 0.22, radius * factor));
    needsRedraw = true;
  };

  const onContextMenu = (ev) => ev.preventDefault();

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('contextmenu', onContextMenu);

  let rafId = 0;
  let lastFrameMs = performance.now();

  const frame = (now) => {
    if (destroyed) return;
    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameMs) / 1000));
    lastFrameMs = now;

    if (spinEnabled && !dragMode) {
      theta += dt * 0.42 * (userFlipY ? -1 : 1);
      needsRedraw = true;
    }

    if (needsRedraw) {
      needsRedraw = false;
      const w = canvas.width;
      const h = canvas.height;
      const aspect = w / Math.max(1, h);
      const fy = (h * 0.5) / Math.tan(FOV_Y * 0.5);
      const fx = fy;
      const proj = makePerspective(FOV_Y, aspect, 0.08, Math.max(60, baseRadius * 20));
      const view = computeViewMatrix();

      if (viewChangedSignificantly(view, lastSortedView)) {
        lastSortedView = new Float32Array(view);
        requestSort(lastSortedView);
      }

      gl.viewport(0, 0, w, h);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniformMatrix4fv(uProj, false, proj);
      gl.uniformMatrix4fv(uView, false, view);
      gl.uniform2f(uFocal, fx, fy);
      gl.uniform2f(uViewport, w, h);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, splatCount);
    }

    rafId = requestAnimationFrame(frame);
  };

  requestSort(computeViewMatrix());
  rafId = requestAnimationFrame(frame);

  return {
    getSplatCount: () => splatCount,
    setAutoRotate: (on) => {
      spinEnabled = Boolean(on);
      needsRedraw = true;
    },
    resetCamera: () => {
      target = [...baseTarget];
      theta = 0;
      phi = 0.08;
      radius = baseRadius;
      needsRedraw = true;
    },
    toggleFlipY: () => {
      userFlipY = !userFlipY;
      phi = -phi;
      needsRedraw = true;
      return userFlipY;
    },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      if (rafId) cancelAnimationFrame(rafId);
      ro?.disconnect();
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', onContextMenu);
      try { worker.terminate(); } catch {}
      try { URL.revokeObjectURL(blobUrl); } catch {}
      try {
        gl.deleteBuffer(quadBuffer);
        gl.deleteBuffer(indexBuffer);
        gl.deleteTexture(tex);
        gl.deleteProgram(program);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
      } catch {}
      containerEl.innerHTML = '';
    },
  };
}
