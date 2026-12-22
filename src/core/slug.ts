export const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,99}$/;

const WINDOWS_RESERVED_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

export function isValidSlug(slug: string): boolean {
  if (!SLUG_REGEX.test(slug)) {
    return false;
  }
  if (WINDOWS_RESERVED_NAMES.has(slug)) {
    return false;
  }
  return true;
}

export function assertValidSlug(slug: string): string {
  if (!isValidSlug(slug)) {
    throw new Error(
      `Invalid slug "${slug}": must match ${SLUG_REGEX.source} and not be a reserved filename.`
    );
  }
  return slug;
}

export function slugifyTitle(title: string, fallback = "note"): string {
  const normalized = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90)
    .replace(/-+$/g, "");

  let candidate = normalized.length > 0 ? normalized : fallback;
  if (WINDOWS_RESERVED_NAMES.has(candidate)) {
    candidate = `${candidate}-note`;
  }
  if (!isValidSlug(candidate)) {
    candidate = fallback;
  }
  return candidate;
}

export async function allocateUniqueSlug(
  baseTitle: string,
  exists: (slug: string) => Promise<boolean>
): Promise<string> {
  const base = slugifyTitle(baseTitle);
  if (!(await exists(base))) {
    return assertValidSlug(base);
  }

  for (let suffix = 2; suffix < 10000; suffix += 1) {
    const suffixText = `-${suffix}`;
    const trimmedBase = base.slice(0, 100 - suffixText.length).replace(/-+$/g, "") || "note";
    const candidate = `${trimmedBase}${suffixText}`;
    if (isValidSlug(candidate) && !(await exists(candidate))) {
      return candidate;
    }
  }

  throw new Error(`Unable to allocate unique slug for "${baseTitle}"`);
}
