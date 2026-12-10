import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import * as THREE from "three";
import "./styles.css";

function meta(name) {
  return document.querySelector(`meta[name="${name}"]`)?.content || "";
}

function Orb() {
  const canvas = useRef(null);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const renderer = new THREE.WebGLRenderer({ canvas: canvas.current, alpha: true, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.8));
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
    camera.position.z = 5.7;
    const group = new THREE.Group();
    scene.add(group);

    const globe = new THREE.Mesh(
      new THREE.IcosahedronGeometry(1.7, 3),
      new THREE.MeshPhysicalMaterial({
        color: 0x6579e4,
        emissive: 0x182653,
        emissiveIntensity: 0.42,
        roughness: 0.32,
        metalness: 0.18,
        wireframe: true,
        transparent: true,
        opacity: 0.42,
      })
    );
    globe.position.set(-2.15, 0.25, 0);
    group.add(globe);

    const starPositions = new Float32Array(540);
    for (let i = 0; i < starPositions.length; i += 3) {
      const radius = 2.2 + Math.random() * 1.8;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      starPositions[i] = radius * Math.sin(phi) * Math.cos(theta) - 2.15;
      starPositions[i + 1] = radius * Math.sin(phi) * Math.sin(theta) + 0.25;
      starPositions[i + 2] = radius * Math.cos(phi);
    }
    const stars = new THREE.BufferGeometry();
    stars.setAttribute("position", new THREE.BufferAttribute(starPositions, 3));
    group.add(new THREE.Points(stars, new THREE.PointsMaterial({ color: 0xaabaff, size: 0.018, transparent: true, opacity: 0.5 })));

    let pointerX = 0;
    let pointerY = 0;
    const move = (event) => {
      pointerX = (event.clientX / window.innerWidth - 0.5) * 0.32;
      pointerY = (event.clientY / window.innerHeight - 0.5) * 0.32;
    };
    window.addEventListener("pointermove", move, { passive: true });
    const resize = () => {
      renderer.setSize(window.innerWidth, window.innerHeight, false);
      camera.aspect = window.innerWidth / window.innerHeight;
      camera.updateProjectionMatrix();
    };
    resize();
    window.addEventListener("resize", resize, { passive: true });
    const clock = new THREE.Clock();
    let frame;
    const animate = () => {
      const elapsed = clock.getElapsedTime();
      globe.rotation.set(elapsed * 0.035 + pointerY, elapsed * 0.08 + pointerX, 0);
      group.position.set(pointerX * 0.45, -pointerY * 0.35, 0);
      renderer.render(scene, camera);
      frame = requestAnimationFrame(animate);
    };
    animate();
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("resize", resize);
      renderer.dispose();
    };
  }, []);

  return <canvas className="auth-orb" ref={canvas} aria-hidden="true" />;
}

function App() {
  const [state] = useState(meta("junel-request"));
  const step = meta("junel-step");
  const error = meta("junel-error");
  const otp = step === "otp";
  const expired = step === "expired";

  if (expired) {
    return (
      <>
        <Orb />
        <main className="shell expired-shell">
          <div className="brand"><span className="mark">J</span><span>JunelAI secure access</span></div>
          <section className="card recovery-card">
            <p className="eyebrow">Session interrupted</p>
            <h1>Authorization expired</h1>
            <p className="intro">The sign-in window is no longer valid. Return to ChatGPT or Gemini and restart the MCP connection.</p>
            <button type="button" onClick={() => window.close()}><span>Close this window</span></button>
          </section>
        </main>
      </>
    );
  }

  return (
    <>
      <Orb />
      <main className="shell">
        <div className="brand"><span className="mark">J</span><span>JunelAI secure access</span></div>
        <section className="card">
          <p className="eyebrow">{otp ? "Two-step verification" : "ERPNext authentication"}</p>
          <h1>{otp ? "Check your identity" : "Welcome back"}</h1>
          <p className="intro">
            {otp
              ? meta("junel-prompt") || "Enter the verification code requested by ERPNext."
              : <>{meta("junel-client")} is requesting access to <strong>{meta("junel-erpnext")}</strong>.</>}
          </p>
          {otp && <p className="intro muted">Connecting {meta("junel-client")} to <strong>{meta("junel-erpnext")}</strong>.</p>}
          {error && <p className="alert" role="alert">{error}</p>}
          <form method="post" action="/oauth/frappe/login">
            <input type="hidden" name="request" value={state} />
            {otp ? (
              <>
                <input type="hidden" name="step" value="otp" />
                <label><span>Verification code</span><input name="otp" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{4,10}" required maxLength="10" placeholder="123456" /></label>
              </>
            ) : (
              <>
                <label><span>Username or email</span><input name="usr" autoComplete="username" required maxLength="255" placeholder="you@company.com" /></label>
                <label><span>Password</span><input name="pwd" type="password" autoComplete="current-password" required maxLength="4096" placeholder="Enter your password" /></label>
              </>
            )}
            <button type="submit"><span>{otp ? "Verify securely" : "Continue securely"}</span><b aria-hidden="true">→</b></button>
          </form>
          {otp && (
            <form method="post" action="/oauth/frappe/login">
              <input type="hidden" name="request" value={state} />
              <input type="hidden" name="step" value="restart" />
              <button className="secondary" type="submit">Start over</button>
            </form>
          )}
          <p className="privacy">{otp ? "Never share this code with anyone except your configured ERPNext verification flow." : "Credentials and OTP codes are transmitted directly to ERPNext over HTTPS. JunelAI does not store your password or ERPNext SID."}</p>
        </section>
      </main>
    </>
  );
}

createRoot(document.getElementById("root")).render(<App />);
