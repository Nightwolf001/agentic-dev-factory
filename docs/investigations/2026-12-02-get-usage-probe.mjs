import { spawn } from 'node:child_process';
const p = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'], {
	cwd: process.argv[2],
	stdio: ['pipe', 'pipe', 'pipe'],
});
let buf = '';
const t = setTimeout(() => {
	console.log('TIMEOUT');
	p.kill();
}, 60000);
p.stdout.on('data', (d) => {
	buf += d;
	let i;
	while ((i = buf.indexOf('\n')) >= 0) {
		const l = buf.slice(0, i);
		buf = buf.slice(i + 1);
		let o;
		try {
			o = JSON.parse(l);
		} catch {
			continue;
		}
		if (o.type === 'control_response') {
			const r = o.response || {};
			if (r.request_id === 'u1') {
				const x = r.response || r;
				console.log(
					JSON.stringify(
						{
							subtype: r.subtype,
							error: r.error,
							subscription_type: x.subscription_type,
							rate_limits_available: x.rate_limits_available,
							rate_limits: x.rate_limits,
							session: x.session,
						},
						null,
						1,
					),
				);
				clearTimeout(t);
				p.stdin.end();
				p.kill();
			}
		} else console.log('msg type', o.type, o.subtype || '');
	}
});
p.stderr.on('data', (d) => process.stderr.write('ERR ' + String(d).slice(0, 300)));
p.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'u1', request: { subtype: 'get_usage', skip_behaviors: true } }) + '\n');
