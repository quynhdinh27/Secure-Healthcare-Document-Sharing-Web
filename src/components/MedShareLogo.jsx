export function MedShareMark({ size = 36, tone = 'light', className = '' }) {
  return (
    <svg
      className={`medshare-logo__mark ${className}`.trim()}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
    >
      <rect width="64" height="64" rx="12" fill={tone === 'dark' ? '#004B42' : '#006B5C'} />
      <path d="M11 49V15h9l16 19-6 7-10-12v20Z" fill="#FFFFFF" />
      <path d="M34 30 46 15h7v34h-9V29l-4 5Z" fill="#B5E1D9" />
    </svg>
  );
}

export function MedShareLogo({ size = 36, tone = 'light', subtitle }) {
  return (
    <div className="medshare-logo" data-tone={tone}>
      <MedShareMark size={size} tone={tone} />
      <div className="medshare-logo__text">
        <span className="medshare-logo__wordmark">MedShare</span>
        {subtitle && <span className="medshare-logo__sub">{subtitle}</span>}
      </div>
    </div>
  );
}
