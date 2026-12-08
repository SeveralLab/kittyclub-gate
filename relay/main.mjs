/**
 * KittyClub home relay.
 *
 * Runs on your machine and does the Roblox API lookups from your residential
 * IP, which Roblox does not rate limit the way it throttles Cloudflare's
 * datacenter egress. It then publishes its temporary public URL to the Worker
 * (`POST /relay/register`), which stores it in KV and prefers it over fetching
 * Roblox directly. If this process is down, the Worker falls back to direct
 * fetches on its own.
 *
 * Start with `relay\start.cmd` (or `node relay/main.mjs` with env vars set).
 */

import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(process.env.RELAY_PORT ?? 8790);
const HOST = "127.0.0.1";
const SECRET = process.env.RELAY_SECRET ?? "";
const WORKER = (process.env.WORKER_URL ?? "https://evil.sylvelabs.com").replace(/\/+$/, "");
const REGISTER_EVERY_MS = 4 * 60 * 1000;
const TUNNEL_BIN =
	process.env.CLOUDFLARED ??
	join(process.cwd(), "tools", "cloudflared.exe");
const NAMED_TOKEN = process.env.TUNNEL_TOKEN ?? "";
const PUBLIC_URL = (process.env.PUBLIC_URL ?? "https://relay.sylvelabs.com").replace(/\/+$/, "");

const ROBLOX_HEADERS = {
	accept: "application/json",
	"accept-language": "en-US,en;q=0.9",
	"user-agent": "Roblox/WinInet",
};

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

async function fetchJson(url, attempts = 3) {
	let last = { ok: false, status: 0, json: null };

	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			const res = await fetch(url, { headers: ROBLOX_HEADERS });
			let json = null;
			try {
				json = await res.json();
			} catch {
				json = null;
			}
			last = { ok: res.ok, status: res.status, json };
			if (res.ok || !RETRY_STATUS.has(res.status)) return last;
		} catch (err) {
			last = { ok: false, status: 0, json: null, error: String(err?.message ?? err) };
		}
		if (attempt < attempts) await new Promise((r) => setTimeout(r, attempt * 400));
	}

	return last;
}

const cache = new Map();

async function cached(key, ttlMs, produce) {
	const hit = cache.get(key);
	if (hit && hit.expires > Date.now()) return hit.value;
	const value = await produce();
	cache.set(key, { value, expires: Date.now() + ttlMs });
	return value;
}

async function gameInfo(placeId) {
	return cached(`game:${placeId}`, 60_000, async () => {
		const info = {
			universeId: null,
			name: "Unknown",
			playing: 0,
			visits: 0,
			creator: "Unknown",
			thumb: null,
		};

		const uni = await fetchJson(`https://apis.roblox.com/universes/v1/places/${placeId}/universe`);
		info.universeId = uni.json?.universeId ?? null;
		if (!info.universeId) {
			console.error("relay: universe", placeId, uni.status);
			return info;
		}

		const [game, icon] = await Promise.all([
			fetchJson(`https://games.roblox.com/v1/games?universeIds=${info.universeId}`),
			fetchJson(
				`https://thumbnails.roblox.com/v1/games/icons?universeIds=${info.universeId}&size=512x512&format=Png&isCircular=false`
			),
		]);

		const g = game.json?.data?.[0];
		if (g) {
			info.name = g.name ?? info.name;
			info.playing = g.playing ?? 0;
			info.visits = g.visits ?? 0;
			info.creator = g.creator?.name ?? info.creator;
		} else {
			console.error("relay: games", info.universeId, game.status);
		}

		info.thumb = icon.json?.data?.[0]?.imageUrl ?? null;
		return info;
	});
}

async function serverPlayers(placeId, jobId) {
	return cached(`server:${placeId}:${jobId}`, 20_000, async () => {
		let cursor = "";

		for (let page = 0; page < 3; page++) {
			const url =
				`https://games.roblox.com/v1/games/${placeId}/servers/Public?limit=100` +
				(cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");

			const res = await fetchJson(url, 2);
			if (!res.ok) return { playing: null };

			const hit = (res.json?.data ?? []).find((s) => s.id === jobId);
			if (hit) return { playing: hit.playing ?? 0 };

			cursor = res.json?.nextPageCursor ?? "";
			if (!cursor) break;
		}

		return { playing: null };
	});
}

function send(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json",
		"content-length": Buffer.byteLength(payload),
		"cache-control": "no-store",
	});
	res.end(payload);
}

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", `http://${req.headers.host ?? HOST}`);

	if (url.pathname === "/health") return send(res, 200, { ok: true, service: "kittyclub-relay" });

	if (SECRET && req.headers["x-kc-relay"] !== SECRET) {
		return send(res, 404, { error: "Not found" });
	}

	const place = String(url.searchParams.get("place") ?? "").trim();
	if (!/^\d{5,20}$/.test(place)) return send(res, 400, { error: "bad place" });

	try {
		if (url.pathname === "/game") {
			return send(res, 200, { info: await gameInfo(place) });
		}

		if (url.pathname === "/server") {
			const job = String(url.searchParams.get("job") ?? "").trim();
			if (!job) return send(res, 400, { error: "bad job" });
			return send(res, 200, await serverPlayers(place, job));
		}
	} catch (err) {
		console.error("relay error", err?.message ?? err);
		return send(res, 502, { error: "upstream" });
	}

	return send(res, 404, { error: "Not found" });
});

server.listen(PORT, HOST, () => console.log(`relay listening on http://${HOST}:${PORT}`));

/* ------------------------------------------------------------------ */
/* tunnel + registration                                               */
/* ------------------------------------------------------------------ */

let publicUrl = null;
let child = null;
let stopping = false;

async function register(url) {
	if (!SECRET) {
		console.error("relay: RELAY_SECRET is empty, registration will be denied");
		return;
	}

	try {
		const res = await fetch(`${WORKER}/relay/register`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-kc-relay-token": SECRET },
			body: JSON.stringify({ url }),
		});
		const text = await res.text();
		if (!res.ok) console.error("relay: register", res.status, text.slice(0, 200));
		else console.log(`relay: registered ${url} -> ${WORKER}`);
	} catch (err) {
		console.error("relay: register failed", err?.message ?? err);
	}
}

function startTunnel() {
	if (!existsSync(TUNNEL_BIN)) {
		console.error(`relay: cloudflared not found at ${TUNNEL_BIN}`);
		return;
	}

	// A named tunnel has a fixed hostname, so there is nothing to scrape.
	if (NAMED_TOKEN) {
		publicUrl = PUBLIC_URL;
		console.log(`relay: named tunnel -> ${publicUrl}`);
		register(publicUrl);
	}

	const args = NAMED_TOKEN
		? ["tunnel", "--no-autoupdate", "run", "--token", NAMED_TOKEN]
		: ["tunnel", "--no-autoupdate", "--url", `http://${HOST}:${PORT}`];

	child = spawn(TUNNEL_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });

	const scan = (chunk) => {
		const text = chunk.toString();
		for (const line of text.split(/\r?\n/)) {
			if (!line.trim()) continue;
			if (/ERR|error/i.test(line)) console.error(`cloudflared: ${line.trim()}`);
		}
		const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
		if (match && match[0] !== publicUrl) {
			publicUrl = match[0];
			console.log(`relay: tunnel up at ${publicUrl}`);
			register(publicUrl);
		}
	};

	child.stdout.on("data", scan);
	child.stderr.on("data", scan);

	child.on("exit", (code) => {
		if (stopping) return;
		console.error(`relay: cloudflared exited (${code}), restarting in 5s`);
		publicUrl = null;
		setTimeout(startTunnel, 5000);
	});
}

setInterval(() => {
	if (publicUrl) register(publicUrl);
}, REGISTER_EVERY_MS);

startTunnel();

for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => {
		stopping = true;
		child?.kill();
		server.close();
		process.exit(0);
	});
}
