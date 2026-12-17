import dns from 'dns/promises';
import net from 'net';

const MEDIA_FIELDS = ['image', 'video', 'audio', 'document', 'sticker'] as const;
const ALLOWED_MESSAGE_KEYS = new Set<string>([
  'text',
  'caption',
  'mimetype',
  'fileName',
  'ptt',
  'gifPlayback',
  'mentions',
  'location',
  'contacts',
  'react',
  'delete',
  'poll',
  ...MEDIA_FIELDS
]);

const ALLOWED_OPTION_KEYS = new Set<string>([
  'quoted',
  'ephemeralExpiration',
  'mediaUploadTimeoutMs'
]);

const MAX_MEDIA_BYTES = 15 * 1024 * 1024; // 15 MB
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function extractMappedIPv4(ipv6: string): string | null {
  const lower = ipv6.toLowerCase();
  // Dotted-quad form: ::ffff:127.0.0.1
  const dottedMatch = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dottedMatch) {
    return dottedMatch[1];
  }
  // Hex form: ::ffff:7f00:1 or ::ffff:7f00:0001
  const hexMatch = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMatch) {
    const hi = parseInt(hexMatch[1], 16);
    const lo = parseInt(hexMatch[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

export function isPrivateOrReservedIP(rawIp: string): boolean {
  const ip = stripBrackets(rawIp.trim()).toLowerCase();
  const ipVersion = net.isIP(ip);

  if (ipVersion === 4) {
    return isPrivateIPv4(ip);
  }

  if (ipVersion === 6) {
    // Strip zone index if present
    const clean = ip.split('%')[0];
    if (clean === '::' || clean === '::1' || clean === '0:0:0:0:0:0:0:1' || clean === '0:0:0:0:0:0:0:0') {
      return true;
    }
    const mappedV4 = extractMappedIPv4(clean);
    if (mappedV4) {
      return isPrivateIPv4(mappedV4);
    }
    // Unique local (fc00::/7 -> fc.. or fd..), link-local (fe80::/10 -> fe8..feb), multicast (ff00::/8)
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(clean)) return true;
    if (clean.startsWith('ff')) return true;
    return false;
  }

  return true;
}

async function validatePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Media URL must be a valid http(s) URL (local file paths are not allowed)');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Media URL must use http:// or https://');
  }

  const host = stripBrackets(parsed.hostname.toLowerCase());
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    throw new Error('Media URL cannot point to local or internal hosts');
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIP(host)) {
      throw new Error('Media URL cannot point to private or reserved IP addresses');
    }
    return parsed;
  }

  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0) {
    throw new Error('Media URL hostname could not be resolved');
  }

  for (const record of records) {
    if (isPrivateOrReservedIP(record.address)) {
      throw new Error('Media URL resolves to a private or reserved IP address');
    }
  }

  return parsed;
}

async function fetchSafeMediaBuffer(rawUrl: string): Promise<Buffer> {
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const validatedUrl = await validatePublicUrl(currentUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    let response: globalThis.Response;
    try {
      response = await fetch(validatedUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error('Media URL returned redirect without Location header');
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error('Media URL exceeded maximum redirect limit');
      }
      currentUrl = new URL(location, validatedUrl).toString();
      continue;
    }

    if (!response.ok) {
      throw new Error(`Failed to fetch media URL (HTTP ${response.status})`);
    }

    const contentLength = response.headers.get('content-length');
    if (contentLength && parseInt(contentLength, 10) > MAX_MEDIA_BYTES) {
      throw new Error('Remote media exceeds maximum allowed size (15 MB)');
    }

    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength > MAX_MEDIA_BYTES) {
      throw new Error('Remote media exceeds maximum allowed size (15 MB)');
    }

    return Buffer.from(arrayBuffer);
  }

  throw new Error('Failed to fetch remote media');
}

/**
 * Strictly validates and sanitizes a message payload against an allowlist of keys.
 * Any remote media URL is downloaded safely into a Buffer so Baileys never accesses
 * the local filesystem or performs unvalidated HTTP requests.
 */
export async function sanitizeMessagePayload(message: unknown): Promise<Record<string, unknown>> {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw new Error('Message payload must be a valid object');
  }

  const input = message as Record<string, unknown>;
  const unknownKeys = Object.keys(input).filter((k) => !ALLOWED_MESSAGE_KEYS.has(k));
  if (unknownKeys.length > 0) {
    throw new Error(`Unsupported message field(s): ${unknownKeys.join(', ')}`);
  }

  const sanitized: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(input)) {
    if ((MEDIA_FIELDS as readonly string[]).includes(key)) {
      if (Buffer.isBuffer(value)) {
        sanitized[key] = value;
      } else if (value && typeof value === 'object' && !Array.isArray(value) && 'url' in value) {
        const rawUrl = (value as Record<string, unknown>).url;
        if (typeof rawUrl !== 'string') {
          throw new Error(`Media "${key}.url" must be a string`);
        }
        sanitized[key] = await fetchSafeMediaBuffer(rawUrl);
      } else {
        throw new Error(`Media field "${key}" must be an object with a public http(s) url`);
      }
    } else {
      sanitized[key] = value;
    }
  }

  return sanitized;
}

/**
 * Whitelists safe sendMessage options.
 */
export function sanitizeSendOptions(options: unknown): Record<string, unknown> {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return {};
  }
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options as Record<string, unknown>)) {
    if (ALLOWED_OPTION_KEYS.has(key)) {
      safe[key] = value;
    }
  }
  return safe;
}
