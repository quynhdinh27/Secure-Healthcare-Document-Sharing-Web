export function MedKeyLogo({ dark = false }) {
  const file = dark ? 'medkey-logo-dark-bg.svg' : 'medkey-logo.svg';
  return (
    <img
      className="mk-logo"
      alt="MedKey"
      width="250"
      height="64"
      src={`${import.meta.env?.BASE_URL ?? '/'}images/${file}`}
    />
  );
}

export function FolderIcon({ large = false }) {
  return (
    <span className={`mk-folder${large ? ' large' : ''}`} aria-hidden="true">
      <span className="paper" />
      <span className="front">{large && <span />}</span>
    </span>
  );
}

export function FileIcon({ name }) {
  const extension = String(name ?? '')
    .match(/\.(pdf|png|jpe?g|docx?|xlsx?|txt|dcm)$/i)?.[1]
    ?.toUpperCase();
  return (
    <span className="mk-file" aria-hidden="true" data-type={extension}>
      {extension || 'FILE'}
    </span>
  );
}

export function Initials({ name }) {
  const words = String(name || '')
    .trim()
    .replace(/^(dr\.?|bs\.?|nurse|prof\.?|mr\.?|mrs\.?|ms\.?)\s+/i, '')
    .split(/\s+/);
  const label = (words[0]?.[0] || '') + (words.length > 1 ? words[words.length - 1]?.[0] || '' : '');
  return (
    <span className="mk-initials" aria-hidden="true">
      {label.toUpperCase()}
    </span>
  );
}
