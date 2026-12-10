(async () => {
  document.querySelector("[data-close-window]")?.addEventListener("click", () => window.close());

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const canvas = document.getElementById("auth-orb");
  if (!canvas || reducedMotion) return;

  try {
    const THREE = await import("/oauth/frappe/assets/three/three.module.min.js");
    const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.8));

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
    camera.position.z = 5.6;

    const group = new THREE.Group();
    scene.add(group);

    const geometry = new THREE.IcosahedronGeometry(1.72, 3);
    const material = new THREE.MeshPhysicalMaterial({
      color: 0x6579e4,
      emissive: 0x182653,
      emissiveIntensity: 0.42,
      roughness: 0.32,
      metalness: 0.18,
      wireframe: true,
      transparent: true,
      opacity: 0.42,
    });
    const globe = new THREE.Mesh(geometry, material);
    globe.position.set(-2.15, 0.25, 0);
    group.add(globe);

    const core = new THREE.Mesh(
      new THREE.IcosahedronGeometry(1.18, 2),
      new THREE.MeshBasicMaterial({ color: 0x91a8ff, transparent: true, opacity: 0.08, wireframe: true })
    );
    core.position.copy(globe.position);
    group.add(core);

    const pointGeometry = new THREE.BufferGeometry();
    const points = new Float32Array(180 * 3);
    for (let index = 0; index < points.length; index += 3) {
      const radius = 2.2 + Math.random() * 1.8;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      points[index] = radius * Math.sin(phi) * Math.cos(theta) - 2.15;
      points[index + 1] = radius * Math.sin(phi) * Math.sin(theta) + 0.25;
      points[index + 2] = radius * Math.cos(phi);
    }
    pointGeometry.setAttribute("position", new THREE.BufferAttribute(points, 3));
    group.add(new THREE.Points(pointGeometry, new THREE.PointsMaterial({
      color: 0xaabaff,
      size: 0.018,
      transparent: true,
      opacity: 0.5,
    })));

    let pointerX = 0;
    let pointerY = 0;
    window.addEventListener("pointermove", (event) => {
      pointerX = (event.clientX / window.innerWidth - 0.5) * 0.32;
      pointerY = (event.clientY / window.innerHeight - 0.5) * 0.32;
    }, { passive: true });

    const resize = () => {
      renderer.setSize(window.innerWidth, window.innerHeight, false);
      camera.aspect = window.innerWidth / window.innerHeight;
      camera.updateProjectionMatrix();
    };
    resize();
    window.addEventListener("resize", resize, { passive: true });

    const clock = new THREE.Clock();
    const animate = () => {
      const elapsed = clock.getElapsedTime();
      globe.rotation.y = elapsed * 0.08 + pointerX;
      globe.rotation.x = elapsed * 0.035 + pointerY;
      core.rotation.y = elapsed * -0.12 - pointerX;
      group.position.x = pointerX * 0.45;
      group.position.y = -pointerY * 0.35;
      renderer.render(scene, camera);
      requestAnimationFrame(animate);
    };
    animate();
  } catch {
    canvas.remove();
  }
})();
