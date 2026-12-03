#!/usr/bin/env node
// Records which process a PreToolUse hook sees, so two subagents of one session can be compared.
// Usage (as a hook command): node hook-pid.mjs <output.jsonl>
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const out = process.argv[2];
let input = '';
try {
	input = fs.readFileSync(0, 'utf8');
} catch {}
let event = {};
try {
	event = JSON.parse(input);
} catch {}
const chain = [];
let pid = process.ppid;
for (let i = 0; i < 6 && pid > 1; i++) {
	let line = '';
	try {
		line = execFileSync('ps', ['-o', 'pid=,ppid=,lstart=,comm=', '-p', String(pid)], { encoding: 'utf8' }).trim();
	} catch {
		break;
	}
	if (!line) break;
	const m = line.match(/^(\d+)\s+(\d+)\s+(.{24})\s+(.*)$/);
	chain.push(m ? { pid: Number(m[1]), ppid: Number(m[2]), lstart: m[3], comm: m[4] } : { raw: line });
	pid = m ? Number(m[2]) : 0;
}
const rec = {
	at: new Date().toISOString(),
	hookPid: process.pid,
	ppid: process.ppid,
	session_id: event.session_id,
	agent_id: event.agent_id ?? null,
	agent_type: event.agent_type ?? null,
	command: event.tool_input?.command,
	chain,
};
fs.appendFileSync(out, JSON.stringify(rec) + '\n');
process.exit(0);
