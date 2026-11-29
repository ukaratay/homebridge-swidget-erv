#!/usr/bin/env node
// Puts a WP100PBA module on the home Wi-Fi in local-control mode
// (docs/protocol.md, "Provisioning"). Run it on a computer joined to the module's
// own Swidget-... hotspot:  npx -p homebridge-swidget-erv swidget-erv-provision
//
// Nothing is written to disk and the passwords are not echoed.

import https from 'node:https';
import readline from 'node:readline';

const SETUP_HOST = '10.123.45.1';
const STATUS_WAITING = new Set(['NotInitiated', 'AttemptingConnect', 'InProgress']);

function call(method: string, path: string, body?: unknown, key?: string): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = https.request({
      host: SETUP_HOST, path, method, timeout: 10_000,
      // The module serves Swidget's own certificate, which has no issuer chain.
      rejectUnauthorized: false,
      headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'x-secret-key': key } : {}) },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => {
        let json: Record<string, unknown> = {};
        try {
          json = JSON.parse(text);
        } catch {
          json = { text };
        }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(data);
  });
}

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (answer) => {
    rl.close();
    resolve(answer.trim());
  }));
}

/** Reads a line without echoing it. */
function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode?.(true);
    stdin.resume();
    let value = '';
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode?.(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          process.stdout.write('\n');
          process.exit(130);
        }
        value = ch === '\u007f' ? value.slice(0, -1) : value + ch;
      }
    };
    stdin.on('data', onData);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<number> {
  console.log(`Checking that the module answers at ${SETUP_HOST} ...`);
  try {
    await call('GET', '/network');
  } catch (err) {
    console.log(`No answer from https://${SETUP_HOST}: ${(err as Error).message}`);
    console.log('Nothing was sent. Join this computer to the Swidget-... hotspot, turn off any VPN, and check');
    console.log('that the module is in setup mode (after a factory reset: hold Reset until the LED is red).');
    return 1;
  }

  const name = (await ask('Name for the module [ERV]: ')) || 'ERV';
  const ssid = await ask('Home Wi-Fi name (exact): ');
  if (!ssid) {
    console.log('No Wi-Fi name given. Nothing was sent.');
    return 1;
  }
  const password = await askHidden('Home Wi-Fi password (hidden): ');
  let key = await askHidden('Access key to set on the module (hidden): ');
  if (!key || key !== (await askHidden('Access key again: '))) {
    console.log('The access key was empty or the two entries differ. Nothing was sent.');
    return 1;
  }

  console.log('Sending the Wi-Fi details ...');
  const sent = await call('POST', '/network', { name, ssid, password, secretKey: key });
  if (sent.status !== 200) {
    console.log(`The module refused them: HTTP ${sent.status}`);
    return 1;
  }
  if (typeof sent.json.secretKey === 'string' && sent.json.secretKey && sent.json.secretKey !== key) {
    key = sent.json.secretKey;
    console.log(`The module chose its own access key. Save it now: ${key}`);
  }

  console.log('Waiting for the module to join the Wi-Fi ...');
  let ip: unknown;
  for (let i = 0; i < 18 && !ip; i++) {
    await sleep(5_000);
    try {
      const { status, json } = await call('GET', '/network', undefined, key);
      const state = String(json.status ?? '');
      console.log(`  ${state || `HTTP ${status}`}`);
      if (state === 'Success') {
        ip = json.ip;
      } else if (status === 200 && state && !STATUS_WAITING.has(state)) {
        console.log('The module could not join: AuthFail is a wrong password, SSIDNotFound a wrong name or out of range.');
        console.log('It is still in setup mode, so you can run this again.');
        return 1;
      }
    } catch (err) {
      console.log(`  no answer yet (${(err as Error).message})`);
    }
  }
  if (!ip) {
    console.log('The module did not report success within 90 seconds.');
    return 1;
  }
  await call('GET', '/setup_complete', undefined, key).catch(() => undefined);
  console.log(`\nDone. The module joined the Wi-Fi as ${String(ip)}.`);
  console.log('Rejoin your home Wi-Fi, then power-cycle the module: its local API starts after a restart.');
  console.log('Put the access key in the plugin settings.');
  return 0;
}

main().then((code) => process.exit(code), (err: Error) => {
  console.log(`Failed: ${err.message}`);
  process.exit(1);
});
