const placeholders = new Set(['thug', 'test', 'testing', 'anonymous', 'unknown', 'user', 'admin', 'guest', 'nobody', 'asdf', 'fuck', 'shit']);

export function normalizeProfileName(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ');
}

export function isProfileNameValid(value: string): boolean {
  const name = normalizeProfileName(value);
  return name.length >= 2 && name.length <= 120
    && /^[\p{L}\p{M}]+(?:[ .'’\-][\p{L}\p{M}]+)*\.?$/u.test(name)
    && !placeholders.has(name.toLowerCase());
}
