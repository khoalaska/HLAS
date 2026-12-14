import { useEffect, useRef, useState } from "react";
import {
  AnimationAction, AnimationClip, AnimationMixer, Box3, DirectionalLight, HemisphereLight,
  LoopOnce, LoopRepeat, Material, Mesh, Object3D, PerspectiveCamera, Scene, Texture, Vector3, WebGLRenderer,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

export type CharacterState = "ENTER" | "GREETING" | "IDLE" | "SPEAKING" | "POINTING"
  | "PROCESSING" | "SUCCESS" | "ERROR" | "EXIT";

export interface CharacterAsset {
  url: string;
  clips: Partial<Record<CharacterState, string>>;
  expressions?: Partial<Record<CharacterState, Readonly<Record<string, number>>>>;
}

export class CharacterController {
  readonly mixer: AnimationMixer;
  private action?: AnimationAction;
  private activeState: CharacterState = "IDLE";
  private readonly face: Mesh[] = [];

  constructor(private readonly model: Object3D, private readonly clips: AnimationClip[], private readonly asset: CharacterAsset) {
    this.mixer = new AnimationMixer(model);
    model.traverse(object => {
      if (object instanceof Mesh && object.morphTargetDictionary && object.morphTargetInfluences) this.face.push(object);
    });
  }

  play(state: CharacterState) {
    this.activeState = state;
    const name = this.asset.clips[state] ?? this.asset.clips.IDLE;
    const clip = name ? AnimationClip.findByName(this.clips, name) : null;
    if (!clip || clip === this.action?.getClip()) return;
    const action = this.mixer.clipAction(clip);
    const repeats = state === "IDLE" || state === "PROCESSING" || state === "SPEAKING" || name === this.asset.clips.IDLE;
    action.reset().setEffectiveWeight(1).setEffectiveTimeScale(1);
    action.setLoop(repeats ? LoopRepeat : LoopOnce, repeats ? Infinity : 1);
    action.clampWhenFinished = !repeats;
    action.play();
    if (this.action) this.action.crossFadeTo(action, .24, false);
    this.action = action;
  }

  update(seconds: number) {
    this.mixer.update(seconds);
    const expression = this.asset.expressions?.[this.activeState] ?? {};
    const smooth = 1 - Math.exp(-12 * seconds);
    for (const mesh of this.face) {
      for (const [name, index] of Object.entries(mesh.morphTargetDictionary ?? {})) {
        const weights = mesh.morphTargetInfluences;
        if (!weights || !Object.values(this.asset.expressions ?? {}).some(values => Object.hasOwn(values, name))) continue;
        const target = expression[name] ?? 0;
        weights[index] += (target - weights[index]) * smooth;
      }
    }
  }

  dispose() {
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.model);
  }
}

function disposeModel(model: Object3D) {
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  model.traverse(object => {
    if (!(object instanceof Mesh)) return;
    object.geometry.dispose();
    const meshMaterials: Material[] = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of meshMaterials) materials.add(material);
  });
  for (const material of materials) {
    for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value);
    material.dispose();
  }
  for (const texture of textures) texture.dispose();
}

export default function WelcomeCharacter({ asset, state }: { asset?: CharacterAsset; state: CharacterState }) {
  const host = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const requestedState = useRef(state);
  useEffect(() => { requestedState.current = state; }, [state]);

  useEffect(() => {
    const container = host.current;
    if (!container || !asset) return;
    const connection = navigator as Navigator & { connection?: { saveData?: boolean }; deviceMemory?: number };
    if (matchMedia("(prefers-reduced-motion: reduce)").matches
      || !matchMedia("(min-width: 950px)").matches || connection.connection?.saveData
      || (connection.deviceMemory !== undefined && connection.deviceMemory < 4)) return;

    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", { alpha: true, antialias: true });
    if (!gl) return;
    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({ canvas, context: gl, alpha: true, antialias: true });
    } catch {
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    container.append(canvas);

    const scene = new Scene();
    const camera = new PerspectiveCamera(33, 1, .05, 25);
    camera.position.set(.62, .45, 4.8);
    camera.lookAt(0, 0, 0);
    scene.add(new HemisphereLight(0xeafff5, 0x274755, 2.15));
    const light = new DirectionalLight(0xffedda, 2.2);
    light.position.set(-3, 5, 4);
    scene.add(light);
    const resize = new ResizeObserver(() => {
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (!width || !height) return;
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    });
    resize.observe(container);

    const abort = new AbortController();
    let model: Object3D | undefined;
    let controller: CharacterController | undefined;
    let frame = 0;
    let previous = 0;
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      if (document.hidden || !controller || now - previous < 30) return;
      controller.play(requestedState.current);
      controller.update(Math.min((now - previous) / 1000, .05));
      renderer.render(scene, camera);
      previous = now;
    };

    void fetch(asset.url, { signal: abort.signal }).then(response => {
      if (!response.ok) throw new Error("Không tải được mô hình trợ lý.");
      return response.arrayBuffer();
    }).then(data => new GLTFLoader().parseAsync(data, "")).then(gltf => {
      if (abort.signal.aborted) {
        disposeModel(gltf.scene);
        return;
      }
      model = gltf.scene;
      const bounds = new Box3().setFromObject(model);
      const center = bounds.getCenter(new Vector3());
      const height = bounds.getSize(new Vector3()).y;
      const scale = 2.15 / Math.max(height, .01);
      model.scale.setScalar(scale);
      model.position.copy(center.multiplyScalar(-scale));
      const stage = new Object3D();
      stage.add(model);
      stage.rotation.y = -.22;
      scene.add(stage);
      controller = new CharacterController(model, gltf.animations, asset);
      controller.play(requestedState.current);
      previous = performance.now();
      frame = requestAnimationFrame(draw);
      setReady(true);
    }).catch((error: unknown) => {
      if (!abort.signal.aborted) console.warn("Mô hình trợ lý HLAS chưa khả dụng.", error);
    });

    return () => {
      abort.abort();
      cancelAnimationFrame(frame);
      resize.disconnect();
      controller?.dispose();
      if (model) disposeModel(model);
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    };
  }, [asset]);

  if (!asset) return null;
  return <div className="rebuild-character" aria-hidden={!ready}>
    <div className="rebuild-character-canvas" ref={host} />
  </div>;
}
