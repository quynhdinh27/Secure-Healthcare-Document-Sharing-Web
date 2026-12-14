export function MedShareMark({ size = 34, className = '' }) {
  return (
    <svg
      className={`medshare-logo__mark ${className}`.trim()}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
    >
      <rect width="64" height="64" rx="14" fill="#18549A" />
      <path d="M27 16h10v11h11v10H37v11H27V37H16V27h11V16Z" fill="#FFFFFF" />
    </svg>
  );
}

export function MedShareLogo({ size = 34, subtitle = 'Hospital Portal' }) {
  return (
    <div className="medshare-logo">
      <MedShareMark size={size} />
      <div className="medshare-logo__text">
        <span className="medshare-logo__wordmark">MedCore</span>
        {subtitle && <span className="medshare-logo__sub">{subtitle}</span>}
      </div>
    </div>
  );
}
