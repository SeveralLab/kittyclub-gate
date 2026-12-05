/**
 * Node adapter so the same worker runs on Render (or any Node host).
 *
 * The Cloudflare entry (`src/index.js`) is platform agnostic: it takes a
 * Request and returns a Response. This file supplies those on top of node:http,
 * synthesises the `cf-connecting-ip` header from X-Forwarded-For, and maps the
 * Worker `ctx.waitUntil` onto fire-and-forget promises.
 */

import http from "node:http";
import worker from "./src/index.js";

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "0.0.0.0";
const MAX_BODY = 64 * 1024;

const env = { ...process.env };

const pending = new Set();
const ctx = {
	waitUntil(promise) {
		const task = Promise.resolve(promise)
			.catch((err) => console.error("waitUntil", err?.message ?? err))
			.finally(() => pending.delete(task));
		pending.add(task);
	},
	passThroughOnException() {},
};

function clientIp(req) {
	const forwarded = req.headers["x-forwarded-for"];
	if (typeof forwarded === "string" && forwarded.length) {
		const first = forwarded.split(",")[0].trim();
		if (first) return first;
	}
	return req.socket.remoteAddress ?? "0.0.0.0";
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;

		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				reject(new Error("body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

const server = http.createServer(async (req, res) => {
	try {
		const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

		const headers = new Headers();
		for (const [key, value] of Object.entries(req.headers)) {
			if (Array.isArray(value)) for (const item of value) headers.append(key, item);
			else if (value != null) headers.set(key, value);
		}
		headers.set("cf-connecting-ip", clientIp(req));

		const method = (req.method ?? "GET").toUpperCase();
		const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);

		const response = await worker.fetch(new Request(url, { method, headers, body }), env, ctx);

		res.statusCode = response.status;
		response.headers.forEach((value, key) => res.setHeader(key, value));
		res.end(Buffer.from(await response.arrayBuffer()));
	} catch (err) {
		console.error("request error", err?.message ?? err);
		res.statusCode = 404;
		res.setHeader("content-type", "application/json");
		res.setHeader("cache-control", "no-store");
		res.end(JSON.stringify({ error: "Not found" }));
	}
});

server.listen(PORT, HOST, () => {
	console.log(`listening on http://${HOST}:${PORT}`);
});

for (const signal of ["SIGTERM", "SIGINT"]) {
	process.on(signal, async () => {
		server.close();
		await Promise.allSettled([...pending]);
		process.exit(0);
	});
}
