// Match Vietnamese display names with or without accents, as in the MySQL directory.
export function normalizeSearch(value) {
  return String(value ?? '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd');
}
