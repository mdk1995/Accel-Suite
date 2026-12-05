// Minimal 3D room for the aim test: grid walls, a crosshair, one target.
// No textures, no flashing, no camera effects.

import * as THREE from "three";
import { FovType, verticalFov } from "./config";
import { View, viewToVector } from "./schedule";

const ROOM = 40; // half-size of the cube room, in metres
const TARGET_DISTANCE = 20; // metres from the camera

export class AimScene {
  readonly canvas: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private target: THREE.Mesh;
  private targetMat: THREE.MeshBasicMaterial;
  private frame = 0;
  private dirty = true;
  private frames = 0;
  private stopped = false;
  private fpsStart = performance.now();
  /** Frames actually drawn per second, updated once a second. */
  fps = 0;

  constructor(
    container: HTMLElement,
    color: string,
    radiusDeg: number,
    private fov: number,
    private fovType: FovType,
    /** Max frames per second; 0 = uncapped. */
    fpsCap = 0,
  ) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    // Native resolution, no supersampling: frame rate matters more than sharpness here.
    this.renderer.setPixelRatio(1);
    this.canvas = this.renderer.domElement;
    this.canvas.setAttribute("aria-label", "3D aim test");
    container.append(this.canvas);

    this.camera = new THREE.PerspectiveCamera(70, 1, 0.1, 500);
    this.camera.rotation.order = "YXZ";

    this.scene.background = new THREE.Color("#15171c");
    this.buildRoom();

    // Sphere sized so it subtends `radiusDeg` at TARGET_DISTANCE.
    const r = TARGET_DISTANCE * Math.tan((radiusDeg * Math.PI) / 180);
    this.targetMat = new THREE.MeshBasicMaterial({ color });
    this.target = new THREE.Mesh(new THREE.SphereGeometry(r, 32, 16), this.targetMat);
    this.target.visible = false;
    this.scene.add(this.target);

    this.resize();
    window.addEventListener("resize", this.resize);
    if (fpsCap > 0) this.startCapped(1000 / fpsCap);
    else this.startUncapped();
  }

  private draw() {
    this.renderer.render(this.scene, this.camera);
    this.dirty = false;
    this.frames++;
    const now = performance.now();
    if (now - this.fpsStart >= 1000) {
      this.fps = Math.round((this.frames * 1000) / (now - this.fpsStart));
      this.frames = 0;
      this.fpsStart = now;
    }
  }

  /** Uncapped: draw on every animation frame (vsync is disabled at startup). */
  private startUncapped() {
    const loop = () => {
      this.frame = requestAnimationFrame(loop);
      this.draw();
    };
    loop();
  }

  /**
   * Capped: every animation-frame callback must draw. Chromium only presents
   * canvas frames in step with its frame callbacks, and when a callback draws
   * nothing it falls back to 60 Hz pacing. Drawing outside the callbacks
   * (e.g. from a MessageChannel loop) gets rendered but still shown at 60 Hz.
   *
   * So, like a game's frame limiter, the callback waits until the next
   * deadline and then draws. Input events are handled between callbacks, and
   * their timestamps are taken when they arrive, so recorded sample times stay
   * accurate. Deadlines advance by a fixed interval so the average rate
   * matches the cap without drifting.
   */
  private startCapped(interval: number) {
    let next = performance.now();
    const loop = () => {
      if (this.stopped) return;
      this.frame = requestAnimationFrame(loop);
      let t = performance.now();
      if (t - next > interval) next = t; // fell behind: resync, don't burst
      // Wait out the remainder of this frame's slot (at most one interval).
      while (t < next) t = performance.now();
      next += interval;
      this.draw();
    };
    loop();
  }

  private buildRoom() {
    const mk = (rotX: number, rotY: number, pos: THREE.Vector3) => {
      const g = new THREE.GridHelper(ROOM * 2, 40, 0x3c4150, 0x2a2e38);
      g.rotation.set(rotX, rotY, 0);
      g.position.copy(pos);
      this.scene.add(g);
    };
    mk(0, 0, new THREE.Vector3(0, -ROOM, 0)); // floor
    mk(0, 0, new THREE.Vector3(0, ROOM, 0)); // ceiling
    mk(Math.PI / 2, 0, new THREE.Vector3(0, 0, -ROOM)); // front
    mk(Math.PI / 2, 0, new THREE.Vector3(0, 0, ROOM)); // back
    const side = (x: number) => {
      const g = new THREE.GridHelper(ROOM * 2, 40, 0x3c4150, 0x2a2e38);
      g.rotation.z = Math.PI / 2;
      g.position.x = x;
      this.scene.add(g);
    };
    side(-ROOM);
    side(ROOM);
  }

  private resize = () => {
    const w = this.canvas.parentElement?.clientWidth || window.innerWidth;
    const h = this.canvas.parentElement?.clientHeight || window.innerHeight;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.fov = verticalFov(this.fov, this.fovType, w / h);
    this.camera.updateProjectionMatrix();
    this.dirty = true;
  };

  setView(v: View) {
    this.camera.rotation.y = (-v.yaw * Math.PI) / 180;
    this.camera.rotation.x = (v.pitch * Math.PI) / 180;
    this.dirty = true;
  }

  showTarget(v: View | null) {
    if (v) {
      const [x, y, z] = viewToVector(v);
      this.target.position.set(x * TARGET_DISTANCE, y * TARGET_DISTANCE, z * TARGET_DISTANCE);
    }
    this.target.visible = !!v;
    this.dirty = true;
  }

  dispose() {
    this.stopped = true;
    cancelAnimationFrame(this.frame);
    window.removeEventListener("resize", this.resize);
    this.renderer.dispose();
    this.target.geometry.dispose();
    this.targetMat.dispose();
    this.canvas.remove();
  }
}
