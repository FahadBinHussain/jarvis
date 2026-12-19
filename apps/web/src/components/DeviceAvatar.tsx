import type { ReactNode } from 'react';
import type { DeviceRow } from '../api';
import { apiUrl } from '../config';

function isPhoneLike(name: string, device?: DeviceRow): boolean {
  const s = `${name} ${device?.hostname ?? ''} ${device?.id ?? ''}`.toLowerCase();
  return (
    (device ? !device.sshUser : false) ||
    s.includes('xiaomi') ||
    s.includes('android') ||
    s.includes('pixel') ||
    s.includes('samsung') ||
    s.includes('phone')
  );
}

export function DeviceAvatar({
  device,
  name,
  devices,
  size = 20,
}: {
  device?: DeviceRow | null;
  name?: string | null;
  devices?: DeviceRow[];
  size?: number;
}): ReactNode {
  const resolved =
    device ??
    (name && devices
      ? devices.find(
          (d) =>
            d.name.toLowerCase() === name.trim().toLowerCase() ||
            d.id.toLowerCase() === name.trim().toLowerCase() ||
            (d.hostname && d.hostname.toLowerCase() === name.trim().toLowerCase()),
        ) ?? null
      : null);

  const label = resolved?.name ?? name ?? 'device';

  if (resolved?.avatarUrl) {
    return (
      <img
        src={apiUrl(resolved.avatarUrl)}
        alt={label}
        title={label}
        style={{
          width: size,
          height: size,
          borderRadius: Math.max(4, Math.round(size * 0.25)),
          objectFit: 'cover',
          display: 'inline-block',
          flexShrink: 0,
        }}
      />
    );
  }

  if (isPhoneLike(label, resolved ?? undefined)) {
    return (
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        aria-hidden="true"
        style={{ flexShrink: 0, opacity: 0.78 }}
      >
        <rect x="7" y="2.5" width="10" height="19" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
        <rect x="10.5" y="18.2" width="3" height="1.2" rx="0.6" fill="currentColor" />
      </svg>
    );
  }

  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      aria-hidden="true"
      style={{ flexShrink: 0, opacity: 0.78 }}
    >
      <rect x="3.5" y="4.5" width="17" height="11.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M2 18.5h20" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}
