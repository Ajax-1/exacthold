import { execFile } from 'child_process';
import fs from 'fs';

if (typeof window !== 'undefined') {
  throw new Error('SECURITY VIOLATION: Server HTTP transport must not run in browser.');
}

const HAS_MAC_CURL_WITH_EXPLICIT_PROXY =
  process.platform === 'darwin' &&
  fs.existsSync('/usr/bin/curl') &&
  Boolean(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY);

function headersToRecord(initHeaders?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!initHeaders) return out;
  if (initHeaders instanceof Headers) {
    initHeaders.forEach((v, k) => {
      out[k] = v;
    });
  } else if (Array.isArray(initHeaders)) {
    for (const [k, v] of initHeaders) {
      out[k] = v;
    }
  } else {
    Object.assign(out, initHeaders);
  }
  return out;
}

function curlProxyFallbackFetch(
  url: string,
  method: string,
  headers: Record<string, string>,
  bodyStr: string | undefined,
  timeoutMs: number
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const maxTimeSec = Math.max(4, Math.ceil(timeoutMs / 1000));
    const args: string[] = [
      '-sS',
      '-L',
      '--max-time',
      String(maxTimeSec),
      '-X',
      method,
      '-w',
      '\n__EXACTHOLD_HTTP_STATUS__:%{http_code}',
    ];

    for (const [k, v] of Object.entries(headers)) {
      args.push('-H', `${k}: ${v}`);
    }

    if (bodyStr !== undefined) {
      args.push('--data-raw', bodyStr);
    }

    args.push(url);

    execFile(
      '/usr/bin/curl',
      args,
      { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs + 2000 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`Network transport failed: ${stderr || err.message}`));
          return;
        }
        const marker = '\n__EXACTHOLD_HTTP_STATUS__:';
        const idx = stdout.lastIndexOf(marker);
        if (idx === -1) {
          resolve(new Response(stdout, { status: 200 }));
          return;
        }
        const payload = stdout.slice(0, idx);
        const statusStr = stdout.slice(idx + marker.length).trim();
        const statusCode = Number(statusStr) || 200;
        resolve(
          new Response(payload, {
            status: statusCode,
            headers: { 'content-type': 'application/json' },
          })
        );
      }
    );
  });
}

async function nativeNodeFetch(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resilient Server HTTP transport:
 * - Preserves Node Happy Eyeballs (IPv6 + IPv4) and TLS session keep-alive on Vercel Serverless & local Node.
 * - Automatically retries transient socket resets (`ECONNRESET`) or `502/503/504` upstream blips with short jittered backoff.
 */
export async function resilientServerFetch(
  input: RequestInfo | URL,
  init?: RequestInit & { timeoutMs?: number; maxRetries?: number }
): Promise<Response> {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

  const timeoutMs = init?.timeoutMs ?? 11_000;
  const maxAttempts = Math.max(1, (init?.maxRetries ?? 2) + 1);
  let lastErr: unknown = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await nativeNodeFetch(url, init, timeoutMs);
      if (
        (res.status === 502 || res.status === 503 || res.status === 504) &&
        attempt < maxAttempts - 1
      ) {
        await new Promise((r) => setTimeout(r, 180 * (attempt + 1)));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, 160 * (attempt + 1)));
      }
    }
  }

  if (HAS_MAC_CURL_WITH_EXPLICIT_PROXY) {
    const method = (init?.method || 'GET').toUpperCase();
    const headers = headersToRecord(init?.headers);
    const bodyStr =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof Uint8Array || Buffer.isBuffer(init?.body)
        ? Buffer.from(init.body).toString('utf-8')
        : undefined;
    return curlProxyFallbackFetch(url, method, headers, bodyStr, timeoutMs);
  }

  throw lastErr instanceof Error ? lastErr : new Error(`Upstream fetch failed for ${url}`);
}
