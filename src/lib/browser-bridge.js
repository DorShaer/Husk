'use strict';

// Started by an agent's CLI as its tool server. It only passes lines between
// the CLI and the running Husk, which holds the page and answers the calls.
const net = require('net');

const socket = net.connect(process.env.HUSK_BROWSER_SOCKET);
socket.write(`${process.env.HUSK_BROWSER_KEY}\n`);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on('error', () => process.exit(1));
socket.on('close', () => process.exit(0));
