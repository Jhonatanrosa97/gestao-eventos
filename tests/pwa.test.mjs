import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const asset = path => new URL('../public/' + path,import.meta.url);

test('manifest supports standalone installation and uses matching PNG assets', async () => {
  const manifest = JSON.parse(await readFile(asset('manifest.webmanifest'),'utf8'));
  assert.equal(manifest.display,'standalone');
  assert.equal(manifest.start_url,'/');
  assert.equal(manifest.scope,'/');
  assert.equal(manifest.prefer_related_applications,false);
  assert(manifest.icons.some(icon=>icon.sizes==='192x192' && icon.purpose==='any'));
  assert(manifest.icons.some(icon=>icon.sizes==='512x512' && icon.purpose==='any'));
  assert(manifest.icons.some(icon=>icon.purpose==='maskable'));
  for (const {src,sizes} of manifest.icons) {
    const png = await readFile(asset(src.slice(1)));
    assert.equal(png.subarray(1,4).toString(),'PNG');
    assert.equal(png.readUInt32BE(16)+'x'+png.readUInt32BE(20),sizes);
  }
});

test('service worker caches only the offline notice and leaves API and form requests alone', async () => {
  const handlers = {};
  const cached = [];
  const removed = [];
  let network = true;
  const origin = 'https://evento.example.com';
  const wait = (type) => new Promise(resolve=>handlers[type]({waitUntil:promise=>resolve(promise)}));
  const simulate = (request) => new Promise(resolve=>{
    let handled = false;
    handlers.fetch({request,respondWith:promise=>{handled=true;resolve(promise);}});
    if (!handled) resolve(null);
  });
  const offline = new Response('Sem conexão');
  runInNewContext(await readFile(asset('sw.js'),'utf8'),{
    URL, Response,
    Request: class {constructor(path){this.url=path;}},
    fetch: async () => {
      if (!network) throw Error('offline');
      return new Response('Online');
    },
    caches: {
      async open() {return {add:async req=>cached.push(req.url),match:async path=>path==='/offline.html'?offline:null};},
      keys:async () => ['evento-em-dia-offline-0','unrelated'],
      delete:async name=>removed.push(name),
    },
    self: {
      location:{origin},clients:{claim:async()=>{}},skipWaiting:async()=>{},
      addEventListener(type,listener){handlers[type]=listener;},
    },
  });
  await wait('install');
  await wait('activate');
  assert.deepEqual(cached,['/offline.html']);
  assert.deepEqual(removed,['evento-em-dia-offline-0']);
  const invite = {url:origin+'/convite',mode:'navigate',method:'GET'};
  assert.equal(await (await simulate(invite)).text(),'Online');
  network=false;
  assert.equal(await (await simulate(invite)).text(),'Sem conexão');
  assert.equal(await simulate({url:origin+'/payments',mode:'navigate',method:'POST'}),null);
  assert.equal(await simulate({url:origin+'/secret',mode:'cors',method:'GET'}),null);
  assert.equal(await simulate({url:'https://backend.example.com/data',mode:'navigate',method:'GET'}),null);
  assert.deepEqual(cached,['/offline.html']);
});
