// @ts-nocheck
//
// Ported near-verbatim from the original single-file Pixel Dissolve build (vanilla
// canvas/WebGL, no framework). This file intentionally stays untyped: it's the
// already-debugged rendering/parsing/export engine (halftone grid, hand-rolled WebGL
// matrix math, OBJ/GLB parsing, the color-dispersion glitch effect, PNG/video/frame-
// sequence export), and re-deriving it as fully-typed React state would risk
// reintroducing bugs that took many iterations to fix the first time. It operates on
// the DOM directly by element id, exactly as before — the surrounding React component
// just renders a matching DOM shape once and then hands control to `initPixelDissolveEngine`.
//
// Call once, after the matching markup has mounted. Safe to call only once per page —
// it wires up global (`window`) event listeners and starts its own requestAnimationFrame
// loop with no teardown, so the calling component is responsible for guarding against
// React StrictMode's double-invoke in development (see PixelDissolve.tsx).
//
// `document.getElementById(id)?.addEventListener(...)` — the `?.`, not `!.`, is deliberate
// throughout this file. This whole function runs synchronously top-to-bottom on mount; if any
// one element is missing (e.g. it only mounts once a certain mode/state is active — see
// GroupCard's `hidden` prop in PixelDissolve.tsx for the pattern that avoids that), an
// unguarded `!.` throws right there and none of the wiring after it — buttons, sliders, the
// render loop itself — ever runs either. `?.` degrades to "that one control silently doesn't
// do anything" instead of "the whole app is dead," which is what actually happened once already.
import JSZip from 'jszip';

export function initPixelDissolveEngine() {
  const canvas = document.getElementById('cv') as HTMLCanvasElement;
  const ctx = canvas.getContext('2d')!;
  const CW = canvas.width, CH = canvas.height;

  let bodyColor = '#ffffff';
  document.getElementById('bodyCol')?.addEventListener('input', (e) => { bodyColor = (e.target as HTMLInputElement).value; });

  let asciiColor = '#ffffff';
  let asciiColorMode = 'accent'; // 'accent' = same accent/body system as other cells | 'fixed' = asciiColor
  document.getElementById('asciiColor')?.addEventListener('input', (e) => { asciiColor = (e.target as HTMLInputElement).value; });
  document.getElementById('asciiColorModeBtn')?.addEventListener('click', (e) => {
    asciiColorMode = asciiColorMode === 'accent' ? 'fixed' : 'accent';
    const t = e.target as HTMLElement;
    t.textContent = asciiColorMode === 'accent' ? 'Accent colors' : 'Fixed color';
    t.classList.toggle('active', asciiColorMode === 'fixed');
  });

  let seed = 1337;
  function rand() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
  function hashNoise(x, y, o) {
    const s = Math.sin(x * 127.1 + y * 311.7 + o * 74.7) * 43758.5453;
    return s - Math.floor(s);
  }


  // ================= WebGL: minimal, no external libs =================
  const glCanvasVis = document.getElementById('glCanvasVis') as HTMLCanvasElement;
  let gl = null, glProgram = null, glUniforms: any = {};
  let glProgramGlass = null, glUniformsGlass: any = {};
  let glOk = false;
  const IDENTITY4 = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);

  // ---- render mode: 'pixel' = the halftone dissolve effect, 'glass' = the stylized glass
  // material shader — mutually exclusive top-level looks, switched via the returned controller.
  let renderMode: 'pixel' | 'glass' = 'pixel';
  let glassTint = '#8f7cf5';
  let glassRoughness = 0.4;
  let glassFresnelPower = 2.5;
  let glassSpecularAmt = 1.2;
  let glassDepthTint = 0.6;
  document.getElementById('glassTintColor')?.addEventListener('input', (e) => { glassTint = (e.target as HTMLInputElement).value; });
  function hexToRgb01(hex: string): [number, number, number] {
    const n = parseInt(hex.replace('#', ''), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  function m4Multiply(a, b) {
    const out = new Float32Array(16);
    for (let col = 0; col < 4; col++)
      for (let row = 0; row < 4; row++) {
        let sum = 0;
        for (let k = 0; k < 4; k++) sum += a[k*4+row] * b[col*4+k];
        out[col*4+row] = sum;
      }
    return out;
  }
  function m4Perspective(fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy/2), nf = 1/(near-far);
    return new Float32Array([f/aspect,0,0,0, 0,f,0,0, 0,0,(far+near)*nf,-1, 0,0,2*far*near*nf,0]);
  }
  function vSub(a,b){return [a[0]-b[0],a[1]-b[1],a[2]-b[2]];}
  function vCross(a,b){return [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];}
  function vDot(a,b){return a[0]*b[0]+a[1]*b[1]+a[2]*b[2];}
  function vNorm(a){const l=Math.hypot(a[0],a[1],a[2])||1;return [a[0]/l,a[1]/l,a[2]/l];}
  function m4LookAt(eye, center, up) {
    const z = vNorm(vSub(eye, center));
    const x = vNorm(vCross(up, z));
    const y = vCross(z, x);
    return new Float32Array([x[0],y[0],z[0],0, x[1],y[1],z[1],0, x[2],y[2],z[2],0,
      -vDot(x,eye), -vDot(y,eye), -vDot(z,eye), 1]);
  }
  function m4RotZ(a){const c=Math.cos(a),s=Math.sin(a);return new Float32Array([c,s,0,0, -s,c,0,0, 0,0,1,0, 0,0,0,1]);}
  function m4RotX(a){const c=Math.cos(a),s=Math.sin(a);return new Float32Array([1,0,0,0, 0,c,s,0, 0,-s,c,0, 0,0,0,1]);}
  function m4Scale(s){return new Float32Array([s,0,0,0, 0,s,0,0, 0,0,s,0, 0,0,0,1]);}
  function m4TransformPoint(m, p) {
    return [
      m[0]*p[0]+m[4]*p[1]+m[8]*p[2]+m[12],
      m[1]*p[0]+m[5]*p[1]+m[9]*p[2]+m[13],
      m[2]*p[0]+m[6]*p[1]+m[10]*p[2]+m[14],
      m[3]*p[0]+m[7]*p[1]+m[11]*p[2]+m[15]
    ];
  }
  function rotX(p, a) { const c=Math.cos(a),s=Math.sin(a); return [p[0], p[1]*c - p[2]*s, p[1]*s + p[2]*c]; }
  function rotZ(p, a) { const c=Math.cos(a),s=Math.sin(a); return [p[0]*c - p[1]*s, p[0]*s + p[1]*c, p[2]]; }

  // ---- quaternion camera orbit ----
  // The orbit camera used to be parameterized as azimuth/elevation angles with elevation
  // hard-clamped to ±1.45 rad: past that, the eye direction and the fixed world-up vector
  // passed to m4LookAt become nearly parallel, which is a genuine mathematical singularity
  // (the view basis degenerates) — the clamp just stopped the drag dead rather than let it
  // break. A quaternion doesn't have that problem: yaw and pitch are applied as incremental
  // rotations composed onto the existing orientation (yaw always around world Z, pitch always
  // around the camera's *own current* right axis), and both the eye offset and the up vector
  // are derived from that same quaternion — since rotation preserves angles, they stay exactly
  // perpendicular no matter how far the camera has spun, so the view basis never degenerates
  // and the object can be orbited all the way over the top and back, continuously, like a
  // normal 3D program's turntable/trackball view.
  function qMultiply(a, b) {
    const ax=a[0],ay=a[1],az=a[2],aw=a[3], bx=b[0],by=b[1],bz=b[2],bw=b[3];
    return [
      aw*bx + ax*bw + ay*bz - az*by,
      aw*by - ax*bz + ay*bw + az*bx,
      aw*bz + ax*by - ay*bx + az*bw,
      aw*bw - ax*bx - ay*by - az*bz,
    ];
  }
  function qFromAxisAngle(axis, angle) {
    const half = angle/2, s = Math.sin(half);
    return [axis[0]*s, axis[1]*s, axis[2]*s, Math.cos(half)];
  }
  function qNormalize(q) {
    const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
    return [q[0]/len, q[1]/len, q[2]/len, q[3]/len];
  }
  function qRotateVec(q, v) {
    const qx=q[0], qy=q[1], qz=q[2], qw=q[3], vx=v[0], vy=v[1], vz=v[2];
    const tx = 2*(qy*vz - qz*vy), ty = 2*(qz*vx - qx*vz), tz = 2*(qx*vy - qy*vx);
    return [
      vx + qw*tx + (qy*tz - qz*ty),
      vy + qw*ty + (qz*tx - qx*tz),
      vz + qw*tz + (qx*ty - qy*tx),
    ];
  }
  // Builds the default view by applying the same incremental yaw-then-pitch steps the live
  // drag handler uses (rather than a separate Euler->quaternion formula), so "reset to
  // default" always lands in exactly the orientation interactive orbiting would reach.
  function makeInitialCamQuat() {
    let q = qFromAxisAngle([0,0,1], 0.626);
    const right = qRotateVec(q, [1,0,0]);
    q = qNormalize(qMultiply(qFromAxisAngle(right, 0.167), q));
    return q;
  }
  function addV(a,b){return [a[0]+b[0],a[1]+b[1],a[2]+b[2]];}

  function buildPetalTris(length, maxWidth, thickness, power, segs) {
    const outline = [[0,0]];
    for (let k = 1; k < segs; k++) { const t=k/segs, hw=maxWidth*Math.pow(Math.sin(Math.PI*t),power); outline.push([hw, t*length]); }
    outline.push([0, length]);
    for (let k = segs-1; k >= 1; k--) { const t=k/segs, hw=maxWidth*Math.pow(Math.sin(Math.PI*t),power); outline.push([-hw, t*length]); }
    const n = outline.length, tris = [];
    for (let i = 1; i < n-1; i++) tris.push([outline[0][0],outline[0][1],0],[outline[i][0],outline[i][1],0],[outline[i+1][0],outline[i+1][1],0]);
    for (let i = 1; i < n-1; i++) tris.push([outline[0][0],outline[0][1],thickness],[outline[i+1][0],outline[i+1][1],thickness],[outline[i][0],outline[i][1],thickness]);
    for (let i = 0; i < n; i++) {
      const j = (i+1)%n;
      const a0=[outline[i][0],outline[i][1],0], a1=[outline[i][0],outline[i][1],thickness];
      const b0=[outline[j][0],outline[j][1],0], b1=[outline[j][0],outline[j][1],thickness];
      tris.push(a0,b0,b1, a0,b1,a1);
    }
    return tris;
  }
  function buildPrism(radius, height, segs) {
    const ring = [], tris = [];
    for (let k = 0; k < segs; k++) { const a=(k/segs)*Math.PI*2; ring.push([Math.cos(a)*radius, Math.sin(a)*radius]); }
    for (let k = 0; k < segs; k++) {
      const j=(k+1)%segs;
      const a0=[ring[k][0],ring[k][1],0], a1=[ring[k][0],ring[k][1],height];
      const b0=[ring[j][0],ring[j][1],0], b1=[ring[j][0],ring[j][1],height];
      tris.push(a0,b0,b1, a0,b1,a1);
    }
    return tris;
  }
  function buildBump(radius, scaleZ) {
    const p = { top:[0,0,radius*scaleZ], bottom:[0,0,-radius*scaleZ], px:[radius,0,0], nx:[-radius,0,0], py:[0,radius,0], ny:[0,-radius,0] };
    return [p.top,p.px,p.py, p.top,p.py,p.nx, p.top,p.nx,p.ny, p.top,p.ny,p.px,
            p.bottom,p.py,p.px, p.bottom,p.nx,p.py, p.bottom,p.ny,p.nx, p.bottom,p.px,p.ny];
  }
  function buildFlowerVertices() {
    const STEM_H = 1.6;
    let all = [];
    buildPrism(0.045, STEM_H, 8).forEach(p => all.push(p));
    buildBump(0.2, 0.55).forEach(p => all.push(addV(p, [0,0,STEM_H])));
    const nPetals = 8;
    for (let i = 0; i < nPetals; i++) {
      const tris = buildPetalTris(0.9, 0.32, 0.05, 0.55, 8);
      const angle = (i*2*Math.PI)/nPetals, tilt = 25*Math.PI/180;
      tris.forEach(p => { let q=rotX(p,tilt); q=rotZ(q,angle); q=addV(q,[0,0,STEM_H]); all.push(q); });
    }
    [[0.62,60],[0.95,220]].forEach(([z,angDeg]) => {
      const tris = buildPetalTris(0.5, 0.24, 0.04, 0.5, 7);
      const angle = angDeg*Math.PI/180, tilt = 20*Math.PI/180;
      tris.forEach(p => { let q=rotX(p,tilt); q=rotZ(q,angle); q=addV(q,[0,0,z]); all.push(q); });
    });
    const flat = new Float32Array(all.length*3);
    for (let i = 0; i < all.length; i++) { flat[i*3]=all[i][0]; flat[i*3+1]=all[i][1]; flat[i*3+2]=all[i][2]; }
    return flat;
  }

  function compileProgram(vsSrc, fsSrc) {
    function compile(type, src) {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    }
    const vs = compile(gl.VERTEX_SHADER, vsSrc), fs = compile(gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    return prog;
  }

  function computeFlatNormals(flat) {
    const n = flat.length / 3;
    const normals = new Float32Array(flat.length);
    for (let t = 0; t < n; t += 3) {
      const ax=flat[t*3], ay=flat[t*3+1], az=flat[t*3+2];
      const bx=flat[t*3+3], by=flat[t*3+4], bz=flat[t*3+5];
      const cx=flat[t*3+6], cy=flat[t*3+7], cz=flat[t*3+8];
      const ux=bx-ax, uy=by-ay, uz=bz-az;
      const vx=cx-ax, vy=cy-ay, vz=cz-az;
      let nx=uy*vz-uz*vy, ny=uz*vx-ux*vz, nz=ux*vy-uy*vx;
      const len = Math.hypot(nx,ny,nz) || 1;
      nx/=len; ny/=len; nz/=len;
      for (let k = 0; k < 3; k++) { normals[t*3+k*3]=nx; normals[t*3+k*3+1]=ny; normals[t*3+k*3+2]=nz; }
    }
    return normals;
  }

  // Area-weighted centroid of a triangle-soup mesh — used as the rotation pivot for uploaded
  // models instead of the bounding-box center, so an asymmetric mesh (mass concentrated to one
  // side) still orbits around roughly where its actual material is, not just the midpoint of
  // its extents. Weighting each triangle's own centroid by its area (rather than averaging raw
  // vertices, which overweights densely-tessellated regions) is a robust stand-in for a true
  // volumetric center of mass — it works for open, non-manifold, or inconsistently-wound
  // meshes, which an arbitrary upload can't be guaranteed not to have.
  function computeMeshCentroid(flat) {
    const triCount = flat.length / 9;
    let cx = 0, cy = 0, cz = 0, totalArea = 0;
    for (let t = 0; t < triCount; t++) {
      const o = t*9;
      const ax=flat[o], ay=flat[o+1], az=flat[o+2];
      const bx=flat[o+3], by=flat[o+4], bz=flat[o+5];
      const cxp=flat[o+6], cyp=flat[o+7], czp=flat[o+8];
      const ux=bx-ax, uy=by-ay, uz=bz-az;
      const vx=cxp-ax, vy=cyp-ay, vz=czp-az;
      const crossX = uy*vz-uz*vy, crossY = uz*vx-ux*vz, crossZ = ux*vy-uy*vx;
      const area = Math.hypot(crossX, crossY, crossZ) * 0.5;
      const triCx = (ax+bx+cxp)/3, triCy = (ay+by+cyp)/3, triCz = (az+bz+czp)/3;
      cx += triCx * area; cy += triCy * area; cz += triCz * area;
      totalArea += area;
    }
    if (totalArea <= 0) return [0, 0, 0];
    return [cx/totalArea, cy/totalArea, cz/totalArea];
  }


  function initWebGL() {
    try {
      gl = glCanvasVis.getContext('webgl', { antialias: true, alpha: false, preserveDrawingBuffer: true });
      if (!gl) return false;

      const vsSrc = `
        attribute vec3 aPos;
        attribute vec3 aNormal;
        uniform mat4 uMVP;
        uniform mat4 uModel;
        varying vec3 vNormal;
        varying vec3 vWorldPos;
        void main() {
          vNormal = mat3(uModel) * aNormal;
          vWorldPos = (uModel * vec4(aPos, 1.0)).xyz;
          gl_Position = uMVP * vec4(aPos, 1.0);
        }`;
      // Key + dim cool fill + specular + true view-angle rim, instead of the old flat single-
      // light diffuse. Shape read (and everything downstream that samples this render's
      // luminance — accent-color bias, highlight/shadow marks) depends on how much contrast
      // is actually present here, so a low ambient floor and a specular punch matter directly.
      const fsSrc = `
        precision highp float;
        varying vec3 vNormal;
        varying vec3 vWorldPos;
        uniform vec3 uBaseColor;
        uniform vec3 uLightDir;
        uniform vec3 uFillDir;
        uniform vec3 uEyePos;
        uniform float uLightIntensity;
        uniform float uLightContrast;
        void main() {
          vec3 n = normalize(vNormal);
          vec3 key = normalize(uLightDir);
          vec3 fill = normalize(uFillDir);
          vec3 viewDir = normalize(uEyePos - vWorldPos);

          float diffKey = max(dot(n, key), 0.0);
          float diffFill = max(dot(n, fill), 0.0) * 0.3;

          float ambientFloor = mix(0.42, 0.02, uLightContrast);
          float diffPow = mix(1.0, 0.4, uLightContrast);
          float shade = pow(diffKey, diffPow);

          vec3 halfDir = normalize(key + viewDir);
          float spec = pow(max(dot(n, halfDir), 0.0), 24.0) * mix(0.4, 0.75, uLightContrast);

          float rim = pow(1.0 - max(dot(n, viewDir), 0.0), 2.2) * 0.22;

          float lightAmt = (ambientFloor + (1.0-ambientFloor)*shade + diffFill) * uLightIntensity;
          vec3 color = uBaseColor * lightAmt + rim + spec;
          gl_FragColor = vec4(color, 1.0);
        }`;
      glProgram = compileProgram(vsSrc, fsSrc);
      glUniforms.uMVP = gl.getUniformLocation(glProgram, 'uMVP');
      glUniforms.uModel = gl.getUniformLocation(glProgram, 'uModel');
      glUniforms.uBaseColor = gl.getUniformLocation(glProgram, 'uBaseColor');
      glUniforms.uLightDir = gl.getUniformLocation(glProgram, 'uLightDir');
      glUniforms.uFillDir = gl.getUniformLocation(glProgram, 'uFillDir');
      glUniforms.uEyePos = gl.getUniformLocation(glProgram, 'uEyePos');
      glUniforms.uLightIntensity = gl.getUniformLocation(glProgram, 'uLightIntensity');
      glUniforms.uLightContrast = gl.getUniformLocation(glProgram, 'uLightContrast');

      // ---- Liquid Glass mode: a stylized real-time "glass" material, not a literal ray-traced
      // one — there's no scene to actually refract behind the object, so this leans on the same
      // cheats real-time glass/car-paint shaders have always used: a Fresnel term blending
      // between a "transmission" tint (facing the camera, like light passing through the
      // material) and a fake analytic environment reflection (glancing angles, like light
      // bouncing off the surface), plus a tight specular highlight for the glossy streaks. No
      // texture/cubemap involved — the "environment" is a small analytic function of the
      // reflection direction (bright zenith, dark nadir, a soft key-light hotspot).
      const glassFsSrc = `
        precision highp float;
        varying vec3 vNormal;
        varying vec3 vWorldPos;
        uniform vec3 uTintColor;
        uniform vec3 uLightDir;
        uniform vec3 uEyePos;
        uniform float uRoughness;
        uniform float uFresnelPower;
        uniform float uSpecularAmt;
        uniform float uDepthTint;

        // First cut mixed a *grayscale* environment gradient into most of the surface — on a
        // faceted low-poly mesh, most facets sit at some oblique angle, not dead-on, so fresnel
        // ran high almost everywhere and the object collapsed to a flat bright-top/dark-bottom
        // gradient: exactly what ordinary hemisphere/ambient lighting looks like, with no visible
        // specular hotspot and a rim that was, if anything, darker than the body. Rebuilt around
        // three things a flat-lit diffuse render structurally cannot produce: (1) a richly tinted
        // body color that dominates everywhere except close to the silhouette, so the object
        // always reads as colored glass rather than washed-out gray, (2) a colored (not
        // grayscale) reflection blended in steeply only near grazing angles, and (3) a bright
        // additive rim glow plus real specular hotspots layered on top, both scaling hard with
        // their sliders so the controls are unmistakable.
        void main() {
          vec3 n = normalize(vNormal);
          vec3 viewDir = normalize(uEyePos - vWorldPos);
          vec3 reflectDir = reflect(-viewDir, n);
          vec3 lightDir = normalize(uLightDir);
          float ndv = max(dot(n, viewDir), 0.0);

          // The glass body itself: depth tint pulls it from the raw tint color toward a much
          // darker, richer version of the same hue — this is what most of the surface actually
          // shows, so the slider has real range instead of a barely-visible nudge.
          vec3 core = mix(uTintColor, uTintColor * 0.22, uDepthTint);

          // A colored reflection gradient instead of a grayscale one: dim toward the tint's own
          // shadow color on one side, a warm near-white on the other. Roughness spreads this
          // gradient out (frosted glass scatters reflections broadly) rather than only touching
          // a hotspot's sharpness.
          float up = reflectDir.z * 0.5 + 0.5;
          vec3 envDark = uTintColor * 0.05;
          vec3 envBright = mix(vec3(1.0, 0.97, 0.9), uTintColor, 0.25);
          float envGradPow = mix(0.4, 1.6, uRoughness);
          vec3 env = mix(envDark, envBright, pow(clamp(up, 0.0, 1.0), envGradPow));

          // How much of the reflection shows through vs. the tinted body — roughness raises a
          // floor here too, since frosted glass never looks fully "clear" even face-on.
          float fresnel = pow(1.0 - ndv, mix(uFresnelPower, 1.4, uRoughness));
          fresnel = clamp(fresnel + uRoughness * 0.25, 0.0, 1.0);
          vec3 color = mix(core, env, fresnel * 0.85);

          // Bright additive glow right at the silhouette, regardless of which way an edge happens
          // to face — the one cue ordinary diffuse/ambient shading never produces, so it's what
          // makes this unmistakably read as glass rather than a matte material.
          float rim = pow(1.0 - ndv, 3.0) * mix(1.4, 0.6, uRoughness);
          color += rim * mix(vec3(1.0), uTintColor, 0.3);

          // A tight hard highlight plus a broader soft sheen, both driven hard by uSpecularAmt.
          vec3 halfDir = normalize(lightDir + viewDir);
          float ndh = max(dot(n, halfDir), 0.0);
          float specTight = pow(ndh, mix(20.0, 300.0, 1.0 - uRoughness));
          float specSoft = pow(ndh, 4.0) * 0.4;
          color += (specTight * 2.5 + specSoft) * uSpecularAmt;

          gl_FragColor = vec4(color, 1.0);
        }`;
      glProgramGlass = compileProgram(vsSrc, glassFsSrc);
      glUniformsGlass.uMVP = gl.getUniformLocation(glProgramGlass, 'uMVP');
      glUniformsGlass.uModel = gl.getUniformLocation(glProgramGlass, 'uModel');
      glUniformsGlass.uTintColor = gl.getUniformLocation(glProgramGlass, 'uTintColor');
      glUniformsGlass.uLightDir = gl.getUniformLocation(glProgramGlass, 'uLightDir');
      glUniformsGlass.uEyePos = gl.getUniformLocation(glProgramGlass, 'uEyePos');
      glUniformsGlass.uRoughness = gl.getUniformLocation(glProgramGlass, 'uRoughness');
      glUniformsGlass.uFresnelPower = gl.getUniformLocation(glProgramGlass, 'uFresnelPower');
      glUniformsGlass.uSpecularAmt = gl.getUniformLocation(glProgramGlass, 'uSpecularAmt');
      glUniformsGlass.uDepthTint = gl.getUniformLocation(glProgramGlass, 'uDepthTint');

      flowerVertsCache = buildFlowerVertices();
      loadModelParts(
        [{ nodeIndex: -1, localTriPos: flowerVertsCache, parentMatrix: IDENTITY4, localMatrix: IDENTITY4, anim: null }],
        IDENTITY4
      );

      gl.enable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      return true;
    } catch (e) { console.warn('WebGL init failed:', e); return false; }
  }
  let flowerVertsCache = null;
  let usingCustomModel = false;
  let modelIsGLB = false; // true only for GLB uploads — OBJ has no defined up-axis convention
  let modelFitRadius = 1; // bounding-sphere radius of whatever's currently loaded; drives camera fit

  // A model is a list of independently-transformable parts instead of one merged triangle soup —
  // each part is its own GPU buffer pair with its own rest transform and (optionally) its own
  // animation, so files where several pieces move independently (a common export shape even
  // without a shared rig — see the multi-part detection this replaced) render and animate
  // correctly instead of collapsing to one rigid transform applied to everything.
  let modelParts = [];
  let modelAnimDuration = 1; // shared playback timeline every part's animation wraps against
  let hasAnimation = false;

  function disposeModelParts() {
    for (const part of modelParts) {
      if (part.posBuf) gl.deleteBuffer(part.posBuf);
      if (part.normalBuf) gl.deleteBuffer(part.normalBuf);
    }
    modelParts = [];
  }

  // `parts`: [{ nodeIndex, localTriPos, parentMatrix, localMatrix, anim }] — positions stay in
  // each part's own local (untransformed) space; parentMatrix/localMatrix/anim describe how to
  // place it, applied at render time so animated parts can be resampled every frame without
  // re-uploading geometry. `normalizeMatrix` recenters+scales the whole assembly as one unit.
  function loadModelParts(parts, normalizeMatrix) {
    disposeModelParts();
    let duration = 1;
    let anyAnim = false;
    for (const part of parts) {
      const hasMorph = !!(part.morphTargets && part.morphTargets.length && part.morphAnim);
      const posBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
      // DYNAMIC_DRAW for morph-animated parts: their position buffer gets rewritten every frame
      // (see renderWebGLFrame) rather than uploaded once, unlike a purely rigid-transform part.
      gl.bufferData(gl.ARRAY_BUFFER, part.localTriPos, hasMorph ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
      const normals = computeFlatNormals(part.localTriPos);
      const normalBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, normalBuf);
      gl.bufferData(gl.ARRAY_BUFFER, normals, hasMorph ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
      modelParts.push({
        posBuf, normalBuf,
        vertCount: part.localTriPos.length / 3,
        // normalizeMatrix * parentMatrix never changes frame to frame (only a part's own local-
        // or-animated transform does), so it's precomputed once here instead of every render.
        normalizedParent: m4Multiply(normalizeMatrix, part.parentMatrix),
        localMatrix: part.localMatrix,
        anim: part.anim || null,
        // Morph target (shape key) animation: deforms vertex positions directly every frame,
        // independent of (and composable with) the rigid transform above. basePositions is kept
        // as the CPU-side rest shape to blend from; blendScratch is reused every frame instead of
        // allocating a fresh Float32Array 60 times a second.
        morphTargets: hasMorph ? part.morphTargets : null,
        morphAnim: hasMorph ? part.morphAnim : null,
        basePositions: hasMorph ? part.localTriPos : null,
        blendScratch: hasMorph ? new Float32Array(part.localTriPos.length) : null,
      });
      if (part.anim) { anyAnim = true; duration = Math.max(duration, part.anim.duration || 1); }
      if (hasMorph) { anyAnim = true; duration = Math.max(duration, part.morphAnim.duration || 1); }
    }
    hasAnimation = anyAnim;
    modelAnimDuration = duration;

    // Fit radius measured across the whole assembly's rest pose AND, for morph-animated parts,
    // each individual morph target's full-weight extreme — a wave or similar deformation can
    // bulge well beyond the rest shape, and fitting to rest alone would let the animation clip
    // outside the frame during playback. Same clamping rationale as before either way: a
    // degenerate/outlier part can't send the camera absurdly far away or close, and the manual
    // scroll-zoom range covers the rest.
    let maxSq = 0;
    for (let pi = 0; pi < modelParts.length; pi++) {
      const part = modelParts[pi];
      const local = parts[pi].localTriPos;
      const world = m4Multiply(part.normalizedParent, part.localMatrix);
      for (let i = 0; i < local.length; i += 3) {
        const p = m4TransformPoint(world, [local[i], local[i+1], local[i+2]]);
        const d = p[0]*p[0] + p[1]*p[1] + p[2]*p[2];
        if (d > maxSq) maxSq = d;
      }
      if (part.morphTargets) {
        for (const delta of part.morphTargets) {
          for (let i = 0; i < local.length; i += 3) {
            const p = m4TransformPoint(world, [local[i]+delta[i], local[i+1]+delta[i+1], local[i+2]+delta[i+2]]);
            const d = p[0]*p[0] + p[1]*p[1] + p[2]*p[2];
            if (d > maxSq) maxSq = d;
          }
        }
      }
    }
    modelFitRadius = Math.max(0.3, Math.min(3.5, Math.sqrt(maxSq) || 1));
  }
  function parseOBJ(text) {
    const verts = [], tris = [];
    const lines = text.split('\n');
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts[0] === 'v') {
        verts.push([parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3])]);
      } else if (parts[0] === 'f') {
        const idxs = parts.slice(1).map(p => {
          let i = parseInt(p.split('/')[0], 10);
          return i < 0 ? verts.length + i : i - 1;
        });
        for (let i = 1; i < idxs.length - 1; i++) tris.push(verts[idxs[0]], verts[idxs[i]], verts[idxs[i+1]]);
      }
    }
    if (!tris.length) throw new Error('No faces found in OBJ');
    const min = [Infinity,Infinity,Infinity], max = [-Infinity,-Infinity,-Infinity];
    for (const v of verts) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], v[k]); max[k] = Math.max(max[k], v[k]); }
    const size = Math.max(max[0]-min[0], max[1]-min[1], max[2]-min[2]) || 1;
    const scale = 1.8 / size;
    const raw = new Float32Array(tris.length * 3);
    for (let i = 0; i < tris.length; i++) {
      raw[i*3] = tris[i][0]; raw[i*3+1] = tris[i][1]; raw[i*3+2] = tris[i][2];
    }
    // OBJ has no scene graph — one static, unanimated part. Recenter on the mesh's own
    // area-weighted centroid, not the bounding-box center, so it both appears centered in the
    // viewport and orbits around roughly its center of mass; folded into a single shared
    // normalize matrix (applied at render time) rather than baked directly into the vertex data,
    // so OBJ and GLB models go through the exact same rendering path.
    const centroid = computeMeshCentroid(raw);
    const normalizeMatrix = m4FromTRS(
      [-centroid[0]*scale, -centroid[1]*scale, -centroid[2]*scale],
      [0,0,0,1],
      [scale, scale, scale]
    );
    const parts = [{ nodeIndex: -1, localTriPos: raw, parentMatrix: IDENTITY4, localMatrix: IDENTITY4, anim: null }];
    return { parts, normalizeMatrix };
  }
  document.getElementById('objInput')?.addEventListener('change', (e) => {
    const file = (e.target as HTMLInputElement).files[0];
    if (!file || !glOk) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const { parts, normalizeMatrix } = parseOBJ(reader.result as string);
        loadModelParts(parts, normalizeMatrix);
        usingCustomModel = true;
        modelIsGLB = false;
        animTime = 0;
        animPlaying = false;
        document.getElementById('animHint')!.style.display = 'none';
        setGlbWarning(null);
        camQuat = makeInitialCamQuat(); userPanX = 0; userPanY = 0; userScale = 1;
        setSource('3d');
      } catch (err) {
        console.warn('OBJ parse failed:', err);
        alert('Could not read that OBJ file: ' + err.message);
      }
    };
    reader.readAsText(file);
  });
  // ---- GLB (glTF binary) import: multi-part mesh + per-part TRS keyframe animation ----
  let animPlaying = false;
  let animTime = 0;

  function parseGLB(buf) {
    const dv = new DataView(buf);
    if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('Not a .glb file');
    const totalLength = dv.getUint32(8, true);
    let offset = 12, json = null, bin = null;
    while (offset < totalLength) {
      const chunkLen = dv.getUint32(offset, true);
      const chunkType = dv.getUint32(offset + 4, true);
      const start = offset + 8;
      if (chunkType === 0x4e4f534a) json = JSON.parse(new TextDecoder('utf-8').decode(new Uint8Array(buf, start, chunkLen)));
      else if (chunkType === 0x004e4942) bin = buf.slice(start, start + chunkLen);
      offset = start + chunkLen;
    }
    if (!json) throw new Error('No JSON chunk in .glb');
    return { json, bin };
  }

  const GLB_COMPONENT_BYTES = { 5120:1, 5121:1, 5122:2, 5123:2, 5125:4, 5126:4 };
  const GLB_TYPE_COMPONENTS = { SCALAR:1, VEC2:2, VEC3:3, VEC4:4, MAT4:16 };

  function readGLBAccessor(json, bin, idx) {
    const acc = json.accessors[idx];
    const numComp = GLB_TYPE_COMPONENTS[acc.type];
    // A bufferView is optional per the glTF spec — an accessor with none (and no sparse override,
    // which this tool doesn't need to handle for the accessors it reads) is implicitly all zeros.
    // A morph target commonly has one of these: e.g. a target with no actual position delta.
    if (acc.bufferView === undefined) return new Float32Array(acc.count * numComp);
    const bv = json.bufferViews[acc.bufferView];
    const compBytes = GLB_COMPONENT_BYTES[acc.componentType];
    const elemSize = numComp * compBytes;
    const stride = bv.byteStride || elemSize;
    const base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
    const dv = new DataView(bin);
    const out = new Float32Array(acc.count * numComp);
    for (let i = 0; i < acc.count; i++) {
      for (let c = 0; c < numComp; c++) {
        const p = base + i*stride + c*compBytes;
        let v;
        switch (acc.componentType) {
          case 5126: v = dv.getFloat32(p, true); break;
          case 5125: v = dv.getUint32(p, true); break;
          case 5123: v = dv.getUint16(p, true); break;
          case 5122: v = dv.getInt16(p, true); break;
          case 5121: v = dv.getUint8(p); break;
          default: v = dv.getInt8(p);
        }
        out[i*numComp + c] = v;
      }
    }
    return out;
  }

  function glbNodeLocalMatrix(node) {
    if (node.matrix) return new Float32Array(node.matrix);
    return m4FromTRS(node.translation || [0,0,0], node.rotation || [0,0,0,1], node.scale || [1,1,1]);
  }
  // Walks the full glTF scene graph and collects every mesh-bearing node as its own part —
  // rather than only ever reading json.meshes[0].primitives[0], or merging everything into one
  // rigid triangle soup. A Blender export commonly splits a model into several mesh parts (body,
  // eyes, clothing — or, just as often, several independently-animated basic shapes with no
  // shared rig at all), so only taking the first one silently dropped most of the model, and
  // merging them all into one transform couldn't represent parts that move independently.
  // Positions are kept in each node's own local (untransformed) space; parentMatrix is the world
  // matrix of everything above it in the hierarchy, and localMatrix is its own rest-pose local
  // transform — combined at render time so an animated part can be resampled every frame without
  // touching its geometry. Skinned meshes are placed in their bind pose (this tool has no
  // vertex-skinning support), using the mesh node's own transform, not the joints'.
  function collectMeshParts(json, bin) {
    const parts = [];
    if (!json.nodes || !json.nodes.length) return parts;
    // Root = a node no other node lists as a child. Computed directly rather than trusting
    // scene.nodes, because treating every node as an independent root (the old fallback when
    // scene.nodes was missing) let a child get visited before its real parent, applying an
    // identity transform instead of the parent's — corrupting that part's position/scale. A
    // single mis-transformed part can then dominate the bounding box used for centering and
    // auto-scale, shrinking the actual model down to an invisible speck even though triangles
    // were extracted successfully.
    const isChild = new Set();
    for (const node of json.nodes) if (node && node.children) for (const c of node.children) isChild.add(c);
    const roots = json.nodes.map((_, i) => i).filter(i => !isChild.has(i));
    const visited = new Set();

    function visit(nodeIdx, parentMatrix) {
      if (visited.has(nodeIdx)) return; // guards against a malformed/cyclic node graph
      visited.add(nodeIdx);
      const node = json.nodes[nodeIdx];
      if (!node) return;
      const localMatrix = glbNodeLocalMatrix(node);
      const world = m4Multiply(parentMatrix, localMatrix);
      if (node.mesh !== undefined && json.meshes[node.mesh]) {
        const localTriPos = [];
        // morphDeltas[targetIdx] mirrors localTriPos: same length, same per-vertex ordering —
        // each entry is a POSITION *delta* from the base vertex at that same index (that's the
        // glTF convention for morph targets), not an absolute position. Populated alongside
        // localTriPos in the same loop so indexed/expanded ordering can never drift between them.
        const morphDeltas = [];
        for (const prim of json.meshes[node.mesh].primitives) {
          if (prim.attributes.POSITION === undefined) continue;
          if (prim.mode !== undefined && prim.mode !== 4) continue; // triangle lists only
          const positions = readGLBAccessor(json, bin, prim.attributes.POSITION);
          const primTargets = prim.targets || [];
          const targetPositions = primTargets.map((t) => t.POSITION !== undefined ? readGLBAccessor(json, bin, t.POSITION) : null);
          const idxArr = prim.indices !== undefined ? readGLBAccessor(json, bin, prim.indices) : null;
          const vertCount = idxArr ? idxArr.length : positions.length / 3;
          for (let i = 0; i < vertCount; i++) {
            const vi = idxArr ? idxArr[i] : i;
            localTriPos.push(positions[vi*3], positions[vi*3+1], positions[vi*3+2]);
            for (let t = 0; t < targetPositions.length; t++) {
              if (!morphDeltas[t]) morphDeltas[t] = [];
              const tp = targetPositions[t];
              if (tp) morphDeltas[t].push(tp[vi*3], tp[vi*3+1], tp[vi*3+2]);
              else morphDeltas[t].push(0, 0, 0);
            }
          }
        }
        if (localTriPos.length) {
          const morphTargets = morphDeltas.length ? morphDeltas.map((d) => new Float32Array(d)) : null;
          parts.push({ nodeIndex: nodeIdx, localTriPos: new Float32Array(localTriPos), parentMatrix, localMatrix, morphTargets });
        }
      }
      if (node.children) for (const c of node.children) visit(c, world);
    }
    for (const r of roots) visit(r, IDENTITY4);
    return parts;
  }

  // World-space (rest-pose) positions of every part, for bounds/centroid purposes only — the
  // actual GPU data stays in local space (see loadModelParts).
  function partsWorldTriPos(parts) {
    const out = [];
    for (const part of parts) {
      const world = m4Multiply(part.parentMatrix, part.localMatrix);
      for (let i = 0; i < part.localTriPos.length; i += 3) {
        const p = m4TransformPoint(world, [part.localTriPos[i], part.localTriPos[i+1], part.localTriPos[i+2]]);
        out.push(p[0], p[1], p[2]);
      }
    }
    return new Float32Array(out);
  }

  function boundsOf(triPos) {
    const min=[Infinity,Infinity,Infinity], max=[-Infinity,-Infinity,-Infinity];
    for (let i=0;i<triPos.length;i+=3) for (let k=0;k<3;k++){ min[k]=Math.min(min[k],triPos[i+k]); max[k]=Math.max(max[k],triPos[i+k]); }
    return { min, max, rawSize: Math.max(max[0]-min[0], max[1]-min[1], max[2]-min[2]) };
  }
  function firstPrimitivePart(json, bin) {
    const mesh = json.meshes[0];
    const prim = mesh.primitives && mesh.primitives[0];
    if (!prim || prim.attributes.POSITION === undefined) throw new Error('Mesh has no POSITION attribute');
    const positions = readGLBAccessor(json, bin, prim.attributes.POSITION);
    let triPos;
    if (prim.indices === undefined) {
      triPos = positions;
    } else {
      const idxArr = readGLBAccessor(json, bin, prim.indices);
      triPos = new Float32Array(idxArr.length * 3);
      for (let i = 0; i < idxArr.length; i++) {
        const vi = idxArr[i];
        triPos[i*3] = positions[vi*3]; triPos[i*3+1] = positions[vi*3+1]; triPos[i*3+2] = positions[vi*3+2];
      }
    }
    return [{ nodeIndex: -1, localTriPos: triPos, parentMatrix: IDENTITY4, localMatrix: IDENTITY4 }];
  }

  function glbToMeshAndAnim(json, bin) {
    if (!json.meshes || !json.meshes.length) throw new Error('No mesh in .glb');
    let parts = collectMeshParts(json, bin);
    let worldTriPos = parts.length ? partsWorldTriPos(parts) : new Float32Array(0);
    let b = worldTriPos.length ? boundsOf(worldTriPos) : null;
    // If the scene-graph walk came back empty, or came back with an absurd/non-finite extent (a
    // single mis-transformed part dragging the bounding box out to where the real model shrinks
    // to an invisible speck), fall back to just the first primitive, untransformed — that's not
    // as complete a picture, but it's guaranteed visible rather than a blank viewport with no
    // indication of what went wrong.
    if (!parts.length || !isFinite(b.rawSize) || b.rawSize < 1e-6) {
      parts = firstPrimitivePart(json, bin);
      worldTriPos = partsWorldTriPos(parts);
      b = boundsOf(worldTriPos);
    }
    const { rawSize } = b;
    const size = rawSize || 1;
    const normScale = 1.8/size;

    // Flag things this tool can't actually do anything with, so the user finds out from a
    // note in the panel rather than by staring at a blank or unchanged viewport.
    const warnings = [];
    const triCount = worldTriPos.length / 9;
    if (triCount === 0 || !isFinite(rawSize) || rawSize < 1e-6) {
      warnings.push('This model has no visible geometry (empty or a single point) — nothing will render.');
    } else if (triCount > 50000) {
      warnings.push(`High triangle count (${triCount.toLocaleString()}) — this may run slowly.`);
    }
    if (json.materials && json.materials.length) {
      warnings.push("Materials, textures, and vertex colors aren't used — only the shape and animation.");
    }
    if (json.skins && json.skins.length) {
      warnings.push("This model uses skeletal/bone animation (skinning), which isn't supported — it's shown in its bind pose instead of animating.");
    }

    // Recenter+scale the whole assembly as one unit, on its overall area-weighted centroid (not
    // the bounding-box center) — folded into a single shared matrix applied at render time,
    // rather than baked into each part's own vertex data, so every part moves as one coherent
    // rigid group while still allowing individual parts to additionally animate on top of it.
    const centroid = computeMeshCentroid(worldTriPos);
    const normalizeMatrix = m4FromTRS(
      [-centroid[0]*normScale, -centroid[1]*normScale, -centroid[2]*normScale],
      [0,0,0,1],
      [normScale, normScale, normScale]
    );

    // Per-node animation, built from every clip rather than just the first — a file can (and, for
    // the basic-shapes case this is meant to support, commonly does) have several parts each
    // animated by their own clip instead of one shared rig. Every part with a matching node index
    // gets its own animation; anything else keeps its static rest transform. "weights" channels
    // (morph target / shape key animation) are collected separately from translation/rotation/
    // scale — they animate vertex positions directly rather than a node's transform, and have a
    // different shape (one weight per morph target per keyframe, not a fixed 3/4-component vector).
    const nodeAnimByIndex = new Map();
    const nodeMorphAnimByIndex = new Map();
    if (json.animations) {
      for (const a of json.animations) {
        const byNode = new Map();
        for (const ch of a.channels) {
          const path = ch.target.path;
          const sampler = a.samplers[ch.sampler];
          if (path === 'weights') {
            const times = readGLBAccessor(json, bin, sampler.input);
            const values = readGLBAccessor(json, bin, sampler.output);
            const numTargets = times.length > 0 ? values.length / times.length : 0;
            const duration = times[times.length-1] || 0;
            nodeMorphAnimByIndex.set(ch.target.node, { times, values, numTargets, duration: duration || 1 });
            continue;
          }
          if (path !== 'translation' && path !== 'rotation' && path !== 'scale') continue;
          const times = readGLBAccessor(json, bin, sampler.input);
          const values = readGLBAccessor(json, bin, sampler.output);
          if (!byNode.has(ch.target.node)) byNode.set(ch.target.node, {});
          byNode.get(ch.target.node)[path] = { times, values };
        }
        for (const [nodeIdx, channels] of byNode) {
          let duration = 0;
          for (const key of Object.keys(channels)) {
            const times = (channels as any)[key].times;
            duration = Math.max(duration, times[times.length-1] || 0);
          }
          // if more than one clip targets the same node, the last one wins — this tool expects
          // at most one clip per independently-animated part
          nodeAnimByIndex.set(nodeIdx, { channels, duration: duration || 1 });
        }
      }
    }
    for (const part of parts) {
      const node = part.nodeIndex >= 0 ? json.nodes[part.nodeIndex] : null;
      (part as any).anim = part.nodeIndex >= 0 ? nodeAnimByIndex.get(part.nodeIndex) || null : null;
      (part as any).morphAnim = part.nodeIndex >= 0 ? nodeMorphAnimByIndex.get(part.nodeIndex) || null : null;
      const mesh = node && node.mesh !== undefined ? json.meshes[node.mesh] : null;
      (part as any).restWeights = (node && node.weights) || (mesh && mesh.weights) || null;
    }

    return { parts, normalizeMatrix, warnings };
  }

  function sampleGLBChannel(channel, t, numComp) {
    const { times, values } = channel;
    const n = times.length;
    let a = 0, b = 0, f = 0;
    if (t <= times[0]) { a = b = 0; }
    else if (t >= times[n-1]) { a = b = n-1; }
    else { a = 0; while (a < n-1 && times[a+1] < t) a++; b = a+1; f = (t-times[a])/((times[b]-times[a])||1); }
    const out = new Array(numComp);
    for (let c = 0; c < numComp; c++) {
      const va = values[a*numComp+c], vb = values[b*numComp+c];
      out[c] = va + (vb-va)*f;
    }
    return out;
  }

  function m4FromTRS(t, q, s) {
    const x=q[0],y=q[1],z=q[2],w=q[3];
    const x2=x+x,y2=y+y,z2=z+z;
    const xx=x*x2,xy=x*y2,xz=x*z2,yy=y*y2,yz=y*z2,zz=z*z2,wx=w*x2,wy=w*y2,wz=w*z2;
    const sx=s[0],sy=s[1],sz=s[2];
    return new Float32Array([
      (1-(yy+zz))*sx, (xy+wz)*sx, (xz-wy)*sx, 0,
      (xy-wz)*sy, (1-(xx+zz))*sy, (yz+wx)*sy, 0,
      (xz+wy)*sz, (yz-wx)*sz, (1-(xx+yy))*sz, 0,
      t[0], t[1], t[2], 1
    ]);
  }

  // Samples one part's own animation channels at time t (wrapped against the shared timeline
  // every part loops against — see modelAnimDuration) into that part's local TRS matrix. A part
  // whose own channels end before the shared duration just holds its last keyframe for the
  // remainder (sampleGLBChannel already clamps at each end), rather than restarting out of sync
  // with the rest of the model.
  function sampleAnimMatrix(anim, t) {
    const ch = anim.channels;
    const trans = ch.translation ? sampleGLBChannel(ch.translation, t, 3) : [0,0,0];
    const rot = ch.rotation ? sampleGLBChannel(ch.rotation, t, 4) : [0,0,0,1];
    const scl = ch.scale ? sampleGLBChannel(ch.scale, t, 3) : [1,1,1];
    return m4FromTRS(trans, rot, scl);
  }

  // glTF/GLB is always authored Y-up by spec, but this tool's camera treats Z as up (see the
  // [0,0,1] up-vector below) — without correcting for that, an unrotated GLB import lies on
  // its side. Applied as an extra rotation on top of every part's own model matrix (not baked
  // into vertex data at load time) so it also correctly re-orients any TRS animation on the
  // file, which is authored in that same original Y-up space.
  const GLB_AXIS_FIX = m4RotX(Math.PI/2);

  // Camera orbits a fixed target instead of the object rotating in place — smoother to
  // navigate, and it means crease-edge projection and the GL render always agree exactly
  // since both call this same function for their matrices. Returns camera-only matrices now —
  // each part supplies its own model matrix at render time (see renderWebGLFrame).
  const CAMERA_FOV = 45 * Math.PI / 180;
  // Margin so an uploaded model doesn't touch the frame edges while orbiting — enough room to
  // rotate freely without clipping, without leaving it looking small/lost in the viewport.
  const FIT_PADDING = 1.35;
  function computeCameraMatrices() {
    const baseZ = usingCustomModel ? 0 : 0.85;
    const proj = m4Perspective(CAMERA_FOV, glCanvasVis.width/glCanvasVis.height, 0.1, 20);
    const target = [-userPanX*2, -userPanY*2, baseZ];
    // Uploaded models are recentered on their own overall centroid at load time (see
    // computeMeshCentroid), so `target` above already sits at that same center for them —
    // meaning modelFitRadius (measured from that same origin) directly gives the distance
    // needed to fit the model in frame, regardless of its shape or original scale. The
    // procedural flower keeps its own hand-tuned distance: it isn't recentered the same way,
    // so its coordinate origin (the stem base) isn't where the camera is actually aimed.
    const baseRadius = usingCustomModel
      ? (modelFitRadius / Math.sin(CAMERA_FOV / 2)) * FIT_PADDING
      : 4.5;
    const radius = baseRadius / Math.max(0.15, userScale);
    // Both the eye offset and the up vector are derived from the same orbit quaternion (see
    // the quaternion camera orbit helpers above) — they're guaranteed to stay perpendicular no
    // matter how the camera has been spun, so this never hits the degenerate-basis case a
    // fixed up vector eventually would.
    const eyeOffset = qRotateVec(camQuat, [0, -radius, 0]);
    const eye = [target[0]+eyeOffset[0], target[1]+eyeOffset[1], target[2]+eyeOffset[2]];
    const up = qRotateVec(camQuat, [0, 0, 1]);
    const view = m4LookAt(eye, target, up);
    return { proj, view, eye, target };
  }

  const GLB_SIZE_WARN_BYTES = 20 * 1024 * 1024; // 20MB — a browser-side per-frame renderer, not a game engine
  function setGlbWarning(text) {
    const el = document.getElementById('glbWarnHint')!;
    if (text) { el.textContent = text; (el as HTMLElement).style.display = 'block'; }
    else { el.textContent = ''; (el as HTMLElement).style.display = 'none'; }
  }
  document.getElementById('glbInput')?.addEventListener('change', (e) => {
    const file = (e.target as HTMLInputElement).files[0];
    if (!file || !glOk) return;
    setGlbWarning(null);
    const fileWarnings = [];
    if (file.size > GLB_SIZE_WARN_BYTES) {
      fileWarnings.push(`Large file (${(file.size/1024/1024).toFixed(1)}MB) — parsing or playback may be slow.`);
    }
    const reader = new FileReader();
    reader.onload = () => applyGLB(reader.result as ArrayBuffer, fileWarnings);
    reader.readAsArrayBuffer(file);
  });
  // Shared by the file picker and the built-in preset models served from /public/models.
  function applyGLB(buf: ArrayBuffer, fileWarnings: string[] = []) {
    try {
      const { json, bin } = parseGLB(buf);
      const { parts, normalizeMatrix, warnings } = glbToMeshAndAnim(json, bin);
      loadModelParts(parts, normalizeMatrix);
      usingCustomModel = true;
      modelIsGLB = true;
      animTime = 0;
      animPlaying = false;
      document.getElementById('animPlayBtn')!.textContent = '▶ Play animation';
      document.getElementById('animPlayBtn')!.classList.remove('active');
      (document.getElementById('animHint') as HTMLElement)!.style.display = hasAnimation ? 'block' : 'none';
      camQuat = makeInitialCamQuat(); userPanX = 0; userPanY = 0; userScale = 1;
      setSource('3d');
      setGlbWarning(fileWarnings.concat(warnings).join(' ') || null);
    } catch (err) {
      console.warn('GLB parse failed:', err);
      alert('Could not read that .glb file: ' + err.message);
      setGlbWarning(null);
    }
  }
  document.querySelectorAll<HTMLElement>('[data-preset-glb]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!glOk) return;
      setGlbWarning(null);
      try {
        const res = await fetch(btn.dataset.presetGlb!);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        applyGLB(await res.arrayBuffer());
      } catch (err) {
        console.warn('Preset model load failed:', err);
        alert('Could not load the preset model: ' + err.message);
      }
    });
  });
  document.getElementById('animPlayBtn')?.addEventListener('click', (e) => {
    animPlaying = !animPlaying;
    const t = e.target as HTMLElement;
    t.textContent = animPlaying ? '⏸ Pause animation' : '▶ Play animation';
    t.classList.toggle('active', animPlaying);
  });

  let lightIntensity = 1.15, lightContrast = 0.85;
  glOk = initWebGL();

  // ---- interactive orbit / pan / scale state ----
  let camQuat = makeInitialCamQuat();
  let userPanX = 0, userPanY = 0, userScale = 1;
  let dragging = null, lastPX = 0, lastPY = 0;
  function beginDrag(clientX, clientY, isPan) {
    dragging = isPan ? 'pan' : 'orbit';
    lastPX = clientX; lastPY = clientY;
  }
  function moveDrag(clientX, clientY) {
    if (!dragging) return;
    const dx = clientX - lastPX, dy = clientY - lastPY;
    lastPX = clientX; lastPY = clientY;
    if (dragging === 'orbit') {
      // Yaw always turns around the fixed world-up axis (no roll drift); pitch always turns
      // around the camera's own current right axis, recomputed after the yaw step so both
      // deltas land correctly within the same frame — see the quaternion camera orbit helpers.
      camQuat = qNormalize(qMultiply(qFromAxisAngle([0,0,1], dx * 0.01), camQuat));
      const rightAxis = qRotateVec(camQuat, [1,0,0]);
      camQuat = qNormalize(qMultiply(qFromAxisAngle(rightAxis, dy * 0.01), camQuat));
    } else {
      userPanX += dx * 0.0026;
      userPanY -= dy * 0.0026;
    }
  }
  function endDrag() { dragging = null; }

  glCanvasVis.addEventListener('mousedown', (e) => {
    e.preventDefault();
    beginDrag(e.clientX, e.clientY, e.button === 2 || e.shiftKey);
  });
  window.addEventListener('mousemove', (e) => moveDrag(e.clientX, e.clientY));
  window.addEventListener('mouseup', endDrag);

  glCanvasVis.addEventListener('touchstart', (e) => {
    if (e.touches.length) { e.preventDefault(); beginDrag(e.touches[0].clientX, e.touches[0].clientY, e.touches.length > 1); }
  }, { passive: false });
  window.addEventListener('touchmove', (e) => {
    if (dragging && e.touches.length) { e.preventDefault(); moveDrag(e.touches[0].clientX, e.touches[0].clientY); }
  }, { passive: false });
  window.addEventListener('touchend', endDrag);

  glCanvasVis.addEventListener('wheel', (e) => {
    e.preventDefault();
    userScale = Math.max(0.15, Math.min(8, userScale * (1 - e.deltaY * 0.001)));
  }, { passive: false });
  glCanvasVis.addEventListener('contextmenu', (e) => e.preventDefault());

  // lightIntensity / lightContrast are sliders, driven from React state — see the returned
  // controller at the bottom of this function.

  // forceGlass overrides which shader program this particular call uses, independent of the
  // live renderMode — the orbit viewport (glCanvasVis) always shows the plain lit look, so in
  // Liquid Glass mode masterLoop renders the glass pass here first (forceGlass=true) just to
  // capture it for the 2D output panel, then immediately calls this again with forceGlass=false
  // to put the always-visible orbit canvas back to the unaffected render.
  function renderWebGLFrame(forceGlass?: boolean) {
    gl.viewport(0, 0, glCanvasVis.width, glCanvasVis.height);
    gl.clearColor(0.024, 0.024, 0.031, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const { proj, view, eye } = computeCameraMatrices();
    const t = hasAnimation && modelAnimDuration > 0 ? animTime % modelAnimDuration : 0;

    const isGlass = forceGlass !== undefined ? forceGlass : renderMode === 'glass';
    const prog = isGlass ? glProgramGlass : glProgram;
    const uniforms = isGlass ? glUniformsGlass : glUniforms;
    gl.useProgram(prog);
    const loc = gl.getAttribLocation(prog, 'aPos');
    const nloc = gl.getAttribLocation(prog, 'aNormal');
    gl.enableVertexAttribArray(loc);
    gl.enableVertexAttribArray(nloc);
    if (isGlass) {
      const [tr, tg, tb] = hexToRgb01(glassTint);
      gl.uniform3f(uniforms.uTintColor, tr, tg, tb);
      gl.uniform3f(uniforms.uLightDir, 0.5, -0.6, 0.9);
      gl.uniform3f(uniforms.uEyePos, eye[0], eye[1], eye[2]);
      gl.uniform1f(uniforms.uRoughness, glassRoughness);
      gl.uniform1f(uniforms.uFresnelPower, glassFresnelPower);
      gl.uniform1f(uniforms.uSpecularAmt, glassSpecularAmt);
      gl.uniform1f(uniforms.uDepthTint, glassDepthTint);
    } else {
      gl.uniform3f(uniforms.uBaseColor, 0.66, 0.58, 0.82);
      gl.uniform3f(uniforms.uLightDir, 0.5, -0.6, 0.9);
      gl.uniform3f(uniforms.uFillDir, -0.45, 0.5, -0.35);
      gl.uniform3f(uniforms.uEyePos, eye[0], eye[1], eye[2]);
      gl.uniform1f(uniforms.uLightIntensity, lightIntensity);
      gl.uniform1f(uniforms.uLightContrast, lightContrast);
    }

    // Each part supplies its own local-or-animated transform, composed with its place in the
    // scene graph and the model's shared recenter/scale — a static part and an animated part
    // sitting right next to it are drawn with exactly the same pipeline, just a different
    // localOrAnim matrix, so nothing needs to special-case "does this model have animation".
    for (const part of modelParts) {
      const localOrAnim = part.anim ? sampleAnimMatrix(part.anim, t) : part.localMatrix;
      let model = m4Multiply(part.normalizedParent, localOrAnim);
      if (modelIsGLB) model = m4Multiply(GLB_AXIS_FIX, model);
      const mvp = m4Multiply(proj, m4Multiply(view, model));

      // Morph target (shape key) animation deforms this part's actual vertex positions — re-blend
      // and re-upload them every frame, on top of (independent of) whatever rigid transform is
      // also being applied above. Only targets with a non-negligible weight are summed: the
      // triangular keyframing a per-frame shape-key bake uses means at most ~2 targets are ever
      // active at once, so this stays cheap regardless of how many total targets the part has.
      if (part.morphTargets && part.morphAnim) {
        const weights = sampleGLBChannel(part.morphAnim, t, part.morphAnim.numTargets);
        const blended = part.blendScratch;
        blended.set(part.basePositions);
        for (let k = 0; k < weights.length; k++) {
          const w = weights[k];
          if (w < 0.0005 && w > -0.0005) continue;
          const delta = part.morphTargets[k];
          if (!delta) continue;
          for (let i = 0; i < blended.length; i++) blended[i] += delta[i] * w;
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, part.posBuf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, blended);
        gl.bindBuffer(gl.ARRAY_BUFFER, part.normalBuf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, computeFlatNormals(blended));
      }

      gl.bindBuffer(gl.ARRAY_BUFFER, part.posBuf);
      gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, part.normalBuf);
      gl.vertexAttribPointer(nloc, 3, gl.FLOAT, false, 0, 0);
      gl.uniformMatrix4fv(uniforms.uMVP, false, mvp);
      gl.uniformMatrix4fv(uniforms.uModel, false, model);
      gl.drawArrays(gl.TRIANGLES, 0, part.vertCount);
    }
  }

  function flowerInsideFlat(u, v) {
    const bx=0, by=-0.32, du=u-bx, dv=v-by;
    const rBloom=Math.hypot(du,dv), aBloom=Math.atan2(dv,du);
    const petalR = 0.30 + 0.42*Math.pow(Math.max(0,Math.cos(aBloom*4)),0.7);
    if (rBloom < Math.max(petalR,0.16)) return true;
    if (Math.abs(u) < 0.045 && v > by+0.05 && v < 0.92) return true;
    for (const s of [1,-1]) { const dlu=(u-s*0.30)*s, dlv=v-0.28; if (Math.hypot(dlu*1.6,dlv*2.4) < 0.20) return true; }
    return false;
  }

  let sourceMode = '3d';
  let externalMask = null;
  let externalLumGrid = null;

  document.getElementById('src3d')?.addEventListener('click', () => setSource('3d'));
  document.getElementById('srcImage')?.addEventListener('click', () => setSource('image'));

  function setSource(mode) {
    sourceMode = mode;
    ['src3d','srcImage'].forEach(id => document.getElementById(id)!.classList.remove('active'));
    document.getElementById('src' + (mode==='3d'?'3d':mode.charAt(0).toUpperCase()+mode.slice(1)))!.classList.add('active');
    (document.getElementById('uploadRow') as HTMLElement)!.style.display = mode === '3d' ? 'none' : 'flex';
    (glCanvasVis as HTMLElement).style.opacity = mode === '3d' ? '1' : '0.35';
    if (mode === '3d' && !glOk) externalMask = null;
  }

  document.getElementById('pngInput')?.addEventListener('change', (e) => {
    const file = (e.target as HTMLInputElement).files[0]; if (!file) return;
    const img = new Image();
    img.onload = () => { externalMask = sampleImageToMask(img, cols(), rows(), 'alpha'); setSource('image'); };
    img.src = URL.createObjectURL(file);
  });

  // Reused for both sampling functions below instead of creating a fresh canvas (and 2D
  // context) on every call — sampleLitGrid runs once per rendered frame while a 3D model is
  // shown, and allocating a new canvas backing store 60 times a second outpaces how fast some
  // browsers reclaim them, which is what made the tab gradually slow down the longer it ran.
  const sampleScratch = document.createElement('canvas');

  // Holds a still copy of the Liquid Glass render each frame — glCanvasVis itself gets
  // overwritten back to the plain lit look right after (see masterLoop), so render2D() reads
  // the glass look from here instead of from the live WebGL canvas.
  const glassScratch = document.createElement('canvas');
  const glassScratchCtx = glassScratch.getContext('2d')!;

  function sampleImageToMask(src, c, r, mode) {
    sampleScratch.width = c; sampleScratch.height = r;
    const octx = sampleScratch.getContext('2d')!;
    octx.clearRect(0,0,c,r);
    const iw = src.videoWidth || src.naturalWidth || src.width;
    const ih = src.videoHeight || src.naturalHeight || src.height;
    const scale = Math.min(c/iw, r/ih);
    const dw = iw*scale, dh = ih*scale;
    octx.drawImage(src, (c-dw)/2, (r-dh)/2, dw, dh);
    const data = octx.getImageData(0,0,c,r).data;
    const mask = new Uint8Array(c*r);
    const bg = [6, 6, 8]; // matches gl.clearColor(0.024,0.024,0.031) used by the 3D viewport
    for (let j=0;j<r;j++) for (let i=0;i<c;i++) {
      const idx=(j*c+i)*4;
      if (mode === 'alpha') { mask[j*c+i] = data[idx+3] > 40 ? 1 : 0; }
      else if (mode === 'bgdist') {
        const dr = data[idx]-bg[0], dg = data[idx+1]-bg[1], db = data[idx+2]-bg[2];
        mask[j*c+i] = Math.sqrt(dr*dr+dg*dg+db*db) > 22 ? 1 : 0;
      } else {
        const lum = 0.299*data[idx]+0.587*data[idx+1]+0.114*data[idx+2];
        mask[j*c+i] = lum > 40 ? 1 : 0;
      }
    }
    return mask;
  }

  function sampleLitGrid(src, c, r) {
    sampleScratch.width = c; sampleScratch.height = r;
    const octx = sampleScratch.getContext('2d')!;
    octx.clearRect(0,0,c,r);
    const iw = src.videoWidth || src.naturalWidth || src.width;
    const ih = src.videoHeight || src.naturalHeight || src.height;
    const scale = Math.min(c/iw, r/ih);
    const dw = iw*scale, dh = ih*scale;
    octx.drawImage(src, (c-dw)/2, (r-dh)/2, dw, dh);
    const data = octx.getImageData(0,0,c,r).data;
    const mask = new Uint8Array(c*r);
    const lum = new Float32Array(c*r);
    const bg = [6, 6, 8]; // matches gl.clearColor(0.024,0.024,0.031) used by the 3D viewport
    for (let j=0;j<r;j++) for (let i=0;i<c;i++) {
      const idx=(j*c+i)*4;
      const dr = data[idx]-bg[0], dg = data[idx+1]-bg[1], db = data[idx+2]-bg[2];
      mask[j*c+i] = Math.sqrt(dr*dr+dg*dg+db*db) > 22 ? 1 : 0;
      lum[j*c+i] = (0.299*data[idx]+0.587*data[idx+1]+0.114*data[idx+2]) / 255;
    }
    return { mask, lum };
  }

  function distanceTransform(seedGrid, c, r) {
    const INF = 1e9;
    const dist = new Float32Array(c*r).fill(INF);
    for (let i=0;i<c*r;i++) if (seedGrid[i]) dist[i]=0;
    const D1=1, D2=1.4142135;
    for (let j=0;j<r;j++) for (let i=0;i<c;i++) {
      const idx=j*c+i; let d=dist[idx];
      if (i>0) d=Math.min(d,dist[idx-1]+D1);
      if (j>0) d=Math.min(d,dist[idx-c]+D1);
      if (i>0&&j>0) d=Math.min(d,dist[idx-c-1]+D2);
      if (i<c-1&&j>0) d=Math.min(d,dist[idx-c+1]+D2);
      dist[idx]=d;
    }
    for (let j=r-1;j>=0;j--) for (let i=c-1;i>=0;i--) {
      const idx=j*c+i; let d=dist[idx];
      if (i<c-1) d=Math.min(d,dist[idx+1]+D1);
      if (j<r-1) d=Math.min(d,dist[idx+c]+D1);
      if (i<c-1&&j<r-1) d=Math.min(d,dist[idx+c+1]+D2);
      if (i>0&&j<r-1) d=Math.min(d,dist[idx+c-1]+D2);
      dist[idx]=d;
    }
    return dist;
  }

  let cellSize = 130, dissolveSpread = 0.22, dustAmt = 0.30, edgeRandomness = 0.35, asciiAmt = 0.25, asciiSize = 1.0;
  let dotScale = 1.05, dotGamma = 0.85, dotShape = 'circle';
  let glowAmt = 0.6, glowSize = 1.0;

  // Color dispersion glitch: a brief burst of a handful of horizontal bands — like a
  // data-corrupted scanline read — rather than shifting the whole frame. Each band is cleared
  // and redrawn from a color-split, ASCII-shaped version of the frame, each channel nudged by
  // a single offset (no repeated/trailing copies — those filled the gaps between shapes with
  // solid color, which read as an opaque background bar instead of individually glitched
  // shapes). Everything outside the bands stays exactly as drawCells rendered it.
  let glitchEnabled = false;
  let glitchFrequency = 0.5; // average bursts per second
  let glitchIntensity = 10;  // max horizontal streak offset, px
  let glitchDuration = 130;  // burst length, ms
  let glitchColors = ['#ff2050', '#20ff90', '#3090ff'];
  let glitchArtifactSize = 0.7; // size of every shape drawn inside the glitch (ascii or mixed-in base shape), independent of dotScale
  const GLITCH_CH_SCALE = [1, 0.65, 0.85]; // relative offset per channel, for the color fringing
  const GLITCH_FEATHER = 0.35; // base edge softness, as a fraction of each band's height
  let glitchOrganic = 0.5; // 0 = clean straight-edged band, 1 = thick, wavy, blob-like edges
  let glitchActive = false, glitchUntil = 0, lastGlitchCheckMs = 0;
  let glitchManualHold = false; // true once "Reseed glitch" fires while the scene is motionless
  let glitchBands = [];
  // The ASCII-shaped snapshot + tinted copies (see drawColorDispersionGlitch) used to be rebuilt
  // on every single frame a burst was active — a full extra pass over the whole grid (fillText
  // is one of Canvas2D's slower operations) plus 3 full-canvas composites, every frame, for the
  // whole ~130ms+ burst. A burst is short and the corrupted look doesn't need to change frame to
  // frame within it, so that content is now only regenerated when a new burst actually starts;
  // this flag tracks that. Each band's own fully-composited layer (see ensureBandLayer) is
  // cached the same way, keyed off the band object itself rather than this flag, since bands
  // are fresh objects every burst anyway.
  let glitchContentDirty = true;
  const glitchAsciiSnap = document.createElement('canvas');
  const glitchTints = [document.createElement('canvas'), document.createElement('canvas'), document.createElement('canvas')];
  const glitchMaskScratch = document.createElement('canvas'); // reused per band while building its organic mask
  function generateGlitchBands() {
    const numBands = 2 + Math.floor(Math.random()*5);
    const bands = [];
    for (let b = 0; b < numBands; b++) {
      const baseHeight = 0.02 + Math.random()*0.07; // thicker baseline than the old 0.012-0.062
      bands.push({
        y0: Math.random(),                                    // fraction of canvas height
        height: baseHeight * (1 + glitchOrganic * (0.5 + Math.random())), // organic amount thickens further
        mag: glitchIntensity * (0.6 + Math.random()*1.3) * (Math.random() < 0.5 ? -1 : 1),
        wobbleSeed: Math.random() * 1000, // this band's own organic-edge noise phase
      });
    }
    return bands;
  }
  // A model that isn't actually animating (a static OBJ, or a GLB with its animation paused)
  // renders the exact same frame every tick, so continuing to auto-trigger bursts there just
  // reads as random flicker on what should be a still image — there's no ongoing motion for a
  // "random moment" to interrupt. So auto-triggering only runs while a GLB animation is
  // actually playing; otherwise whatever glitch state is already showing (on or off) just
  // holds, and "Reseed glitch" is how you deliberately pick a new one.
  function isSceneMotionless() {
    return !(sourceMode === '3d' && animPlaying);
  }
  function maybeTriggerGlitch(nowMs) {
    if (!glitchEnabled) { glitchActive = false; glitchManualHold = false; lastGlitchCheckMs = nowMs; return; }
    if (isSceneMotionless()) { lastGlitchCheckMs = nowMs; return; }
    if (glitchManualHold) { glitchManualHold = false; glitchActive = false; } // motion resumed: hand back to normal auto-triggering
    if (glitchActive) {
      if (nowMs > glitchUntil) glitchActive = false;
      return;
    }
    // frame-rate independent: probability scales with real elapsed time, not frame count,
    // so "bursts per second" means the same thing whether the tab is running at 30fps or 60fps
    const dt = lastGlitchCheckMs ? (nowMs - lastGlitchCheckMs) / 1000 : 0;
    lastGlitchCheckMs = nowMs;
    if (Math.random() < Math.min(0.9, glitchFrequency * dt)) {
      glitchActive = true;
      glitchUntil = nowMs + glitchDuration * (0.7 + Math.random()*0.6);
      glitchBands = generateGlitchBands();
      glitchContentDirty = true;
    }
  }
  // Splits the frame into three colored, ASCII-shaped copies, each nudged by a single offset,
  // combined into a band-sized layer that's then feathered (top/bottom alpha ramp) before being
  // composited onto the frame. Nothing is erased first — the original content stays underneath
  // everywhere, so at full strength (band center) the glitch layer fully covers it, and at the
  // band edges it fades out, cross-fading smoothly back into the untouched original instead of
  // cutting off sharply. That also means it's naturally correct for both the opaque live canvas
  // and the transparent PNG export, with no separate case needed for either.
  function drawColorDispersionGlitch(targetCtx, w, h, bandsOverride?) {
    // an ASCII-shaped render of this same frame, kept transparent outside the actual shapes —
    // only ever shown inside the glitch bands, so the shape-break reads as "this strip
    // corrupted", not a global shape change. Sized independently of the normal dot scale via
    // glitchArtifactSize, so the glyphs can be tuned smaller without affecting the base render.
    // Regenerated only when a new burst starts (or the target size changed, e.g. switching into
    // a still/frame export) — see glitchContentDirty — not on every frame of an active burst.
    const sizeChanged = glitchAsciiSnap.width !== w || glitchAsciiSnap.height !== h;
    if (glitchContentDirty || sizeChanged) {
      glitchAsciiSnap.width = w; glitchAsciiSnap.height = h;
      const actx = glitchAsciiSnap.getContext('2d')!;
      drawCells(actx, w, h, 'ascii', glitchArtifactSize);

      for (let ci = 0; ci < 3; ci++) {
        const t = glitchTints[ci];
        t.width = w; t.height = h;
        const tctx = t.getContext('2d')!;
        tctx.drawImage(glitchAsciiSnap, 0, 0);
        // 'source-atop' recolors only the pixels the ascii shapes actually cover, keeping their
        // alpha — 'multiply' looked identical live (the canvas is opaque everywhere there) but
        // was secretly making the whole tint layer fully opaque, which is what turned into black
        // bars once the destination (the PNG export) actually had transparency to lose.
        tctx.globalCompositeOperation = 'source-atop';
        tctx.fillStyle = glitchColors[ci];
        tctx.fillRect(0, 0, w, h);
      }
      glitchContentDirty = false;
    }

    for (const band of (bandsOverride || glitchBands)) {
      ensureBandLayer(band, w, h);
      const y0 = Math.round(band.y0 * h);
      // composite the cached, already-feathered band layer onto the frame — where it's
      // transparent (edges, gaps between shapes), the original already-rendered content shows
      // through untouched
      targetCtx.drawImage(band._layer, 0, y0);
    }
  }
  // Builds (and caches on the band object itself) one band's fully-composited layer: the three
  // channel-shifted tinted copies, masked by an organic, blurred, noise-wavy silhouette instead
  // of a crisp rectangle — a flat gradient feather always read as a clean scanline no matter how
  // "amorphous" glitchOrganic was set, since only the top/bottom edges varied and only linearly.
  // This varies per horizontal position too, and picking up the blur along the way is what makes
  // higher organic amounts look thicker/softer/blob-like rather than just wavier. At organic=0
  // the wobble amplitude is 0 (a flat edge) but a small base blur still applies, so the effect
  // never goes back to a perfectly hard-edged rectangle. Only rebuilt the first time a given band
  // is drawn (a fresh band object each burst) — every later frame in the same burst just reuses it.
  function ensureBandLayer(band, w, h) {
    const y0 = Math.round(band.y0 * h);
    const bh = Math.max(1, Math.round(band.height * h));
    if (band._layer && band._layerW === w && band._layerH === bh) return;

    const layer = band._layer || document.createElement('canvas');
    layer.width = w; layer.height = bh;
    const lctx = layer.getContext('2d')!;
    lctx.clearRect(0, 0, w, bh);
    lctx.globalCompositeOperation = 'lighter';
    for (let ci = 0; ci < 3; ci++) {
      const dx = band.mag * GLITCH_CH_SCALE[ci];
      lctx.drawImage(glitchTints[ci], 0, y0, w, bh, dx, 0, w, bh);
    }

    glitchMaskScratch.width = w; glitchMaskScratch.height = bh;
    const mctx = glitchMaskScratch.getContext('2d')!;
    mctx.clearRect(0, 0, w, bh);
    const segs = 12;
    const wobbleAmp = bh * 0.9 * glitchOrganic;
    mctx.beginPath();
    for (let i = 0; i <= segs; i++) {
      const x = (i / segs) * w;
      const topY = wobbleAmp * (hashNoise(i * 0.6, band.wobbleSeed, 3) - 0.5);
      if (i === 0) mctx.moveTo(x, topY); else mctx.lineTo(x, topY);
    }
    for (let i = segs; i >= 0; i--) {
      const x = (i / segs) * w;
      const botY = bh - wobbleAmp * (hashNoise(i * 0.6, band.wobbleSeed + 500, 3) - 0.5);
      mctx.lineTo(x, botY);
    }
    mctx.closePath();
    mctx.fillStyle = '#fff';
    const blurPx = Math.max(1, bh * GLITCH_FEATHER * (0.6 + glitchOrganic));
    mctx.filter = `blur(${blurPx}px)`;
    mctx.fill();
    mctx.filter = 'none';

    lctx.globalCompositeOperation = 'destination-in';
    lctx.drawImage(glitchMaskScratch, 0, 0);
    lctx.globalCompositeOperation = 'source-over';

    band._layer = layer;
    band._layerW = w;
    band._layerH = bh;
  }
  // glitchEnabled (switch) and glitchFreq/glitchIntensity/glitchDuration/glitchArtifactSize
  // (sliders) are driven from React state — see the returned controller at the bottom of
  // this function. Colors stay native <input type="color">, wired below as before.
  ['glitchColor0', 'glitchColor1', 'glitchColor2'].forEach((id, idx) => {
    document.getElementById(id)?.addEventListener('input', (e) => {
      glitchColors[idx] = (e.target as HTMLInputElement).value;
      glitchContentDirty = true; // reflect the new color immediately rather than next burst
    });
  });
  document.getElementById('glitchReseedBtn')?.addEventListener('click', () => {
    glitchEnabled = true;
    (document.getElementById('glitchEnabled') as HTMLInputElement).checked = true;
    glitchBands = generateGlitchBands();
    glitchActive = true;
    glitchContentDirty = true;
    glitchManualHold = true; // holds this look until the model starts actually animating again
  });
  const asciiGlyphs = ['+', '-', 'x'];
  let cells: any[] = [];
  let colsN = cellSize, rowsN = Math.round(cellSize * (CH/CW));
  function cols(){ return colsN; }
  function rows(){ return rowsN; }

  function buildGrid() {
    colsN = cellSize;
    rowsN = Math.round(cellSize * (CH/CW));
    const c = colsN, r = rowsN;
    const inside = new Uint8Array(c*r);

    if (externalMask && externalMask.length === c*r) {
      for (let k=0;k<c*r;k++) inside[k] = externalMask[k];
    } else {
      for (let i=0;i<c;i++) {
        const u=(i/c-0.5)*2.3;
        for (let j=0;j<r;j++) {
          const v=(j/r-0.5)*2.3*(CH/CW)*(c/r);
          inside[j*c+i] = flowerInsideFlat(u,v) ? 1 : 0;
        }
      }
    }

    const insideSeed = new Uint8Array(c*r);
    for (let k=0;k<c*r;k++) insideSeed[k] = inside[k] ? 1 : 0;
    const distToInside = distanceTransform(insideSeed, c, r);

    const maxR = Math.max(c, r);
    const bandPxBase = Math.max(1.5, maxR * dissolveSpread);
    const seedOff = (seed % 10000) * 0.01;

    // Edge accent colors were removable-section-only controls (palette swatches + accent
    // amount) — with no UI left to configure them, every cell just uses the body color.
    function resolveAccent() {
      return null;
    }

    cells = [];
    for (let i=0;i<c;i++) for (let j=0;j<r;j++) {
      const idx = j*c+i;

      // coarse, spatially-smooth hash so nearby cells share similar band width (organic, not per-pixel noise)
      const bandNoise = hashNoise(Math.floor(i/4) + seedOff, Math.floor(j/4) + seedOff, 77);
      const bandPx = Math.max(1.2, bandPxBase * (1 + edgeRandomness * 1.3 * (bandNoise*2 - 1)));

      if (inside[idx]) {
        // True halftone: dot size follows local brightness directly — bright surface = big
        // dot, dark surface = small/near-invisible dot — instead of a uniform fill that only
        // shrinks near the silhouette edge. A little per-cell jitter keeps the grain organic.
        const lum = externalLumGrid ? externalLumGrid[idx] : 0.65;
        const jitter = 0.9 + hashNoise(i, j, 5) * 0.2;
        const sizeT = Math.pow(Math.max(0, Math.min(1, lum)), dotGamma) * jitter;
        cells.push({ i, j, kind:'dot', sizeT, accentColor: resolveAccent(i,j,idx) });
      } else {
        const distIn = distToInside[idx];
        const bandDust = bandPx * (0.3 + 0.5*Math.max(dustAmt, asciiAmt));
        if (distIn > bandDust) continue;
        const proximity = Math.max(0, 1 - distIn/bandDust);

        if (asciiAmt > 0.001) {
          const asciiProb = proximity * (0.15 + 0.6*hashNoise(i,j,61)) * asciiAmt;
          if (hashNoise(i + seedOff, j + seedOff, 66) < asciiProb) {
            const glyphRoll = hashNoise(i, j, 71);
            const glyph = asciiGlyphs[Math.min(2, Math.floor(glyphRoll * 3))];
            cells.push({ i, j, kind:'ascii', glyph, accentColor: resolveAccent(i,j,idx) });
            continue;
          }
        }

        const dustProb = proximity * (0.15 + 0.6*hashNoise(i,j,9)) * dustAmt;
        if (hashNoise(i + seedOff, j + seedOff, 55) > dustProb) continue;
        const dustSize = 0.3 + 0.7*hashNoise(i,j,12);
        cells.push({ i, j, kind:'dust', sizeT: dustSize, accentColor: resolveAccent(i,j,idx) });
      }
    }
  }

  // Draws one halftone unit at (cx,cy) with the chosen base shape, sized by `extent` (roughly
  // a diameter — a circle of that diameter, a square of that side, or an ASCII glyph of about
  // that cap-height). i/j pick a stable-per-cell glyph for the 'ascii' shape.
  function drawShape(targetCtx, shape, cx, cy, extent, i, j) {
    if (extent < 0.24) return;
    if (shape === 'square') {
      targetCtx.fillRect(cx - extent/2, cy - extent/2, extent, extent);
    } else if (shape === 'ascii') {
      const glyph = asciiGlyphs[Math.min(2, Math.floor(hashNoise(i, j, 71) * 3))];
      targetCtx.font = 'bold ' + Math.round(extent*1.15) + 'px ui-monospace, Consolas, monospace';
      targetCtx.textAlign = 'center';
      targetCtx.textBaseline = 'middle';
      targetCtx.fillText(glyph, cx, cy + extent*0.06);
    } else {
      targetCtx.beginPath();
      targetCtx.arc(cx, cy, extent/2, 0, Math.PI*2);
      targetCtx.fill();
    }
  }

  function drawCells(targetCtx, targetW, targetH, shapeOverride?, dotScaleOverride?) {
    const c=colsN;
    const footW = targetW/c;
    const effDotScale = dotScaleOverride != null ? dotScaleOverride : dotScale;
    // When a shape override is active (currently only the glitch effect's corrupted snapshot —
    // see drawColorDispersionGlitch), mix in some cells at the model's own normal base shape
    // instead of forcing every cell to the override — reads as "part of the corruption still
    // looks like the real thing" rather than a uniform wall of ASCII text. Both the override and
    // the mixed-in base shape share the same (glitch-controlled) scale, so "artifact size" reads
    // as one consistent control regardless of which shape a given cell landed on. A per-cell hash
    // keeps the mix stable for as long as this snapshot is cached, instead of re-rolling (and
    // visibly changing) every time it's redrawn.
    const mixShapes = !!shapeOverride && shapeOverride !== dotShape;
    // Shared by both the main pass below and the glow pass, so a cell's shape choice is
    // identical in both — a mismatch here previously threw a ReferenceError in the glow pass.
    function cellShape(cell) {
      const useBaseShape = mixShapes && hashNoise(cell.i, cell.j, 93) < 0.5;
      return useBaseShape ? dotShape : (shapeOverride || dotShape);
    }
    let rendered = 0;

    for (const cell of cells) {
      const px = cell.i*footW, py = cell.j*footW + targetH*0.02;
      const cx = px + footW/2, cy = py + footW/2;
      const shape = cellShape(cell);

      if (cell.kind === 'dot') {
        targetCtx.fillStyle = cell.accentColor || bodyColor;
        drawShape(targetCtx, shape, cx, cy, footW*effDotScale*cell.sizeT, cell.i, cell.j);
      } else if (cell.kind === 'ascii') {
        targetCtx.fillStyle = asciiColorMode === 'fixed' ? asciiColor : (cell.accentColor || bodyColor);
        targetCtx.font = 'bold ' + Math.round(footW*0.95*asciiSize) + 'px ui-monospace, Consolas, monospace';
        targetCtx.textAlign = 'center';
        targetCtx.textBaseline = 'middle';
        targetCtx.fillText(cell.glyph, cx, cy + footW*0.04);
      } else {
        targetCtx.fillStyle = cell.accentColor || bodyColor;
        drawShape(targetCtx, shape, cx, cy, footW*0.44*cell.sizeT, cell.i, cell.j);
      }

      rendered++;
    }

    // Glow: a soft blurred halo behind the brightest dots, layered on top of the crisp base
    // pass above rather than applied to everything — real bloom concentrates at highlights,
    // and shadowBlur is too costly in Canvas2D to run on every one of thousands of dots. Glitch
    // content gets a guaranteed minimum glow of its own regardless of the body's own Glow amount
    // slider, since a corrupted burst reads as more of an "artifact" with some glow on it even
    // if the base render is currently glow-free.
    const effGlowAmt = mixShapes ? Math.max(glowAmt, 0.5) : glowAmt;
    if (effGlowAmt > 0.02) {
      const glowThreshold = 0.35;
      for (const cell of cells) {
        if (cell.kind !== 'dot' || cell.sizeT < glowThreshold) continue;
        const glowT = (cell.sizeT - glowThreshold) / (1 - glowThreshold);
        const px = cell.i*footW, py = cell.j*footW + targetH*0.02;
        const cx = px + footW/2, cy = py + footW/2;
        const color = cell.accentColor || bodyColor;
        targetCtx.shadowColor = color;
        targetCtx.shadowBlur = footW * glowSize * (0.6 + 2.2*glowT) * effGlowAmt;
        targetCtx.fillStyle = color;
        drawShape(targetCtx, cellShape(cell), cx, cy, footW*effDotScale*cell.sizeT, cell.i, cell.j);
      }
      targetCtx.shadowBlur = 0;
    }

    return rendered;
  }

  function render2D() {
    // Liquid Glass mode has no grid/cell reconstruction step at all — the WebGL canvas already
    // *is* the final look, so the 2D output canvas just mirrors it, matching the halftone mode's
    // two-panel layout (interactive orbit view + result) without needing a different UI shape.
    if (renderMode === 'glass') {
      ctx.clearRect(0,0,CW,CH);
      ctx.drawImage(glassScratch, 0, 0, CW, CH);
      document.getElementById('statusText')!.textContent = 'liquid glass' + (glOk ? '' : ' · WebGL unavailable');
      return;
    }
    ctx.clearRect(0,0,CW,CH);
    ctx.fillStyle = '#060608';
    ctx.fillRect(0,0,CW,CH);
    maybeTriggerGlitch(performance.now());
    const rendered = drawCells(ctx, CW, CH);
    // corrupted horizontal bands (color split + ASCII shapes) drawn on top, localized only —
    // see drawColorDispersionGlitch
    if (glitchActive) drawColorDispersionGlitch(ctx, CW, CH);
    document.getElementById('statusText')!.textContent = rendered + ' cells' + (glOk ? '' : ' · WebGL unavailable, using flat fallback');
  }

  // cellSize/dotScale/dotGamma/dotShape/glowAmt/glowSize/dissolve/edgeRand/dustAmt/asciiAmt/
  // asciiSize are sliders (or the shape select) driven from React state — see the returned
  // controller at the bottom of this function.

  // ================= master loop =================
  let lastTs = 0;
  let exportingFrames = false; // paused while the frame-sequence exporter (below) owns the
                                // shared rotation/animation/glitch state and the GL canvas
  function masterLoop(ts) {
    if (exportingFrames) { requestAnimationFrame(masterLoop); return; }
    const dt = lastTs ? (ts - lastTs) / 1000 : 0;
    lastTs = ts;

    if (sourceMode === '3d' && glOk) {
      if (animPlaying) animTime += dt;
      if (renderMode === 'glass') {
        // The orbit viewport (glCanvasVis) is always supposed to show the plain, unaffected
        // lit render — only the second (output) panel reflects Liquid Glass. So render the
        // glass pass first, grab a still copy of it for render2D() to draw from, then
        // immediately re-render the plain pass into glCanvasVis to restore what's on screen.
        renderWebGLFrame(true);
        glassScratch.width = glCanvasVis.width;
        glassScratch.height = glCanvasVis.height;
        glassScratchCtx.drawImage(glCanvasVis, 0, 0);
        renderWebGLFrame(false);
      } else {
        // One render covers both purposes — what's shown and what gets sampled for the
        // halftone grid are pixel-identical, so a second full re-render here was pure waste.
        // That waste used to be one extra draw call; now that a multi-part model issues one
        // draw call per part, doubling it doubled real per-frame cost, which is what made
        // animation playback noticeably laggy.
        renderWebGLFrame(false);
        const sampled = sampleLitGrid(glCanvasVis, cols(), rows());
        externalMask = sampled.mask;
        externalLumGrid = sampled.lum;
      }
    } else {
      externalLumGrid = null;
    }

    if (renderMode === 'pixel') buildGrid();
    render2D();
    requestAnimationFrame(masterLoop);
  }

  // ================= downloads: PNG (alpha), frame-sequence ZIP =================
  // Plain browser downloads — no capability gating, no per-file size cap, no allowlisted
  // extensions. JSZip builds the frame-sequence archive.
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  let exportScale = 3;
  let frameSeqDuration = 4.0, frameSeqFps = 24;
  const downloadPngBtn = document.getElementById('downloadPngBtn')!;
  const exportFramesBtn = document.getElementById('exportFramesBtn') as HTMLButtonElement;
  const frameSeqCancelBtn = document.getElementById('frameSeqCancelBtn')!;
  const frameSeqStatus = document.getElementById('frameSeqStatus')!;
  const exportHint = document.getElementById('exportHint')!;
  function setFrameSeqStatus(text, isWarn?) {
    if (!text) { (frameSeqStatus as HTMLElement).style.display = 'none'; return; }
    frameSeqStatus.textContent = text;
    frameSeqStatus.classList.toggle('hint-warn', !!isWarn);
    (frameSeqStatus as HTMLElement).style.display = '';
  }

  // exportScale/frameSeqDuration/frameSeqFps are sliders driven from React state — see the
  // returned controller at the bottom of this function.

  exportHint.textContent = 'downloads save straight to your browser\'s downloads folder';

  downloadPngBtn.addEventListener('click', () => {
    const exportW = CW * exportScale, exportH = CH * exportScale;
    if (renderMode === 'glass') {
      // No grid/transparency step to export here — just re-render the WebGL canvas itself at the
      // target resolution and capture it directly. Opaque, not alpha PNG: Liquid Glass mode's
      // WebGL context isn't set up for transparency, unlike the halftone canvas.
      const origW = glCanvasVis.width, origH = glCanvasVis.height;
      glCanvasVis.width = exportW; glCanvasVis.height = exportH;
      renderWebGLFrame();
      glCanvasVis.toBlob((blob) => {
        glCanvasVis.width = origW; glCanvasVis.height = origH;
        renderWebGLFrame();
        if (!blob) return;
        downloadBlob(blob, `pixel-dissolve-glass-${exportW}x${exportH}.png`);
      }, 'image/png');
      return;
    }
    const off = document.createElement('canvas');
    off.width = exportW; off.height = exportH;
    const octx = off.getContext('2d')!;
    drawCells(octx, exportW, exportH); // no background fill: stays transparent
    // Bake a fresh glitch burst into this still capture when the effect is turned on — a static
    // OBJ upload has no animation to glitch live over time, so this is how the effect reaches a
    // still-image export. Force-regenerate its content rather than reusing whatever's cached
    // from live preview, which could be stale or a different size.
    if (glitchEnabled) { glitchContentDirty = true; drawColorDispersionGlitch(octx, exportW, exportH, generateGlitchBands()); }
    off.toBlob((blob) => {
      if (!blob) return;
      downloadBlob(blob, `pixel-dissolve-${exportW}x${exportH}.png`);
    }, 'image/png');
  });

  // Renders a deterministic frame sequence and bundles it as alpha PNGs in a single ZIP (via
  // JSZip). "Deterministic" is the point: each frame advances a virtual clock by exactly 1/fps
  // rather than real elapsed time, so the output can't stutter or drop frames no matter how long
  // any single frame actually takes to render in the browser — unlike a live screen/video capture.
  let frameSeqCancelRequested = false;
  frameSeqCancelBtn.addEventListener('click', () => { frameSeqCancelRequested = true; });

  exportFramesBtn.addEventListener('click', async () => {
    if (exportingFrames) return;
    if (sourceMode !== '3d' || !glOk) {
      setFrameSeqStatus('Frame sequence export currently only supports the 3D source.', true);
      return;
    }
    exportingFrames = true;
    frameSeqCancelRequested = false;
    const origText = exportFramesBtn.textContent;
    exportFramesBtn.disabled = true;
    (frameSeqCancelBtn as HTMLElement).style.display = '';
    setFrameSeqStatus('Starting…');

    // save everything this export is about to drive, so the live view picks back up exactly
    // where it left off once we're done
    const saved = {
      camQuat: camQuat.slice(), animTime, glitchActive, glitchUntil, glitchBands, lastGlitchCheckMs, glitchManualHold,
    };
    // Liquid Glass mode temporarily resizes glCanvasVis for export resolution — tracked out here
    // (not just inside the try block) so the finally block below can always restore it, even if
    // the loop throws (cancellation, an encode error) partway through.
    let resizedGlCanvas = false;
    const origGlW = glCanvasVis.width, origGlH = glCanvasVis.height;

    try {
      const fps = frameSeqFps, duration = frameSeqDuration;
      const totalFrames = Math.max(1, Math.round(fps * duration));
      const dt = 1 / fps;
      const exportW = CW * exportScale, exportH = CH * exportScale;
      const pad = String(totalFrames).length;

      const zip = new JSZip();
      lastGlitchCheckMs = 0;
      let virtualMs = 0;
      const startMs = performance.now();

      const isGlass = renderMode === 'glass';
      // One reused canvas for the whole export instead of allocating a fresh one per frame —
      // exportW/exportH are fixed for the run, and toBlob() below just snapshots whatever's
      // currently drawn, so there's no need for a distinct canvas object each iteration. Not
      // needed at all in Liquid Glass mode, which captures glCanvasVis directly instead.
      const off = document.createElement('canvas');
      off.width = exportW; off.height = exportH;
      const octx = off.getContext('2d')!;
      if (isGlass) { glCanvasVis.width = exportW; glCanvasVis.height = exportH; resizedGlCanvas = true; }

      for (let f = 0; f < totalFrames; f++) {
        if (frameSeqCancelRequested) throw new Error('Cancelled.');

        const elapsedS = (performance.now() - startMs) / 1000;
        const perFrameS = f > 0 ? elapsedS / f : 0;
        const etaS = perFrameS > 0 ? Math.round(perFrameS * (totalFrames - f)) : null;
        const etaTxt = etaS != null ? ` — est. ${etaS}s left` : '';
        exportFramesBtn.textContent = `Rendering ${f+1}/${totalFrames}…`;
        setFrameSeqStatus(`Rendering frame ${f+1} of ${totalFrames}${etaTxt}`);

        if (animPlaying && hasAnimation) animTime += dt;

        renderWebGLFrame();

        let blob: Blob | null;
        if (isGlass) {
          blob = await new Promise((resolve) => glCanvasVis.toBlob(resolve, 'image/png'));
        } else {
          const sampled = sampleLitGrid(glCanvasVis, cols(), rows());
          externalMask = sampled.mask;
          externalLumGrid = sampled.lum;
          buildGrid();

          octx.clearRect(0, 0, exportW, exportH); // previous frame's content, since the canvas is reused
          drawCells(octx, exportW, exportH); // no background fill: stays transparent

          if (glitchEnabled) {
            virtualMs += dt * 1000;
            maybeTriggerGlitch(virtualMs);
            if (glitchActive) drawColorDispersionGlitch(octx, exportW, exportH);
          }

          blob = await new Promise((resolve) => off.toBlob(resolve, 'image/png'));
        }
        if (!blob) throw new Error(`Frame ${f+1} failed to encode (canvas may be too large for this browser — try a lower PNG resolution).`);
        zip.file(`frame_${String(f+1).padStart(pad,'0')}.png`, blob);

        // yield a tick so the tab stays responsive and the progress text actually paints
        await new Promise((r) => setTimeout(r, 0));
      }

      exportFramesBtn.textContent = 'Zipping…';
      setFrameSeqStatus('Zipping…');
      const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'STORE' }, (meta) => {
        setFrameSeqStatus(`Zipping… ${Math.round(meta.percent)}%`);
      });
      downloadBlob(zipBlob, `pixel-dissolve-frames-${exportW}x${exportH}.zip`);
      setFrameSeqStatus(`Done — ${totalFrames} frames saved.`);
    } catch (err: any) {
      console.warn('Frame sequence export failed:', err);
      const cancelled = err && err.message === 'Cancelled.';
      setFrameSeqStatus(cancelled ? 'Cancelled.' : `Failed: ${err && err.message ? err.message : err}`, !cancelled);
    } finally {
      camQuat = saved.camQuat; animTime = saved.animTime;
      glitchActive = saved.glitchActive; glitchUntil = saved.glitchUntil;
      glitchBands = saved.glitchBands; lastGlitchCheckMs = saved.lastGlitchCheckMs;
      glitchManualHold = saved.glitchManualHold;
      if (resizedGlCanvas) { glCanvasVis.width = origGlW; glCanvasVis.height = origGlH; renderWebGLFrame(); }
      exportFramesBtn.textContent = origText;
      exportFramesBtn.disabled = false;
      (frameSeqCancelBtn as HTMLElement).style.display = 'none';
      exportingFrames = false;
    }
  });

  setSource('3d');
  requestAnimationFrame(masterLoop);

  // Setters for the controls now rendered as real shadcn/Base UI components (Slider, Select,
  // Switch) instead of native inputs the engine could wire up by id itself — React owns these
  // controls' state and display value, and just pushes changes into the engine's own variables.
  return {
    setLightIntensity(v: number) { lightIntensity = v; },
    setLightContrast(v: number) { lightContrast = v; },
    setExportScale(v: number) { exportScale = v; },
    setFrameSeqDuration(v: number) { frameSeqDuration = v; },
    setFrameSeqFps(v: number) { frameSeqFps = v; },
    setCellSize(v: number) { cellSize = v; },
    setDotScale(v: number) { dotScale = v; },
    setDotGamma(v: number) { dotGamma = v; },
    setDotShape(v: string) { dotShape = v; },
    setGlowAmt(v: number) { glowAmt = v; },
    setGlowSize(v: number) { glowSize = v; },
    setDissolveSpread(v: number) { dissolveSpread = v; },
    setEdgeRandomness(v: number) { edgeRandomness = v; },
    setDustAmt(v: number) { dustAmt = v; },
    setAsciiAmt(v: number) { asciiAmt = v; },
    setAsciiSize(v: number) { asciiSize = v; },
    setGlitchEnabled(v: boolean) { glitchEnabled = v; },
    setGlitchFrequency(v: number) { glitchFrequency = v; },
    setGlitchIntensity(v: number) { glitchIntensity = v; },
    setGlitchDuration(v: number) { glitchDuration = v; },
    setGlitchArtifactSize(v: number) { glitchArtifactSize = v; glitchContentDirty = true; },
    setGlitchOrganic(v: number) { glitchOrganic = v; },
    setRenderMode(v: 'pixel' | 'glass') { renderMode = v; },
    setGlassTint(v: string) { glassTint = v; },
    setGlassRoughness(v: number) { glassRoughness = v; },
    setGlassFresnelPower(v: number) { glassFresnelPower = v; },
    setGlassSpecularAmt(v: number) { glassSpecularAmt = v; },
    setGlassDepthTint(v: number) { glassDepthTint = v; },
  };
}

export type PixelDissolveEngine = ReturnType<typeof initPixelDissolveEngine>;
