/** @format */

import proxies from './proxies';
import { USER_AGENTS } from "~/utils/userAgents";

const getHeaders = (userAgent: string, extraHeaders: Record<string, string> = {}) => {
  const isMobile = userAgent.includes("Mobile") || userAgent.includes("Android");
  const isWindows = userAgent.includes("Windows");
  const isMac = userAgent.includes("Macintosh");
  const isLinux = userAgent.includes("Linux");

  let chromeVersion = "137";
  const chromeMatch = userAgent.match(/Chrome\/([0-9]+)/);
  if (chromeMatch && chromeMatch[1]) {
    chromeVersion = chromeMatch[1];
  }

  const defaultHeaders = {
    "User-Agent": userAgent,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "gzip, deflate, br",
    "Sec-Ch-Ua":
      userAgent.includes("Chrome") ?
        `"Chromium";v="${chromeVersion}", "Not(A:Brand";v="24", "Google Chrome";v="${chromeVersion}"`
      : null,
    "Sec-Ch-Ua-Mobile": isMobile ? "?1" : "?0",
    "Sec-Ch-Ua-Platform": `"${
      isMobile && !isWindows && !isMac ? "Android"
      : isWindows ? "Windows"
      : isMac ? "macOS"
      : isLinux ? "Linux"
      : "Unknown"
    }"`,
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "cross-site",
    "Cache-Control": "max-age=0",
    Connection: "keep-alive",
  };

  return { ...defaultHeaders, ...extraHeaders };
};

function getRandomProxy(): string {
  // First try the imported proxies
  if (proxies && Array.isArray(proxies) && proxies.length > 0) {
    return proxies[Math.floor(Math.random() * proxies.length)];
  }

  // Try base64 encoded proxies
  if (process.env.PROXIES_BASE64) {
    try {
      const decodedProxies = Buffer.from(process.env.PROXIES_BASE64, 'base64').toString('utf-8');
      const envProxies = JSON.parse(decodedProxies);
      if (Array.isArray(envProxies) && envProxies.length > 0) {
        return envProxies[Math.floor(Math.random() * envProxies.length)];
      }
    } catch (e) {
      console.warn("Failed to parse PROXIES_BASE64:", e);
    }
  }
  
  // Fallback to single proxy URL
  if (process.env.PROXY_URL) {
    return process.env.PROXY_URL;
  }
  
  throw new Error("No proxies available. Please provide proxies.ts file, PROXIES_BASE64, or set PROXY_URL in environment.");
}

export async function proxyFetch(url: string, options?: RequestInit): Promise<Response> {
  try {
    const proxy = getRandomProxy();
    const proxyUrl = new URL(proxy);
    const userAgent = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
    const defaultHeaders = getHeaders(userAgent);

    proxyUrl.searchParams.set("destination", url.replace(/\/+$/, "")); // Remove trailing slash from url param
    const proxyOptions = {
      ...options,
      headers: {
        ...defaultHeaders,
        ...options?.headers,
      },
    };
    console.log(proxyUrl.toString(), proxyOptions)
    return fetch(proxyUrl.toString(), proxyOptions);
  } catch (e) {
    console.error("Proxy fetch error:", e);
    throw new Error(`Proxy request failed: ${e.message}`);
  }
}
