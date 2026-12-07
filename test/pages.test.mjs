import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, test } from 'node:test';

const hooks = registerHooks({
	resolve(specifier, context, next) {
		if (specifier !== 'cloudflare:sockets') return next(specifier, context);
		return { shortCircuit: true, url: 'data:text/javascript,export const connect = (...args) => globalThis.testSocket(...args)' };
	},
});
const { default: worker } = await import('../_worker.js');
hooks.deregister();

const origin = 'https://my-edgetunnel.pages.dev';
const ADMIN = 'a-unique-local-testing-password';
const UUID = 'cbfb05f2-c2c1-42ad-8610-87a3176ff2fe';
const nativeFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = nativeFetch;
	delete globalThis.testSocket;
});

function deployment(env = {}) {
	const data = new Map();
	const assetRequests = [];
	const background = [];
	const bindings = {
		ADMIN, UUID, ...env,
		KV: {
			async get(key, type) {
				const value = data.get(key) ?? null;
				return type === 'json' && value !== null ? JSON.parse(value) : value;
			},
			async put(key, value) { data.set(key, value); },
		},
		ASSETS: { async fetch(request) { assetRequests.push(request.url); return new Response('local panel asset'); } },
	};

	async function fetch(path, options = {}) {
		const { cookie, json, clientIP, ...init } = options;
		const headers = new Headers(init.headers);
		if (cookie) headers.set('Cookie', cookie);
		if (clientIP) headers.set('CF-Connecting-IP', clientIP);
		if (json) {
			headers.set('Content-Type', 'application/json');
			init.body = JSON.stringify(json);
		}
		const request = new Request(new URL(path, origin), { ...init, headers });
		request.cf = { colo: 'SJC', asn: 13335, country: 'SG', city: 'Singapore' };
		return worker.fetch(request, bindings, { waitUntil(promise) { background.push(promise); } });
	}

	async function login() {
		const response = await fetch('/login', { method: 'POST', headers: { Origin: origin }, body: new URLSearchParams({ password: ADMIN }) });
		assert.equal(response.status, 200);
		const cookie = response.headers.get('Set-Cookie');
		assert.match(cookie, /^__Host-edgetunnel=/);
		assert.match(cookie, /Secure; HttpOnly; SameSite=Strict; Max-Age=1800$/);
		return cookie.split(';')[0];
	}
	return { fetch, login, data, assetRequests, background };
}

test('missing admin fails closed, while the existing Telegram bridge requires opt-in', async () => {
	const unconfigured = deployment({ ADMIN: undefined });
	assert.equal((await unconfigured.fetch('/login')).status, 503);
	assert.equal((await unconfigured.fetch('/?bridge=preview')).status, 503);
	const control = deployment();
	assert.equal((await control.fetch('/?bridge=preview')).status, 404);
	assert.equal((await control.fetch('/api/v1/session')).status, 404);
	assert.equal((await deployment({ ENABLE_TELEGRAM_PROXY: 'true' }).fetch('/?bridge=preview')).status, 200);
});

test('login and admin use pinned local assets, and management writes require same-origin POST', async () => {
	const app = deployment();
	assert.equal((await app.fetch('/login')).status, 200);
	assert.equal((await app.fetch('/admin')).headers.get('Location'), '/login');
	assert.equal((await app.fetch('/version')).status, 404);
	const cookie = await app.login();
	assert.equal((await app.fetch('/admin', { cookie })).status, 200);
	assert.deepEqual(app.assetRequests, [origin + '/ui/login/', origin + '/ui/admin/']);
	assert.equal((await app.fetch('/admin/init', { cookie })).status, 405);
	assert.equal((await app.fetch('/admin/init', { method: 'POST', cookie, headers: { Origin: 'https://elsewhere.invalid' } })).status, 403);
	assert.equal((await app.fetch('/version', { cookie })).status, 200);
	assert.equal((await app.fetch('/logout', { cookie })).status, 405);
	const logout = await app.fetch('/logout', { method: 'POST', cookie, headers: { Origin: origin } });
	assert.match(logout.headers.get('Set-Cookie'), /Max-Age=0$/);
});

test('attempt throttling and stored credential encryption work without changing the dashboard inputs', async () => {
	const app = deployment();
	const unknown = { method: 'POST', headers: { Origin: origin }, clientIP: '192.0.2.13', body: new URLSearchParams({ password: 'invalid' }) };
	for (let i = 0; i < 8; i++) assert.equal((await app.fetch('/login', unknown)).status, 401);
	assert.equal((await app.fetch('/login', unknown)).status, 429);
	const cookie = await app.login();
	const token = 'test-telegram-token';
	const response = await app.fetch('/admin/tg.json', { method: 'POST', headers: { Origin: origin }, cookie, json: { BotToken: token, ChatID: '100' } });
	assert.equal(response.status, 200);
	const record = app.data.get('tg.json');
	assert.equal(JSON.parse(record).encrypted, 1);
	assert.equal(record.includes(token), false);
	const settings = await (await app.fetch('/admin/config.json', { cookie })).json();
	assert.equal(settings.TG.ChatID, '100');
	assert.notEqual(settings.TG.BotToken, token);
});

test('old and new logs redact query values and keep the original logging feature', async () => {
	const app = deployment();
	app.data.set('log.json', JSON.stringify([{ URL: origin + '/sub?token=private-test-value', TYPE: 'Get_SUB' }]));
	const cookie = await app.login();
	const logs = await (await app.fetch('/admin/log.json', { cookie })).json();
	assert.equal(logs[0].URL, origin + '/sub');
	assert.equal((await app.fetch('/admin/log.json')).status, 302);
});

test('the documented Telegram notifications variable enables delivery', async () => {
	const app = deployment({ ENABLE_TELEGRAM_NOTIFICATIONS: 'true' });
	const cookie = await app.login();
	const settings = await (await app.fetch('/admin/config.json', { cookie })).json();
	settings.TG.启用 = true;
	app.data.set('config.json', JSON.stringify(settings));
	app.data.set('tg.json', JSON.stringify({ BotToken: 'test-token', ChatID: '100' }));
	const calls = [];
	globalThis.fetch = async input => { calls.push(new URL(input)); return new Response('{}'); };
	const subscription = await app.fetch('/sub?target=mixed&token=' + settings.优选订阅生成.TOKEN);
	assert.equal(subscription.status, 200);
	await Promise.all(app.background);
	const notifications = calls.filter(({ hostname }) => hostname === 'api.telegram.org');
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0].pathname, '/bottest-token/sendMessage');
	assert.equal(notifications[0].searchParams.get('text').includes(settings.优选订阅生成.TOKEN), false);
});

test('mixed subscriptions still work without an external provider', async () => {
	const app = deployment();
	const calls = [];
	globalThis.fetch = async input => { calls.push(input); throw new Error('Unexpected external fetch'); };
	const cookie = await app.login();
	const settings = await (await app.fetch('/admin/config.json', { cookie })).json();
	const token = settings.优选订阅生成.TOKEN;
	assert.ok(token);
	const subscription = await app.fetch('/sub?target=mixed&b64&token=' + token);
	assert.equal(subscription.status, 200);
	assert.match(atob(await subscription.text()), /^vless:\/\//);
	assert.equal((await app.fetch('/sub?target=clash&token=' + token)).status, 403);
	await Promise.all(app.background);
	assert.deepEqual(calls, []);
	assert.ok(JSON.parse(app.data.get('log.json')).every(item => !item.URL.includes(token)));
});

function vlessRequest(target, { udp = false, port = 443, payload = Buffer.from('hello') } = {}) {
	const id = Buffer.from(UUID.replaceAll('-', ''), 'hex');
	const hostname = Buffer.from(target);
	return Buffer.concat([Buffer.from([0]), id, Buffer.from([0, udp ? 2 : 1, port >> 8, port & 0xff, 2, hostname.length]), hostname, payload]);
}

function mockSocket(fail = false, chunks = [Buffer.from('reply')]) {
	const writes = [];
	return {
		writes,
		opened: fail ? Promise.reject(new Error('upstream unavailable')) : Promise.resolve(),
		closed: Promise.resolve(),
		async close() {},
		writable: new WritableStream({ write(bytes) { writes.push(Buffer.from(bytes)); } }),
		readable: new ReadableStream({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(chunk);
				controller.close();
			}
		}),
	};
}

test('the upstream XHTTP transport exchanges bytes using the public TCP binding', async () => {
	const app = deployment({ TCP_CONCURRENT_DIAL: '1' });
	const socket = mockSocket();
	const dials = [];
	globalThis.testSocket = target => { dials.push(target); return socket; };
	const response = await app.fetch('/transport', { method: 'POST', body: vlessRequest('example.com') });
	assert.equal(response.status, 200);
	assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.concat([Buffer.from([0, 0]), Buffer.from('reply')]));
	assert.deepEqual(dials, [{ hostname: 'example.com', port: 443 }]);
	assert.deepEqual(socket.writes, [Buffer.from('hello')]);
});

test('XHTTP UDP returns the DNS response from the configured resolver', async () => {
	const app = deployment({ DNS_RESOLVER: 'resolver.example.com' });
	const query = Buffer.from([0, 2, 0x12, 0x34]);
	const reply = Buffer.from([0, 2, 0x12, 0x35]);
	const socket = mockSocket(false, [reply]);
	const dials = [];
	globalThis.testSocket = target => { dials.push(target); return socket; };
	const response = await app.fetch('/transport', { method: 'POST', body: vlessRequest('example.com', { udp: true, port: 53, payload: query }) });
	assert.equal(response.status, 200);
	assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.concat([Buffer.from([0, 0]), reply]));
	assert.deepEqual(dials, [{ hostname: 'resolver.example.com', port: 53 }]);
	assert.deepEqual(socket.writes, [query]);
});

test('HTTPS CONNECT preserves tunnel bytes received with the proxy response headers', { timeout: 2000 }, async () => {
	const app = deployment({ TCP_CONCURRENT_DIAL: '1' });
	const socket = mockSocket(false, [Buffer.from('HTTP/1.1 200 Connection Established\r\n\r'), Buffer.from('\nfirst'), Buffer.from('last')]);
	const dials = [];
	globalThis.testSocket = (target, options) => { dials.push({ target, options }); return socket; };
	const response = await app.fetch('/transport?https=203.0.113.20:443&globalproxy', { method: 'POST', body: vlessRequest('example.com') });
	assert.equal(response.status, 200);
	assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.concat([Buffer.from([0, 0]), Buffer.from('firstlast')]));
	assert.deepEqual(dials, [{ target: { hostname: '203.0.113.20', port: 443 }, options: { secureTransport: 'on', allowHalfOpen: false } }]);
	assert.match(socket.writes[0].toString(), /^CONNECT example\.com:443 HTTP\/1\.1\r\n/);
	assert.deepEqual(socket.writes[1], Buffer.from('hello'));
});

test('direct dialing never selects an implicit relay and explicit PROXYIP remains usable', async () => {
	const ordinary = deployment({ TCP_CONCURRENT_DIAL: '1' });
	const selfHosted = deployment({ TCP_CONCURRENT_DIAL: '1', PROXYIP: '203.0.113.20:443' });
	const dials = [];
	const http = [];
	globalThis.fetch = async input => { http.push(input); throw new Error('No resolver expected'); };
	globalThis.testSocket = target => { dials.push(target); return mockSocket(target.hostname === 'example.com'); };
	const init = { method: 'POST', body: vlessRequest('example.com') };
	assert.equal((await ordinary.fetch('/transport', init)).status, 502);
	assert.deepEqual(dials.splice(0), [{ hostname: 'example.com', port: 443 }]);
	const response = await selfHosted.fetch('/transport', init);
	assert.equal(response.status, 200);
	await response.arrayBuffer();
	assert.deepEqual(dials, [{ hostname: 'example.com', port: 443 }, { hostname: '203.0.113.20', port: 443 }]);
	assert.deepEqual(http, []);
});

test('authorized converters still receive a short-lived callback and produce the selected format', async () => {
	const app = deployment({ EXTERNAL_HTTPS_HOSTS: 'convert.example.com,rules.example.com' });
	const cookie = await app.login();
	const settings = await (await app.fetch('/admin/config.json', { cookie })).json();
	const token = settings.优选订阅生成.TOKEN;
	settings.订阅转换配置.SUBAPI = 'https://convert.example.com';
	settings.订阅转换配置.SUBCONFIG = 'https://rules.example.com/acl.ini';
	app.data.set('config.json', JSON.stringify(settings));
	const calls = [];
	globalThis.fetch = async (input, init) => {
		calls.push([new URL(input), init]);
		return new Response('mode: rule\nproxies: []\n');
	};
	const response = await app.fetch('/sub?target=clash&token=' + token);
	assert.equal(response.status, 200);
	assert.match(response.headers.get('Content-Type'), /yaml/);
	assert.equal(calls.length, 1);
	assert.equal(calls[0][0].hostname, 'convert.example.com');
	assert.equal(calls[0][1].redirect, 'error');
	const callback = new URL(calls[0][0].searchParams.get('url'));
	assert.equal(callback.origin, origin);
	assert.notEqual(callback.searchParams.get('token'), token);
	assert.equal(calls[0][0].searchParams.get('config'), 'https://rules.example.com/acl.ini');
	await Promise.all(app.background);
});

test('custom homepage forwarding scopes the upstream and strips incoming credentials', async () => {
	const app = deployment({ URL: 'https://site.example.com', EXTERNAL_HTTPS_HOSTS: 'site.example.com' });
	const cookie = await app.login();
	globalThis.fetch = async (input, init) => {
		assert.equal(String(input), 'https://site.example.com/');
		assert.equal(init.headers, undefined);
		assert.equal(init.redirect, 'error');
		return new Response('remote home', { headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'external=ignored' } });
	};
	const response = await app.fetch('/?q=discarded', { cookie });
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('Set-Cookie'), null);
	assert.match(response.headers.get('Content-Security-Policy'), /^sandbox;/);
});

