// Carga los PIN del equipo en Cloudflare (secreto STAFF_PINS) sin mostrarlos ni guardarlos en disco.
// Uso, desde apps/api:   node scripts/staff-pins.mjs
// Toma los nombres y roles de usuarios.js (raíz del repo). Deja un PIN vacío para que esa persona no pueda entrar.
//
// Las huellas de los PIN viejos quedaron publicadas en el historial de git (usuarios.js, antes de pasar al
// servidor) y con un PIN corto se pueden adivinar sin conexión. Por eso este script pide 6 a 8 dígitos,
// rechaza PINs obvios y rechaza cualquier PIN que coincida con una huella publicada.
import { execFileSync, spawn } from 'node:child_process';
import { webcrypto as crypto } from 'node:crypto';
import { readFileSync } from 'node:fs';

const ITERATIONS = 100_000; // máximo que acepta PBKDF2 en Cloudflare Workers

const src = readFileSync(new URL('../../../usuarios.js', import.meta.url), 'utf8');
const team = JSON.parse(src.slice(src.indexOf('['), src.lastIndexOf(']') + 1));

/** Huellas de PIN que alguna vez estuvieron en usuarios.js (historial público de git). */
function publishedHashes() {
  const out = [];
  try {
    const root = new URL('../../../', import.meta.url).pathname;
    const commits = execFileSync('git', ['log', '--format=%H', '--', 'usuarios.js'], { cwd: root })
      .toString()
      .split('\n')
      .filter(Boolean);
    for (const c of commits) {
      let text = '';
      try {
        text = execFileSync('git', ['show', `${c}:usuarios.js`], { cwd: root }).toString();
      } catch {
        continue;
      }
      for (const m of text.matchAll(/"s"\s*:\s*"([^"]+)"\s*,\s*"h"\s*:\s*"([^"]+)"\s*,\s*"i"\s*:\s*(\d+)/g))
        out.push({ s: m[1], h: m[2], i: Number(m[3]) });
    }
  } catch {
    console.log('(No pude leer el historial de git: no se revisan los PINs publicados.)');
  }
  return out;
}
const leaked = publishedHashes();

async function derive(pin, saltBytes, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations },
    key,
    256,
  );
  return Buffer.from(bits).toString('base64');
}

async function wasPublished(pin) {
  for (const old of leaked)
    if ((await derive(pin, Buffer.from(old.s, 'base64'), old.i)) === old.h) return true;
  return false;
}

/** 000000, 123456, 654321 y parecidos. */
function obvious(pin) {
  if (/^(\d)\1+$/.test(pin)) return true;
  const up = '0123456789012345';
  const down = '9876543210987654';
  return up.includes(pin) || down.includes(pin);
}

function askHidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    let value = '';
    const onData = (buf) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\u0003') process.exit(1); // Ctrl+C
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(value);
        }
        if (ch === '\u0008' || ch === '\u007f') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function hash(pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { s: Buffer.from(salt).toString('base64'), h: await derive(pin, salt, ITERATIONS), i: ITERATIONS };
}

const entries = [];
for (const { n, r } of team) {
  for (;;) {
    const pin = await askHidden(`PIN de ${n} (${r}), vacío para omitir: `);
    if (!pin) {
      console.log(`  ${n} queda sin acceso.`);
      break;
    }
    if (!/^\d{6,8}$/.test(pin)) {
      console.log('  El PIN son de 6 a 8 números. Otra vez.');
      continue;
    }
    if (obvious(pin)) {
      console.log('  Ese PIN es muy fácil de adivinar. Elige otro.');
      continue;
    }
    if (await wasPublished(pin)) {
      console.log('  Ese PIN ya se usó antes y su huella quedó publicada. Elige uno nuevo.');
      continue;
    }
    if ((await askHidden('  Repítelo: ')) !== pin) {
      console.log('  No coinciden. Otra vez.');
      continue;
    }
    entries.push({ n, r, ...(await hash(pin)) });
    break;
  }
}

if (!entries.length) {
  console.log('No se cargó ningún PIN. No cambié nada.');
  process.exit(0);
}

console.log(`\nSubiendo ${entries.length} PIN(s) a Cloudflare…`);
const child = spawn('npx', ['wrangler', 'secret', 'put', 'STAFF_PINS'], {
  cwd: new URL('..', import.meta.url),
  shell: true,
  stdio: ['pipe', 'inherit', 'inherit'],
});
child.stdin.end(JSON.stringify(entries));
child.on('exit', (code) => process.exit(code ?? 1));
