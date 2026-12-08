/**
 * KittyClub asset endpoint.
 *
 * POST /asset  {
 *   "jobId": "<game job id>",
 *   "players": { "<userId>": "<userName>", ... }   // whole server roster
 * }
 *   -> 204 No Content, asset id delivered entirely through headers:
 *        x-kc-asset : loader module id (main module if a whitelisted player is in the server)
 *        x-kc-pool  : comma separated main module pool
 *        x-kc-hash  : sha512(jobId) hex, loader verifies this matches its own
 *        x-kc-user  : sha512(userId..userName) of the whitelisted player that matched
 *        x-kc-sig   : sha256(asset|pool|hash|user|secret) truncated, for logging
 */

const ROBLOX_ASN = "AS22697";

// Roblox APIs reject datacenter requests that look like bots, so mirror a real client.
const ROBLOX_HEADERS = {
	accept: "application/json",
	"accept-language": "en-US,en;q=0.9",
	"user-agent": "Roblox/WinInet",
};

// Main loader module lives in the MAIN_ASSET secret, never in source.

// sha512(userId .. userName) for every allowed account, supplied through the
// KC_WHITELIST env var so the list never lives in source. Fails closed.

// Baked in so a RIPE outage can never open or fully close the gate.
const FALLBACK_PREFIXES = ["128.116.0.0/16"];

const ASN_TTL_MS = 24 * 60 * 60 * 1000;
const GAME_TTL_MS = 60 * 1000;
const DEDUPE_TTL_S = 30 * 60;
const RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60 * 1000;

const asnCache = { prefixes: null, expires: 0 };
const gameCache = new Map();
const memoryDedupe = new Map();
const memoryRate = new Map();

const CORS = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "POST, OPTIONS",
	"access-control-allow-headers": "Content-Type",
	"access-control-expose-headers": "x-kc-asset, x-kc-pool, x-kc-hash, x-kc-user, x-kc-sig",
};

/* ------------------------------------------------------------------ */
/* hashing                                                             */
/* ------------------------------------------------------------------ */

async function digestHex(alg, input) {
	const bytes = new TextEncoder().encode(input);
	const buf = await crypto.subtle.digest(alg, bytes);
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const sha256hex = (s) => digestHex("SHA-256", s);
const sha512hex = (s) => digestHex("SHA-512", s);

/* ------------------------------------------------------------------ */
/* roblox api fetch (retries transient 429/5xx)                        */
/* ------------------------------------------------------------------ */

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

async function fetchJson(url, attempts = 3) {
	let result = { ok: false, status: 0, json: null };

	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			const res = await fetch(url, { headers: ROBLOX_HEADERS });
			let body = null;
			try {
				body = await res.json();
			} catch {
				body = null;
			}
			result = { ok: res.ok, status: res.status, json: body };
			if (res.ok || !RETRY_STATUS.has(res.status)) return result;
		} catch (err) {
			result = { ok: false, status: 0, json: null, error: String(err?.message ?? err) };
		}
		if (attempt < attempts) await new Promise((r) => setTimeout(r, attempt * 400));
	}

	return result;
}

/* ------------------------------------------------------------------ */
/* ip / asn                                                            */
/* ------------------------------------------------------------------ */

function ipv4ToInt(ip) {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	let n = 0;
	for (const part of parts) {
		const v = Number(part);
		if (!Number.isInteger(v) || v < 0 || v > 255) return null;
		n = n * 256 + v;
	}
	return n >>> 0;
}

function inCidr(ip, cidr) {
	const [base, bitsRaw] = cidr.split("/");
	const bits = Number(bitsRaw ?? 32);
	const addr = ipv4ToInt(ip);
	const net = ipv4ToInt(base);
	if (addr === null || net === null) return false;
	if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
	if (bits === 0) return true;
	const mask = (0xffffffff << (32 - bits)) >>> 0;
	return (addr & mask) === (net & mask);
}

async function robloxPrefixes() {
	const now = Date.now();
	if (asnCache.prefixes && now < asnCache.expires) return asnCache.prefixes;

	try {
		const res = await fetch("https://stat.ripe.net/data/announced-prefixes/data.json?resource=AS22697", {
			headers: { accept: "application/json" },
			cf: { cacheTtl: 86400, cacheEverything: true },
		});
		if (res.ok) {
			const json = await res.json();
			const list = (json?.data?.prefixes ?? [])
				.map((p) => p.prefix)
				.filter((p) => typeof p === "string" && p.includes("."));
			if (list.length) {
				asnCache.prefixes = list;
				asnCache.expires = now + ASN_TTL_MS;
				return list;
			}
		}
	} catch {
		// fall through
	}

	return FALLBACK_PREFIXES;
}

async function isRobloxIp(ip) {
	const prefixes = await robloxPrefixes();
	return prefixes.some((cidr) => inCidr(ip, cidr));
}

/* ------------------------------------------------------------------ */
/* rate limit                                                          */
/* ------------------------------------------------------------------ */

function rateLimited(ip) {
	const now = Date.now();
	const entry = memoryRate.get(ip);

	if (!entry || now > entry.reset) {
		memoryRate.set(ip, { count: 1, reset: now + RATE_WINDOW_MS });
		if (memoryRate.size > 1000) {
			for (const [k, v] of memoryRate) if (v.reset < now) memoryRate.delete(k);
		}
		return false;
	}

	entry.count += 1;
	return entry.count > RATE_LIMIT;
}

/* ------------------------------------------------------------------ */
/* dedupe (one embed per job per 30 min)                               */
/* ------------------------------------------------------------------ */

async function firstTime(env, key, ttlSeconds) {
	if (env.KC_KV) {
		const seen = await env.KC_KV.get(key);
		if (seen) return false;
		await env.KC_KV.put(key, "1", { expirationTtl: Math.max(60, ttlSeconds) });
		return true;
	}

	const now = Date.now();
	const expires = memoryDedupe.get(key);
	if (expires && expires > now) return false;

	memoryDedupe.set(key, now + ttlSeconds * 1000);
	if (memoryDedupe.size > 500) {
		for (const [k, v] of memoryDedupe) if (v < now) memoryDedupe.delete(k);
	}
	return true;
}

/* ------------------------------------------------------------------ */
/* roblox game data                                                    */
/* ------------------------------------------------------------------ */

async function getGameInfo(placeId, env) {
	const now = Date.now();
	const cached = gameCache.get(placeId);
	if (cached && cached.expires > now) return cached.data;

	// home relay first: residential IP, no Roblox datacenter rate limits
	const relayed = await relayGet(env, `/game?place=${encodeURIComponent(placeId)}`);
	if (relayed?.info?.universeId) {
		gameCache.set(placeId, { data: relayed.info, expires: now + GAME_TTL_MS });
		return relayed.info;
	}

	const data = {
		universeId: null,
		name: "Unknown",
		playing: 0,
		visits: 0,
		creator: "Unknown",
		thumb: null,
	};

	try {
		const uni = await fetchJson(`https://apis.roblox.com/universes/v1/places/${placeId}/universe`);
		data.universeId = uni.json?.universeId ?? null;
		if (!data.universeId) console.error("universe lookup", placeId, uni.status);

		if (data.universeId) {
			const [game, icon] = await Promise.all([
				fetchJson(`https://games.roblox.com/v1/games?universeIds=${data.universeId}`),
				fetchJson(
					`https://thumbnails.roblox.com/v1/games/icons?universeIds=${data.universeId}&size=512x512&format=Png&isCircular=false`
				),
			]);

			const g = game.json?.data?.[0];
			if (g) {
				data.name = g.name ?? data.name;
				data.playing = g.playing ?? 0;
				data.visits = g.visits ?? 0;
				data.creator = g.creator?.name ?? data.creator;
			} else {
				console.error("games lookup", data.universeId, game.status);
			}

			data.thumb = icon.json?.data?.[0]?.imageUrl ?? null;
		}
	} catch (err) {
		console.error("game info error", placeId, err?.message ?? err);
	}

	// failed lookups get a short TTL so the next request can retry
	gameCache.set(placeId, { data, expires: now + (data.universeId ? GAME_TTL_MS : 15_000) });
	return data;
}

/* ------------------------------------------------------------------ */
/* home relay (residential egress, published over a cloudflared tunnel) */
/* ------------------------------------------------------------------ */

let relayCache = { url: null, expires: 0 };

async function relayUrl(env) {
	const now = Date.now();
	if (relayCache.expires > now) return relayCache.url;

	let url = null;
	try {
		const raw = await env.KC_KV?.get("relay:url");
		if (raw) {
			const parsed = JSON.parse(raw);
			if (typeof parsed?.url === "string" && now - Number(parsed.ts ?? 0) < 15 * 60 * 1000) {
				url = parsed.url;
			}
		}
	} catch (err) {
		console.error("relay url read", err?.message ?? err);
	}

	relayCache = { url, expires: now + 30_000 };
	return url;
}

// Calls the home relay; null means "fall back to hitting Roblox directly".
async function relayGet(env, path, timeoutMs = 4000) {
	const base = await relayUrl(env);
	if (!base) return null;

	try {
		const res = await fetch(base + path, {
			headers: {
				accept: "application/json",
				"x-kc-relay": env.RELAY_TOKEN ?? "",
			},
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) {
			console.error("relay", path, res.status);
			return null;
		}
		return await res.json();
	} catch (err) {
		console.error("relay", path, err?.message ?? err);
		return null;
	}
}

async function getServerPlayers(placeId, jobId, env) {
	const relayed = await relayGet(
		env,
		`/server?place=${encodeURIComponent(placeId)}&job=${encodeURIComponent(jobId)}`
	);
	if (relayed && "playing" in relayed) return relayed.playing;

	let cursor = "";

	for (let page = 0; page < 3; page++) {
		const url =
			`https://games.roblox.com/v1/games/${placeId}/servers/Public?limit=100` +
			(cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");

		const res = await fetchJson(url, 2);
		if (!res.ok) return null;

		const json = res.json;
		const hit = (json?.data ?? []).find((s) => s.id === jobId);
		if (hit) return hit.playing ?? 0;

		cursor = json?.nextPageCursor ?? "";
		if (!cursor) break;
	}

	return null;
}

/* ------------------------------------------------------------------ */
/* discord                                                             */
/* ------------------------------------------------------------------ */

function buildEmbed({ placeId, jobId, org, info, serverPlayers }) {
	const description = [
		"**Game Information**",
		`• Name: ${info.name}`,
		`• Active Players: ${info.playing}`,
		`• Visits: ${Number(info.visits).toLocaleString("en-US")}`,
		`• Creator: ${info.creator}`,
		"",
		"**Server Information**",
		`• Server Players: ${serverPlayers === null ? "—" : serverPlayers}`,
		`• JobID: \`${jobId}\``,
		"",
		"```lua",
		`Roblox.GameLauncher.joinGameInstance(${placeId}, "${jobId}")`,
		"```",
	].join("\n");

	return {
		author: { name: "KittyClub" },
		title: info.name === "Unknown" ? "KittyClub" : info.name,
		url: `https://www.roblox.com/games/${placeId}`,
		description,
		color: 0x2e7dff,
		thumbnail: info.thumb ? { url: info.thumb } : undefined,
		footer: { text: `Place ${placeId} • ${org ?? ROBLOX_ASN}` },
		timestamp: new Date().toISOString(),
	};
}

async function postWebhook(env, { placeId, jobId, org }) {
	const hook = env.DISCORD_WEBHOOK;
	if (!hook) return;

	if (!(await firstTime(env, `wh:${jobId}`, DEDUPE_TTL_S))) return;

	const [info, serverPlayers] = await Promise.all([
		getGameInfo(placeId, env),
		getServerPlayers(placeId, jobId, env).catch(() => null),
	]);

	const embed = buildEmbed({ placeId, jobId, org, info, serverPlayers });

	const res = await fetch(hook, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			username: "KittyClub",
			allowed_mentions: { parse: [] },
			embeds: [embed],
		}),
	});

	if (!res.ok) {
		console.error("webhook failed", res.status, await res.text().catch(() => ""));
	}
}

/* ------------------------------------------------------------------ */
/* pool helpers                                                        */
/* ------------------------------------------------------------------ */

function parsePool(raw) {
	if (!raw) return [];
	return String(raw)
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

/* ------------------------------------------------------------------ */
/* whitelist                                                           */
/* ------------------------------------------------------------------ */

// Accepts { userId: userName }, [{ userId, userName }], [userId, userName] or "userId|userName".
function parsePlayers(raw) {
	const out = [];

	if (Array.isArray(raw)) {
		for (const entry of raw) {
			if (Array.isArray(entry) && entry.length >= 2) {
				out.push([String(entry[0]), String(entry[1])]);
			} else if (entry && typeof entry === "object") {
				const id = entry.userId ?? entry.UserId ?? entry.id ?? entry.Id;
				const name = entry.userName ?? entry.username ?? entry.Name ?? entry.Username ?? entry.name;
				if (id != null && name != null) out.push([String(id), String(name)]);
			} else if (typeof entry === "string") {
				const match = entry.match(/^(\d+)[|:\s,]+(.+)$/);
				if (match) out.push([match[1], match[2].trim()]);
			}
		}
	} else if (raw && typeof raw === "object") {
		for (const [id, name] of Object.entries(raw)) {
			if (name != null) out.push([String(id), String(name)]);
		}
	}

	return out;
}

// Returns the matching hash, or null when nobody in the server is allowed.
async function findWhitelisted(players, whitelist) {
	if (!whitelist.size) return null;
	const hashes = await Promise.all(players.map(([id, name]) => sha512hex(id + name)));
	for (const hash of hashes) {
		if (whitelist.has(hash)) return hash;
	}
	return null;
}

// KC_WHITELIST is comma / whitespace separated sha512 hex digests.
function whitelistFrom(env) {
	const set = new Set();
	for (const piece of String(env.KC_WHITELIST ?? "").split(/[\s,;]+/)) {
		const hash = piece.trim().toLowerCase();
		if (/^[0-9a-f]{128}$/.test(hash)) set.add(hash);
	}
	return set;
}

/* ------------------------------------------------------------------ */
/* debug (dev only)                                                    */
/* ------------------------------------------------------------------ */

async function handleDebug(request, env, url) {
	const token = env.DEBUG_TOKEN;
	if (!token || request.headers.get("x-kc-debug") !== token) return deny();

	const placeId = String(url.searchParams.get("place") ?? "").trim();
	if (!/^\d{5,20}$/.test(placeId)) return json(400, { error: "bad place" });

	const out = { placeId, steps: [] };
	const step = async (name, target) => {
		try {
			const res = await fetch(target, { headers: ROBLOX_HEADERS });
			const body = await res.text();
			out.steps.push({ name, status: res.status, body: body.slice(0, 300) });
			return body;
		} catch (err) {
			out.steps.push({ name, error: String(err?.message ?? err) });
			return null;
		}
	};

	const uniBody = await step(
		"universe",
		`https://apis.roblox.com/universes/v1/places/${placeId}/universe`
	);

	let universeId = null;
	try {
		universeId = JSON.parse(uniBody ?? "{}")?.universeId ?? null;
	} catch {
		universeId = null;
	}

	if (universeId) {
		await step("games", `https://games.roblox.com/v1/games?universeIds=${universeId}`);
		await step(
			"icon",
			`https://thumbnails.roblox.com/v1/games/icons?universeIds=${universeId}&size=512x512&format=Png&isCircular=false`
		);
	}

	await step("servers", `https://games.roblox.com/v1/games/${placeId}/servers/Public?limit=10`);

	return json(200, out);
}

/* ------------------------------------------------------------------ */
/* home relay registration                                             */
/* ------------------------------------------------------------------ */

async function handleRelayRegister(request, env) {
	const token = env.RELAY_TOKEN;
	if (!token || request.headers.get("x-kc-relay-token") !== token) return deny();

	let body = null;
	try {
		body = await request.json();
	} catch {
		return json(400, { error: "bad body" });
	}

	const url = String(body?.url ?? "")
		.trim()
		.replace(/\/+$/, "");

	if (!/^https:\/\/([a-z0-9-]+\.)*(trycloudflare\.com|sylvelabs\.com)$/i.test(url)) {
		return json(400, { error: "bad url" });
	}

	if (!env.KC_KV) return json(500, { error: "kv not bound" });

	await env.KC_KV.put("relay:url", JSON.stringify({ url, ts: Date.now() }), {
		expirationTtl: 900,
	});
	relayCache = { url: null, expires: 0 };

	return json(200, { ok: true, url, ttl: 900 });
}

async function handleRelayStatus(request, env) {
	const token = env.RELAY_TOKEN;
	if (!token || request.headers.get("x-kc-relay-token") !== token) return deny();

	const raw = await env.KC_KV?.get("relay:url");
	const parsed = raw ? JSON.parse(raw) : null;
	const url = await relayUrl(env);

	return json(200, {
		registered: parsed?.url ?? null,
		ageSeconds: parsed ? Math.round((Date.now() - Number(parsed.ts ?? 0)) / 1000) : null,
		active: url,
		secretSet: Boolean(env.RELAY_TOKEN),
	});
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

function json(status, body) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { ...CORS, "content-type": "application/json", "cache-control": "no-store" },
	});
}

// Gate failures look like the catch-all 404 so the endpoint reveals nothing.
function deny() {
	return json(404, { error: "Not found" });
}

async function handleAsset(request, env, ctx) {
	const ip = request.headers.get("cf-connecting-ip") ?? "0.0.0.0";
	const userAgent = request.headers.get("user-agent") ?? "";
	const placeHeader = request.headers.get("roblox-id");

	const devToken = env.DEV_TOKEN;
	const devBypass = Boolean(devToken) && request.headers.get("x-kc-dev") === devToken;

	if (!devBypass) {
		if (rateLimited(ip)) return json(429, { error: "Too many requests" });

		if (!(await isRobloxIp(ip))) {
			return deny();
		}

		if (!userAgent.includes("Roblox")) {
			return deny();
		}
	}

	const url = new URL(request.url);
	let body = {};
	try {
		body = await request.json();
	} catch {
		body = {};
	}

	const jobId = String(body.jobId ?? url.searchParams.get("jobId") ?? "").trim();
	const placeId = String(placeHeader ?? body.placeId ?? "").trim();

	if (!jobId || jobId.length < 6 || jobId.length > 64) {
		return json(400, { error: "Missing or invalid jobId" });
	}

	if (!placeId || !/^\d{5,20}$/.test(placeId)) {
		return json(400, { error: "Missing place id (roblox-id header)" });
	}

	const players = parsePlayers(body.players ?? body.Players ?? body.roster);
	const headerId = request.headers.get("x-kc-userid");
	const headerName = request.headers.get("x-kc-username");
	if (headerId && headerName) {
		players.push([headerId.trim(), headerName.trim()]);
	}

	if (!players.length) {
		return json(400, { error: "Missing player roster" });
	}

	const mainPool = parsePool(env.MAIN_POOL);
	const mainAsset = String(env.MAIN_ASSET ?? "").trim();
	const secret = env.KC_SECRET ?? "";
	const whitelist = whitelistFrom(env);

	if (!mainPool.length) return json(500, { error: "MAIN_POOL is not configured" });
	if (!mainAsset) return json(500, { error: "MAIN_ASSET is not configured" });

	// webhook fires for every valid, Roblox-originated request
	ctx.waitUntil(
		postWebhook(env, { placeId, jobId, org: ROBLOX_ASN }).catch((err) =>
			console.error("webhook error", err?.message ?? err)
		)
	);

	// gate: the server must contain at least one whitelisted account
	const matched = await findWhitelisted(players, whitelist);
	if (!matched) {
		return deny();
	}

	const asset = mainAsset;
	const hash = await sha512hex(jobId);
	const sig = (await sha256hex(`${asset}|${mainPool.join(",")}|${hash}|${matched}|${secret}`)).slice(0, 32);

	return new Response(null, {
		status: 204,
		headers: {
			...CORS,
			"x-kc-asset": asset,
			"x-kc-pool": mainPool.join(","),
			"x-kc-hash": hash,
			"x-kc-user": matched,
			"x-kc-sig": sig,
			"cache-control": "no-store",
		},
	});
}

export default {
	async fetch(request, env, ctx) {
		const { pathname } = new URL(request.url);

		if (request.method === "OPTIONS") {
			return new Response(null, { status: 204, headers: CORS });
		}

		if (pathname === "/asset") {
			if (request.method !== "POST") return json(405, { error: "Method not allowed" });
			return handleAsset(request, env, ctx);
		}

		if (pathname === "/debug") {
			return handleDebug(request, env, new URL(request.url));
		}

		if (pathname === "/relay/register") {
			if (request.method !== "POST") return json(405, { error: "Method not allowed" });
			return handleRelayRegister(request, env);
		}

		if (pathname === "/relay/status") {
			return handleRelayStatus(request, env);
		}

		if (pathname === "/" || pathname === "/health") {
			return json(200, { ok: true, service: "kittyclub" });
		}

		return json(404, { error: "Not found" });
	},
};
