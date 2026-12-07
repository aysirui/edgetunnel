import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
const assets = {
	admin: ['EDT-Pages/EDT-Pages.github.io', '60caa1e56fc07ed352df8e8a4f8d5308633f5133'],
	login: ['EDT-Pages/EDT-Pages.github.io', '8fac2537607ab9f8cac4b958043a91e944b0653f'],
	qrcode: ['KeeeX/qrcodejs', '6f76fb137426b56cf5120416baafc2e81f0b1f37'],
};

async function pinnedAsset(name) {
	const [repository, expected] = assets[name];
	const cache = join(root, 'tmp', 'pinned-panel', name + '.b64');
	let base64;
	try {
		base64 = await readFile(cache, 'ascii');
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
		const response = await fetch('https://api.github.com/repos/' + repository + '/git/blobs/' + expected, {
			headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'edgetunnel-pages-build' },
			redirect: 'error',
			signal: AbortSignal.timeout(15000),
		});
		if (!response.ok) throw new Error('Pinned asset unavailable: ' + name + ' (' + response.status + ')');
		const remote = await response.json();
		if (remote.encoding !== 'base64') throw new Error('Unexpected asset encoding: ' + name);
		base64 = remote.content;
	}
	const content = Buffer.from(base64, 'base64');
	const actual = createHash('sha1').update('blob ' + content.length + '\0').update(content).digest('hex');
	if (actual !== expected) throw new Error('Pinned asset hash mismatch: ' + name);
	return content;
}

function edit(source, pattern, replacement, count = 1) {
	let hits = 0;
	const result = source.replace(pattern, (...args) => {
		hits++;
		return typeof replacement === 'function' ? replacement(...args) : replacement;
	});
	if (hits !== count) throw new Error('Unexpected upstream asset near: ' + pattern);
	return result;
}

function secureAdmin(source) {
	const leafCSS = '<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" integrity="sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=" crossorigin="anonymous">';
	const leafJS = '<script defer src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" integrity="sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=" crossorigin="anonymous" data-cfasync="false"></script>';
	const startup = '<script>window.__cdnLibs = { loaded: {}, ready: new Promise(resolve => document.addEventListener("DOMContentLoaded", () => { window.__cdnLibs.loaded = { qrcode: !!window.QRCode, leaflet: !!window.L }; resolve(); }, { once: true })) };' +
		'function edtLogText(value) { return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll(String.fromCharCode(34), "&quot;").replaceAll(String.fromCharCode(39), "&#39;"); }</script>';
	source = edit(source, /<!-- CDN 镜像优选：[\s\S]*?<\/script>/, leafCSS + leafJS + '<script defer src="/ui/qrcode.js" data-cfasync="false"></script>' + startup);
	source = edit(source, /fetch\(\x60\/version\?[^ \r\n]*?\x60,/g, "fetch('/version',");
	source = edit(source, "fetch('/admin/init');", "fetch('/admin/init', { method: 'POST' });");
	source = edit(source, /function logout\(\)\s*\{\s*window\.location\.href = '\/logout';\s*\}/g,
		"async function logout() { const response = await fetch('/logout', { method: 'POST' }); if (response.ok) window.location.replace('/login'); }");
	source = edit(source, /fetch\(\x60\/admin\/check\?[^\x60]*\x60,\s*\{\s*method: 'GET',/g,
		"fetch('/admin/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.fromEntries(params)),", 2);
	source = edit(source, /const checkUrl = \x60\/admin\/check\?[^\x60]*\x60;/,
		'const checkBody = JSON.stringify({ [checkProtocol]: cleanProxy });');
	source = edit(source, 'fetch(checkUrl, { signal })',
		"fetch('/admin/check', { signal, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: checkBody })");
	source = edit(source, '/admin/check?sstp=...', 'POST /admin/check');
	source = edit(source, "fetch('/admin/getCloudflareUsage?' + queryParams.toString());",
		"fetch('/admin/getCloudflareUsage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.fromEntries(queryParams)) });");
	source = edit(source, /async function loadLogs\(\) \{[\s\S]*?(?=\/\/ 关闭日志模态框)/, block =>
		block.replace(/\$\{(timeStr|ip|cc|asn|url|ua|logType\.text|logType\.color)\}/g, (_, value) => '$' + '{edtLogText(' + value + ')}'));
	// A remote JSONP response is executable JavaScript, so the dashboard can use its CORS/HEAD alternatives.
	source = edit(source, 'document.head.appendChild(script);', "finalize(reject, new Error('已停用可执行第三方脚本的 JSONP 探测'));");
	return removeRemoteFonts(source);
}

function removeRemoteFonts(source) {
	return source
		.replace(/<noscript>\s*<link[^>]+fonts\.googleapis\.com[^>]*>\s*<\/noscript>/gi, '')
		.replace(/<link[^>]+fonts\.(?:googleapis|gstatic)\.com[^>]*>/gi, '');
}

async function outputDir(dir, allowed) {
	await mkdir(dir, { recursive: true });
	const stat = await lstat(dir);
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid output directory: ' + dir);
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const kind = allowed[entry.name];
		const stat = await lstat(join(dir, entry.name));
		if (!kind || stat.isSymbolicLink() || (kind === 'dir' ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
			throw new Error('Unexpected build output: ' + join(dir, entry.name));
		}
	}
}

const [admin, login, qrcode] = await Promise.all(Object.keys(assets).map(pinnedAsset));
const adminHTML = secureAdmin(admin.toString('utf8'));
const loginHTML = removeRemoteFonts(login.toString('utf8'));
const ui = join(dist, 'ui');
await outputDir(dist, { '_worker.js': 'file', '_routes.json': 'file', ui: 'dir' });
await outputDir(ui, { 'qrcode.js': 'file', admin: 'dir', login: 'dir' });
await outputDir(join(ui, 'admin'), { 'index.html': 'file' });
await outputDir(join(ui, 'login'), { 'index.html': 'file' });
await copyFile(join(root, '_worker.js'), join(dist, '_worker.js'));
await Promise.all([
	writeFile(join(ui, 'admin', 'index.html'), adminHTML),
	writeFile(join(ui, 'login', 'index.html'), loginHTML),
	writeFile(join(ui, 'qrcode.js'), qrcode),
	writeFile(join(dist, '_routes.json'), JSON.stringify({ version: 1, include: ['/*'], exclude: [] }) + '\n'),
]);
console.log('Pages build ready in dist.');

