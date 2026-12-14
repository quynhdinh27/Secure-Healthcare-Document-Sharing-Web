// Single-family 1.75px-stroke clinical SVG icon set (zero emojis).
export function Icon({ name, size = 18, className = '', ...rest }) {
  const props = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    className: className ? `ico ${className}` : 'ico',
    'aria-hidden': true,
    ...rest,
  };

  switch (name) {
    case 'shield':
      return <svg {...props}><path d="M12 3l7.5 3v5.8c0 4.8-3.1 8.9-7.5 10.2C7.6 20.7 4.5 16.6 4.5 11.8V6L12 3z" /><path d="M9.5 12.2l1.8 1.8 3.6-3.8" /></svg>;
    case 'shield-alert':
      return <svg {...props}><path d="M12 3l7.5 3v5.8c0 4.8-3.1 8.9-7.5 10.2C7.6 20.7 4.5 16.6 4.5 11.8V6L12 3z" /><path d="M12 9v4" /><circle cx="12" cy="16.2" r="0.6" fill="currentColor" /></svg>;
    case 'medical-cross':
      return <svg {...props}><path d="M12 3l7.5 3v5.8c0 4.8-3.1 8.9-7.5 10.2C7.6 20.7 4.5 16.6 4.5 11.8V6L12 3z" /><path d="M12 8.5v7M8.5 12h7" /></svg>;
    case 'dashboard':
      return <svg {...props}><rect x="3.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="3.5" width="7" height="5" rx="1.5" /><rect x="13.5" y="11.5" width="7" height="9" rx="1.5" /><rect x="3.5" y="13.5" width="7" height="7" rx="1.5" /></svg>;
    case 'folder':
      return <svg {...props}><path d="M3.5 6.5A2 2 0 0 1 5.5 4.5h4.2l2 2.2h6.8a2 2 0 0 1 2 2v8.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-11z" /></svg>;
    case 'file':
      return <svg {...props}><path d="M14 3.5H6.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V9l-5.5-5.5z" /><path d="M14 3.5V9h5.5" /><path d="M8.5 13h7M8.5 16.5h4.5" /></svg>;
    case 'users':
      return <svg {...props}><path d="M16 19v-1.2a3.3 3.3 0 0 0-3.3-3.3H7.3A3.3 3.3 0 0 0 4 17.8V19" /><circle cx="10" cy="8.2" r="3.2" /><path d="M20 19v-1.2a3.3 3.3 0 0 0-2.4-3.1" /><path d="M15.2 5.2a3.2 3.2 0 0 1 0 6" /></svg>;
    case 'key':
      return <svg {...props}><circle cx="8.5" cy="14.5" r="4" /><path d="M11.5 11.7L19.5 4M16 7.5l2.5 2.5M18.5 5l2 2" /></svg>;
    case 'lock':
      return <svg {...props}><rect x="4.5" y="10.5" width="15" height="10" rx="2" /><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" /></svg>;
    case 'activity':
      return <svg {...props}><path d="M3 12h4l2.4-6.5L13.8 18 16.5 12H21" /></svg>;
    case 'upload':
      return <svg {...props}><path d="M12 16V4.5" /><path d="M7.5 9L12 4.5 16.5 9" /><path d="M4 16.5v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" /></svg>;
    case 'download':
      return <svg {...props}><path d="M12 4.5V16" /><path d="M7.5 11.5L12 16l4.5-4.5" /><path d="M4 16.5v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" /></svg>;
    case 'eye':
      return <svg {...props}><path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" /><circle cx="12" cy="12" r="2.8" /></svg>;
    case 'eye-off':
      return <svg {...props}><path d="M3 3l18 18" /><path d="M10.6 10.6a2.8 2.8 0 0 0 3.8 3.8" /><path d="M9.4 5.8A9.8 9.8 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16.8 16.8 0 0 1-3.3 4.1" /><path d="M6.4 7.7C4 9.5 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.3 0 2.6-.3 3.7-.8" /></svg>;
    case 'search':
      return <svg {...props}><circle cx="11" cy="11" r="6.5" /><path d="M20 20l-4.2-4.2" /></svg>;
    case 'plus':
      return <svg {...props}><path d="M12 5v14M5 12h14" /></svg>;
    case 'refresh':
      return <svg {...props}><path d="M20 11a8 8 0 0 0-14.2-5L4 8" /><path d="M4 4v4h4" /><path d="M4 13a8 8 0 0 0 14.2 5L20 16" /><path d="M20 20v-4h-4" /></svg>;
    case 'check':
      return <svg {...props}><circle cx="12" cy="12" r="9" /><path d="M8.5 12.2l2.3 2.3 4.7-5" /></svg>;
    case 'warn':
      return <svg {...props}><path d="M10.4 4.2L2.8 17.5a1.8 1.8 0 0 0 1.6 2.7h15.2a1.8 1.8 0 0 0 1.6-2.7L13.6 4.2a1.8 1.8 0 0 0-3.2 0z" /><path d="M12 9.5v4" /><circle cx="12" cy="16.5" r="0.6" fill="currentColor" /></svg>;
    case 'x-circle':
      return <svg {...props}><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5l5 5M14.5 9.5l-5 5" /></svg>;
    case 'logout':
      return <svg {...props}><path d="M9 20H5.5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2H9" /><path d="M15.5 16.5L20 12l-4.5-4.5" /><path d="M20 12H9" /></svg>;
    case 'menu':
      return <svg {...props}><path d="M4 7h16M4 12h16M4 17h16" /></svg>;
    case 'x':
      return <svg {...props}><path d="M6 6l12 12M18 6L6 18" /></svg>;
    case 'chevron-right':
      return <svg {...props}><path d="M9 6l6 6-6 6" /></svg>;
    case 'arrow-left':
      return <svg {...props}><path d="M19 12H5M11 6l-6 6 6 6" /></svg>;
    case 'laptop':
      return <svg {...props}><rect x="4" y="5" width="16" height="11" rx="2" /><path d="M2 19h20" /></svg>;
    case 'building':
      return <svg {...props}><path d="M4 20V5a1.5 1.5 0 0 1 1.5-1.5h13A1.5 1.5 0 0 1 20 5v15" /><path d="M2 20h20" /><path d="M9 8h1.5M13.5 8H15M9 12h1.5M13.5 12H15M10.5 20v-4h3v4" /></svg>;
    case 'trash':
      return <svg {...props}><path d="M4 7h16M9.5 4h5M6.5 7l1 12.5a1.5 1.5 0 0 0 1.5 1.5h6a1.5 1.5 0 0 0 1.5-1.5L17.5 7" /></svg>;
    case 'edit':
      return <svg {...props}><path d="M15.5 4.5l4 4L9 19H5v-4L15.5 4.5z" /></svg>;
    case 'clock':
      return <svg {...props}><circle cx="12" cy="12" r="9" /><path d="M12 7.5V12l3 2" /></svg>;
    case 'admin':
      return <svg {...props}><circle cx="12" cy="8" r="3.5" /><path d="M5 19.5a7 7 0 0 1 14 0" /><path d="M18 5l1.5 1.5L22 4" /></svg>;
    case 'bell':
      return <svg {...props}><path d="M18 8.5a6 6 0 0 0-12 0c0 6-2.5 7.5-2.5 7.5h17S18 14.5 18 8.5" /><path d="M10.2 19a2 2 0 0 0 3.6 0" /></svg>;
    case 'message':
      return <svg {...props}><path d="M4.5 6.5A2 2 0 0 1 6.5 4.5h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H10l-4.5 3.5V16.5H6.5a2 2 0 0 1-2-2v-8z" /></svg>;
    case 'columns':
      return <svg {...props}><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M12 4.5v15" /></svg>;
    case 'swap':
      return <svg {...props}><path d="M7 7h12M15 3.5L19 7l-4 3.5" /><path d="M17 17H5M9 13.5L5 17l4 3.5" /></svg>;
    case 'bar-chart':
      return <svg {...props}><path d="M4 20h16" /><rect x="6" y="12" width="3" height="8" rx="0.7" /><rect x="11" y="7" width="3" height="13" rx="0.7" /><rect x="16" y="10" width="3" height="10" rx="0.7" /></svg>;
    default:
      return null;
  }
}
