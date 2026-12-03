#!/usr/bin/env node
// Stand-in for sudo without a pty: takes sudo's argv (`… -- cmd args…`),
// forks the command (same process group), relays SIGTERM to it and exits
// with it. SIGKILL ends only this process — the command keeps running.
//
// File descriptors as sudo hands them on: 0–2 only, unless `-C <n>` keeps
// 3…n-1 open — which sudoers allows only with `closefrom_override`; without
// it sudo refuses (`not permitted to use the -C option`, exit 1) and runs
// nothing. Like sudo, this process keeps its own copy of those fds.
//
// Stand-in options, before sudo's own:
//   --new-group      the command gets a process group of its own, as it
//                    would behind sudo with a pty
//   --no-override    sudoers has no `closefrom_override`
//   --stderr <text>  write <text> (no newline) to stderr first, as a sudo
//                    diagnostic might
import { spawn } from 'node:child_process';
const argv = process.argv.slice(2);
const own = new Set();
let stderr = '';
while (argv[0]?.startsWith('--') && argv[0] !== '--') {
  const o = argv.shift();
  if (o === '--stderr') stderr = argv.shift();
  else own.add(o);
}
const sep = argv.indexOf('--');
const opts = argv.slice(0, sep);
const [cmd, ...args] = argv.slice(sep + 1);
const c = opts.indexOf('-C');
const closefrom = c >= 0 ? Number(opts[c + 1]) : 3;
if (c >= 0 && own.has('--no-override')) {
  process.stderr.write('sudo: you are not permitted to use the -C option\n');
  process.exit(1);
}
if (stderr) process.stderr.write(stderr);
const stdio = ['inherit', 'inherit', 'inherit'];
for (let fd = 3; fd < closefrom; fd++) stdio.push(fd);
const child = spawn(cmd, args, { stdio, detached: own.has('--new-group') });
process.on('SIGTERM', () => child.kill('SIGTERM'));
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 128 : 2)));
