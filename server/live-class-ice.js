const DEFAULT_STUN_URL = "stun:stun.l.google.com:19302";

export function buildLiveClassIceConfiguration(env = process.env) {
  const stunUrl = env.STUN_URL?.trim() || DEFAULT_STUN_URL;
  const turnUrls = (env.TURN_URLS || env.TURN_URL || "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
  const username = env.TURN_USERNAME?.trim() || "";
  const credential = env.TURN_CREDENTIAL || "";
  const validTurnUrls = turnUrls.filter((url) => /^turns?:[^,\s]+$/i.test(url));
  const hasTurnRelay = turnUrls.length > 0 &&
    turnUrls.length === validTurnUrls.length &&
    Boolean(username && credential);
  const warnings = [];

  if (!hasTurnRelay) {
    warnings.push(turnUrls.length || username || credential
      ? "TURN configuration is incomplete or invalid; using STUN only. Set TURN_URLS, TURN_USERNAME, and TURN_CREDENTIAL."
      : "TURN is not configured; using STUN only. Connection may fail on mobile or restrictive networks.");
  } else {
    const hasUdp = validTurnUrls.some((url) =>
      /^turn:/i.test(url) && !/[?&]transport=tcp(?:&|$)/i.test(url));
    const hasTcp = validTurnUrls.some((url) =>
      /^turn:/i.test(url) && /[?&]transport=tcp(?:&|$)/i.test(url));
    const hasTls443 = validTurnUrls.some((url) =>
      /^turns:/i.test(url) && /:443(?:[?&]|$)/i.test(url));
    const missing = [
      !hasUdp && "TURN/UDP",
      !hasTcp && "TURN/TCP",
      !hasTls443 && "TURNS/TLS on port 443",
    ].filter(Boolean);
    if (missing.length) {
      warnings.push(`TURN configuration is missing ${missing.join(", ")} endpoint(s).`);
    }
  }

  return {
    iceServers: [
      { urls: stunUrl },
      ...(hasTurnRelay ? [{ urls: validTurnUrls, username, credential }] : []),
    ],
    hasTurnRelay,
    warnings,
  };
}
