// Character Sandbox: a default environment for test-driving rigged, animated GLB characters.
// Characters are listed in characters.json; any .glb can also be dragged onto the page.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const TARGET_HEIGHT = 1.7;  // every character is scaled to this height (metres)
const WALK_SPEED = 1.5;     // m/s
const RUN_SPEED = 4.0;      // m/s
const TURN_RATE = 12;       // how quickly she turns to face the move direction

// Clip roles, matched against clip names (case-insensitive). First match wins.
const ROLES = {
  idle:  /idle|stand|relax|wait|breath/,
  walk:  /walk/,
  run:   /run|jog|sprint/,
  jump:  /jump/,
  kick:  /kick/,
  combo: /combo/,
  punch: /box|punch|jab|hook|cross|slash|attack|chop|strike/,
  hit:   /hit|hurt|damage|impact/,
  emote: /dance|cheer|clap|sing|celebrat|victory|taunt|wave|greet|bow/,
};
const ONE_SHOT_ROLES = new Set(['jump', 'kick', 'punch', 'hit', 'combo']);

// ---------- scene ----------
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9fb4c8);
scene.fog = new THREE.Fog(0x9fb4c8, 25, 70);

const camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.05, 200);
camera.position.set(0, 2.2, 5);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.minDistance = 1.2;
controls.maxDistance = 20;
controls.maxPolarAngle = Math.PI * 0.49;
controls.target.set(0, 1, 0);

// Reflection environment: PBR materials (especially metal) need something to reflect,
// otherwise they render dark. This is what model viewers like Tripo's use.
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 0.8;

scene.add(new THREE.HemisphereLight(0xdfe9ff, 0x4a4036, 0.8));
const sun = new THREE.DirectionalLight(0xffffff, 2.0);
sun.position.set(4, 8, 3);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6, near: 0.5, far: 30 });
sun.shadow.bias = -0.0005;
scene.add(sun, sun.target);

// Ground: checker texture so motion and foot sliding are easy to see.
function checkerTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#7d8590'; g.fillRect(0, 0, 128, 128);
  g.fillStyle = '#737b86'; g.fillRect(0, 0, 64, 64); g.fillRect(64, 64, 64, 64);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(100, 100);  // 1 square = 1 m
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}
const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(200, 200),
  new THREE.MeshStandardMaterial({ map: checkerTexture(), roughness: 0.95 })
);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

// Reference props for judging scale: 0.5 m and 1 m crates, a 2 m pillar, a ring of posts.
function prop(w, h, d, color, x, z) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardMaterial({ color, roughness: 0.8 }));
  m.position.set(x, h / 2, z);
  m.castShadow = m.receiveShadow = true;
  scene.add(m);
}
prop(1, 1, 1, 0xc98b4f, 4, -3);
prop(0.5, 0.5, 0.5, 0xd9a066, 4.9, -2.4);
prop(0.6, 2, 0.6, 0x8a94a6, -4, -4);
prop(3, 0.3, 1.5, 0x6d7a8c, -5, 3);
for (let i = 0; i < 12; i++) {
  const a = (i / 12) * Math.PI * 2;
  prop(0.3, 1.2, 0.3, 0x5c6b80, Math.cos(a) * 14, Math.sin(a) * 14);
}

// ---------- UI refs ----------
const $ = (id) => document.getElementById(id);
const ui = {
  select: $('charSelect'), loadBtn: $('loadBtn'), file: $('fileInput'), stats: $('stats'),
  clips: $('clips'), skeleton: $('optSkeleton'), flip: $('optFlip'), noMetal: $('optNoMetal'), speed: $('optSpeed'),
  speedVal: $('speedVal'), nowClip: $('nowClip'), nowSub: $('nowSub'), drop: $('drop'), loading: $('loading'),
};

// ---------- character state ----------
const loader = new GLTFLoader();
const player = new THREE.Group();  // moves and turns; the model sits inside it
scene.add(player);
let model = null, mixer = null, skeletonHelper = null;
let actions = [];          // [{ name, clip, action, role }]
let byRole = {};           // role -> [entries]
let current = null;        // entry currently playing
let mode = 'loco';         // 'loco' | 'oneshot' | 'preview'
let roleCursor = {};       // cycles through several clips of the same role (e.g. box_01, box_02)
let rootBoneRef = null, restQ = new Map();
let combo = null;          // { steps: [entry, entry, entry], start, recover }  left-right-left punch chain
let comboIndex = 0, comboQueued = 0;   // comboQueued = punches pressed ahead (buffered)
let animSpeed = 1;
let attackSpeed = 1.5;   // extra speed for punches and kicks (Options slider)
const ATTACK_ROLES = new Set(['punch', 'kick']);

const cleanName = (n) => n.replace(/\.\d+$/, '').replace(/^.*\|/, '');

// Bake root motion out of a clip: keep the hips' vertical bob, pin horizontal movement
// to the rest pose. The game code moves the character instead.
function makeInPlace(clip, rootBone) {
  const track = clip.tracks.find((t) => t.name === `${rootBone.name}.position`);
  if (!track) return;
  const parentQ = new THREE.Quaternion();
  rootBone.parent.getWorldQuaternion(parentQ);
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(parentQ.invert()).normalize();
  const rest = rootBone.position.clone();
  const restFlat = rest.clone().sub(up.clone().multiplyScalar(rest.dot(up)));
  const v = track.values, p = new THREE.Vector3();
  for (let i = 0; i < v.length; i += 3) {
    p.set(v[i], v[i + 1], v[i + 2]);
    const out = restFlat.clone().add(up.clone().multiplyScalar(p.dot(up)));
    v[i] = out.x; v[i + 1] = out.y; v[i + 2] = out.z;
  }
}

function disposeModel() {
  if (!model) return;
  mixer?.stopAllAction();
  player.remove(model);
  if (skeletonHelper) { scene.remove(skeletonHelper); skeletonHelper.dispose(); skeletonHelper = null; }
  model.traverse((o) => {
    if (!o.isMesh) return;
    o.geometry.dispose();
    for (const m of [].concat(o.material)) {
      for (const k in m) if (m[k]?.isTexture) m[k].dispose();
      m.dispose();
    }
  });
  model = null; mixer = null; actions = []; byRole = {}; current = null;
}

function loadCharacter(url, label) {
  ui.loading.style.display = 'flex';
  ui.loading.textContent = `Loading ${label}…`;
  loader.load(url, (gltf) => {
    disposeModel();
    model = gltf.scene;

    let tris = 0, bones = 0, rootBone = null;
    model.traverse((o) => {
      if (o.isMesh) {
        o.castShadow = true; o.receiveShadow = true;
        for (const mat of [].concat(o.material)) if ('metalness' in mat) mat.userData.origMetalness = mat.metalness;
        tris += (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3;
        if (o.isSkinnedMesh) { o.frustumCulled = false; bones = Math.max(bones, o.skeleton.bones.length); }
      }
      if (o.isBone && !rootBone && !o.parent?.isBone) rootBone = o;
    });

    rootBoneRef = rootBone;
    restQ = new Map();
    model.traverse((o) => { if (o.isBone) restQ.set(o.name, o.quaternion.clone()); });

    // Strip root motion before the model is scaled or moved.
    model.updateMatrixWorld(true);
    if (rootBone) gltf.animations.forEach((c) => makeInPlace(c, rootBone));

    // Normalise height and put the feet on the ground.
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    const s = size.y > 0 ? TARGET_HEIGHT / size.y : 1;
    model.scale.setScalar(s);
    model.position.set(-(box.min.x + size.x / 2) * s, -box.min.y * s, -(box.min.z + size.z / 2) * s);
    model.rotation.y = ui.flip.checked ? Math.PI : 0;
    player.add(model);
    applyMetalSetting();

    skeletonHelper = new THREE.SkeletonHelper(model);
    skeletonHelper.visible = ui.skeleton.checked;
    scene.add(skeletonHelper);

    // Animations
    mixer = new THREE.AnimationMixer(model);
    mixer.addEventListener('finished', onActionFinished);
    actions = gltf.animations.map((clip) => {
      const name = cleanName(clip.name);
      const lower = name.toLowerCase();
      const role = Object.keys(ROLES).find((r) => ROLES[r].test(lower)) || null;
      return { name, clip, role, action: mixer.clipAction(clip) };
    });
    actions.sort((a, b) => a.name.localeCompare(b.name));
    byRole = {};
    for (const e of actions) if (e.role) (byRole[e.role] ||= []).push(e);
    roleCursor = {};
    combo = buildCombo();

    ui.stats.innerHTML =
      `<b>${label}</b><br>` +
      `${Math.round(tris).toLocaleString()} triangles · ${bones} bones<br>` +
      `${actions.length} animations · original height ${size.y.toFixed(2)} u`;
    buildClipList();

    player.position.set(0, 0, 0);
    player.rotation.set(0, 0, 0);
    mode = 'loco';
    const start = locoEntry(false, false);
    if (start) play(start, 0);
    else ui.nowClip.textContent = 'No animations in this file';
    ui.loading.style.display = 'none';
  }, (xhr) => {
    if (xhr.total) ui.loading.textContent = `Loading ${label}… ${Math.round((xhr.loaded / xhr.total) * 100)}%`;
  }, (err) => {
    console.error(err);
    ui.loading.textContent = `Could not load ${label}: ${err.message || err}`;
  });
}

// ---------- animation control ----------
function play(entry, fade = 0.2, oneShot = false) {
  if (!entry) return;
  const a = entry.action;
  if (current === entry && !oneShot) return;
  a.reset();
  a.setLoop(oneShot ? THREE.LoopOnce : THREE.LoopRepeat, Infinity);
  a.clampWhenFinished = oneShot;
  a.setEffectiveWeight(1);
  a.play();
  if (current && current !== entry && fade > 0) a.crossFadeFrom(current.action, fade, false);
  else if (current && current !== entry) current.action.stop();
  current = entry;
  updateNowPlaying();
  highlightClip();
}

function pickRole(role) {
  const list = byRole[role];
  if (!list?.length) return null;
  const i = roleCursor[role] ?? 0;
  roleCursor[role] = (i + 1) % list.length;
  return list[i];
}

function locoEntry(moving, running) {
  const first = (r) => byRole[r]?.[0];
  if (moving) return (running && first('run')) || first('walk') || first('run') || first('idle') || actions[0];
  return first('idle') || actions[0];
}

function triggerOneShot(role) {
  if (role === 'punch' && combo) { triggerPunch(); return; }
  if (mode === 'oneshot' && current) {
    // allow chaining once the current move is past halfway
    const a = current.action;
    if (a.time < current.clip.duration * 0.5) return;
  }
  const entry = pickRole(role);
  if (!entry) { flash(`No “${role}” animation in this model`); return; }
  mode = 'oneshot';
  play(entry, 0.12, true);
}

// ---------- punch combo (left, right, left) ----------
// Takes one single-punch clip (e.g. box_01), mirrors it to get the other hand, and chains them.
// Timings (wind-up end, peak, recovery) are measured from the hand motion, so any jab works.
const MIRROR_SWAP = (n) => n.replace(/Left/g, '\u0000').replace(/Right/g, 'Left').replace(/\u0000/g, 'Right');

function mirrorClip(clip, name) {
  // Proper pose mirroring: evaluate each frame in model space, reflect across the character's
  // side-to-side (X) plane, swap Left/Right bones, and convert back to each bone's local frame.
  // Works no matter how the individual bone axes are oriented.
  const bones = [];
  rootBoneRef.traverse((o) => { if (o.isBone) bones.push(o); });   // parents before children
  const byName = new Map(bones.map((b) => [b.name, b]));
  const partner = (b) => byName.get(MIRROR_SWAP(b.name)) || b;
  const mir = (q) => q.set(q.x, -q.y, -q.z, q.w);                   // reflect a rotation across x = 0

  // model-space rotation of the root bone's parent (e.g. the Armature node)
  const A = new THREE.Quaternion();
  { let o = rootBoneRef.parent; const chain = [];
    while (o && o !== model) { chain.unshift(o); o = o.parent; }
    for (const n of chain) A.multiply(n.quaternion); }

  // rest-pose globals and per-bone correction C_b = mir(Grest_src)^-1 * Grest_partner
  const Grest = new Map();
  for (const b of bones) {
    const parentG = b.parent.isBone ? Grest.get(b.parent) : A;
    Grest.set(b, parentG.clone().multiply(restQ.get(b.name) || b.quaternion));
  }
  const corr = new Map();
  for (const b of bones) {
    const src = partner(b);   // b's mirrored pose comes from src
    corr.set(b, mir(Grest.get(src).clone()).invert().multiply(Grest.get(b)));
  }

  const qTracks = new Map(), otherTracks = [];
  for (const t of clip.tracks) {
    const dot = t.name.lastIndexOf('.');
    if (t.name.slice(dot + 1) === 'quaternion') qTracks.set(t.name.slice(0, dot), t);
    else otherTracks.push(t.clone());
  }
  const times = [...qTracks.values()][0]?.times;
  if (!times) return clip.clone();
  const interp = new Map([...qTracks].map(([n, t]) => [n, t.createInterpolant()]));
  const out = new Map(bones.map((b) => [b, new Float32Array(times.length * 4)]));
  const G = new Map(), Gm = new Map(), q = new THREE.Quaternion(), tmp = new THREE.Quaternion();

  times.forEach((time, f) => {
    for (const b of bones) {        // source pose, model space
      const it = interp.get(b.name);
      if (it) q.fromArray(it.evaluate(time)); else q.copy(restQ.get(b.name) || b.quaternion);
      G.set(b, (b.parent.isBone ? G.get(b.parent) : A).clone().multiply(q));
    }
    for (const b of bones) {        // mirrored pose, back to local
      const g = mir(G.get(partner(b)).clone()).multiply(corr.get(b));
      Gm.set(b, g);
      const parentG = b.parent.isBone ? Gm.get(b.parent) : A;
      tmp.copy(parentG).invert().multiply(g).normalize();
      tmp.toArray(out.get(b), f * 4);
    }
  });
  const tracks = bones.map((b) => new THREE.QuaternionKeyframeTrack(`${b.name}.quaternion`, times, out.get(b)));
  return new THREE.AnimationClip(name, clip.duration, [...otherTracks, ...tracks]);
}

function findBone(re) { let b = null; model.traverse((o) => { if (!b && o.isBone && re.test(o.name)) b = o; }); return b; }

// Sample a clip and report which hand punches and when.
function analyzePunch(clip) {
  const L = findBone(/LeftHand$/), R = findBone(/RightHand$/);
  if (!L || !R) return null;
  const tmp = new THREE.AnimationMixer(model);
  const a = tmp.clipAction(clip); a.play();
  const inv = new THREE.Matrix4(), p = new THREE.Vector3();
  const samples = [];
  for (let t = 0; t <= clip.duration + 1e-6; t += 1 / 30) {
    a.time = t; tmp.update(0); model.updateMatrixWorld(true);
    inv.copy(model.matrixWorld).invert();
    const lz = L.getWorldPosition(p).applyMatrix4(inv).z;
    const rz = R.getWorldPosition(p).applyMatrix4(inv).z;
    samples.push({ t, lz, rz });
  }
  a.stop(); tmp.uncacheRoot(model);
  const ext = (k) => Math.max(...samples.map((s) => s[k])) - samples[0][k];
  const side = ext('lz') >= ext('rz') ? 'left' : 'right';
  const k = side === 'left' ? 'lz' : 'rz';
  const base = samples[0][k], peakS = samples.reduce((m, s) => (s[k] > m[k] ? s : m));
  const reach = peakS[k] - base;
  if (reach <= 0) return null;
  const startS = samples.find((s) => s[k] - base > reach * 0.1) || samples[0];
  const recoverS = samples.find((s) => s.t > peakS.t && s[k] - base < reach * 0.4) || samples[samples.length - 1];
  return { side, start: Math.max(0, startS.t - 0.05), peak: peakS.t, recover: recoverS.t };
}

function buildCombo() {
  // a single punch: the shortest punch-role clip
  const base = (byRole.punch || []).filter((e) => e.clip.duration < 4).sort((a, b) => a.clip.duration - b.clip.duration)[0];
  if (!base) return null;
  const info = analyzePunch(base.clip);
  if (!info) return null;
  const otherSide = info.side === 'left' ? 'right' : 'left';
  const mirrored = mirrorClip(base.clip, `${base.name} (mirrored)`);
  const mirrorEntry = { name: `${base.name} (${otherSide}, mirrored)`, clip: mirrored, role: 'punch', action: mixer.clipAction(mirrored) };
  actions.push(mirrorEntry);
  // a second copy of the base so the 3rd punch can cross-fade from the 2nd cleanly
  const again = base.clip.clone(); again.name = `${base.name} #2`;
  const againEntry = { name: base.name, clip: again, role: 'punch', action: mixer.clipAction(again), hidden: true };
  const L = info.side === 'left' ? base : mirrorEntry, R = info.side === 'left' ? mirrorEntry : base;
  const L2 = info.side === 'left' ? againEntry : base;
  console.log(`Combo: ${base.name} is a ${info.side} punch; start ${info.start.toFixed(2)}s, peak ${info.peak.toFixed(2)}s, recover ${info.recover.toFixed(2)}s`);
  return { steps: [L, R, L2], start: info.start, recover: info.recover };
}

function startComboStep(i) {
  comboIndex = i;
  if (i === 0) comboQueued = 0;
  mode = 'oneshot';
  const entry = combo.steps[i];
  play(entry, i === 0 ? 0.1 : 0.12, true);
  entry.action.time = combo.start;      // skip the wind-up
}

function triggerPunch() {
  const inCombo = mode === 'oneshot' && combo.steps.includes(current);
  if (!inCombo) {
    if (mode === 'oneshot' && current && current.action.time < current.clip.duration * 0.5) return; // mid-kick etc.
    startComboStep(0);
    return;
  }
  comboQueued = Math.min(comboQueued + 1, combo.steps.length - 1 - comboIndex);
}

function advanceCombo() {
  if (!combo || !comboQueued || mode !== 'oneshot' || current !== combo.steps[comboIndex]) return;
  if (current.action.time >= combo.recover) { comboQueued--; startComboStep(comboIndex + 1); }
}

function onActionFinished(e) {
  if (mode === 'oneshot' && current && e.action === current.action) {
    mode = 'loco';
    comboIndex = 0; comboQueued = 0;
    play(locoEntry(isMoving(), isRunning()), 0.25);
  }
}

function previewClip(entry) {
  if (ONE_SHOT_ROLES.has(entry.role)) { mode = 'oneshot'; play(entry, 0.15, true); return; }
  mode = 'preview';  // loops until the player moves
  play(entry, 0.2);
}

// ---------- UI ----------
let flashTimer = 0;
function flash(msg) { ui.nowSub.textContent = msg; flashTimer = 2; }

function updateNowPlaying() {
  if (!current) return;
  ui.nowClip.textContent = current.name;
  ui.nowSub.textContent = `${current.role || 'unassigned'} · ${current.clip.duration.toFixed(2)}s`;
}

function buildClipList() {
  ui.clips.innerHTML = '';
  actions.forEach((e, i) => {
    const b = document.createElement('button');
    b.className = 'clip';
    b.innerHTML = `<span>${i < 9 ? `<span class="key">${i + 1}</span>` : ''}${e.name}</span>` +
      `<span class="meta">${e.role ?? ''} ${e.clip.duration.toFixed(1)}s</span>`;
    b.onclick = () => { previewClip(e); b.blur(); };
    e.button = b;
    ui.clips.appendChild(b);
  });
}
function highlightClip() { actions.forEach((e) => e.button?.classList.toggle('active', e === current)); }

ui.loadBtn.onclick = () => ui.file.click();
ui.file.onchange = () => { const f = ui.file.files[0]; if (f) loadFile(f); ui.file.value = ''; };
ui.select.onchange = () => {
  const c = characters[ui.select.value];
  if (c) loadCharacter(c.file, c.name);
  ui.select.blur();
};
ui.skeleton.onchange = () => { if (skeletonHelper) skeletonHelper.visible = ui.skeleton.checked; };
ui.flip.onchange = () => { if (model) model.rotation.y = ui.flip.checked ? Math.PI : 0; };
// AI-generated models often mark everything (hair, skin) as metal; this renders them as non-metal.
function applyMetalSetting() {
  model?.traverse((o) => {
    if (!o.isMesh) return;
    for (const mat of [].concat(o.material)) {
      if (!('metalness' in mat)) continue;
      mat.metalness = ui.noMetal.checked ? 0 : (mat.userData.origMetalness ?? mat.metalness);
      mat.needsUpdate = true;
    }
  });
}
ui.noMetal.checked = localStorage.getItem('sandbox-no-metal') !== '0';
ui.noMetal.onchange = () => { localStorage.setItem('sandbox-no-metal', ui.noMetal.checked ? '1' : '0'); applyMetalSetting(); };
ui.speed.oninput = () => {
  animSpeed = parseFloat(ui.speed.value);
  ui.speedVal.textContent = `${animSpeed.toFixed(2)}×`;
};
const ui_atk = document.getElementById('optAttack'), ui_atkVal = document.getElementById('attackVal');
attackSpeed = parseFloat(localStorage.getItem('sandbox-attack-speed') || ui_atk.value);
ui_atk.value = attackSpeed;
ui_atkVal.textContent = `${attackSpeed.toFixed(2)}×`;
ui_atk.oninput = () => {
  attackSpeed = parseFloat(ui_atk.value);
  ui_atkVal.textContent = `${attackSpeed.toFixed(2)}×`;
  localStorage.setItem('sandbox-attack-speed', attackSpeed);
};

function loadFile(file) {
  const url = URL.createObjectURL(file);
  const opt = document.createElement('option');
  opt.textContent = file.name + ' (local)';
  opt.value = 'local-' + Date.now();
  characters[opt.value] = { name: file.name, file: url };
  ui.select.appendChild(opt);
  ui.select.value = opt.value;
  loadCharacter(url, file.name);
}

// drag & drop any .glb onto the page
let dragDepth = 0;
addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; ui.drop.classList.add('show'); });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; ui.drop.classList.remove('show'); } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; ui.drop.classList.remove('show');
  const f = [...e.dataTransfer.files].find((f) => /\.(glb|gltf)$/i.test(f.name));
  if (f) loadFile(f); else flash('Drop a .glb file');
});

// ---------- input ----------
const keys = new Set();
const MOVE_KEYS = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' && e.target.type !== 'checkbox' && e.target.type !== 'range') return;
  keys.add(e.code);
  if (MOVE_KEYS.includes(e.code) || e.code === 'Space') e.preventDefault();
  if (e.repeat || !model) return;
  switch (e.code) {
    case 'KeyJ': triggerOneShot('punch'); break;
    case 'KeyK': triggerOneShot('kick'); break;
    case 'KeyH': triggerOneShot('hit'); break;
    case 'Space': triggerOneShot('jump'); break;
    case 'KeyB': emote(); break;
    default:
      if (/^Digit[1-9]$/.test(e.code)) {
        const entry = actions[Number(e.code.slice(5)) - 1];
        if (entry) previewClip(entry);
      }
  }
});
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => keys.clear());

function emote() {
  const em = pickRole('emote');
  if (em) { mode = 'preview'; play(em, 0.25); } else flash('No emote animation in this model');
}

// ---------- gamepad ----------
// Works with "standard" pads (real PS4/PS5/Xbox) out of the box, has a built-in profile for the
// common generic "USB Joystick" clones (DragonRise 0079:0006), and anything else can be mapped
// in-game with "Set up controller". Custom mappings are saved per controller in localStorage.
const ACTIONS = [
  { key: 'punch', label: 'PUNCH (□ Square)' },
  { key: 'kick',  label: 'KICK (✕ Cross)' },
  { key: 'hit',   label: 'GET HIT (○ Circle)' },
  { key: 'jump',  label: 'JUMP (△ Triangle)' },
  { key: 'emote', label: 'EMOTE (R1)' },
  { key: 'run',   label: 'RUN, hold (R2)' },
  { key: 'next',  label: 'NEXT CLIP (Options / Start)' },
  { key: 'prev',  label: 'PREVIOUS CLIP (Share / Select)' },
  { key: 'cam',   label: 'CAMERA BEHIND (R3, click right stick)' },
];
const STICKS = [
  { key: 'lx', label: 'Push the LEFT stick to the RIGHT' },
  { key: 'ly', label: 'Push the LEFT stick DOWN' },
  { key: 'rx', label: 'Push the RIGHT stick to the RIGHT' },
  { key: 'ry', label: 'Push the RIGHT stick DOWN' },
];

const PROFILES = {
  // W3C standard mapping: 0 ✕, 1 ○, 2 □, 3 △, 4 L1, 5 R1, 6 L2, 7 R2, 8 Share, 9 Options,
  // 10 L3, 11 R3, 12–15 D-pad up/down/left/right
  standard: {
    name: 'standard layout',
    buttons: { punch: [2], kick: [0], hit: [1], jump: [3], emote: [5], run: [7, 4, 10], next: [9], prev: [8], cam: [11] },
    axes: { lx: { i: 0, s: 1 }, ly: { i: 1, s: 1 }, rx: { i: 2, s: 1 }, ry: { i: 3, s: 1 } },
    dpad: { up: 12, down: 13, left: 14, right: 15 }, hat: null,
  },
  // Generic PS-style USB pads (DirectInput order): 0 △, 1 ○, 2 ✕, 3 □, 4 L1, 5 R1, 6 L2, 7 R2,
  // 8 Select, 9 Start, 10 L3, 11 R3; right stick on axes 2/5; D-pad as a hat on axis 9.
  generic: {
    name: 'generic USB layout',
    buttons: { punch: [3], kick: [2], hit: [1], jump: [0], emote: [5], run: [7, 4, 10], next: [9], prev: [8], cam: [11] },
    axes: { lx: { i: 0, s: 1 }, ly: { i: 1, s: 1 }, rx: { i: 2, s: 1 }, ry: { i: 5, s: 1 } },
    dpad: null, hat: 9,
  },
};

const DEADZONE = 0.18;
const CAM_SPEED = 2.6;  // radians/sec at full right-stick deflection
const pad = { connected: false, id: '', map: null, lx: 0, ly: 0, rx: 0, ry: 0, run: false, prev: [], clipIndex: -1 };
const ui_pad = document.getElementById('padStatus');
const ui_raw = document.getElementById('padRaw');
const storeKey = (id) => 'sandbox-pad:' + id;

const dz = (v) => (Math.abs(v) < DEADZONE ? 0 : (v - Math.sign(v) * DEADZONE) / (1 - DEADZONE));
const isDown = (b) => !!b && (b.pressed || b.value > 0.5);

function mappingFor(gp) {
  try {
    const saved = localStorage.getItem(storeKey(gp.id));
    if (saved) return { ...JSON.parse(saved), name: 'your custom setup' };
  } catch { /* ignore */ }
  if (gp.mapping === 'standard') return PROFILES.standard;
  const p = structuredClone(PROFILES.generic);
  // find the hat axis: it rests far outside [-1, 1] (≈3.29) on DirectInput pads
  const hat = gp.axes.findIndex((v) => Math.abs(v) > 1.5);
  p.hat = hat >= 0 ? hat : (gp.axes.length > 9 ? 9 : null);
  if (p.axes.ry.i >= gp.axes.length) p.axes.ry.i = 3;
  return p;
}

function setPadStatus(gp) {
  const connected = !!gp;
  if (connected === pad.connected && (!gp || gp.id === pad.id)) return;
  pad.connected = connected; pad.id = gp?.id ?? '';
  pad.map = gp ? mappingFor(gp) : null;
  pad.prev = [];
  refreshPadLabel();
  document.body.classList.toggle('pad', connected);
}
function refreshPadLabel() {
  const short = pad.id.replace(/\s*\(.*\)\s*/g, ' ').replace(/\s+/g, ' ').trim() || 'Controller';
  ui_pad.textContent = pad.connected ? `🎮 ${short} · ${pad.map.name}` : '🎮 No controller (press any button on it)';
  ui_pad.classList.toggle('on', pad.connected);
}
addEventListener('gamepadconnected', (e) => setPadStatus(e.gamepad));
addEventListener('gamepaddisconnected', () => setPadStatus(null));

// D-pad hat: -1 = up, then clockwise in steps of 2/7; anything > 1 = centred.
function readHat(v) {
  if (v == null || v > 1.05) return { x: 0, y: 0 };
  const dirs = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];
  const [x, y] = dirs[Math.round(((v + 1) * 7) / 2) % 8];
  return { x, y };
}

function currentPad() { return [...(navigator.getGamepads?.() ?? [])].find((g) => g && g.connected) ?? null; }

function pollGamepad() {
  const gp = currentPad();
  setPadStatus(gp);
  if (!gp) { pad.lx = pad.ly = pad.rx = pad.ry = 0; pad.run = false; return; }
  showRaw(gp);
  if (wizard) { stepWizard(gp); pad.lx = pad.ly = pad.rx = pad.ry = 0; pad.run = false; return; }

  const m = pad.map;
  const axis = (a) => (a && a.i < gp.axes.length ? dz(gp.axes[a.i] * a.s) : 0);
  const any = (list) => (list || []).some((i) => isDown(gp.buttons[i]));
  const pressed = (list) => (list || []).some((i) => isDown(gp.buttons[i]) && !pad.prev[i]);

  pad.lx = axis(m.axes.lx); pad.ly = axis(m.axes.ly);
  pad.rx = axis(m.axes.rx); pad.ry = axis(m.axes.ry);
  // the D-pad also moves her
  if (m.hat != null) {
    const h = readHat(gp.axes[m.hat]);
    if (h.x) pad.lx = h.x; if (h.y) pad.ly = h.y;
  } else if (m.dpad) {
    if (isDown(gp.buttons[m.dpad.left])) pad.lx = -1; if (isDown(gp.buttons[m.dpad.right])) pad.lx = 1;
    if (isDown(gp.buttons[m.dpad.up])) pad.ly = -1; if (isDown(gp.buttons[m.dpad.down])) pad.ly = 1;
  }
  pad.run = any(m.buttons.run);

  if (model) {
    const b = m.buttons;
    if (pressed(b.punch)) triggerOneShot('punch');
    if (pressed(b.kick)) triggerOneShot('kick');
    if (pressed(b.hit)) triggerOneShot('hit');
    if (pressed(b.jump)) triggerOneShot('jump');
    if (pressed(b.emote)) emote();
    if (actions.length && (pressed(b.next) || pressed(b.prev))) {   // step through every clip
      const step = pressed(b.prev) ? -1 : 1;
      pad.clipIndex = (pad.clipIndex + step + actions.length) % actions.length;
      previewClip(actions[pad.clipIndex]);
    }
    if (pressed(b.cam)) resetCamera();
  }
  pad.prev = gp.buttons.map(isDown);
}

// Live readout of raw inputs: handy for checking a controller and for the setup wizard.
function showRaw(gp) {
  if (!ui_raw) return;
  const btns = gp.buttons.map((b, i) => (isDown(b) ? i : null)).filter((i) => i !== null);
  const axes = gp.axes.map((v, i) => (Math.abs(v) > 0.3 && Math.abs(v) <= 1.05 ? `a${i}:${v.toFixed(1)}` : null)).filter(Boolean);
  ui_raw.textContent = `buttons: ${btns.join(' ') || '–'}   axes: ${axes.join(' ') || '–'}`;
}

// ---------- controller setup wizard ----------
let wizard = null;
const wiz = { box: document.getElementById('wizard'), prompt: document.getElementById('wizPrompt'),
  step: document.getElementById('wizStep'), skip: document.getElementById('wizSkip'), cancel: document.getElementById('wizCancel') };

function startWizard() {
  const gp = currentPad();
  if (!gp) { flash('Plug in a controller and press a button first'); return; }
  wizard = {
    steps: [...STICKS.map((s) => ({ ...s, type: 'axis' })), ...ACTIONS.map((a) => ({ ...a, type: 'button' }))],
    i: 0, rest: gp.axes.slice(), held: new Set(gp.buttons.map((b, i) => (isDown(b) ? i : -1))), waitRelease: false,
    map: { name: 'your custom setup', buttons: {}, axes: {}, hat: mappingFor(gp).hat, dpad: null },
  };
  if (gp.mapping === 'standard') wizard.map.dpad = PROFILES.standard.dpad;
  wiz.box.classList.add('show');
  showWizardStep();
}
function showWizardStep() {
  const s = wizard.steps[wizard.i];
  wiz.step.textContent = `Step ${wizard.i + 1} of ${wizard.steps.length}`;
  wiz.prompt.textContent = s.type === 'axis' ? s.label : `Press the button for ${s.label}`;
}
function advanceWizard() {
  wizard.i++;
  wizard.waitRelease = true;
  if (wizard.i >= wizard.steps.length) finishWizard(); else showWizardStep();
}
function stepWizard(gp) {
  const s = wizard.steps[wizard.i];
  const down = gp.buttons.map(isDown);
  // wait until everything is released between steps so one press isn't counted twice
  if (wizard.waitRelease) {
    const axesCentred = gp.axes.every((v, i) => Math.abs(v - wizard.rest[i]) < 0.35);
    if (!down.some(Boolean) && axesCentred) wizard.waitRelease = false;
    return;
  }
  if (s.type === 'button') {
    const i = down.findIndex((d, idx) => d && !wizard.held.has(idx));
    if (i >= 0) { wizard.map.buttons[s.key] = [i]; advanceWizard(); }
  } else {
    let best = -1, bestDelta = 0.6;
    gp.axes.forEach((v, i) => {
      if (i === wizard.map.hat || Math.abs(v) > 1.05) return;
      const d = Math.abs(v - wizard.rest[i]);
      if (d > bestDelta) { best = i; bestDelta = d; }
    });
    if (best >= 0) {
      wizard.map.axes[s.key] = { i: best, s: Math.sign(gp.axes[best] - wizard.rest[best]) };
      advanceWizard();
    }
  }
}
function finishWizard() {
  const gp = currentPad();
  const m = wizard.map;
  if (!m.axes.lx) m.axes = { ...PROFILES.generic.axes, ...m.axes };
  if (gp) localStorage.setItem(storeKey(gp.id), JSON.stringify(m));
  pad.map = { ...m, name: 'your custom setup' };
  closeWizard();
  refreshPadLabel();
  flash('Controller saved ✔');
}
function closeWizard() { wizard = null; wiz.box.classList.remove('show'); pad.prev = currentPad()?.buttons.map(isDown) ?? []; }
wiz.skip.onclick = () => { if (wizard) advanceWizard(); };
wiz.cancel.onclick = () => closeWizard();
document.getElementById('padSetup').onclick = (e) => { e.target.blur(); startWizard(); };
document.getElementById('padReset').onclick = (e) => {
  e.target.blur();
  const gp = currentPad();
  if (!gp) return;
  localStorage.removeItem(storeKey(gp.id));
  pad.map = mappingFor(gp);
  refreshPadLabel();
  flash('Controller mapping reset to default');
};

const spherical = new THREE.Spherical();
function orbitCamera(dt) {
  if (!pad.rx && !pad.ry) return;
  const offset = camera.position.clone().sub(controls.target);
  spherical.setFromVector3(offset);
  spherical.theta -= pad.rx * CAM_SPEED * dt;
  spherical.phi = THREE.MathUtils.clamp(spherical.phi + pad.ry * CAM_SPEED * dt, 0.25, controls.maxPolarAngle);
  offset.setFromSpherical(spherical);
  camera.position.copy(controls.target).add(offset);
}

function resetCamera() {
  // put the camera behind the character
  const back = new THREE.Vector3(0, 0, -1).applyAxisAngle(UP, player.rotation.y).multiplyScalar(4.5);
  camera.position.copy(controls.target).add(back).add(new THREE.Vector3(0, 1.2, 0));
}

function isMoving() { return MOVE_KEYS.some((k) => keys.has(k)) || pad.lx !== 0 || pad.ly !== 0; }
function isRunning() { return keys.has('ShiftLeft') || keys.has('ShiftRight') || pad.run; }

// ---------- loop ----------
const clock = new THREE.Clock();
const fwd = new THREE.Vector3(), right = new THREE.Vector3(), dir = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const camOffset = new THREE.Vector3();

function update(dt) {
  pollGamepad();
  orbitCamera(dt);
  if (!model) return;
  const running = isRunning();
  const ax = THREE.MathUtils.clamp(
    (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0) + pad.lx, -1, 1);
  const az = THREE.MathUtils.clamp(
    (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0) - pad.ly, -1, 1);

  // camera-relative direction
  camera.getWorldDirection(fwd); fwd.y = 0; fwd.normalize();
  right.crossVectors(fwd, UP).normalize();
  dir.set(0, 0, 0).addScaledVector(fwd, az).addScaledVector(right, ax);
  const moving = dir.lengthSq() > 0;

  if (mode !== 'oneshot') {
    if (moving && mode === 'preview') mode = 'loco';
    if (mode === 'loco') {
      const want = locoEntry(moving, running);
      play(want, 0.2);
      // no run clip? speed the walk up a bit when Shift is held
      if (want && want.role === 'walk') want.action.timeScale = (running && !byRole.run ? 1.6 : 1) * animSpeed;
    }
    if (moving) {
      dir.normalize();
      const speed = running ? RUN_SPEED : WALK_SPEED;
      player.position.addScaledVector(dir, speed * dt);
      const targetYaw = Math.atan2(dir.x, dir.z);
      let delta = targetYaw - player.rotation.y;
      delta = Math.atan2(Math.sin(delta), Math.cos(delta));
      player.rotation.y += delta * Math.min(1, TURN_RATE * dt);
    }
  }
  if (current && !(current.role === 'walk' && mode === 'loco'))
    current.action.timeScale = animSpeed * (ATTACK_ROLES.has(current.role) ? attackSpeed : 1);
  advanceCombo();
  mixer.update(dt);

  // camera follows the player, keeping the user's orbit angle
  const focus = player.position.clone().add(new THREE.Vector3(0, TARGET_HEIGHT * 0.6, 0));
  camOffset.subVectors(camera.position, controls.target);
  controls.target.lerp(focus, Math.min(1, 8 * dt));
  camera.position.copy(controls.target).add(camOffset);

  // keep the shadow camera on the player
  sun.position.set(player.position.x + 4, 8, player.position.z + 3);
  sun.target.position.copy(player.position);

  if (current) {
    const t = current.action.time % current.clip.duration;
    if (flashTimer <= 0) ui.nowSub.textContent =
      `${current.role || 'unassigned'} · ${t.toFixed(2)} / ${current.clip.duration.toFixed(2)}s`;
  }
  if (flashTimer > 0) flashTimer -= dt;
}

renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 0.05);
  update(dt);
  controls.update();
  renderer.render(scene, camera);
});

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// ---------- boot ----------
let characters = {};
fetch('characters.json')
  .then((r) => r.json())
  .catch(() => [{ name: 'Dragon Girl', file: 'models/dragon_girl.glb' }])
  .then((list) => {
    list.forEach((c, i) => {
      characters[i] = c;
      const opt = document.createElement('option');
      opt.value = i; opt.textContent = c.name;
      ui.select.appendChild(opt);
    });
    if (list.length) loadCharacter(list[0].file, list[0].name);
    else ui.loading.textContent = 'Add a character to characters.json or drop a .glb here';
  });

// Debug handle for the browser console (inspect clips, scrub frames, move the camera).
window.sandbox = {
  get actions() { return actions; }, get mixer() { return mixer; }, get model() { return model; },
  player, camera, controls, scene, THREE,
};
