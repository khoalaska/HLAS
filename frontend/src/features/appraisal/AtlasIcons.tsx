import type { ReactNode } from "react";

const paths = {
  coordinates: <><circle cx="12" cy="12" r="3"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/></>,
  document: <><path d="M4 8V5a1 1 0 0 1 1-1h3m8 0h3a1 1 0 0 1 1 1v3M4 16v3a1 1 0 0 0 1 1h3m8 0h3a1 1 0 0 0 1-1v-3M7 12h10"/></>,
  search: <><circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 5 5"/></>,
  compare: <><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12 5v14"/></>,
  arrival: <path d="m21 3-7 18-3.5-7.5L3 10l18-7Z"/>,
  parcel: <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/>,
  layers: <path d="m3 8 9-5 9 5-9 5-9-5Zm0 4 9 5 9-5M3 16l9 5 9-5"/>,
  overlap: <><circle cx="9" cy="10" r="5"/><circle cx="15" cy="14" r="5"/></>,
  moon: <path d="M20 15.5A8 8 0 0 1 8.5 4 8.4 8.4 0 1 0 20 15.5Z"/>,
  sun: <><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2"/></>,
  close: <path d="m6 6 12 12M18 6 6 18"/>,
  cases: <><path d="M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z"/><path d="M8 13h8"/></>,
  logo: <><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z" stroke="#93c5fd"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9" stroke="#6ee7b7"/></>,
} satisfies Record<string, ReactNode>;

export type AtlasIconName = keyof typeof paths;

export function AtlasIcon({ name }: { name: AtlasIconName }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{paths[name]}</svg>;
}
