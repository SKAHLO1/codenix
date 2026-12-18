const PATHS = {
  grid: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  activity: 'M2 12h5l3-9 4 18 3-9h5',
  alert: 'M10.5 4a1.7 1.7 0 013 0l9 15a1.5 1.5 0 01-1.5 2H3a1.5 1.5 0 01-1.5-2z M12 10v4m0 3v.2',
  layers: 'M3 6l9-4 9 4-9 4z M3 12l9 4 9-4 M3 17l9 4 9-4',
  shield: 'M12 2l8 3v7q0 6-8 10-8-4-8-10V5z M8.5 12l2 2 5-5',
  agent: 'M4 7h16q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V9q0-2 2-2M12 7V3H9M8 12v2m8-2v2',
  settings: 'M4 7h5m4 0h7M4 17h9m4 0h3M9 4h4v6H9zM13 14h4v6h-4z',
  swap: 'M3 7h17l-4-4m5 14H4l4 4M20 7l-4 4M4 17l4-4',
  clock: 'M21 12a9 9 0 11-18 0 9 9 0 0118 0M12 7v5l3 2',
  file: 'M13 3H5v18h14V9l-6-6v6h6M9 13h6m-6 4h4',
  play: 'M6 4l13 8-13 8z',
  pause: 'M8 5v14M16 5v14',
  terminal: 'M4 5l7 7-7 7m9 0h7',
  folder: 'M3 5h7l2 2h9v13H3z',
  menu: 'M3 5h18M3 12h18M3 19h18',
}
export type IconName = keyof typeof PATHS

export const Icon = ({ name }: { name: IconName }) => (
  <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={PATHS[name]} />
  </svg>
)
