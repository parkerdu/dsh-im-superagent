const paths = {
  ding: <><path d="M5 11.5c0-4 3.4-7 7.5-7 3.6 0 6.5 2.4 6.5 5.6 0 2.5-1.9 4.5-4.4 5.1l.9 2.9-3.6-1.9c-.4.1-.8.1-1.3.1C7.3 16.3 5 14.3 5 11.5z" fill="currentColor"/><path d="M10.2 8.8l3.9 1.6-1.9 1.4 1.4 1.9-3.9-1.7 1.7-1.4z" fill="#FFF"/></>,
  feishu: <><path d="M4.5 7.5l6.4 3.1 8.6-5.1-3.3 9.7-6.1 3.3-5.6-4.3z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"/></>,
  collapse: <><path d="M4 6h16M10 12h10M4 18h16M7 9l-3 3 3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></>,
  expand: <><path d="M4 6h16M4 12h10M4 18h16M17 9l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></>,
  gear: <><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" strokeWidth="1.6"/><path d="M9.5 4.5 10 2h4l.5 2.5 2.7 1.6 2.5-.8 2 3.4-1.9 1.8v3l1.9 1.8-2 3.4-2.5-.8-2.7 1.6L14 22h-4l-.5-2.5-2.7-1.6-2.5.8-2-3.4 1.9-1.8v-3L2.3 8.7l2-3.4 2.5.8Z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"/></>,
  stop: <><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" strokeWidth="1.7"/><rect x="9" y="9" width="6" height="6" rx="1.2" fill="currentColor"/></>,
  ban: <><circle cx="12" cy="12" r="8.2" fill="none" stroke="currentColor" strokeWidth="1.6"/><path d="M6.3 6.3l11.4 11.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/></>,
  search: <><circle cx="10.5" cy="10.5" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.55"/><path d="M15 15l4 4" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round"/></>,
  phone: <><path d="M6.5 4.5h3l1.4 3.5-1.8 1.5a10 10 0 0 0 5.4 5.4l1.5-1.8 3.5 1.4v3a1.5 1.5 0 0 1-1.6 1.5C10.5 18.6 5.4 13.5 5 6.1A1.5 1.5 0 0 1 6.5 4.5z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/></>,
  folder: <><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/></>,
  userPlus: <><circle cx="10" cy="8.5" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.5"/><path d="M4.5 18.5c.8-3.2 3-4.8 5.5-4.8s4.7 1.6 5.5 4.8M17.5 8v5M15 10.5h5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></>,
  smile: <><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" strokeWidth="1.5"/><circle cx="9.2" cy="10" r="1" fill="currentColor"/><circle cx="14.8" cy="10" r="1" fill="currentColor"/><path d="M8.8 14.3c.9 1.3 2.1 1.9 3.2 1.9s2.3-.6 3.2-1.9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></>,
  thumb: <><path d="M7 10.5v8H4.5v-8zM7 10.5l3.5-6c1 0 2 .7 1.8 2.2L11.6 10h5.7a1.7 1.7 0 0 1 1.7 2l-1 5.2a1.8 1.8 0 0 1-1.8 1.3H7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/></>,
  scissors: <><circle cx="7" cy="7.5" r="2.3" fill="none" stroke="currentColor" strokeWidth="1.5"/><circle cx="7" cy="16.5" r="2.3" fill="none" stroke="currentColor" strokeWidth="1.5"/><path d="M9 9l9.5 7M9 15l9.5-7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></>,
  upload: <><rect x="4.5" y="5.5" width="15" height="13" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5"/><path d="M12 14.5V9M9.5 11.2L12 8.7l2.5 2.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></>,
  plusCircle: <><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" strokeWidth="1.5"/><path d="M12 8.5v7M8.5 12h7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></>,
  fullscreen: <><path d="M5 9V5h4M15 5h4v4M19 15v4h-4M9 19H5v-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></>,
  menu: <><path d="M5 7h14M5 12h14M5 17h14" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round"/></>,
  bolt: <><path d="M13 3L6.5 13h5l-1 8L17.5 11h-5z" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinejoin="round"/></>,
  back: <><path d="M14.5 6l-6 6 6 6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></>,
  bellOff: <><path d="M6 15.5h12l-1.4-2V10a4.6 4.6 0 0 0-7.4-3.6M4.5 4.5l15 15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></>,
  refresh: <><path d="M19 12a7 7 0 1 1-2-4.9M19 4.5v3.8h-3.8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></>,
}
export function Glyph({ name, size = 16 }: { name: keyof typeof paths; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">{paths[name]}</svg>
}
