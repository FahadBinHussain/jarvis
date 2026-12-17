/**
 * The account constellation: one orb per enrolled mailbox, placed by a
 * stable hash of the address so the sky does not reshuffle between loads.
 * an orb pulses when its account synced recently -- new mail arriving
 * reads as the sky lighting up, which is the whole point of the piece.
 * purely presentational: the data arrives as props from the overview tab.
 *
 * Port of Wopr's Constellation.tsx (three + @react-three/fiber +
 * @react-three/drei, same versions as apps/cloud -- D1 option (a)).
 * Next.js-isms dropped: no 'use client', no next/dynamic (the overview
 * tab lazy-loads this with React.lazy instead, so three.js still never
 * reaches the first paint).
 *
 * Quirk carried over as-is from Wopr: the sphere math divides the index
 * by 24, so orbs past #24 fall below the sphere on the pole axis instead
 * of spreading over it. Same shape as Wopr -- do not "fix" it here
 * without a visual check against Wopr, or the two skies diverge.
 */

import { OrbitControls, Stars } from '@react-three/drei';
import { Canvas, useFrame } from '@react-three/fiber';
import { useMemo, useRef } from 'react';
import type * as THREE from 'three';
import type { EngineAccount } from '../api';

function hashOf(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function Orb({ account, index }: { account: EngineAccount; index: number }) {
  const ref = useRef<THREE.Mesh>(null);
  const seed = useMemo(() => hashOf(account.email), [account.email]);
  const position = useMemo<[number, number, number]>(() => {
    const golden = Math.PI * (3 - Math.sqrt(5));
    const y = 1 - (index / Math.max(1, 24)) * 2;
    const radius = Math.sqrt(Math.max(0, 1 - y * y)) * 3.4;
    const theta = golden * index;
    return [Math.cos(theta) * radius, y * 3.4, Math.sin(theta) * radius];
  }, [index]);
  const recentMs = account.lastSyncAt ? Date.now() - new Date(account.lastSyncAt).getTime() : Number.POSITIVE_INFINITY;
  const hot = recentMs < 10 * 60_000;
  const broken = Boolean(account.lastSyncError);
  const color = broken ? '#f0563a' : hot ? '#3ef2b6' : '#5f7ea6';
  const phase = (seed % 628) / 100;

  useFrame(({ clock }) => {
    const mesh = ref.current;
    if (!mesh) return;
    const t = clock.getElapsedTime();
    const pulse = hot ? 1 + Math.sin(t * 3 + phase) * 0.22 : 1 + Math.sin(t * 0.9 + phase) * 0.05;
    mesh.scale.setScalar(pulse);
    mesh.rotation.y = t * 0.15 + phase;
  });

  return (
    <mesh ref={ref} position={position}>
      <icosahedronGeometry args={[broken ? 0.16 : 0.13, 1]} />
      <meshStandardMaterial color={color} emissive={color} emissiveIntensity={hot ? 2.4 : 0.9} roughness={0.25} metalness={0.1} />
    </mesh>
  );
}

export function Constellation({ accounts }: { accounts: EngineAccount[] }) {
  return (
    <div
      style={{ height: 420, width: '100%', overflow: 'hidden', borderRadius: '1.1rem' }}
      role="img"
      aria-label={`${accounts.length} enrolled accounts as a 3d constellation`}
    >
      <Canvas camera={{ position: [0, 1.6, 8.2], fov: 55 }} dpr={[1, 2]}>
        <color attach="background" args={['#0b0e1a']} />
        <ambientLight intensity={0.5} />
        <pointLight position={[6, 6, 6]} intensity={60} />
        <Stars radius={40} depth={30} count={2200} factor={3} saturation={0} fade speed={0.6} />
        {accounts.map((a, i) => (
          <Orb key={a.email} account={a} index={i} />
        ))}
        <OrbitControls enablePan={false} enableZoom={false} autoRotate autoRotateSpeed={0.5} />
      </Canvas>
    </div>
  );
}
