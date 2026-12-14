import { useEffect, useEffectEvent, useRef, useState } from "react";
import textureUrl from "../../assets/earth-blue-marble.webp?url";
import { AtlasIcon } from "./AtlasIcons";

export function EarthArrival({ onDone }: { onDone: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  const finish = useEffectEvent(onDone);

  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    const device = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } };
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      finish();
      return;
    }
    const weak = device.connection?.saveData || (device.deviceMemory ?? 8) < 4;
    const limit = window.setTimeout(finish, weak ? 1700 : 4300);
    if (weak || !window.WebGL2RenderingContext) return () => clearTimeout(limit);

    let dispose: (() => void) | undefined;
    let cancel = false;
    void import("three").then(async three => {
      if (cancel) return;
      const renderer = new three.WebGLRenderer({ canvas: target, alpha: true, antialias: false, powerPreference: "low-power" });
      const camera = new three.PerspectiveCamera(35, 1, .1, 24);
      const scene = new three.Scene();
      const sphere = new three.SphereGeometry(1, 56, 36);
      const surface = new three.MeshStandardMaterial({ roughness: .94, metalness: 0 });
      const planet = new three.Mesh(sphere, surface);
      scene.add(planet, new three.AmbientLight(0xbad9fe, .46));
      const sun = new three.DirectionalLight(0xfff3df, 2.05);
      sun.position.set(-2.8, 2, 4.1);
      scene.add(sun);
      const haze = new three.ShaderMaterial({
        vertexShader: `
          varying vec3 normalView;
          varying vec3 directionView;
          void main() {
            vec4 positionView = modelViewMatrix * vec4(position, 1.0);
            normalView = normalize(normalMatrix * normal);
            directionView = normalize(-positionView.xyz);
            gl_Position = projectionMatrix * positionView;
          }`,
        fragmentShader: `
          varying vec3 normalView;
          varying vec3 directionView;
          void main() {
            float rim = pow(1.0 - abs(dot(normalize(normalView), normalize(directionView))), 3.4);
            gl_FragColor = vec4(0.21, 0.62, 1.0, rim * 0.8);
          }`,
        transparent: true, depthWrite: false, side: three.BackSide, blending: three.AdditiveBlending,
      });
      const atmosphere = new three.Mesh(sphere, haze);
      atmosphere.scale.setScalar(1.045);
      scene.add(atmosphere);

      let frame = 0;
      let texture: InstanceType<typeof three.Texture> | null = null;
      function resize() {
        const width = Math.max(1, target!.clientWidth);
        const height = Math.max(1, target!.clientHeight);
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
      }
      const observer = new ResizeObserver(resize);
      observer.observe(target);
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.35));
      resize();
      dispose = () => {
        cancelAnimationFrame(frame);
        observer.disconnect();
        texture?.dispose();
        sphere.dispose();
        surface.dispose();
        haze.dispose();
        renderer.dispose();
      };
      const loaded = await new three.TextureLoader().loadAsync(textureUrl);
      if (cancel) {
        loaded.dispose();
        return;
      }
      texture = loaded;
      texture.colorSpace = three.SRGBColorSpace;
      texture.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
      surface.map = texture;
      surface.needsUpdate = true;
      setReady(true);
      const started = performance.now();
      const look = new three.Vector3(.1, .09, 0);
      function render(now: number) {
        if (cancel) return;
        const progress = Math.min(1, (now - started) / 3400);
        const eased = progress * progress * (3 - 2 * progress);
        planet.rotation.y = 1.95 + eased * .93;
        planet.rotation.z = -.13 + eased * .07;
        camera.position.set(.12 + eased * .07, .74 + eased * .49, 5.4 - eased * 2.0);
        camera.lookAt(look);
        if (!document.hidden) renderer.render(scene, camera);
        if (progress < 1) frame = requestAnimationFrame(render);
        else finish();
      }
      frame = requestAnimationFrame(render);
    }).catch(() => {
      // Ảnh vệ tinh cục bộ vẫn có thể hiển thị khi WebGL không khả dụng.
      dispose?.();
      dispose = undefined;
    });

    return () => {
      cancel = true;
      clearTimeout(limit);
      dispose?.();
    };
  }, []);

  return <section className="earth-arrival" aria-label="Khởi động HLAS">
    <div className="earth-arrival-art" data-ready={ready}>
      <img src={textureUrl} alt="" />
      <canvas ref={canvas} aria-hidden="true" />
    </div>
    <div className="earth-arrival-copy">
      <span><AtlasIcon name="logo" /> HLAS</span>
      <h1>Thẩm định địa chính<br />Hà An</h1>
    </div>
    <button type="button" className="earth-arrival-skip" onClick={onDone}>Bỏ qua giới thiệu</button>
    <small>Ảnh bề mặt: NASA Earth Observatory · Blue Marble, 2004</small>
  </section>;
}
