import JSON5 from "json5";

const ALLOWED_LOCAL_ORIGINS = new Set([
  "http://localhost:8000",
  "http://127.0.0.1:8000"
]);

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "600",
    "Cache-Control": "no-store",
    "Vary": "Origin"
  };
}

function jsonResponse(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" }
  });
}

function hasTurnRelay(iceServers, requireCredentials = false) {
  return Array.isArray(iceServers) && iceServers.some(server => {
    if (!server || typeof server !== "object") return false;
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    return urls.some(value => typeof value === "string" && /^turns?:/i.test(value)) &&
      (!requireCredentials || (typeof server.username === "string" && server.username.length > 0 &&
        typeof server.credential === "string" && server.credential.length > 0));
  });
}

function parseStoredIceServers(value) {
  const text = value.trim();
  if (text.startsWith("[")) return JSON5.parse(text);
  const arrayStart = /\b(?:iceServers\s*[:=]|(?:const|let|var)\s+\w+\s*=)\s*\[/i.exec(text);
  if (!arrayStart) throw new Error("No ICE servers array found.");
  const start = arrayStart.index + arrayStart[0].lastIndexOf("[");
  const end = text.lastIndexOf("]");
  if (end < start) throw new Error("Incomplete ICE servers array.");
  return JSON5.parse(text.slice(start, end + 1));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/turn-credentials") return new Response("Not found", { status: 404 });

    const origin = request.headers.get("Origin") || "";
    const allowedOrigins = new Set([env.ALLOWED_ORIGIN, ...ALLOWED_LOCAL_ORIGINS].filter(Boolean));
    if (!allowedOrigins.has(origin)) return new Response("Origin not allowed", { status: 403 });

    const headers = corsHeaders(origin);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, headers);

    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
    const rate = await env.TURN_CREDENTIALS_LIMITER.limit({ key: clientIp });
    if (!rate.success) return jsonResponse({ error: "Too many credential requests. Try again shortly." }, 429, headers);

    if (env.METERED_ICE_SERVERS !== undefined) {
      let iceServers;
      try {
        iceServers = parseStoredIceServers(env.METERED_ICE_SERVERS);
      } catch {
        return jsonResponse({ error: "Stored TURN settings contain an invalid ICE servers array." }, 503, headers);
      }
      if (!hasTurnRelay(iceServers, true)) {
        return jsonResponse({ error: "Stored TURN settings have no relay with credentials." }, 503, headers);
      }
      return jsonResponse({ iceServers }, 200, headers);
    }

    const appName = env.METERED_APP_NAME;
    const apiKey = env.METERED_TURN_API_KEY;
    if (!appName || !apiKey || !/^[a-z0-9_-]+$/i.test(appName)) {
      return jsonResponse({ error: "TURN provider is not configured." }, 503, headers);
    }

    const providerUrl = new URL(`https://${appName}.metered.live/api/v1/turn/credentials`);
    providerUrl.searchParams.set("apiKey", apiKey);
    let providerResponse;
    try {
      providerResponse = await fetch(providerUrl, { headers: { Accept: "application/json" } });
    } catch {
      return jsonResponse({ error: "TURN credential service is unavailable." }, 502, headers);
    }
    if (!providerResponse.ok) {
      console.error("TURN provider rejected the credential request.", { status: providerResponse.status });
      if (providerResponse.status === 530) {
        try {
          const errorCode = (await providerResponse.text()).match(/\berror(?:\s+code)?\s*[:#]?\s*(1\d{3})\b/i)?.[1];
          if (errorCode) console.error("TURN provider Cloudflare error code.", { errorCode });
        } catch {
          console.error("Could not read the TURN provider error response.");
        }
      }
      return jsonResponse({ error: "TURN provider rejected the credential request." }, 502, headers);
    }

    let iceServers;
    try {
      iceServers = await providerResponse.json();
    } catch {
      return jsonResponse({ error: "TURN provider returned an invalid response." }, 502, headers);
    }
    if (!hasTurnRelay(iceServers)) return jsonResponse({ error: "TURN provider returned no relay servers." }, 502, headers);

    return jsonResponse({ iceServers }, 200, headers);
  }
};
